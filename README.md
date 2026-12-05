# QuotaWarden

[![CI](https://github.com/juanbeniteza/quotawarden/actions/workflows/ci.yml/badge.svg)](https://github.com/juanbeniteza/quotawarden/actions/workflows/ci.yml)
[![npm version](https://img.shields.io/npm/v/quotawarden.svg)](https://www.npmjs.com/package/quotawarden)
[![Docker GHCR](https://img.shields.io/badge/docker-ghcr.io-2496ED?logo=docker&logoColor=white)](https://github.com/juanbeniteza/quotawarden/pkgs/container/quotawarden)
[![Node >=22.5](https://img.shields.io/badge/node-%3E%3D22.5-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![License: Apache-2.0](https://img.shields.io/badge/license-Apache--2.0-blue.svg)](./LICENSE)

See what your AI coding agents cost across **Claude Code, Codex CLI, OpenCode, and Pi** — and automatically pause runaway Claude Code sessions with a **fail-open quota guard**.

```text
$ quotawarden spend week --by model
QuotaWarden usage (week, grouped by model)
Note: USD figures are API-equivalent estimates, not provider bills.

MODEL             EVENTS    INPUT     OUTPUT     CACHE_RD   CACHE_WR    TOTAL_TOK       EST_USD
----------------  ------  -------  ---------  -----------  ---------  -----------  ------------
claude-opus-5-5      412    1,840    310,420   64,210,000  1,120,000   65,642,260       $24.66
gpt-6-sol             64  180,200     22,150    4,820,000          0    5,022,350        $1.06
ollama/qwen3:8b       18   24,500      6,100            0          0       30,600        $0.00
TOTAL                494  206,540    338,670   69,030,000  1,120,000   70,695,210  $25.72 est.
```

![QuotaWarden Hub Web UI](./docs/assets/hub-dashboard.svg)

### Who is this for?

- **Solo developer on one machine:** Run `quotawarden spend` for deduplicated token and USD estimates, and install fail-open Claude Code hooks + a local background collector to stop runaway loops.
- **Multi-machine builder (laptop + workstations):** Run a private self-hosted Hub (Web UI, CSV export, read-only MCP, alert sinks) so every machine rolls up into one view and enforces shared budgets.
- **Automated / headless API workloads:** Route OpenAI or Anthropic SDK calls through the optional local reverse proxy for hard HTTP `429` spend caps.

> **Security at a glance:** QuotaWarden never stores prompts/responses, never calls LLM APIs on its own, and hashes unmapped hostnames/paths by default. Hooks fail open (a stop-loss guardrail, not an adversarial security boundary), and the optional Hub runs plain HTTP intended for localhost or a private VPN — see [Security Model & Risks](#security-model--risks) before exposing a Hub.

---

## Installation

Requires **Node.js `>=22.5`** for native CLI installs (uses built-in `node:sqlite`, zero C++ build dependencies), or **Docker** for hosting the Hub and Reverse Proxy.

### Option 1: npm / `npx` (macOS, Linux & Windows)

```bash
# Install globally (recommended — required if you want Claude Code hooks)
npm install -g quotawarden

# Or run one-off reports without installing globally
npx quotawarden spend week --by model
```

> **Note on `npx` and hooks:** `quotawarden hook install` writes the bare `quotawarden` command into `~/.claude/settings.json`. If you only ran `npx` without a global install (or `install.sh`), `quotawarden` won't be on `PATH` and hooks will silently fail open. Install globally, use `install.sh`, or pass `--command <full-path>` to `hook install`.

### Option 2: Install script (`install.sh` — macOS & Linux)

Installs the bundled Node.js CLI script (requires Node `>=22.5`) to `~/.local/bin/quotawarden`, downloading the latest GitHub Release asset (verifying SHA-256 when `checksums.txt` and `sha256sum`/`shasum` are available) or building from source if needed:

```bash
curl -fsSL https://raw.githubusercontent.com/juanbeniteza/quotawarden/main/install.sh | sh
```

Customize the install directory or uninstall anytime:

```bash
# Custom directory
curl -fsSL https://raw.githubusercontent.com/juanbeniteza/quotawarden/main/install.sh | sh -s -- --dir /usr/local/bin

# Uninstall
curl -fsSL https://raw.githubusercontent.com/juanbeniteza/quotawarden/main/install.sh | sh -s -- --uninstall
```

### Option 3: Docker / Docker Compose (Hub & Reverse Proxy)

Docker is ideal for hosting the **Hub** (Web UI, REST ingest, OTLP, MCP) and the optional **Reverse Proxy**. *(To read local `~/.claude` / `~/.codex` logs and run Claude Code hooks on a workstation, install the CLI natively via Option 1 or 2.)*

```bash
# Option A: Prebuilt image from GHCR (bind-mount ./data so you can edit policy.yaml easily)
mkdir -p ./quotawarden-data
docker run --rm -v "$(pwd)/quotawarden-data:/data" ghcr.io/juanbeniteza/quotawarden:latest init
docker run --rm -v "$(pwd)/quotawarden-data:/data" ghcr.io/juanbeniteza/quotawarden:latest hub token create --label laptop
docker run -d --name quotawarden-hub \
  -p 127.0.0.1:4318:4318 \
  -v "$(pwd)/quotawarden-data:/data" \
  ghcr.io/juanbeniteza/quotawarden:latest
```

Or clone and use `docker-compose.yml`:

```bash
git clone https://github.com/juanbeniteza/quotawarden.git
cd quotawarden

# Initialize policy, create a collector token (required off localhost), and start the Hub
docker compose run --rm hub init
docker compose run --rm hub hub token create --label laptop
docker compose up -d
```

To edit `policy.yaml` when using Docker, edit `./quotawarden-data/policy.yaml` (or edit `/data/policy.yaml` inside the volume) and **restart the Hub container** (`docker compose restart hub` or `docker restart quotawarden-hub`) so the new rules take effect.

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

# 3. Check current budget status
quotawarden budget status

# 4. Install fail-open Claude Code hooks (edits ~/.claude/settings.json)
quotawarden hook install

# 5. Keep budget-state.json fresh so hooks stay active!
#    Hooks read ~/.quotawarden/budget-state.json and intentionally fail open
#    if the snapshot is older than 60 minutes (QUOTAWARDEN_MAX_STALE_MINUTES).
#    Run the local collector in the foreground or install it as a background service:
quotawarden collector run --interval 30s
#    Linux (systemd --user):
#      mkdir -p ~/.config/systemd/user
#      quotawarden collector service systemd > ~/.config/systemd/user/quotawarden-collector.service
#      systemctl --user enable --now quotawarden-collector.service
#    macOS (launchd):
#      quotawarden collector service launchd > ~/Library/LaunchAgents/dev.quotawarden.collector.plist
#      launchctl load -w ~/Library/LaunchAgents/dev.quotawarden.collector.plist

# 6. Optional: add a compact budget indicator to Claude Code's status bar
quotawarden statusline install
quotawarden statusline
# -> QW $4.20/$25 (17%)   |   QW WARN $21.50/$25 (86%)   |   QW BLOCK $26.40/$25 (106%)

# 7. Simulate a hook block without modifying real usage
quotawarden hook test --event PreToolUse

# 8. Pause, resume, or cleanly remove hooks anytime
quotawarden pause --for 1h --reason "deploying hotfix"
quotawarden resume
quotawarden hook uninstall
```

---

## What QuotaWarden Does

- **Tracks usage across tools and machines:** Parses local logs from Claude Code (`~/.claude/projects/**/*.jsonl`, including subagents), Codex CLI (`~/.codex/sessions/**/*.jsonl`), OpenCode (`~/.local/share/opencode/storage/message`), and Pi (`~/.pi/agent/sessions/**/*.jsonl`) into SQLite (`node:sqlite`, zero native dependencies).
- **Counts honestly:**
  - Deduplicates multi-block and streaming log records so token usage is not double-counted.
  - Preserves granular prompt-cache buckets (`input`, `output`, `cacheRead`, `cacheWrite5m`, `cacheWrite1h`, `reasoning`).
  - Uses versioned, sourced price tables (`prices/*.json`) and explicitly labels every dollar figure as an **API-equivalent estimate**, not a provider invoice.
  - Recognizes local inference prefixes (`ollama/*`, `local/*`, `lmstudio/*`) and `prices/local.json` as `$0.00` (`zero`), marks unknown cloud models as `unpriced` (still counted in tokens), and keeps records without project metadata in an explicit `unattributed` bucket.
- **Evaluates local or multi-machine budgets:** Supports `day`, `week`, and `session` budgets in **estimated USD** (`unit: usd`) or **raw token counts** (`unit: tokens`), with optional machine, project, harness, model, and time-of-day scopes (including overnight windows like `22:00-07:00`).
- **Provides fail-open stop-loss hooks:** Installs Claude Code `UserPromptSubmit` and `PreToolUse` hooks that read a small local atomic `budget-state.json` file and block runaway sessions when a budget threshold is crossed.
- **Optional self-hosted Hub + Collector:**
  - Machines push only numeric counters and aliased/hashed metadata to a central HTTP Hub (`POST /v1/ingest`) with local SQLite offline buffering and exponential backoff.
  - Built-in self-contained Web UI (`GET /`), CSV export (`GET /v1/usage/export.csv`), read-only Streamable HTTP MCP server (`POST /mcp` exposing `usage_summary` and `budget_status`), OTLP/HTTP receiver (`POST /v1/logs`, `POST /v1/metrics`), and transition-deduplicated alert sinks (generic webhook, `ntfy`, Telegram).

## What QuotaWarden Does Not Do

- **Zero token overhead — never calls any LLM API:** QuotaWarden only reads local log files, SQLite, and its own Hub/alert endpoints. It never reads your model API keys (unless you explicitly route traffic through the optional reverse proxy, which only forwards requests you initiate) and never spends a single token on its own.
- **Not a billing system or provider invoice:** Dollar values are API-equivalent estimates computed from public per-token rates. Flat-rate subscriptions, enterprise discounts, tiered overages, or uncataloged models will differ from your actual bill.
- **Does not read subscription plan windows:** QuotaWarden intentionally avoids calling undocumented vendor endpoints to scrape 5-hour or weekly subscription quota bars. Use `unit: tokens` budgets if you want a burn-rate guardrail on a flat-rate plan.
- **Does not inspect, store, or transmit prompts or responses:** Strict schemas reject message/prompt/response fields. Only token counts, model IDs, timestamps, session IDs, and aliased/hashed labels enter the store or hub.
- **Not a hard network billing firewall:** Local hooks cannot stop direct API calls made outside a hooked harness (e.g., `curl`, custom scripts, or unhooked tools). Always set hard spending caps directly in your model provider's billing dashboard as your ultimate backstop.
- **Does not require a cloud account or telemetry:** Everything runs locally or on infrastructure you control.

---

## Multi-Machine Setup (Optional Hub + Collector)

### 1. Configure and start the Hub on a private host

Decide how machines will reach the Hub (for example, `127.0.0.1:4318` behind an HTTPS reverse proxy, or a private VPN interface IP such as `10.0.0.5:4318`). Create a collector token using the **same `QUOTAWARDEN_HOME`** (default `~/.quotawarden`) before exposing the Hub off localhost:

```bash
# 1. Initialize policy.yaml (edit budgets before starting)
quotawarden init

# 2. Create a per-collector bearer token (shown once; stored as a SHA-256 hash)
#    Required whenever the Hub is reachable off localhost — until at least one
#    token exists, /v1/ingest and OTLP endpoints accept unauthenticated writes.
quotawarden hub token create --label laptop

# 3. Start the Hub (replace --host with your private VPN IP, or keep 127.0.0.1 behind TLS proxy)
quotawarden hub start --host 127.0.0.1 --port 4318

# 4. Verify it's up
curl -sf http://127.0.0.1:4318/health
```

### 2. Run the Collector on each machine

Pass the **URL (scheme + host + port) where your Hub is reachable** via `--hub` (or `QUOTAWARDEN_HUB_URL`) together with the collector bearer token from Step 1 (`--token` or `QUOTAWARDEN_TOKEN`):

```bash
export QUOTAWARDEN_TOKEN="qw_..."

# Replace https://hub.internal.example with your Hub's reachable URL
# (e.g. http://192.168.1.50:4318 or https://hub.your-vpn.example)
quotawarden collector run \
  --hub https://hub.internal.example \
  --interval 30s
```

To run the collector in the background as a service:

- **Linux (`systemd --user`):** The generated unit loads `EnvironmentFile=-%h/.config/quotawarden/collector.env`. Create that file with `chmod 600` first:
  ```bash
  mkdir -p ~/.config/quotawarden ~/.config/systemd/user
  printf 'QUOTAWARDEN_TOKEN=qw_your_token_here\n' > ~/.config/quotawarden/collector.env
  chmod 600 ~/.config/quotawarden/collector.env

  quotawarden collector service systemd --hub https://hub.internal.example \
    > ~/.config/systemd/user/quotawarden-collector.service
  systemctl --user enable --now quotawarden-collector.service
  ```
- **macOS (`launchd`):** Generate the plist, replace `REPLACE_WITH_COLLECTOR_TOKEN` with your token, and load it:
  ```bash
  quotawarden collector service launchd --hub https://hub.internal.example \
    > ~/Library/LaunchAgents/dev.quotawarden.collector.plist
  chmod 600 ~/Library/LaunchAgents/dev.quotawarden.collector.plist
  # Edit QUOTAWARDEN_TOKEN inside the plist, then:
  launchctl load -w ~/Library/LaunchAgents/dev.quotawarden.collector.plist
  ```

If the Hub is unreachable, events buffer in local SQLite and retry idempotently with exponential backoff when connectivity returns.

### 3. Optional: Budget Alerts (Webhook, `ntfy`, Telegram)

When starting the Hub, attach one or more **alert sinks** to get notified when a budget transitions to `warn` or `block` (deduplicated per state transition with a 30-minute cooldown):

- **Generic webhook** (`--webhook <url>` or `QUOTAWARDEN_WEBHOOK_URL`): JSON `POST` to any HTTP endpoint.
- **[ntfy](https://ntfy.sh)** (`--ntfy <topic-url>` or `QUOTAWARDEN_NTFY_URL`, optional `--ntfy-token`): open-source HTTP push notification service (hosted at `ntfy.sh` or self-hosted) delivering mobile/desktop push alerts.
- **Telegram** (`--telegram-token <bot-token> --telegram-chat <chat-id>` or `QUOTAWARDEN_TELEGRAM_BOT_TOKEN` / `QUOTAWARDEN_TELEGRAM_CHAT_ID`): sends alerts via a Telegram bot.

```bash
quotawarden hub start --host 127.0.0.1 --port 4318 \
  --ntfy https://ntfy.example.com/quotawarden-alerts
```

### 4. Connect a Read-Only MCP Client

Point a Streamable HTTP MCP client at `http://127.0.0.1:4318/mcp` (or your Hub's private HTTPS URL) to expose two read-only tools:

- `usage_summary` — aggregated usage by `project`, `machine`, `model`, `harness`, or `session`
- `budget_status` — current `allow` / `warn` / `block` decisions and pause state

### 5. Optional: Native OpenTelemetry (OTLP/HTTP) Ingestion

Tools that emit OpenTelemetry JSON over HTTP can export directly to the Hub's OTLP endpoints (`POST /v1/logs` and `POST /v1/metrics`):

```bash
export OTEL_EXPORTER_OTLP_PROTOCOL="http/json"
export OTEL_EXPORTER_OTLP_ENDPOINT="https://hub.internal.example"
export OTEL_EXPORTER_OTLP_HEADERS="Authorization=Bearer qw_..."
```

Log bodies and prompt/response attributes are ignored; only token counters, model IDs, and aliased/hashed metadata are stored.

---

## Optional: Reverse Proxy Mode (Hard API-Key Caps)

For headless or automated API workloads where you want **hard pre-flight caps** (HTTP `429` before requests reach the upstream provider), run the built-in OpenAI- and Anthropic-compatible reverse proxy:

```bash
# Block any individual API key once it reaches $10/day est. (plus policy.yaml budgets)
quotawarden proxy start --host 127.0.0.1 --port 4319 --key-daily-limit 10
```

- Point your SDKs at `http://127.0.0.1:4319/v1` (OpenAI `chat/completions` & `responses`) or `http://127.0.0.1:4319` (Anthropic `/v1/messages`).
- Supports both JSON and SSE streaming pass-through without storing raw API keys or prompt/response bodies.
- `--key-daily-limit` tracks spend per SHA-256-hashed API key (`key-<hash>`) in your local `usage.sqlite` (or shared `/data` volume when run alongside the Hub in Docker).
- Keep the proxy bound to `127.0.0.1` or a trusted private network (it forwards whatever API key the caller sends and has no separate proxy auth layer).

---

## Configuration: `policy.yaml`

`~/.quotawarden/policy.yaml` (created by `quotawarden init`, or located under `$QUOTAWARDEN_HOME`) controls two things:

1. **Privacy & aliasing (`privacy`):** How hostnames, project directories, and git branches are named or hashed before being stored or sent to a Hub.
2. **Budget & enforcement rules (`budgets`):** Spending or token limits, warning/blocking thresholds, optional scopes, and which enforcement hooks act when a limit is crossed.

In **single-machine mode**, the CLI reads your local `policy.yaml` for both privacy and budgets. In **multi-machine mode**, each collector uses its local `policy.yaml` `privacy` section to alias/hash metadata *before* events leave the machine, while the **Hub** evaluates cluster-wide `budgets` from its own `policy.yaml`.

> **Reloading changes:** CLI commands (`spend`, `sync`, `budget status`) read `policy.yaml` fresh on every run. A long-running **Hub**, **Collector**, or **Proxy** loads `policy.yaml` at startup, so restart the service/container after editing it.

### Field reference

- `privacy.mode`: `strict` (default — SHA-256 hashes any unmapped machine, project, or branch) or `raw` (stores raw names).
- `privacy.hashBranches`: `true` (default) hashes unmapped git branch names even if other identifiers are aliased.
- `privacy.salt`: optional secret salt mixed into SHA-256 hashes to prevent offline dictionary guessing of low-entropy hostnames/paths.
- `privacy.machines` / `privacy.projects`: human-readable aliases that replace raw hostnames or directory paths (projects use longest-prefix matching, so `/home/you/work/acme` also matches subdirectories).
- `budgets[].window`: `day` (current calendar day), `week` (current ISO week starting Monday), or `session` (single agent session).
- `budgets[].unit`: `usd` (API-equivalent USD estimate) or `tokens` (raw token count — useful for flat-rate subscriptions).
- `budgets[].limit`: threshold in the chosen `unit`.
- `budgets[].on`: set `warn` (e.g. `0.8` = 80%), `block` (e.g. `1.0` = 100%), or both (at least one is required).
- `budgets[].scope` *(optional)*: limit a rule to a specific aliased `machine`, `project`, `harness`, `model`, or time-of-day `hours` window (supports overnight wrap like `"22:00-07:00"`).
- `budgets[].enforce`: list of enforcers that block when the rule enters `block` (currently `[claude-code-hook]`).

### Example (`~/.quotawarden/policy.yaml`)

```yaml
version: 1
currency: USD

privacy:
  mode: strict
  hashBranches: true
  salt: "" # optional: set a random string to harden pseudonymization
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

Validate and dry-run any policy file against your stored usage history without affecting active hooks:

```bash
quotawarden budget test --policy ~/.quotawarden/policy.yaml
```

Custom or updated model price tables can be dropped into `~/.quotawarden/prices/*.json` and validated with `quotawarden prices check`.

---

## Maintenance & Removal

```bash
# Roll raw events older than 90 days into compact daily rollups (totals are preserved)
quotawarden maintenance compact --retention-days 90

# Export or restore a portable JSON backup of events and daily rollups
quotawarden maintenance backup --out quotawarden-backup.json
quotawarden maintenance restore --in quotawarden-backup.json

# Remove QuotaWarden cleanly
quotawarden hook uninstall
rm -rf ~/.quotawarden ~/.config/quotawarden
```

---

## Environment Variables & Global Flags

| Flag / Env Var | Default | Purpose |
| --- | --- | --- |
| `--home <dir>` / `QUOTAWARDEN_HOME` | `~/.quotawarden` | Directory for `usage.sqlite`, `policy.yaml`, `budget-state.json`, and custom `prices/`. |
| `QUOTAWARDEN_DISABLE` | *(unset)* | Set to `1` or `true` to immediately fail open (bypasses hooks and proxy caps). |
| `QUOTAWARDEN_MAX_STALE_MINUTES` | `60` | Fail-open threshold for stale `budget-state.json` snapshots (`0` disables staleness fail-open). |
| `QUOTAWARDEN_HUB_URL` | *(unset)* | Default `--hub` URL for `collector run` and `collector service`. |
| `QUOTAWARDEN_TOKEN` | *(unset)* | Collector Bearer token sent to the Hub (`Authorization: Bearer ...`). |
| `QUOTAWARDEN_WEBHOOK_URL` | *(unset)* | Generic webhook URL for Hub budget alerts. |
| `QUOTAWARDEN_NTFY_URL` / `QUOTAWARDEN_NTFY_TOKEN` | *(unset)* | `ntfy` topic URL and optional Bearer token for Hub alerts. |
| `QUOTAWARDEN_TELEGRAM_BOT_TOKEN` / `QUOTAWARDEN_TELEGRAM_CHAT_ID` | *(unset)* | Telegram bot token and chat ID for Hub alerts. |

Note: `quotawarden sync` scans all four supported harnesses by default (`claude-code`, `codex`, `opencode`, `pi`). Passing `--source <dir>` without `--harness` scans `claude-code` in that directory; pass `--harness <name>` to target a specific adapter.

---

## Security Model & Risks

1. **Hub network exposure and authentication (important):**
   - The Hub serves **plain HTTP** with no built-in TLS and binds to `127.0.0.1:4318` by default.
   - **Until you create at least one collector token (`quotawarden hub token create`), `/v1/ingest` and OTLP endpoints accept writes from anyone who can reach the port.** Once any token exists, ingestion fails closed (`401`) without a valid Bearer token (even if all tokens are later revoked).
   - **Read endpoints (`GET /`, `/v1/usage/summary`, `/v1/usage/export.csv`, `/v1/budget-state`, `POST /mcp`) and pause/resume controls (`POST /v1/control/pause`, `/resume`) do not require authentication.** Anyone who can reach the Hub can view metrics or pause enforcement.
   - Always keep the Hub on `127.0.0.1` or behind a trusted private network (WireGuard, Tailscale, SSH tunnel) or an authenticated HTTPS reverse proxy. **Never expose the Hub or Reverse Proxy directly to the public internet.**
2. **Fail-open enforcement is a guardrail, not a security boundary:**
   - Claude Code hooks intentionally **fail open** on missing/corrupt/stale snapshots, errors, `quotawarden pause`, or `QUOTAWARDEN_DISABLE=1` so a broken sync never blocks your work.
   - Because any local process can bypass the hook via environment variables or pausing, QuotaWarden is a stop-loss against *accidental* runaway loops — not an adversarial access control against untrusted code or hostile users.
3. **Metadata pseudonymization:**
   - Unsalted SHA-256 hashes of low-entropy strings (like short hostnames or common repo paths) are **pseudonymization**, not cryptographic anonymization — someone who can guess candidate names could test hashes offline. Set `privacy.salt` in `policy.yaml` if you want keyed hashing, or use explicit `privacy.machines` / `privacy.projects` aliases.
4. **Local file permissions & settings edits:**
   - Protect `~/.quotawarden` (`chmod 700 ~/.quotawarden`) and any collector env file (`chmod 600 ~/.config/quotawarden/collector.env`) on shared multi-user machines.
   - `quotawarden hook install` modifies `~/.claude/settings.json` (preserving existing settings and hooks); `quotawarden hook uninstall` removes only QuotaWarden's entries.
5. **Undocumented local log formats:**
   - Coding agent CLI log formats are not public APIs and can change across releases. Malformed lines are skipped safely, and adapters are tested against versioned fixtures, but an upstream format change may require an adapter update.

---

## Stability & Semver

See [docs/stability.md](./docs/stability.md) for the frozen `v1` schema, adapter, and HTTP API contracts (`schemaVersion: 1`, `version: 1`, `/v1/*`). While package releases are in `0.x`, these data/API schemas already follow the `v1` compatibility rules documented there.

## Development

```bash
pnpm install
pnpm build
pnpm check   # format:check + lint + typecheck + test
```

## License

Apache-2.0
