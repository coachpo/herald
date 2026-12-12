# Herald dashboard

If the send form cannot confirm storage, submit the unchanged draft again. It reuses the same receipt key, so an already committed receipt opens without queuing another set of deliveries, even if a selected target is no longer available. Submitting a changed draft is a new send and requires available targets. The draft and its receipt key stay in the form while you visit other views, until a receipt is confirmed or you disconnect; leaving during a send also leaves the draft unconfirmed and retryable.

In **Messages**, select **Failed deliveries** to find receipts with a failed delivery across all history. Retry an individual delivery from its receipt, or select deliveries across receipts and requeue them together from the Messages toolbar. A batch reports any selected deliveries that could not be requeued. Failures for deleted targets remain visible but cannot be retried. Once the last failed delivery on a receipt is requeued, the receipt leaves the filtered list. The filter, page, and open receipt stay in place while you visit other views, so you can fix a target and return to retry.

**Connection** shows whether scheduled delivery scans are running, when the last one completed, and how many deliveries are due. **Messages** warns while deliveries are due and no scan has completed recently, for example on a local server where scans run only when triggered. These checks read the public `/health` route without the management token.

In **Targets**, **Disable** makes a target unavailable for new receipts even if its domain cannot resolve. Queued deliveries are unchanged. Rules keep their references, so a message that matches an enabled rule selecting a disabled target is rejected and not stored. Automatically routed messages that match no rule are also rejected when no enabled default target remains. **Enable** checks the saved destination before allowing new receipts to select it again.

If another edit is saved first, review the latest settings before saving your draft. A blank credential field keeps the saved value only if the address stays the same; for ntfy, you can explicitly remove the saved access token. When changing the address, re-enter the provider credential or explicitly choose no authentication for ntfy.

Start and build the dashboard through the [Worker](../docs/07_operations.md#local-startup). There is no separate API proxy or dashboard runtime. See [Validation](../docs/07_operations.md#validation) for lint, type checks, and browser acceptance.
