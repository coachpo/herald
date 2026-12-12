# Security and privacy

One owner controls Herald with a high-entropy management bearer token. A distinct ingest token can submit messages but cannot read or manage the workspace. Herald hashes tokens before constant-time comparison. Bearer authentication does not encrypt transport: use HTTPS outside local loopback.

Supply the three [Worker secrets](07_operations.md#credentials) through bindings; the Worker does not generate or print credentials. Keep local secret files private and untracked. The encryption key is a random 32-byte value encoded as unpadded base64url. Preserve the matching key separately from D1 recovery data: changing it does not re-encrypt target rows, and a mismatched key stops claims while the database contains targets.

Target configurations use AES-GCM in D1; read responses omit secret fields. Saved provider credentials are not inherited when a target's publish address changes. Message bodies, target names, routing decisions, and history are not encrypted by the application. Restrict access to D1, its recovery data, and the key. Logs and errors must not contain tokens, decrypted configuration, payloads, or credential-bearing URLs. The provider client inspects only bounded Bark and ntfy error JSON to recognize known oversize errors; it never stores or returns raw provider response bodies.

The dashboard sends same-origin requests with cookies omitted. It retains the management token in session storage only and clears it on disconnect or `401`; if the browser blocks site storage, the token stays in the page's memory until it reloads and never falls back to local storage. It renders received messages as text, never HTML. The session, settings, and history GET responses use `Cache-Control: no-store`. The dashboard's scheduler status reads the public `/health` route without the management token.

## Outbound destinations

Bark, ntfy, and Gotify accept public domain names on HTTP port 80 or HTTPS port 443. Prefer HTTPS to protect payloads and provider credentials. Herald does not allow IP literals, non-default ports, embedded URL credentials, query strings, or fragments in saved destinations.

Target creation, full replacement, enabling, and dispatch check returned A/AAAA addresses through a fixed DNS-over-HTTPS resolver. Empty results, resolution failures, or any disallowed address (such as private, loopback, or link-local) fail closed. Disabling without editing the saved destination does not decrypt the configuration or require DNS. Sends keep native TLS certificate/hostname validation and do not follow redirects or try another destination. The DNS preflight and connection are separate: addresses are **not pinned**. Use trusted providers and do not weaken the checks for private destinations.

Tests use synthetic credentials, temporary D1 databases, and controlled endpoints. These checks do not establish hosted account security or provider reachability. See [Operations](07_operations.md) for environment boundaries and recovery.
