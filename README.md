# QuotaWarden

Self-hosted AI coding agent spend tracker and **fail-open quota guard** across harnesses and machines.

QuotaWarden parses local harness usage logs (**Claude Code** and **Codex CLI**), tracks token usage and API-equivalent USD estimates in SQLite, aliases/hashes sensitive host, project, and branch names by default, rolls everything up to a Tailnet-ready Hub (with built-in Web UI + read-only MCP + alert sinks), and stops runaway agent loops via fast fail-open hooks.

## Why QuotaWarden

- **Stop-loss enforcement, not just a dashboard:** Supports daily, weekly, and per-session budgets in **estimated USD** or **raw tokens**, enforced via Claude Code `UserPromptSubmit` and `PreToolUse` hooks.
- **Always fails open:** Hooks read a tiny atomic local `budget-state.json` snapshot (~50ms cold start) and fail open on any error, missing file, stale snapshot, or override (`quotawarden pause` / `QUOTAWARDEN_DISABLE=1`).
- **Privacy by default:** Strict schema validation rejects prompt or response content; unmapped hostnames, project paths, and git branches are SHA-256 hashed locally. Only counters and aliases ever leave a machine.
- **Honest accounting:** Deduplicates Claude Code multi-block/streaming JSONL entries and Codex `token_usage_record` / `token_count` pairs, preserves granular prompt-cache token tiers (`cacheRead`, `cacheWrite5m`, `cacheWrite1h`), labels all costs as API-equivalent estimates, flags unknown models as `unpriced`, and keeps missing metadata in an explicit `unattributed` bucket.
- **Zero native dependencies:** Runs on Node.js `>=22.5` using built-in `node:sqlite` (no `node-gyp` build toolchain required).

## Quickstart (Single Machine)

```bash
# 1. Create a starter policy at ~/.quotawarden/policy.yaml
npx quotawarden init

# 2. Scan local Claude Code & Codex logs and view spend
npx quotawarden spend today --by project
npx quotawarden spend week --by harness

# 3. Check budget status
npx quotawarden budget status

# 4. Install fail-open Claude Code hooks (UserPromptSubmit + PreToolUse)
npx quotawarden hook install

# 5. Pause or resume enforcement anytime
npx quotawarden pause --for 1h --reason "deploying hotfix"
npx quotawarden resume
```

## Multi-Machine Hub + Collector (Tailnet)

### On your hub host (Docker, LXC, or devbox behind `tailscale serve`)

```bash
# Create a per-collector bearer token (only SHA-256 hash is stored)
quotawarden hub token create --label laptop

# Start the hub (Web UI at /, read-only MCP at /mcp, ingest at /v1/ingest)
quotawarden hub start --host 127.0.0.1 --port 4318 \
  --ntfy https://ntfy.sh/my-quotawarden-topic
```

### On each laptop / devbox

```bash
# Push usage with offline SQLite buffering and pull cluster budget state
export QUOTAWARDEN_TOKEN="qw_..."
quotawarden collector run --hub https://hub.your-tailnet.ts.net --interval 30s

# Generate a systemd --user or launchd service file
quotawarden collector service systemd --hub https://hub.your-tailnet.ts.net
```

### Read-Only MCP Server (`/mcp`)

Point any MCP client (Streamable HTTP) to `http://<hub>:4318/mcp` to query:
- `usage.summary` — usage breakdown by `project`, `machine`, `model`, `harness`, or `session`
- `budget.status` — current `allow` / `warn` / `block` status across all configured budgets

## Policy Example (`~/.quotawarden/policy.yaml`)

```yaml
version: 1
currency: USD

privacy:
  mode: strict
  hashBranches: true
  machines:
    my-laptop: laptop
  projects:
    /home/you/work/acme: client-a

budgets:
  - name: daily-overall
    window: day
    unit: usd
    limit: 25
    on: { warn: 0.8, block: 1.0 }
    enforce: [claude-code-hook]

  - name: weekly-tokens
    window: week
    unit: tokens
    limit: 20000000
    on: { warn: 0.8, block: 1.0 }
    enforce: [claude-code-hook]

  - name: overnight-session
    scope: { machine: devbox, hours: "22:00-07:00" }
    window: session
    unit: usd
    limit: 8
    on: { block: 1.0 }
    enforce: [claude-code-hook]
```

## Development

```bash
pnpm install
pnpm build
pnpm check   # format:check + lint + typecheck + test
```

## License

Apache-2.0
