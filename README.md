# QuotaWarden

Self-hosted AI coding agent spend tracker and **fail-open quota guard**.

QuotaWarden parses local harness usage logs (starting with Claude Code), tracks token usage and API-equivalent USD estimates in local SQLite, aliases/hashes sensitive host, project, and branch names by default, and can stop runaway agent loops via fast fail-open hooks.

## Why QuotaWarden

- **Stop-loss enforcement, not just a chart:** Supports daily, weekly, and per-session budgets in **estimated USD** or **raw tokens**, enforced via Claude Code `UserPromptSubmit` and `PreToolUse` hooks.
- **Always fails open:** Hooks read a tiny atomic local `budget-state.json` snapshot (<20ms) and fail open on any error, missing file, stale snapshot, or override (`quotawarden pause` / `QUOTAWARDEN_DISABLE=1`).
- **Privacy by default:** Strict schema validation rejects prompt or response content; unmapped hostnames, project paths, and git branches are SHA-256 hashed locally.
- **Honest accounting:** Deduplicates Claude Code's multi-block and streaming JSONL entries, preserves granular prompt-cache token tiers (`cacheRead`, `cacheWrite5m`, `cacheWrite1h`), labels all costs as API-equivalent estimates, and keeps missing metadata in an explicit `unattributed` bucket.
- **Zero native dependencies:** Runs on Node.js `>=22.5` using built-in `node:sqlite` (no `node-gyp` build toolchain required).

## Quickstart

```bash
# 1. Create a starter policy at ~/.quotawarden/policy.yaml
npx quotawarden init

# 2. Scan local Claude Code logs and view today's usage
npx quotawarden spend today --by project
npx quotawarden spend week --by model

# 3. Check budget status
npx quotawarden budget status

# 4. Install fail-open Claude Code hooks (UserPromptSubmit + PreToolUse)
npx quotawarden hook install

# 5. Temporarily pause or resume enforcement anytime
npx quotawarden pause --for 1h --reason "deploying hotfix"
npx quotawarden resume
```

Or run from source in this repo:

```bash
pnpm install
pnpm build
pnpm cli --help
```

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
