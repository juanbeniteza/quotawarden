import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { writeSyntheticClaudeLogs } from "@quotawarden/fake-usage";
import { afterEach, describe, expect, it } from "vitest";

const cliBin = resolve(import.meta.dirname, "../dist/cli.js");

function runCli(
  args: string[],
  envOverrides: Record<string, string> = {},
): { stdout: string; stderr: string } {
  const stdout = execFileSync(process.execPath, [cliBin, ...args], {
    encoding: "utf8",
    env: {
      ...process.env,
      ...envOverrides,
    },
  });
  return { stdout, stderr: "" };
}

describe("quotawarden CLI end-to-end", () => {
  const tempDirs: string[] = [];

  function makeTempDir(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("syncs synthetic logs idempotently, enforces budgets via hooks, and honors pause/resume + kill switch", () => {
    const homeDir = makeTempDir("qw-home-");
    const logsDir = makeTempDir("qw-logs-");

    // 1. Initialize starter policy
    const initRes = runCli(["init", "--home", homeDir]);
    expect(initRes.stdout).toContain("Created starter policy");

    // Replace policy with a tight budget + project alias so heavy synthetic logs trip it
    writeFileSync(
      join(homeDir, "policy.yaml"),
      `version: 1
currency: USD
privacy:
  mode: strict
  projects:
    /workspace/synthetic-demo: demo-app
budgets:
  - name: daily-cap
    window: day
    unit: usd
    limit: 5
    on: { warn: 0.8, block: 1.0 }
    enforce: [claude-code-hook]
  - name: daily-tokens
    window: day
    unit: tokens
    limit: 500000
    on: { warn: 0.8, block: 1.0 }
    enforce: [claude-code-hook]
`,
      "utf8",
    );

    // 2. Write heavy synthetic Claude Code logs (includes multi-block duplicate + subagent + unattributed)
    const generated = writeSyntheticClaudeLogs(logsDir, { heavySpend: true });
    expect(generated.expectedUniqueEvents).toBe(3);

    // 3. First sync ingests 3 deduplicated events
    const sync1 = JSON.parse(
      runCli(["sync", "--home", homeDir, "--source", logsDir, "--json"]).stdout,
    );
    expect(sync1.filesDiscovered).toBe(2);
    expect(sync1.filesParsed).toBe(2);
    expect(sync1.eventsParsed).toBe(3);
    expect(sync1.eventsUpserted).toBe(3);
    expect(sync1.snapshot.overallStatus).toBe("block");

    // 4. Second sync skips unchanged files cleanly (0 double-counting)
    const sync2 = JSON.parse(
      runCli(["sync", "--home", homeDir, "--source", logsDir, "--json"]).stdout,
    );
    expect(sync2.filesSkippedUnchanged).toBe(2);
    expect(sync2.eventsUpserted).toBe(0);

    // 5. Report shows aliased project, honest unattributed bucket, and est. disclaimer
    const reportOut = runCli([
      "report",
      "today",
      "--by",
      "project",
      "--home",
      homeDir,
      "--source",
      logsDir,
    ]).stdout;
    expect(reportOut).toContain("demo-app");
    expect(reportOut).toContain("unattributed");
    expect(reportOut).toContain("API-equivalent estimates");
    expect(reportOut).not.toContain("SYNTHETIC_PROMPT_NEVER_STORED");

    // 6. Hook check blocks both PreToolUse and UserPromptSubmit, and statusline reflects BLOCK
    const statuslineOut = runCli(["statusline", "--home", homeDir]).stdout.trim();
    expect(statuslineOut).toContain("QW BLOCK");

    const toolHook = JSON.parse(
      runCli(["hook", "check", "--event", "PreToolUse", "--home", homeDir]).stdout,
    );
    expect(toolHook.hookSpecificOutput.permissionDecision).toBe("deny");
    expect(toolHook.hookSpecificOutput.permissionDecisionReason).toContain("daily-cap");

    const promptHook = JSON.parse(
      runCli(["hook", "check", "--event", "UserPromptSubmit", "--home", homeDir]).stdout,
    );
    expect(promptHook.decision).toBe("block");

    // 7. Pause immediately unblocks hook
    runCli(["pause", "--for", "1h", "--reason", "testing override", "--home", homeDir]);
    const pausedHook = runCli(["hook", "check", "--event", "PreToolUse", "--home", homeDir]).stdout;
    expect(pausedHook.trim()).toBe("");

    // 8. Resume re-activates blocking immediately
    runCli(["resume", "--home", homeDir]);
    const resumedHook = JSON.parse(
      runCli(["hook", "check", "--event", "PreToolUse", "--home", homeDir]).stdout,
    );
    expect(resumedHook.hookSpecificOutput.permissionDecision).toBe("deny");

    // 9. Environment kill switch always fails open
    const disabledHook = runCli(["hook", "check", "--event", "PreToolUse", "--home", homeDir], {
      QUOTAWARDEN_DISABLE: "1",
    }).stdout;
    expect(disabledHook.trim()).toBe("");

    // 10. Hook install/uninstall writes cleanly to a custom settings file
    const settingsPath = join(homeDir, "claude-settings.json");
    runCli(["hook", "install", "--settings", settingsPath]);
    const settings = JSON.parse(readFileSync(settingsPath, "utf8"));
    expect(settings.hooks.PreToolUse).toHaveLength(1);
    expect(settings.hooks.UserPromptSubmit).toHaveLength(1);

    runCli(["hook", "uninstall", "--settings", settingsPath]);
    const cleaned = JSON.parse(readFileSync(settingsPath, "utf8"));
    expect(cleaned.hooks).toBeUndefined();

    // 11. Price table validation passes
    const pricesOut = runCli(["prices", "check", "--home", homeDir]).stdout;
    expect(pricesOut).toContain("Price tables valid");
  });
});
