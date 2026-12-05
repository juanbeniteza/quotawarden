import { createHash } from "node:crypto";
import { z } from "zod";
import { UNATTRIBUTED } from "./schema.js";

export const PrivacyConfigSchema = z
  .object({
    mode: z.enum(["strict", "raw"]).default("strict"),
    salt: z.string().default(""),
    hashBranches: z.boolean().default(true),
    machines: z.record(z.string(), z.string().min(1)).default({}),
    projects: z.record(z.string(), z.string().min(1)).default({}),
    branches: z.record(z.string(), z.string().min(1)).default({}),
  })
  .strict();

export type PrivacyConfig = z.infer<typeof PrivacyConfigSchema>;

export const DEFAULT_PRIVACY_CONFIG: PrivacyConfig = PrivacyConfigSchema.parse({});

export function shortHash(value: string, salt = ""): string {
  return createHash("sha256")
    .update(salt ? `${salt}\0${value}` : value)
    .digest("hex")
    .slice(0, 12);
}

export function computeEventId(harness: string, parts: readonly string[]): string {
  const hash = createHash("sha256");
  hash.update(harness);
  for (const part of parts) {
    hash.update("\0");
    hash.update(part);
  }
  return hash.digest("hex").slice(0, 32);
}

function normalizePath(p: string): string {
  return p.replace(/\\/g, "/").replace(/\/+$/, "");
}

export function resolveMachineAlias(
  rawMachine: string | null | undefined,
  config: PrivacyConfig = DEFAULT_PRIVACY_CONFIG,
): string {
  const trimmed = rawMachine?.trim();
  if (!trimmed) {
    return UNATTRIBUTED;
  }
  const mapped = config.machines[trimmed];
  if (mapped) {
    return mapped;
  }
  if (config.mode === "raw") {
    return trimmed;
  }
  return `machine-${shortHash(trimmed, config.salt)}`;
}

export interface ProjectResolution {
  project: string;
  attribution: "attributed" | "unattributed";
}

export function resolveProjectAlias(
  rawProject: string | null | undefined,
  config: PrivacyConfig = DEFAULT_PRIVACY_CONFIG,
): ProjectResolution {
  const trimmed = rawProject?.trim();
  if (!trimmed) {
    return { project: UNATTRIBUTED, attribution: "unattributed" };
  }

  const normalized = normalizePath(trimmed);

  // Check exact match first, then longest prefix match.
  let bestKey: string | null = null;
  let bestAlias: string | null = null;
  for (const [rawKey, alias] of Object.entries(config.projects)) {
    const normKey = normalizePath(rawKey);
    if (normalized === normKey || normalized.startsWith(`${normKey}/`)) {
      if (bestKey === null || normKey.length > bestKey.length) {
        bestKey = normKey;
        bestAlias = alias;
      }
    }
  }
  if (bestAlias) {
    return { project: bestAlias, attribution: "attributed" };
  }

  if (config.mode === "raw") {
    return { project: normalized, attribution: "attributed" };
  }

  return {
    project: `proj-${shortHash(normalized, config.salt)}`,
    attribution: "attributed",
  };
}

export function resolveBranchAlias(
  rawBranch: string | null | undefined,
  config: PrivacyConfig = DEFAULT_PRIVACY_CONFIG,
): string | null {
  const trimmed = rawBranch?.trim();
  if (!trimmed) {
    return null;
  }
  const mapped = config.branches[trimmed];
  if (mapped) {
    return mapped;
  }
  if (config.hashBranches || config.mode === "strict") {
    return `branch-${shortHash(trimmed, config.salt)}`;
  }
  return trimmed;
}
