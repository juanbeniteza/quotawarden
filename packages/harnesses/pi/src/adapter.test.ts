import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { PriceCatalog, PriceTableSchema } from "@quotawarden/core";
import { runAdapterConformanceSuite } from "@quotawarden/harness-testkit";
import { describe, expect, it } from "vitest";
import { piAdapter } from "./index.js";

const pkgRoot = resolve(import.meta.dirname, "..");
const repoRoot = resolve(pkgRoot, "../../..");
const prices = new PriceCatalog([
  PriceTableSchema.parse(
    JSON.parse(readFileSync(resolve(repoRoot, "prices/anthropic.json"), "utf8")),
  ),
  PriceTableSchema.parse(JSON.parse(readFileSync(resolve(repoRoot, "prices/local.json"), "utf8"))),
]);

const v3Fixture = readFileSync(resolve(pkgRoot, "fixtures/v3/session.jsonl"), "utf8");

runAdapterConformanceSuite(piAdapter, prices, [
  {
    name: "v3 Pi session JSONL with cloud + local models",
    content: v3Fixture,
    expectedEventCount: 2,
    expectedVersion: "3",
    expectedTokens: {
      input: 4500,
      output: 1150,
      cacheRead: 9000,
      cacheWrite5m: 1000,
      cacheWrite1h: 0,
      reasoning: 200,
    },
    forbiddenSubstrings: [
      "CANARY_PI_PROMPT_NEVER_LEAK",
      "CANARY_PI_RESPONSE_NEVER_LEAK",
      "pi-canary-repo",
      "pi-secret-branch",
    ],
  },
]);

describe("PiAdapter discovery & zero-cost local pricing", () => {
  it("discovers session files and prices ollama/llama3.3 as zero-cost", async () => {
    const files = await piAdapter.discover({ rootDir: resolve(pkgRoot, "fixtures") });
    expect(files).toHaveLength(1);

    const parsed = piAdapter.parseContent(v3Fixture, {
      machineRaw: "laptop",
      privacy: {
        mode: "strict",
        salt: "",
        hashBranches: true,
        machines: {},
        projects: {},
        branches: {},
      },
      prices,
    });
    const localEv = parsed.events.find((e) => e.model === "ollama/llama3.3");
    expect(localEv?.pricingStatus).toBe("zero");
    expect(localEv?.estimatedCostUsd).toBe(0);
  });
});
