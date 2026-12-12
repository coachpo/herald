import { useEffect, useRef, useState, useSyncExternalStore, type Dispatch, type SetStateAction } from "react";
import { useMessageDetail, useMessages, type HistoryView } from "./hooks/useMessages";
import { retrySkipText, useDeliveryRetry } from "./hooks/useDeliveryRetry";
import { useTargets } from "./hooks/useTargets";
import type { RoutingManager } from "../hooks/useRouting";
import type { Target } from "../lib/types";
import { dateTime, deliverySummary } from "../lib/presentation";
import { MessageDetail } from "./components/MessageDetail";
import { TargetEditor } from "./components/TargetForm";
import { SchedulerNotice, schedulerNeedsNotice } from "./components/SchedulerNotice";
import type { HealthState } from "./hooks/useHealth";
import { Feedback } from "../components/Feedback";
import { Icon } from "../components/Icon";

interface MessagesProps {
  readonly token: string;
  readonly report: (error: unknown) => void;
  readonly targets: readonly Target[];
  readonly reloadTargets: (signal?: AbortSignal) => Promise<Target[] | undefined>;
  readonly routing: RoutingManager;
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
  targets,
  reloadTargets,
  routing,
  health,
  view,
  setView,
  onCompose,
}: MessagesProps) {
  const { selectedId, detailOpen, retrySelection } = view;
  const select = (id: string | null, open: boolean) =>
    setView((previous) => ({ ...previous, selectedId: id, detailOpen: open, focusDetail: open }));
  const compact = useSyncExternalStore(subscribeLayout, isCompact);
  const listScroll = useRef(0);
  const selectedButton = useRef<HTMLButtonElement | null>(null);
  const [refresh, setRefresh] = useState(0);
  const [deliveryFocus, setDeliveryFocus] = useState<{ messageId: string; deliveryId: string } | null>(null);
  const history = useMessages(token, report, refresh, view, setView);
  const { page, onlyFailed, loading, error, refreshing, updatedAt } = history;
  const currentId = selectedId ?? page.messages[0]?.id ?? null;
  const detailId = !compact || detailOpen ? currentId : null;
  const summaryCounts = page.messages.find((message) => message.id === detailId)?.delivery_counts;
  const stamp = summaryCounts ? JSON.stringify(summaryCounts) : null;
  const detail = useMessageDetail(token, detailId, report, refresh);
  const invalidateTarget = (targetId: string) => {
    detail.markTargetDeleted(targetId);
    setView((previous) => ({
      ...previous, retrySelection: previous.retrySelection.filter((entry) => entry.targetId !== targetId),
    }));
  };
  const editor = useTargets({
    token, reload: reloadTargets, checkLatest: routing.checkLatest, report, editContext: detailId,
    onMissing: (targetId) => {
      invalidateTarget(targetId);
      setRefresh((value) => value + 1);
    },
  });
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

  // A new receipt opens this view; check at once whether scans will pick it up.
  const { reload: reloadHealth } = health;
  useEffect(() => reloadHealth(), [reloadHealth]);
  // While the warning shows, recheck with each history update so it clears in step.
  const warning = schedulerNeedsNotice(health.health);
  useEffect(() => {
    if (warning && updatedAt) reloadHealth();
  }, [warning, updatedAt, reloadHealth]);

  // Keep the receipt on screen during a repair or retry, even if a refresh
  // moves it off the current page or removes it from the failed filter.
  const keepReceipt = () => {
    if (detailId !== null) {
      setView((previous) => previous.selectedId === null ? { ...previous, selectedId: detailId } : previous);
    }
  };
  const editTarget = (targetId: string) => {
    keepReceipt();
    void editor.edit(targetId);
  };
  const retry = useDeliveryRetry({
    token, message: detail.value, selection: retrySelection, setView, report,
    beforeAttempt: keepReceipt,
    onMissing: invalidateTarget,
    refresh: (queued) => {
      // Re-read the current page and selection, not the ones at button press.
      if (queued.length) detail.markQueued(queued);
      setRefresh((value) => value + 1);
      reloadHealth();
    },
  });
  const resetSelection = () => {
    setDeliveryFocus(null);
    select(null, false);
  };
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
    setDeliveryFocus(null);
    setView((previous) => ({ ...previous, detailOpen: false }));
    requestAnimationFrame(() => {
      window.scrollTo({ top: listScroll.current });
      (selectedButton.current ?? document.querySelector<HTMLElement>("main h1"))
        ?.focus({ preventScroll: true });
    });
  };
  const openMessage = (id: string, deliveryId?: string) => {
    listScroll.current = window.scrollY;
    setDeliveryFocus(deliveryId === undefined ? null : { messageId: id, deliveryId });
    select(id, true);
    if (compact && deliveryId === undefined) window.scrollTo({ top: 0 });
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
        onClick={() => openMessage(message.id)}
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
      {editor.notice && <Feedback tone={editor.notice.tone}>{editor.notice.text}</Feedback>}
      {editor.listError && (
        <Feedback tone="error" onRetry={editor.needsRefresh ? () => void editor.refresh() : undefined}>
          {editor.listError}
        </Feedback>
      )}
      <TargetEditor manager={editor} targets={targets} latestRules={routing.latestRules} />
      {retrySelection.length > 0 && (
        <div className="retry-selection" role="group" aria-label="Batch retry">
          <div className="retry-selection-count">
            <span role="status">
              {retrySelection.length} failed {retrySelection.length === 1 ? "delivery" : "deliveries"} selected
            </span>
            {retry.atLimit && <span className="small muted">Batch limit reached.</span>}
          </div>
          <button className="secondary" disabled={retry.busy || editor.busy !== null} onClick={retry.retrySelected}>
            <Icon name="refresh" />
            {retry.batchPending ? "Queuing selected deliveries…" : "Retry selected deliveries"}
          </button>
          <button className="ghost" disabled={retry.busy} onClick={retry.clearSelection}>
            Clear selection
          </button>
        </div>
      )}
      {retry.notice && (
        <div className="retry-outcome" tabIndex={-1} ref={retry.outcome}>
          <Feedback tone={retry.notice.skipped.length ? "warning" : "info"}>
            {retry.notice.text}
            {retry.notice.skipped.length > 0 && (
              <>
                <p>{retry.notice.skipped.length} skipped:</p>
                <ul>
                  {retry.notice.skipped.map(({ id, messageId, messageTitle, targetName, reason }) => (
                    <li key={id}>
                      <strong>{messageTitle} · {targetName}</strong> — {retrySkipText[reason]}{" "}
                      <button type="button" className="ghost" onClick={() => openMessage(messageId, id)}>
                        Open delivery <code className="identifier">{id}</code>
                      </button>
                    </li>
                  ))}
                </ul>
              </>
            )}
          </Feedback>
        </div>
      )}
      {retry.error && (
        <div tabIndex={-1} ref={retry.outcome}>
          <Feedback tone="error">{retry.error}</Feedback>
        </div>
      )}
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
              deliveryFocus={deliveryFocus?.messageId === detailId ? deliveryFocus : null}
              onBack={back}
              onReload={() => void loadDetail()}
              onEditTarget={editTarget}
              editBusy={editor.busy !== null || editor.needsRefresh}
              retrying={retry.retrying}
              retryBusy={retry.busy || editor.busy !== null}
              retryBatchFull={retry.atLimit}
              selectedRetries={retrySelection}
              onToggleRetry={retry.toggle}
              onRetry={retry.retryOne}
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
