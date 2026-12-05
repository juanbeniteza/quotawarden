# QuotaWarden

[![CI](https://github.com/juanbeniteza/quotawarden/actions/workflows/ci.yml/badge.svg)](https://github.com/juanbeniteza/quotawarden/actions/workflows/ci.yml)
[![npm version](https://img.shields.io/npm/v/quotawarden.svg)](https://www.npmjs.com/package/quotawarden)
[![Docker GHCR](https://img.shields.io/badge/docker-ghcr.io-2496ED?logo=docker&logoColor=white)](https://github.com/juanbeniteza/quotawarden/pkgs/container/quotawarden)
[![Node >=22.5](https://img.shields.io/badge/node-%3E%3D22.5-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![License: Apache-2.0](https://img.shields.io/badge/license-Apache--2.0-blue.svg)](./LICENSE)

Self-hosted AI coding agent spend tracker and **fail-open quota guard** across tools and machines.

QuotaWarden parses local usage logs from AI coding CLIs (**Claude Code**, **Codex CLI**, **OpenCode**, and **Pi**), stores deduplicated token metrics and API-equivalent USD estimates in SQLite, hashes sensitive host/project/branch identifiers by default, optionally aggregates usage across multiple machines via a self-hosted hub (including OTLP ingestion and an optional API reverse proxy), and can pause runaway agent loops through fast fail-open hooks.

---

## What QuotaWarden Does

- **Tracks usage across tools and machines:** Parses local logs from Claude Code (`~/.claude/projects/**/*.jsonl`, including subagents), Codex CLI (`~/.codex/sessions/**/*.jsonl`), OpenCode (`~/.local/share/opencode/storage/message`), and Pi (`~/.pi/agent/sessions/**/*.jsonl`) into SQLite (`node:sqlite`, zero native dependencies).
- **Zero-cost local model awareness:** Recognizes self-hosted local model prefixes (`ollama/*`, `local/*`, `lmstudio/*`) and bundled `prices/local.json` entries as `$0.00` (`zero`) instead of misreporting them as unpriced.
- **Counts honestly:**
  - Deduplicates multi-block and streaming log records so token usage is not double-counted.
  - Preserves granular prompt-cache buckets (`input`, `output`, `cacheRead`, `cacheWrite5m`, `cacheWrite1h`, `reasoning`).
  - Uses versioned, sourced price tables (`prices/*.json`) and explicitly labels every dollar figure as an **API-equivalent estimate**, not a provider invoice.
  - Marks unknown models as `unpriced` (still counted in tokens, never silently priced at `$0`) and keeps records without project metadata in an explicit `unattributed` bucket.
- **Evaluates local or multi-machine budgets:** Supports `day`, `week`, and `session` budgets in **estimated USD** (`unit: usd`) or **raw token counts** (`unit: tokens`), with optional machine, project, harness, model, and time-of-day scopes (including overnight windows like `22:00-07:00`).
- **Provides fail-open stop-loss hooks:** Installs Claude Code `UserPromptSubmit` and `PreToolUse` hooks that read a small local atomic `budget-state.json` file and block runaway sessions when a budget threshold is crossed.
- **Optional self-hosted Hub + Collector:**
  - Machines push only numeric counters and aliased/hashed metadata to a central HTTP Hub (`POST /v1/ingest`) with local SQLite offline buffering and exponential backoff.
  - Built-in self-contained Web UI (`GET /`), CSV export (`GET /v1/usage/export.csv`), read-only Streamable HTTP MCP server (`POST /mcp` exposing `usage.summary` and `budget.status`), and transition-deduplicated alert sinks (generic webhook, `ntfy`, Telegram).

## What QuotaWarden Does Not Do

- **Zero token overhead — never calls any LLM API:** QuotaWarden only reads local log files, SQLite, and its own Hub/alert endpoints. It never reads your model API keys (unless you explicitly route traffic through the optional reverse proxy, which only forwards requests you initiate) and never spends a single token on its own.
- **Not a billing system or provider invoice:** Dollar values are API-equivalent estimates computed from public per-token rates. Flat-rate subscriptions, enterprise discounts, tiered overages, or uncataloged models will differ from your actual bill.
- **Does not read subscription plan windows:** QuotaWarden intentionally avoids calling undocumented vendor endpoints to scrape 5-hour or weekly subscription quota bars. Use `unit: tokens` budgets if you want a burn-rate guardrail on a flat-rate plan.
- **Does not inspect, store, or transmit prompts or responses:** Strict schemas reject message/prompt/response fields. Only token counts, model IDs, timestamps, session IDs, and aliased/hashed labels enter the store or hub.
- **Not a hard network billing firewall:** Local hooks cannot stop direct API calls made outside a hooked harness (e.g., `curl`, custom scripts, or unhooked tools). Always set hard spending caps directly in your model provider's billing dashboard as your ultimate backstop.
- **Does not require a cloud account or telemetry:** Everything runs locally or on infrastructure you control.

---

## Security Model & Risks

Read these trade-offs carefully before deploying QuotaWarden:

1. **Hub network exposure (important):**
   - The Hub serves **plain HTTP** with no built-in TLS and binds to `127.0.0.1:4318` by default.
   - Read endpoints (`GET /`, `/v1/usage/summary`, `/v1/usage/export.csv`, `/v1/budget-state`, `POST /mcp`) and pause/resume controls are designed for **localhost or a trusted private network** (e.g., WireGuard, Tailscale, SSH tunnel, or an authenticated HTTPS reverse proxy).
   - **Never expose the Hub port directly to the public internet.**
2. **Collector bearer tokens:**
   - Creating a token (`quotawarden hub token create`) enables Bearer authentication on `POST /v1/ingest`. Tokens are stored as SHA-256 hashes, and revoking all tokens keeps ingestion locked down (fail-closed).
   - Store collector tokens in a `chmod 600` environment file (`QUOTAWARDEN_TOKEN`) and never commit them to version control.
3. **Fail-open enforcement is a guardrail, not a security boundary:**
   - Claude Code hooks intentionally **fail open** on missing/corrupt/stale snapshots, errors, `quotawarden pause`, or `QUOTAWARDEN_DISABLE=1` so a broken sync never blocks your work.
   - Because any local process can bypass the hook via environment variables or pausing, QuotaWarden is a stop-loss against *accidental* runaway loops—not an adversarial access control against untrusted code or hostile users.
4. **Metadata privacy:**
   - Even without prompt text, raw hostnames, file paths, and git branch names can reveal client or internal project names.
   - `privacy.mode: strict` (the default) SHA-256 hashes any machine, project, or branch not explicitly aliased in `policy.yaml`. Switching to `privacy.mode: raw` disables hashing.
5. **Undocumented local log formats:**
   - Coding agent CLI log formats are not public APIs and can change across releases. Malformed lines are skipped safely, and adapters are tested against versioned fixtures, but an upstream format change may require an adapter update.

---

## Installation

Requires **Node.js `>=22.5`** for native installs (uses built-in `node:sqlite`, zero native C++ build dependencies), or **Docker** for running the Hub and Reverse Proxy.

### Option 1: npm / `npx` (macOS, Linux & Windows)

Run without installing globally via `npx`, or install globally with `npm`:

```bash
# Run on demand
npx quotawarden spend week --by model

# Or install globally
npm install -g quotawarden
```

### Option 2: Install script (`install.sh` — macOS & Linux)

Installs a standalone `quotawarden` executable to `~/.local/bin/quotawarden` (downloads a prebuilt GitHub Release asset with SHA-256 verification when available, or builds automatically from source):

```bash
curl -fsSL https://raw.githubusercontent.com/juanbeniteza/quotawarden/main/install.sh | sh
```

To customize the install directory or uninstall later:

```bash
# Custom directory
curl -fsSL https://raw.githubusercontent.com/juanbeniteza/quotawarden/main/install.sh | sh -s -- --dir /usr/local/bin

# Uninstall
curl -fsSL https://raw.githubusercontent.com/juanbeniteza/quotawarden/main/install.sh | sh -s -- --uninstall
```

### Option 3: Docker / Docker Compose (Hub & Reverse Proxy)

Docker is ideal for hosting the **Hub** (Web UI, REST ingest, OTLP, MCP) and the optional **Reverse Proxy**. *(For reading local `~/.claude` / `~/.codex` logs and running Claude Code hooks on a workstation, install the CLI natively via `npm` or `install.sh`.)*

Run the prebuilt GitHub Container Registry image (published on tagged releases):

```bash
docker run -d --name quotawarden-hub \
  -p 127.0.0.1:4318:4318 \
  -v quotawarden-data:/data \
  ghcr.io/juanbeniteza/quotawarden:latest
```

Or build and run locally with Docker Compose:

```bash
git clone https://github.com/juanbeniteza/quotawarden.git
cd quotawarden

# Initialize policy & start the Hub on 127.0.0.1:4318 with a persistent /data volume
docker compose run --rm hub init
docker compose up -d

# Optional: create a collector bearer token inside the container
docker compose exec hub node /app/cli.js hub token create --label laptop
```

### Option 4: Build from source (`pnpm`)

```bash
git clone https://github.com/juanbeniteza/quotawarden.git
cd quotawarden
pnpm install
pnpm build
node packages/cli/dist/cli.js --help
```

---

## Quickstart (Single Machine)

```bash
# 1. Create a starter policy at ~/.quotawarden/policy.yaml
quotawarden init

# 2. Scan local Claude Code, Codex, OpenCode & Pi logs and view usage
quotawarden spend today --by project
quotawarden spend week --by model

# 3. Check budget status
quotawarden budget status

# 4. Install fail-open Claude Code hooks (UserPromptSubmit + PreToolUse)
quotawarden hook install

# 5. Simulate a hook block without modifying real usage
quotawarden hook test --event PreToolUse

# 6. Temporarily pause or resume enforcement anytime
quotawarden pause --for 1h --reason "deploying hotfix"
quotawarden resume
```

---

## Multi-Machine Setup (Optional Hub + Collector)

### 1. Run the Hub on a private host

Run the Hub behind TLS on your private network (VPN, WireGuard, Tailscale, or an authenticated reverse proxy), or via Docker (`Dockerfile` included):

```bash
# Create a per-collector bearer token (shown once; stored as a SHA-256 hash)
quotawarden hub token create --label laptop

# Start the Hub (Web UI at /, read-only MCP at /mcp, ingest at /v1/ingest)
quotawarden hub start --host 127.0.0.1 --port 4318
```

> Change `--host` (for example to your private VPN interface IP) or place a reverse proxy in front of `127.0.0.1:4318` so other machines on your private network can reach it.

### 2. Run the Collector on each machine

Pass the **URL (host + port/scheme) of your Hub** using `--hub` (or the `QUOTAWARDEN_HUB_URL` environment variable) together with the collector bearer token from Step 1 (`--token` or `QUOTAWARDEN_TOKEN`):

```bash
export QUOTAWARDEN_TOKEN="qw_..."

# Replace https://hub.internal.example with the host/URL where your Hub is reachable
# (for example http://192.168.1.50:4318 or https://hub.your-vpn.example)
quotawarden collector run \
  --hub https://hub.internal.example \
  --interval 30s

# Generate a systemd --user (Linux) or launchd (macOS) service definition
quotawarden collector service systemd --hub https://hub.internal.example
```

- Every `--interval`, the collector scans local harness logs, pushes new events to `<hub>/v1/ingest`, and pulls the cluster-wide `budget-state.json` from `<hub>/v1/budget-state` so local hooks stay fast and enforce cross-machine budgets.
- If the Hub is unreachable, events buffer in local SQLite and retry idempotently with exponential backoff when connectivity returns.
- Running `quotawarden collector run` **without** `--hub` runs in standalone local-only mode (useful for keeping local `budget-state.json` fresh on a single machine).

### 3. Optional: Budget Alerts (Webhook, `ntfy`, Telegram)

When starting the Hub, you can attach one or more **alert sinks** to get notified when a budget crosses into `warn` or `block` (alerts are deduplicated per state transition with a cooldown to avoid spam):

- **Generic webhook** (`--webhook <url>` or `QUOTAWARDEN_WEBHOOK_URL`): sends a JSON `POST` payload to any HTTP endpoint (automation tools, Slack/Discord bridges, custom services).
- **[ntfy](https://ntfy.sh)** (`--ntfy <topic-url>` or `QUOTAWARDEN_NTFY_URL`, optional `--ntfy-token`): an open-source HTTP push notification service (hosted at `ntfy.sh` or self-hosted) that delivers mobile and desktop push alerts.
- **Telegram** (`--telegram-token <bot-token> --telegram-chat <chat-id>` or `QUOTAWARDEN_TELEGRAM_BOT_TOKEN` / `QUOTAWARDEN_TELEGRAM_CHAT_ID`): sends alert messages via a Telegram bot.

```bash
# Example: start the Hub with ntfy push alerts enabled
quotawarden hub start --host 127.0.0.1 --port 4318 \
  --ntfy https://ntfy.example.com/quotawarden-alerts
```

### 4. Connect a Read-Only MCP Client

Point any Streamable HTTP MCP client at `http://127.0.0.1:4318/mcp` (or your Hub's private HTTPS URL) to expose two read-only tools:

- `usage.summary` — aggregated usage by `project`, `machine`, `model`, `harness`, or `session`
- `budget.status` — current `allow` / `warn` / `block` decisions and pause state

### 5. Optional: Native OpenTelemetry (OTLP/HTTP) Ingestion

Instead of (or alongside) scraping local JSONL files, tools that emit OpenTelemetry JSON over HTTP can export directly to the Hub's OTLP endpoints (`POST /v1/logs` and `POST /v1/metrics`):

```bash
export OTEL_EXPORTER_OTLP_PROTOCOL="http/json"
export OTEL_EXPORTER_OTLP_ENDPOINT="https://hub.internal.example"
export OTEL_EXPORTER_OTLP_HEADERS="Authorization=Bearer qw_..."
```

Log bodies and prompt/response attributes are ignored; only token counters, model IDs, and aliased/hashed metadata are stored.

---

## Optional: Reverse Proxy Mode (Hard API-Key Caps)

For headless or automated API workloads where you want **hard pre-flight caps** (HTTP `429` before requests reach the provider), run the built-in OpenAI- and Anthropic-compatible reverse proxy:

```bash
# Block any individual API key once it reaches $10/day est. (plus policy.yaml budgets)
quotawarden proxy start --host 127.0.0.1 --port 4319 --key-daily-limit 10
```

Point your SDKs at `http://127.0.0.1:4319/v1` (OpenAI `chat/completions` & `responses`) or `http://127.0.0.1:4319` (Anthropic `/v1/messages`). Supports both JSON and SSE streaming pass-through without storing raw API keys or prompt/response bodies.

---

## Maintenance: Retention Rollups & Backups

```bash
# Roll raw events older than 90 days into compact daily rollups (totals are preserved)
quotawarden maintenance compact --retention-days 90

# Export or restore a portable JSON backup of events and daily rollups
quotawarden maintenance backup --out quotawarden-backup.json
quotawarden maintenance restore --in quotawarden-backup.json
```

---

## Configuration: `policy.yaml`

`~/.quotawarden/policy.yaml` (created by `quotawarden init`, or located under `$QUOTAWARDEN_HOME`) is QuotaWarden's configuration file. It controls two things:

1. **Privacy & aliasing (`privacy`):** How hostnames, project directories, and git branches are named or hashed before being stored or sent to a Hub.
2. **Budget & enforcement rules (`budgets`):** Spending or token limits, warning/blocking thresholds, optional scopes (machine, project, harness, model, time of day), and which enforcement hooks act when a limit is crossed.

In **single-machine mode**, the CLI reads your local `policy.yaml` for both privacy and budgets. In **multi-machine mode**, each collector uses its local `policy.yaml` `privacy` section to alias/hash metadata *before* events leave the machine, while the **Hub** evaluates cluster-wide `budgets` from its own `policy.yaml`.

### Field reference

- `privacy.mode`: `strict` (default — SHA-256 hashes any unmapped machine, project, or branch) or `raw` (stores raw names).
- `privacy.machines` / `privacy.projects`: Human-readable aliases that replace raw hostnames or directory paths (projects use longest-prefix matching, so `/home/you/work/acme` also matches subdirectories).
- `budgets[].window`: Time window to sum over — `day` (current calendar day), `week` (current ISO week starting Monday), or `session` (single agent session).
- `budgets[].unit`: `usd` (API-equivalent USD estimate) or `tokens` (raw token count — useful for flat-rate subscriptions).
- `budgets[].limit`: Threshold in the chosen `unit`.
- `budgets[].on`: Fraction of `limit` that triggers `warn` (e.g. `0.8` = 80%) and/or `block` (e.g. `1.0` = 100%).
- `budgets[].scope` *(optional)*: Limit a rule to a specific aliased `machine`, `project`, `harness`, `model`, or time-of-day `hours` window (supports overnight wrap like `"22:00-07:00"`).
- `budgets[].enforce`: List of enforcers that block when the rule enters `block` (currently `[claude-code-hook]`).

### Example (`~/.quotawarden/policy.yaml`)

```yaml
version: 1
currency: USD

privacy:
  mode: strict
  hashBranches: true
  machines:
    work-laptop: laptop
    build-server: server-1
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
    scope: { machine: server-1, hours: "22:00-07:00" }
    window: session
    unit: usd
    limit: 8
    on: { block: 1.0 }
    enforce: [claude-code-hook]
```

You can validate and dry-run any policy file against your stored usage history without affecting active hooks:

```bash
quotawarden budget test --policy ~/.quotawarden/policy.yaml
```

Custom or updated model price tables can be dropped into `~/.quotawarden/prices/*.json` and validated with `quotawarden prices check`.

---

## Stability & Semver

See [docs/stability.md](./docs/stability.md) for the frozen v1 schema, adapter, and HTTP API contracts.

## Development

```bash
pnpm install
pnpm build
pnpm check   # format:check + lint + typecheck + test
```

## License

Apache-2.0
