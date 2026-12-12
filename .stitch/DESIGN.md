# Herald — Delivery ledger

## Direction

App-screen workflow, not a marketing page. A single-user inbox needs a quiet work surface and a clear list/detail hierarchy rather than dashboard metrics.

The product face is the receipt ledger: a three-stroke forwarding mark, compact delivery-state labels and a Received → Queue → Delivered rail derived from actual per-target deliveries. No invented global totals, health claims or charts.

## Questions and priority

- Connection: can I safely open this inbox? Management token, connection feedback, session-storage explanation; appearance is accessible before authentication.
- Messages: what was received, what is still delivering, and what needs intervention? List first, selected message body and per-target evidence beside it. Send is one action away.
- Send: what will be stored, and which enabled targets will receive it? Message, routing, priority, durable receipt feedback. Receipt is never worded as delivery success.
- Targets: where will future messages go? Names, providers, enabled/default state and endpoint first; provider-specific configuration on demand.
- Connection details: how do my scripts ingest messages, and what does retention remove? Same-origin example with a literal environment-variable placeholder and an explicit cleanup confirmation.

Neutral primary buttons; color lives on status and focus. No gradients, glow, glass, shadows on resting surfaces or colored icon containers. Touch controls at least 44px.

## Implementation boundaries

Stitch Design assets are reference material, not an application scaffold. Do not add a UI framework, router, state library, or runtime fixture data.
