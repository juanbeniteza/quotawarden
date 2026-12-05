import type { Dirent } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join, sep } from "node:path";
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

interface ClaudeUsageRaw {
  input_tokens?: unknown;
  output_tokens?: unknown;
  cache_read_input_tokens?: unknown;
  cache_creation_input_tokens?: unknown;
  cache_creation?: {
    ephemeral_5m_input_tokens?: unknown;
    ephemeral_1h_input_tokens?: unknown;
  };
  output_tokens_details?: {
    thinking_tokens?: unknown;
  };
}

interface ClaudeLogRecord {
  type?: unknown;
  version?: unknown;
  sessionId?: unknown;
  timestamp?: unknown;
  cwd?: unknown;
  gitBranch?: unknown;
  isSidechain?: unknown;
  requestId?: unknown;
  uuid?: unknown;
  message?: {
    id?: unknown;
    model?: unknown;
    role?: unknown;
    usage?: ClaudeUsageRaw;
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

function extractTokens(usage: ClaudeUsageRaw): TokenCounts {
  const input = asNonNegInt(usage.input_tokens);
  const output = asNonNegInt(usage.output_tokens);
  const cacheRead = asNonNegInt(usage.cache_read_input_tokens);
  const totalCacheWrite = asNonNegInt(usage.cache_creation_input_tokens);

  let cacheWrite5m = 0;
  let cacheWrite1h = 0;

  if (usage.cache_creation && typeof usage.cache_creation === "object") {
    cacheWrite5m = asNonNegInt(usage.cache_creation.ephemeral_5m_input_tokens);
    cacheWrite1h = asNonNegInt(usage.cache_creation.ephemeral_1h_input_tokens);
    const accounted = cacheWrite5m + cacheWrite1h;
    if (totalCacheWrite > accounted) {
      cacheWrite5m += totalCacheWrite - accounted;
    }
  } else {
    cacheWrite5m = totalCacheWrite;
  }

  const reasoning = asNonNegInt(usage.output_tokens_details?.thinking_tokens);

  return {
    input,
    output,
    cacheRead,
    cacheWrite5m,
    cacheWrite1h,
    reasoning,
  };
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
        const pathParts = fullPath.split(sep);
        out.push({
          path: fullPath,
          sizeBytes: st.size,
          mtimeMs: st.mtimeMs,
          isSubagent: pathParts.includes("subagents"),
        });
      } catch {
        // File disappeared mid-scan; ignore cleanly.
      }
    }
  }
}

export class ClaudeCodeAdapter implements HarnessAdapter {
  readonly id = "claude-code";
  readonly displayName = "Claude Code";

  defaultRootDir(): string {
    return join(homedir(), ".claude", "projects");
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

    // Deduplicate multi-block & streaming updates by deterministic eventId,
    // keeping the record with the highest output / total tokens.
    const deduped = new Map<string, UsageEvent>();
    const machineAlias = resolveMachineAlias(context.machineRaw, context.privacy);

    for (let i = 0; i < lines.length; i++) {
      const rawLine = lines[i]?.trim();
      if (!rawLine) continue;

      let record: ClaudeLogRecord;
      try {
        const parsed: unknown = JSON.parse(rawLine);
        if (!parsed || typeof parsed !== "object") {
          skippedLines++;
          continue;
        }
        record = parsed as ClaudeLogRecord;
      } catch {
        skippedLines++;
        continue;
      }

      const version = asNonEmptyString(record.version);
      if (version) {
        detectedVersion = version;
      }

      // Only assistant messages with usage telemetry contribute token spend.
      const msg = record.message;
      if (!msg || typeof msg !== "object" || !msg.usage || typeof msg.usage !== "object") {
        continue;
      }
      if (record.type && record.type !== "assistant") {
        continue;
      }

      const model = asNonEmptyString(msg.model);
      if (!model || model === "<synthetic>") {
        continue;
      }

      const timestamp = normalizeTimestamp(record.timestamp);
      if (!timestamp) {
        skippedLines++;
        continue;
      }

      const tokens = extractTokens(msg.usage);
      if (totalTokens(tokens) === 0) {
        continue;
      }

      const sessionId = asNonEmptyString(record.sessionId) ?? "unknown-session";
      const messageId = asNonEmptyString(msg.id);
      const requestId = asNonEmptyString(record.requestId);
      const uuid = asNonEmptyString(record.uuid);

      const idParts =
        messageId && requestId
          ? [messageId, requestId]
          : messageId
            ? [sessionId, messageId]
            : requestId
              ? [sessionId, requestId]
              : uuid
                ? [sessionId, uuid]
                : [sessionId, timestamp, model, String(i)];

      const eventId = computeEventId(this.id, idParts);
      const { project, attribution } = resolveProjectAlias(
        asNonEmptyString(record.cwd),
        context.privacy,
      );
      const branch = resolveBranchAlias(asNonEmptyString(record.gitBranch), context.privacy);
      const estimate = context.prices.estimate(model, tokens);

      const candidate = UsageEventSchema.parse({
        schemaVersion: 1,
        eventId,
        timestamp,
        harness: this.id,
        harnessVersion: version,
        machine: machineAlias,
        project,
        branch,
        sessionId,
        isSubagent: Boolean(context.isSubagent || record.isSidechain === true),
        model,
        tokens,
        estimatedCostUsd: estimate.estimatedCostUsd,
        pricingStatus: estimate.pricingStatus,
        attribution,
      });

      const existing = deduped.get(eventId);
      if (!existing) {
        deduped.set(eventId, candidate);
      } else {
        // Keep the most complete streaming record (higher output tokens, then higher total tokens).
        const candidateBetter =
          candidate.tokens.output > existing.tokens.output ||
          (candidate.tokens.output === existing.tokens.output &&
            totalTokens(candidate.tokens) > totalTokens(existing.tokens));
        if (candidateBetter) {
          deduped.set(eventId, candidate);
        }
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

export const claudeCodeAdapter = new ClaudeCodeAdapter();
