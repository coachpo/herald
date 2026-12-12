# Worker

- Preserve the [atomic receipt and configuration fence](../ARCHITECTURE.md#receipt-and-routing) across both send routes.
- Keep network calls outside D1 writes. Enforce [shared capacity and unexpired ownership](../ARCHITECTURE.md#delivery-and-recovery) when claiming and finishing work.
- Do not requeue successful deliveries or clean up failed or unfinished work. See [recovery](../docs/operations.md#delivery-and-recovery).
- Update the route models, not the [generated OpenAPI](../docs/openapi.yaml); follow the [generation steps](../CONTRIBUTING.md#双语和生成来源).
