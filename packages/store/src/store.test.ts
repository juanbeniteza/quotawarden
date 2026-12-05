import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type UsageEvent, UsageEventSchema } from "@quotawarden/core";
import { afterEach, describe, expect, it } from "vitest";
import { UsageStore, writeBudgetStateSnapshot } from "./index.js";

function ev(overrides: Partial<UsageEvent> = {}): UsageEvent {
  return UsageEventSchema.parse({
    schemaVersion: 1,
    eventId: "evt_000000000001",
    timestamp: "2026-12-04T12:00:00.000Z",
    harness: "claude-code",
    harnessVersion: "2.1.335",
    machine: "laptop",
    project: "client-a",
    branch: "branch-1234567890ab",
    sessionId: "sess-1",
    isSubagent: false,
    model: "claude-sonnet-4-6",
    tokens: {
      input: 1000,
      output: 200,
      cacheRead: 3000,
      cacheWrite5m: 500,
      cacheWrite1h: 0,
      reasoning: 0,
    },
    estimatedCostUsd: 0.25,
    pricingStatus: "estimated",
    attribution: "attributed",
    ...overrides,
  });
}

describe("UsageStore (node:sqlite)", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("is idempotent on replays and converges upward on streaming updates", () => {
    const store = new UsageStore(":memory:");
    const initial = ev({
      eventId: "evt_stream_00001",
      tokens: {
        input: 1000,
        output: 50,
        cacheRead: 0,
        cacheWrite5m: 0,
        cacheWrite1h: 0,
        reasoning: 0,
      },
      estimatedCostUsd: 0.01,
    });

    expect(store.upsertEvents([initial]).insertedOrUpdated).toBe(1);
    // Exact replay does not update or duplicate
    expect(store.upsertEvents([initial]).insertedOrUpdated).toBe(0);
    expect(store.countEvents()).toBe(1);

    // Higher output tokens updates cleanly
    const updated = ev({
      eventId: "evt_stream_00001",
      tokens: {
        input: 1000,
        output: 450,
        cacheRead: 0,
        cacheWrite5m: 0,
        cacheWrite1h: 0,
        reasoning: 0,
      },
      estimatedCostUsd: 0.08,
    });
    expect(store.upsertEvents([updated]).insertedOrUpdated).toBe(1);
    expect(store.countEvents()).toBe(1);
    expect(store.queryEvents()[0]?.tokens.output).toBe(450);

    // Older partial replay never regresses the stored count
    expect(store.upsertEvents([initial]).insertedOrUpdated).toBe(0);
    expect(store.queryEvents()[0]?.tokens.output).toBe(450);

    // Previously unpriced event backfills cleanly when pricing becomes available
    const unpriced = ev({
      eventId: "evt_backfill_001",
      estimatedCostUsd: null,
      pricingStatus: "unpriced",
    });
    expect(store.upsertEvents([unpriced]).insertedOrUpdated).toBe(1);
    const priced = ev({
      eventId: "evt_backfill_001",
      estimatedCostUsd: 1.25,
      pricingStatus: "estimated",
    });
    expect(store.upsertEvents([priced]).insertedOrUpdated).toBe(1);
    expect(
      store.queryEvents().find((e) => e.eventId === "evt_backfill_001")?.estimatedCostUsd,
    ).toBe(1.25);

    store.close();
  });

  it("aggregates spend, tokens, unpriced, and unattributed buckets accurately", () => {
    const store = new UsageStore(":memory:");
    store.upsertEvents([
      ev({ eventId: "evt_000000000001", project: "client-a", estimatedCostUsd: 1.5 }),
      ev({ eventId: "evt_000000000002", project: "client-a", estimatedCostUsd: 2.5 }),
      ev({
        eventId: "evt_000000000003",
        project: "unattributed",
        attribution: "unattributed",
        estimatedCostUsd: null,
        pricingStatus: "unpriced",
      }),
    ]);

    const report = store.aggregate({
      since: new Date("2026-12-04T00:00:00Z"),
      until: new Date("2026-12-04T23:59:59Z"),
      groupBy: "project",
    });

    expect(report.rows).toHaveLength(2);
    expect(report.rows[0]?.key).toBe("client-a");
    expect(report.rows[0]?.estimatedCostUsd).toBe(4);
    expect(report.totals.unpricedEvents).toBe(1);
    expect(report.totals.unattributedEvents).toBe(1);
    store.close();
  });

  it("persists pause state with expiration and writes atomic budget-state snapshots", () => {
    const dir = mkdtempSync(join(tmpdir(), "qw-store-"));
    tempDirs.push(dir);
    const dbPath = join(dir, "usage.sqlite");
    const snapPath = join(dir, "budget-state.json");

    const store = new UsageStore(dbPath);
    store.setPauseState({
      paused: true,
      pauseUntil: "2026-12-04T15:00:00.000Z",
      pauseReason: "emergency deploy",
    });

    expect(store.getPauseState(new Date("2026-12-04T14:30:00.000Z")).paused).toBe(true);
    expect(store.getPauseState(new Date("2026-12-04T15:05:00.000Z")).paused).toBe(false);

    writeBudgetStateSnapshot(snapPath, {
      schemaVersion: 1,
      generatedAt: "2026-12-04T14:00:00.000Z",
      paused: false,
      pauseUntil: null,
      pauseReason: null,
      overallStatus: "allow",
      decisions: [],
    });

    const parsed = JSON.parse(readFileSync(snapPath, "utf8"));
    expect(parsed.schemaVersion).toBe(1);
    expect(parsed.overallStatus).toBe("allow");
    store.close();
  });

  it("compacts old raw events into daily_rollups and supports JSON backup/restore", () => {
    const store = new UsageStore(":memory:");
    store.upsertEvents([
      // 120 days old -> compacted into daily_rollups
      ev({
        eventId: "evt_old_00000001",
        timestamp: "2026-08-01T10:00:00.000Z",
        project: "legacy-app",
        estimatedCostUsd: 3.25,
      }),
      ev({
        eventId: "evt_old_00000002",
        timestamp: "2026-08-01T14:00:00.000Z",
        project: "legacy-app",
        estimatedCostUsd: 1.75,
      }),
      // Recent -> kept raw
      ev({
        eventId: "evt_new_00000001",
        timestamp: "2026-12-04T10:00:00.000Z",
        project: "legacy-app",
        estimatedCostUsd: 2.0,
      }),
    ]);

    const res = store.compactRetention({
      retentionDays: 90,
      now: new Date("2026-12-05T00:00:00.000Z"),
    });
    expect(res.eventsCompacted).toBe(2);
    expect(res.rollupBucketsUpdated).toBe(1);
    expect(store.countEvents()).toBe(1);
    expect(store.queryDailyRollups()).toHaveLength(1);

    // Aggregate across all time seamlessly merges raw + daily_rollups!
    const allTime = store.aggregate({
      since: new Date(0),
      until: new Date("2026-12-05T00:00:00.000Z"),
      groupBy: "project",
    });
    expect(allTime.totals.eventCount).toBe(3);
    expect(allTime.totals.estimatedCostUsd).toBe(7.0);

    // Backup & restore into a brand new store
    const backup = store.exportBackup(new Date("2026-12-05T00:00:00.000Z"));
    const restored = new UsageStore(":memory:");
    const restoreRes = restored.restoreBackup(backup);
    expect(restoreRes.eventsUpserted).toBe(1);
    expect(restoreRes.rollupsUpserted).toBe(1);
    expect(
      restored.aggregate({
        since: new Date(0),
        until: new Date("2026-12-05T00:00:00.000Z"),
        groupBy: "project",
      }).totals.estimatedCostUsd,
    ).toBe(7.0);

    store.close();
    restored.close();
  });
});
