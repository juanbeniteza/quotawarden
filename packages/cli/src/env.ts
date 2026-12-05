import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import {
  type BudgetPolicy,
  DEFAULT_POLICY,
  PriceCatalog,
  type PriceTable,
  PriceTableSchema,
  parsePolicyYaml,
} from "@quotawarden/core";

declare const __QUOTAWARDEN_VERSION__: string | undefined;
declare const __BUNDLED_PRICES_ANTHROPIC__: string | undefined;
declare const __BUNDLED_PRICES_OPENAI__: string | undefined;
declare const __BUNDLED_PRICES_LOCAL__: string | undefined;

export function getCliVersion(): string {
  return typeof __QUOTAWARDEN_VERSION__ === "string" ? __QUOTAWARDEN_VERSION__ : "0.1.0-dev";
}

export interface WardenPaths {
  homeDir: string;
  dbPath: string;
  policyPath: string;
  snapshotPath: string;
  customPricesDir: string;
  claudeSettingsPath: string;
}

export function resolvePaths(homeOverride?: string): WardenPaths {
  const homeDir = resolve(
    homeOverride ?? process.env.QUOTAWARDEN_HOME ?? join(homedir(), ".quotawarden"),
  );
  return {
    homeDir,
    dbPath: join(homeDir, "usage.sqlite"),
    policyPath: join(homeDir, "policy.yaml"),
    snapshotPath: join(homeDir, "budget-state.json"),
    customPricesDir: join(homeDir, "prices"),
    claudeSettingsPath: join(homedir(), ".claude", "settings.json"),
  };
}

export function loadPriceCatalog(customPricesDir?: string): PriceCatalog {
  const tables: PriceTable[] = [];

  if (typeof __BUNDLED_PRICES_ANTHROPIC__ === "string") {
    tables.push(PriceTableSchema.parse(JSON.parse(__BUNDLED_PRICES_ANTHROPIC__)));
  }
  if (typeof __BUNDLED_PRICES_OPENAI__ === "string") {
    tables.push(PriceTableSchema.parse(JSON.parse(__BUNDLED_PRICES_OPENAI__)));
  }
  if (typeof __BUNDLED_PRICES_LOCAL__ === "string") {
    tables.push(PriceTableSchema.parse(JSON.parse(__BUNDLED_PRICES_LOCAL__)));
  }

  // Fallback when running directly from TypeScript source (vitest / dev)
  if (tables.length === 0) {
    const repoPricesDir = resolve(import.meta.dirname, "../../../prices");
    for (const file of ["anthropic.json", "openai.json", "local.json"]) {
      const p = join(repoPricesDir, file);
      if (existsSync(p)) {
        tables.push(PriceTableSchema.parse(JSON.parse(readFileSync(p, "utf8"))));
      }
    }
  }

  // Optional user overrides/additions in ~/.quotawarden/prices/*.json
  if (customPricesDir && existsSync(customPricesDir)) {
    for (const entry of readdirSync(customPricesDir)) {
      if (!entry.endsWith(".json")) continue;
      const raw = JSON.parse(readFileSync(join(customPricesDir, entry), "utf8"));
      tables.push(PriceTableSchema.parse(raw));
    }
  }

  return new PriceCatalog(tables);
}

export function loadPolicy(policyPath: string): { policy: BudgetPolicy; exists: boolean } {
  if (!existsSync(policyPath)) {
    return { policy: DEFAULT_POLICY, exists: false };
  }
  const content = readFileSync(policyPath, "utf8");
  return { policy: parsePolicyYaml(content), exists: true };
}

export const STARTER_POLICY_YAML = `# QuotaWarden policy (version 1)
# Costs are API-equivalent estimates, not provider bills.
version: 1
currency: USD

privacy:
  # strict = hash any machine/project/branch not explicitly aliased below
  mode: strict
  hashBranches: true
  machines: {}
    # my-laptop-hostname: laptop
  projects: {}
    # /home/you/work/acme: client-a

budgets:
  - name: daily-overall
    window: day
    unit: usd
    limit: 25
    on:
      warn: 0.8
      block: 1.0
    enforce:
      - claude-code-hook

  - name: weekly-tokens
    window: week
    unit: tokens
    limit: 20000000
    on:
      warn: 0.8
      block: 1.0
    enforce:
      - claude-code-hook
`;

export function writeStarterPolicy(policyPath: string, force = false): boolean {
  if (existsSync(policyPath) && !force) {
    return false;
  }
  mkdirSync(resolve(policyPath, ".."), { recursive: true });
  writeFileSync(policyPath, STARTER_POLICY_YAML, "utf8");
  return true;
}

/** Parses compact durations like `30m`, `2h`, `1d` into milliseconds. */
export function parseDurationMs(input: string): number {
  const match = /^(\d+)([smhd])$/i.exec(input.trim());
  if (!match) {
    throw new Error(`Invalid duration '${input}'. Expected format like 30m, 2h, or 1d.`);
  }
  const amount = Number(match[1]);
  const unit = (match[2] ?? "").toLowerCase();
  const multipliers: Record<string, number> = {
    s: 1000,
    m: 60 * 1000,
    h: 60 * 60 * 1000,
    d: 24 * 60 * 60 * 1000,
  };
  return amount * (multipliers[unit] ?? 0);
}
