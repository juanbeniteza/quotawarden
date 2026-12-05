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
});
