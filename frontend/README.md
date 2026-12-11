# Herald dashboard

The React dashboard serves a single operator at the Worker's origin. It manages supported targets and routes, queues messages, and displays a paginated summary with separate message details. Only failed deliveries can be reopened.

If the send form cannot confirm storage, submit the unchanged draft again without leaving the form. It reuses the same receipt key, so an already committed receipt opens without queuing another set of deliveries, even if a selected target is no longer available. Submitting a changed draft is a new send and requires available targets.

In **Messages**, select **Failed deliveries** to find receipts with a failed delivery across all history. Open a receipt and select **Retry failed delivery** for the target you want to requeue. Once every failed delivery on that receipt has been requeued, it leaves the filtered list. An open detail refreshes active attempts until they finish, even if the receipt is not on the current page. Switch to **All messages** to browse the full history.

In **Targets**, **Disable** stops selecting a target for new receipts even if its domain cannot resolve. Queued deliveries are unchanged. **Enable** checks the saved destination before allowing new receipts to select it again.

Start and build the dashboard through the [Worker package](../worker/README.md). There is no separate API proxy or dashboard runtime. The Worker has the single HTML entry; `src/worker/main.tsx` mounts the app.

Run `corepack pnpm@10.30.1 --dir frontend lint` and `corepack pnpm@10.30.1 --dir frontend typecheck` from the root after installing the frontend package. For browser acceptance, build the Worker and run its `test:browser` script.

The management token stays in the browser's session storage. The dashboard never reads the ingest token or renders message content as HTML. See the [API contract](../docs/04_api_spec.md) for routing and delivery semantics.
