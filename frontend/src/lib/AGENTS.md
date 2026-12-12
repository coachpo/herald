# API client and DTOs

The same-origin client preserves HTTP status in `ApiError` for `401` handling. Do not log request headers or tokens.

Keep DTOs aligned with the [Worker OpenAPI](../../../docs/openapi.yaml), with distinct list-summary and detail types. The dashboard sends with the management token; ingestion has a separate token and endpoint.
