import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { useMessageDetail, useMessages } from "./hooks/useMessages";
import { api, errorText } from "../lib/api";
import { dateTime, deliverySummary } from "../lib/presentation";
import { MessageDetail } from "./components/MessageDetail";
import { Feedback } from "../components/Feedback";
import { Icon } from "../components/Icon";

interface MessagesProps {
  readonly token: string;
  readonly report: (error: unknown) => void;
  readonly onCompose: () => void;
  readonly receiptId: string | null;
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
  onCompose,
  receiptId,
}: MessagesProps) {
  const [onlyFailed, setOnlyFailed] = useState(false);
  const [selectedId, setSelectedId] = useState(receiptId);
  const [detailOpen, setDetailOpen] = useState(receiptId !== null);
  const compact = useSyncExternalStore(subscribeLayout, isCompact);
  const listScroll = useRef(0);
  const selectedButton = useRef<HTMLButtonElement | null>(null);
  const [refresh, setRefresh] = useState(0);
  const [notice, setNotice] = useState("");
  const [retryError, setRetryError] = useState("");
  const [retrying, setRetrying] = useState<string | null>(null);
  const retryRequest = useRef<AbortController | null>(null);
  const history = useMessages(token, report, refresh);
  const { page, loading, error, refreshing, updatedAt } = history;
  const failures = page.messages.filter((message) => message.delivery_counts.failed > 0);
  const visible = onlyFailed ? failures : page.messages;
  const currentId = selectedId ?? visible[0]?.id ?? null;
  const detailId = !compact || detailOpen ? currentId : null;
  const detail = useMessageDetail(token, detailId, report, refresh);
  const { load: loadDetail } = detail;
  const summaryCounts = page.messages.find((message) => message.id === detailId)?.delivery_counts;
  const stamp = summaryCounts ? JSON.stringify(summaryCounts) : null;
  const lastSummary = useRef<{ id: string | null; stamp: string | null }>(null);

  useEffect(() => {
    // Poll summaries, not the full body. Refresh the selected detail when the
    // observed delivery counts change.
    const previous = lastSummary.current;
    lastSummary.current = { id: detailId, stamp };
    if (previous?.id === detailId && previous.stamp && stamp && previous.stamp !== stamp) {
      void loadDetail();
    }
  }, [detailId, stamp, loadDetail]);

  useEffect(() => () => retryRequest.current?.abort(), []);

  const retry = async (id: string) => {
    if (retryRequest.current) return;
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
    } catch (failure) {
      if (controller.signal.aborted) return;
      setRetryError(errorText(failure));
      report(failure);
    } finally {
      if (!controller.signal.aborted) {
        retryRequest.current = null;
        setRetrying(null);
      }
    }
  };
  const resetSelection = () => {
    setSelectedId(null);
    setDetailOpen(false);
  };
  const filter = (failed: boolean) => {
    if (onlyFailed === failed) return;
    setOnlyFailed(failed);
    resetSelection();
  };
  const reload = () => {
    void history.load();
    void loadDetail();
  };
  const back = () => {
    setDetailOpen(false);
    requestAnimationFrame(() => {
      window.scrollTo({ top: listScroll.current });
      (selectedButton.current ?? document.querySelector<HTMLElement>("main h1"))
        ?.focus({ preventScroll: true });
    });
  };
  const messageList = loading && page.messages.length === 0 ? (
    <div className="message-skeleton" role="status" aria-label="Loading messages">
      <span>Loading your inbox…</span>
      {[0, 1, 2].map((row) => (
        <div className="skeleton-row" key={row}>
          <i />
          <i />
          <i />
        </div>
      ))}
    </div>
  ) : visible.length === 0 ? (
    <section className="empty-state">
      <Icon name="inbox" size={28} />
      <h2>
        {onlyFailed
          ? "No failed deliveries on this page"
          : error
            ? "Messages unavailable"
            : "Your inbox is ready"}
      </h2>
      <p className="muted">
        {onlyFailed
          ? "Other pages may still contain failed deliveries. Browse older history or view all messages."
          : error
            ? "Try refreshing to load your message history."
            : "Send your first message, or connect a script with your ingest token."}
      </p>
      <button
        className="secondary"
        onClick={onlyFailed ? () => filter(false) : error ? reload : onCompose}
      >
        {onlyFailed ? "View all messages" : error ? "Refresh messages" : "Send a message"}
      </button>
    </section>
  ) : visible.map((message) => {
    const summary = deliverySummary(message.delivery_counts);
    return (
      <button
        key={message.id}
        ref={currentId === message.id ? selectedButton : undefined}
        className="message-row"
        aria-pressed={currentId === message.id}
        onClick={() => {
          listScroll.current = window.scrollY;
          setSelectedId(message.id);
          setDetailOpen(true);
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
        <div className="filter-tabs" aria-label="Message filters">
          <button
            aria-pressed={!onlyFailed}
            onClick={() => filter(false)}
          >
            All messages <span>{page.messages.length}</span>
          </button>
          <button
            aria-pressed={onlyFailed}
            onClick={() => filter(true)}
          >
            Failed on this page <span>{failures.length}</span>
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
        <span>
          {loading
            ? "Loading messages…"
            : `${visible.length} message${visible.length === 1 ? "" : "s"} on this page`}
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
      {notice && <Feedback tone="info">{notice}</Feedback>}
      {retryError && <Feedback tone="error">Couldn’t retry the delivery. {retryError}</Feedback>}
      {visible.length > 0 || detailId !== null ? (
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
