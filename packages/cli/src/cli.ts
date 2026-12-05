import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { CollectorRunner, renderLaunchdPlist, renderSystemdUnit } from "@quotawarden/collector";
import { evaluateBudgets, getWindowStart, highestStatus, parsePolicyYaml } from "@quotawarden/core";
import { claudeCodeAdapter } from "@quotawarden/harness-claude-code";
import { codexAdapter } from "@quotawarden/harness-codex";
import { opencodeAdapter } from "@quotawarden/harness-opencode";
import { piAdapter } from "@quotawarden/harness-pi";
import {
  type ClaudeHookEvent,
  evaluateClaudeHook,
  formatStatusline,
  installClaudeCodeHooks,
  installClaudeStatusline,
  uninstallClaudeCodeHooks,
} from "@quotawarden/hook-claude-code";
import { QuotaWardenHub } from "@quotawarden/hub";
import { QuotaWardenProxy } from "@quotawarden/proxy";
import {
  AlertDispatcher,
  type AlertSink,
  NtfySink,
  TelegramSink,
  WebhookSink,
} from "@quotawarden/sinks";
import { type GroupByDimension, type StoreBackup, UsageStore } from "@quotawarden/store";
import {
  getCliVersion,
  loadPolicy,
  loadPriceCatalog,
  parseDurationMs,
  resolvePaths,
  writeStarterPolicy,
} from "./env.js";
import { formatAggregateReport, formatBudgetStatus } from "./format.js";
import { refreshBudgetSnapshot, runSync } from "./sync.js";

interface ParsedArgs {
  positionals: string[];
  flags: Map<string, string | boolean>;
}

function parseArgs(argv: readonly string[]): ParsedArgs {
  const positionals: string[] = [];
  const flags = new Map<string, string | boolean>();

  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token === undefined) continue;
    if (token === "--") {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    if (token.startsWith("--")) {
      const eqIdx = token.indexOf("=");
      if (eqIdx > 2) {
        flags.set(token.slice(2, eqIdx), token.slice(eqIdx + 1));
      } else {
        const key = token.slice(2);
        const next = argv[i + 1];
        if (next && !next.startsWith("-")) {
          flags.set(key, next);
          i++;
        } else {
          flags.set(key, true);
        }
      }
    } else if (token === "-h") {
      flags.set("help", true);
    } else if (token === "-v") {
      flags.set("version", true);
    } else {
      positionals.push(token);
    }
  }

  return { positionals, flags };
}

function flagString(flags: Map<string, string | boolean>, name: string): string | undefined {
  const val = flags.get(name);
  return typeof val === "string" ? val : undefined;
}

function flagBool(flags: Map<string, string | boolean>, name: string): boolean {
  return flags.get(name) === true;
}

const HELP_TEXT = `quotawarden v${getCliVersion()} — AI agent spend tracker & fail-open quota guard

Usage:
  quotawarden init [--force]
      Create starter policy.yaml in ~/.quotawarden (or $QUOTAWARDEN_HOME).

  quotawarden sync [--source <dir>] [--harness claude-code|codex|opencode|pi] [--full] [--json]
      Scan Claude Code, Codex, OpenCode & Pi logs, upsert deduplicated events into SQLite, and update budget-state.json.

  quotawarden report [today|week|all] [--by project|machine|model|harness|session] [--source <dir>] [--no-sync] [--json]
  quotawarden spend  [today|week|all] [same options as report]
      Show token usage and API-equivalent USD estimates.

  quotawarden budget status [--source <dir>] [--no-sync] [--json]
      Evaluate budgets and display current allow/warn/block state.

  quotawarden budget test --policy <file> [--now <iso>] [--json]
      Validate a YAML policy and dry-run it against stored usage events.

  quotawarden hook check [--event UserPromptSubmit|PreToolUse] [--sync]
      Fast, fail-open Claude Code hook evaluator (reads budget-state.json).

  quotawarden hook test [--event UserPromptSubmit|PreToolUse]
      Simulate a budget breach in memory and print the exact hook block payload.

  quotawarden hook install [--settings <path>] [--command <bin>]
  quotawarden hook uninstall [--settings <path>]
      Add or remove QuotaWarden hooks in ~/.claude/settings.json.

  quotawarden statusline [--budget <name>] [--color] [--json]
  quotawarden statusline install [--settings <path>] [--command <bin>]
      Print a compact one-line budget indicator for Claude Code's statusLine or shell prompts.

  quotawarden pause [--for 30m|2h|1d] [--reason <text>]
  quotawarden resume
      Temporarily pause or resume enforcement immediately.

  quotawarden prices check [--max-age-days <n>]
      Validate bundled and custom price tables and check for stale as-of dates.

  quotawarden hub start [--host 127.0.0.1] [--port 4318] [--webhook <url>] [--ntfy <url>] [--ntfy-token <tok>] [--telegram-token <tok> --telegram-chat <id>]
      Start the self-hosted Hub (REST API, built-in Web UI at /, read-only MCP at /mcp).

  quotawarden hub token create [--label <name>]
  quotawarden hub token list
  quotawarden hub token revoke <tokenId>
      Manage per-collector bearer tokens stored as SHA-256 hashes.

  quotawarden collector run [--hub <url>] [--token <tok>] [--once] [--interval 30s]
  quotawarden collector service [systemd|launchd] [--hub <url>]
      Run the background multi-harness collector or print a systemd/launchd service unit.

  quotawarden maintenance compact [--retention-days 90] [--json]
  quotawarden maintenance backup --out <file>
  quotawarden maintenance restore --in <file>
      Compact old raw events into daily rollups or export/restore portable JSON backups.

  quotawarden proxy start [--host 127.0.0.1] [--port 4319] [--key-daily-limit <usd>] [--openai-upstream <url>] [--anthropic-upstream <url>]
      Start an OpenAI- and Anthropic-compatible reverse proxy with hard spend caps (HTTP 429).

Global options:
  --home <dir>     Override data directory (default: $QUOTAWARDEN_HOME or ~/.quotawarden)
  --help, -h       Show help
  --version, -v    Show version
`;

const VALID_GROUP_BY = new Set<GroupByDimension>([
  "project",
  "machine",
  "model",
  "harness",
  "session",
]);

function resolveCommandPath(commandBase: string): string | null {
  const firstToken = commandBase.trim().split(/\s+/)[0] ?? "";
  if (!firstToken) return null;
  if (firstToken.includes("/") || firstToken.includes("\\")) {
    return existsSync(firstToken) ? firstToken : null;
  }
  try {
    const out = execFileSync(process.platform === "win32" ? "where" : "which", [firstToken], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    const resolved = out.split(/\r?\n/)[0]?.trim();
    return resolved || null;
  } catch {
    return null;
  }
}

function isCommandReachable(commandBase: string): boolean {
  return resolveCommandPath(commandBase) !== null;
}

async function main(): Promise<void> {
  const { positionals, flags } = parseArgs(process.argv.slice(2));
  const cmd = positionals[0];

  if (flagBool(flags, "version")) {
    console.log(getCliVersion());
    return;
  }

  if (!cmd || flagBool(flags, "help") || cmd === "help") {
    console.log(HELP_TEXT);
    return;
  }

  const paths = resolvePaths(flagString(flags, "home"));
  const asJson = flagBool(flags, "json");

  // Fast path for `hook check`: never open SQLite unless `--sync` is explicitly requested.
  if (cmd === "hook" && positionals[1] === "check") {
    const rawEvent = flagString(flags, "event") ?? "PreToolUse";
    const event: ClaudeHookEvent =
      rawEvent === "UserPromptSubmit" ? "UserPromptSubmit" : "PreToolUse";

    if (flagBool(flags, "sync")) {
      try {
        const prices = loadPriceCatalog(paths.customPricesDir);
        const { policy } = loadPolicy(paths.policyPath);
        const store = new UsageStore(paths.dbPath);
        try {
          await runSync({
            store,
            policy,
            prices,
            snapshotPath: paths.snapshotPath,
            sourceDir: flagString(flags, "source"),
          });
        } finally {
          store.close();
        }
      } catch {
        // Fail open even if optional sync fails
      }
    }

    const outcome = evaluateClaudeHook({
      snapshotPath: paths.snapshotPath,
      event,
    });

    if (outcome.stdoutJson) {
      console.log(JSON.stringify(outcome.stdoutJson));
    }
    process.exitCode = outcome.exitCode;
    return;
  }

  // Fast path for `statusline`: reads local budget-state.json without opening SQLite.
  if (cmd === "statusline") {
    const sub = positionals[1];
    if (sub === "install") {
      const settingsPath = flagString(flags, "settings") ?? paths.claudeSettingsPath;
      const commandBase = flagString(flags, "command") ?? "quotawarden";
      const res = installClaudeStatusline(settingsPath, commandBase);
      const reachable = isCommandReachable(commandBase);
      if (asJson) {
        console.log(JSON.stringify({ ...res, commandReachable: reachable }, null, 2));
      } else {
        console.log(`Installed Claude Code statusLine ('${res.command}') in ${res.settingsPath}`);
        if (!reachable) {
          console.error(
            `Warning: '${commandBase}' was not found on PATH. Install globally (npm i -g quotawarden or install.sh) or pass --command <path>.`,
          );
        }
      }
      return;
    }

    const envStale = process.env.QUOTAWARDEN_MAX_STALE_MINUTES
      ? Number(process.env.QUOTAWARDEN_MAX_STALE_MINUTES)
      : undefined;
    const res = formatStatusline({
      snapshotPath: paths.snapshotPath,
      budgetName: flagString(flags, "budget"),
      color: flagBool(flags, "color"),
      maxStaleMinutes: Number.isFinite(envStale) ? envStale : 60,
    });
    if (asJson) {
      console.log(JSON.stringify(res, null, 2));
    } else {
      console.log(res.text);
    }
    return;
  }

  if (cmd === "hook") {
    const sub = positionals[1];
    const settingsPath = flagString(flags, "settings") ?? paths.claudeSettingsPath;
    if (sub === "install") {
      const commandBase = flagString(flags, "command") ?? "quotawarden";
      const res = installClaudeCodeHooks(settingsPath, commandBase);
      const reachable = isCommandReachable(commandBase);
      if (asJson) {
        console.log(
          JSON.stringify({ ...res, command: commandBase, commandReachable: reachable }, null, 2),
        );
      } else {
        console.log(
          `Installed Claude Code hooks (${res.installed.join(", ")}) in ${res.settingsPath}`,
        );
        if (!reachable) {
          console.error(
            `Warning: '${commandBase}' was not found on PATH. Hooks will silently fail open unless '${commandBase}' is installed globally (npm i -g quotawarden or install.sh) or you re-run with --command <path>.`,
          );
        }
        console.log(
          "Keep budget-state.json fresh by running `quotawarden collector run` (or installing a service via `quotawarden collector service systemd|launchd`) — hooks fail open if the snapshot is older than 60m.",
        );
        console.log("Override anytime with `quotawarden pause` or QUOTAWARDEN_DISABLE=1.");
      }
      return;
    }
    if (sub === "uninstall") {
      const res = uninstallClaudeCodeHooks(settingsPath);
      if (asJson) {
        console.log(JSON.stringify(res, null, 2));
      } else {
        console.log(`Removed ${res.removedCount} QuotaWarden hook(s) from ${res.settingsPath}`);
      }
      return;
    }
    if (sub === "test") {
      const rawEvent = flagString(flags, "event") ?? "PreToolUse";
      const event: ClaudeHookEvent =
        rawEvent === "UserPromptSubmit" ? "UserPromptSubmit" : "PreToolUse";
      const { mkdtempSync, rmSync, writeFileSync } = await import("node:fs");
      const { tmpdir } = await import("node:os");
      const { join } = await import("node:path");
      const sandbox = mkdtempSync(join(tmpdir(), "qw-hook-test-"));
      try {
        const snapPath = join(sandbox, "budget-state.json");
        const now = new Date();
        writeFileSync(
          snapPath,
          JSON.stringify({
            schemaVersion: 1,
            generatedAt: now.toISOString(),
            paused: false,
            pauseUntil: null,
            pauseReason: null,
            overallStatus: "block",
            decisions: [
              {
                budgetName: "simulated-daily-cap",
                status: "block",
                window: "day",
                unit: "usd",
                current: 26.5,
                limit: 25,
                ratio: 1.06,
                unpricedEvents: 0,
                enforce: ["claude-code-hook"],
                reason:
                  "Budget 'simulated-daily-cap' (day) exceeded block threshold: $26.50 est. / $25.00 est. (106%)",
              },
            ],
          }),
          "utf8",
        );
        const outcome = evaluateClaudeHook({
          snapshotPath: snapPath,
          event,
          now,
          env: {},
        });
        console.log(JSON.stringify(outcome.stdoutJson, null, 2));
      } finally {
        rmSync(sandbox, { recursive: true, force: true });
      }
      return;
    }
    throw new Error(
      `Unknown hook subcommand '${sub ?? ""}'. Expected: check, test, install, uninstall.`,
    );
  }

  if (cmd === "init") {
    const created = writeStarterPolicy(paths.policyPath, flagBool(flags, "force"));
    if (created) {
      console.log(`Created starter policy at ${paths.policyPath}`);
    } else {
      console.log(`Policy already exists at ${paths.policyPath} (use --force to overwrite)`);
    }
    return;
  }

  if (cmd === "prices") {
    const sub = positionals[1] ?? "check";
    if (sub !== "check") {
      throw new Error(`Unknown prices subcommand '${sub}'. Expected: check.`);
    }
    const maxAgeDays = Number(flagString(flags, "max-age-days") ?? "180");
    const catalog = loadPriceCatalog(paths.customPricesDir);
    const stale = catalog.findStale(new Date(), maxAgeDays);
    const modelCount = catalog.getTables().reduce((acc, t) => acc + t.models.length, 0);
    if (asJson) {
      console.log(JSON.stringify({ ok: stale.length === 0, modelCount, stale }, null, 2));
    } else if (stale.length === 0) {
      console.log(`Price tables valid (${modelCount} models, none older than ${maxAgeDays} days).`);
    } else {
      console.error(`Found ${stale.length} stale price entries (>${maxAgeDays} days old):`);
      for (const s of stale) {
        console.error(`- ${s.provider}/${s.modelId}: asOf ${s.asOf} (${s.ageDays}d old)`);
      }
    }
    if (stale.length > 0) {
      process.exitCode = 1;
    }
    return;
  }

  // Commands below use SQLite store + policy + prices
  const prices = loadPriceCatalog(paths.customPricesDir);
  const { policy } = loadPolicy(paths.policyPath);
  const store = new UsageStore(paths.dbPath);

  try {
    if (cmd === "sync") {
      const summary = await runSync({
        store,
        policy,
        prices,
        snapshotPath: paths.snapshotPath,
        sourceDir: flagString(flags, "source"),
        harness: flagString(flags, "harness"),
        full: flagBool(flags, "full"),
      });
      if (asJson) {
        console.log(JSON.stringify(summary, null, 2));
      } else {
        console.log(
          `Synced ${summary.filesParsed}/${summary.filesDiscovered} log file(s) (${summary.filesSkippedUnchanged} unchanged).`,
        );
        console.log(
          `Events parsed: ${summary.eventsParsed}, inserted/updated: ${summary.eventsUpserted}, skipped malformed lines: ${summary.skippedLines}.`,
        );
        console.log(
          `Budget status: ${summary.snapshot.overallStatus.toUpperCase()} (${paths.snapshotPath})`,
        );
      }
      return;
    }

    if (cmd === "report" || cmd === "spend") {
      const period = (positionals[1] ?? "today").toLowerCase();
      if (!["today", "week", "all"].includes(period)) {
        throw new Error(`Invalid period '${period}'. Expected: today, week, or all.`);
      }
      const groupBy = (flagString(flags, "by") ?? "project") as GroupByDimension;
      if (!VALID_GROUP_BY.has(groupBy)) {
        throw new Error(
          `Invalid --by dimension '${groupBy}'. Expected: project, machine, model, harness, session.`,
        );
      }

      if (!flagBool(flags, "no-sync")) {
        await runSync({
          store,
          policy,
          prices,
          snapshotPath: paths.snapshotPath,
          sourceDir: flagString(flags, "source"),
          harness: flagString(flags, "harness"),
        });
      }

      const now = new Date();
      const since =
        period === "today"
          ? getWindowStart(now, "day")
          : period === "week"
            ? getWindowStart(now, "week")
            : new Date(0);

      const report = store.aggregate({ since, until: now, groupBy });
      if (asJson) {
        console.log(JSON.stringify(report, null, 2));
      } else {
        console.log(formatAggregateReport(period, report));
      }
      return;
    }

    if (cmd === "budget") {
      const sub = positionals[1] ?? "status";
      if (sub === "status") {
        const snapshot = flagBool(flags, "no-sync")
          ? refreshBudgetSnapshot({ store, policy, snapshotPath: paths.snapshotPath })
          : (
              await runSync({
                store,
                policy,
                prices,
                snapshotPath: paths.snapshotPath,
                sourceDir: flagString(flags, "source"),
              })
            ).snapshot;

        if (asJson) {
          console.log(JSON.stringify(snapshot, null, 2));
        } else {
          console.log(formatBudgetStatus(snapshot));
        }
        return;
      }

      if (sub === "test") {
        const targetPolicyPath = flagString(flags, "policy") ?? paths.policyPath;
        const testPolicy = parsePolicyYaml(readFileSync(targetPolicyPath, "utf8"));
        const nowStr = flagString(flags, "now");
        const now = nowStr ? new Date(nowStr) : new Date();
        if (Number.isNaN(now.getTime())) {
          throw new Error(`Invalid --now timestamp '${nowStr}'.`);
        }
        const events = store.queryEvents({
          sinceMs: now.getTime() - 8 * 24 * 60 * 60 * 1000,
          untilMs: now.getTime(),
        });
        const decisions = evaluateBudgets(testPolicy, events, { now });
        const overallStatus = highestStatus(decisions.map((d) => d.status));
        const preview = {
          schemaVersion: 1 as const,
          generatedAt: now.toISOString(),
          paused: false,
          pauseUntil: null,
          pauseReason: null,
          overallStatus,
          decisions,
        };
        if (asJson) {
          console.log(JSON.stringify(preview, null, 2));
        } else {
          console.log(formatBudgetStatus(preview));
        }
        return;
      }

      throw new Error(`Unknown budget subcommand '${sub}'. Expected: status, test.`);
    }

    if (cmd === "pause") {
      const durationStr = flagString(flags, "for");
      const reason = flagString(flags, "reason") ?? null;
      const now = new Date();
      const pauseUntil = durationStr
        ? new Date(now.getTime() + parseDurationMs(durationStr)).toISOString()
        : null;

      store.setPauseState({ paused: true, pauseUntil, pauseReason: reason });
      const snapshot = refreshBudgetSnapshot({
        store,
        policy,
        snapshotPath: paths.snapshotPath,
        now,
      });

      if (asJson) {
        console.log(JSON.stringify(snapshot, null, 2));
      } else {
        console.log(
          `QuotaWarden enforcement PAUSED${pauseUntil ? ` until ${pauseUntil}` : " (indefinitely)"}.`,
        );
      }
      return;
    }

    if (cmd === "resume") {
      const now = new Date();
      store.setPauseState({ paused: false, pauseUntil: null, pauseReason: null });
      const snapshot = refreshBudgetSnapshot({
        store,
        policy,
        snapshotPath: paths.snapshotPath,
        now,
      });

      if (asJson) {
        console.log(JSON.stringify(snapshot, null, 2));
      } else {
        console.log(
          `QuotaWarden enforcement RESUMED. Current status: ${snapshot.overallStatus.toUpperCase()}.`,
        );
      }
      return;
    }

    if (cmd === "hub") {
      const sub = positionals[1] ?? "start";
      if (sub === "token") {
        const action = positionals[2] ?? "list";
        if (action === "create") {
          const label = flagString(flags, "label") ?? "collector";
          const created = store.createCollectorToken(label);
          if (asJson) {
            console.log(JSON.stringify(created, null, 2));
          } else {
            console.log(`Created collector token '${created.label}' (${created.tokenId}):`);
            console.log(created.token);
            console.log("Save this token now — only its SHA-256 hash is stored.");
          }
          return;
        }
        if (action === "list") {
          const tokens = store.listCollectorTokens();
          if (asJson) {
            console.log(JSON.stringify(tokens, null, 2));
          } else if (tokens.length === 0) {
            console.log("No collector tokens configured.");
          } else {
            for (const t of tokens) {
              const state = t.revokedAt ? `REVOKED (${t.revokedAt})` : "ACTIVE";
              console.log(
                `${t.tokenId}  ${t.label}  ${state}  lastSeen=${t.lastSeenAt ?? "never"}`,
              );
            }
          }
          return;
        }
        if (action === "revoke") {
          const tokenId = positionals[3];
          if (!tokenId) {
            throw new Error("Usage: quotawarden hub token revoke <tokenId>");
          }
          const ok = store.revokeCollectorToken(tokenId);
          console.log(
            ok ? `Revoked token ${tokenId}.` : `Token ${tokenId} not found or already revoked.`,
          );
          if (!ok) process.exitCode = 1;
          return;
        }
        throw new Error(`Unknown hub token action '${action}'. Expected: create, list, revoke.`);
      }

      if (sub === "start") {
        const host = flagString(flags, "host") ?? "127.0.0.1";
        const port = Number(flagString(flags, "port") ?? "4318");
        const sinks: AlertSink[] = [];

        const webhookUrl = flagString(flags, "webhook") ?? process.env.QUOTAWARDEN_WEBHOOK_URL;
        if (webhookUrl) sinks.push(new WebhookSink({ url: webhookUrl }));

        const ntfyUrl = flagString(flags, "ntfy") ?? process.env.QUOTAWARDEN_NTFY_URL;
        if (ntfyUrl) {
          sinks.push(
            new NtfySink({
              topicUrl: ntfyUrl,
              token: flagString(flags, "ntfy-token") ?? process.env.QUOTAWARDEN_NTFY_TOKEN,
            }),
          );
        }

        const tgToken =
          flagString(flags, "telegram-token") ?? process.env.QUOTAWARDEN_TELEGRAM_BOT_TOKEN;
        const tgChat =
          flagString(flags, "telegram-chat") ?? process.env.QUOTAWARDEN_TELEGRAM_CHAT_ID;
        if (tgToken && tgChat) {
          sinks.push(new TelegramSink({ botToken: tgToken, chatId: tgChat }));
        }

        const dispatcher = sinks.length > 0 ? new AlertDispatcher({ sinks }) : undefined;
        const hub = new QuotaWardenHub({
          store,
          policy,
          prices,
          version: getCliVersion(),
          dispatcher,
        });

        const bound = await hub.listen(port, host);
        console.log(`QuotaWarden Hub listening on ${bound.url}`);
        console.log(`  Dashboard: ${bound.url}/`);
        console.log(`  MCP (RO):  ${bound.url}/mcp`);
        console.log(`  Ingest:    ${bound.url}/v1/ingest`);
        console.log(`  OTLP:      ${bound.url}/v1/logs & ${bound.url}/v1/metrics`);
        console.log(
          `  Auth:      ${store.hasAnyCollectorTokens() ? "Bearer token required" : "Open (create a token with 'quotawarden hub token create')"}`,
        );

        await new Promise<void>((resolve) => {
          const shutdown = () => {
            void hub.close().finally(() => resolve());
          };
          process.once("SIGINT", shutdown);
          process.once("SIGTERM", shutdown);
        });
        return;
      }

      throw new Error(`Unknown hub subcommand '${sub}'. Expected: start, token.`);
    }

    if (cmd === "collector") {
      const sub = positionals[1] ?? "run";
      const hubUrl = flagString(flags, "hub") ?? process.env.QUOTAWARDEN_HUB_URL;
      const token = flagString(flags, "token") ?? process.env.QUOTAWARDEN_TOKEN;

      if (sub === "service") {
        const target = (positionals[2] ?? "systemd").toLowerCase();
        const interval = flagString(flags, "interval") ?? "30s";
        const explicitCmd = flagString(flags, "command");
        const detectedCmd = explicitCmd ?? resolveCommandPath("quotawarden") ?? undefined;
        if (target === "systemd") {
          console.log(renderSystemdUnit({ commandPath: detectedCmd, hubUrl, interval }));
          return;
        }
        if (target === "launchd") {
          console.log(
            renderLaunchdPlist({
              commandPath: detectedCmd,
              nodeBinDir: dirname(process.execPath),
              hubUrl,
              interval,
            }),
          );
          return;
        }
        throw new Error(`Unknown service target '${target}'. Expected: systemd or launchd.`);
      }

      if (sub === "run") {
        const intervalStr = flagString(flags, "interval") ?? "30s";
        const intervalMs = parseDurationMs(intervalStr);
        const runner = new CollectorRunner({
          store,
          policy,
          prices,
          snapshotPath: paths.snapshotPath,
          adapters: [
            { adapter: claudeCodeAdapter },
            { adapter: codexAdapter },
            { adapter: opencodeAdapter },
            { adapter: piAdapter },
          ],
          hubUrl,
          token,
        });

        if (flagBool(flags, "once")) {
          const res = await runner.runOnce();
          if (asJson) {
            console.log(JSON.stringify(res, null, 2));
          } else {
            console.log(
              `Collector cycle complete: scanned=${res.filesScanned}, parsed=${res.eventsParsed}, pushed=${res.eventsPushed}, queued=${res.queueRemaining}, status=${res.snapshot?.overallStatus ?? "unknown"}`,
            );
            if (res.hubError) {
              console.error(`Hub unreachable (buffered locally): ${res.hubError}`);
            }
          }
          return;
        }

        console.log(
          `QuotaWarden collector running every ${intervalStr}${hubUrl ? ` -> ${hubUrl}` : " (local mode)"}...`,
        );
        runner.start(intervalMs, (res) => {
          if (res.eventsPushed > 0 || res.hubError) {
            console.log(
              `[${new Date().toISOString()}] pushed=${res.eventsPushed} queued=${res.queueRemaining} status=${res.snapshot?.overallStatus ?? "unknown"}${res.hubError ? ` err=${res.hubError}` : ""}`,
            );
          }
        });

        await new Promise<void>((resolve) => {
          const shutdown = () => {
            runner.stop();
            resolve();
          };
          process.once("SIGINT", shutdown);
          process.once("SIGTERM", shutdown);
        });
        return;
      }

      throw new Error(`Unknown collector subcommand '${sub}'. Expected: run, service.`);
    }

    if (cmd === "maintenance") {
      const sub = positionals[1];
      if (sub === "compact") {
        const retentionDays = Number(flagString(flags, "retention-days") ?? "90");
        if (!Number.isFinite(retentionDays) || retentionDays < 1) {
          throw new Error("--retention-days must be a positive number.");
        }
        const res = store.compactRetention({ retentionDays });
        if (asJson) {
          console.log(JSON.stringify(res, null, 2));
        } else {
          console.log(
            `Compacted ${res.eventsCompacted} raw event(s) older than ${res.cutoffIso} into ${res.rollupBucketsUpdated} daily rollup bucket(s).`,
          );
        }
        return;
      }
      if (sub === "backup") {
        const outPath = flagString(flags, "out");
        if (!outPath) {
          throw new Error("Usage: quotawarden maintenance backup --out <file.json>");
        }
        const backup = store.exportBackup();
        writeFileSync(outPath, `${JSON.stringify(backup, null, 2)}\n`, "utf8");
        console.log(
          `Exported backup to ${outPath} (${backup.events.length} raw events, ${backup.dailyRollups.length} daily rollups).`,
        );
        return;
      }
      if (sub === "restore") {
        const inPath = flagString(flags, "in");
        if (!inPath) {
          throw new Error("Usage: quotawarden maintenance restore --in <file.json>");
        }
        const raw = JSON.parse(readFileSync(inPath, "utf8")) as StoreBackup;
        if (
          raw.schemaVersion !== 1 ||
          !Array.isArray(raw.events) ||
          !Array.isArray(raw.dailyRollups)
        ) {
          throw new Error("Invalid QuotaWarden backup JSON format.");
        }
        const res = store.restoreBackup(raw);
        console.log(
          `Restored from ${inPath} (${res.eventsUpserted} events upserted, ${res.rollupsUpserted} daily rollups upserted).`,
        );
        return;
      }
      throw new Error(
        `Unknown maintenance subcommand '${sub ?? ""}'. Expected: compact, backup, restore.`,
      );
    }

    if (cmd === "proxy") {
      const sub = positionals[1] ?? "start";
      if (sub !== "start") {
        throw new Error(`Unknown proxy subcommand '${sub}'. Expected: start.`);
      }
      const host = flagString(flags, "host") ?? "127.0.0.1";
      const port = Number(flagString(flags, "port") ?? "4319");
      const rawKeyLimit = flagString(flags, "key-daily-limit");
      const keyDailyLimitUsd = rawKeyLimit ? Number(rawKeyLimit) : undefined;
      if (
        keyDailyLimitUsd !== undefined &&
        (!Number.isFinite(keyDailyLimitUsd) || keyDailyLimitUsd <= 0)
      ) {
        throw new Error("--key-daily-limit must be a positive USD number.");
      }

      const proxy = new QuotaWardenProxy({
        store,
        policy,
        prices,
        openaiUpstream: flagString(flags, "openai-upstream"),
        anthropicUpstream: flagString(flags, "anthropic-upstream"),
        keyDailyLimitUsd,
        version: getCliVersion(),
      });

      const bound = await proxy.listen(port, host);
      console.log(`QuotaWarden Proxy listening on ${bound.url}`);
      console.log(`  OpenAI base URL:    ${bound.url}/v1`);
      console.log(`  Anthropic base URL: ${bound.url}`);
      if (keyDailyLimitUsd !== undefined) {
        console.log(`  Per-key daily cap:  $${keyDailyLimitUsd.toFixed(2)} est.`);
      }

      await new Promise<void>((resolve) => {
        const shutdown = () => {
          void proxy.close().finally(() => resolve());
        };
        process.once("SIGINT", shutdown);
        process.once("SIGTERM", shutdown);
      });
      return;
    }

    throw new Error(`Unknown command '${cmd}'. Run 'quotawarden --help' for usage.`);
  } finally {
    store.close();
  }
}

main().catch((err: unknown) => {
  const msg = err instanceof Error ? err.message : String(err);
  console.error(`Error: ${msg}`);
  process.exitCode = 1;
});
