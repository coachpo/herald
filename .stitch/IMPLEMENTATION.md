# Herald UI redesign — implementation and acceptance

## Design provenance

Final reference screens: inbox `05eb3fada3c74454b1cb4a3437efbccf`, send `cf6f157427b74ff8a8b101774790a5f5`, targets `5375331c01434638bc460a6f3000f7d6`, mobile detail `bea40552093b4b95b242eaf1ada6f6d3`, mobile inbox `22c16d97b45045bbb434ece7d07891a9`, simplified login `b2bf5f82e479410391e9c8d396635822`.

Stitch output was adapted, not copied as an application. Generated Telegram/fallback behavior, latency, queue IDs, fabricated token formats, version labels, daemon health and message-size constraints were rejected or corrected.

The desktop uses a master/detail ledger; phone/tablet use one pane with a return action and restored list focus/scroll. Mobile detail removes list-only chrome so the failure and retry are visible sooner. Forms use labeled native controls; dialogs explicitly wrap Tab/Shift+Tab, prevent dismissal while submitting and restore focus.

## Validation performed

All browser writes used synthetic fixtures, with outbound requests blocked. No real backend data, credentials or notification suppliers were used.

- Functional browser suite — **36/36 passed**, 18 scenarios at each of 1440px and 390px. Includes authentication, session recovery and stale-session responses; routing, send failures and receipt/detail; polling/filter/paging; all four provider create/edit and retained secrets; enable/default/delete; cleanup; loading/empty/error states; text rendering; keyboard/focus and busy dialogs.
- Visual suite — **42 screenshots**, seven screens at 390px, 768px and 1440px in both themes; no horizontal overflow. Theme system-following, OS change, manual override, refresh restoration and reset were verified.
- Long-content suite — six width/theme combinations passed for long titles, message bodies, destination names/endpoints and error text, including HTML-like content rendered as text.
- `design-taste-frontend/scripts/inspect.mjs --app` on the production-asset fixture gateway — **0 FAIL** for light/dark inbox, light detail, light/dark send, light/dark targets, light/dark login and dark connection at all three required widths.

Detailed test scripts, reports, baseline screenshots, final screenshots and inspector contact sheets are in the ignored `.evidence/ui-redesign/` directory.

## Limits

Browser testing used desktop Chromium/Edge with responsive viewports, not physical phones, Safari or Firefox. Real provider dispatch was deliberately not exercised.
