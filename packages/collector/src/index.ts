import { readFileSync } from "node:fs";
import { hostname } from "node:os";
import {
  type BudgetPolicy,
  type BudgetStateSnapshot,
  BudgetStateSnapshotSchema,
  type HarnessAdapter,
  type PriceCatalog,
  type UsageEvent,
  evaluateBudgets,
  highestStatus,
} from "@quotawarden/core";
import { type UsageStore, writeBudgetStateSnapshot } from "@quotawarden/store";

export interface CollectorAdapterEntry {
  adapter: HarnessAdapter;
  rootDir?: string;
}

export interface CollectorOptions {
  store: UsageStore;
  policy: BudgetPolicy;
  prices: PriceCatalog;
  snapshotPath: string;
  adapters: readonly CollectorAdapterEntry[];
  hubUrl?: string;
  token?: string;
  machineRaw?: string;
  batchSize?: number;
  maxBackoffMs?: number;
  fetchImpl?: typeof globalThis.fetch;
  nowFn?: () => Date;
}

export interface CollectorRunResult {
  filesScanned: number;
  filesSkipped: number;
  eventsParsed: number;
  eventsUpsertedLocal: number;
  eventsPushed: number;
  queueRemaining: number;
  hubReachable: boolean;
  hubError: string | null;
  snapshot: BudgetStateSnapshot | null;
}

export class CollectorRunner {
  private readonly store: UsageStore;
  private readonly policy: BudgetPolicy;
  private readonly prices: PriceCatalog;
  private readonly snapshotPath: string;
  private readonly adapters: readonly CollectorAdapterEntry[];
  private readonly hubUrl?: string;
  private readonly token?: string;
  private readonly machineRaw: string;
  private readonly batchSize: number;
  private readonly maxBackoffMs: number;
  private readonly fetchImpl: typeof globalThis.fetch;
  private readonly nowFn: () => Date;
  private timer: ReturnType<typeof setInterval> | null = null;
  private running = false;

  constructor(options: CollectorOptions) {
    this.store = options.store;
    this.policy = options.policy;
    this.prices = options.prices;
    this.snapshotPath = options.snapshotPath;
    this.adapters = options.adapters;
    this.hubUrl = options.hubUrl?.replace(/\/+$/, "");
    this.token = options.token;
    this.machineRaw = options.machineRaw ?? hostname();
    this.batchSize = options.batchSize ?? 500;
    this.maxBackoffMs = options.maxBackoffMs ?? 5 * 60 * 1000;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.nowFn = options.nowFn ?? (() => new Date());
  }

  private authHeaders(): Record<string, string> {
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (this.token) {
      headers.authorization = `Bearer ${this.token}`;
    }
    return headers;
  }

  private evaluateLocalSnapshot(now: Date): BudgetStateSnapshot {
    const sinceMs = now.getTime() - 8 * 24 * 60 * 60 * 1000;
    const recent = this.store.queryEvents({ sinceMs, untilMs: now.getTime() });
    const decisions = evaluateBudgets(this.policy, recent, { now });
    const pause = this.store.getPauseState(now);
    return {
      schemaVersion: 1,
      generatedAt: now.toISOString(),
      paused: pause.paused,
      pauseUntil: pause.pauseUntil,
      pauseReason: pause.pauseReason,
      overallStatus: highestStatus(decisions.map((d) => d.status)),
      decisions,
    };
  }

  async runOnce(): Promise<CollectorRunResult> {
    const now = this.nowFn();
    let filesScanned = 0;
    let filesSkipped = 0;
    let eventsParsed = 0;
    let eventsUpsertedLocal = 0;
    const newlyChanged: UsageEvent[] = [];

    for (const entry of this.adapters) {
      const files = await entry.adapter.discover(
        entry.rootDir ? { rootDir: entry.rootDir } : undefined,
      );

      for (const file of files) {
        const wm = this.store.getWatermark(file.path);
        if (wm && wm.sizeBytes === file.sizeBytes && Math.abs(wm.mtimeMs - file.mtimeMs) < 1) {
          filesSkipped++;
          continue;
        }

        let content: string;
        try {
          content = readFileSync(file.path, "utf8");
        } catch {
          continue;
        }

        const parsed = entry.adapter.parseContent(content, {
          machineRaw: this.machineRaw,
          privacy: this.policy.privacy,
          prices: this.prices,
          filePath: file.path,
          isSubagent: file.isSubagent,
        });

        filesScanned++;
        eventsParsed += parsed.events.length;

        if (parsed.events.length > 0) {
          const res = this.store.upsertEvents(parsed.events);
          eventsUpsertedLocal += res.insertedOrUpdated;
          if (this.hubUrl && res.insertedOrUpdated > 0) {
            newlyChanged.push(...parsed.events);
          }
        }

        this.store.setWatermark({
          filePath: file.path,
          sizeBytes: file.sizeBytes,
          mtimeMs: file.mtimeMs,
          lastSyncedAt: now.toISOString(),
        });
      }
    }

    if (this.hubUrl && newlyChanged.length > 0) {
      this.store.enqueueOutbound(newlyChanged, now);
    }

    // Standalone (no hub): evaluate locally and write atomic snapshot
    if (!this.hubUrl) {
      const snapshot = this.evaluateLocalSnapshot(now);
      writeBudgetStateSnapshot(this.snapshotPath, snapshot);
      return {
        filesScanned,
        filesSkipped,
        eventsParsed,
        eventsUpsertedLocal,
        eventsPushed: 0,
        queueRemaining: 0,
        hubReachable: false,
        hubError: null,
        snapshot,
      };
    }

    // Hub mode: drain outbound queue in idempotent batches, then refresh local budget-state.json
    let eventsPushed = 0;
    let hubReachable = true;
    let hubError: string | null = null;
    let latestSnapshot: BudgetStateSnapshot | null = null;

    while (true) {
      const due = this.store.peekDueOutbound(now.getTime(), this.batchSize);
      if (due.length === 0) break;

      const batchIds = due.map((d) => d.eventId);
      const batchEvents = due.map((d) => d.event);

      try {
        const res = await this.fetchImpl(`${this.hubUrl}/v1/ingest`, {
          method: "POST",
          headers: this.authHeaders(),
          body: JSON.stringify({ events: batchEvents }),
        });
        if (!res.ok) {
          throw new Error(`Hub ingest returned HTTP ${res.status}`);
        }
        const body = (await res.json()) as { snapshot?: unknown };
        this.store.ackOutbound(batchIds);
        eventsPushed += batchEvents.length;

        if (body.snapshot) {
          latestSnapshot = BudgetStateSnapshotSchema.parse(body.snapshot);
        }
      } catch (err) {
        hubReachable = false;
        hubError = err instanceof Error ? err.message : String(err);
        this.store.markOutboundRetry(batchIds, now.getTime(), this.maxBackoffMs);
        break;
      }
    }

    // If no batch ran (or queue was empty), still pull cluster budget-state so cross-machine
    // breaches propagate to this machine's local hook cache.
    if (hubReachable && !latestSnapshot) {
      try {
        const res = await this.fetchImpl(`${this.hubUrl}/v1/budget-state`, {
          method: "GET",
          headers: this.authHeaders(),
        });
        if (!res.ok) {
          throw new Error(`Hub budget-state returned HTTP ${res.status}`);
        }
        latestSnapshot = BudgetStateSnapshotSchema.parse(await res.json());
      } catch (err) {
        hubReachable = false;
        hubError = err instanceof Error ? err.message : String(err);
      }
    }

    if (latestSnapshot) {
      writeBudgetStateSnapshot(this.snapshotPath, latestSnapshot);
    }

    return {
      filesScanned,
      filesSkipped,
      eventsParsed,
      eventsUpsertedLocal,
      eventsPushed,
      queueRemaining: this.store.countOutboundQueue(),
      hubReachable,
      hubError,
      snapshot: latestSnapshot,
    };
  }

  start(intervalMs = 30_000, onCycle?: (res: CollectorRunResult) => void): void {
    if (this.timer) return;
    const tick = async () => {
      if (this.running) return;
      this.running = true;
      try {
        const res = await this.runOnce();
        onCycle?.(res);
      } finally {
        this.running = false;
      }
    };
    void tick();
    this.timer = setInterval(() => {
      void tick();
    }, intervalMs);
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }
}

export * from "./service-templates.js";
