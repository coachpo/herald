import { useCallback, useEffect, useRef, useState } from "react";
import { api, ApiError, errorText } from "../../lib/api";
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

function usePolling(load: (background: boolean) => Promise<void>, active: boolean) {
  useEffect(() => {
    if (!active) return;
    const interval = window.setInterval(() => void load(true), 4000);
    return () => window.clearInterval(interval);
  }, [active, load]);
}

export function useMessages(token: string, report: Report, refresh: number) {
  const [{ onlyFailed, cursors }, setHistory] = useState<{ onlyFailed: boolean; cursors: string[] }>({
    onlyFailed: false,
    cursors: [],
  });
  const before = cursors[cursors.length - 1];
  const query = new URLSearchParams({ limit: "50" });
  if (onlyFailed) query.set("delivery_status", "failed");
  if (before) query.set("before", before);
  const read = useRead<MessagePage>(token, `/messages?${query}`, report, refresh);
  const page = read.value ?? emptyPage;
  usePolling(read.load, true);

  return {
    ...read,
    page,
    before,
    onlyFailed,
    filter: (failed: boolean) => setHistory((previous) => failed === previous.onlyFailed
      ? previous
      : { onlyFailed: failed, cursors: [] }),
    newer: () => setHistory((previous) => ({ ...previous, cursors: previous.cursors.slice(0, -1) })),
    older: () => {
      const next = page.next_cursor;
      if (next) setHistory((previous) => ({ ...previous, cursors: [...previous.cursors, next] }));
    },
  };
}

export function useMessageDetail(token: string, id: string | null, report: Report, refresh: number, followOffPage: boolean) {
  const read = useRead<Message>(token, id === null ? null : `/messages/${encodeURIComponent(id)}`, report, refresh);
  // An open receipt can leave failed history as soon as its last failure is
  // requeued. Follow active attempts there until they are terminal again.
  const hasActiveDelivery = read.value?.deliveries.some(({ status }) =>
    status === "pending" || status === "sending" || status === "retry");
  usePolling(read.load, followOffPage && hasActiveDelivery === true);
  return read;
}
