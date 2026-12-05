import { readFileSync } from "node:fs";
import { type Server, createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { resolve } from "node:path";
import { DEFAULT_POLICY, PriceCatalog, PriceTableSchema } from "@quotawarden/core";
import { UsageStore } from "@quotawarden/store";
import { afterEach, describe, expect, it } from "vitest";
import { QuotaWardenProxy } from "./index.js";

const repoRoot = resolve(import.meta.dirname, "../../..");
const prices = new PriceCatalog([
  PriceTableSchema.parse(
    JSON.parse(readFileSync(resolve(repoRoot, "prices/anthropic.json"), "utf8")),
  ),
  PriceTableSchema.parse(JSON.parse(readFileSync(resolve(repoRoot, "prices/openai.json"), "utf8"))),
]);

describe("@quotawarden/proxy (OpenAI & Anthropic hard spend caps)", () => {
  const servers: Server[] = [];
  const proxies: QuotaWardenProxy[] = [];
  const stores: UsageStore[] = [];

  afterEach(async () => {
    for (const p of proxies.splice(0)) await p.close();
    for (const s of servers.splice(0)) {
      await new Promise<void>((res) => s.close(() => res()));
    }
    for (const st of stores.splice(0)) st.close();
  });

  it("forwards OpenAI JSON & Anthropic SSE, records usage without prompts, and hard-blocks at cap (HTTP 429)", async () => {
    let upstreamHits = 0;

    // Mock upstream handling both OpenAI JSON and Anthropic SSE
    const upstream = createServer((req, res) => {
      upstreamHits++;
      if (req.url === "/v1/chat/completions") {
        // 100k uncached input ($0.125) + 50k output ($0.50) = $0.625 est.
        const body = JSON.stringify({
          id: `chatcmpl_${upstreamHits}`,
          model: "gpt-5",
          choices: [{ message: { role: "assistant", content: "CANARY_OPENAI_RESP" } }],
          usage: {
            prompt_tokens: 100_000,
            completion_tokens: 50_000,
            prompt_tokens_details: { cached_tokens: 0 },
          },
        });
        res.writeHead(200, { "content-type": "application/json" });
        res.end(body);
        return;
      }

      if (req.url === "/v1/messages") {
        res.writeHead(200, { "content-type": "text/event-stream" });
        // 100k input ($0.30) + 20k output ($0.30) = $0.60 est.
        res.write(
          `event: message_start\ndata: ${JSON.stringify({
            type: "message_start",
            message: {
              id: `msg_${upstreamHits}`,
              model: "claude-sonnet-4-6",
              usage: { input_tokens: 100_000, output_tokens: 10, cache_read_input_tokens: 0 },
            },
          })}\n\n`,
        );
        res.write(
          `event: message_delta\ndata: ${JSON.stringify({
            type: "message_delta",
            usage: { output_tokens: 20_000 },
          })}\n\n`,
        );
        res.end();
        return;
      }

      res.writeHead(404);
      res.end();
    });
    servers.push(upstream);

    await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", r));
    const upstreamAddr = upstream.address() as AddressInfo;
    const upstreamUrl = `http://127.0.0.1:${upstreamAddr.port}`;

    const store = new UsageStore(":memory:");
    stores.push(store);
    const fixedNow = new Date("2026-12-05T00:00:00.000Z");

    const proxy = new QuotaWardenProxy({
      store,
      policy: DEFAULT_POLICY,
      prices,
      openaiUpstream: upstreamUrl,
      anthropicUpstream: upstreamUrl,
      keyDailyLimitUsd: 1.0,
      nowFn: () => fixedNow,
    });
    proxies.push(proxy);
    const { url: proxyUrl } = await proxy.listen(0, "127.0.0.1");

    // 1. OpenAI non-streaming call (~$0.625 est.) -> allowed
    const r1 = await fetch(`${proxyUrl}/v1/chat/completions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: "Bearer sk-test-secret-key-1",
      },
      body: JSON.stringify({
        model: "gpt-5",
        messages: [{ role: "user", content: "CANARY_PROMPT_SECRET_DO_NOT_STORE" }],
      }),
    });
    expect(r1.status).toBe(200);
    expect(upstreamHits).toBe(1);

    // 2. Anthropic SSE call on SAME key (~$0.60 est., pushes key total to $1.225 >= $1.00) -> allowed
    const r2 = await fetch(`${proxyUrl}/v1/messages`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-api-key": "sk-test-secret-key-1",
      },
      body: JSON.stringify({
        model: "claude-sonnet-4-6",
        stream: true,
        messages: [{ role: "user", content: "CANARY_ANTHROPIC_PROMPT" }],
      }),
    });
    expect(r2.status).toBe(200);
    await r2.text();
    expect(upstreamHits).toBe(2);

    // Verify neither prompt text nor raw API key entered SQLite
    const stored = store.queryEvents();
    expect(stored).toHaveLength(2);
    const serialized = JSON.stringify(stored);
    expect(serialized).not.toContain("CANARY_PROMPT_SECRET_DO_NOT_STORE");
    expect(serialized).not.toContain("CANARY_OPENAI_RESP");
    expect(serialized).not.toContain("sk-test-secret-key-1");

    // 3. Third request with SAME key -> HARD BLOCKED (429), upstream NOT hit!
    const r3 = await fetch(`${proxyUrl}/v1/chat/completions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: "Bearer sk-test-secret-key-1",
      },
      body: JSON.stringify({ model: "gpt-5", messages: [] }),
    });
    expect(r3.status).toBe(429);
    const r3Body = (await r3.json()) as { error: { type: string } };
    expect(r3Body.error.type).toBe("quotawarden_budget_exceeded");
    expect(upstreamHits).toBe(2);

    // 4. Different API key still succeeds (per-key cap isolated!)
    const r4 = await fetch(`${proxyUrl}/v1/chat/completions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: "Bearer sk-different-key-2",
      },
      body: JSON.stringify({ model: "gpt-5", messages: [] }),
    });
    expect(r4.status).toBe(200);
    expect(upstreamHits).toBe(3);

    // 5. Pause unblocks key 1 immediately
    store.setPauseState({ paused: true, pauseUntil: null, pauseReason: "override" });
    const r5 = await fetch(`${proxyUrl}/v1/chat/completions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: "Bearer sk-test-secret-key-1",
      },
      body: JSON.stringify({ model: "gpt-5", messages: [] }),
    });
    expect(r5.status).toBe(200);
    expect(upstreamHits).toBe(4);
  });
});
