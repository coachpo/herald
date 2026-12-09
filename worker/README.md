# Herald Worker

This Cloudflare Worker serves the same-origin React dashboard and HTTP API. D1 stores receipts and delivery state; a once-per-minute Cron Trigger scans pending deliveries.

Use [Operations](../docs/07_operations.md) for local install, synthetic D1 migration, credentials, startup, and a manual Cron smoke check. The checked-in binding is local-only, and [Vite](vite.config.ts) disables remote bindings. The Worker build emits its bundle and dashboard under `.cloudflare/output/v1/`.

## Verification

Run the [local validation commands](../docs/07_operations.md#validation). The Worker tests create disposable D1 databases, intercept DNS/provider requests, and use temporary TLS certificates. Browser acceptance uses the actual build output and a Chromium-based browser (set `HERALD_BROWSER_EXECUTABLE` to override the default).

## Contracts

- [API](../docs/04_api_spec.md) and [generated OpenAPI](../docs/openapi.yaml): ingestion, management, and two-stage history reads.
- [Architecture](../docs/02_architecture.md): durable receipt, configuration consistency, leases, and retries.
- [Security](../docs/06_security_privacy.md): credential handling, target policy, and DNS/TLS checks.

Generate the repository OpenAPI document offline from the root with `node scripts/sync_openapi.mjs`. Use `--check` to detect drift without changing the file.
