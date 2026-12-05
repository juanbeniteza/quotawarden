import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { PriceCatalog, PriceTableSchema } from "@quotawarden/core";
import { runAdapterConformanceSuite } from "@quotawarden/harness-testkit";
import { describe, expect, it } from "vitest";
import { opencodeAdapter } from "./index.js";

const pkgRoot = resolve(import.meta.dirname, "..");
const repoRoot = resolve(pkgRoot, "../../..");
const prices = new PriceCatalog([
  PriceTableSchema.parse(
    JSON.parse(readFileSync(resolve(repoRoot, "prices/anthropic.json"), "utf8")),
  ),
  PriceTableSchema.parse(JSON.parse(readFileSync(resolve(repoRoot, "prices/local.json"), "utf8"))),
]);

const v1Fixture = readFileSync(resolve(pkgRoot, "fixtures/v1/msg_oc_001.json"), "utf8");

runAdapterConformanceSuite(opencodeAdapter, prices, [
  {
    name: "v1 OpenCode JSON message record",
    content: v1Fixture,
    expectedEventCount: 1,
    expectedVersion: "0.15.0",
    expectedTokens: {
      input: 4200,
      output: 900,
      cacheRead: 12000,
      cacheWrite5m: 1500,
      cacheWrite1h: 0,
      reasoning: 300,
    },
    forbiddenSubstrings: [
      "CANARY_OPENCODE_RESPONSE_SECRET",
      "secret-opencode-app",
      "opencode-canary",
    ],
  },
]);

describe("OpenCodeAdapter local zero-cost models", () => {
  it("marks ollama provider models as zero-cost ($0.00, pricingStatus='zero')", () => {
    const res = opencodeAdapter.parseContent(
      JSON.stringify({
        id: "msg_oc_local",
        sessionID: "ses_local",
        role: "assistant",
        providerID: "ollama",
        modelID: "qwen2.5-coder",
        time: { completed: 1796400005000 },
        tokens: { input: 2000, output: 500 },
      }),
      {
        machineRaw: "workstation",
        privacy: {
          mode: "strict",
          salt: "",
          hashBranches: true,
          machines: {},
          projects: {},
          branches: {},
        },
        prices,
      },
    );
    expect(res.events).toHaveLength(1);
    expect(res.events[0]?.pricingStatus).toBe("zero");
    expect(res.events[0]?.estimatedCostUsd).toBe(0);
  });
});
