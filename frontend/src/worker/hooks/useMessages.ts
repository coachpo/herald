import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type Dispatch, type SetStateAction } from "react";
import { api, ApiError, errorText } from "../../lib/api";
import { usePolling } from "../../hooks/usePolling";
import type { Message, MessagePage, Target } from "../../lib/types";

type Report = (error: unknown) => void;
type Read<T> = {
  path: string;
  value?: T;
  updatedAt?: Date;
  error?: string;
  refreshing?: boolean;
};

function useRead<T>(token: string, path: string | null, report: Report, refresh: number, onRead?: (value: T) => void) {
  const [read, setRead] = useState<Read<T>>();
  const current = read?.path === path ? read : undefined;
  const request = useRef<AbortController | null>(null);
  const observer = useRef(onRead);
  useLayoutEffect(() => { observer.current = onRead; }, [onRead]);
  const load = useCallback(async (background = false) => {
    if (!path || (background && request.current)) return;
    // Reconcile against the selection when the request starts, not against
    // selections made after the server took its snapshot.
    const reconcile = observer.current;
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    if (!background) {
      setRead((previous) => ({
        ...(previous?.path === path ? previous : {}),
        path,
        refreshing: true,
      }));
    }

    try {
      const value = await api<T>(token, path, {
        signal: controller.signal,
        priority: background ? "low" : "auto",
      });
      if (!controller.signal.aborted) {
        setRead({ path, value, updatedAt: new Date() });
        reconcile?.(value);
      }
    } catch (failure) {
      if (controller.signal.aborted) return;
      const missing = failure instanceof ApiError && failure.status === 404;
      setRead((previous) => ({
        ...(previous?.path === path && !missing ? previous : {}),
        path,
        refreshing: false,
        error: errorText(failure),
      }));
      report(failure);
    } finally {
      if (request.current === controller) request.current = null;
    }
  }, [token, path, report]);

  useEffect(() => {
    void load();
    return () => {
      request.current?.abort();
      request.current = null;
    };
  }, [load, refresh]);

  return {
    value: current?.value,
    updatedAt: current?.updatedAt,
    error: current?.error,
    loading: !!path && !current?.value && !current?.error,
    refreshing: current?.refreshing ?? false,
    updateValue: (change: (value: T) => T) => setRead((previous) =>
      previous?.value === undefined ? previous : { ...previous, value: change(previous.value) }),
    load,
  };
}

const emptyPage: MessagePage = { messages: [], next_cursor: null };
const historyPollMs = 4000;

function useBackgroundRefresh(load: (background: boolean) => Promise<void>, active: boolean) {
  const poll = useCallback(() => void load(true), [load]);
  usePolling(poll, historyPollMs, active);
}

export type RetrySelection = {
  readonly id: string;
  readonly attempts: number;
  readonly targetId: string;
  readonly messageId: string;
  readonly messageTitle: string;
  readonly targetName: string;
};

/** Where the operator is in history; it outlives the view so a round trip keeps it. */
export type HistoryView = {
  readonly onlyFailed: boolean;
  readonly cursors: readonly string[];
  readonly selectedId: string | null;
  readonly detailOpen: boolean;
  /** The operator just opened this receipt, so its detail takes focus once loaded. */
  readonly focusDetail: boolean;
  readonly retrySelection: readonly RetrySelection[];
  readonly missingTargetIds: ReadonlySet<string>;
};

export const latestHistory: HistoryView = {
  onlyFailed: false, cursors: [], selectedId: null, detailOpen: false, focusDetail: false,
  retrySelection: [], missingTargetIds: new Set(),
};

// Deletion keeps the failure count unchanged. Remember the IDs so an older
// detail response cannot offer those deliveries for selection again.
function withoutTargets(view: HistoryView, ids: Iterable<string>): HistoryView {
  const missingTargetIds = new Set([...view.missingTargetIds, ...ids]);
  if (missingTargetIds.size === view.missingTargetIds.size) return view;
  return {
    ...view,
    missingTargetIds,
    retrySelection: view.retrySelection.filter(({ targetId }) => !missingTargetIds.has(targetId)),
  };
}

export function useHistoryView() {
  const [history, setHistory] = useState<HistoryView>(latestHistory);
  const selection = useRef(history.retrySelection);
  useLayoutEffect(() => { selection.current = history.retrySelection; }, [history.retrySelection]);

  const onTargetMissing = useCallback((targetId: string) => {
    setHistory((previous) => withoutTargets(previous, [targetId]));
  }, []);
  // A list can predate a newly created target. Check only IDs selected before the read.
  const reconcileTargets = useCallback(async (request: Promise<Target[] | undefined>) => {
    const selected = selection.current;
    const targets = await request;
    if (targets && selected.length) {
      const missing = new Set(selected.map(({ targetId }) => targetId));
      for (const { id } of targets) missing.delete(id);
      if (missing.size) setHistory((previous) => withoutTargets(previous, missing));
    }
    return targets;
  }, []);

  return { history, setHistory, onTargetMissing, reconcileTargets };
}

export function useMessages(
  token: string,
  report: Report,
  refresh: number,
  view: HistoryView,
  setView: Dispatch<SetStateAction<HistoryView>>,
) {
  const { onlyFailed, cursors } = view;
  const before = cursors[cursors.length - 1];
  const query = new URLSearchParams({ limit: "50" });
  if (onlyFailed) query.set("delivery_status", "failed");
  if (before) query.set("before", before);
  const read = useRead<MessagePage>(token, `/messages?${query}`, report, refresh, (page) => {
    if (!view.retrySelection.length) return;
    // Absence from a live or filtered page proves nothing about other receipts.
    const cleared = new Set(page.messages.filter((row) => row.delivery_counts.failed === 0).map((row) => row.id));
    const obsolete = new Set(view.retrySelection.filter((entry) => cleared.has(entry.messageId)));
    if (obsolete.size) setView((previous) => ({
      ...previous, retrySelection: previous.retrySelection.filter((entry) => !obsolete.has(entry)),
    }));
  });
  const page = read.value ?? emptyPage;
  useBackgroundRefresh(read.load, true);

  return {
    ...read,
    page,
    before,
    onlyFailed,
    filter: (failed: boolean) => setView((previous) => failed === previous.onlyFailed
      ? previous
      : { ...previous, onlyFailed: failed, cursors: [] }),
    newer: () => setView((previous) => ({ ...previous, cursors: previous.cursors.slice(0, -1) })),
    older: () => {
      const next = page.next_cursor;
      if (next) setView((previous) => ({ ...previous, cursors: [...previous.cursors, next] }));
    },
  };
}

export function useMessageDetail(
  token: string, id: string | null, report: Report, refresh: number, missingTargetIds: ReadonlySet<string>,
) {
  const read = useRead<Message>(token, id === null ? null : `/messages/${encodeURIComponent(id)}`, report, refresh);
  const value = useMemo(() => {
    const message = read.value;
    if (!message || !missingTargetIds.size) return message;
    return {
      ...message,
      deliveries: message.deliveries.map((delivery) =>
        delivery.target_id !== null && missingTargetIds.has(delivery.target_id)
          ? { ...delivery, target_id: null } : delivery),
    };
  }, [read.value, missingTargetIds]);
  // Attempts and retry times can change without changing the summary counts.
  const hasActiveDelivery = read.value?.deliveries.some(({ status }) =>
    status === "pending" || status === "sending" || status === "retry");
  useBackgroundRefresh(read.load, hasActiveDelivery === true);
  // A confirmed retry supersedes the last failed state, even if the next
  // detail read fails. Keep polling until the new cycle actually finishes.
  const markQueued = (queued: readonly Pick<RetrySelection, "id" | "attempts">[]) => {
    // The confirmation may arrive after a later attempt has already failed.
    const attempts = new Map(queued.map((delivery) => [delivery.id, delivery.attempts]));
    read.updateValue((message) => ({
      ...message,
      deliveries: message.deliveries.map((delivery) =>
        delivery.status === "failed" && delivery.target_id !== null &&
        attempts.get(delivery.id) === delivery.attempts
          ? { ...delivery, status: "pending", cycle_attempts: 0, completed_at: null }
          : delivery),
    }));
  };
  return { ...read, value, markQueued };
}
