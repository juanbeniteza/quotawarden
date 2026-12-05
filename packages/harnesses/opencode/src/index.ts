import type { Dirent } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  type DiscoverOptions,
  type DiscoveredLogFile,
  type HarnessAdapter,
  type ParseContext,
  type ParseResult,
  type TokenCounts,
  type UsageEvent,
  UsageEventSchema,
  computeEventId,
  resolveBranchAlias,
  resolveMachineAlias,
  resolveProjectAlias,
  totalTokens,
} from "@quotawarden/core";

interface OpenCodeMessageRecord {
  id?: unknown;
  sessionID?: unknown;
  sessionId?: unknown;
  role?: unknown;
  modelID?: unknown;
  model?: unknown;
  providerID?: unknown;
  version?: unknown;
  cwd?: unknown;
  gitBranch?: unknown;
  path?: { cwd?: unknown; root?: unknown };
  time?: { created?: unknown; completed?: unknown };
  timestamp?: unknown;
  tokens?: {
    input?: unknown;
    output?: unknown;
    reasoning?: unknown;
    cache?: { read?: unknown; write?: unknown };
  };
}

function asInt(val: unknown): number {
  return typeof val === "number" && Number.isFinite(val) && val >= 0 ? Math.trunc(val) : 0;
}

function asStr(val: unknown): string | null {
  if (typeof val !== "string") return null;
  const t = val.trim();
  return t.length > 0 ? t : null;
}

function resolveTimestamp(rec: OpenCodeMessageRecord): string | null {
  const fromIso = asStr(rec.timestamp);
  if (fromIso) {
    const ms = Date.parse(fromIso);
    if (!Number.isNaN(ms)) return new Date(ms).toISOString();
  }
  const epoch = rec.time?.completed ?? rec.time?.created;
  if (typeof epoch === "number" && Number.isFinite(epoch) && epoch > 0) {
    // Handle both millisecond and second timestamps
    const ms = epoch < 1e12 ? epoch * 1000 : epoch;
    return new Date(ms).toISOString();
  }
  return null;
}

async function walkOpenCodeFiles(dir: string, out: DiscoveredLogFile[]): Promise<void> {
  let entries: Dirent[];
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }

  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      await walkOpenCodeFiles(full, out);
    } else if (entry.isFile() && (entry.name.endsWith(".json") || entry.name.endsWith(".jsonl"))) {
      try {
        const st = await stat(full);
        out.push({
          path: full,
          sizeBytes: st.size,
          mtimeMs: st.mtimeMs,
          isSubagent: false,
        });
      } catch {
        // Ignore transient files
      }
    }
  }
}

export class OpenCodeAdapter implements HarnessAdapter {
  readonly id = "opencode";
  readonly displayName = "OpenCode";

  defaultRootDir(): string {
    const xdg = process.env.XDG_DATA_HOME ?? join(homedir(), ".local", "share");
    return join(xdg, "opencode", "storage", "message");
  }

  async discover(options?: DiscoverOptions): Promise<DiscoveredLogFile[]> {
    const rootDir = options?.rootDir ?? this.defaultRootDir();
    const files: DiscoveredLogFile[] = [];
    await walkOpenCodeFiles(rootDir, files);
    files.sort((a, b) => a.path.localeCompare(b.path));
    return files;
  }

  parseContent(content: string, context: ParseContext): ParseResult {
    const trimmed = content.trim();
    if (!trimmed) {
      return { events: [], skippedLines: 0, detectedVersion: null };
    }

    let skippedLines = 0;
    let detectedVersion: string | null = null;
    const records: OpenCodeMessageRecord[] = [];

    // Support both single JSON message files and JSONL streams
    if (trimmed.startsWith("{") && trimmed.endsWith("}") && !trimmed.includes("\n{")) {
      try {
        const parsed: unknown = JSON.parse(trimmed);
        if (parsed && typeof parsed === "object") {
          records.push(parsed as OpenCodeMessageRecord);
        }
      } catch {
        skippedLines++;
      }
    } else {
      for (const line of trimmed.split(/\r?\n/)) {
        const l = line.trim();
        if (!l) continue;
        try {
          const parsed: unknown = JSON.parse(l);
          if (parsed && typeof parsed === "object") {
            records.push(parsed as OpenCodeMessageRecord);
          } else {
            skippedLines++;
          }
        } catch {
          skippedLines++;
        }
      }
    }

    const machineAlias = resolveMachineAlias(context.machineRaw, context.privacy);
    const deduped = new Map<string, UsageEvent>();

    for (let i = 0; i < records.length; i++) {
      const rec = records[i];
      if (!rec) continue;

      const ver = asStr(rec.version);
      if (ver) detectedVersion = ver;

      if (rec.role && rec.role !== "assistant") continue;
      if (!rec.tokens || typeof rec.tokens !== "object") continue;

      const modelBase = asStr(rec.modelID) ?? asStr(rec.model);
      if (!modelBase) continue;
      const provider = asStr(rec.providerID);
      const model =
        provider && !modelBase.includes("/") && (provider === "ollama" || provider === "local")
          ? `${provider}/${modelBase}`
          : modelBase;

      const timestamp = resolveTimestamp(rec);
      if (!timestamp) {
        skippedLines++;
        continue;
      }

      const tokens: TokenCounts = {
        input: asInt(rec.tokens.input),
        output: asInt(rec.tokens.output),
        cacheRead: asInt(rec.tokens.cache?.read),
        cacheWrite5m: asInt(rec.tokens.cache?.write),
        cacheWrite1h: 0,
        reasoning: asInt(rec.tokens.reasoning),
      };
      if (totalTokens(tokens) === 0) continue;

      const sessionId = asStr(rec.sessionID) ?? asStr(rec.sessionId) ?? "opencode-session";
      const msgId = asStr(rec.id);
      const eventId = computeEventId(
        this.id,
        msgId ? [sessionId, msgId] : [sessionId, timestamp, model, String(i)],
      );

      const rawCwd = asStr(rec.path?.cwd) ?? asStr(rec.path?.root) ?? asStr(rec.cwd);
      const { project, attribution } = resolveProjectAlias(rawCwd, context.privacy);
      const branch = resolveBranchAlias(asStr(rec.gitBranch), context.privacy);
      const estimate = context.prices.estimate(model, tokens);

      deduped.set(
        eventId,
        UsageEventSchema.parse({
          schemaVersion: 1,
          eventId,
          timestamp,
          harness: this.id,
          harnessVersion: ver,
          machine: machineAlias,
          project,
          branch,
          sessionId,
          isSubagent: Boolean(context.isSubagent),
          model,
          tokens,
          estimatedCostUsd: estimate.estimatedCostUsd,
          pricingStatus: estimate.pricingStatus,
          attribution,
        }),
      );
    }

    const events = Array.from(deduped.values()).sort(
      (a, b) => a.timestamp.localeCompare(b.timestamp) || a.eventId.localeCompare(b.eventId),
    );

    return { events, skippedLines, detectedVersion };
  }
}

export const opencodeAdapter = new OpenCodeAdapter();
