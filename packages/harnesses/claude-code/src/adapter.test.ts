import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { PriceCatalog, PriceTableSchema, UNATTRIBUTED } from "@quotawarden/core";
import { runAdapterConformanceSuite } from "@quotawarden/harness-testkit";
import { describe, expect, it } from "vitest";
import { claudeCodeAdapter } from "./index.js";

const pkgRoot = resolve(import.meta.dirname, "..");
const repoRoot = resolve(pkgRoot, "../../..");
const anthropicTable = PriceTableSchema.parse(
  JSON.parse(readFileSync(resolve(repoRoot, "prices/anthropic.json"), "utf8")),
);
const prices = new PriceCatalog([anthropicTable]);

const v1Fixture = readFileSync(resolve(pkgRoot, "fixtures/v1-legacy/session.jsonl"), "utf8");
const v2Fixture = readFileSync(resolve(pkgRoot, "fixtures/v2-modern/session.jsonl"), "utf8");
const v2SubagentFixture = readFileSync(
  resolve(pkgRoot, "fixtures/v2-modern/subagents/agent-1.jsonl"),
  "utf8",
);

runAdapterConformanceSuite(claudeCodeAdapter, prices, [
  {
    name: "v1-legacy streaming updates",
    content: v1Fixture,
    expectedEventCount: 2,
    expectedVersion: "1.0.58",
    expectedTokens: {
      // msg_v1_001 deduped (output 450 wins over 40) + msg_v1_002
      input: 2000,
      output: 600,
      cacheRead: 4500,
      cacheWrite5m: 3000,
      cacheWrite1h: 0,
      reasoning: 0,
    },
    forbiddenSubstrings: [
      "CANARY_PROMPT_V1_NEVER_LEAK",
      "CANARY_RESPONSE_V1_PARTIAL",
      "CANARY_RESPONSE_V1_FINAL",
      "stealth-alpha",
      "canary-branch-v1",
    ],
  },
  {
    name: "v2-modern multi-block dedupe + 5m/1h cache + malformed tail",
    content: v2Fixture,
    expectedEventCount: 2,
    expectedVersion: "2.1.335",
    expectedTokens: {
      // msg_v2_001 repeated across 2 apiBlockIndex lines -> counted ONCE! + msg_v2_002
      input: 800,
      output: 800,
      cacheRead: 10000,
      cacheWrite5m: 2000,
      cacheWrite1h: 500,
      reasoning: 250,
    },
    forbiddenSubstrings: [
      "CANARY_PROMPT_V2_NEVER_LEAK",
      "CANARY_THINKING_SECRET",
      "CANARY_RESPONSE_V2_TEXT",
      "umbrella-corp",
      "umbrella-billing-bug",
    ],
  },
  {
    name: "v2-modern subagent transcript",
    content: v2SubagentFixture,
    isSubagent: true,
    expectedEventCount: 1,
    expectedVersion: "2.1.335",
    expectedTokens: {
      input: 400,
      output: 120,
      cacheRead: 1500,
      cacheWrite5m: 0,
      cacheWrite1h: 0,
      reasoning: 0,
    },
    forbiddenSubstrings: ["CANARY_SUBAGENT_TEXT", "umbrella-corp", "umbrella-billing-bug"],
  },
]);

describe("ClaudeCodeAdapter discovery & attribution", () => {
  it("discovers main and subagent JSONL files recursively", async () => {
    const files = await claudeCodeAdapter.discover({
      rootDir: resolve(pkgRoot, "fixtures"),
    });
    expect(files).toHaveLength(3);
    const subagent = files.find((f) => f.path.includes("subagents"));
    expect(subagent?.isSubagent).toBe(true);
    const main = files.find((f) => f.path.includes("v1-legacy"));
    expect(main?.isSubagent).toBe(false);
  });

  it("tracks malformed lines without throwing and marks missing cwd as unattributed", () => {
    const res = claudeCodeAdapter.parseContent(v2Fixture, {
      machineRaw: "server-01",
      privacy: {
        mode: "strict",
        salt: "",
        hashBranches: true,
        machines: { "server-01": "server" },
        projects: {},
        branches: {},
      },
      prices,
    });
    expect(res.skippedLines).toBe(1);
    const unattr = res.events.find((e) => e.attribution === "unattributed");
    expect(unattr).toBeDefined();
    expect(unattr?.project).toBe(UNATTRIBUTED);
  });
});
