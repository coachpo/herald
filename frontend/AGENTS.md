# Frontend

Edit the React dashboard at `src/worker/main.tsx` and its modules. The single HTML entry is in the Worker; use its build and local server instead of a separate frontend build or API proxy. See the [frontend README](README.md) for lint, type checks, and browser validation.

- Keep HTTP requests same-origin with `credentials: "omit"`. Keep management tokens in sessionStorage under `herald_admin_token` and clear them on disconnect or `401`; never use localStorage for credentials.
- Omit unchanged blank target secrets on update. Never render message bodies or errors as HTML.
- Only failed deliveries expose manual retry. A receipt is not a successful delivery.
- Keep history summaries separate from detail requests and preserve stale-response cancellation.
