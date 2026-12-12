# Repository guide

| Path | Owns |
| --- | --- |
| `worker/cloudflare.config.ts`, `worker/vite.config.ts` | Synthetic local D1 binding, Cron schedule, and same-origin assets |
| `worker/src/api.ts`, `models.ts`, `openapi.ts` | HTTP contract and offline OpenAPI generation |
| `worker/src/store.ts`, `routing.ts` | Durable receipts, target management, and pure rule matching |
| `worker/src/message-history.ts` | Bounded history summaries, cursor boundaries, and detail reads |
| `worker/src/delivery-store.ts`, `delivery-runner.ts`, `delivery-policy.ts` | D1 leases, retry and cleanup, scheduled dispatch, and health |
| `worker/src/security.ts`, `target-config.ts`, `providers/` | Authentication, encrypted targets, and outbound safety |
| `worker/migrations/`, `worker/tests/` | D1 schema and local workerd/browser verification |
| `worker/index.html`, `worker/dashboard.ts`, `frontend/src/` | The single React dashboard entry and same-origin client |
| `scripts/sync_version.mjs`, `scripts/sync_openapi.mjs` | Package-version and generated-schema alignment |
| `.github/workflows/ci.yml` | Validation only: versions, generated schema, lint, type checks, builds, and tests |

## Development principles

Keep routing pure. Receipt writes and configuration mutations use D1 batches and a configuration epoch to fence stale selections. That epoch is separate from the per-target revision used to reject stale edits. No DNS or provider calls run inside a storage transaction. Subsequent attempts use the original target's latest configuration rather than rerouting; a deleted target leaves only its delivery history.

`VERSION` owns the Worker and frontend package versions. The [Worker API schema](openapi.yaml) is generated offline from its route and validation definitions. The Worker builds its dashboard into `worker/.cloudflare/output/v1/`. It does not depend on a prebuilt dashboard or a separate development proxy.

Follow [Operations](07_operations.md) for executable local commands and [Architecture](02_architecture.md) for the durability and delivery contract.
