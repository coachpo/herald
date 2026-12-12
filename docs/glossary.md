# Herald terminology

- **Configuration epoch** — the internal snapshot boundary for a receipt. A rule change or target mutation can invalidate it. It is not the public revision of a rule set or a single target.
- **Delivery** — one target's job for a receipt. Its attempt count covers all retry cycles; a manual retry renews only the current cycle.
- **Receipt** — proof that Herald stored the message, routing decision and all selected jobs, not proof of provider or device delivery.
- **Routing decision** — the selection mode and, for automatic routing, the rule revision and matched IDs. It explains a selection without preserving a copy of the old configuration.
- **Scan** — a scheduled run that processes due jobs. Its heartbeat can be fresh even when a particular delivery has failed.
