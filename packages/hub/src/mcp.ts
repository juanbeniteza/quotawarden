import type { BudgetStateSnapshot } from "@quotawarden/core";
import type { AggregateReport, GroupByDimension } from "@quotawarden/store";

export interface McpContext {
  version: string;
  getSummary: (period: "today" | "week" | "all", groupBy: GroupByDimension) => AggregateReport;
  getBudgetState: () => BudgetStateSnapshot;
}

interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
}

const VALID_PERIODS = new Set(["today", "week", "all"]);
const VALID_GROUP_BY = new Set<GroupByDimension>([
  "project",
  "machine",
  "model",
  "harness",
  "session",
]);

const MCP_TOOLS = [
  {
    name: "usage_summary",
    description:
      "Read-only summary of AI agent token usage and API-equivalent USD estimates across machines and harnesses.",
    inputSchema: {
      type: "object",
      properties: {
        period: {
          type: "string",
          enum: ["today", "week", "all"],
          description: "Time window to summarize (default: week).",
        },
        groupBy: {
          type: "string",
          enum: ["project", "machine", "model", "harness", "session"],
          description: "Dimension to group results by (default: project).",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "budget_status",
    description:
      "Read-only current QuotaWarden budget decisions (allow, warn, block) and pause override state.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
];

export function handleMcpRequest(
  body: unknown,
  ctx: McpContext,
): { status: number; payload: Record<string, unknown> | null } {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return {
      status: 400,
      payload: {
        jsonrpc: "2.0",
        id: null,
        error: { code: -32600, message: "Invalid JSON-RPC request" },
      },
    };
  }

  const req = body as JsonRpcRequest;
  const id = req.id ?? null;
  const method = req.method;

  if (method === "notifications/initialized") {
    return { status: 202, payload: null };
  }

  if (method === "ping") {
    return { status: 200, payload: { jsonrpc: "2.0", id, result: {} } };
  }

  if (method === "initialize") {
    return {
      status: 200,
      payload: {
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: "2025-11-25",
          capabilities: {
            tools: { listChanged: false },
          },
          serverInfo: {
            name: "quotawarden-hub",
            version: ctx.version,
          },
        },
      },
    };
  }

  if (method === "tools/list") {
    return {
      status: 200,
      payload: {
        jsonrpc: "2.0",
        id,
        result: { tools: MCP_TOOLS },
      },
    };
  }

  if (method === "tools/call") {
    const params = req.params ?? {};
    const toolName = typeof params.name === "string" ? params.name : "";
    const args =
      params.arguments && typeof params.arguments === "object"
        ? (params.arguments as Record<string, unknown>)
        : {};

    if (toolName === "usage_summary" || toolName === "usage.summary") {
      const rawPeriod = typeof args.period === "string" ? args.period : "week";
      const rawGroup = typeof args.groupBy === "string" ? args.groupBy : "project";
      const period = (VALID_PERIODS.has(rawPeriod) ? rawPeriod : "week") as
        | "today"
        | "week"
        | "all";
      const groupBy = (
        VALID_GROUP_BY.has(rawGroup as GroupByDimension) ? rawGroup : "project"
      ) as GroupByDimension;

      const report = ctx.getSummary(period, groupBy);
      const summaryLine = `QuotaWarden (${period}, by ${groupBy}): ${report.totals.eventCount} events, ${report.totals.totalTokens.toLocaleString("en-US")} tokens, $${report.totals.estimatedCostUsd.toFixed(2)} est. (API-equivalent estimate, not a bill).`;

      return {
        status: 200,
        payload: {
          jsonrpc: "2.0",
          id,
          result: {
            content: [
              { type: "text", text: `${summaryLine}\n\n${JSON.stringify(report, null, 2)}` },
            ],
            structuredContent: report,
            isError: false,
          },
        },
      };
    }

    if (toolName === "budget_status" || toolName === "budget.status") {
      const state = ctx.getBudgetState();
      const summaryLine = `QuotaWarden budget status: ${state.overallStatus.toUpperCase()}${state.paused ? " (PAUSED)" : ""} — ${state.decisions.length} rule(s) evaluated at ${state.generatedAt}.`;
      return {
        status: 200,
        payload: {
          jsonrpc: "2.0",
          id,
          result: {
            content: [
              { type: "text", text: `${summaryLine}\n\n${JSON.stringify(state, null, 2)}` },
            ],
            structuredContent: state,
            isError: false,
          },
        },
      };
    }

    return {
      status: 200,
      payload: {
        jsonrpc: "2.0",
        id,
        result: {
          content: [{ type: "text", text: `Unknown read-only tool '${toolName}'.` }],
          isError: true,
        },
      },
    };
  }

  return {
    status: 200,
    payload: {
      jsonrpc: "2.0",
      id,
      error: { code: -32601, message: `Method not found: ${String(method ?? "")}` },
    },
  };
}
