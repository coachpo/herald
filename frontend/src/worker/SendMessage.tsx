import { useEffect, useMemo, useRef, type Dispatch, type SetStateAction } from "react";
import type { Target } from "../lib/types";
import { useComposer, type ComposerState } from "./hooks/useComposer";
import { targetHints } from "./lib/targetAvailability";
import { Feedback } from "../components/Feedback";
import { Icon } from "../components/Icon";

interface SendMessageProps {
  readonly token: string;
  readonly targets: Target[];
  readonly draft: ComposerState;
  readonly setDraft: Dispatch<SetStateAction<ComposerState>>;
  readonly reloadTargets: () => Promise<unknown>;
  readonly onStored: (id: string) => void;
  readonly onTargets: () => void;
  readonly report: (error: unknown) => void;
  readonly loading: boolean;
}

export function SendMessage({
  token,
  targets,
  draft,
  setDraft,
  reloadTargets,
  onStored,
  onTargets,
  report,
  loading,
}: SendMessageProps) {
  const form = useComposer(token, targets, onStored, report, draft, setDraft);
  const message = useRef<HTMLTextAreaElement>(null);
  const hints = useMemo(() => targetHints(targets), [targets]);
  // Offer the targets that exist now; another session may have changed them.
  useEffect(() => {
    reloadTargets().catch(report);
  }, [reloadTargets, report]);
  return (
    <main id="main-content" className="compose-page">
      <div className="page-heading">
        <div>
          <h1 tabIndex={-1}>Send message</h1>
          <p className="muted">Store once. Forward to your selected targets.</p>
        </div>
      </div>
      <div className="compose-layout">
        <section className="compose-form">
          {form.error && (
            <Feedback tone="error">
              {form.error}
            </Feedback>
          )}
          {form.recovering && !form.busy && !form.error && (
            <Feedback tone="error">
              Storage wasn’t confirmed. Submit this draft unchanged to retry without queuing a duplicate.
            </Feedback>
          )}
          {form.restore && (
            <Feedback tone="warning">
              <p>The previous send wasn’t confirmed. Submitting these edits will send a new message. Restoring replaces your edits.</p>
              <button
                type="button"
                className="ghost"
                disabled={loading}
                onClick={() => {
                  form.restore?.();
                  message.current?.focus();
                }}
              >
                Restore unconfirmed draft
              </button>
            </Feedback>
          )}
          <form
            onSubmit={(event) => void form.submit(event)}
            aria-busy={form.busy}
          >
            <fieldset className="form-fields" disabled={form.busy || loading}>
              <label className="field">
                Title <span className="field-help">Optional</span>
                <input
                  value={form.title}
                  onChange={(event) => form.setTitle(event.target.value)}
                />
              </label>
              <label className="field">
                Message{" "}
                <span className="field-help">Required · plain text</span>
                <textarea
                  ref={message}
                  value={form.body}
                  onChange={(event) => form.setBody(event.target.value)}
                  rows={7}
                  required
                />
              </label>
              <label className="field priority-field">
                Priority
                <select
                  value={form.priority}
                  onChange={(event) =>
                    form.setPriority(Number(event.target.value))
                  }
                  aria-label="Priority"
                >
                  <option value={1}>1 — Lowest</option>
                  <option value={2}>2 — Low</option>
                  <option value={3}>3 — Normal</option>
                  <option value={4}>4 — High</option>
                  <option value={5}>5 — Highest</option>
                </select>
              </label>
              <fieldset className="routing-fieldset">
                <legend>Delivery targets</legend>
                <div className="routing-modes">
                  <label className="checkbox-row">
                    <input
                      type="radio"
                      name="routing"
                      checked={!form.explicit}
                      onChange={() => form.setExplicit(false)}
                    />
                    Automatic · rules, then default fallback
                  </label>
                  <label className="checkbox-row">
                    <input
                      type="radio"
                      name="routing"
                      checked={form.explicit}
                      onChange={() => form.setExplicit(true)}
                    />
                    Choose specific targets
                  </label>
                </div>
                {loading ? (
                  <p role="status">Loading targets…</p>
                ) : form.explicit ? (
                  <div className="target-choices">
                    {form.available.map((target) => (
                      <label className="target-choice" key={target.id}>
                        <input
                          type="checkbox"
                          checked={form.selected.includes(target.id)}
                          onChange={(event) =>
                            form.setSelected((previous) =>
                              event.target.checked
                                ? [...previous, target.id]
                                : previous.filter((id) => id !== target.id),
                            )
                          }
                        />
                        <span>
                          <strong>{target.name}</strong>
                          <span className="small muted">
                            {hints.get(target.id) ?? target.kind}
                            {target.is_default ? " · Default" : ""}
                          </span>
                        </span>
                      </label>
                    ))}
                    {form.unavailableIds.map((id) => (
                      <label className="target-choice" key={id}>
                        <input
                          type="checkbox"
                          checked
                          onChange={() =>
                            form.setSelected((previous) =>
                              previous.filter((selected) => selected !== id),
                            )
                          }
                        />
                        <span>
                          <strong>{targets.find((target) => target.id === id)?.name ?? id}</strong>
                          <span className="small muted">Unavailable{hints.has(id) && ` · ${hints.get(id)}`}</span>
                        </span>
                      </label>
                    ))}
                  </div>
                ) : (
                  <p className="routing-help">
                    The server selects the union of all matching rules’ targets.
                    If no rule matches, it uses enabled default targets. The
                    receipt is rejected if there are no targets or any selected
                    target is unavailable. Check the stored message for the
                    actual targets and routing decision.
                  </p>
                )}
                {!loading && form.explicit && !form.explicitReady && (
                  <p className="routing-help">
                    {form.recovering
                      ? "These targets are unavailable for new sends, but you can still retry this unchanged draft."
                      : form.unavailableIds.length > 0
                        ? "Deselect unavailable targets before sending."
                        : form.available.length > 0
                          ? "Choose at least one target."
                          : "No available targets. Configure a supported target before selecting it."}
                  </p>
                )}
              </fieldset>
            </fieldset>
            {!loading && !form.available.length && !form.recovering && (
              <Feedback>
                No available targets.{" "}
                <button type="button" className="ghost" onClick={onTargets}>
                  Configure targets
                  <Icon name="arrow" />
                </button>
              </Feedback>
            )}
            <div className="form-actions">
              <button disabled={form.busy || loading || !form.canSubmit}>
                <Icon name="send" />
                {form.busy ? "Storing…" : "Store and queue"}
              </button>
              <span className="small muted">
                {form.explicit
                  ? `${form.selected.length} target${form.selected.length === 1 ? "" : "s"} selected`
                  : "Targets selected by the server at receipt"}
              </span>
            </div>
          </form>
        </section>
        <aside className="compose-guide">
          <h2>Receipt is not delivery</h2>
          <ol>
            <li>
              <strong>Receive</strong>
              <p>
                Your message and all selected deliveries are saved together.
              </p>
            </li>
            <li>
              <strong>Queue</strong>
              <p>
                Herald forwards in the background on scheduled scans.
              </p>
            </li>
            <li>
              <strong>Check results</strong>
              <p>
                Open the message to see each target’s result. Final failures
                stay available for manual retry.
              </p>
            </li>
          </ol>
          <p className="small muted">
            Explicit selection bypasses routing rules and default targets.
            Automatic selection uses enabled defaults only when no rule matches.
            Rules and default changes affect new receipts, not queued deliveries.
          </p>
        </aside>
      </div>
    </main>
  );
}
