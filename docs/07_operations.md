# Operations

## Local startup

Follow [Run locally](../README.md#run-locally) for installation, D1 migrations and startup.

The [Worker configuration](../worker/cloudflare.config.ts) uses a synthetic D1 ID. Keep `--local` on migration and inspection commands, and leave remote bindings disabled. Local dev and CLI commands share the default state directory under `worker/.cloudflare/state/`. Tests use separate disposable bindings.

`corepack pnpm@10.30.1 --dir worker build` writes the Worker and assets to `worker/.cloudflare/output/v1/`.

## Credentials

Pass local test values as environment variables to the dev process, or use a private `worker/.dev.vars` file (mode `0600`); see the [blank example](../worker/.dev.vars.example). Generate a different value for each binding with `node -p 'require("node:crypto").randomBytes(32).toString("base64url")'`.

- `HERALD_ADMIN_TOKEN`: dashboard and management API.
- `HERALD_INGEST_TOKEN`: receive-only access. Both tokens must differ and be at least 32 characters.
- `HERALD_ENCRYPTION_KEY`: a random 32-byte key encoded as unpadded base64url. Preserve it while the database contains targets and when retaining copies of that database.

Keep real credentials out of Git and logs. A hosted database restore does not restore Worker secret bindings.

For `503 auth_not_configured`, check both Worker token bindings before replacing credentials on the client. The public scheduler health check does not verify bearer authentication.

## Routing configuration

Edit rules in Targets or through the revisioned [management API](04_api_spec.md#routing-configuration). On `409 routing_changed`, reload and reconcile before saving. Inspect accepted work before editing destination settings: retries preserve the selected target, but each claim reads that target's current configuration.

## Delivery and recovery

The configured Cron schedule runs a scan once per minute UTC in a deployed Worker. The local development server does not run Cron Triggers: trigger the scheduled handler explicitly for each scan, including each retry, and before checking health on an empty database (use the actual server port):

```sh
curl 'http://127.0.0.1:5173/cdn-cgi/local/scheduled?format=json'
curl --fail-with-body 'http://127.0.0.1:5173/health'
```

A successful scan records a heartbeat even with no deliveries. `/health` returns `503` when D1 is unavailable, or reports a connected database with a missing or stale scheduler heartbeat. When the scheduler is healthy, check the due count and delivery details separately: scheduler health does not prove a provider accepted a message.

A result-write failure stops further claims in that scan. Outstanding leases can be recovered after expiry; an unknown commit result is resolved from the durable state, not assumed to be a rollback. A provider might accept an attempt before its result is recorded. Keep a stable idempotency key when retrying a receipt; provider effects may still repeat.

Fix a target before manually requeuing its failed deliveries, singly or in a [batch](04_api_spec.md#manual-retry). To retire a target, disable it for new receipts and remove all rule references, including disabled ones. Deletion requires that no deliveries be queued, sending, or waiting to retry; terminal failures remain visible but cannot be requeued after deletion. Manual cleanup removes a message and its decision and jobs only if every delivery is `sent` and the most recent completion is older than the retention window. The current policy is defined in [delivery-policy.ts](../worker/src/delivery-policy.ts).

## Backup and restore

Protect any D1 export or copy as application data. Keep the matching target-encryption key separately. For any future hosted recovery, verify the [D1 Time Travel](https://developers.cloudflare.com/d1/reference/time-travel/) retention window and rehearse recovery on an explicitly authorized isolated target before applying it anywhere else.

A Worker version rollback does not roll back D1. Restoring D1 to an older point can remove later receipts or replay deliveries that were already accepted by providers. Confirm the database, restore point, and matching key; coordinate receipt writers and scheduled dispatch before the approved restore. Verify schema compatibility, readable targets, receipt history, and lease recovery before resuming delivery. Do not overwrite or import a previous release's runtime data as part of local setup.

## Schema upgrades

Apply numbered [migrations](../worker/migrations/) in order; do not rewrite an applied migration. Use the same local-only migration command as at startup. For a hosted change, the target database, credentials, migration, compatibility, and recovery procedure require separate approval and validation.

## Validation

With both lockfiles installed, run:

```sh
node scripts/sync_version.mjs --check
node scripts/sync_openapi.mjs --check
corepack pnpm@10.30.1 --dir frontend lint
corepack pnpm@10.30.1 --dir frontend typecheck
corepack pnpm@10.30.1 --dir worker build
corepack pnpm@10.30.1 --dir worker test
corepack pnpm@10.30.1 --dir worker test:browser
```

Worker tests need `openssl` for temporary certificates. Browser acceptance uses the built artifacts and an installed Chromium-based browser; set `HERALD_BROWSER_EXECUTABLE` to its binary if there is no suitable default. Tests intercept DNS and provider traffic. Local evidence does not establish hosted D1 concurrency or unknown-commit behavior, real Cron timing, or production DNS/TLS and recovery.
