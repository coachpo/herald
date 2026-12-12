# Worker guidance

- Apply numbered migrations with `--local`; keep remote bindings disabled.
- Keep routing pure.
- Use fresh workerd D1 bindings, synthetic credentials, and intercepted provider traffic for tests. See [Validation](../docs/07_operations.md#validation).
- Put the dashboard in the Worker build output. Do not use a separate asset server.
