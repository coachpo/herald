import { assertPublicHost, targetPublishUrl, type TargetConfig, type TargetKind } from "../target-config.ts";

type ProviderMessage = { title: string; body: string; priority: number };
type FailureCode = "unsupported_target" | "payload_too_large" | "destination_blocked" | "timeout" | "transport_error" | `http_${number}`;

export class DeliveryError extends Error {
  readonly code: FailureCode;

  constructor(code: FailureCode) {
    super(code);
    this.code = code;
  }
}

const barkLevels = ["passive", "passive", "active", "active", "timeSensitive"];
const gotifyPriorities = [0, 2, 5, 7, 10];
const barkApnsPayloadMaxBytes = 4096;
const providerErrorMaxBytes = 1024;
const ntfyTitleMaxBytes = 1024;
const ntfyAttachmentThresholdBytes = 4096;
const utf8 = new TextEncoder();

function assertPayloadSize(kind: TargetKind, { title, body }: ProviderMessage): void {
  if (kind !== "bark" && kind !== "ntfy") return;
  const titleBytes = utf8.encode(title).byteLength;
  const bodyBytes = utf8.encode(body).byteLength;
  // Bark adds its own APNs JSON envelope. The text sizes are only a lower
  // bound; the server decides whether anything below that bound actually fits.
  // ntfy treats a full body buffer as an attachment, including at the limit.
  const tooLarge = kind === "bark" ? titleBytes + bodyBytes >= barkApnsPayloadMaxBytes :
    titleBytes > ntfyTitleMaxBytes || bodyBytes >= ntfyAttachmentThresholdBytes;
  if (tooLarge) throw new DeliveryError("payload_too_large");
}

async function providerReportsOversize(kind: "bark" | "ntfy", body: ReadableStream<Uint8Array>): Promise<boolean> {
  const reader = body.getReader();
  const bytes = new Uint8Array(providerErrorMaxBytes);
  let length = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      if (value.byteLength > bytes.byteLength - length) return false;
      bytes.set(value, length);
      length += value.byteLength;
    }
    const error: unknown = JSON.parse(new TextDecoder().decode(bytes.subarray(0, length)));
    if (!error || typeof error !== "object" || !("code" in error)) return false;
    if (kind === "ntfy") {
      // ntfy tries to treat an oversized text body as an attachment, which
      // fails with 40014 when attachments are disabled. Herald sends no attachments.
      return error.code === 40014 || error.code === 40057;
    }
    // Bark wraps APNs's rejection as HTTP 500, also used for unrelated errors.
    return error.code === 500 && "message" in error && (error.message === "push failed: PayloadTooLarge" ||
      error.message === "push failed: APNS push failed: PayloadTooLarge");
  } catch {
    return false;
  } finally {
    await reader.cancel().catch(() => undefined);
  }
}

export async function deliverTarget(
  kind: TargetKind, config: TargetConfig, message: ProviderMessage, signal: AbortSignal,
): Promise<void> {
  const url = targetPublishUrl(kind, config);
  if (!url || kind === "mqtt") throw new DeliveryError("unsupported_target");
  assertPayloadSize(kind, message);
  try {
    // This DNS check and the network connection are separate. The original
    // hostname stays in the URL so Fetch continues to verify it for TLS.
    await assertPublicHost(url.hostname, signal);
  } catch {
    throw new DeliveryError(signal.aborted ? "timeout" : "destination_blocked");
  }

  const headers = new Headers({ "content-type": "application/json" });
  let payload: Record<string, string | number | boolean> = message.title ? { title: message.title } : {};
  try {
    if (kind === "bark") {
      payload = { ...payload, device_key: config.device_key, body: message.body, level: barkLevels[message.priority - 1] };
    } else if (kind === "ntfy") {
      payload = { ...payload, topic: config.topic, message: message.body, priority: message.priority };
      if (config.access_token) headers.set("authorization", `Bearer ${config.access_token}`);
    } else {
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
    let tooLarge = (kind === "bark" || kind === "ntfy") && response.status === 413;
    const mayReportOversize = (kind === "bark" && response.status === 500) ||
      (kind === "ntfy" && response.status === 400);
    const mediaType = response.headers.get("content-type")?.split(";", 1)[0].trim().toLowerCase();
    if (mayReportOversize && mediaType === "application/json" && response.body) {
      tooLarge = await providerReportsOversize(kind, response.body);
    } else {
      // Provider replies can echo credentials. Never retain their contents.
      await response.body?.cancel().catch(() => undefined);
    }
    signal.throwIfAborted();
    if (tooLarge) throw new DeliveryError("payload_too_large");
    if (!response.ok) throw new DeliveryError(`http_${response.status}`);
  } catch (error) {
    if (error instanceof DeliveryError) throw error;
    throw new DeliveryError(signal.aborted ? "timeout" : "transport_error");
  }
}
