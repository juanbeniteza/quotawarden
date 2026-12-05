import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DEFAULT_POLICY, PriceCatalog, PriceTableSchema, parsePolicyYaml } from "@quotawarden/core";
import { claudeCodeAdapter } from "@quotawarden/harness-claude-code";
import { codexAdapter } from "@quotawarden/harness-codex";
import { evaluateClaudeHook } from "@quotawarden/hook-claude-code";
import { QuotaWardenHub } from "@quotawarden/hub";
import { UsageStore } from "@quotawarden/store";
import { afterEach, describe, expect, it } from "vitest";
import { CollectorRunner, renderLaunchdPlist, renderSystemdUnit } from "./index.js";

const repoRoot = resolve(import.meta.dirname, "../../..");
const prices = new PriceCatalog([
  PriceTableSchema.parse(
    JSON.parse(readFileSync(resolve(repoRoot, "prices/anthropic.json"), "utf8")),
  ),
  PriceTableSchema.parse(JSON.parse(readFileSync(resolve(repoRoot, "prices/openai.json"), "utf8"))),
]);

describe("@quotawarden/collector (offline queue, idempotent retry, cross-machine blocking)", () => {
  const dirs: string[] = [];
  const stores: UsageStore[] = [];
  const hubs: QuotaWardenHub[] = [];

  function tempDir(prefix: string): string {
    const d = mkdtempSync(join(tmpdir(), prefix));
    dirs.push(d);
    return d;
  }

  afterEach(async () => {
    for (const h of hubs.splice(0)) await h.close();
    for (const s of stores.splice(0)) s.close();
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  it("buffers offline, drains idempotently on reconnect, and propagates cross-machine budget blocks to local hooks", async () => {
    const now = new Date("2026-12-04T20:00:00.000Z");

    // Hub with $1.00 cluster daily limit across all machines
    const hubStore = new UsageStore(":memory:");
    stores.push(hubStore);
    const laptopToken = hubStore.createCollectorToken("laptop");
    const serverToken = hubStore.createCollectorToken("server-1");

    const hubPolicy = parsePolicyYaml(`
version: 1
currency: USD
budgets:
  - name: cluster-daily
    window: day
    unit: usd
    limit: 1.0
    on: { warn: 0.7, block: 1.0 }
    enforce: [claude-code-hook]
`);

    // --- Machine A: laptop (Claude Code logs, ~$0.60 est.) ---
    const laptopDir = tempDir("qw-laptop-");
    const laptopLogs = join(laptopDir, "claude-logs");
    const laptopSnap = join(laptopDir, "budget-state.json");
    const laptopStore = new UsageStore(join(laptopDir, "local.sqlite"));
    stores.push(laptopStore);

    // Write a Claude Code log worth ~$0.57 est. (10k input @ $3/M = $0.03, 36k output @ $15/M = $0.54)
    writeFileSync(
      join(laptopDir, "s1.jsonl"),
      `${JSON.stringify({
        type: "assistant",
        version: "2.1.335",
        sessionId: "laptop-sess-1",
        timestamp: "2026-12-04T19:30:00.000Z",
        cwd: "/work/app",
        requestId: "req_lap_1",
        message: {
          id: "msg_lap_1",
          role: "assistant",
          model: "claude-sonnet-4-6",
          usage: { input_tokens: 10_000, output_tokens: 36_000 },
        },
      })}\n`,
      "utf8",
    );

    // 1. First run while hub is UNREACHABLE -> buffered in outbound_queue!
    const deadCollector = new CollectorRunner({
      store: laptopStore,
      policy: DEFAULT_POLICY,
      prices,
      snapshotPath: laptopSnap,
      adapters: [{ adapter: claudeCodeAdapter, rootDir: laptopDir }],
      hubUrl: "http://127.0.0.1:1",
      token: laptopToken.token,
      machineRaw: "laptop-host",
      nowFn: () => now,
      fetchImpl: async () => {
        throw new Error("ECONNREFUSED");
      },
    });

    const offlineRes = await deadCollector.runOnce();
    expect(offlineRes.hubReachable).toBe(false);
    expect(offlineRes.eventsUpsertedLocal).toBe(1);
    expect(offlineRes.queueRemaining).toBe(1);

    // 2. Start real Hub
    const hub = new QuotaWardenHub({
      store: hubStore,
      policy: hubPolicy,
      nowFn: () => now,
    });
    hubs.push(hub);
    const { url: hubUrl } = await hub.listen(0, "127.0.0.1");

    // 3. Machine A reconnects 10s later (past 4s initial backoff) -> drains queue!
    const tReconnect = new Date(now.getTime() + 10_000);
    const laptopCollector = new CollectorRunner({
      store: laptopStore,
      policy: DEFAULT_POLICY,
      prices,
      snapshotPath: laptopSnap,
      adapters: [{ adapter: claudeCodeAdapter, rootDir: laptopLogs }],
      hubUrl,
      token: laptopToken.token,
      machineRaw: "laptop-host",
      nowFn: () => tReconnect,
    });

    const drained = await laptopCollector.runOnce();
    expect(drained.hubReachable).toBe(true);
    expect(drained.eventsPushed).toBe(1);
    expect(drained.queueRemaining).toBe(0);
    expect(drained.snapshot?.overallStatus).toBe("allow");

    // Laptop's local hook allows right now ($0.57 / $1.00)
    expect(
      evaluateClaudeHook({
        snapshotPath: laptopSnap,
        event: "PreToolUse",
        now: tReconnect,
        env: {},
      }).action,
    ).toBe("allow");

    // --- Machine B: server-1 (Codex logs worth ~$0.60 est., pushing cluster to $1.17 -> BLOCK) ---
    const serverDir = tempDir("qw-server-");
    const serverStore = new UsageStore(join(serverDir, "local.sqlite"));
    stores.push(serverStore);
    writeFileSync(
      join(serverDir, "codex-1.jsonl"),
      [
        JSON.stringify({
          ordinal: 1,
          timestamp: "2026-12-04T19:40:00.000Z",
          type: "session_meta",
          payload: { session_id: "server-codex-1", cli_version: "0.174.0", cwd: "/srv/app" },
        }),
        JSON.stringify({
          ordinal: 2,
          timestamp: "2026-12-04T19:45:00.000Z",
          type: "token_usage_record",
          payload: {
            session_id: "server-codex-1",
            response_id: "resp_server_1",
            model: "gpt-5",
            // 80k uncached input ($0.10) + 50k output ($0.50) = $0.60
            usage: {
              input_tokens: 80_000,
              cached_input_tokens: 0,
              cache_write_input_tokens: 0,
              output_tokens: 50_000,
              total_tokens: 130_000,
            },
          },
        }),
      ].join("\n"),
      "utf8",
    );

    const serverCollector = new CollectorRunner({
      store: serverStore,
      policy: DEFAULT_POLICY,
      prices,
      snapshotPath: join(serverDir, "budget-state.json"),
      adapters: [{ adapter: codexAdapter, rootDir: serverDir }],
      hubUrl,
      token: serverToken.token,
      machineRaw: "server-host",
      nowFn: () => tReconnect,
    });

    const serverRes = await serverCollector.runOnce();
    expect(serverRes.eventsPushed).toBe(1);
    expect(serverRes.snapshot?.overallStatus).toBe("block");

    // 4. Machine A runs a cycle with no new local events -> pulls updated cluster BLOCK state!
    const pullRes = await laptopCollector.runOnce();
    expect(pullRes.hubReachable).toBe(true);
    expect(pullRes.snapshot?.overallStatus).toBe("block");

    // Machine A's Claude Code PreToolUse hook now BLOCKS immediately from local cached state!
    const hookOutcome = evaluateClaudeHook({
      snapshotPath: laptopSnap,
      event: "PreToolUse",
      now: tReconnect,
      env: {},
    });
    expect(hookOutcome.action).toBe("block");
    expect(hookOutcome.reason).toContain("cluster-daily");
    expect(hubStore.countEvents()).toBe(2);
  });

  it("renders systemd and launchd service templates cleanly (with macOS PATH and optional hub token)", () => {
    const unit = renderSystemdUnit({ hubUrl: "https://hub.internal.example" });
    expect(unit).toContain("ExecStart=quotawarden collector run");
    expect(unit).toContain("https://hub.internal.example");

    const plistHub = renderLaunchdPlist({
      commandPath: "/Users/dev/.local/bin/quotawarden",
      nodeBinDir: "/opt/homebrew/bin",
      hubUrl: "https://hub.internal.example",
    });
    expect(plistHub).toContain("dev.quotawarden.collector");
    expect(plistHub).toContain("/Users/dev/.local/bin/quotawarden");
    expect(plistHub).toContain("<key>PATH</key>");
    expect(plistHub).toContain("/opt/homebrew/bin");
    expect(plistHub).toContain("QUOTAWARDEN_TOKEN");
    expect(plistHub).toContain("https://hub.internal.example");

    const plistLocal = renderLaunchdPlist({ nodeBinDir: "/Users/dev/.nvm/versions/node/v24/bin" });
    expect(plistLocal).toContain("/Users/dev/.nvm/versions/node/v24/bin");
    expect(plistLocal).not.toContain("QUOTAWARDEN_TOKEN");
  });
});
