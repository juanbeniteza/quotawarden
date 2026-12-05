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

interface CodexUsageRaw {
  input_tokens?: unknown;
  cached_input_tokens?: unknown;
  cache_write_input_tokens?: unknown;
  output_tokens?: unknown;
  reasoning_output_tokens?: unknown;
  total_tokens?: unknown;
}

interface CodexLogLine {
  type?: unknown;
  ordinal?: unknown;
  timestamp?: unknown;
  payload?: {
    type?: unknown;
    id?: unknown;
    session_id?: unknown;
    cli_version?: unknown;
    cwd?: unknown;
    model?: unknown;
    response_id?: unknown;
    turn_id?: unknown;
    git?: { branch?: unknown };
    usage?: CodexUsageRaw;
    info?: {
      last_token_usage?: CodexUsageRaw;
      total_token_usage?: CodexUsageRaw;
    };
  };
}

function asNonNegInt(val: unknown): number {
  if (typeof val !== "number" || !Number.isFinite(val) || val < 0) {
    return 0;
  }
  return Math.trunc(val);
}

function asNonEmptyString(val: unknown): string | null {
  if (typeof val !== "string") return null;
  const trimmed = val.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function normalizeTimestamp(raw: unknown): string | null {
  const s = asNonEmptyString(raw);
  if (!s) return null;
  const parsed = Date.parse(s);
  if (Number.isNaN(parsed)) return null;
  return new Date(parsed).toISOString();
}

/**
 * OpenAI/Codex reports `input_tokens` inclusive of `cached_input_tokens` and
 * `cache_write_input_tokens`. Split into non-overlapping QuotaWarden buckets
 * so totalTokens reconciles identically and cached tokens price accurately.
 */
function extractCodexTokens(raw: CodexUsageRaw): TokenCounts {
  const rawInput = asNonNegInt(raw.input_tokens);
  const cacheRead = asNonNegInt(raw.cached_input_tokens);
  const cacheWrite5m = asNonNegInt(raw.cache_write_input_tokens);
  const uncachedInput = Math.max(0, rawInput - cacheRead - cacheWrite5m);
  const output = asNonNegInt(raw.output_tokens);
  const reasoning = asNonNegInt(raw.reasoning_output_tokens);

  return {
    input: uncachedInput,
    output,
    cacheRead,
    cacheWrite5m,
    cacheWrite1h: 0,
    reasoning,
  };
}

function totalUsageFingerprint(raw: CodexUsageRaw | undefined): string {
  if (!raw) return "";
  return [
    asNonNegInt(raw.input_tokens),
    asNonNegInt(raw.cached_input_tokens),
    asNonNegInt(raw.cache_write_input_tokens),
    asNonNegInt(raw.output_tokens),
    asNonNegInt(raw.total_tokens),
  ].join(":");
}

async function walkJsonl(dir: string, out: DiscoveredLogFile[]): Promise<void> {
  let entries: Dirent[];
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }

  for (const entry of entries) {
    const fullPath = join(dir, entry.name);
    if (entry.isDirectory()) {
      await walkJsonl(fullPath, out);
    } else if (entry.isFile() && entry.name.endsWith(".jsonl")) {
      try {
        const st = await stat(fullPath);
        out.push({
          path: fullPath,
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

export class CodexAdapter implements HarnessAdapter {
  readonly id = "codex";
  readonly displayName = "Codex CLI";

  defaultRootDir(): string {
    return join(homedir(), ".codex", "sessions");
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

    const parsedRecords: Array<{ idx: number; record: CodexLogLine }> = [];
    let hasTokenUsageRecords = false;

    for (let i = 0; i < lines.length; i++) {
      const rawLine = lines[i]?.trim();
      if (!rawLine) continue;
      try {
        const parsed: unknown = JSON.parse(rawLine);
        if (!parsed || typeof parsed !== "object") {
          skippedLines++;
          continue;
        }
        const record = parsed as CodexLogLine;
        if (record.type === "token_usage_record") {
          hasTokenUsageRecords = true;
        }
        parsedRecords.push({ idx: i, record });
      } catch {
        skippedLines++;
      }
    }

    let currentSessionId = "unknown-codex-session";
    let currentCwd: string | null = null;
    let currentBranch: string | null = null;
    let currentModel = "codex-unknown";
    let lastTotalFingerprint = "";

    const machineAlias = resolveMachineAlias(context.machineRaw, context.privacy);
    const deduped = new Map<string, UsageEvent>();

    for (const { idx, record } of parsedRecords) {
      const payload = record.payload;
      if (!payload || typeof payload !== "object") continue;

      if (record.type === "session_meta") {
        const ver = asNonEmptyString(payload.cli_version);
        if (ver) detectedVersion = ver;
        const sid = asNonEmptyString(payload.session_id) ?? asNonEmptyString(payload.id);
        if (sid) currentSessionId = sid;
        const cwd = asNonEmptyString(payload.cwd);
        if (cwd) currentCwd = cwd;
        const branch = asNonEmptyString(payload.git?.branch);
        if (branch) currentBranch = branch;
        continue;
      }

      if (record.type === "turn_context") {
        const model = asNonEmptyString(payload.model);
        if (model) currentModel = model;
        const cwd = asNonEmptyString(payload.cwd);
        if (cwd) currentCwd = cwd;
        continue;
      }

      // Modern Codex logs emit both `token_usage_record` and `event_msg:token_count`
      // for the same turn. Prefer `token_usage_record` when present to avoid double-counting.
      if (hasTokenUsageRecords && record.type === "token_usage_record" && payload.usage) {
        const timestamp = normalizeTimestamp(record.timestamp);
        if (!timestamp) {
          skippedLines++;
          continue;
        }
        const tokens = extractCodexTokens(payload.usage);
        if (totalTokens(tokens) === 0) continue;

        const sessionId = asNonEmptyString(payload.session_id) ?? currentSessionId;
        const model = asNonEmptyString(payload.model) ?? currentModel;
        const responseId = asNonEmptyString(payload.response_id);
        const ordinal = typeof record.ordinal === "number" ? String(record.ordinal) : String(idx);
        const idParts = responseId
          ? [sessionId, responseId]
          : [sessionId, timestamp, model, ordinal];
        const eventId = computeEventId(this.id, idParts);

        const { project, attribution } = resolveProjectAlias(currentCwd, context.privacy);
        const branch = resolveBranchAlias(currentBranch, context.privacy);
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
            sessionId,
            isSubagent: Boolean(context.isSubagent),
            model,
            tokens,
            estimatedCostUsd: estimate.estimatedCostUsd,
            pricingStatus: estimate.pricingStatus,
            attribution,
          }),
        );
        continue;
      }

      // Fallback for older Codex CLI sessions that only emit `event_msg` with `token_count`.
      if (
        !hasTokenUsageRecords &&
        record.type === "event_msg" &&
        payload.type === "token_count" &&
        payload.info?.last_token_usage
      ) {
        const totalFp = totalUsageFingerprint(payload.info.total_token_usage);
        if (totalFp && totalFp === lastTotalFingerprint) {
          // Codex sometimes emits duplicate identical cumulative snapshots.
          continue;
        }
        if (totalFp) {
          lastTotalFingerprint = totalFp;
        }

        const timestamp = normalizeTimestamp(record.timestamp);
        if (!timestamp) {
          skippedLines++;
          continue;
        }
        const tokens = extractCodexTokens(payload.info.last_token_usage);
        if (totalTokens(tokens) === 0) continue;

        const idParts = [currentSessionId, timestamp, currentModel, totalFp || String(idx)];
        const eventId = computeEventId(this.id, idParts);

        const { project, attribution } = resolveProjectAlias(currentCwd, context.privacy);
        const branch = resolveBranchAlias(currentBranch, context.privacy);
        const estimate = context.prices.estimate(currentModel, tokens);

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
            model: currentModel,
            tokens,
            estimatedCostUsd: estimate.estimatedCostUsd,
            pricingStatus: estimate.pricingStatus,
            attribution,
          }),
        );
      }
    }

    const events = Array.from(deduped.values()).sort(
      (a, b) => a.timestamp.localeCompare(b.timestamp) || a.eventId.localeCompare(b.eventId),
    );

    return {
      events,
      skippedLines,
      detectedVersion,
    };
  }
}

export const codexAdapter = new CodexAdapter();
