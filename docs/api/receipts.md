# Receipts and idempotency

Both send routes share one key namespace. The request fingerprint uses the normalized message and explicit target choice. Reordering or repeating selected IDs is equivalent. Calculated destinations and routing revisions are not part of the fingerprint.

- A nonempty `target_ids` array selects only those targets. IDs are deduplicated and explicit selection bypasses rules and defaults.
- Omitting `target_ids` or passing `null` selects the union of all enabled matching rules' targets. Only zero matching rules trigger fallback to all enabled default targets.
- An empty selection, including explicit `[]`, returns `400 no_targets`. Any missing, disabled, or unsupported selected target returns `400 target_unavailable` for the whole request. Neither failure stores a partial receipt or causes a fallback.

A new receipt returns 201 only after the whole batch commits. The same key and normalized request return 200 with the original ID, even after routing changes. A different request with the same key gives `409 idempotency_conflict`. Omitting the key creates a new receipt. If a timeout leaves the commit uncertain, retry the same request with the same key. [Cleanup](health.md) ends that protection by removing the receipt.
