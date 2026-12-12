import { useEffect, useRef, useState, type Dispatch, type SetStateAction } from "react";
import { api, errorText, writeRejected } from "../../lib/api";
import type { Delivery, DeliveryRetryBatch, Message, RetrySkipReason } from "../../lib/types";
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

function isSkipReason(value: unknown): value is RetrySkipReason {
  return value === "delivery_not_found" || value === "target_unavailable" || value === "only_failed_deliveries_can_retry";
}

function confirmsSelection(batch: DeliveryRetryBatch, selection: readonly RetrySelection[]) {
  return Array.isArray(batch?.results) && batch.results.length === selection.length &&
    batch.results.every((result, index) => result?.delivery_id === selection[index].id &&
      (result.status === "requeued" || (result.status === "skipped" && isSkipReason(result.reason))));
}

interface DeliveryRetryOptions {
  readonly token: string;
  readonly message?: Message;
  readonly selection: readonly RetrySelection[];
  readonly setView: Dispatch<SetStateAction<HistoryView>>;
  readonly report: (error: unknown) => void;
  readonly beforeAttempt: () => void;
  readonly onMissing: (targetId: string) => void;
  readonly refresh: (requeued: readonly Pick<Delivery, "id" | "attempts">[]) => void;
}

export function useDeliveryRetry({
  token, message, selection, setView, report, beforeAttempt, onMissing, refresh,
}: DeliveryRetryOptions) {
  const [action, setAction] = useState<RetryAction | null>(null);
  const [notice, setNotice] = useState<RetryNotice | null>(null);
  const [error, setError] = useState("");
  const request = useRef<AbortController | null>(null);
  const outcome = useRef<HTMLDivElement>(null);
  useEffect(() => () => request.current?.abort(), []);

  // A changed status is local to one delivery. A cleared target ID also
  // invalidates selections for that destination on other receipts.
  useEffect(() => {
    if (!message || action || !selection.length) return;
    const deliveries = new Map(message.deliveries.map((delivery) => [delivery.id, delivery]));
    const obsolete = new Set<RetrySelection>();
    for (const entry of selection) {
      if (entry.messageId !== message.id) continue;
      const delivery = deliveries.get(entry.id);
      if (delivery?.target_id === null) onMissing(entry.targetId);
      else if (delivery?.status !== "failed") obsolete.add(entry);
    }
    if (obsolete.size) setView((previous) => ({
      ...previous, retrySelection: previous.retrySelection.filter((entry) => !obsolete.has(entry)),
    }));
  }, [message, selection, action, onMissing, setView]);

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
        const batch = await api<DeliveryRetryBatch>(token, "/deliveries/retry", {
          method: "POST",
          body: JSON.stringify({ delivery_ids: selection.map(({ id }) => id) }),
          signal: controller.signal,
        });
        if (controller.signal.aborted) return;
        if (!confirmsSelection(batch, selection)) throw new Error("Invalid retry results");
        const skipped = batch.results.flatMap((result, index) => result.status === "skipped"
          ? [{ ...selection[index], reason: result.reason }]
          : []);
        const queued = selection.filter((_, index) => batch.results[index].status === "requeued");
        const requeued = queued.length;
        for (const entry of skipped) {
          if (entry.reason === "target_unavailable") onMissing(entry.targetId);
        }
        setView((previous) => ({ ...previous, retrySelection: [] }));
        setNotice({
          text: requeued
            ? `${requeued} failed ${requeued === 1 ? "delivery" : "deliveries"} queued for another attempt. This is not yet a successful delivery.`
            : "No failed deliveries were queued.",
          skipped,
        });
        refresh(queued);
        requestAnimationFrame(() => outcome.current?.focus());
        return;
      }
      const { id } = attempt;
      const delivery = await api<Delivery>(token, `/deliveries/${encodeURIComponent(id)}/retry`, {
        method: "POST",
        signal: controller.signal,
      });
      if (controller.signal.aborted) return;
      if (delivery?.id !== id || delivery.status !== "pending" || !Number.isSafeInteger(delivery.attempts)) {
        throw new Error("Invalid retry result");
      }
      deselect(id);
      setNotice({ text: "Failed delivery queued for another attempt. This is not yet a successful delivery.", skipped: [] });
      refresh([delivery]);
      // The button disappears after refresh; move focus to the delivery now.
      document.getElementById(`delivery-${id}`)?.focus();
    } catch (failure) {
      if (controller.signal.aborted) return;
      if (!writeRejected(failure)) {
        // A missing confirmation isn't proof of rollback. Read the queue again,
        // but don't repeat the write or assume all selections were requeued.
        setError("Couldn’t confirm the retry. Check the latest delivery results before trying again.");
        refresh([]);
        requestAnimationFrame(() => outcome.current?.focus());
      } else if (attempt.kind === "single") {
        const reason = failure.message;
        const skipped = isSkipReason(reason);
        setError(`Couldn’t retry the delivery. ${skipped ? retrySkipText[reason] : errorText(failure)}`);
        if (skipped) {
          if (failure.status === 409 && reason === "target_unavailable") {
            const target = message?.deliveries.find(({ id }) => id === attempt.id)?.target_id;
            if (target) onMissing(target);
          }
          deselect(attempt.id);
          refresh([]);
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
