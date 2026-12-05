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

interface PiSessionLine {
  type?: unknown;
  id?: unknown;
  version?: unknown;
  timestamp?: unknown;
  cwd?: unknown;
  gitBranch?: unknown;
  message?: {
    role?: unknown;
    model?: unknown;
    provider?: unknown;
    timestamp?: unknown;
    usage?: {
      input?: unknown;
      output?: unknown;
      cacheRead?: unknown;
      cacheWrite?: unknown;
      reasoning?: unknown;
    };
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

function resolveTs(raw: unknown): string | null {
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) {
    return new Date(raw < 1e12 ? raw * 1000 : raw).toISOString();
  }
  const s = asStr(raw);
  if (!s) return null;
  const ms = Date.parse(s);
  return Number.isNaN(ms) ? null : new Date(ms).toISOString();
}

async function walkJsonl(dir: string, out: DiscoveredLogFile[]): Promise<void> {
  let entries: Dirent[];
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }

  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      await walkJsonl(full, out);
    } else if (entry.isFile() && entry.name.endsWith(".jsonl")) {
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

export class PiAdapter implements HarnessAdapter {
  readonly id = "pi";
  readonly displayName = "Pi Coding Agent";

  defaultRootDir(): string {
    return join(homedir(), ".pi", "agent", "sessions");
  }

  async discover(options?: DiscoverOptions): Promise<DiscoveredLogFile[]> {
    const rootDir = options?.rootDir ?? this.defaultRootDir();
    const files: DiscoveredLogFile[] = [];
    await walkJsonl(rootDir, files);
    files.sort((a, b) => a.path.localeCompare(b.path));
    return files;
  }

  parseContent(content: string, context: ParseContext): ParseResult {
    const lines = content.split(/\r?\n/);
    let skippedLines = 0;
    let detectedVersion: string | null = null;
    let currentSessionId = "pi-session";
    let currentCwd: string | null = null;
    let currentBranch: string | null = null;

    const machineAlias = resolveMachineAlias(context.machineRaw, context.privacy);
    const deduped = new Map<string, UsageEvent>();

    for (let i = 0; i < lines.length; i++) {
      const rawLine = lines[i]?.trim();
      if (!rawLine) continue;

      let rec: PiSessionLine;
      try {
        const parsed: unknown = JSON.parse(rawLine);
        if (!parsed || typeof parsed !== "object") {
          skippedLines++;
          continue;
        }
        rec = parsed as PiSessionLine;
      } catch {
        skippedLines++;
        continue;
      }

      if (rec.type === "session") {
        const sid = asStr(rec.id);
        if (sid) currentSessionId = sid;
        const ver = typeof rec.version === "number" ? String(rec.version) : asStr(rec.version);
        if (ver) detectedVersion = ver;
        const cwd = asStr(rec.cwd);
        if (cwd) currentCwd = cwd;
        const branch = asStr(rec.gitBranch);
        if (branch) currentBranch = branch;
        continue;
      }

      if (rec.type !== "message" || !rec.message || typeof rec.message !== "object") {
        continue;
      }
      const msg = rec.message;
      if (msg.role && msg.role !== "assistant") continue;
      if (!msg.usage || typeof msg.usage !== "object") continue;

      const modelRaw = asStr(msg.model);
      if (!modelRaw) continue;
      const provider = asStr(msg.provider);
      const model =
        provider && !modelRaw.includes("/") && (provider === "ollama" || provider === "local")
          ? `${provider}/${modelRaw}`
          : modelRaw;

      const timestamp = resolveTs(rec.timestamp ?? msg.timestamp);
      if (!timestamp) {
        skippedLines++;
        continue;
      }

      const tokens: TokenCounts = {
        input: asInt(msg.usage.input),
        output: asInt(msg.usage.output),
        cacheRead: asInt(msg.usage.cacheRead),
        cacheWrite5m: asInt(msg.usage.cacheWrite),
        cacheWrite1h: 0,
        reasoning: asInt(msg.usage.reasoning),
      };
      if (totalTokens(tokens) === 0) continue;

      const recId = asStr(rec.id);
      const eventId = computeEventId(
        this.id,
        recId ? [currentSessionId, recId] : [currentSessionId, timestamp, model, String(i)],
      );

      const { project, attribution } = resolveProjectAlias(
        asStr(rec.cwd) ?? currentCwd,
        context.privacy,
      );
      const branch = resolveBranchAlias(asStr(rec.gitBranch) ?? currentBranch, context.privacy);
      const estimate = context.prices.estimate(model, tokens);

      deduped.set(
        eventId,
        UsageEventSchema.parse({
          schemaVersion: 1,
          eventId,
          timestamp,
          harness: this.id,
          harnessVersion: detectedVersion,
          machine: machineAlias,
          project,
          branch,
          sessionId: currentSessionId,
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

export const piAdapter = new PiAdapter();
