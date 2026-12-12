# Herald changes

## After v1.0.0

- Herald now serves one operator. Senders have their own token, separate from the dashboard login. New targets are limited to Bark, ntfy and Gotify.
- Matching rules can select multiple targets. A receipt records the selection, and a repeated request with the same key can recover the original receipt.
- The inbox can find failed deliveries across all pages and requeue selected failures together. Unconfirmed drafts can be retried without a second send.
- Target edits detect concurrent changes. Changing the destination requires a fresh credential choice. The dashboard warns about routing impact and stalled scans.

## v1.0.0

The tagged release supported account sign-in, separate ingest endpoints, message history and forwarding rules for Bark, ntfy, MQTT and Gotify.
