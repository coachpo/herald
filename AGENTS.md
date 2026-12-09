# AGENTS.md

Herald is a single-user Cloudflare Worker with a React dashboard, D1 receipt storage, and scheduled HTTP delivery. Read the [repository guide](docs/09_repo_structure.md) and relevant subtree instructions before editing.

## Shared constraints

- Both send APIs use the same receipt operation. Commit the message, recorded routing decision, and all selected deliveries before returning success. Preserve idempotency conflicts and the configuration epoch fence.
- Do not perform network I/O in D1 transactions. Preserve global lease capacity, expiry and token checks, failed-only manual retry, and retention of unsuccessful or unfinished work. Delivery is at least once.
- Keep management and ingest tokens separate, hash before constant-time comparison, encrypt target configurations, and never log or commit secrets. Keep the management token out of localStorage and render message content as text.
- Preserve outbound destination and DNS checks, TLS validation, and no redirect following. DNS preflight does not pin the connection address.
- Do not add `as any`, `@ts-ignore`, or `@ts-expect-error`.
- `VERSION` owns both Node package versions. Do not hand-edit `docs/openapi.yaml`; generate it with `node scripts/sync_openapi.mjs`. Run both Node `--check` commands when validating.
- Only a synthetic local D1 binding is configured. Keep `--local` on CLI data commands and use disposable fixtures. Do not use real account credentials, change remote resources, or touch existing runtime data or backups without the required user authorization. See [Operations](docs/07_operations.md) for recovery boundaries.

Use the supplied checkout, not a new worktree unless requested. For build, validation, and local startup commands see [Operations](docs/07_operations.md). Documentation-only edits need source/link review and `git diff --check`, not unrelated suites.
