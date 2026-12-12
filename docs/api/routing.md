# Routing rules and conflicts

Replace the entire ordered rule set using its current revision. The initial set is empty. A save, even one that clears all rules, advances the revision. On `409 routing_changed`, reload and reconcile before saving.

Rule IDs must be unique. References must exist even in disabled rules; a missing target gives `target_unavailable`. Existence at save time does not guarantee availability when a message arrives.

Conditions within a rule are ANDed. Matching uses the normalized message defaults. Text comparisons are case-sensitive and keep surrounding spaces. Priority requires an integer literal. All enabled matches contribute targets; order determines the recorded rule IDs, not delivery priority. The server sorts and deduplicates selected target IDs. See [selection and fallback](receipts.md).
