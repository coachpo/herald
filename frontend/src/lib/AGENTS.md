# API client

- Use `credentials: "omit"` on same-origin fetches and preserve HTTP status in `ApiError` even for non-JSON responses; [session handling](../../../docs/api.md#access-and-errors) depends on it.
- Match the [OpenAPI](../../../docs/openapi.yaml) summary and detail types separately. The [health check](../../../docs/api/health.md) must read a structured 503 without sending a management token.
