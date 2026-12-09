# Docs

The [README index](../README.md#docs) maps document ownership. Keep the two README languages in sync. Describe implemented behavior and distinguish local checks from hosted validation.

`openapi.yaml` is generated offline by `node scripts/sync_openapi.mjs` from the Worker; do not edit it by hand. Verify it with `node scripts/sync_openapi.mjs --check`. Never include credential values in docs or generated artifacts.

For prose edits, review source facts, relative links and anchors, and run `git diff --check`.
