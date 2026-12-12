# Operating Herald

> **读取时机**：修改运行绑定、迁移、调度、恢复流程或准备托管前
> **适用路径**：`worker/cloudflare.config.ts`、`worker/vite.config.ts`、`worker/migrations/**`、`worker/src/delivery-*.ts`、`worker/.dev.vars.example`

## Local startup

Follow [Run locally](../README.md#run-locally). The [Worker config](../worker/cloudflare.config.ts) uses a synthetic D1 ID. Keep `--local` on migration and inspection commands, and leave [remote bindings](../worker/vite.config.ts) disabled. Development and CLI commands share local state; browser and Worker tests create separate databases.

## Credentials

Pass local test values as environment variables to the dev process, or use a private `worker/.dev.vars` file (mode `0600`); see the [blank example](../worker/.dev.vars.example). Generate a different value for each binding with `node -p 'require("node:crypto").randomBytes(32).toString("base64url")'`.

- `HERALD_ADMIN_TOKEN`: dashboard and management API.
- `HERALD_INGEST_TOKEN`: receive-only access. Both tokens must differ and be at least 32 characters.
- `HERALD_ENCRYPTION_KEY`: a random 32-byte key encoded as unpadded base64url. Preserve it while the database contains targets and when retaining copies of that database.

Keep real credentials out of Git and logs. A hosted database restore does not restore Worker secret bindings. On `503 auth_not_configured`, check both Worker tokens before replacing a client credential.

## Delivery and recovery

The [configured Cron Trigger](../worker/cloudflare.config.ts) schedules a scan each minute in a deployed Worker. In development, invoke the scheduled handler for each scan, including retries. On a new database invoke it before checking health. Substitute the server's actual port:

```sh
curl 'http://127.0.0.1:5173/cdn-cgi/local/scheduled?format=json'
curl --fail-with-body 'http://127.0.0.1:5173/health'
```

Use the [health response](api/health.md) to distinguish a database failure from an absent or stale scan. Check the due count and delivery details separately. A failed result write stops additional claims in that scan. An unknown commit outcome is not proof of rollback; check durable state. Wait for outstanding leases to expire; a provider may have accepted the attempt. For an uncertain receipt, [retry with the same key](api/receipts.md).

A [routing conflict](api/routing.md) requires reconciling the latest rules. Check accepted jobs before editing their destination: their next attempt reads the target's current configuration. Fix the destination before [requeueing failures](api/deliveries.md#manual-retry).

[Migration 0006](../worker/migrations/0006_revalidate_publish_paths.sql) invalidates cached path checks on existing Bark and ntfy targets. Review `GET /api/targets` for `unsupported_target` before relying on rules or defaults that use them. [Repair the original target](api/targets.md) rather than deleting it if a failed delivery still needs a retry. The migration does not rewrite encrypted configurations, receipt decisions or delivery history.

To retire a target, disable it for new receipts and remove all rule references, including disabled ones. Resolve active work before deletion. Terminal failures remain visible but cannot be requeued once the target is gone. Manual cleanup removes the message, decision and jobs only if every delivery was sent and the **latest** completion predates the [retention window](../worker/src/delivery-policy.ts).

## Hosted changes

The checked-in configuration is for local use. A hosted rollout needs an identified D1 database, matching secret bindings and a verified origin. Review schema compatibility, backups and recovery before applying the numbered [migrations](../worker/migrations/) in order. Never rewrite a migration applied in production. Deploy the dashboard and API together. Verify the served dashboard, authentication, D1 access and a completed scan independently; local browser tests do not establish hosted Cron timing or external delivery.

## Backup and restore

Protect any D1 export or copy as application data. Keep the matching target-encryption key separately. For any future hosted recovery, verify the [D1 Time Travel](https://developers.cloudflare.com/d1/reference/time-travel/) retention window and rehearse recovery on an explicitly authorized isolated target before applying it anywhere else.

A Worker version rollback does not roll back D1. Restoring D1 to an older point can remove later receipts or replay deliveries that were already accepted by providers. Confirm the database, restore point, and matching key; coordinate receipt writers and scheduled dispatch before the approved restore. Verify schema compatibility, readable targets, receipt history, and lease recovery before resuming delivery. Do not overwrite or import a previous release's runtime data as part of local setup.
