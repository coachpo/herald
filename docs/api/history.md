# History and recorded decisions

Lists contain previews and counts. Use the detail read for complete content, the saved routing decision and per-target attempts. An unknown ID gives `404 message_not_found`. Successful session, settings, history and detail reads use `Cache-Control: no-store`.

Results sort by descending receipt time with ID as the tie-breaker. Pass the opaque next cursor unchanged with the same filter. A null cursor ends the result. Invalid bounds and cursors have separate errors, `invalid_page_size` and `invalid_cursor`.

Failure filtering happens before pagination. A matching receipt still counts deliveries in every state. A scheduled retry alone does not match; the last failed job leaving that state removes its receipt from the filtered list. Pages are live, not a frozen snapshot. Omit the filter rather than giving it an empty value. Empty, repeated or unsupported filter values give `invalid_delivery_status`.

An absent decision does not imply default routing. Explicit selection has no rule revision or matched IDs. Automatic selection records the revision and the matching IDs in rule order, or no IDs when defaults won. Use the delivery records for the actual destinations; do not reconstruct an old configuration from the decision.
