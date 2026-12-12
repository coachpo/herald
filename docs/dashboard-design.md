# Dashboard interaction

> **读取时机**：修改仪表盘的导航、消息和投递状态、表单或视觉样式之前
> **适用路径**：`frontend/src/worker/**`、`frontend/src/components/**`、`frontend/src/styles/**`、`frontend/src/globals.css`

[The receipt ledger](adr/0001-receipt-ledger.md) is the work surface. Show actual per-target evidence with compact state labels. Receiving a message, requeueing an attempt and confirming delivery are distinct results.

- Before sign-in, expose appearance controls and explain where the management token is held.
- Keep the message list primary and sending one action away. On a narrow screen, show one pane and restore list position and focus on return. After a retry, move focus off the disappearing action.
- Let operators review the destination choice and priority before sending. Keep an unconfirmed draft and its receipt key together across views.
- Show a target's provider, availability, default status and destination before provider-specific inputs. Warn about effects on saved routing, not just the current draft.
- Use a literal environment-variable placeholder for ingest help and confirm cleanup explicitly. A busy dialog cannot be dismissed. Contain keyboard focus and restore it on close. Support keyboard use and reduced motion throughout.

Use [semantic tokens](../frontend/src/styles/tokens.css) for both themes. Keep primary controls neutral and reserve color for status and focus. Avoid gradients, glow, glass, resting shadows and colored icon containers. Touch controls need at least 44 px.
