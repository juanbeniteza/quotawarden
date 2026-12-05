import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  DEFAULT_PRIVACY_CONFIG,
  PriceCatalog,
  PriceTableSchema,
  PrivacyConfigSchema,
  UNATTRIBUTED,
  type UsageEvent,
  UsageEventSchema,
  computeEventId,
  evaluateBudgets,
  isWithinHours,
  parsePolicyYaml,
  resolveBranchAlias,
  resolveMachineAlias,
  resolveProjectAlias,
  totalTokens,
} from "./index.js";

function makeEvent(overrides: Partial<UsageEvent> = {}): UsageEvent {
  return UsageEventSchema.parse({
    schemaVersion: 1,
    eventId: computeEventId("claude-code", [
      overrides.sessionId ?? "sess-1",
      overrides.timestamp ?? "2026-12-04T12:00:00Z",
      String(overrides.estimatedCostUsd ?? 1),
    ]),
    timestamp: "2026-12-04T12:00:00Z",
    harness: "claude-code",
    harnessVersion: "2.1.335",
    machine: "laptop",
    project: "client-a",
    branch: "branch-abc123456789",
    sessionId: "sess-1",
    isSubagent: false,
    model: "claude-sonnet-4-6",
    tokens: {
      input: 1000,
      output: 500,
      cacheRead: 2000,
      cacheWrite5m: 500,
      cacheWrite1h: 0,
      reasoning: 0,
    },
    estimatedCostUsd: 1.0,
    pricingStatus: "estimated",
    attribution: "attributed",
    ...overrides,
  });
}

describe("UsageEventSchema & privacy", () => {
  it("rejects prompt or response text fields via strict schema", () => {
    const withPrompt = {
      ...makeEvent(),
      prompt: "secret user prompt",
    };
    expect(() => UsageEventSchema.parse(withPrompt)).toThrow();

    const withContent = {
      ...makeEvent(),
      content: "assistant response text",
    };
    expect(() => UsageEventSchema.parse(withContent)).toThrow();
  });

  it("hashes unmapped hostnames, projects, and branches in strict mode", () => {
    const machine = resolveMachineAlias("secret-corp-laptop", DEFAULT_PRIVACY_CONFIG);
    expect(machine).toMatch(/^machine-[0-9a-f]{12}$/);
    expect(machine).not.toContain("secret");

    const proj = resolveProjectAlias("/home/alice/clients/acme-stealth", DEFAULT_PRIVACY_CONFIG);
    expect(proj.attribution).toBe("attributed");
    expect(proj.project).toMatch(/^proj-[0-9a-f]{12}$/);
    expect(proj.project).not.toContain("acme");

    const branch = resolveBranchAlias("feat/top-secret-deal", DEFAULT_PRIVACY_CONFIG);
    expect(branch).toMatch(/^branch-[0-9a-f]{12}$/);
    expect(branch).not.toContain("secret");
  });

  it("uses explicit aliases with longest-prefix match for projects", () => {
    const config = PrivacyConfigSchema.parse({
      mode: "strict",
      machines: { "work-laptop": "laptop" },
      projects: {
        "/home/dev/work": "work-general",
        "/home/dev/work/acme": "client-a",
      },
    });

    expect(resolveMachineAlias("work-laptop", config)).toBe("laptop");
    expect(resolveProjectAlias("/home/dev/work/acme/api", config)).toEqual({
      project: "client-a",
      attribution: "attributed",
    });
    expect(resolveProjectAlias("/home/dev/work/other", config)).toEqual({
      project: "work-general",
      attribution: "attributed",
    });
  });

  it("marks missing project paths as unattributed", () => {
    expect(resolveProjectAlias(null, DEFAULT_PRIVACY_CONFIG)).toEqual({
      project: UNATTRIBUTED,
      attribution: "unattributed",
    });
    expect(resolveProjectAlias("   ", DEFAULT_PRIVACY_CONFIG)).toEqual({
      project: UNATTRIBUTED,
      attribution: "unattributed",
    });
  });
});

describe("PriceCatalog & repository price tables", () => {
  const repoRoot = resolve(import.meta.dirname, "../../..");

  it("validates bundled anthropic.json and openai.json price tables with fresh dates", () => {
    const anthropic = PriceTableSchema.parse(
      JSON.parse(readFileSync(resolve(repoRoot, "prices/anthropic.json"), "utf8")),
    );
    const openai = PriceTableSchema.parse(
      JSON.parse(readFileSync(resolve(repoRoot, "prices/openai.json"), "utf8")),
    );

    const catalog = new PriceCatalog([anthropic, openai]);
    const stale = catalog.findStale(new Date("2026-12-04T00:00:00Z"), 180);
    expect(stale).toEqual([]);

    const est = catalog.estimate("claude-sonnet-4-6", {
      input: 1_000_000,
      output: 100_000,
      cacheRead: 1_000_000,
      cacheWrite5m: 1_000_000,
      cacheWrite1h: 500_000,
      reasoning: 0,
    });
    // 3.0 + 1.5 + 0.3 + 3.75 + 3.0 = 11.55
    expect(est.pricingStatus).toBe("estimated");
    expect(est.estimatedCostUsd).toBe(11.55);
  });

  it("returns unpriced (null cost) instead of fake $0 for unknown models", () => {
    const anthropic = PriceTableSchema.parse(
      JSON.parse(readFileSync(resolve(repoRoot, "prices/anthropic.json"), "utf8")),
    );
    const catalog = new PriceCatalog([anthropic]);
    const est = catalog.estimate("mystery-future-model-9", {
      input: 5000,
      output: 2000,
      cacheRead: 0,
      cacheWrite5m: 0,
      cacheWrite1h: 0,
      reasoning: 0,
    });
    expect(est.pricingStatus).toBe("unpriced");
    expect(est.estimatedCostUsd).toBeNull();
  });
});

describe("Budget policy golden tests", () => {
  const samplePolicyYaml = `
version: 1
currency: USD
aliases:
  machines:
    work-laptop: laptop
    build-server: server-1
  projects:
    /home/dev/work/acme: client-a
budgets:
  - name: daily-overall
    window: day
    unit: usd
    limit: 25
    on: { warn: 0.8, block: 1.0 }
  - name: weekly-tokens
    window: week
    unit: tokens
    limit: 100000
    on: { warn: 0.75, block: 1.0 }
  - name: overnight-server
    scope: { machine: server-1, hours: "22:00-07:00" }
    window: session
    unit: usd
    limit: 8
    on: { block: 1.0 }
    enforce: [claude-code-hook]
`;

  it("parses policy YAML and merges aliases shorthand into privacy", () => {
    const policy = parsePolicyYaml(samplePolicyYaml);
    expect(policy.privacy.machines["work-laptop"]).toBe("laptop");
    expect(policy.privacy.projects["/home/dev/work/acme"]).toBe("client-a");
    expect(policy.budgets).toHaveLength(3);
  });

  it("handles overnight hours wrap accurately", () => {
    expect(isWithinHours(new Date("2026-12-04T23:30:00Z"), "22:00-07:00", true)).toBe(true);
    expect(isWithinHours(new Date("2026-12-05T03:15:00Z"), "22:00-07:00", true)).toBe(true);
    expect(isWithinHours(new Date("2026-12-05T07:00:00Z"), "22:00-07:00", true)).toBe(false);
    expect(isWithinHours(new Date("2026-12-04T14:00:00Z"), "22:00-07:00", true)).toBe(false);
  });

  it("evaluates USD, token, and overnight session rules deterministically", () => {
    const policy = parsePolicyYaml(samplePolicyYaml);
    const events: UsageEvent[] = [
      // Yesterday (in same week, outside today)
      makeEvent({
        eventId: "aaaaaaaaaaaaaaaa",
        timestamp: "2026-12-03T18:00:00Z",
        machine: "laptop",
        sessionId: "sess-old",
        tokens: {
          input: 20_000,
          output: 10_000,
          cacheRead: 20_000,
          cacheWrite5m: 0,
          cacheWrite1h: 0,
          reasoning: 0,
        },
        estimatedCostUsd: 10,
      }),
      // Today on server-1
      makeEvent({
        eventId: "bbbbbbbbbbbbbbbb",
        timestamp: "2026-12-04T22:15:00Z",
        machine: "server-1",
        sessionId: "sess-night",
        tokens: {
          input: 10_000,
          output: 5_000,
          cacheRead: 15_000,
          cacheWrite5m: 0,
          cacheWrite1h: 0,
          reasoning: 0,
        },
        estimatedCostUsd: 9.5,
      }),
      // Today on laptop (pushes daily overall to 21.5 -> warn at 86%)
      makeEvent({
        eventId: "cccccccccccccccc",
        timestamp: "2026-12-04T22:20:00Z",
        machine: "laptop",
        sessionId: "sess-laptop",
        tokens: {
          input: 5_000,
          output: 5_000,
          cacheRead: 0,
          cacheWrite5m: 0,
          cacheWrite1h: 0,
          reasoning: 0,
        },
        estimatedCostUsd: 12,
      }),
    ];

    expect(events[0] ? totalTokens(events[0].tokens) : 0).toBe(50_000);

    const decisions = evaluateBudgets(policy, events, {
      now: new Date("2026-12-04T22:30:00Z"),
      useUtc: true,
    });

    const daily = decisions.find((d) => d.budgetName === "daily-overall");
    expect(daily?.current).toBe(21.5);
    expect(daily?.status).toBe("warn");

    const weeklyTokens = decisions.find((d) => d.budgetName === "weekly-tokens");
    // 50k + 30k + 10k = 90k / 100k = 0.9 -> warn
    expect(weeklyTokens?.current).toBe(90_000);
    expect(weeklyTokens?.status).toBe("warn");

    const overnight = decisions.find((d) => d.budgetName === "overnight-server");
    expect(overnight?.current).toBe(9.5);
    expect(overnight?.status).toBe("block");
    expect(overnight?.reason).toContain("overnight-server");

    // During daytime, overnight-server should NOT trigger.
    const daytime = evaluateBudgets(policy, events, {
      now: new Date("2026-12-04T15:00:00Z"),
      useUtc: true,
    });
    expect(daytime.find((d) => d.budgetName === "overnight-server")?.status).toBe("allow");
  });
});
