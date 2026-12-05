import { type UsageEvent, UsageEventSchema, parsePolicyYaml } from "@quotawarden/core";
import { AlertDispatcher, type BudgetAlert } from "@quotawarden/sinks";
import { UsageStore } from "@quotawarden/store";
import { afterEach, describe, expect, it } from "vitest";
import { QuotaWardenHub } from "./index.js";

function makeEvent(overrides: Partial<UsageEvent> = {}): UsageEvent {
  return UsageEventSchema.parse({
    schemaVersion: 1,
    eventId: "hub_evt_00000001",
    timestamp: "2026-12-04T18:00:00.000Z",
    harness: "claude-code",
    harnessVersion: "2.1.335",
    machine: "laptop",
    project: "client-a",
    branch: "branch-1234567890ab",
    sessionId: "sess-1",
    isSubagent: false,
    model: "claude-sonnet-4-6",
    tokens: {
      input: 10_000,
      output: 2_000,
      cacheRead: 50_000,
      cacheWrite5m: 5_000,
      cacheWrite1h: 0,
      reasoning: 0,
    },
    estimatedCostUsd: 6.0,
    pricingStatus: "estimated",
    attribution: "attributed",
    ...overrides,
  });
}

describe("@quotawarden/hub (API, auth, MCP, Web UI)", () => {
  const hubs: QuotaWardenHub[] = [];
  const stores: UsageStore[] = [];

  afterEach(async () => {
    for (const h of hubs.splice(0)) {
      await h.close();
    }
    for (const s of stores.splice(0)) {
      s.close();
    }
  });

  it("enforces bearer auth, ingests idempotently across machines, triggers alerts, serves CSV, Web UI, and MCP", async () => {
    const store = new UsageStore(":memory:");
    stores.push(store);
    const createdToken = store.createCollectorToken("laptop-collector");

    const policy = parsePolicyYaml(`
version: 1
currency: USD
budgets:
  - name: cluster-daily
    window: day
    unit: usd
    limit: 10
    on: { warn: 0.7, block: 1.0 }
    enforce: [claude-code-hook]
`);

    const receivedAlerts: BudgetAlert[] = [];
    const dispatcher = new AlertDispatcher({
      sinks: [
        {
          id: "memory",
          async send(alert) {
            receivedAlerts.push(alert);
          },
        },
      ],
    });

    const fixedNow = new Date("2026-12-04T19:00:00.000Z");
    const hub = new QuotaWardenHub({
      store,
      policy,
      version: "0.5.0-test",
      dispatcher,
      nowFn: () => fixedNow,
    });
    hubs.push(hub);
    const { url } = await hub.listen(0, "127.0.0.1");

    // 1. Unauthenticated ingest rejected with 401 once a token exists
    const unauth = await fetch(`${url}/v1/ingest`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ events: [makeEvent()] }),
    });
    expect(unauth.status).toBe(401);

    // 2. Rejects events carrying prompt text (strict schema)
    const leaky = await fetch(`${url}/v1/ingest`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${createdToken.token}`,
      },
      body: JSON.stringify({ events: [{ ...makeEvent(), prompt: "secret" }] }),
    });
    expect(leaky.status).toBe(400);

    // 3. Valid multi-machine ingest + exact replay (0 double-counting)
    const ev1 = makeEvent({ eventId: "hub_evt_laptop_1", machine: "laptop", estimatedCostUsd: 6 });
    const ev2 = makeEvent({
      eventId: "hub_evt_server_1",
      machine: "server-1",
      harness: "codex",
      estimatedCostUsd: 5.5,
    });

    const ing1 = await fetch(`${url}/v1/ingest`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${createdToken.token}`,
      },
      body: JSON.stringify({ events: [ev1, ev2] }),
    });
    expect(ing1.status).toBe(200);
    const ing1Body = (await ing1.json()) as {
      accepted: number;
      upserted: number;
      alertsTriggered: number;
      snapshot: { overallStatus: string };
    };
    expect(ing1Body.accepted).toBe(2);
    expect(ing1Body.upserted).toBe(2);
    expect(ing1Body.snapshot.overallStatus).toBe("block");
    expect(ing1Body.alertsTriggered).toBe(1);
    expect(receivedAlerts).toHaveLength(1);

    // Replay same batch -> 0 upserted, 0 duplicate alerts
    const ing2 = await fetch(`${url}/v1/ingest`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${createdToken.token}`,
      },
      body: JSON.stringify({ events: [ev1, ev2] }),
    });
    const ing2Body = (await ing2.json()) as { upserted: number; alertsTriggered: number };
    expect(ing2Body.upserted).toBe(0);
    expect(ing2Body.alertsTriggered).toBe(0);

    // 4. Summary & CSV export reconcile
    const summaryRes = await fetch(`${url}/v1/usage/summary?period=today&by=machine`);
    const summary = (await summaryRes.json()) as {
      rows: Array<{ key: string }>;
      totals: { estimatedCostUsd: number; eventCount: number };
    };
    expect(summary.rows).toHaveLength(2);
    expect(summary.totals.estimatedCostUsd).toBe(11.5);

    const csvRes = await fetch(`${url}/v1/usage/export.csv?period=today`);
    expect(csvRes.status).toBe(200);
    const csvText = await csvRes.text();
    expect(csvText).toContain("event_id,timestamp,harness");
    expect(csvText).toContain("hub_evt_laptop_1");
    expect(csvText).toContain("hub_evt_server_1");

    // 5. Built-in Web UI
    const uiRes = await fetch(`${url}/`);
    expect(uiRes.status).toBe(200);
    const html = await uiRes.text();
    expect(html).toContain("QuotaWarden Hub");
    expect(html).toContain("/v1/usage/summary");

    // 6. Streamable HTTP MCP endpoint
    const initMcp = await fetch(`${url}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" }),
    });
    const initJson = (await initMcp.json()) as { result: { serverInfo: { name: string } } };
    expect(initJson.result.serverInfo.name).toBe("quotawarden-hub");

    const listMcp = await fetch(`${url}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
    });
    const listJson = (await listMcp.json()) as { result: { tools: Array<{ name: string }> } };
    expect(listJson.result.tools.map((t) => t.name)).toEqual(["usage.summary", "budget.status"]);

    const callSummary = await fetch(`${url}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "usage.summary", arguments: { period: "today", groupBy: "harness" } },
      }),
    });
    const callSummaryJson = (await callSummary.json()) as {
      result: { structuredContent: { totals: { estimatedCostUsd: number } } };
    };
    expect(callSummaryJson.result.structuredContent.totals.estimatedCostUsd).toBe(11.5);

    const callBudget = await fetch(`${url}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: { name: "budget.status", arguments: {} },
      }),
    });
    const callBudgetJson = (await callBudget.json()) as {
      result: { structuredContent: { overallStatus: string } };
    };
    expect(callBudgetJson.result.structuredContent.overallStatus).toBe("block");

    // 7. Token revocation immediately blocks further pushes
    expect(store.revokeCollectorToken(createdToken.tokenId)).toBe(true);
    const revokedPush = await fetch(`${url}/v1/ingest`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${createdToken.token}`,
      },
      body: JSON.stringify({ events: [ev1] }),
    });
    expect(revokedPush.status).toBe(401);
  });
});
