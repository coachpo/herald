import { useEffect, useRef, useState, type Dispatch, type SetStateAction } from "react";
import { api, ApiError, errorText } from "../../lib/api";
import type { DeliveryRetryBatch, RetrySkipReason } from "../../lib/types";
import type { HistoryView, RetrySelection } from "./useMessages";

type RetryAction = { kind: "single"; id: string } | { kind: "batch" };
type RetryNotice = {
  text: string;
  skipped: (RetrySelection & { reason: RetrySkipReason })[];
};

const retryBatchLimit = 100;
export const retrySkipText: Record<RetrySkipReason, string> = {
  delivery_not_found: "This delivery no longer exists.",
  only_failed_deliveries_can_retry: "This delivery is no longer failed, so there is nothing to retry.",
  target_unavailable: "This target no longer exists. This delivery can’t be retried.",
};

interface DeliveryRetryOptions {
  readonly token: string;
  readonly selection: readonly RetrySelection[];
  readonly setView: Dispatch<SetStateAction<HistoryView>>;
  readonly report: (error: unknown) => void;
  readonly beforeAttempt: () => void;
  readonly refresh: (requeued: boolean) => void;
}

export function useDeliveryRetry({
  token, selection, setView, report, beforeAttempt, refresh,
}: DeliveryRetryOptions) {
  const [action, setAction] = useState<RetryAction | null>(null);
  const [notice, setNotice] = useState<RetryNotice | null>(null);
  const [error, setError] = useState("");
  const request = useRef<AbortController | null>(null);
  const outcome = useRef<HTMLDivElement>(null);
  useEffect(() => () => request.current?.abort(), []);

  const clearSelection = () => {
    if (!request.current) setView((previous) => ({ ...previous, retrySelection: [] }));
  };
  const toggle = (entry: RetrySelection) => {
    if (request.current) return;
    setView((previous) => {
      const current = previous.retrySelection;
      if (current.some(({ id }) => id === entry.id)) {
        return { ...previous, retrySelection: current.filter(({ id }) => id !== entry.id) };
      }
      if (current.length === retryBatchLimit) return previous;
      return { ...previous, retrySelection: [...current, entry] };
    });
  };
  const deselect = (id: string) => setView((previous) => ({
    ...previous, retrySelection: previous.retrySelection.filter((entry) => entry.id !== id),
  }));
  const retry = async (attempt: RetryAction) => {
    if (request.current || (attempt.kind === "batch" && !selection.length)) return;
    const controller = new AbortController();
    request.current = controller;
    beforeAttempt();
    setAction(attempt);
    setError("");
    setNotice(null);
    try {
      if (attempt.kind === "batch") {
        const byId = new Map(selection.map((entry) => [entry.id, entry]));
        const { results } = await api<DeliveryRetryBatch>(token, "/deliveries/retry", {
          method: "POST",
          body: JSON.stringify({ delivery_ids: selection.map(({ id }) => id) }),
          signal: controller.signal,
        });
        if (controller.signal.aborted) return;
        const skipped = results.flatMap((result) => result.status === "skipped"
          ? [{ ...byId.get(result.delivery_id)!, reason: result.reason }]
          : []);
        const requeued = results.length - skipped.length;
        setView((previous) => ({ ...previous, retrySelection: [] }));
        setNotice({
          text: requeued
            ? `${requeued} failed ${requeued === 1 ? "delivery" : "deliveries"} queued for another attempt. This is not yet a successful delivery.`
            : "No failed deliveries were queued.",
          skipped,
        });
        refresh(requeued > 0);
        requestAnimationFrame(() => outcome.current?.focus());
        return;
      }
      const { id } = attempt;
      await api(token, `/deliveries/${encodeURIComponent(id)}/retry`, {
        method: "POST",
        signal: controller.signal,
      });
      if (controller.signal.aborted) return;
      deselect(id);
      setNotice({ text: "Failed delivery queued for another attempt. This is not yet a successful delivery.", skipped: [] });
      refresh(true);
      // The button disappears after refresh; move focus to the delivery now.
      document.getElementById(`delivery-${id}`)?.focus();
    } catch (failure) {
      if (controller.signal.aborted) return;
      if (attempt.kind === "single") {
        const reason = failure instanceof ApiError ? failure.message : undefined;
        const skipped = reason === "delivery_not_found" || reason === "target_unavailable" ||
          reason === "only_failed_deliveries_can_retry";
        setError(`Couldn’t retry the delivery. ${skipped ? retrySkipText[reason] : errorText(failure)}`);
        if (skipped) {
          deselect(attempt.id);
          refresh(false);
        }
        requestAnimationFrame(() =>
          document.getElementById(`${skipped ? "delivery" : "retry"}-${attempt.id}`)?.focus());
      } else {
        setError(`Couldn’t retry the selected deliveries. ${errorText(failure)}`);
      }
      report(failure);
    } finally {
      if (!controller.signal.aborted) {
        request.current = null;
        setAction(null);
      }
    }
  };

  return {
    busy: action !== null,
    batchPending: action?.kind === "batch",
    retrying: action?.kind === "single" ? action.id : null,
    atLimit: selection.length === retryBatchLimit,
    clearSelection,
    toggle,
    retryOne: (id: string) => void retry({ kind: "single", id }),
    retrySelected: () => void retry({ kind: "batch" }),
    error,
    notice,
    outcome,
  };
}
