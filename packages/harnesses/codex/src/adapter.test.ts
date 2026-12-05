import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { PriceCatalog, PriceTableSchema } from "@quotawarden/core";
import { runAdapterConformanceSuite } from "@quotawarden/harness-testkit";
import { describe, expect, it } from "vitest";
import { codexAdapter } from "./index.js";

const pkgRoot = resolve(import.meta.dirname, "..");
const repoRoot = resolve(pkgRoot, "../../..");
const openaiTable = PriceTableSchema.parse(
  JSON.parse(readFileSync(resolve(repoRoot, "prices/openai.json"), "utf8")),
);
const prices = new PriceCatalog([openaiTable]);

const v1Fixture = readFileSync(resolve(pkgRoot, "fixtures/v1-token-count/session.jsonl"), "utf8");
const v2Fixture = readFileSync(resolve(pkgRoot, "fixtures/v2-usage-record/session.jsonl"), "utf8");

runAdapterConformanceSuite(codexAdapter, prices, [
  {
    name: "v1 legacy event_msg:token_count with duplicate snapshot dedupe",
    content: v1Fixture,
    expectedEventCount: 2,
    expectedVersion: "0.45.0",
    expectedTokens: {
      // (10000-4000) + (5000-2000) = 9000 uncached input, 6000 cacheRead, 800 output
      input: 9000,
      output: 800,
      cacheRead: 6000,
      cacheWrite5m: 0,
      cacheWrite1h: 0,
      reasoning: 300,
    },
    forbiddenSubstrings: ["CANARY_CODEX_PROMPT_V1_SECRET", "apollo-core", "canary-codex-v1"],
  },
  {
    name: "v2 modern token_usage_record without double-counting event_msg:token_count",
    content: v2Fixture,
    expectedEventCount: 2,
    expectedVersion: "0.174.0",
    expectedTokens: {
      // (20000 - 12000 - 1000) + 3000 = 10000 uncached input, 12000 cacheRead, 1000 cacheWrite5m, 500 output
      input: 10000,
      output: 500,
      cacheRead: 12000,
      cacheWrite5m: 1000,
      cacheWrite1h: 0,
      reasoning: 150,
    },
    forbiddenSubstrings: ["CANARY_CODEX_PROMPT_V2_SECRET", "nebula-api"],
  },
]);

describe("CodexAdapter discovery", () => {
  it("discovers Codex JSONL files recursively", async () => {
    const files = await codexAdapter.discover({ rootDir: resolve(pkgRoot, "fixtures") });
    expect(files).toHaveLength(2);
  });
});
