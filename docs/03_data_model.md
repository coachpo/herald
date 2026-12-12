# Data model

The [D1 migrations](../worker/migrations/) define the schema. They initialize an empty D1 database and advance existing Worker databases in order. The initial routing configuration is revision `0` with no rules. They do not import data from older runtimes. See [Operations](07_operations.md) for migration and recovery.

| Record | Purpose |
| --- | --- |
| `messages` | Full message, receipt time, optional unique idempotency key, and normalized request fingerprint |
| `routing_decisions` | Recorded selection mode, rule revision, and matched rule IDs, stored separately from message content |
| `deliveries` | One job per selected target, with its receipt-time name and kind, status, lease, attempts, and sanitized failure code |
| `targets`, `target_config_key` | Target configuration encrypted at rest, per-target edit revision, and the fingerprint used to check the matching key |
| `routing_config` | Complete ordered rules with the public revision and a separate internal configuration epoch |
| `delivery_scan_state` | Timestamp of the most recent successful scan, including empty scans |

A receipt commits the message, decision, and all selected jobs together. The saved target set is authoritative for delivery and retry. A routing decision preserves matched rule order, but does not copy the rules or target configurations. A replay uses the original message record while it exists. Message history lists only previews and counts; details expose full content and the recorded decision without exposing fingerprints or lease internals.

Delivery states are `pending`, `sending`, `retry`, `sent`, and `failed`. Only the holder of a current, unexpired lease can finish a `sending` job. If it expires, the job is recoverable within its remaining attempt budget. Manual retry only reopens `failed` jobs with an existing target and resets the cycle count, not the lifetime attempt count. Successful deliveries do not retry when another target fails.

A target cannot be deleted while it has `pending`, `sending`, or `retry` deliveries or is referenced by any rule, including a disabled rule. After an allowed deletion, delivery history retains status, attempt counts, failure code, and the name and kind recorded at receipt, but has a null target ID. Manual cleanup removes a message and its decision and jobs only if every delivery is `sent` and the most recent completion is older than the retention window. Failed work is retained even after target deletion.
