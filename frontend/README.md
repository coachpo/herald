# Herald dashboard

Start and build this package through the [Worker](../worker/README.md). There is no separate API proxy or dashboard runtime. See [validation](../CONTRIBUTING.md#项目检查) and [browser acceptance](../docs/dashboard-e2e.md).

## Recovery

If the send form cannot confirm storage, submit the unchanged draft again. It reuses the same receipt key, so an already committed receipt opens without queuing another set of deliveries, even if a selected target is no longer available. The draft survives moving between views, including leaving during a send. Confirmation or disconnect clears it.

Editing an unconfirmed draft makes the next submission a new send. **Restore unconfirmed draft** replaces your edits with the last unconfirmed title, body, priority and target choice without sending anything. A rejected edit does not replace that receipt key.

In **Messages**, select **Failed deliveries** to search all history. **Edit target** on a failed delivery opens the latest settings for its original target, even after a rename. Saving does not retry the delivery. A scan uses the new connection on the next attempt, including for previously queued work. Deleted targets cannot be repaired or retried.

Retry an individual delivery from its receipt, or select deliveries across receipts and requeue them together from the Messages toolbar. A batch reports any deliveries it skipped. If confirmation is lost, check the refreshed delivery results before trying again. Only the server can confirm what was requeued. A receipt leaves the filtered list when its last failure is requeued. The filter, page, and open receipt stay in place while you visit other views.

**Connection** shows whether scheduled delivery scans are running, when the last one completed, and how many deliveries are due. **Messages** warns while deliveries are due and no scan has completed recently, for example on a local server where scans run only when triggered.

**Clean up delivered history** requires confirmation. If the result is unconfirmed, check **Messages** before starting another cleanup. A later cleanup reports only its own removals.

## Editing targets

In **Targets**, **Disable** makes a target unavailable for new receipts even if its domain cannot resolve. Queued deliveries are unchanged. Rules keep their references, so a message that matches an enabled rule selecting a disabled target is rejected and not stored. Automatically routed messages that match no rule are also rejected when no enabled default target remains. **Enable** checks the saved destination before allowing new receipts to select it again.

If another edit is saved first, review the latest settings before saving your draft. If a target write is unconfirmed, check the refreshed list before trying again. Names are not unique; repeating a create can add a second destination.

A blank credential field keeps the saved value only if the address stays the same; for ntfy, you can explicitly remove the saved access token. When changing the address, re-enter the provider credential or explicitly choose no authentication for ntfy.

For a saved Bark, ntfy or Gotify destination marked **Unsupported target**, edit the existing target and supply the corrected connection and credentials. It stays unavailable for new selections until repaired. A Bark URL containing the device key is hidden.

Before removing a default or disabling a target, review the warning about other defaults and saved rules. Changes to these dependencies can require another confirmation. This is a point-in-time check: the [revision on a write](../docs/api/targets.md) protects the target being changed, not the entire configuration.
