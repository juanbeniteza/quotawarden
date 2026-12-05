import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import {
  type BudgetDecision,
  type BudgetStateSnapshot,
  BudgetStateSnapshotSchema,
} from "@quotawarden/core";

export type ClaudeHookEvent = "UserPromptSubmit" | "PreToolUse";

export interface HookCheckOptions {
  snapshotPath: string;
  event: ClaudeHookEvent;
  env?: NodeJS.ProcessEnv;
  now?: Date;
  /** Fail open if snapshot is older than this many minutes (default 60; 0 disables). */
  maxStaleMinutes?: number;
}

export interface HookCheckOutcome {
  action: "allow" | "block";
  exitCode: number;
  stdoutJson: Record<string, unknown> | null;
  reason: string | null;
  failOpenReason: string | null;
  warnings: string[];
}

export const HOOK_ENFORCER_ID = "claude-code-hook";

function isKillSwitchEnabled(env: NodeJS.ProcessEnv): boolean {
  const val = env.QUOTAWARDEN_DISABLE?.trim().toLowerCase();
  return val === "1" || val === "true" || val === "yes";
}

function formatBlockMessage(blocking: readonly BudgetDecision[]): string {
  const lines = blocking.map(
    (d) =>
      d.reason ??
      `Budget '${d.budgetName}' (${d.window}) exceeded (${d.current} / ${d.limit} ${d.unit})`,
  );
  return [
    "QuotaWarden blocked this action:",
    ...lines.map((l) => `- ${l}`),
    "Override: run `quotawarden pause` (or `quotawarden pause --for 1h`) or set QUOTAWARDEN_DISABLE=1.",
  ].join("\n");
}

function buildAllowOutcome(
  failOpenReason: string | null,
  warnings: string[] = [],
): HookCheckOutcome {
  return {
    action: "allow",
    exitCode: 0,
    stdoutJson: null,
    reason: null,
    failOpenReason,
    warnings,
  };
}

/**
 * Evaluates a Claude Code hook check against the local atomic budget-state snapshot.
 * Always fails open on any error, missing file, corrupt JSON, staleness, or kill switch.
 */
export function evaluateClaudeHook(options: HookCheckOptions): HookCheckOutcome {
  const env = options.env ?? process.env;
  const now = options.now ?? new Date();

  try {
    if (isKillSwitchEnabled(env)) {
      return buildAllowOutcome("kill-switch: QUOTAWARDEN_DISABLE is set");
    }

    let rawText: string;
    try {
      rawText = readFileSync(options.snapshotPath, "utf8");
    } catch {
      return buildAllowOutcome("snapshot-missing");
    }

    let snapshot: BudgetStateSnapshot;
    try {
      snapshot = BudgetStateSnapshotSchema.parse(JSON.parse(rawText));
    } catch {
      return buildAllowOutcome("snapshot-invalid");
    }

    // Check pause override
    if (snapshot.paused) {
      if (!snapshot.pauseUntil || Date.parse(snapshot.pauseUntil) > now.getTime()) {
        return buildAllowOutcome(
          snapshot.pauseReason ? `paused: ${snapshot.pauseReason}` : "paused",
        );
      }
    }

    // Check snapshot freshness so a stopped collector never permanently bricks work
    const envStale = env.QUOTAWARDEN_MAX_STALE_MINUTES
      ? Number(env.QUOTAWARDEN_MAX_STALE_MINUTES)
      : undefined;
    const maxStaleMinutes = options.maxStaleMinutes ?? (Number.isFinite(envStale) ? envStale : 60);
    if (maxStaleMinutes && maxStaleMinutes > 0) {
      const ageMs = now.getTime() - Date.parse(snapshot.generatedAt);
      if (ageMs > maxStaleMinutes * 60 * 1000) {
        return buildAllowOutcome(`snapshot-stale (${Math.round(ageMs / 60000)}m old)`);
      }
    }

    const relevant = snapshot.decisions.filter((d) => d.enforce.includes(HOOK_ENFORCER_ID));
    const blocking = relevant.filter((d) => d.status === "block");
    const warnings = relevant
      .filter((d) => d.status === "warn" && d.reason)
      .map((d) => d.reason as string);

    if (blocking.length === 0) {
      return buildAllowOutcome(null, warnings);
    }

    const reason = formatBlockMessage(blocking);
    const stdoutJson: Record<string, unknown> =
      options.event === "PreToolUse"
        ? {
            hookSpecificOutput: {
              hookEventName: "PreToolUse",
              permissionDecision: "deny",
              permissionDecisionReason: reason,
            },
          }
        : {
            decision: "block",
            reason,
          };

    return {
      action: "block",
      exitCode: 0,
      stdoutJson,
      reason,
      failOpenReason: null,
      warnings,
    };
  } catch {
    // Absolute fail-open guarantee
    return buildAllowOutcome("unexpected-error");
  }
}

interface ClaudeHookEntry {
  matcher?: string;
  hooks: Array<{ type: string; command: string; timeout?: number }>;
}

interface ClaudeSettingsFile {
  hooks?: Record<string, ClaudeHookEntry[]>;
  [key: string]: unknown;
}

const HOOK_MARKER = "quotawarden hook check";

function isQuotaWardenEntry(entry: ClaudeHookEntry): boolean {
  return Array.isArray(entry.hooks) && entry.hooks.some((h) => h.command?.includes(HOOK_MARKER));
}

export function installClaudeCodeHooks(
  settingsPath: string,
  commandBase = "quotawarden",
  events: readonly ClaudeHookEvent[] = ["UserPromptSubmit", "PreToolUse"],
): { installed: ClaudeHookEvent[]; settingsPath: string } {
  let settings: ClaudeSettingsFile = {};
  try {
    const existing = readFileSync(settingsPath, "utf8");
    const parsed: unknown = JSON.parse(existing);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      settings = parsed as ClaudeSettingsFile;
    }
  } catch {
    // Fresh settings file
  }

  const hooksObj: Record<string, ClaudeHookEntry[]> = {
    ...(settings.hooks && typeof settings.hooks === "object" ? settings.hooks : {}),
  };

  for (const ev of events) {
    const current = Array.isArray(hooksObj[ev]) ? hooksObj[ev] : [];
    const filtered = current.filter((entry) => !isQuotaWardenEntry(entry));
    const entry: ClaudeHookEntry = {
      ...(ev === "PreToolUse" ? { matcher: "*" } : {}),
      hooks: [
        {
          type: "command",
          command: `${commandBase} hook check --event ${ev}`,
          timeout: 5,
        },
      ],
    };
    hooksObj[ev] = [...filtered, entry];
  }

  const updated: ClaudeSettingsFile = {
    ...settings,
    hooks: hooksObj,
  };

  mkdirSync(dirname(settingsPath), { recursive: true });
  const tmpPath = `${settingsPath}.${process.pid}.tmp`;
  writeFileSync(tmpPath, `${JSON.stringify(updated, null, 2)}\n`, "utf8");
  renameSync(tmpPath, settingsPath);

  return { installed: [...events], settingsPath };
}

export interface StatuslineOptions {
  snapshotPath: string;
  budgetName?: string;
  color?: boolean;
  now?: Date;
  maxStaleMinutes?: number;
}

export interface StatuslineResult {
  text: string;
  status: "allow" | "warn" | "block" | "paused" | "empty";
  stale: boolean;
  decision: BudgetDecision | null;
}

function formatCompactTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${Math.round(n / 1_000)}k`;
  return String(Math.round(n));
}

function formatCompactLimit(d: BudgetDecision): string {
  if (d.unit === "usd") {
    const cur = `$${d.current.toFixed(2)}`;
    const lim = Number.isInteger(d.limit) ? `$${d.limit}` : `$${d.limit.toFixed(2)}`;
    return `${cur}/${lim}`;
  }
  return `${formatCompactTokens(d.current)}/${formatCompactTokens(d.limit)}`;
}

const STATUS_RANK: Record<BudgetDecision["status"], number> = {
  allow: 0,
  warn: 1,
  block: 2,
};

/**
 * Formats a compact, single-line status string from the local `budget-state.json`
 * snapshot for Claude Code's statusLine or terminal prompts. Never throws.
 */
export function formatStatusline(options: StatuslineOptions): StatuslineResult {
  const now = options.now ?? new Date();
  const maxStaleMinutes = options.maxStaleMinutes ?? 60;

  let snapshot: BudgetStateSnapshot;
  try {
    const raw = readFileSync(options.snapshotPath, "utf8");
    snapshot = BudgetStateSnapshotSchema.parse(JSON.parse(raw));
  } catch {
    return { text: "QW --", status: "empty", stale: false, decision: null };
  }

  const ageMs = now.getTime() - Date.parse(snapshot.generatedAt);
  const stale = maxStaleMinutes > 0 && ageMs > maxStaleMinutes * 60 * 1000;

  if (snapshot.decisions.length === 0) {
    return { text: "QW --", status: "empty", stale, decision: null };
  }

  const chosen = options.budgetName
    ? (snapshot.decisions.find((d) => d.budgetName === options.budgetName) ?? null)
    : ([...snapshot.decisions].sort(
        (a, b) => STATUS_RANK[b.status] - STATUS_RANK[a.status] || b.ratio - a.ratio,
      )[0] ?? null);

  if (!chosen) {
    return { text: "QW --", status: "empty", stale, decision: null };
  }

  const pct = Math.round(chosen.ratio * 100);
  const amount = formatCompactLimit(chosen);
  const isPaused =
    snapshot.paused && (!snapshot.pauseUntil || Date.parse(snapshot.pauseUntil) > now.getTime());

  const effectiveStatus: StatuslineResult["status"] = isPaused ? "paused" : chosen.status;
  const tag =
    effectiveStatus === "paused"
      ? " PAUSED"
      : effectiveStatus === "block"
        ? " BLOCK"
        : effectiveStatus === "warn"
          ? " WARN"
          : "";
  const staleTag = stale ? " (stale)" : "";
  const plain = `QW${tag} ${amount} (${pct}%)${staleTag}`;

  if (!options.color) {
    return { text: plain, status: effectiveStatus, stale, decision: chosen };
  }

  const ansi =
    effectiveStatus === "block"
      ? "\x1b[31m"
      : effectiveStatus === "warn"
        ? "\x1b[33m"
        : effectiveStatus === "paused"
          ? "\x1b[36m"
          : "\x1b[32m";
  return {
    text: `${ansi}${plain}\x1b[0m`,
    status: effectiveStatus,
    stale,
    decision: chosen,
  };
}

export function installClaudeStatusline(
  settingsPath: string,
  commandBase = "quotawarden",
): { settingsPath: string; command: string } {
  let settings: ClaudeSettingsFile = {};
  try {
    const existing = readFileSync(settingsPath, "utf8");
    const parsed: unknown = JSON.parse(existing);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      settings = parsed as ClaudeSettingsFile;
    }
  } catch {
    // Fresh settings file
  }

  const command = `${commandBase} statusline`;
  const updated: ClaudeSettingsFile = {
    ...settings,
    statusLine: {
      type: "command",
      command,
    },
  };

  mkdirSync(dirname(settingsPath), { recursive: true });
  const tmpPath = `${settingsPath}.${process.pid}.tmp`;
  writeFileSync(tmpPath, `${JSON.stringify(updated, null, 2)}\n`, "utf8");
  renameSync(tmpPath, settingsPath);

  return { settingsPath, command };
}

export function uninstallClaudeCodeHooks(settingsPath: string): {
  removedCount: number;
  settingsPath: string;
} {
  let settings: ClaudeSettingsFile;
  try {
    settings = JSON.parse(readFileSync(settingsPath, "utf8")) as ClaudeSettingsFile;
  } catch {
    return { removedCount: 0, settingsPath };
  }

  if (!settings.hooks || typeof settings.hooks !== "object") {
    return { removedCount: 0, settingsPath };
  }

  let removedCount = 0;
  for (const key of Object.keys(settings.hooks)) {
    const arr = settings.hooks[key];
    if (!Array.isArray(arr)) continue;
    const kept = arr.filter((e) => !isQuotaWardenEntry(e));
    removedCount += arr.length - kept.length;
    if (kept.length === 0) {
      delete settings.hooks[key];
    } else {
      settings.hooks[key] = kept;
    }
  }

  if (Object.keys(settings.hooks).length === 0) {
    delete settings.hooks;
  }

  const tmpPath = `${settingsPath}.${process.pid}.tmp`;
  writeFileSync(tmpPath, `${JSON.stringify(settings, null, 2)}\n`, "utf8");
  renameSync(tmpPath, settingsPath);

  return { removedCount, settingsPath };
}
