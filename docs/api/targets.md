# Target credentials and revisions

The generic configuration object in [OpenAPI](../openapi.yaml) is provider-specific. Use the provider's server address, not a device or topic URL.

| Kind | Configuration |
| --- | --- |
| Bark | `server_base_url`, `device_key` |
| ntfy | `server_base_url`, `topic`, optional `access_token` |
| Gotify | `server_base_url`, `app_token` |

Bark appends `/push` and Gotify appends `/message`. ntfy receives JSON at the configured address itself. Its topic is separate. A device key in a Bark path or a trailing topic in an ntfy URL can reach the wrong endpoint even when the provider responds successfully. These paths are rejected even when percent-encoded. See [field checks](../../worker/src/target-config.ts) and [outbound policy](../security.md#outbound-destinations).

An ntfy topic must be 1–64 ASCII letters, digits, `_` or `-`. For `422 validation_error`, inspect the field code: fix the URL (`value_error`), remove the topic or key from its path (`contains_topic`, `contains_device_key`), shorten the topic (`string_too_long`), or check DNS policy (`destination_blocked`).

New MQTT targets, IP literals and non-default ports give `422 unsupported_target`. A destination listed with `delivery_error: "unsupported_target"` cannot receive a new receipt. Existing jobs for it fail without sending or rerouting. If a saved Bark URL contains its device key, the response omits the URL too. Repair an invalid Bark, ntfy or Gotify address by replacing the configuration on the original ID with an explicit credential choice. This preserves the link to any [failed deliveries](deliveries.md#manual-retry).

## Replacing or disabling a target

Responses omit secrets. Omit a secret to preserve it only for the same provider and effective publish address. A scheme, host or effective path change requires explicit credentials; equivalent URL spellings do not. When replacing a Bark target, keep both the saved and replacement device keys out of the server URL. For ntfy, only `"access_token": ""` explicitly selects no authentication. A null or whitespace-only token gives `422 validation_error` and cannot clear a saved token. Changing provider requires the new configuration and is blocked while any delivery is not sent, including a terminal failure.

Use the revision read from the target. A successful replacement increments it. Changing availability alone increments it only if the flag changes and leaves the other fields intact. On `409 target_changed`, reload and reconcile rather than just changing the revision. A missing target gives `target_not_found`.

Disabling requires no DNS lookup; enabling validates the stored destination. Disabling does not cancel accepted work or remove references. A matching rule can therefore reject an entire new receipt, and an unmatched message needs an enabled default.

## Deleting a target

Use `DELETE /api/targets/{target_id}?revision=3` with the revision you reviewed. If that target changed, the Worker returns `409 target_changed` without deleting it. An empty, repeated or invalid revision gives `400 invalid_target_revision`. Omitting `revision` skips the version check.

Deletion is blocked by any rule reference, including a disabled rule (`409 target_referenced_by_routing`), or by a pending, sending or retrying job (`409 target_has_unfinished_deliveries`). After deletion, historical deliveries retain their recorded name, kind and results but lose the target ID. Failed jobs for a deleted target cannot be retried.
