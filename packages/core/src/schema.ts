import { z } from "zod";

export const UNATTRIBUTED = "unattributed" as const;

export const TokenCountsSchema = z
  .object({
    input: z.number().int().nonnegative(),
    output: z.number().int().nonnegative(),
    cacheRead: z.number().int().nonnegative().default(0),
    cacheWrite5m: z.number().int().nonnegative().default(0),
    cacheWrite1h: z.number().int().nonnegative().default(0),
    reasoning: z.number().int().nonnegative().default(0),
  })
  .strict();

export type TokenCounts = z.infer<typeof TokenCountsSchema>;

export function totalTokens(tokens: TokenCounts): number {
  return (
    tokens.input + tokens.output + tokens.cacheRead + tokens.cacheWrite5m + tokens.cacheWrite1h
  );
}

/**
 * Normalized usage event. Uses `.strict()` so no prompt, response, or arbitrary
 * text fields can ever pass validation or leak out of a machine.
 */
export const UsageEventSchema = z
  .object({
    schemaVersion: z.literal(1),
    eventId: z.string().min(8).max(128),
    timestamp: z.string().datetime({ offset: true }),
    harness: z.string().min(1).max(64),
    harnessVersion: z.string().max(64).nullable(),
    machine: z.string().min(1).max(128),
    project: z.string().min(1).max(256),
    branch: z.string().min(1).max(128).nullable(),
    sessionId: z.string().min(1).max(128),
    isSubagent: z.boolean().default(false),
    model: z.string().min(1).max(128),
    tokens: TokenCountsSchema,
    estimatedCostUsd: z.number().nonnegative().nullable(),
    pricingStatus: z.enum(["estimated", "unpriced", "zero"]),
    attribution: z.enum(["attributed", "unattributed"]),
  })
  .strict();

export type UsageEvent = z.infer<typeof UsageEventSchema>;

export const BudgetStatusSchema = z.enum(["allow", "warn", "block"]);
export type BudgetStatus = z.infer<typeof BudgetStatusSchema>;

export const BudgetUnitSchema = z.enum(["usd", "tokens"]);
export type BudgetUnit = z.infer<typeof BudgetUnitSchema>;

export const BudgetWindowSchema = z.enum(["day", "week", "session"]);
export type BudgetWindow = z.infer<typeof BudgetWindowSchema>;

export const BudgetScopeSchema = z
  .object({
    machine: z.string().min(1).optional(),
    project: z.string().min(1).optional(),
    harness: z.string().min(1).optional(),
    model: z.string().min(1).optional(),
    hours: z
      .string()
      .regex(/^\d{2}:\d{2}-\d{2}:\d{2}$/, "hours must be HH:MM-HH:MM")
      .optional(),
  })
  .strict();

export type BudgetScope = z.infer<typeof BudgetScopeSchema>;

export const BudgetDecisionSchema = z
  .object({
    budgetName: z.string().min(1),
    status: BudgetStatusSchema,
    window: BudgetWindowSchema,
    unit: BudgetUnitSchema,
    current: z.number().nonnegative(),
    limit: z.number().positive(),
    ratio: z.number().nonnegative(),
    unpricedEvents: z.number().int().nonnegative(),
    enforce: z.array(z.string()),
    scope: BudgetScopeSchema.optional(),
    reason: z.string().nullable(),
  })
  .strict();

export type BudgetDecision = z.infer<typeof BudgetDecisionSchema>;

/**
 * Compact atomic snapshot written to disk after each sync so synchronous
 * enforcement hooks can make fail-open decisions in <10ms without SQLite or network I/O.
 */
export const BudgetStateSnapshotSchema = z
  .object({
    schemaVersion: z.literal(1),
    generatedAt: z.string().datetime({ offset: true }),
    paused: z.boolean(),
    pauseUntil: z.string().datetime({ offset: true }).nullable(),
    pauseReason: z.string().nullable(),
    overallStatus: BudgetStatusSchema,
    decisions: z.array(BudgetDecisionSchema),
  })
  .strict();

export type BudgetStateSnapshot = z.infer<typeof BudgetStateSnapshotSchema>;
