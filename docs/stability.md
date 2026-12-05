# QuotaWarden v1 Stability Contract

This document defines the versioned schemas, APIs, and compatibility guarantees for QuotaWarden's `v1` contracts (which apply even while CLI package releases are in `0.x`).

## Versioned Contracts

| Contract | Current Version | Source | Breaking Change Policy |
| --- | --- | --- | --- |
| `UsageEvent` schema | `schemaVersion: 1` | `packages/core/src/schema.ts` | Additive optional fields only within v1; removing or changing semantics requires `schemaVersion: 2`. |
| `BudgetStateSnapshot` schema | `schemaVersion: 1` | `packages/core/src/schema.ts` | Additive fields only within v1; hooks must always fail open on unrecognized versions. |
| `BudgetPolicy` YAML schema | `version: 1` | `packages/core/src/budget.ts` | Additive optional keys only within v1; breaking policy syntax increments `version: 2`. |
| `PriceTable` JSON schema | `schemaVersion: 1` | `packages/core/src/pricing.ts` | Additive fields only within v1; every model entry must include `sourceUrl` and `asOf`. |
| `HarnessAdapter` interface | `v1` | `packages/core/src/adapter.ts` | `id`, `displayName`, `discover()`, and `parseContent()` signatures remain backward-compatible across `1.x`. |
| Hub HTTP API & MCP | `/v1/*` | `packages/hub/src/index.ts` | `/v1/ingest`, `/v1/budget-state`, `/v1/usage/summary`, `/v1/usage/export.csv`, `/v1/logs`, `/v1/metrics`, and `/mcp` (`usage_summary`, `budget_status`) follow semver. |

## Privacy & Redaction Invariants (Non-Negotiable)

1. `UsageEventSchema` uses strict validation (`.strict()`). Prompt text, response text, tool outputs, and raw API keys must never enter a `UsageEvent`, SQLite table, backup file, or Hub payload.
2. Every harness adapter in `packages/harnesses/*` must pass `@quotawarden/harness-testkit` with synthetic fixtures containing canary secret strings proving zero leakage and deterministic idempotency.

## Deprecation Policy

- Any field or CLI flag slated for removal is deprecated for at least two minor releases with a clear warning before removal in the next major version.
- Upstream harness log formats are undocumented and outside QuotaWarden's control. When an upstream CLI changes its log format, adapter fixes ship as patch or minor releases with new versioned fixtures under `packages/harnesses/<name>/fixtures/`.
