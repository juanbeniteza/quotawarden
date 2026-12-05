import type { BudgetDecision } from "@quotawarden/core";
import { describe, expect, it } from "vitest";
import { AlertDispatcher, NtfySink, TelegramSink, WebhookSink } from "./index.js";

function decision(overrides: Partial<BudgetDecision> = {}): BudgetDecision {
  return {
    budgetName: "daily-cap",
    status: "warn",
    window: "day",
    unit: "usd",
    current: 21,
    limit: 25,
    ratio: 0.84,
    unpricedEvents: 0,
    enforce: ["claude-code-hook"],
    reason: "Budget 'daily-cap' reached warn threshold",
    ...overrides,
  };
}

describe("@quotawarden/sinks", () => {
  it("sends webhook, ntfy, and Telegram payloads and isolates sink errors", async () => {
    const calls: Array<{ url: string; body: string; headers: Record<string, string> }> = [];
    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      calls.push({
        url,
        body: String(init?.body ?? ""),
        headers: (init?.headers as Record<string, string>) ?? {},
      });
      if (url.includes("fail.example")) {
        return new Response("boom", { status: 500 });
      }
      return new Response("ok", { status: 200 });
    };

    const dispatcher = new AlertDispatcher({
      sinks: [
        new WebhookSink({ url: "https://hooks.example/qw", fetchImpl: mockFetch }),
        new NtfySink({
          topicUrl: "https://ntfy.example/qw",
          token: "tk_123",
          fetchImpl: mockFetch,
        }),
        new TelegramSink({ botToken: "bot123", chatId: "999", fetchImpl: mockFetch }),
        new WebhookSink({ id: "failing", url: "https://fail.example/qw", fetchImpl: mockFetch }),
      ],
      cooldownMs: 60_000,
    });

    const t0 = new Date("2026-12-04T20:00:00.000Z");
    const r1 = await dispatcher.processDecisions([decision({ status: "warn" })], t0);
    expect(r1.alertsTriggered).toBe(1);
    expect(r1.deliveries.filter((d) => d.ok)).toHaveLength(3);
    expect(r1.deliveries.find((d) => d.sinkId === "failing")?.ok).toBe(false);
    expect(calls[1]?.headers.Authorization).toBe("Bearer tk_123");
    expect(calls[2]?.url).toContain("/botbot123/sendMessage");

    // Repeated warn within cooldown is suppressed
    const r2 = await dispatcher.processDecisions(
      [decision({ status: "warn" })],
      new Date(t0.getTime() + 10_000),
    );
    expect(r2.alertsTriggered).toBe(0);

    // Escalation from warn -> block fires immediately even inside cooldown
    const r3 = await dispatcher.processDecisions(
      [decision({ status: "block", current: 26, ratio: 1.04 })],
      new Date(t0.getTime() + 20_000),
    );
    expect(r3.alertsTriggered).toBe(1);
  });
});
