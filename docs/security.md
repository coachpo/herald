# Security and privacy

> **读取时机**：修改凭据、目标校验、出站请求、管理会话或消息显示之前
> **适用路径**：`worker/src/index.ts`、`worker/src/security.ts`、`worker/src/store.ts`、`worker/src/target-config.ts`、`worker/src/providers/**`、`frontend/src/lib/api.ts`、`frontend/src/worker/hooks/useSession.ts`、`frontend/src/worker/components/MessageDetail.tsx`

One owner controls Herald with a high-entropy management bearer token. A distinct ingest token can submit messages but cannot read or manage the workspace. Herald hashes tokens before constant-time comparison. Bearer authentication does not encrypt transport: use HTTPS outside local loopback.

Preserve the [matching key](operations.md#credentials) separately from D1 recovery data. Replacing the key does not re-encrypt target rows; a mismatched key stops claims while targets exist.

Only target configurations receive [application-level encryption](../worker/src/security.ts). D1 still contains message bodies, names, routing decisions and history. Restrict access to exports and backups. Keep request headers, tokens, decrypted configuration, payloads and credential-bearing URLs out of logs and errors. The provider client may inspect bounded error responses to identify oversize notifications, but must never store or return raw provider replies.

The dashboard omits cookies. Disconnect and 401 clear the management token from session storage. If storage is blocked, the token lives only in page memory. Never fall back to local storage or interpret messages and errors as HTML.

## Outbound destinations

Bark, ntfy, and Gotify accept public domain names on HTTP port 80 or HTTPS port 443. Prefer HTTPS to protect payloads and provider credentials. Herald does not allow IP literals, non-default ports, embedded URL credentials, query strings, or fragments in saved destinations.

Target creation, full replacement, enabling, and dispatch check returned A/AAAA addresses through a fixed DNS-over-HTTPS resolver. Empty results, resolution failures, or any disallowed address (such as private, loopback, or link-local) fail closed. Disabling without editing the saved destination does not decrypt the configuration or require DNS. Sends keep native TLS certificate/hostname validation and do not follow redirects or try another destination. The DNS preflight and connection are separate: addresses are **not pinned**. Use trusted providers and do not weaken the checks for private destinations.
