# Architecture

Herald is a single-user TypeScript Worker. Cloudflare Static Assets serve the React dashboard on the same origin as the HTTP API. D1 is the durable store for configuration, messages, routing decisions, and delivery jobs. A scheduled Worker handler scans D1 for due work; there is no separate delivery process.

```text
Sender    -- ingest token --> POST /api/ingest   --+
                                                   +--> D1 message + decision + deliveries
Dashboard -- admin token  --> POST /api/messages --+          |
                                                          scheduled scan
                                                               |
                                                       Bark / ntfy / Gotify
```

## Receipt and routing

Both send routes use the same receipt operation. It checks an existing idempotency key before choosing destinations. A new receipt reads a consistent routing/target configuration and uses explicit targets, the union of matching rules, or defaults only if no rule matches. A missing, disabled, or unsupported selected target rejects the whole receipt; Herald does not store a subset or try a different target.

The D1 write batch checks that the configuration snapshot is still current, resolves concurrent idempotency claims, and atomically writes the message, its routing decision, and all selected deliveries. A changed snapshot is reevaluated before a new receipt can commit. `201` means the batch committed, not that a provider accepted the message. A matching idempotency replay returns the original receipt without rerouting. If a timeout leaves the commit result unknown, retry the same request with the same key rather than assuming it rolled back.

Rules, defaults, and target enablement affect new receipts. Later attempts use the delivery's recorded target and that target's configuration as of claim time. Neither recovery nor retry recalculates the target set. The stored routing decision explains the selection; it is not a copy of the old configuration. See the [API contract](04_api_spec.md#routing-configuration).

## Delivery and recovery

A scheduled scan recovers expired leases and claims due deliveries up to the global concurrency limit. Claims increment attempt counts before network I/O. DNS checks and provider requests run outside D1 writes. A scan can record a result only while it still holds the unexpired lease; a result-write failure stops further claims in that scan. A future scan can recover unfinished work after lease expiry.

Lease recovery and the `/health` due count use separate indexes for queued deliveries and active leases, without scanning terminal delivery history.

Delivery is **at least once**. A provider can accept a request before Herald records the result; later recovery can send it again. Receipt idempotency does not cover provider effects. Automatic retries use bounded backoff for retryable failures. Manual retry, for one delivery or an explicit batch, only requeues failed jobs whose target still exists. The retry endpoint does not send; a scheduled scan can claim the requeued jobs. Manual cleanup removes only fully delivered history past retention and ends the lifetime of those messages' idempotency keys. See [Data model](03_data_model.md) and [Operations](07_operations.md).
