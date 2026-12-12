# Retry and delivery failures

A delayed `retry` is still active: a scan can claim it after [bounded backoff](../../worker/src/delivery-policy.ts). A terminal `failed` job requires intervention.

## Manual retry

Requeue only a failed job whose original target still exists. Individual retries return the updated record. Unknown IDs give `delivery_not_found`; jobs in other states give `only_failed_deliveries_can_retry`; deletion of the target gives `target_unavailable`.

A batch can return 200 even if every job was skipped. Check each distinct ID's outcome in first-occurrence order. Skipped entries use the same reasons as individual retries. The [request model](../openapi.yaml) sets the batch limit.

Requeueing resets the cycle count, not total attempts or the last error. A scan, not the retry response, performs the next attempt. It keeps the original target selection; the next claim reads the current credentials and destination.

## Failure codes

A delivery's `last_error` holds the code of its most recent failure and becomes null after a successful attempt. A manual retry keeps the previous code until the next attempt finishes.

| `last_error` | Meaning |
| --- | --- |
| `http_<status>` | The provider answered with a non-`2xx` status that does not map to a more specific failure code. Redirects are not followed, so a `3xx` status also fails. |
| `timeout` | The DNS check or provider request did not finish within the attempt's time limit. |
| `transport_error` | The connection or TLS handshake failed. |
| `destination_blocked` | An A or AAAA lookup failed or returned any non-public address, or neither lookup returned an address; nothing was sent. |
| `unsupported_target` | The saved target is outside the supported destination policy; it fails without sending or rerouting. |
| `payload_too_large` | The Bark or ntfy notification exceeded a known size limit and failed without automatic retry. |
| `target_unavailable` | The target's saved configuration was unavailable at claim time. |
| `interrupted` | A lease expired before the attempt's result was recorded. The provider may have accepted it. |
| `attempts_exhausted` | A queued job already reached the attempt limit, so it became `failed` without another attempt. |
