import { parse as parseYaml } from "yaml";
import { z } from "zod";
import { DEFAULT_PRIVACY_CONFIG, PrivacyConfigSchema } from "./privacy.js";
import {
  type BudgetDecision,
  BudgetScopeSchema,
  type BudgetStatus,
  BudgetUnitSchema,
  BudgetWindowSchema,
  type UsageEvent,
  totalTokens,
} from "./schema.js";

export const BudgetThresholdsSchema = z
  .object({
    warn: z.number().positive().max(10).optional(),
    block: z.number().positive().max(10).optional(),
  })
  .strict()
  .refine((v) => v.warn !== undefined || v.block !== undefined, {
    message: "At least one of 'warn' or 'block' threshold must be set",
  });

export const BudgetRuleSchema = z
  .object({
    name: z.string().min(1).max(64),
    window: BudgetWindowSchema,
    unit: BudgetUnitSchema.default("usd"),
    limit: z.number().positive(),
    scope: BudgetScopeSchema.optional(),
    on: BudgetThresholdsSchema.default({ warn: 0.8, block: 1.0 }),
    enforce: z.array(z.string().min(1)).default(["claude-code-hook"]),
  })
  .strict();

export type BudgetRule = z.infer<typeof BudgetRuleSchema>;

export const BudgetPolicySchema = z
  .object({
    version: z.literal(1),
    currency: z.literal("USD").default("USD"),
    privacy: PrivacyConfigSchema.default(DEFAULT_PRIVACY_CONFIG),
    aliases: z
      .object({
        machines: z.record(z.string(), z.string().min(1)).default({}),
        projects: z.record(z.string(), z.string().min(1)).default({}),
        branches: z.record(z.string(), z.string().min(1)).default({}),
      })
      .strict()
      .optional(),
    budgets: z.array(BudgetRuleSchema).default([]),
  })
  .strict()
  .transform((policy) => {
    // Allow top-level `aliases` shorthand (from the spec) merged into `privacy`.
    if (!policy.aliases) {
      return policy;
    }
    return {
      ...policy,
      privacy: {
        ...policy.privacy,
        machines: { ...policy.aliases.machines, ...policy.privacy.machines },
        projects: { ...policy.aliases.projects, ...policy.privacy.projects },
        branches: { ...policy.aliases.branches, ...policy.privacy.branches },
      },
    };
  });

export type BudgetPolicy = z.output<typeof BudgetPolicySchema>;

export const DEFAULT_POLICY: BudgetPolicy = BudgetPolicySchema.parse({
  version: 1,
  currency: "USD",
  budgets: [],
});

export function parsePolicyYaml(yamlContent: string): BudgetPolicy {
  const raw: unknown = parseYaml(yamlContent);
  if (raw === null || raw === undefined) {
    return DEFAULT_POLICY;
  }
  return BudgetPolicySchema.parse(raw);
}

export interface EvaluationContext {
  now: Date;
  sessionId?: string;
  machine?: string;
  project?: string;
  harness?: string;
  useUtc?: boolean;
}

function parseMinutes(hhmm: string): number {
  const [hStr, mStr] = hhmm.split(":");
  const h = Number(hStr);
  const m = Number(mStr);
  return h * 60 + m;
}

/**
 * Checks if `now` falls inside an `HH:MM-HH:MM` window (supports overnight wrap like `22:00-07:00`).
 */
export function isWithinHours(now: Date, hours: string, useUtc = false): boolean {
  const parts = hours.split("-");
  if (parts.length !== 2) return false;
  const start = parseMinutes(parts[0] as string);
  const end = parseMinutes(parts[1] as string);
  const current =
    (useUtc ? now.getUTCHours() : now.getHours()) * 60 +
    (useUtc ? now.getUTCMinutes() : now.getMinutes());

  if (start === end) {
    return true;
  }
  if (start < end) {
    return current >= start && current < end;
  }
  // Overnight wrap, e.g. 22:00-07:00
  return current >= start || current < end;
}

export function getWindowStart(now: Date, window: "day" | "week", useUtc = false): Date {
  if (useUtc) {
    const start = new Date(
      Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), 0, 0, 0, 0),
    );
    if (window === "week") {
      // ISO week starts Monday
      const day = start.getUTCDay();
      const diffToMonday = day === 0 ? 6 : day - 1;
      start.setUTCDate(start.getUTCDate() - diffToMonday);
    }
    return start;
  }

  const start = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 0, 0, 0);
  if (window === "week") {
    const day = start.getDay();
    const diffToMonday = day === 0 ? 6 : day - 1;
    start.setDate(start.getDate() - diffToMonday);
  }
  return start;
}

function formatAmount(value: number, unit: "usd" | "tokens"): string {
  if (unit === "usd") {
    return `$${value.toFixed(2)} est.`;
  }
  return `${Math.round(value).toLocaleString("en-US")} tokens`;
}

export function highestStatus(statuses: readonly BudgetStatus[]): BudgetStatus {
  if (statuses.includes("block")) return "block";
  if (statuses.includes("warn")) return "warn";
  return "allow";
}

export function evaluateBudgets(
  policy: BudgetPolicy,
  events: readonly UsageEvent[],
  context: EvaluationContext,
): BudgetDecision[] {
  const nowMs = context.now.getTime();
  const useUtc = context.useUtc ?? false;

  return policy.budgets.map((rule) => {
    const scope = rule.scope;

    // If the rule has an active hours scope and we are outside those hours, it does not trigger.
    if (scope?.hours && !isWithinHours(context.now, scope.hours, useUtc)) {
      return {
        budgetName: rule.name,
        status: "allow",
        window: rule.window,
        unit: rule.unit,
        current: 0,
        limit: rule.limit,
        ratio: 0,
        unpricedEvents: 0,
        enforce: rule.enforce,
        ...(scope ? { scope } : {}),
        reason: null,
      };
    }

    // If evaluating for a specific context machine/project/harness, skip rules scoped to a different one.
    if (context.machine && scope?.machine && scope.machine !== context.machine) {
      return {
        budgetName: rule.name,
        status: "allow",
        window: rule.window,
        unit: rule.unit,
        current: 0,
        limit: rule.limit,
        ratio: 0,
        unpricedEvents: 0,
        enforce: rule.enforce,
        ...(scope ? { scope } : {}),
        reason: null,
      };
    }
    if (context.project && scope?.project && scope.project !== context.project) {
      return {
        budgetName: rule.name,
        status: "allow",
        window: rule.window,
        unit: rule.unit,
        current: 0,
        limit: rule.limit,
        ratio: 0,
        unpricedEvents: 0,
        enforce: rule.enforce,
        ...(scope ? { scope } : {}),
        reason: null,
      };
    }
    if (context.harness && scope?.harness && scope.harness !== context.harness) {
      return {
        budgetName: rule.name,
        status: "allow",
        window: rule.window,
        unit: rule.unit,
        current: 0,
        limit: rule.limit,
        ratio: 0,
        unpricedEvents: 0,
        enforce: rule.enforce,
        ...(scope ? { scope } : {}),
        reason: null,
      };
    }

    const windowStartMs =
      rule.window === "session" ? 0 : getWindowStart(context.now, rule.window, useUtc).getTime();

    let current = 0;
    let unpricedEvents = 0;

    // For session window without explicit sessionId, evaluate the highest-spend active session (last 24h)
    // or the specific sessionId if provided.
    if (rule.window === "session" && !context.sessionId) {
      const recentCutoffMs = nowMs - 24 * 60 * 60 * 1000;
      const bySession = new Map<string, { value: number; unpriced: number }>();

      for (const ev of events) {
        const ts = Date.parse(ev.timestamp);
        if (ts < recentCutoffMs || ts > nowMs) continue;
        if (scope?.machine && ev.machine !== scope.machine) continue;
        if (scope?.project && ev.project !== scope.project) continue;
        if (scope?.harness && ev.harness !== scope.harness) continue;
        if (scope?.model && ev.model !== scope.model) continue;

        const bucket = bySession.get(ev.sessionId) ?? { value: 0, unpriced: 0 };
        if (rule.unit === "usd") {
          if (ev.estimatedCostUsd === null) {
            bucket.unpriced += 1;
          } else {
            bucket.value += ev.estimatedCostUsd;
          }
        } else {
          bucket.value += totalTokens(ev.tokens);
        }
        bySession.set(ev.sessionId, bucket);
      }

      for (const bucket of bySession.values()) {
        if (bucket.value >= current) {
          current = bucket.value;
          unpricedEvents = bucket.unpriced;
        }
      }
    } else {
      for (const ev of events) {
        const ts = Date.parse(ev.timestamp);
        if (rule.window === "session") {
          if (ev.sessionId !== context.sessionId) continue;
        } else if (ts < windowStartMs || ts > nowMs) {
          continue;
        }

        if (scope?.machine && ev.machine !== scope.machine) continue;
        if (scope?.project && ev.project !== scope.project) continue;
        if (scope?.harness && ev.harness !== scope.harness) continue;
        if (scope?.model && ev.model !== scope.model) continue;

        if (rule.unit === "usd") {
          if (ev.estimatedCostUsd === null) {
            unpricedEvents += 1;
          } else {
            current += ev.estimatedCostUsd;
          }
        } else {
          current += totalTokens(ev.tokens);
        }
      }
    }

    current = rule.unit === "usd" ? Math.round(current * 1e6) / 1e6 : Math.round(current);
    const ratio = Math.round((current / rule.limit) * 1e4) / 1e4;

    let status: BudgetStatus = "allow";
    let reason: string | null = null;

    if (rule.on.block !== undefined && ratio >= rule.on.block) {
      status = "block";
      reason = `Budget '${rule.name}' (${rule.window}) exceeded block threshold: ${formatAmount(current, rule.unit)} / ${formatAmount(rule.limit, rule.unit)} (${Math.round(ratio * 100)}%)`;
    } else if (rule.on.warn !== undefined && ratio >= rule.on.warn) {
      status = "warn";
      reason = `Budget '${rule.name}' (${rule.window}) reached warn threshold: ${formatAmount(current, rule.unit)} / ${formatAmount(rule.limit, rule.unit)} (${Math.round(ratio * 100)}%)`;
    }

    return {
      budgetName: rule.name,
      status,
      window: rule.window,
      unit: rule.unit,
      current,
      limit: rule.limit,
      ratio,
      unpricedEvents,
      enforce: rule.enforce,
      ...(scope ? { scope } : {}),
      reason,
    };
  });
}
