import { useEffect, useRef, useState, useSyncExternalStore, type Dispatch, type SetStateAction } from "react";
import { useMessageDetail, useMessages, type HistoryView } from "./hooks/useMessages";
import { api, ApiError, errorText } from "../lib/api";
import { dateTime, deliverySummary } from "../lib/presentation";
import { MessageDetail } from "./components/MessageDetail";
import { SchedulerNotice, schedulerNeedsNotice } from "./components/SchedulerNotice";
import type { HealthState } from "./hooks/useHealth";
import { Feedback } from "../components/Feedback";
import { Icon } from "../components/Icon";

interface MessagesProps {
  readonly token: string;
  readonly report: (error: unknown) => void;
  readonly health: HealthState;
  readonly view: HistoryView;
  readonly setView: Dispatch<SetStateAction<HistoryView>>;
  readonly onCompose: () => void;
}

const compactQuery = "(max-width: 1100px)";
const isCompact = () => window.matchMedia(compactQuery).matches;
function subscribeLayout(change: () => void) {
  const media = window.matchMedia(compactQuery);
  media.addEventListener("change", change);
  return () => media.removeEventListener("change", change);
}

export function Messages({
  token,
  report,
  health,
  view,
  setView,
  onCompose,
}: MessagesProps) {
  const { selectedId, detailOpen } = view;
  const select = (id: string | null, open: boolean) =>
    setView((previous) => ({ ...previous, selectedId: id, detailOpen: open, focusDetail: open }));
  const compact = useSyncExternalStore(subscribeLayout, isCompact);
  const listScroll = useRef(0);
  const selectedButton = useRef<HTMLButtonElement | null>(null);
  const [refresh, setRefresh] = useState(0);
  const [notice, setNotice] = useState("");
  const [retryError, setRetryError] = useState("");
  const [retrying, setRetrying] = useState<string | null>(null);
  const retryRequest = useRef<AbortController | null>(null);
  const history = useMessages(token, report, refresh, view, setView);
  const { page, onlyFailed, loading, error, refreshing, updatedAt } = history;
  const currentId = selectedId ?? page.messages[0]?.id ?? null;
  const detailId = !compact || detailOpen ? currentId : null;
  const summaryCounts = page.messages.find((message) => message.id === detailId)?.delivery_counts;
  const stamp = summaryCounts ? JSON.stringify(summaryCounts) : null;
  const detail = useMessageDetail(token, detailId, report, refresh);
  const { load: loadDetail } = detail;
  const lastSummary = useRef<{ id: string | null; stamp: string | null }>(null);

  useEffect(() => {
    // Refresh detail when its summary counts change, including when a receipt
    // enters or leaves the current page of failed deliveries.
    const previous = lastSummary.current;
    lastSummary.current = { id: detailId, stamp };
    if (previous?.id === detailId && previous.stamp !== stamp && (onlyFailed || (previous.stamp && stamp))) {
      void loadDetail();
    }
  }, [detailId, stamp, onlyFailed, loadDetail]);

  useEffect(() => () => retryRequest.current?.abort(), []);
  // A new receipt opens this view; check at once whether scans will pick it up.
  const { reload: reloadHealth } = health;
  useEffect(() => reloadHealth(), [reloadHealth]);
  // While the warning shows, recheck with each history update so it clears in step.
  const warning = schedulerNeedsNotice(health.health);
  useEffect(() => {
    if (warning && updatedAt) reloadHealth();
  }, [warning, updatedAt, reloadHealth]);

  const retry = async (id: string) => {
    if (retryRequest.current) return;
    // Keep an automatically selected detail visible if retry removes its row.
    if (onlyFailed) setView((previous) => ({ ...previous, selectedId: detailId }));
    const controller = new AbortController();
    retryRequest.current = controller;
    setRetrying(id);
    setRetryError("");
    setNotice("");
    try {
      await api(token, `/deliveries/${encodeURIComponent(id)}/retry`, {
        method: "POST",
        signal: controller.signal,
      });
      if (controller.signal.aborted) return;
      setNotice("Failed delivery queued for another attempt. This is not yet a successful delivery.");
      // Re-read the current page and selection, not the ones at button press.
      setRefresh((value) => value + 1);
      // The delivery is due again; show at once whether a scan will pick it up.
      reloadHealth();
      // Its retry button goes away once it is queued; keep focus on the delivery.
      document.getElementById(`delivery-${id}`)?.focus();
    } catch (failure) {
      if (controller.signal.aborted) return;
      const changed = failure instanceof ApiError && failure.message === "only_failed_deliveries_can_retry";
      setRetryError(changed
        ? "This delivery is no longer failed, so there is nothing to retry. Its current state is shown below."
        : failure instanceof ApiError && failure.message === "delivery_not_found"
          ? "This delivery no longer exists."
          : errorText(failure));
      // Another session or the scheduler changed it; show where it is now.
      if (changed) setRefresh((value) => value + 1);
      // Refocus the button once it is enabled again, or the delivery if it is no longer failed.
      requestAnimationFrame(() => document.getElementById(changed ? `delivery-${id}` : `retry-${id}`)?.focus());
      report(failure);
    } finally {
      if (!controller.signal.aborted) {
        retryRequest.current = null;
        setRetrying(null);
      }
    }
  };
  const resetSelection = () => select(null, false);
  const filter = (failed: boolean) => {
    if (onlyFailed === failed) return;
    history.filter(failed);
    resetSelection();
  };
  const reload = () => {
    void history.load();
    void loadDetail();
    reloadHealth();
  };
  const back = () => {
    setView((previous) => ({ ...previous, detailOpen: false }));
    requestAnimationFrame(() => {
      window.scrollTo({ top: listScroll.current });
      (selectedButton.current ?? document.querySelector<HTMLElement>("main h1"))
        ?.focus({ preventScroll: true });
    });
  };
  const messageList = loading && page.messages.length === 0 ? (
    <div className="message-skeleton" aria-hidden="true">
      <span>Loading your inbox…</span>
      {[0, 1, 2].map((row) => (
        <div className="skeleton-row" key={row}>
          <i />
          <i />
          <i />
        </div>
      ))}
    </div>
  ) : page.messages.length === 0 ? (
    <section className="empty-state">
      <Icon name="inbox" size={28} />
      <h2>
        {error
          ? "Messages unavailable"
          : onlyFailed
            ? history.before ? "No older failed deliveries" : "No failed deliveries"
            : "Your inbox is ready"}
      </h2>
      <p className="muted">
        {error
          ? "Try refreshing to load your message history."
          : onlyFailed
            ? history.before
              ? "Check newer messages for failed deliveries."
              : "Messages appear here when a delivery fails and Herald stops retrying it automatically."
            : "Send your first message, or connect a script with your ingest token."}
      </p>
      <button
        className="secondary"
        onClick={error ? reload : onlyFailed ? () => filter(false) : onCompose}
      >
        {error ? "Refresh messages" : onlyFailed ? "View all messages" : "Send a message"}
      </button>
    </section>
  ) : page.messages.map((message) => {
    const summary = deliverySummary(message.delivery_counts);
    return (
      <button
        key={message.id}
        ref={currentId === message.id ? selectedButton : undefined}
        className="message-row"
        aria-pressed={currentId === message.id}
        onClick={() => {
          listScroll.current = window.scrollY;
          select(message.id, true);
          if (compact) window.scrollTo({ top: 0 });
        }}
      >
        <span className="message-row-heading">
          <strong>{message.title_preview || "Untitled message"}</strong>
          <Icon name="arrow" size={16} />
        </span>
        <span className="message-excerpt">{message.body_preview}</span>
        <span className="message-row-meta">
          <time dateTime={message.received_at}>{dateTime(message.received_at)}</time>
          <span>Priority {message.priority}</span>
        </span>
        <span className="message-row-result">
          <span className={`status ${summary.tone}`}>{summary.label}</span>
          <span>{summary.sent} of {summary.total} delivered</span>
        </span>
      </button>
    );
  });
  return (
    <main
      id="main-content"
      className={`messages-page${detailOpen ? " inspecting" : ""}`}
    >
      <div className="page-heading">
        <div>
          <h1 tabIndex={-1}>
            <span className="list-title">Messages</span>
            <span className="inspection-title">Message detail</span>
          </h1>
          <p className="muted">Every receipt. Every delivery.</p>
        </div>
        <button onClick={onCompose}>
          <Icon name="plus" />
          New message
        </button>
      </div>
      <div className="history-toolbar">
        <div className="filter-tabs" role="group" aria-label="Message filters">
          <button
            aria-pressed={!onlyFailed}
            onClick={() => filter(false)}
          >
            All messages
          </button>
          <button
            aria-pressed={onlyFailed}
            onClick={() => filter(true)}
          >
            Failed deliveries
          </button>
        </div>
        <button
          className="ghost refresh-button"
          aria-label="Refresh messages"
          onClick={reload}
          disabled={refreshing}
        >
          <Icon name="refresh" />
          <span>{refreshing ? "Refreshing…" : "Refresh"}</span>
        </button>
      </div>
      <div className="history-meta small muted">
        <span role="status">
          {loading
            ? "Loading messages…"
            : error && !updatedAt
              ? "Messages unavailable"
              : `${page.messages.length} message${page.messages.length === 1 ? "" : "s"} on this page`}
          {history.before ? " · Older history" : " · Latest history"}
        </span>
        <span>
          Updates every 4 seconds
          {updatedAt
            ? ` · ${updatedAt.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" })}`
            : ""}
        </span>
      </div>
      {error && (
        <Feedback tone="error" onRetry={reload}>
          Couldn’t update messages. {error}
          {updatedAt ? ` Last updated ${updatedAt.toLocaleTimeString()}.` : ""}
        </Feedback>
      )}
      <SchedulerNotice health={health.health} />
      {notice && <Feedback tone="info">{notice}</Feedback>}
      {retryError && <Feedback tone="error">Couldn’t retry the delivery. {retryError}</Feedback>}
      {page.messages.length > 0 || detailId !== null ? (
        <div className={`inbox-layout${detailOpen ? " has-detail" : ""}`}>
          <section className="message-list" aria-label="Message history">
            {messageList}
          </section>
          {detailId && (
            <MessageDetail
              id={detailId}
              message={detail.value}
              error={detail.error}
              opened={detailOpen}
              autoFocus={view.focusDetail}
              onBack={back}
              onReload={() => void loadDetail()}
              retrying={retrying}
              onRetry={(id) => void retry(id)}
            />
          )}
        </div>
      ) : messageList}
      <div className="pagination">
        <button
          className="secondary"
          disabled={!history.before || loading}
          onClick={() => {
            resetSelection();
            history.newer();
            window.scrollTo({ top: 0 });
          }}
        >
          <Icon name="back" />
          Newer messages
        </button>
        <span className="small muted">Up to 50 per page</span>
        <button
          className="secondary"
          disabled={!page.next_cursor || loading}
          onClick={() => {
            resetSelection();
            history.older();
            window.scrollTo({ top: 0 });
          }}
        >
          Older messages
          <Icon name="arrow" />
        </button>
      </div>
    </main>
  );
}
