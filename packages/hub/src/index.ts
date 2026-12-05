import { type IncomingMessage, type Server, type ServerResponse, createServer } from "node:http";
import type { AddressInfo } from "node:net";
import {
  type BudgetPolicy,
  type BudgetStateSnapshot,
  type PriceCatalog,
  UsageEventSchema,
  evaluateBudgets,
  getWindowStart,
  highestStatus,
  totalTokens,
} from "@quotawarden/core";
import type { AlertDispatcher } from "@quotawarden/sinks";
import type { AggregateReport, GroupByDimension, UsageStore } from "@quotawarden/store";
import { z } from "zod";
import { handleMcpRequest } from "./mcp.js";
import { parseOtlpLogs, parseOtlpMetrics } from "./otlp.js";
import { renderDashboardHtml } from "./ui.js";

const IngestPayloadSchema = z
  .object({
    events: z.array(UsageEventSchema).max(5000),
  })
  .strict();

const PausePayloadSchema = z
  .object({
    durationMs: z
      .number()
      .int()
      .positive()
      .max(30 * 24 * 60 * 60 * 1000)
      .optional(),
    reason: z.string().max(256).optional(),
  })
  .strict();

const VALID_GROUP_BY = new Set<GroupByDimension>([
  "project",
  "machine",
  "model",
  "harness",
  "session",
]);

export interface HubOptions {
  store: UsageStore;
  policy: BudgetPolicy;
  prices?: PriceCatalog;
  version?: string;
  dispatcher?: AlertDispatcher;
  /** If true, require a valid collector bearer token on ingest/control endpoints even if no tokens exist yet. */
  requireAuth?: boolean;
  /** Maximum JSON request body size in bytes (default 5 MiB). */
  maxBodyBytes?: number;
  nowFn?: () => Date;
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  const body = `${JSON.stringify(payload)}\n`;
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(body),
  });
  res.end(body);
}

function sendText(res: ServerResponse, status: number, contentType: string, body: string): void {
  res.writeHead(status, {
    "content-type": contentType,
    "content-length": Buffer.byteLength(body),
  });
  res.end(body);
}

function csvEscape(val: string | number | boolean | null): string {
  if (val === null) return "";
  const str = String(val);
  if (/[",\r\n]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

async function readJsonBody(req: IncomingMessage, maxBytes: number): Promise<unknown> {
  const chunks: Buffer[] = [];
  let total = 0;

  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes) {
      throw Object.assign(new Error("Payload too large"), { statusCode: 413 });
    }
    chunks.push(buf);
  }

  const text = Buffer.concat(chunks).toString("utf8").trim();
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch {
    throw Object.assign(new Error("Invalid JSON body"), { statusCode: 400 });
  }
}

function extractBearer(req: IncomingMessage): string | null {
  const header = req.headers.authorization;
  if (!header) return null;
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  return match?.[1]?.trim() ?? null;
}

export class QuotaWardenHub {
  private readonly store: UsageStore;
  private readonly policy: BudgetPolicy;
  private readonly prices?: PriceCatalog;
  private readonly version: string;
  private readonly dispatcher?: AlertDispatcher;
  private readonly requireAuth?: boolean;
  private readonly maxBodyBytes: number;
  private readonly nowFn: () => Date;
  private readonly server: Server;
  private readonly dashboardHtml: string;

  constructor(options: HubOptions) {
    this.store = options.store;
    this.policy = options.policy;
    this.prices = options.prices;
    this.version = options.version ?? "0.1.0";
    this.dispatcher = options.dispatcher;
    this.requireAuth = options.requireAuth;
    this.maxBodyBytes = options.maxBodyBytes ?? 5 * 1024 * 1024;
    this.nowFn = options.nowFn ?? (() => new Date());
    this.dashboardHtml = renderDashboardHtml();
    this.server = createServer((req, res) => {
      this.handleRequest(req, res).catch((err: unknown) => {
        const status =
          typeof err === "object" && err !== null && "statusCode" in err
            ? Number((err as { statusCode: number }).statusCode)
            : 500;
        const msg = err instanceof Error ? err.message : "Internal server error";
        if (!res.headersSent) {
          sendJson(res, status, { error: msg });
        }
      });
    });
  }

  private isAuthEnforced(): boolean {
    if (this.requireAuth !== undefined) {
      return this.requireAuth;
    }
    return this.store.hasAnyCollectorTokens();
  }

  private checkCollectorAuth(req: IncomingMessage): boolean {
    if (!this.isAuthEnforced()) {
      return true;
    }
    const token = extractBearer(req);
    if (!token) return false;
    return this.store.verifyCollectorToken(token, this.nowFn()) !== null;
  }

  computeBudgetState(now: Date = this.nowFn()): BudgetStateSnapshot {
    const sinceMs = now.getTime() - 8 * 24 * 60 * 60 * 1000;
    const events = this.store.queryEvents({ sinceMs, untilMs: now.getTime() });
    const decisions = evaluateBudgets(this.policy, events, { now });
    const pause = this.store.getPauseState(now);
    const overallStatus = highestStatus(decisions.map((d) => d.status));

    return {
      schemaVersion: 1,
      generatedAt: now.toISOString(),
      paused: pause.paused,
      pauseUntil: pause.pauseUntil,
      pauseReason: pause.pauseReason,
      overallStatus,
      decisions,
    };
  }

  computeSummary(period: "today" | "week" | "all", groupBy: GroupByDimension): AggregateReport {
    const now = this.nowFn();
    const since =
      period === "today"
        ? getWindowStart(now, "day")
        : period === "week"
          ? getWindowStart(now, "week")
          : new Date(0);
    return this.store.aggregate({ since, until: now, groupBy });
  }

  private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const method = req.method ?? "GET";
    const url = new URL(req.url ?? "/", "http://localhost");
    const pathname = url.pathname;

    if (method === "GET" && pathname === "/health") {
      sendJson(res, 200, {
        ok: true,
        service: "quotawarden-hub",
        version: this.version,
        eventsStored: this.store.countEvents(),
      });
      return;
    }

    if (method === "GET" && pathname === "/") {
      sendText(res, 200, "text/html; charset=utf-8", this.dashboardHtml);
      return;
    }

    if (method === "POST" && pathname === "/v1/ingest") {
      if (!this.checkCollectorAuth(req)) {
        sendJson(res, 401, { error: "Unauthorized: valid collector bearer token required" });
        return;
      }
      const rawBody = await readJsonBody(req, this.maxBodyBytes);
      const parsed = IngestPayloadSchema.safeParse(rawBody);
      if (!parsed.success) {
        sendJson(res, 400, {
          error: "Invalid usage event payload",
          details: parsed.error.issues.slice(0, 5),
        });
        return;
      }

      const { insertedOrUpdated } = this.store.upsertEvents(parsed.data.events);
      const now = this.nowFn();
      const snapshot = this.computeBudgetState(now);

      let alertsTriggered = 0;
      if (this.dispatcher && !snapshot.paused) {
        const dispatchRes = await this.dispatcher.processDecisions(snapshot.decisions, now);
        alertsTriggered = dispatchRes.alertsTriggered;
      }

      sendJson(res, 200, {
        accepted: parsed.data.events.length,
        upserted: insertedOrUpdated,
        alertsTriggered,
        snapshot,
      });
      return;
    }

    if (
      method === "POST" &&
      (pathname === "/v1/logs" ||
        pathname === "/v1/otlp/logs" ||
        pathname === "/v1/metrics" ||
        pathname === "/v1/otlp/metrics")
    ) {
      if (!this.checkCollectorAuth(req)) {
        sendJson(res, 401, { error: "Unauthorized: valid collector bearer token required" });
        return;
      }
      const rawBody = await readJsonBody(req, this.maxBodyBytes);
      const now = this.nowFn();
      const events = pathname.endsWith("/logs")
        ? parseOtlpLogs(rawBody, { privacy: this.policy.privacy, prices: this.prices, now })
        : parseOtlpMetrics(rawBody, { privacy: this.policy.privacy, prices: this.prices, now });

      if (events.length > 0) {
        this.store.upsertEvents(events);
        const snapshot = this.computeBudgetState(now);
        if (this.dispatcher && !snapshot.paused) {
          await this.dispatcher.processDecisions(snapshot.decisions, now);
        }
      }

      // Standard OTLP/HTTP JSON success response
      sendJson(res, 200, { partialSuccess: {} });
      return;
    }

    if (method === "GET" && pathname === "/v1/budget-state") {
      // Allow unauthenticated reads from localhost/private-network UI, or require token only if header was passed and invalid.
      const bearer = extractBearer(req);
      if (bearer && !this.store.verifyCollectorToken(bearer, this.nowFn())) {
        sendJson(res, 401, { error: "Invalid collector bearer token" });
        return;
      }
      sendJson(res, 200, this.computeBudgetState());
      return;
    }

    if (method === "GET" && pathname === "/v1/usage/summary") {
      const rawPeriod = url.searchParams.get("period") ?? "week";
      const period = (
        rawPeriod === "today" || rawPeriod === "week" || rawPeriod === "all" ? rawPeriod : "week"
      ) as "today" | "week" | "all";
      const rawBy = url.searchParams.get("by") ?? "project";
      const groupBy = (
        VALID_GROUP_BY.has(rawBy as GroupByDimension) ? rawBy : "project"
      ) as GroupByDimension;

      sendJson(res, 200, this.computeSummary(period, groupBy));
      return;
    }

    if (method === "GET" && pathname === "/v1/usage/export.csv") {
      const rawPeriod = url.searchParams.get("period") ?? "week";
      const now = this.nowFn();
      const since =
        rawPeriod === "today"
          ? getWindowStart(now, "day")
          : rawPeriod === "week"
            ? getWindowStart(now, "week")
            : new Date(0);

      const events = this.store.queryEvents({
        sinceMs: since.getTime(),
        untilMs: now.getTime(),
      });

      const header = [
        "event_id",
        "timestamp",
        "harness",
        "machine",
        "project",
        "branch",
        "session_id",
        "is_subagent",
        "model",
        "input_tokens",
        "output_tokens",
        "cache_read_tokens",
        "cache_write_5m_tokens",
        "cache_write_1h_tokens",
        "total_tokens",
        "estimated_cost_usd",
        "pricing_status",
        "attribution",
      ].join(",");

      const lines = events.map((ev) =>
        [
          ev.eventId,
          ev.timestamp,
          ev.harness,
          ev.machine,
          ev.project,
          ev.branch,
          ev.sessionId,
          ev.isSubagent,
          ev.model,
          ev.tokens.input,
          ev.tokens.output,
          ev.tokens.cacheRead,
          ev.tokens.cacheWrite5m,
          ev.tokens.cacheWrite1h,
          totalTokens(ev.tokens),
          ev.estimatedCostUsd,
          ev.pricingStatus,
          ev.attribution,
        ]
          .map(csvEscape)
          .join(","),
      );

      const csv = `${[header, ...lines].join("\n")}\n`;
      res.writeHead(200, {
        "content-type": "text/csv; charset=utf-8",
        "content-disposition": `attachment; filename="quotawarden-${rawPeriod}.csv"`,
        "content-length": Buffer.byteLength(csv),
      });
      res.end(csv);
      return;
    }

    if (method === "POST" && pathname === "/v1/control/pause") {
      const rawBody = await readJsonBody(req, this.maxBodyBytes);
      const parsed = PausePayloadSchema.safeParse(rawBody);
      if (!parsed.success) {
        sendJson(res, 400, { error: "Invalid pause payload" });
        return;
      }
      const now = this.nowFn();
      const pauseUntil = parsed.data.durationMs
        ? new Date(now.getTime() + parsed.data.durationMs).toISOString()
        : null;
      this.store.setPauseState({
        paused: true,
        pauseUntil,
        pauseReason: parsed.data.reason ?? null,
      });
      sendJson(res, 200, this.computeBudgetState(now));
      return;
    }

    if (method === "POST" && pathname === "/v1/control/resume") {
      const now = this.nowFn();
      this.store.setPauseState({ paused: false, pauseUntil: null, pauseReason: null });
      sendJson(res, 200, this.computeBudgetState(now));
      return;
    }

    if (method === "POST" && pathname === "/mcp") {
      const rawBody = await readJsonBody(req, this.maxBodyBytes);
      const mcpRes = handleMcpRequest(rawBody, {
        version: this.version,
        getSummary: (period, groupBy) => this.computeSummary(period, groupBy),
        getBudgetState: () => this.computeBudgetState(),
      });
      if (mcpRes.payload === null) {
        res.writeHead(mcpRes.status);
        res.end();
        return;
      }
      sendJson(res, mcpRes.status, mcpRes.payload);
      return;
    }

    sendJson(res, 404, { error: "Not found" });
  }

  async listen(
    port = 4318,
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

export { handleMcpRequest } from "./mcp.js";
export { parseOtlpLogs, parseOtlpMetrics } from "./otlp.js";
export { renderDashboardHtml } from "./ui.js";
