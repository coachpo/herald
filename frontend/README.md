# Herald dashboard

The React dashboard serves a single operator at the Worker's origin. It manages supported targets and routes, queues messages, and displays a paginated summary with separate message details. Only failed deliveries can be reopened.

If the send form cannot confirm storage, submit the unchanged draft again. It reuses the same receipt key, so an already committed receipt opens without queuing another set of deliveries, even if a selected target is no longer available. Submitting a changed draft is a new send and requires available targets. The draft and its receipt key stay in the form while you visit other views, until a receipt is confirmed or you disconnect; leaving during a send also leaves the draft unconfirmed and retryable.

In **Messages**, select **Failed deliveries** to find receipts with a failed delivery across all history. Open a receipt and select **Retry failed delivery** for the target you want to requeue. Once every failed delivery on that receipt has been requeued, it leaves the filtered list. An open detail refreshes active attempts until they finish, even if the receipt is not on the current page. Switch to **All messages** to browse the full history. The filter, page, and open receipt stay in place while you visit other views, so you can fix a target and return to retry.

**Connection** shows whether scheduled delivery scans are running, when the last one completed, and how many deliveries are due. **Messages** warns while deliveries are due and no scan has completed recently, for example on a local server where scans run only when triggered. These checks read the public `/health` route without the management token.

In **Targets**, **Disable** makes a target unavailable for new receipts even if its domain cannot resolve. Queued deliveries are unchanged. Rules keep their references, so a message that matches an enabled rule selecting a disabled target is rejected and not stored. Automatically routed messages that match no rule are also rejected when no enabled default target remains. Before such a disable, the dashboard names the affected rules and asks for confirmation, and the target editor shows the same warning. **Enable** checks the saved destination before allowing new receipts to select it again. Opening **Targets** or **Send message** refreshes the target list, and **Edit** loads the target's saved settings first, so a save starts from the latest values rather than the list this tab loaded earlier. A blank credential field keeps the saved value; for ntfy, select **Remove the saved access token** to stop sending it.

Start and build the dashboard through the [Worker package](../worker/README.md). There is no separate API proxy or dashboard runtime. The Worker has the single HTML entry; `src/worker/main.tsx` mounts the app.

Run `corepack pnpm@10.30.1 --dir frontend lint` and `corepack pnpm@10.30.1 --dir frontend typecheck` from the root after installing the frontend package. For browser acceptance, build the Worker and run its `test:browser` script.

The management token stays in the browser's session storage, or only in page memory when the browser blocks site storage; it is never saved to local storage. The dashboard never reads the ingest token or renders message content as HTML. See the [API contract](../docs/04_api_spec.md) for routing and delivery semantics.
