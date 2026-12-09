import type { Delivery, DeliveryCounts } from "./types";

export function dateTime(value: string | null): string {
  return value
    ? new Date(value).toLocaleString(undefined, {
        year: "numeric",
        month: "short",
        day: "numeric",
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
      })
    : "—";
}

export const deliveryLabels: Record<Delivery["status"], string> = {
  pending: "Queued",
  sending: "Sending",
  retry: "Retry scheduled",
  sent: "Sent",
  failed: "Failed",
};

export function countDeliveries(deliveries: readonly Delivery[]): DeliveryCounts {
  const counts = { pending: 0, sending: 0, retry: 0, sent: 0, failed: 0 };
  for (const delivery of deliveries) counts[delivery.status]++;
  return counts;
}

export function deliverySummary(counts: DeliveryCounts) {
  const { sent, failed, sending, retry } = counts;
  const total = sent + failed + sending + retry + counts.pending;
  return {
    total,
    sent,
    failed,
    label: failed
      ? "Needs attention"
      : total > 0 && sent === total
        ? "Delivered"
        : sending
          ? "Delivering"
          : retry
            ? "Retry scheduled"
            : total > 0
              ? "Queued"
              : "Received",
    tone: failed ? "failed" : total > 0 && sent === total ? "sent" : "pending",
  };
}
