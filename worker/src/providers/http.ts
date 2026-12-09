import { assertPublicHost, targetUrl, type TargetConfig, type TargetKind } from "../target-config.ts";

type ProviderMessage = { title: string; body: string; priority: number };
type FailureCode = "unsupported_target" | "destination_blocked" | "timeout" | "transport_error" | `http_${number}`;

export class DeliveryError extends Error {
  readonly code: FailureCode;

  constructor(code: FailureCode) {
    super(code);
    this.code = code;
  }
}

const gotifyPriorities = [0, 2, 5, 7, 10];

export async function deliverTarget(
  kind: TargetKind, config: TargetConfig, message: ProviderMessage, signal: AbortSignal,
): Promise<void> {
  const url = targetUrl(kind, config);
  if (!url || kind === "mqtt") throw new DeliveryError("unsupported_target");
  try {
    // This DNS check and the network connection are separate. The original
    // hostname stays in the URL so Fetch continues to verify it for TLS.
    await assertPublicHost(url.hostname, signal);
  } catch {
    throw new DeliveryError(signal.aborted ? "timeout" : "destination_blocked");
  }

  const headers = new Headers({ "content-type": "application/json" });
  let payload: Record<string, string | number | boolean> = message.title ? { title: message.title } : {};
  const basePath = url.pathname.replace(/\/+$/, "");
  try {
    if (kind === "bark") {
      url.pathname = `${basePath}/push`;
      payload = { ...payload, device_key: config.device_key, body: message.body };
    } else if (kind === "ntfy") {
      payload = { ...payload, topic: config.topic, message: message.body, priority: message.priority };
      if (config.access_token) headers.set("authorization", `Bearer ${config.access_token}`);
    } else {
      url.pathname = `${basePath}/message`;
      payload = { ...payload, message: message.body, priority: gotifyPriorities[message.priority - 1] };
      headers.set("x-gotify-key", config.app_token as string);
    }

    signal.throwIfAborted();
    const response = await fetch(url, {
      method: "POST",
      headers,
      body: JSON.stringify(payload),
      redirect: "manual",
      signal,
    });
    // Provider bodies and headers can echo credentials. They aren't part of
    // the receipt, and cancelling avoids waiting for an unbounded body.
    await response.body?.cancel().catch(() => undefined);
    signal.throwIfAborted();
    if (!response.ok) throw new DeliveryError(`http_${response.status}`);
  } catch (error) {
    if (error instanceof DeliveryError) throw error;
    throw new DeliveryError(signal.aborted ? "timeout" : "transport_error");
  }
}
