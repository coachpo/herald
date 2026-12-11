# API

The [generated OpenAPI document](openapi.yaml) defines paths, request fields, and response schemas. Authenticate with `Authorization: Bearer <token>`: the ingest token is accepted only by `POST /api/ingest`; the separate management token protects the other API routes. Missing or invalid tokens return `401 invalid_token` with a Bearer challenge. `GET /health` is public. Every `GET` route also answers `HEAD` with the same status, headers, and authentication, without a body, so HEAD-based uptime checks work. Unknown API paths return JSON `404`, not the dashboard; a known path with another method returns `405` with an `Allow` header.

## Receive a message

`POST /api/ingest` and `POST /api/messages` use the same durable receipt operation and idempotency namespace. JSON writes require `Content-Type: application/json` and are limited to 1 MiB. Message `body` must be nonempty; `title` defaults to empty and integer `priority` to 3 (range 1–5). For example:

```json
{
  "title": "Backup",
  "body": "Backup completed",
  "priority": 3,
  "target_ids": ["target-id"],
  "idempotency_key": "backup-job-123"
}
```

- A nonempty `target_ids` array selects only those targets. IDs are deduplicated and explicit selection bypasses rules and defaults.
- Omitting `target_ids` or passing `null` selects the union of all enabled matching rules' targets. Only zero matching rules trigger fallback to all enabled default targets.
- An empty selection, including explicit `[]`, returns `400 no_targets`. Any missing, disabled, or unsupported selected target returns `400 target_unavailable` for the whole request. Neither failure stores a partial receipt or causes a fallback.

A new accepted message returns `201` with its `message_id` and `duplicate: false`, only after the message, decision, and jobs commit. The same key and normalized request return `200` with the original ID and `duplicate: true`, even if targets or rules changed. A different request with the same key returns `409 idempotency_conflict`. Order and duplicates in explicit targets do not change the normalized request; calculated targets and rule revisions are not part of its fingerprint. Omitting the key creates a new message. Keep the same key and payload when recovering from a timeout with an unknown commit result. A receipt is not a provider acknowledgment.

## Management

`GET /api/session` verifies the management token without setting a session cookie. `GET /api/settings` exposes the ingest path and delivery policy, not secrets.

`GET /api/messages` returns title/body previews of at most 200 characters and counts by delivery state. It sorts by `(received_at, id)` descending, including when receipt times tie. Pass the previous page's opaque `next_cursor` as `before`, keeping the same filter; a null cursor is the end. `limit` defaults to 50 and accepts 1–100. Invalid limits or cursors return `400 invalid_page_size` or `400 invalid_cursor`.

Add `delivery_status=failed` to list only receipts with at least one currently `failed` delivery anywhere in history. This filters before pagination and still counts every delivery state per receipt. A receipt with only `retry` jobs does not match, and it leaves the results once its last failed delivery is requeued. Each page reflects live state, not a frozen set. Omit the parameter for all receipts; empty, repeated, or unsupported values return `400 invalid_delivery_status`.

Use `GET /api/messages/{message_id}` for full content, its recorded routing decision, and individual delivery states. Unknown IDs return `404 message_not_found`. These four management reads set `Cache-Control: no-store` on successful responses.

Target management supports three kinds for creation and updates:

| Kind | Configuration |
| --- | --- |
| Bark | `server_base_url`, `device_key` |
| ntfy | `server_base_url`, `topic`, optional `access_token` |
| Gotify | `server_base_url`, `app_token` |

`server_base_url` is the provider server's address. Herald posts to `/push` under it for Bark, to `/message` for Gotify, and sends ntfy's JSON request to the address itself, so ntfy normally uses the server root (for example `https://ntfy.sh`). Because Bark and ntfy also accept a device key or topic in the URL path, a copied device or topic URL would reach a different publish endpoint that still answers `2xx`. Saving or enabling therefore rejects a Bark address that contains its device key and an ntfy address whose last path segment is its topic. An ntfy topic is 1–64 letters, digits, `_`, or `-`.

Invalid configurations return `422 validation_error` with an `errors` list that names the field, for example `{"field": "config.server_base_url", "code": "contains_topic"}`. Address-specific codes are `value_error` (not an accepted URL), `destination_blocked` (an A or AAAA lookup failed or timed out or returned any non-public address, or neither lookup returned an address), `contains_topic`, and `contains_device_key`; `config.topic` can also report `string_too_long`.

Target secrets are omitted in responses. On a same-kind update, omit an unchanged secret to preserve it; for ntfy, send an empty `access_token` to remove the saved token. Changing kind requires the new kind's configuration and is rejected if unfinished work exists. Disabling a target makes it unavailable for new receipts but does not cancel accepted deliveries. Rules keep their references to a disabled target, so a receipt that a matching rule routes to it is rejected with `400 target_unavailable`, and disabling the last enabled default turns unmatched automatic receipts into `400 no_targets`. Deletion returns `409 target_referenced_by_routing` if any rule references it, including a disabled rule, or `409 target_has_unfinished_deliveries` if it still has unfinished work.

Use `PATCH /api/targets/{target_id}` with `{"enabled": false}` or `{"enabled": true}` to change only the target's availability for new receipts. It returns `204` with no body and leaves the saved destination, credentials, and default setting unchanged. Disabling does not resolve the destination. Enabling validates the current saved configuration and DNS before changing availability; invalid configurations or DNS failures return `422`. If a concurrent edit replaces the configuration during validation, enabling returns `409 target_changed`; reload before trying again. An unknown target returns `404 target_not_found`.

Only public domain names on HTTP port 80 or HTTPS port 443 are supported. New MQTT, IP literals, and non-default ports return `422 unsupported_target`. An unsupported record already present in D1 remains visible with `delivery_error: "unsupported_target"`; it is unavailable for new receipts. A job already queued for such a target is marked `failed` with `last_error: "unsupported_target"`, without sending or rerouting. See [Security](06_security_privacy.md) for DNS and redirect checks.

## Routing configuration

`GET /api/routing` initially returns `{"revision": 0, "rules": []}`. To replace the complete ordered array, submit the current revision to `PUT /api/routing`, for example:

```json
{
  "revision": 0,
  "rules": [
    {
      "id": "urgent",
      "enabled": true,
      "all": [{"field": "priority", "op": "gte", "value": 4}],
      "target_ids": ["target-id"]
    }
  ]
}
```

Rule IDs are nonempty and unique in the configuration. Each rule has a nonempty `all` array and nonempty `target_ids`; the server sorts and deduplicates targets. `enabled` defaults to `true`. Conditions within a rule are ANDed, and all enabled matching rules contribute targets. Order affects matched IDs, not send priority.

| Field | Operators | Value |
| --- | --- | --- |
| `priority` | `eq`, `gte`, `lte` | Strict integer 1–5 |
| `title`, `body` | `eq`, `prefix`, `contains` | Case-sensitive string, without trimming |

Matching uses normalized message defaults. A save validates target references, including those in disabled rules, and returns `400 target_unavailable` for a missing ID. A saved reference is not proof of availability when a message arrives. A successful save, including clearing all rules, returns `200` with the incremented revision. A stale revision returns `409 routing_changed`; reload and reconcile rather than overwriting a newer configuration.

## Recorded routing decisions

Message detail returns the recorded `routing_decision`, or null if no decision exists for that record. For example:

```json
{
  "mode": "rules",
  "rules_revision": 1,
  "matched_rule_ids": ["urgent"]
}
```

Explicit selection records `mode: "explicit"`, null revision, and no matched IDs. Automatic selection records the configuration revision and uses `mode: "rules"` with matched IDs in rule order, or `mode: "defaults"` with none. The record does not reconstruct the past configuration; delivery records identify the actual target set and outcomes.

## Delivery states

A job progresses from `pending` to `sending`, then `sent`, delayed `retry`, or terminal `failed`. Only a failed delivery can be reopened through `POST /api/deliveries/{delivery_id}/retry`; other states return `409 only_failed_deliveries_can_retry`. A successful manual retry resets the cycle counter and preserves total attempts. Delivery `2xx` means provider acceptance, not end-device display.

A delivery's `last_error` holds the code of its most recent failure and becomes null after a successful attempt. A manual retry keeps the previous code until the next attempt finishes.

| `last_error` | Meaning |
| --- | --- |
| `http_<status>` | The provider answered with a non-`2xx` status. Redirects are not followed, so a `3xx` status also fails. |
| `timeout` | The DNS check or provider request did not finish within the attempt's time limit. |
| `transport_error` | The connection or TLS handshake failed. |
| `destination_blocked` | An A or AAAA lookup failed or returned any non-public address, or neither lookup returned an address; nothing was sent. |
| `unsupported_target` | The saved target is outside the supported destination policy; it fails without sending or rerouting. |
| `target_unavailable` | The target's saved configuration was unavailable at claim time. |
| `interrupted` | A lease expired before the attempt's result was recorded. The provider may have accepted it. |
| `attempts_exhausted` | A queued job already reached the attempt limit, so it became `failed` without another attempt. |

`POST /api/cleanup` returns the number of messages removed and only removes fully delivered history past retention. `GET /health` distinguishes unavailable D1 from a connected database with absent or stale scheduled scan activity; both return `503`. A recent successful scan returns `200`, with the last scan time and count of due jobs. Health does not prove that a provider received or displayed a message.
