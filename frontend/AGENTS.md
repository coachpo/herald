# Dashboard

- Use the Worker's [same-origin build](../worker/README.md), not a separate dev proxy.
- Keep the [session token](src/worker/hooks/useSession.ts) in session storage or page memory, never local storage. Clear it on disconnect or 401, not on server configuration failure. See [access and errors](../docs/api.md#access-and-errors).
- Render messages and errors as text. Offer manual retry only for failed jobs. Preserve [draft recovery](README.md#recovery) across navigation and cancel stale detail reads.
- Do not turn blank secret inputs into explicit removals. Check the [destination change rules](../docs/api/targets.md#replacing-or-disabling-a-target).
