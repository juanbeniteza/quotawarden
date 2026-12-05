import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BudgetStateSnapshot } from "@quotawarden/core";
import { afterEach, describe, expect, it } from "vitest";
import {
  evaluateClaudeHook,
  formatStatusline,
  installClaudeCodeHooks,
  installClaudeStatusline,
  uninstallClaudeCodeHooks,
} from "./index.js";

function makeSnapshot(overrides: Partial<BudgetStateSnapshot> = {}): BudgetStateSnapshot {
  return {
    schemaVersion: 1,
    generatedAt: "2026-12-04T20:00:00.000Z",
    paused: false,
    pauseUntil: null,
    pauseReason: null,
    overallStatus: "block",
    decisions: [
      {
        budgetName: "daily-overall",
        status: "block",
        window: "day",
        unit: "usd",
        current: 26.4,
        limit: 25,
        ratio: 1.056,
        unpricedEvents: 0,
        enforce: ["claude-code-hook"],
        reason:
          "Budget 'daily-overall' (day) exceeded block threshold: $26.40 est. / $25.00 est. (106%)",
      },
    ],
    ...overrides,
  };
}

describe("Claude Code fail-open enforcement hook", () => {
  const dirs: string[] = [];

  function tempDir(): string {
    const d = mkdtempSync(join(tmpdir(), "qw-hook-"));
    dirs.push(d);
    return d;
  }

  afterEach(() => {
    for (const d of dirs.splice(0)) {
      rmSync(d, { recursive: true, force: true });
    }
  });

  it("blocks UserPromptSubmit and PreToolUse with structured JSON when over budget", () => {
    const dir = tempDir();
    const snapPath = join(dir, "budget-state.json");
    writeFileSync(snapPath, JSON.stringify(makeSnapshot()), "utf8");

    const now = new Date("2026-12-04T20:05:00.000Z");
    const promptRes = evaluateClaudeHook({
      snapshotPath: snapPath,
      event: "UserPromptSubmit",
      now,
      env: {},
    });
    expect(promptRes.action).toBe("block");
    expect(promptRes.stdoutJson?.decision).toBe("block");
    expect(String(promptRes.stdoutJson?.reason)).toContain("daily-overall");
    expect(String(promptRes.stdoutJson?.reason)).toContain("quotawarden pause");

    const toolRes = evaluateClaudeHook({
      snapshotPath: snapPath,
      event: "PreToolUse",
      now,
      env: {},
    });
    expect(toolRes.action).toBe("block");
    const hookOut = toolRes.stdoutJson?.hookSpecificOutput as Record<string, unknown>;
    expect(hookOut.hookEventName).toBe("PreToolUse");
    expect(hookOut.permissionDecision).toBe("deny");
    expect(String(hookOut.permissionDecisionReason)).toContain("daily-overall");
  });

  it("fails open on missing file, corrupt JSON, kill switch, pause, and staleness", () => {
    const dir = tempDir();
    const snapPath = join(dir, "budget-state.json");
    const now = new Date("2026-12-04T20:05:00.000Z");

    // Missing file
    expect(
      evaluateClaudeHook({ snapshotPath: snapPath, event: "PreToolUse", now, env: {} }).action,
    ).toBe("allow");

    // Corrupt JSON
    writeFileSync(snapPath, "{not valid json", "utf8");
    expect(
      evaluateClaudeHook({ snapshotPath: snapPath, event: "PreToolUse", now, env: {} }).action,
    ).toBe("allow");

    // Valid blocking snapshot, overridden by QUOTAWARDEN_DISABLE=1
    writeFileSync(snapPath, JSON.stringify(makeSnapshot()), "utf8");
    expect(
      evaluateClaudeHook({
        snapshotPath: snapPath,
        event: "PreToolUse",
        now,
        env: { QUOTAWARDEN_DISABLE: "1" },
      }).action,
    ).toBe("allow");

    // Valid blocking snapshot, overridden by paused state
    writeFileSync(
      snapPath,
      JSON.stringify(makeSnapshot({ paused: true, pauseReason: "hotfix" })),
      "utf8",
    );
    expect(
      evaluateClaudeHook({ snapshotPath: snapPath, event: "PreToolUse", now, env: {} }).action,
    ).toBe("allow");

    // Valid blocking snapshot, stale (>60m)
    writeFileSync(snapPath, JSON.stringify(makeSnapshot()), "utf8");
    const twoHoursLater = new Date("2026-12-04T22:05:00.000Z");
    const staleRes = evaluateClaudeHook({
      snapshotPath: snapPath,
      event: "PreToolUse",
      now: twoHoursLater,
      env: {},
    });
    expect(staleRes.action).toBe("allow");
    expect(staleRes.failOpenReason).toContain("stale");
  });

  it("installs and uninstalls hooks in settings.json without clobbering existing hooks", () => {
    const dir = tempDir();
    const settingsPath = join(dir, "settings.json");
    writeFileSync(
      settingsPath,
      JSON.stringify(
        {
          theme: "dark",
          hooks: {
            PreToolUse: [
              { matcher: "Bash", hooks: [{ type: "command", command: "my-other-hook" }] },
            ],
          },
        },
        null,
        2,
      ),
      "utf8",
    );

    installClaudeCodeHooks(settingsPath, "quotawarden");
    // Re-installing is idempotent
    installClaudeCodeHooks(settingsPath, "quotawarden");

    const afterInstall = JSON.parse(readFileSync(settingsPath, "utf8"));
    expect(afterInstall.theme).toBe("dark");
    expect(afterInstall.hooks.PreToolUse).toHaveLength(2);
    expect(afterInstall.hooks.UserPromptSubmit).toHaveLength(1);

    const removed = uninstallClaudeCodeHooks(settingsPath);
    expect(removed.removedCount).toBe(2);

    const afterUninstall = JSON.parse(readFileSync(settingsPath, "utf8"));
    expect(afterUninstall.theme).toBe("dark");
    expect(afterUninstall.hooks.PreToolUse).toHaveLength(1);
    expect(afterUninstall.hooks.UserPromptSubmit).toBeUndefined();
  });

  it("formats compact statusline text (allow, warn, block, paused, stale, missing) and installs statusLine", () => {
    const dir = tempDir();
    const snapPath = join(dir, "budget-state.json");
    const now = new Date("2026-12-04T20:05:00.000Z");

    expect(formatStatusline({ snapshotPath: snapPath, now }).text).toBe("QW --");

    writeFileSync(snapPath, JSON.stringify(makeSnapshot()), "utf8");
    const blocked = formatStatusline({ snapshotPath: snapPath, now });
    expect(blocked.status).toBe("block");
    expect(blocked.text).toBe("QW BLOCK $26.40/$25 (106%)");

    writeFileSync(snapPath, JSON.stringify(makeSnapshot({ paused: true })), "utf8");
    expect(formatStatusline({ snapshotPath: snapPath, now }).text).toBe(
      "QW PAUSED $26.40/$25 (106%)",
    );

    const stale = formatStatusline({
      snapshotPath: snapPath,
      now: new Date("2026-12-04T22:05:00.000Z"),
    });
    expect(stale.stale).toBe(true);
    expect(stale.text).toContain("(stale)");

    const settingsPath = join(dir, "settings.json");
    writeFileSync(settingsPath, JSON.stringify({ theme: "dark" }), "utf8");
    installClaudeStatusline(settingsPath, "quotawarden");
    const updated = JSON.parse(readFileSync(settingsPath, "utf8"));
    expect(updated.theme).toBe("dark");
    expect(updated.statusLine).toEqual({ type: "command", command: "quotawarden statusline" });
  });
});
