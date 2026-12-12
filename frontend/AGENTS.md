# Frontend

The single HTML entry is in the Worker; use its build and local server instead of a separate frontend build or API proxy.

- Keep HTTP requests same-origin with `credentials: "omit"`. Keep management tokens in sessionStorage under `herald_admin_token` and clear them on disconnect or `401`; never use localStorage for credentials.
- Omit unchanged blank target secrets on update. Never render errors as HTML.
- A receipt is not a successful delivery.
- Keep history summaries separate from detail requests and preserve stale-response cancellation.
