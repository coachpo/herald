# Dashboard acceptance

> **读取时机**：选择仪表盘、路由、会话或投递变更的浏览器验收场景之前
> **适用路径**：`frontend/src/**`、`worker/src/**`、`worker/tests/browser.e2e.mjs`、`worker/migrations/**`、`worker/index.html`、`worker/dashboard.ts`

## Local Worker and browser

Install [both packages](../README.md#run-locally) and use a Chromium-based browser. Set `HERALD_BROWSER_EXECUTABLE` if no supported default is available. The [fixture](../worker/tests/browser.e2e.mjs) uses a loopback Worker, disposable D1, generated credentials, an explicit test clock and intercepted DNS and provider traffic. It can write synthetic messages and run scheduled scans in that fixture only.

```sh
corepack pnpm@10.30.1 --dir worker build
corepack pnpm@10.30.1 --dir worker test:browser
```

Compare the [recorded revision with the candidate](../CONTRIBUTING.md#验证改动). Run the affected scenarios below; rebuild and run the complete browser file for shared entrypoints, migrations, session or fixture changes. Inspect layout separately when styling or responsive behavior changes.

### Current Worker results

Last passing commit for **the 13 scenarios in this table**: `231d9eca4383815470d8c4c9a04a55198bd170fc`. macOS arm64, Node 24.24.0, pnpm 10.30.1, Miniflare 5.20261207.1, Microsoft Edge 159.0.4402.55. Build and browser tests both exited 0: 13 passed, 0 failed, 0 skipped.

| Scenario | Observed result |
| --- | --- |
| Same-origin install and lifecycle | Built UI/API, routing, pagination and stale reads; 5 controlled failures then a successful retry. Cleanup removed 1 eligible receipt and kept unfinished work. |
| Batch retry | Selected failures across receipts requeued without immediate dispatch. |
| Unconfirmed send | Retrying the same draft did not enqueue a second delivery. |
| Unavailable target | An unchanged explicit receipt remained recoverable after a target became unavailable. |
| Malformed success | A response without receipt fields left the send unconfirmed. |
| Scheduler warnings | 18 unauthenticated health requests. Warning required due work and missing or stale scans. |
| Concurrent target edit | The editor loaded the saved target after another session changed it. |
| Navigation during send | The draft remained retryable with the same key. |
| Misconfigured Worker | The dashboard kept the saved token for a server configuration error. |
| Blocked storage | Login succeeded without persistent browser storage. |
| Background tab | History polling paused while hidden and resumed on return. |
| Overlapping refreshes | A failed newer request did not suppress the earlier successful target list. |
| Concurrent routing change | Disabling a target checked rules saved by another session. |

### Working-tree run (2026-12-12)

The [local workflow acceptance record](workflow-acceptance.md) covers an uncommitted build based on `2267bb8a6279db830090aaaaacee02369d4b05a9`. The comparison with the recorded revision above included shared entry points, session reads, target handling and a migration, so the complete [browser suite](../worker/tests/browser.e2e.mjs) ran. Build and tests exited 0: **27 passed, 0 failed, 0 skipped** on macOS arm64, Node 24.24.0, pnpm 10.30.1, Miniflare 5.20261207.1 and Edge 159.0.4402.55. This does not advance any passing commit.

The 13 recorded scenarios passed locally, including additional checks for theme changes, a dirty routing draft, a rejected save and a failed reload. The other 14 scenarios have no passing commit yet:

| Scenario | Observed result |
| --- | --- |
| Rejected edit | After an unconfirmed commit and a rejected edit, restoring the original text reopened the original receipt with 200. |
| Restore unconfirmed draft | Restored title, body, priority and explicit targets without sending. The subsequent retry reused the receipt. |
| Same-named targets | Rule and explicit selections referred to different IDs. Repair followed the failed job's ID through a rename; only the next scan sent to the corrected topic. |
| Copied ntfy address | The invalid destination was unavailable in the composer and rule editor. Repair preserved the original job, did not enable the target and allowed manual retry. |
| Hidden Bark address | Neither the URL nor the embedded key appeared in the editor. Both replacements were required. |
| Leaving during target review | A delayed response could not open the editor on a different view. Deletion removed both retry actions and retained the failure. |
| Lost batch response | A committed requeue caused one write. Detail reconciliation removed the stale selection without reporting a confirmed batch result. |
| Malformed retry confirmation | Invalid single and batch responses did not claim success. A confirmed retry remained queued across a failed detail read and progressed to sent. |
| Cleanup confirmation | Cancel made no request; Escape could not dismiss a busy dialog. A response missing its count did not claim a deletion count. |
| Target confirmations | A missing ID, a stale or unrelated revision, and unexpected responses to availability and deletion requests did not claim success. The form distinguished an uncertain storage result from missing authentication configuration. |
| Last default | Disabling a second default elsewhere required confirmation. Cancellation preserved automatic receipt; confirming led to `400 no_targets`. |
| Interrupted availability review | Neither a failed target read nor a disconnect while waiting for rules caused a write. |
| Editing the last default | An intervening change paused save with the draft intact until the new impact was reviewed. |
| Conditional deletion | A change to another default required review. A newer revision of the selected target gave 409 before a fresh confirmation succeeded. |

### Review of the uncommitted build

The same local environment and base commit as above were used for a complete rerun: **38 passed, 0 failed, 0 skipped**. This includes the 27 scenarios above and eleven additional cases without a passing commit. An earlier run failed to open loopback connections (`EADDRNOTAVAIL`); the unchanged suite passed after local ports became available.

| Scenario | Observed result |
| --- | --- |
| Authorization lost during deletion | A 401 after the list read cleared the session and no DELETE was sent. |
| Deletion during repair | A 404 on save removed editing and retry actions even when the subsequent target list read failed. |
| Batch response lost on the list | Two receipts with fresh zero-failure counts no longer offered batch retry. |
| Late retry confirmation | An older confirmation followed by a failed refresh did not overwrite a newer terminal attempt. |
| Collapsed whitespace | Visually identical names had distinct choices and recorded target IDs without renaming either target. |
| Same public address | Identical labels with repeated spaces in the path still showed the two distinct target IDs. |
| Delayed list read | A zero-failure summary captured before a new selection did not drop it. |
| Failed list refresh after repair | A confirmed edit allowed manual retry and the next scan used the corrected topic. |
| Opening during batch retry | The receipt opened while retry was pending displayed Queued after confirmation, despite a failed detail read. |
| Deleted target, single retry | A rejection removed the stale controls despite a failed detail read. |
| Deleted target, batch retry | A skip identified the missing destination and cleared the retry selection despite a failed detail read. |

### R04: cross-view batch selection (2026-12-12)

The local build and complete [browser suite](../worker/tests/browser.e2e.mjs) exited 0: **43 passed, 0 failed, 0 skipped** on macOS 26.7.3 arm64, Node 24.23.0, pnpm 10.30.1, Miniflare 5.20261207.1 and Edge 159.0.4402.55. This was an uncommitted build based on `e65f555cbaed488a8b4eafb45c33018786c03cae`; passing commits are unchanged.

| Scenario | Observed result |
| --- | --- |
| Delete in Targets, then return to the narrow list | A confirmed deletion followed by a 503 on refresh reduced three selections to one. The batch submitted only the surviving same-named target’s delivery ID. Both deleted-target failures stayed in history. |
| Last selection | A blocked deletion (409) kept the selection. Successful deletion (204) removed the batch toolbar without reopening the receipt. |
| Overlapping target reads | A list captured before target creation kept the later selections. A fresh list after deletion in another session removed only that target’s selections. |
| Refresh completes in Messages | The open detail stopped offering the deleted target for reselection and kept the other delivery checked. |
| Reopened receipt | A cleared target ID on one selected delivery also removed that target’s selection on another receipt. |

## Responsive redesign evidence

The following results refer to the earlier synthetic dashboard fixture, not to the current Worker. The record was committed in `5a82c672932dff7fc4a7c8e73f8b3c216ed16b15`; it identifies neither the exact tested commit nor numeric command exit codes. It does not establish current visual coverage. Browser writes used synthetic data and intercepted requests. Testing used desktop Chromium/Edge viewports, not physical phones, Safari, Firefox or actual provider delivery.

- Functional browser suite — **36/36 passed**, 18 scenarios at each of 1440px and 390px. Includes authentication, session recovery and stale-session responses; routing, send failures and receipt/detail; polling/filter/paging; all four provider create/edit and retained secrets; enable/default/delete; cleanup; loading/empty/error states; text rendering; keyboard/focus and busy dialogs.
- Visual suite — **42 screenshots**, seven screens at 390px, 768px and 1440px in both themes; no horizontal overflow. Theme system-following, OS change, manual override, refresh restoration and reset were verified.
- Long-content suite — six width/theme combinations passed for long titles, message bodies, destination names/endpoints and error text, including HTML-like content rendered as text.
- `design-taste-frontend/scripts/inspect.mjs --app` on the production-asset fixture gateway — **0 FAIL** for light/dark inbox, light detail, light/dark send, light/dark targets, light/dark login and dark connection at all three required widths.

The historical checks also reported `corepack pnpm@10.30.1 --dir frontend lint`, `corepack pnpm@10.30.1 --dir frontend build`, `python3 scripts/sync_version.py --check` (1.0.0) and `git diff --check` passing, seven reusable components passing the Stitch Build SWC validator, and `design-taste-frontend/scripts/lint.mjs --app frontend/src frontend/index.html` reporting **0 FAIL**. The visual review accepted the narrow login form and the content-sized rows in full-height workspace sheets despite whitespace warnings; no rule was disabled. These checks are fixture-era evidence, not startup instructions.
