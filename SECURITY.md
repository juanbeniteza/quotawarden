# Security Policy

## Supported Versions

Security fixes are applied to the latest `0.x` release on `main`.

| Version | Supported |
| --- | --- |
| Latest `0.x` | Yes |
| Older `0.x` | No |

## Reporting a Vulnerability

Please **do not** open a public GitHub issue for security vulnerabilities.

Instead, report vulnerabilities privately via GitHub Security Advisories:

- https://github.com/juanbeniteza/quotawarden/security/advisories/new

Include reproduction steps, affected component/version, and impact if known. Maintainer response is best-effort, typically within 3 business days.

## Scope

### In Scope
- Leakage of prompt text, response text, tool outputs, or raw API keys into `UsageEvent` records, SQLite tables, CSV exports, backups, or Hub payloads.
- Bypass of collector Bearer token authentication on `/v1/ingest` or OTLP endpoints once at least one token has been created.
- Command injection, arbitrary file overwrite, or path traversal in CLI commands, `install.sh`, or Claude Code hook installation/execution.
- Denial of service or malformed-input crashes in the Hub, OTLP receiver, or reverse proxy.

### Out of Scope (Documented Design Trade-Offs)
See [Security Model & Risks](./README.md#security-model--risks) for full deployment guidance. The following behaviors are intentional and not treated as vulnerabilities:

- **Fail-open hooks:** Local Claude Code hooks intentionally fail open on errors, staleness, `quotawarden pause`, or `QUOTAWARDEN_DISABLE=1`. QuotaWarden is a stop-loss guardrail against accidental loops, not an adversarial access-control boundary.
- **Publicly exposed Hub or Reverse Proxy:** Both serve plain HTTP without built-in TLS, and Hub read/pause endpoints are unauthenticated by design. They must only be run on `127.0.0.1`, a trusted private network, or behind an authenticated HTTPS reverse proxy.
- **Unauthenticated Hub ingest before token creation:** Ingest/OTLP endpoints remain open until you create your first collector token (`quotawarden hub token create`).
- **Offline guessing of unsalted hashes:** Default SHA-256 hashing without `privacy.salt` is pseudonymization; configure `privacy.salt` or explicit aliases if dictionary resistance is required.
