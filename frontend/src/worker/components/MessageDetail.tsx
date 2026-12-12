import { useEffect, useRef } from "react";
import type { Message } from "../../lib/types";
import { isSupportedKind, renderedName, repeatedNames } from "../lib/targetAvailability";
import {
  countDeliveries,
  dateTime,
  deliveryErrorText,
  deliveryLabels,
  deliverySummary,
} from "../../lib/presentation";
import { Icon } from "../../components/Icon";
import { Feedback } from "../../components/Feedback";
import { retrySkipText } from "../hooks/useDeliveryRetry";
import type { RetrySelection } from "../hooks/useMessages";

interface MessageDetailProps {
  readonly id: string;
  readonly message?: Message;
  readonly error?: string;
  readonly opened: boolean;
  /** Move focus to the title; false when the detail is only restored after navigation. */
  readonly autoFocus: boolean;
  readonly deliveryFocus: { readonly deliveryId: string } | null;
  readonly onBack: () => void;
  readonly onReload: () => void;
  readonly onEditTarget: (targetId: string) => void;
  readonly editBusy: boolean;
  readonly retrying: string | null;
  readonly retryBusy: boolean;
  readonly retryBatchFull: boolean;
  readonly selectedRetries: readonly RetrySelection[];
  readonly onToggleRetry: (entry: RetrySelection) => void;
  readonly onRetry: (id: string) => void;
}

export function MessageDetail({
  id,
  message,
  error,
  opened,
  autoFocus,
  deliveryFocus,
  onBack,
  onReload,
  onEditTarget,
  editBusy,
  retrying,
  retryBusy,
  retryBatchFull,
  selectedRetries,
  onToggleRetry,
  onRetry,
}: MessageDetailProps) {
  const title = useRef<HTMLHeadingElement>(null);
  const handledDeliveryFocus = useRef<MessageDetailProps["deliveryFocus"]>(null);
  const ready = message !== undefined;
  useEffect(() => {
    if (opened && autoFocus && !deliveryFocus) title.current?.focus({ preventScroll: true });
  }, [opened, autoFocus, id, ready, deliveryFocus]);
  useEffect(() => {
    if (!deliveryFocus || handledDeliveryFocus.current === deliveryFocus || (!ready && !error)) return;
    // Each activation has its own request so detail refreshes do not move focus.
    handledDeliveryFocus.current = deliveryFocus;
    const heading = document.getElementById(`delivery-${deliveryFocus.deliveryId}`) ?? title.current;
    heading?.focus({ preventScroll: true });
    heading?.scrollIntoView({ block: "center" });
  }, [deliveryFocus, ready, error]);
  const back = (
    <button className="ghost back-to-list" onClick={onBack}>
      <Icon name="back" />
      Back to messages
    </button>
  );
  if (!message) {
    return (
      <section className="message-detail" aria-label="Message detail" aria-busy={!error}>
        {back}
        <h2 ref={title} tabIndex={-1} className="message-title">Message detail</h2>
        {error ? (
          <Feedback tone="error" onRetry={onReload}>
            {error === "message_not_found" ? "This message is no longer available." : `Couldn’t load the message. ${error}`}
          </Feedback>
        ) : (
          <p role="status" className="muted">Loading message…</p>
        )}
      </section>
    );
  }
  const summary = deliverySummary(countDeliveries(message.deliveries));
  const selectedIds = new Set(selectedRetries.map(({ id }) => id));
  const ambiguous = repeatedNames(message.deliveries.map(({ target_name }) => target_name));
  return (
    <section className="message-detail" aria-label="Message detail">
      {back}
      {error && <Feedback tone="error" onRetry={onReload}>Couldn’t update the message. {error}</Feedback>}
      <div className="detail-heading">
        <span className={`status ${summary.tone}`}>{summary.label}</span>
        <span className="small muted">Priority {message.priority}</span>
      </div>
      <h2 ref={title} tabIndex={-1} className="message-title">
        {message.title || "Untitled message"}
      </h2>
      <p className="small muted">
        Received{" "}
        <time dateTime={message.received_at}>
          {dateTime(message.received_at)}
        </time>
      </p>
      <div className="receipt-rail" aria-label="Receipt and delivery progress">
        <div>
          <Icon name="check" />
          <strong>Received</strong>
          <span>Stored safely</span>
        </div>
        <div>
          <Icon name="inbox" />
          <strong>Delivery queue</strong>
          <span>
            {summary.total} target{summary.total === 1 ? "" : "s"}
          </span>
        </div>
        <div
          className={
            summary.sent === summary.total && summary.total > 0
              ? "complete"
              : ""
          }
        >
          <Icon
            name={
              summary.sent === summary.total && summary.total > 0
                ? "check"
                : summary.failed
                  ? "alert"
                  : "clock"
            }
          />
          <strong>Delivered</strong>
          <span>
            {summary.sent} of {summary.total}
          </span>
        </div>
      </div>
      <section className="detail-body">
        <h3>Message</h3>
        <p className="message-body">{message.body}</p>
      </section>
      <section className="routing-decision stack" aria-label="Routing decision">
        <h3>Routing decision</h3>
        {message.routing_decision ? (
          <>
            <p>
              Selection: {message.routing_decision.mode === "explicit"
                ? "Explicit targets"
                : message.routing_decision.mode === "rules"
                  ? "Matching rules"
                  : "Default fallback (no matching rules)"}
            </p>
            <p className="small muted">
              Rules revision: {message.routing_decision.rules_revision ?? "Not applicable (explicit selection)"}
            </p>
            <p className="small muted">
              Matched rule IDs: {message.routing_decision.matched_rule_ids.length === 0 ? "None" : message.routing_decision.matched_rule_ids.map((id, index) => (
                <span key={id}>{index > 0 ? ", " : ""}<code>{id}</code></span>
              ))}
            </p>
            <p className="small muted">Recorded at receipt. Rule IDs and version are an explanation, not a historical copy of rule or target configuration. Final targets and current delivery states appear below.</p>
          </>
        ) : (
          <p className="small muted">No routing decision was recorded for this message.</p>
        )}
      </section>
      <section className="delivery-results">
        <div className="section-heading">
          <h3>Delivery results</h3>
          <span className="small muted">
            {summary.sent} of {summary.total} delivered
          </span>
        </div>
        <div className="deliveries">
          {message.deliveries.map((delivery) => (
            <article className="delivery" key={delivery.id}>
              <div className="section-heading">
                <h4 id={`delivery-${delivery.id}`} tabIndex={-1}>
                  {delivery.target_name}
                  {delivery.target_id && ambiguous.has(renderedName(delivery.target_name)) && (
                    <span className="identifier muted">{delivery.target_id}</span>
                  )}
                </h4>
                <span className={`status ${delivery.status}`}>
                  <Icon
                    name={
                      delivery.status === "sent"
                        ? "check"
                        : delivery.status === "failed"
                          ? "alert"
                          : "clock"
                    }
                    size={14}
                  />
                  {deliveryLabels[delivery.status]}
                </span>
              </div>
              <p className="small muted">
                {delivery.attempts} attempt{delivery.attempts === 1 ? "" : "s"}
                {delivery.completed_at
                  ? ` · Completed ${dateTime(delivery.completed_at)}`
                  : delivery.available_at && delivery.status === "retry"
                    ? ` · Next attempt ${dateTime(delivery.available_at)}`
                    : ""}
              </p>
              {delivery.last_error && (
                <p className="delivery-error">
                  {delivery.status === "pending" || delivery.status === "sending"
                    ? "Previous attempt: "
                    : delivery.status === "retry"
                      ? "Last attempt: "
                      : ""}
                  {deliveryErrorText(delivery.last_error)}{" "}
                  <code>{delivery.last_error}</code>
                </p>
              )}
              {delivery.status === "failed" && (delivery.target_id !== null ? (
                <div className="delivery-actions">
                  {isSupportedKind(delivery.kind) && (
                    <button
                      type="button"
                      className="secondary"
                      disabled={retryBusy && !editBusy}
                      aria-disabled={editBusy || undefined}
                      aria-describedby={`delivery-${delivery.id}`}
                      onClick={() => !editBusy && delivery.target_id && onEditTarget(delivery.target_id)}
                    >
                      Edit target
                    </button>
                  )}
                  <button
                    id={`retry-${delivery.id}`}
                    className="secondary"
                    disabled={retryBusy}
                    onClick={() => onRetry(delivery.id)}
                  >
                    <Icon name="refresh" />
                    {retrying === delivery.id ? "Queuing…" : "Retry failed delivery"}
                  </button>
                  <label className="checkbox-row">
                    <input
                      type="checkbox"
                      aria-describedby={`delivery-${delivery.id}`}
                      checked={selectedIds.has(delivery.id)}
                      disabled={retryBusy || (retryBatchFull && !selectedIds.has(delivery.id))}
                      onChange={() => delivery.target_id !== null && onToggleRetry({
                        id: delivery.id,
                        targetId: delivery.target_id,
                        attempts: delivery.attempts,
                        messageId: message.id,
                        messageTitle: message.title || "Untitled message",
                        targetName: delivery.target_name,
                      })}
                    />
                    Select for batch retry
                  </label>
                </div>
              ) : (
                <p className="small muted">{retrySkipText.target_unavailable}</p>
              ))}
            </article>
          ))}
        </div>
      </section>
      <details className="message-identifiers">
        <summary>Message ID</summary>
        <code className="identifier">{message.id}</code>
      </details>
      <p className="small muted detail-note">
        Received confirms durable storage, not delivery. Only final failed
        deliveries with a saved target can be retried manually.
      </p>
    </section>
  );
}
