import {
  type PriceCatalog,
  type PrivacyConfig,
  type TokenCounts,
  type UsageEvent,
  UsageEventSchema,
  computeEventId,
  resolveBranchAlias,
  resolveMachineAlias,
  resolveProjectAlias,
  totalTokens,
} from "@quotawarden/core";

interface OtlpAnyValue {
  stringValue?: string;
  intValue?: string | number;
  doubleValue?: number;
  boolValue?: boolean;
}

interface OtlpKeyValue {
  key: string;
  value?: OtlpAnyValue;
}

interface OtlpResource {
  attributes?: OtlpKeyValue[];
}

interface OtlpLogRecord {
  timeUnixNano?: string | number;
  observedTimeUnixNano?: string | number;
  attributes?: OtlpKeyValue[];
}

interface OtlpLogsPayload {
  resourceLogs?: Array<{
    resource?: OtlpResource;
    scopeLogs?: Array<{
      scope?: { name?: string; version?: string };
      logRecords?: OtlpLogRecord[];
    }>;
  }>;
}

interface OtlpNumberDataPoint {
  timeUnixNano?: string | number;
  asInt?: string | number;
  asDouble?: number;
  attributes?: OtlpKeyValue[];
}

interface OtlpMetricsPayload {
  resourceMetrics?: Array<{
    resource?: OtlpResource;
    scopeMetrics?: Array<{
      scope?: { name?: string; version?: string };
      metrics?: Array<{
        name?: string;
        sum?: { dataPoints?: OtlpNumberDataPoint[] };
        gauge?: { dataPoints?: OtlpNumberDataPoint[] };
      }>;
    }>;
  }>;
}

function readAttrMap(attrs?: readonly OtlpKeyValue[]): Map<string, string | number | boolean> {
  const map = new Map<string, string | number | boolean>();
  if (!Array.isArray(attrs)) return map;
  for (const kv of attrs) {
    if (!kv || typeof kv.key !== "string" || !kv.value) continue;
    const v = kv.value;
    if (typeof v.stringValue === "string") {
      map.set(kv.key, v.stringValue);
    } else if (typeof v.intValue === "number") {
      map.set(kv.key, v.intValue);
    } else if (typeof v.intValue === "string" && v.intValue.trim() !== "") {
      const n = Number(v.intValue);
      if (Number.isFinite(n)) map.set(kv.key, n);
    } else if (typeof v.doubleValue === "number" && Number.isFinite(v.doubleValue)) {
      map.set(kv.key, v.doubleValue);
    } else if (typeof v.boolValue === "boolean") {
      map.set(kv.key, v.boolValue);
    }
  }
  return map;
}

function getStr(
  map: Map<string, string | number | boolean>,
  keys: readonly string[],
): string | null {
  for (const k of keys) {
    const val = map.get(k);
    if (typeof val === "string" && val.trim().length > 0) {
      return val.trim();
    }
  }
  return null;
}

function getNum(map: Map<string, string | number | boolean>, keys: readonly string[]): number {
  for (const k of keys) {
    const val = map.get(k);
    if (typeof val === "number" && Number.isFinite(val) && val >= 0) {
      return Math.trunc(val);
    }
    if (typeof val === "string") {
      const n = Number(val);
      if (Number.isFinite(n) && n >= 0) return Math.trunc(n);
    }
  }
  return 0;
}

function nanoToIso(raw: string | number | undefined, fallback: Date): string {
  if (raw === undefined) return fallback.toISOString();
  const str = String(raw).trim();
  if (!str) return fallback.toISOString();
  try {
    const ms = Number(BigInt(str) / 1_000_000n);
    if (Number.isFinite(ms) && ms > 0) {
      return new Date(ms).toISOString();
    }
  } catch {
    const n = Number(str);
    if (Number.isFinite(n) && n > 0) {
      return new Date(Math.trunc(n / 1_000_000)).toISOString();
    }
  }
  return fallback.toISOString();
}

function inferHarness(serviceName: string | null, eventName: string | null): string {
  const hint = `${serviceName ?? ""} ${eventName ?? ""}`.toLowerCase();
  if (hint.includes("claude")) return "claude-code";
  if (hint.includes("codex")) return "codex";
  if (hint.includes("opencode")) return "opencode";
  return serviceName ? `otlp:${serviceName.slice(0, 48)}` : "otlp";
}

export interface OtlpParseContext {
  privacy: PrivacyConfig;
  prices?: PriceCatalog;
  now?: Date;
}

/**
 * Parses OTLP/HTTP JSON logs (`POST /v1/logs`) into strictly validated UsageEvents.
 * Ignores log `body` and prompt/response attributes completely so no prompt text enters the store.
 */
export function parseOtlpLogs(payload: unknown, ctx: OtlpParseContext): UsageEvent[] {
  if (!payload || typeof payload !== "object") return [];
  const data = payload as OtlpLogsPayload;
  if (!Array.isArray(data.resourceLogs)) return [];

  const now = ctx.now ?? new Date();
  const events: UsageEvent[] = [];

  for (const rl of data.resourceLogs) {
    const resAttrs = readAttrMap(rl.resource?.attributes);
    const serviceName = getStr(resAttrs, ["service.name"]);
    const serviceVersion = getStr(resAttrs, ["service.version"]);
    const rawHost = getStr(resAttrs, ["host.name", "host.id", "machine"]);
    const resProject = getStr(resAttrs, ["project", "cwd", "working_directory"]);

    for (const sl of rl.scopeLogs ?? []) {
      const scopeVer = sl.scope?.version ?? serviceVersion;
      for (let i = 0; i < (sl.logRecords ?? []).length; i++) {
        const rec = sl.logRecords?.[i];
        if (!rec) continue;
        const attrs = readAttrMap(rec.attributes);

        const eventName = getStr(attrs, ["event.name", "name"]);
        const model = getStr(attrs, ["model", "gen_ai.response.model", "gen_ai.request.model"]);
        if (!model) continue;

        const tokens: TokenCounts = {
          input: getNum(attrs, ["input_tokens", "gen_ai.usage.input_tokens"]),
          output: getNum(attrs, ["output_tokens", "gen_ai.usage.output_tokens"]),
          cacheRead: getNum(attrs, [
            "cache_read_tokens",
            "cache_read_input_tokens",
            "gen_ai.usage.cache_read.input_tokens",
          ]),
          cacheWrite5m: getNum(attrs, [
            "cache_creation_tokens",
            "cache_creation_input_tokens",
            "gen_ai.usage.cache_creation.input_tokens",
          ]),
          cacheWrite1h: getNum(attrs, ["cache_creation_1h_tokens"]),
          reasoning: getNum(attrs, ["reasoning_tokens", "thinking_tokens"]),
        };

        if (totalTokens(tokens) === 0) continue;

        const harness = inferHarness(serviceName, eventName);
        const timestamp = nanoToIso(rec.timeUnixNano ?? rec.observedTimeUnixNano, now);
        const sessionId =
          getStr(attrs, ["session.id", "session_id", "gen_ai.conversation.id"]) ?? "otlp-session";
        const requestId = getStr(attrs, ["request.id", "request_id", "gen_ai.response.id"]);
        const rawProject = getStr(attrs, ["project", "cwd", "working_directory"]) ?? resProject;
        const rawBranch = getStr(attrs, ["git.branch", "branch"]);

        const machine = resolveMachineAlias(
          getStr(attrs, ["host.name", "machine"]) ?? rawHost,
          ctx.privacy,
        );
        const { project, attribution } = resolveProjectAlias(rawProject, ctx.privacy);
        const branch = resolveBranchAlias(rawBranch, ctx.privacy);

        const eventId = computeEventId(
          harness,
          requestId
            ? ["otlp-log", sessionId, requestId]
            : [
                "otlp-log",
                sessionId,
                timestamp,
                model,
                String(tokens.input),
                String(tokens.output),
                String(i),
              ],
        );

        const estimate = ctx.prices?.estimate(model, tokens) ?? {
          estimatedCostUsd: null,
          pricingStatus: "unpriced" as const,
        };

        events.push(
          UsageEventSchema.parse({
            schemaVersion: 1,
            eventId,
            timestamp,
            harness,
            harnessVersion: scopeVer,
            machine,
            project,
            branch,
            sessionId,
            isSubagent: false,
            model,
            tokens,
            estimatedCostUsd: estimate.estimatedCostUsd,
            pricingStatus: estimate.pricingStatus,
            attribution,
          }),
        );
      }
    }
  }

  return events;
}

/**
 * Parses OTLP/HTTP JSON token usage metrics (`POST /v1/metrics`), grouping
 * token-type data points (input/output/cacheRead/cacheCreation) that share the
 * same timestamp + session + model into a single normalized UsageEvent.
 */
export function parseOtlpMetrics(payload: unknown, ctx: OtlpParseContext): UsageEvent[] {
  if (!payload || typeof payload !== "object") return [];
  const data = payload as OtlpMetricsPayload;
  if (!Array.isArray(data.resourceMetrics)) return [];

  const now = ctx.now ?? new Date();
  const grouped = new Map<
    string,
    {
      harness: string;
      harnessVersion: string | null;
      timestamp: string;
      machine: string;
      project: string;
      attribution: "attributed" | "unattributed";
      branch: string | null;
      sessionId: string;
      model: string;
      tokens: TokenCounts;
    }
  >();

  for (const rm of data.resourceMetrics) {
    const resAttrs = readAttrMap(rm.resource?.attributes);
    const serviceName = getStr(resAttrs, ["service.name"]);
    const serviceVersion = getStr(resAttrs, ["service.version"]);
    const rawHost = getStr(resAttrs, ["host.name", "host.id", "machine"]);
    const resProject = getStr(resAttrs, ["project", "cwd"]);

    for (const sm of rm.scopeMetrics ?? []) {
      const scopeVer = sm.scope?.version ?? serviceVersion;
      for (const metric of sm.metrics ?? []) {
        const mName = metric.name ?? "";
        if (mName !== "claude_code.token.usage" && mName !== "gen_ai.client.token.usage") {
          continue;
        }
        const points = metric.sum?.dataPoints ?? metric.gauge?.dataPoints ?? [];
        for (const dp of points) {
          const attrs = readAttrMap(dp.attributes);
          const model = getStr(attrs, ["model", "gen_ai.response.model", "gen_ai.request.model"]);
          if (!model) continue;

          const rawVal = dp.asInt !== undefined ? Number(dp.asInt) : (dp.asDouble ?? 0);
          if (!Number.isFinite(rawVal) || rawVal <= 0) continue;
          const count = Math.trunc(rawVal);

          const tokenType = (getStr(attrs, ["type", "gen_ai.token.type"]) ?? "input").toLowerCase();

          const harness = inferHarness(serviceName, mName);
          const timestamp = nanoToIso(dp.timeUnixNano, now);
          const sessionId =
            getStr(attrs, ["session.id", "session_id", "gen_ai.conversation.id"]) ?? "otlp-metric";
          const rawProject = getStr(attrs, ["project", "cwd"]) ?? resProject;
          const rawBranch = getStr(attrs, ["git.branch", "branch"]);

          const machine = resolveMachineAlias(
            getStr(attrs, ["host.name", "machine"]) ?? rawHost,
            ctx.privacy,
          );
          const { project, attribution } = resolveProjectAlias(rawProject, ctx.privacy);
          const branch = resolveBranchAlias(rawBranch, ctx.privacy);

          const key = `${harness}|${sessionId}|${timestamp}|${model}|${machine}|${project}`;
          const bucket = grouped.get(key) ?? {
            harness,
            harnessVersion: scopeVer,
            timestamp,
            machine,
            project,
            attribution,
            branch,
            sessionId,
            model,
            tokens: {
              input: 0,
              output: 0,
              cacheRead: 0,
              cacheWrite5m: 0,
              cacheWrite1h: 0,
              reasoning: 0,
            },
          };

          if (tokenType === "output") {
            bucket.tokens.output += count;
          } else if (tokenType === "cacheread" || tokenType === "cache_read") {
            bucket.tokens.cacheRead += count;
          } else if (
            tokenType === "cachecreation" ||
            tokenType === "cache_creation" ||
            tokenType === "cache_write"
          ) {
            bucket.tokens.cacheWrite5m += count;
          } else if (tokenType === "reasoning" || tokenType === "thinking") {
            bucket.tokens.reasoning += count;
          } else {
            bucket.tokens.input += count;
          }

          grouped.set(key, bucket);
        }
      }
    }
  }

  const events: UsageEvent[] = [];
  for (const [key, b] of grouped) {
    if (totalTokens(b.tokens) === 0) continue;
    const estimate = ctx.prices?.estimate(b.model, b.tokens) ?? {
      estimatedCostUsd: null,
      pricingStatus: "unpriced" as const,
    };
    const eventId = computeEventId(b.harness, ["otlp-metric", key]);
    events.push(
      UsageEventSchema.parse({
        schemaVersion: 1,
        eventId,
        timestamp: b.timestamp,
        harness: b.harness,
        harnessVersion: b.harnessVersion,
        machine: b.machine,
        project: b.project,
        branch: b.branch,
        sessionId: b.sessionId,
        isSubagent: false,
        model: b.model,
        tokens: b.tokens,
        estimatedCostUsd: estimate.estimatedCostUsd,
        pricingStatus: estimate.pricingStatus,
        attribution: b.attribution,
      }),
    );
  }

  return events;
}
