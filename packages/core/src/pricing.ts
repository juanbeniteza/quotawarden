import { z } from "zod";
import type { TokenCounts } from "./schema.js";

export const ModelRatesSchema = z
  .object({
    input: z.number().nonnegative(),
    output: z.number().nonnegative(),
    cacheRead: z.number().nonnegative(),
    cacheWrite5m: z.number().nonnegative(),
    cacheWrite1h: z.number().nonnegative().optional(),
  })
  .strict();

export type ModelRates = z.infer<typeof ModelRatesSchema>;

export const ModelPriceEntrySchema = z
  .object({
    id: z.string().min(1),
    aliases: z.array(z.string().min(1)).default([]),
    sourceUrl: z.string().url(),
    asOf: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "asOf must be YYYY-MM-DD"),
    perMillionUsd: ModelRatesSchema,
    zeroCost: z.boolean().default(false),
    notes: z.string().optional(),
  })
  .strict();

export type ModelPriceEntry = z.infer<typeof ModelPriceEntrySchema>;

export const PriceTableSchema = z
  .object({
    schemaVersion: z.literal(1),
    provider: z.string().min(1),
    currency: z.literal("USD"),
    models: z.array(ModelPriceEntrySchema).min(1),
  })
  .strict();

export type PriceTable = z.infer<typeof PriceTableSchema>;

export interface CostEstimate {
  estimatedCostUsd: number | null;
  pricingStatus: "estimated" | "unpriced" | "zero";
  matchedModelId: string | null;
  asOf: string | null;
}

export interface StalePriceFinding {
  provider: string;
  modelId: string;
  asOf: string;
  ageDays: number;
}

const ONE_MILLION = 1_000_000;

export class PriceCatalog {
  private readonly byId = new Map<string, ModelPriceEntry>();
  private readonly tables: PriceTable[];

  constructor(tables: readonly PriceTable[]) {
    this.tables = tables.map((t) => PriceTableSchema.parse(t));
    for (const table of this.tables) {
      for (const entry of table.models) {
        this.byId.set(entry.id.toLowerCase(), entry);
        for (const alias of entry.aliases) {
          this.byId.set(alias.toLowerCase(), entry);
        }
      }
    }
  }

  lookup(model: string): ModelPriceEntry | null {
    const key = model.trim().toLowerCase();
    if (!key) return null;

    const exact = this.byId.get(key);
    if (exact) return exact;

    // Strip common provider prefixes like "anthropic/" or "openai/".
    const slashIdx = key.indexOf("/");
    if (slashIdx > 0) {
      const stripped = key.slice(slashIdx + 1);
      const afterSlash = this.byId.get(stripped);
      if (afterSlash) return afterSlash;
    }

    // Strip trailing 8-digit date stamp (e.g. "-20250929") as a fallback.
    const withoutDate = key.replace(/-\d{8}$/, "");
    if (withoutDate !== key) {
      const base = this.byId.get(withoutDate);
      if (base) return base;
    }

    return null;
  }

  estimate(model: string, tokens: TokenCounts): CostEstimate {
    const normalized = model.trim().toLowerCase();
    // Explicitly recognize local inference prefixes (`ollama/`, `local/`, `lmstudio/`) as zero-cost.
    if (
      normalized.startsWith("ollama/") ||
      normalized.startsWith("local/") ||
      normalized.startsWith("lmstudio/")
    ) {
      const exactEntry = this.lookup(model);
      return {
        estimatedCostUsd: 0,
        pricingStatus: "zero",
        matchedModelId: exactEntry?.id ?? normalized,
        asOf: exactEntry?.asOf ?? null,
      };
    }

    const entry = this.lookup(model);
    if (!entry) {
      return {
        estimatedCostUsd: null,
        pricingStatus: "unpriced",
        matchedModelId: null,
        asOf: null,
      };
    }

    if (entry.zeroCost) {
      return {
        estimatedCostUsd: 0,
        pricingStatus: "zero",
        matchedModelId: entry.id,
        asOf: entry.asOf,
      };
    }

    const rates = entry.perMillionUsd;
    const cacheWrite1hRate = rates.cacheWrite1h ?? rates.cacheWrite5m;

    const cost =
      (tokens.input * rates.input +
        tokens.output * rates.output +
        tokens.cacheRead * rates.cacheRead +
        tokens.cacheWrite5m * rates.cacheWrite5m +
        tokens.cacheWrite1h * cacheWrite1hRate) /
      ONE_MILLION;

    // Round to 8 decimal places to prevent IEEE-754 floating-point noise.
    const rounded = Math.round(cost * 1e8) / 1e8;

    return {
      estimatedCostUsd: rounded,
      pricingStatus: "estimated",
      matchedModelId: entry.id,
      asOf: entry.asOf,
    };
  }

  findStale(now: Date, maxAgeDays = 180): StalePriceFinding[] {
    const findings: StalePriceFinding[] = [];
    const nowMs = now.getTime();
    for (const table of this.tables) {
      for (const entry of table.models) {
        const asOfMs = Date.parse(`${entry.asOf}T00:00:00Z`);
        const ageDays = Math.floor((nowMs - asOfMs) / (1000 * 60 * 60 * 24));
        if (ageDays > maxAgeDays) {
          findings.push({
            provider: table.provider,
            modelId: entry.id,
            asOf: entry.asOf,
            ageDays,
          });
        }
      }
    }
    return findings;
  }

  getTables(): readonly PriceTable[] {
    return this.tables;
  }
}
