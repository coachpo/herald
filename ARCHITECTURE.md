# Herald architecture

## Request boundaries

The [dashboard](frontend/README.md) and HTTP API share the [Worker](worker/README.md) origin. Static Assets handles the dashboard; API and health requests reach the Worker before SPA fallback. The dashboard uses the management credential. External senders have a separate ingest-only credential. [Access and privacy](docs/security.md)

## Receipt and routing

Both send routes enter one [receipt operation](worker/src/store.ts). It checks for an existing idempotency key before choosing destinations. A new receipt must have a complete, available target set. D1 commits the message, its [routing decision](docs/glossary.md) and every selected job together. The write checks the configuration epoch; a stale selection must be reevaluated, not partly committed. This also applies when a selection appears invalid.

## Delivery and recovery

The [scheduled handler](worker/src/delivery-runner.ts) recovers expired leases and claims due jobs under a shared concurrency limit. Claims consume an attempt before network I/O. The original targets are fixed, but each claim reads their current configuration. Routing changes and disabling a target affect new receipts, not an accepted delivery.

DNS checks and provider calls run outside D1 writes. Only the current unexpired lease can commit a result. A failed result write stops new claims in that scan. A later scan can recover the work, so an accepted provider request may be repeated even though the receipt was idempotent.

## Contracts and operations

- [HTTP API and delivery semantics](docs/api.md) · [Terminology](docs/glossary.md)
- [Dashboard behavior and design](docs/dashboard-design.md) · [Browser acceptance](docs/dashboard-e2e.md)
- [Operations and recovery](docs/operations.md) · [Decision: receipt ledger](docs/adr/0001-receipt-ledger.md)
