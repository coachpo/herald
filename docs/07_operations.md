# Operations

## Local startup

Use Node.js 24.22+ within the 24.x line and Corepack. Install both packages and apply all pending D1 migrations from the repository root:

```sh
corepack pnpm@10.30.1 --dir frontend install --frozen-lockfile
corepack pnpm@10.30.1 --dir worker install --frozen-lockfile
corepack pnpm@10.30.1 --dir worker exec cf d1 migrations apply 00000000-0000-4000-8000-000000000001 --local
```

The [Worker configuration](../worker/cloudflare.config.ts) uses a synthetic D1 ID. Keep `--local` on migration and inspection commands, and leave remote bindings disabled. Local dev and CLI commands share the default state directory under `worker/.cloudflare/state/`. Tests use separate disposable bindings.

After supplying local test credentials, run `corepack pnpm@10.30.1 --dir worker dev --host 127.0.0.1` and open the printed URL. The dashboard, management API, ingest API, and health check share one origin. `corepack pnpm@10.30.1 --dir worker build` writes the Worker and assets to `worker/.cloudflare/output/v1/`.

## Credentials

Pass local test values as environment variables to the dev process, or use a private `worker/.dev.vars` file (mode `0600`); see the [blank example](../worker/.dev.vars.example). Generate a different value for each binding with `node -p 'require("node:crypto").randomBytes(32).toString("base64url")'`.

- `HERALD_ADMIN_TOKEN`: dashboard and management API.
- `HERALD_INGEST_TOKEN`: receive-only access. Both tokens must differ and be at least 32 characters.
- `HERALD_ENCRYPTION_KEY`: a random 32-byte key encoded as unpadded base64url. Preserve it while the database contains targets and when retaining copies of that database.

Keep real credentials out of Git and logs. A hosted database restore does not restore Worker secret bindings; retain the corresponding encryption key separately in protected storage.

For `503 auth_not_configured`, check both Worker token bindings before replacing credentials on the client. The public scheduler health check does not verify bearer authentication.

## Routing configuration

Edit rules in Targets or through the revisioned [management API](04_api_spec.md#routing-configuration). On `409 routing_changed`, reload and reconcile before saving. Remove references from every rule, including disabled ones, before deleting a target. Inspect accepted work before editing destination settings: retries preserve the selected target, but each claim reads that target's current configuration.

## Delivery and recovery

The configured Cron schedule runs a scan once per minute UTC in a deployed Worker. The local development server does not run Cron Triggers: trigger the scheduled handler explicitly for each scan, including each retry, and before checking health on an empty database (use the actual server port):

```sh
curl 'http://127.0.0.1:5173/cdn-cgi/local/scheduled?format=json'
curl --fail-with-body 'http://127.0.0.1:5173/health'
```

A successful scan records a heartbeat even with no deliveries. `/health` returns `503` when D1 is unavailable, or reports a connected database with a missing or stale scheduler heartbeat. When the scheduler is healthy, check the due count and delivery details separately: scheduler health does not prove a provider accepted a message.

The dashboard reads `/health` without credentials. **Connection** shows the scheduler status, the last successful scan, and the due count; **Messages** warns while deliveries are due and the heartbeat is missing or stale.

A result-write failure stops further claims in that scan. Outstanding leases can be recovered after expiry; an unknown commit result is resolved from the durable state, not assumed to be a rollback. A provider might accept an attempt before its result is recorded. Keep a stable idempotency key when retrying a receipt; provider effects may still repeat.

Fix a target before manually requeuing its failed deliveries, singly or in a [batch](04_api_spec.md#manual-retry). To retire a target, disable it for new receipts and remove all rule references. Deletion requires that no deliveries be queued, sending, or waiting to retry; terminal failures remain visible but cannot be requeued after deletion. Cleanup is manual and only removes messages whose deliveries are all `sent` and past the retention threshold. The current policy is defined in [delivery-policy.ts](../worker/src/delivery-policy.ts).

## Backup and restore

Protect any D1 export or copy as application data. Keep the matching target-encryption key separately. For any future hosted recovery, verify the [D1 Time Travel](https://developers.cloudflare.com/d1/reference/time-travel/) retention window and rehearse recovery on an explicitly authorized isolated target before applying it anywhere else.

A Worker version rollback does not roll back D1. Restoring D1 to an older point can remove later receipts or replay deliveries that were already accepted by providers. Confirm the database, restore point, and matching key; coordinate receipt writers and scheduled dispatch before the approved restore. Verify schema compatibility, readable targets, receipt history, and lease recovery before resuming delivery. Do not overwrite or import a previous release's runtime data as part of local setup.

## Schema upgrades

Apply numbered [migrations](../worker/migrations/) in order; do not rewrite an applied migration. Use the same local-only migration command as at startup. For a hosted change, the target database, credentials, migration, compatibility, and recovery procedure require separate approval and validation. The repository has no production binding configured.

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
