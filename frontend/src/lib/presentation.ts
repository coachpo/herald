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

/** Explain a delivery's stored failure code; the raw code stays visible beside it. */
export function deliveryErrorText(code: string): string {
  const http = /^http_(\d{3})$/.exec(code);
  if (http) {
    const status = Number(http[1]);
    if (status >= 300 && status < 400) {
      return `The provider answered with a redirect (HTTP ${status}). Herald doesn’t follow redirects, so check the target’s server URL.`;
    }
    if (status === 401 || status === 403) {
      return `The provider rejected the request (HTTP ${status}). Check the target’s device key, token, or topic permissions.`;
    }
    if (status === 404) return "The provider couldn’t find the destination (HTTP 404). Check the target’s server URL.";
    if (status === 413) return "The provider rejected the message as too large (HTTP 413).";
    if (status === 429) return "The provider is limiting requests (HTTP 429).";
    if (status >= 400 && status < 500) return `The provider rejected the request (HTTP ${status}).`;
    if (status >= 500) return `The provider reported a server error (HTTP ${status}).`;
    return `The provider answered with HTTP ${status}.`;
  }
  switch (code) {
    case "timeout":
      return "The DNS check or the provider request didn’t finish before the attempt’s time limit.";
    case "transport_error":
      return "Herald couldn’t connect to the provider, or the TLS connection failed.";
    case "destination_blocked":
      return "Herald couldn’t confirm that the target’s domain resolves only to public addresses: a DNS lookup failed, the domain has no A or AAAA record, or a record points to a private or reserved address. Nothing was sent.";
    case "unsupported_target":
      return "This target is not supported by the Worker. The delivery was not sent or redirected.";
    case "payload_too_large":
      return "The message is too large for this provider. Shorten it and send it as a new message.";
    case "target_unavailable":
      return "The target’s saved configuration was unavailable, so nothing was sent.";
    case "interrupted":
      return "An attempt stopped before its result was recorded. The provider may already have received it.";
    case "attempts_exhausted":
      return "Herald stopped retrying after the maximum number of attempts.";
    default:
      return "The delivery attempt failed.";
  }
}
