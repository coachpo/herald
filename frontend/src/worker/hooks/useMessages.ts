import { useCallback, useEffect, useRef, useState, type Dispatch, type SetStateAction } from "react";
import { api, ApiError, errorText } from "../../lib/api";
import { usePolling } from "../../hooks/usePolling";
import type { Message, MessagePage } from "../../lib/types";

type Report = (error: unknown) => void;
type Read<T> = {
  path: string;
  value?: T;
  updatedAt?: Date;
  error?: string;
  refreshing?: boolean;
};

function useRead<T>(token: string, path: string | null, report: Report, refresh: number) {
  const [read, setRead] = useState<Read<T>>();
  const current = read?.path === path ? read : undefined;
  const request = useRef<AbortController | null>(null);
  const load = useCallback(async (background = false) => {
    if (!path || (background && request.current)) return;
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
      if (!controller.signal.aborted) setRead({ path, value, updatedAt: new Date() });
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
};

export const latestHistory: HistoryView = {
  onlyFailed: false, cursors: [], selectedId: null, detailOpen: false, focusDetail: false,
  retrySelection: [],
};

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
  const read = useRead<MessagePage>(token, `/messages?${query}`, report, refresh);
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

export function useMessageDetail(token: string, id: string | null, report: Report, refresh: number) {
  const read = useRead<Message>(token, id === null ? null : `/messages/${encodeURIComponent(id)}`, report, refresh);
  // Attempts and retry times can change without changing the summary counts.
  const hasActiveDelivery = read.value?.deliveries.some(({ status }) =>
    status === "pending" || status === "sending" || status === "retry");
  useBackgroundRefresh(read.load, hasActiveDelivery === true);
  return read;
}
