# Worker guidance

- The synthetic D1 binding is local-only. Apply numbered migrations with `--local`; keep remote bindings disabled.
- Preserve D1 batch atomicity, the receipt configuration fence, and lease-guarded completion. Keep DNS and provider calls outside storage writes.
- Tests use fresh workerd D1 bindings, synthetic credentials, and intercepted provider traffic. Run the affected API, scheduled, or browser checks through the Worker scripts described in [README.md](README.md).
- Put the dashboard in the Worker build output. Do not use a separate asset server or write legacy local build artifacts.
