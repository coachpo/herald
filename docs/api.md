# Herald HTTP API

> **读取时机**：修改路由、HTTP 模型、生成规范或仪表盘客户端之前
> **适用路径**：`worker/src/api.ts`、`worker/src/models.ts`、`worker/src/store.ts`、`worker/src/routing.ts`、`worker/src/message-history.ts`、`worker/src/openapi.ts`、`scripts/sync_openapi.mjs`、`frontend/src/lib/**`

Use the [generated OpenAPI](openapi.yaml) for methods, paths, request fields and response shapes. The [Worker routes](../worker/src/api.ts) and [input models](../worker/src/models.ts) generate it. Keep the [dashboard DTOs](../frontend/src/lib/types.ts) aligned with the corresponding read or write operation.

## Access and errors

A sender uses the ingest bearer token. The dashboard uses the management token even when sending. A successful session check does not create a cookie. Successful management reads use `Cache-Control: no-store`, including target and routing reads used to review a change. A missing, short or shared token binding gives `503 auth_not_configured` without a challenge; an invalid client token gives `401 invalid_token` with a Bearer challenge. Do not clear the session for a server configuration error.

Health is public. HEAD follows GET, including authorization and response headers, but drops the body. An unknown API path returns JSON 404 rather than the dashboard; a method mismatch returns 405 with Allow. The [JSON reader](../worker/src/api.ts) applies the body limit while streaming and rejects fractional and exponent notation for integer fields in receipt and routing requests.

## By operation

- [Receipts and idempotency](api/receipts.md)
- [History and recorded decisions](api/history.md)
- [Target credentials and revisions](api/targets.md)
- [Routing rules and conflicts](api/routing.md)
- [Retry and delivery failures](api/deliveries.md)
- [Provider payloads](api/providers.md)
- [Cleanup and health](api/health.md)
