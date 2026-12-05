import { type IncomingMessage, type Server, type ServerResponse, createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { hostname } from "node:os";
import {
  type BudgetPolicy,
  type PriceCatalog,
  type TokenCounts,
  UsageEventSchema,
  computeEventId,
  evaluateBudgets,
  getWindowStart,
  resolveMachineAlias,
  resolveProjectAlias,
  shortHash,
  totalTokens,
} from "@quotawarden/core";
import type { UsageStore } from "@quotawarden/store";

export interface ProxyOptions {
  store: UsageStore;
  policy: BudgetPolicy;
  prices: PriceCatalog;
  openaiUpstream?: string;
  anthropicUpstream?: string;
  /** Optional hard daily USD spend cap per API key (hashed). */
  keyDailyLimitUsd?: number;
  machineRaw?: string;
  version?: string;
  nowFn?: () => Date;
  fetchImpl?: typeof globalThis.fetch;
}

type ProviderKind = "openai" | "anthropic";

interface ExtractedUsage {
  model: string | null;
  responseId: string | null;
  tokens: TokenCounts;
}

function asInt(v: unknown): number {
  return typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.trunc(v) : 0;
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  const body = `${JSON.stringify(payload)}\n`;
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(body),
  });
  res.end(body);
}

async function readRawBody(req: IncomingMessage, maxBytes = 25 * 1024 * 1024): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes) {
      throw Object.assign(new Error("Request body too large"), { statusCode: 413 });
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks);
}

function extractKeyFingerprint(req: IncomingMessage): string {
  const auth = req.headers.authorization;
  const xApiKey = req.headers["x-api-key"];
  const raw =
    typeof xApiKey === "string" && xApiKey.trim()
      ? xApiKey.trim()
      : typeof auth === "string" && auth.trim()
        ? auth.replace(/^Bearer\s+/i, "").trim()
        : "anonymous";
  return `key-${shortHash(raw)}`;
}

function extractUsageFromJson(provider: ProviderKind, obj: unknown): ExtractedUsage | null {
  if (!obj || typeof obj !== "object") return null;
  const rec = obj as Record<string, unknown>;
  const usage = rec.usage as Record<string, unknown> | undefined;
  if (!usage || typeof usage !== "object") return null;

  const model = typeof rec.model === "string" ? rec.model : null;
  const responseId = typeof rec.id === "string" ? rec.id : null;

  if (provider === "anthropic") {
    const cacheCreation = usage.cache_creation as Record<string, unknown> | undefined;
    const totalCacheWr = asInt(usage.cache_creation_input_tokens);
    let cacheWrite5m = 0;
    let cacheWrite1h = 0;
    if (cacheCreation && typeof cacheCreation === "object") {
      cacheWrite5m = asInt(cacheCreation.ephemeral_5m_input_tokens);
      cacheWrite1h = asInt(cacheCreation.ephemeral_1h_input_tokens);
      if (totalCacheWr > cacheWrite5m + cacheWrite1h) {
        cacheWrite5m += totalCacheWr - (cacheWrite5m + cacheWrite1h);
      }
    } else {
      cacheWrite5m = totalCacheWr;
    }

    const tokens: TokenCounts = {
      input: asInt(usage.input_tokens),
      output: asInt(usage.output_tokens),
      cacheRead: asInt(usage.cache_read_input_tokens),
      cacheWrite5m,
      cacheWrite1h,
      reasoning: 0,
    };
    return totalTokens(tokens) > 0 ? { model, responseId, tokens } : null;
  }

  // OpenAI Chat Completions OR Responses API usage shape
  const rawInput = asInt(usage.prompt_tokens) || asInt(usage.input_tokens);
  const output = asInt(usage.completion_tokens) || asInt(usage.output_tokens);
  const promptDetails = (usage.prompt_tokens_details ?? usage.input_tokens_details) as
    | Record<string, unknown>
    | undefined;
  const completionDetails = (usage.completion_tokens_details ?? usage.output_tokens_details) as
    | Record<string, unknown>
    | undefined;

  const cacheRead = asInt(promptDetails?.cached_tokens);
  const uncachedInput = Math.max(0, rawInput - cacheRead);
  const reasoning = asInt(completionDetails?.reasoning_tokens);

  const tokens: TokenCounts = {
    input: uncachedInput,
    output,
    cacheRead,
    cacheWrite5m: 0,
    cacheWrite1h: 0,
    reasoning,
  };
  return totalTokens(tokens) > 0 ? { model, responseId, tokens } : null;
}

class SseUsageAccumulator {
  private buffer = "";
  private model: string | null = null;
  private responseId: string | null = null;
  private tokens: TokenCounts = {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite5m: 0,
    cacheWrite1h: 0,
    reasoning: 0,
  };

  constructor(private readonly provider: ProviderKind) {}

  pushChunk(text: string): void {
    this.buffer += text;
    let idx = this.buffer.indexOf("\n");
    while (idx !== -1) {
      const line = this.buffer.slice(0, idx).trim();
      this.buffer = this.buffer.slice(idx + 1);
      if (line.startsWith("data:")) {
        const dataStr = line.slice(5).trim();
        if (dataStr && dataStr !== "[DONE]") {
          this.processJsonLine(dataStr);
        }
      }
      idx = this.buffer.indexOf("\n");
    }
  }

  private processJsonLine(dataStr: string): void {
    let obj: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(dataStr);
      if (!parsed || typeof parsed !== "object") return;
      obj = parsed as Record<string, unknown>;
    } catch {
      return;
    }

    if (this.provider === "anthropic") {
      if (obj.type === "message_start" && obj.message && typeof obj.message === "object") {
        const msg = obj.message as Record<string, unknown>;
        if (typeof msg.model === "string") this.model = msg.model;
        if (typeof msg.id === "string") this.responseId = msg.id;
        const extracted = extractUsageFromJson("anthropic", msg);
        if (extracted) {
          this.tokens.input = Math.max(this.tokens.input, extracted.tokens.input);
          this.tokens.output = Math.max(this.tokens.output, extracted.tokens.output);
          this.tokens.cacheRead = Math.max(this.tokens.cacheRead, extracted.tokens.cacheRead);
          this.tokens.cacheWrite5m = Math.max(
            this.tokens.cacheWrite5m,
            extracted.tokens.cacheWrite5m,
          );
          this.tokens.cacheWrite1h = Math.max(
            this.tokens.cacheWrite1h,
            extracted.tokens.cacheWrite1h,
          );
        }
      } else if (obj.type === "message_delta" && obj.usage && typeof obj.usage === "object") {
        const u = obj.usage as Record<string, unknown>;
        this.tokens.output = Math.max(this.tokens.output, asInt(u.output_tokens));
      }
      return;
    }

    if (typeof obj.model === "string") this.model = obj.model;
    if (typeof obj.id === "string") this.responseId = obj.id;
    const extracted = extractUsageFromJson("openai", obj);
    if (extracted) {
      this.tokens = extracted.tokens;
    }
  }

  finish(): ExtractedUsage | null {
    return totalTokens(this.tokens) > 0
      ? { model: this.model, responseId: this.responseId, tokens: this.tokens }
      : null;
  }
}

export class QuotaWardenProxy {
  private readonly store: UsageStore;
  private readonly policy: BudgetPolicy;
  private readonly prices: PriceCatalog;
  private readonly openaiUpstream: string;
  private readonly anthropicUpstream: string;
  private readonly keyDailyLimitUsd?: number;
  private readonly machineRaw: string;
  private readonly version: string;
  private readonly nowFn: () => Date;
  private readonly fetchImpl: typeof globalThis.fetch;
  private readonly server: Server;

  constructor(options: ProxyOptions) {
    this.store = options.store;
    this.policy = options.policy;
    this.prices = options.prices;
    this.openaiUpstream = (options.openaiUpstream ?? "https://api.openai.com").replace(/\/+$/, "");
    this.anthropicUpstream = (options.anthropicUpstream ?? "https://api.anthropic.com").replace(
      /\/+$/,
      "",
    );
    this.keyDailyLimitUsd = options.keyDailyLimitUsd;
    this.machineRaw = options.machineRaw ?? hostname();
    this.version = options.version ?? "0.1.0";
    this.nowFn = options.nowFn ?? (() => new Date());
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;

    this.server = createServer((req, res) => {
      this.handleRequest(req, res).catch((err: unknown) => {
        const status =
          typeof err === "object" && err !== null && "statusCode" in err
            ? Number((err as { statusCode: number }).statusCode)
            : 502;
        const message = err instanceof Error ? err.message : "Proxy error";
        if (!res.headersSent) {
          sendJson(res, status, { error: { type: "quotawarden_proxy_error", message } });
        }
      });
    });
  }

  private checkBlockReason(keyId: string, now: Date): string | null {
    if (process.env.QUOTAWARDEN_DISABLE === "1" || process.env.QUOTAWARDEN_DISABLE === "true") {
      return null;
    }
    if (this.store.getPauseState(now).paused) {
      return null;
    }

    // 1. Check hard per-key daily USD limit if configured
    if (this.keyDailyLimitUsd !== undefined && this.keyDailyLimitUsd > 0) {
      const dayStartMs = getWindowStart(now, "day").getTime();
      const keyEvents = this.store.queryEvents({
        sinceMs: dayStartMs,
        untilMs: now.getTime(),
        sessionId: keyId,
      });
      const spent = keyEvents.reduce((acc, ev) => acc + (ev.estimatedCostUsd ?? 0), 0);
      if (spent >= this.keyDailyLimitUsd) {
        return `API key (${keyId}) exceeded hard daily spend cap: $${spent.toFixed(2)} est. / $${this.keyDailyLimitUsd.toFixed(2)} est.`;
      }
    }

    // 2. Check configured policy.yaml budgets
    const sinceMs = now.getTime() - 8 * 24 * 60 * 60 * 1000;
    const recent = this.store.queryEvents({ sinceMs, untilMs: now.getTime() });
    const decisions = evaluateBudgets(this.policy, recent, { now });
    const blocked = decisions.find((d) => d.status === "block");
    if (blocked) {
      return (
        blocked.reason ??
        `Budget '${blocked.budgetName}' (${blocked.window}) exceeded (${blocked.current}/${blocked.limit} ${blocked.unit}).`
      );
    }

    return null;
  }

  private recordUsage(params: {
    provider: ProviderKind;
    keyId: string;
    projectHeader: string | null;
    requestedModel: string | null;
    extracted: ExtractedUsage;
    now: Date;
  }): void {
    const model = params.extracted.model ?? params.requestedModel ?? `${params.provider}-unknown`;
    const machine = resolveMachineAlias(this.machineRaw, this.policy.privacy);
    const { project, attribution } = resolveProjectAlias(params.projectHeader, this.policy.privacy);
    const estimate = this.prices.estimate(model, params.extracted.tokens);
    const eventId = computeEventId(`proxy:${params.provider}`, [
      params.keyId,
      params.extracted.responseId ?? `${params.now.toISOString()}-${Math.random()}`,
    ]);

    const ev = UsageEventSchema.parse({
      schemaVersion: 1,
      eventId,
      timestamp: params.now.toISOString(),
      harness: `proxy:${params.provider}`,
      harnessVersion: this.version,
      machine,
      project,
      branch: null,
      sessionId: params.keyId,
      isSubagent: false,
      model,
      tokens: params.extracted.tokens,
      estimatedCostUsd: estimate.estimatedCostUsd,
      pricingStatus: estimate.pricingStatus,
      attribution,
    });

    this.store.upsertEvents([ev]);
  }

  private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const method = req.method ?? "GET";
    const url = new URL(req.url ?? "/", "http://localhost");
    const pathname = url.pathname;

    if (method === "GET" && pathname === "/health") {
      sendJson(res, 200, { ok: true, service: "quotawarden-proxy", version: this.version });
      return;
    }

    let provider: ProviderKind | null = null;
    let upstreamBase = "";
    if (pathname.startsWith("/v1/messages")) {
      provider = "anthropic";
      upstreamBase = this.anthropicUpstream;
    } else if (
      pathname.startsWith("/v1/chat/completions") ||
      pathname.startsWith("/v1/responses")
    ) {
      provider = "openai";
      upstreamBase = this.openaiUpstream;
    }

    if (!provider || method !== "POST") {
      sendJson(res, 404, {
        error: {
          type: "not_found",
          message:
            "Unsupported proxy route. Supported: POST /v1/messages (Anthropic), POST /v1/chat/completions and /v1/responses (OpenAI).",
        },
      });
      return;
    }

    const now = this.nowFn();
    const keyId = extractKeyFingerprint(req);
    const blockReason = this.checkBlockReason(keyId, now);
    if (blockReason) {
      sendJson(res, 429, {
        error: {
          type: "quotawarden_budget_exceeded",
          message: `QuotaWarden proxy blocked request: ${blockReason} Pause via 'quotawarden pause' to override.`,
        },
      });
      return;
    }

    const rawBody = await readRawBody(req);
    let requestedModel: string | null = null;
    try {
      const parsed = JSON.parse(rawBody.toString("utf8")) as { model?: unknown };
      if (typeof parsed.model === "string") {
        requestedModel = parsed.model;
      }
    } catch {
      // Forward raw body even if non-JSON
    }

    const forwardHeaders: Record<string, string> = {};
    for (const [k, v] of Object.entries(req.headers)) {
      const lower = k.toLowerCase();
      if (
        lower === "host" ||
        lower === "connection" ||
        lower === "content-length" ||
        lower === "transfer-encoding" ||
        lower === "x-quotawarden-project"
      ) {
        continue;
      }
      if (typeof v === "string") {
        forwardHeaders[k] = v;
      } else if (Array.isArray(v)) {
        forwardHeaders[k] = v.join(", ");
      }
    }

    const projectHeader =
      typeof req.headers["x-quotawarden-project"] === "string"
        ? req.headers["x-quotawarden-project"]
        : null;

    const upstreamUrl = `${upstreamBase}${pathname}${url.search}`;
    const upstreamRes = await this.fetchImpl(upstreamUrl, {
      method: "POST",
      headers: forwardHeaders,
      body: new Uint8Array(rawBody),
    });

    const contentType = upstreamRes.headers.get("content-type") ?? "application/json";
    const respHeaders: Record<string, string> = { "content-type": contentType };
    const reqIdHeader =
      upstreamRes.headers.get("x-request-id") ?? upstreamRes.headers.get("request-id");
    if (reqIdHeader) {
      respHeaders["x-request-id"] = reqIdHeader;
    }

    // SSE streaming pass-through
    if (contentType.includes("text/event-stream") && upstreamRes.body) {
      res.writeHead(upstreamRes.status, {
        ...respHeaders,
        "cache-control": "no-cache",
      });
      const acc = new SseUsageAccumulator(provider);
      const decoder = new TextDecoder();
      const reader = upstreamRes.body.getReader();
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          res.write(value);
          acc.pushChunk(decoder.decode(value, { stream: true }));
        }
      } finally {
        res.end();
      }
      const extracted = acc.finish();
      if (extracted) {
        this.recordUsage({
          provider,
          keyId,
          projectHeader,
          requestedModel,
          extracted,
          now: this.nowFn(),
        });
      }
      return;
    }

    // Non-streaming response
    const respBuf = Buffer.from(await upstreamRes.arrayBuffer());
    res.writeHead(upstreamRes.status, {
      ...respHeaders,
      "content-length": String(respBuf.length),
    });
    res.end(respBuf);

    if (upstreamRes.ok && contentType.includes("application/json")) {
      try {
        const parsed: unknown = JSON.parse(respBuf.toString("utf8"));
        const extracted = extractUsageFromJson(provider, parsed);
        if (extracted) {
          this.recordUsage({
            provider,
            keyId,
            projectHeader,
            requestedModel,
            extracted,
            now: this.nowFn(),
          });
        }
      } catch {
        // Never fail client response on usage parse error
      }
    }
  }

  async listen(
    port = 4319,
    host = "127.0.0.1",
  ): Promise<{ host: string; port: number; url: string }> {
    await new Promise<void>((resolve, reject) => {
      this.server.once("error", reject);
      this.server.listen(port, host, () => {
        this.server.off("error", reject);
        resolve();
      });
    });
    const addr = this.server.address() as AddressInfo;
    return {
      host: addr.address,
      port: addr.port,
      url: `http://${addr.address}:${addr.port}`,
    };
  }

  async close(): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      this.server.close((err) => (err ? reject(err) : resolve()));
    });
  }
}
