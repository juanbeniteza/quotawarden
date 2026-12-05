import { readFileSync } from "node:fs";
import { hostname } from "node:os";
import {
  type BudgetPolicy,
  type BudgetStateSnapshot,
  type HarnessAdapter,
  type PriceCatalog,
  evaluateBudgets,
  highestStatus,
} from "@quotawarden/core";
import { claudeCodeAdapter } from "@quotawarden/harness-claude-code";
import { codexAdapter } from "@quotawarden/harness-codex";
import { opencodeAdapter } from "@quotawarden/harness-opencode";
import { piAdapter } from "@quotawarden/harness-pi";
import { type UsageStore, writeBudgetStateSnapshot } from "@quotawarden/store";

export const DEFAULT_ADAPTERS: readonly HarnessAdapter[] = [
  claudeCodeAdapter,
  codexAdapter,
  opencodeAdapter,
  piAdapter,
];

export interface SyncOptions {
  store: UsageStore;
  policy: BudgetPolicy;
  prices: PriceCatalog;
  snapshotPath: string;
  sourceDir?: string;
  harness?: string;
  adapters?: readonly HarnessAdapter[];
  full?: boolean;
  now?: Date;
  machineRaw?: string;
}

export interface SyncSummary {
  filesDiscovered: number;
  filesParsed: number;
  filesSkippedUnchanged: number;
  eventsParsed: number;
  eventsUpserted: number;
  skippedLines: number;
  snapshot: BudgetStateSnapshot;
}

export function refreshBudgetSnapshot(opts: {
  store: UsageStore;
  policy: BudgetPolicy;
  snapshotPath: string;
  now?: Date;
}): BudgetStateSnapshot {
  const now = opts.now ?? new Date();
  // Query last 8 days (covers day, ISO week, and 24h active sessions cleanly)
  const sinceMs = now.getTime() - 8 * 24 * 60 * 60 * 1000;
  const recentEvents = opts.store.queryEvents({ sinceMs, untilMs: now.getTime() });

  const decisions = evaluateBudgets(opts.policy, recentEvents, { now });
  const pause = opts.store.getPauseState(now);
  const overallStatus = highestStatus(decisions.map((d) => d.status));

  const snapshot: BudgetStateSnapshot = {
    schemaVersion: 1,
    generatedAt: now.toISOString(),
    paused: pause.paused,
    pauseUntil: pause.pauseUntil,
    pauseReason: pause.pauseReason,
    overallStatus,
    decisions,
  };

  writeBudgetStateSnapshot(opts.snapshotPath, snapshot);
  return snapshot;
}

export async function runSync(options: SyncOptions): Promise<SyncSummary> {
  const now = options.now ?? new Date();
  const machineRaw = options.machineRaw ?? hostname();

  // If --source is passed without --harness, default to claude-code for backward compatibility,
  // or filter by the explicit harness name.
  const allAdapters = options.adapters ?? DEFAULT_ADAPTERS;
  const activeAdapters = options.harness
    ? allAdapters.filter((a) => a.id === options.harness)
    : options.sourceDir
      ? allAdapters.filter((a) => a.id === "claude-code")
      : allAdapters;

  if (options.full) {
    options.store.clearWatermarks();
  }

  let filesDiscovered = 0;
  let filesParsed = 0;
  let filesSkippedUnchanged = 0;
  let eventsParsed = 0;
  let eventsUpserted = 0;
  let skippedLines = 0;

  for (const adapter of activeAdapters) {
    const files = await adapter.discover(
      options.sourceDir ? { rootDir: options.sourceDir } : undefined,
    );
    filesDiscovered += files.length;

    for (const file of files) {
      if (!options.full) {
        const wm = options.store.getWatermark(file.path);
        if (wm && wm.sizeBytes === file.sizeBytes && Math.abs(wm.mtimeMs - file.mtimeMs) < 1) {
          filesSkippedUnchanged++;
          continue;
        }
      }

      let content: string;
      try {
        content = readFileSync(file.path, "utf8");
      } catch {
        continue;
      }

      const parsed = adapter.parseContent(content, {
        machineRaw,
        privacy: options.policy.privacy,
        prices: options.prices,
        filePath: file.path,
        isSubagent: file.isSubagent,
      });

      filesParsed++;
      eventsParsed += parsed.events.length;
      skippedLines += parsed.skippedLines;

      if (parsed.events.length > 0) {
        const res = options.store.upsertEvents(parsed.events);
        eventsUpserted += res.insertedOrUpdated;
      }

      options.store.setWatermark({
        filePath: file.path,
        sizeBytes: file.sizeBytes,
        mtimeMs: file.mtimeMs,
        lastSyncedAt: now.toISOString(),
      });
    }
  }

  const snapshot = refreshBudgetSnapshot({
    store: options.store,
    policy: options.policy,
    snapshotPath: options.snapshotPath,
    now,
  });

  return {
    filesDiscovered,
    filesParsed,
    filesSkippedUnchanged,
    eventsParsed,
    eventsUpserted,
    skippedLines,
    snapshot,
  };
}
