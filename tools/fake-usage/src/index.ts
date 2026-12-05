import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  DEFAULT_PRIVACY_CONFIG,
  type PriceCatalog,
  type PrivacyConfig,
  type UsageEvent,
  UsageEventSchema,
  computeEventId,
  resolveBranchAlias,
  resolveMachineAlias,
  resolveProjectAlias,
} from "@quotawarden/core";

export interface FakeUsageOptions {
  now?: Date;
  days?: number;
  seed?: number;
  privacy?: PrivacyConfig;
  prices: PriceCatalog;
}

/** Deterministic PRNG (Mulberry32) so synthetic usage is 100% reproducible. */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const SYNTHETIC_MACHINES = ["laptop-sim", "workstation-sim", "ci-runner-sim"] as const;
const SYNTHETIC_PROJECTS = [
  "/workspace/acme-api",
  "/workspace/billing-web",
  "/workspace/infra-ops",
  null, // produces honest unattributed bucket entries
] as const;
const SYNTHETIC_MODELS = ["claude-sonnet-4-6", "claude-opus-4-6", "claude-haiku-4-5"] as const;
const SYNTHETIC_BRANCHES = ["main", "feat/checkout", "fix/retry-loop", null] as const;

export function generateSyntheticEvents(options: FakeUsageOptions): UsageEvent[] {
  const now = options.now ?? new Date("2026-12-04T18:00:00.000Z");
  const days = options.days ?? 7;
  const rng = mulberry32(options.seed ?? 42);
  const privacy = options.privacy ?? DEFAULT_PRIVACY_CONFIG;
  const events: UsageEvent[] = [];

  for (let dayOffset = days - 1; dayOffset >= 0; dayOffset--) {
    const eventsToday = 4 + Math.floor(rng() * 5);
    for (let i = 0; i < eventsToday; i++) {
      const machineRaw =
        SYNTHETIC_MACHINES[Math.floor(rng() * SYNTHETIC_MACHINES.length)] ?? "laptop-sim";
      const projectRaw = SYNTHETIC_PROJECTS[Math.floor(rng() * SYNTHETIC_PROJECTS.length)] ?? null;
      const model =
        SYNTHETIC_MODELS[Math.floor(rng() * SYNTHETIC_MODELS.length)] ?? "claude-sonnet-4-6";
      const branchRaw = SYNTHETIC_BRANCHES[Math.floor(rng() * SYNTHETIC_BRANCHES.length)] ?? null;

      const ts = new Date(
        now.getTime() - dayOffset * 24 * 60 * 60 * 1000 - Math.floor(rng() * 12 * 3600 * 1000),
      );
      const sessionId = `sim-${machineRaw}-d${dayOffset}-s${Math.floor(i / 2)}`;

      const tokens = {
        input: 800 + Math.floor(rng() * 8000),
        output: 300 + Math.floor(rng() * 4000),
        cacheRead: Math.floor(rng() * 60_000),
        cacheWrite5m: Math.floor(rng() * 12_000),
        cacheWrite1h: rng() > 0.7 ? Math.floor(rng() * 5000) : 0,
        reasoning: rng() > 0.5 ? Math.floor(rng() * 1500) : 0,
      };

      const estimate = options.prices.estimate(model, tokens);
      const { project, attribution } = resolveProjectAlias(projectRaw, privacy);
      const eventId = computeEventId("claude-code", [sessionId, String(i), ts.toISOString()]);

      events.push(
        UsageEventSchema.parse({
          schemaVersion: 1,
          eventId,
          timestamp: ts.toISOString(),
          harness: "claude-code",
          harnessVersion: "2.1.335",
          machine: resolveMachineAlias(machineRaw, privacy),
          project,
          branch: resolveBranchAlias(branchRaw, privacy),
          sessionId,
          isSubagent: i % 4 === 3,
          model,
          tokens,
          estimatedCostUsd: estimate.estimatedCostUsd,
          pricingStatus: estimate.pricingStatus,
          attribution,
        }),
      );
    }
  }

  return events.sort((a, b) => a.timestamp.localeCompare(b.timestamp));
}

/**
 * Writes synthetic Claude Code JSONL files (including multi-block duplicates and a subagent log)
 * into `targetDir` so local CLI sync & budget blocking can be tested without real usage logs.
 */
export function writeSyntheticClaudeLogs(
  targetDir: string,
  options: { now?: Date; heavySpend?: boolean } = {},
): { filesWritten: string[]; expectedUniqueEvents: number } {
  const now = options.now ?? new Date();
  const heavy = options.heavySpend ?? false;
  const projectDir = join(targetDir, "-workspace-synthetic-demo");
  const subagentDir = join(projectDir, "subagents");
  mkdirSync(subagentDir, { recursive: true });

  const ts1 = new Date(now.getTime() - 20 * 60 * 1000).toISOString();
  const ts2 = new Date(now.getTime() - 10 * 60 * 1000).toISOString();
  const ts3 = new Date(now.getTime() - 5 * 60 * 1000).toISOString();

  const scale = heavy ? 100 : 1;

  const mainLines = [
    JSON.stringify({
      type: "user",
      version: "2.1.335",
      sessionId: "demo-sess-1",
      timestamp: ts1,
      cwd: "/workspace/synthetic-demo",
      gitBranch: "feat/demo-guard",
      message: { role: "user", content: "SYNTHETIC_PROMPT_NEVER_STORED" },
    }),
    // Multi-block duplicate sharing msg_demo_1 + req_demo_1 (should count once)
    JSON.stringify({
      type: "assistant",
      version: "2.1.335",
      sessionId: "demo-sess-1",
      timestamp: ts1,
      cwd: "/workspace/synthetic-demo",
      gitBranch: "feat/demo-guard",
      requestId: "req_demo_1",
      apiBlockIndex: 0,
      message: {
        id: "msg_demo_1",
        role: "assistant",
        model: "claude-opus-4-6",
        content: [{ type: "thinking", thinking: "SYNTHETIC_THINKING" }],
        usage: {
          input_tokens: 15_000 * scale,
          output_tokens: 4_000 * scale,
          cache_read_input_tokens: 80_000 * scale,
          cache_creation_input_tokens: 10_000 * scale,
          cache_creation: {
            ephemeral_5m_input_tokens: 8_000 * scale,
            ephemeral_1h_input_tokens: 2_000 * scale,
          },
          output_tokens_details: { thinking_tokens: 1_000 * scale },
        },
      },
    }),
    JSON.stringify({
      type: "assistant",
      version: "2.1.335",
      sessionId: "demo-sess-1",
      timestamp: ts1,
      cwd: "/workspace/synthetic-demo",
      gitBranch: "feat/demo-guard",
      requestId: "req_demo_1",
      apiBlockIndex: 1,
      message: {
        id: "msg_demo_1",
        role: "assistant",
        model: "claude-opus-4-6",
        content: [{ type: "text", text: "SYNTHETIC_OUTPUT" }],
        usage: {
          input_tokens: 15_000 * scale,
          output_tokens: 4_000 * scale,
          cache_read_input_tokens: 80_000 * scale,
          cache_creation_input_tokens: 10_000 * scale,
          cache_creation: {
            ephemeral_5m_input_tokens: 8_000 * scale,
            ephemeral_1h_input_tokens: 2_000 * scale,
          },
          output_tokens_details: { thinking_tokens: 1_000 * scale },
        },
      },
    }),
    // Second event with missing cwd -> unattributed
    JSON.stringify({
      type: "assistant",
      version: "2.1.335",
      sessionId: "demo-sess-1",
      timestamp: ts2,
      requestId: "req_demo_2",
      message: {
        id: "msg_demo_2",
        role: "assistant",
        model: "claude-sonnet-4-6",
        content: [{ type: "text", text: "SYNTHETIC_UNATTR" }],
        usage: {
          input_tokens: 10_000 * scale,
          output_tokens: 3_000 * scale,
          cache_read_input_tokens: 25_000 * scale,
          cache_creation_input_tokens: 0,
        },
      },
    }),
  ];

  const subagentLines = [
    JSON.stringify({
      type: "assistant",
      version: "2.1.335",
      sessionId: "demo-sess-1",
      timestamp: ts3,
      cwd: "/workspace/synthetic-demo",
      gitBranch: "feat/demo-guard",
      requestId: "req_demo_sub_1",
      isSidechain: true,
      message: {
        id: "msg_demo_sub_1",
        role: "assistant",
        model: "claude-haiku-4-5",
        content: [{ type: "text", text: "SYNTHETIC_SUBAGENT" }],
        usage: {
          input_tokens: 5_000 * scale,
          output_tokens: 1_200 * scale,
          cache_read_input_tokens: 10_000 * scale,
          cache_creation_input_tokens: 0,
        },
      },
    }),
  ];

  const mainFile = join(projectDir, "demo-sess-1.jsonl");
  const subFile = join(subagentDir, "agent-1.jsonl");
  writeFileSync(mainFile, `${mainLines.join("\n")}\n`, "utf8");
  writeFileSync(subFile, `${subagentLines.join("\n")}\n`, "utf8");

  return {
    filesWritten: [mainFile, subFile],
    expectedUniqueEvents: 3,
  };
}
