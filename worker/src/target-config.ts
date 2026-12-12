import { BlockList, isIP } from "node:net";
import { ApiError } from "./errors.ts";

export type TargetKind = "bark" | "ntfy" | "mqtt" | "gotify";
export type TargetConfig = Record<string, string | number | boolean>;

const secretFields = ["device_key", "access_token", "app_token", "password"];
// ntfy rejects longer topics when it receives the message.
const ntfyTopicMaxLength = 64;
const allowedFields: Record<Exclude<TargetKind, "mqtt">, readonly string[]> = {
  bark: ["server_base_url", "device_key"],
  ntfy: ["server_base_url", "topic", "access_token"],
  gotify: ["server_base_url", "app_token"],
};

function configError(field: string, code: string): never {
  throw new ApiError("validation_error", 422, [{ field, code }]);
}

function stringField(config: Record<string, unknown>, field: string, optional: true): string | undefined;
function stringField(config: Record<string, unknown>, field: string, optional?: false): string;
function stringField(config: Record<string, unknown>, field: string, optional = false): string | undefined {
  const value = config[field];
  if (value === undefined && !optional) configError(`config.${field}`, "missing");
  if (value === undefined && optional) return undefined;
  if (typeof value !== "string") configError(`config.${field}`, "string_type");
  const text = value.trim();
  if (!optional && !text && field !== "server_base_url") configError(`config.${field}`, "string_too_short");
  return text;
}

function makeBlockList(family: "ipv4" | "ipv6", ranges: readonly (readonly [string, number])[]): BlockList {
  const list = new BlockList();
  for (const [network, bits] of ranges) list.addSubnet(network, bits, family);
  return list;
}

// In addition to private, reserved, and multicast addresses, the public-only
// policy excludes shared IPv4 space and deprecated IPv6 site-local addresses.
// Mapped IPv6 addresses use the IPv4 policy.
const blockedV4 = makeBlockList("ipv4", [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16],
  ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.88.99.0", 24], ["192.168.0.0", 16],
  ["198.18.0.0", 15], ["198.51.100.0", 24], ["203.0.113.0", 24], ["224.0.0.0", 3],
]);
const allowedV4Exceptions = makeBlockList("ipv4", [["192.0.0.9", 32], ["192.0.0.10", 32]]);
const blockedV6 = makeBlockList("ipv6", [
  ["::", 3], ["2001::", 23], ["2001:db8::", 32], ["2002::", 16], ["3fff::", 20],
  ["4000::", 2], ["8000::", 2], ["c000::", 3], ["e000::", 4], ["f000::", 5],
  ["f800::", 6], ["fc00::", 7], ["fe00::", 8], ["ff00::", 8],
]);
const allowedV6Exceptions = makeBlockList("ipv6", [
  ["2001:1::1", 128], ["2001:1::2", 128], ["2001:3::", 32],
  ["2001:4:112::", 48], ["2001:20::", 28], ["2001:30::", 28],
]);

function addressAllowed(address: string): boolean {
  const family = isIP(address);
  if (family === 4) return !blockedV4.check(address, "ipv4") || allowedV4Exceptions.check(address, "ipv4");
  if (family !== 6 || address.includes("%")) return false;
  const mapped = /^\[::ffff:([0-9a-f]+):([0-9a-f]+)\]$/.exec(new URL(`http://[${address}]`).hostname);
  if (mapped?.[1] && mapped[2]) {
    const high = Number.parseInt(mapped[1], 16);
    const low = Number.parseInt(mapped[2], 16);
    return addressAllowed(`${high >>> 8}.${high & 255}.${low >>> 8}.${low & 255}`);
  }
  return !blockedV6.check(address, "ipv6") || allowedV6Exceptions.check(address, "ipv6");
}

async function lookupFamily(hostname: string, family: 4 | 6, signal: AbortSignal): Promise<boolean> {
  const type = family === 4 ? 1 : 28;
  const endpoint = new URL("https://cloudflare-dns.com/dns-query");
  endpoint.searchParams.set("name", hostname);
  endpoint.searchParams.set("type", String(type));
  const response = await fetch(endpoint, { headers: { Accept: "application/dns-json" }, redirect: "manual", signal });
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    throw new Error("destination_blocked");
  }
  const reply: unknown = await response.json();
  // Workers node:dns can report ENOTFOUND for both a missing RRset and a DNS
  // failure. Inspect the DNS status itself before allowing a missing family.
  if (!reply || typeof reply !== "object" || !("Status" in reply) || reply.Status !== 0 ||
      ("TC" in reply && reply.TC !== false)) throw new Error("destination_blocked");
  if (!("Answer" in reply)) return false;
  if (!Array.isArray(reply.Answer)) throw new Error("destination_blocked");
  const answers: readonly unknown[] = reply.Answer;
  let hasAddress = false;
  for (const answer of answers) {
    if (!answer || typeof answer !== "object" || !("type" in answer) || typeof answer.type !== "number") {
      throw new Error("destination_blocked");
    }
    if (answer.type !== 1 && answer.type !== 28) continue; // Ignore the CNAME chain, not its final addresses.
    const answerFamily = answer.type === 1 ? 4 : 6;
    if (!("data" in answer) || typeof answer.data !== "string" ||
        isIP(answer.data) !== answerFamily || !addressAllowed(answer.data)) {
      throw new Error("destination_blocked");
    }
    if (answer.type === type) hasAddress = true;
  }
  return hasAddress;
}

export async function assertPublicHost(hostname: string, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  const remaining = new AbortController();
  const lookupSignal = AbortSignal.any([signal, remaining.signal]);
  try {
    const [v4, v6] = await Promise.all([
      lookupFamily(hostname, 4, lookupSignal),
      lookupFamily(hostname, 6, lookupSignal),
    ]);
    signal.throwIfAborted();
    if (!v4 && !v6) throw new Error("destination_blocked");
  } finally {
    remaining.abort();
  }
}

type ParsedTargetUrl = { url: URL } | { error: "invalid_destination" | "unsupported_target" };
const dnsLabel = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;

function parseTargetUrl(value: string): ParsedTargetUrl {
  // URL would repair strings such as https:///host or strip control characters.
  const authority = /^[a-z][a-z0-9+.-]*:\/\/([^/]+)(?:\/|$)/i.exec(value)?.[1];
  if (!authority || /[\s@]/.test(authority) || /[?#\\\x00-\x1f\x7f]/.test(value)) {
    return { error: "invalid_destination" };
  }
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return { error: "invalid_destination" };
  }
  const hostname = url.hostname.replace(/\.$/, "");
  const labels = hostname.split(".");
  // URL normalizes explicit default ports away and canonicalizes alternate
  // IPv4 spellings before this check. IPv6 literals fail the DNS label check.
  if ((url.protocol !== "http:" && url.protocol !== "https:") || url.port ||
      isIP(hostname) || hostname.length > 253 || labels.length < 2 || !labels.every((label) => dnsLabel.test(label))) {
    return { error: "unsupported_target" };
  }
  return { url };
}

function publishUrl(kind: Exclude<TargetKind, "mqtt">, base: URL): URL {
  if (kind !== "ntfy") {
    base.pathname = `${base.pathname.replace(/\/+$/, "")}/${kind === "bark" ? "push" : "message"}`;
  }
  return base;
}

function decodedSegment(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    // URL also allows literal percent signs that aren't a valid escape.
    return segment;
  }
}

function containsDeviceKey(address: unknown, key: unknown): boolean {
  if (typeof address !== "string" || typeof key !== "string" || !key) return false;
  // Match the exact representation used by Fetch as well as the saved text.
  if (URL.parse(address)?.pathname.split("/").includes(key)) return true;
  // The unnormalized address is stored and shown in the dashboard. Even a
  // segment that URL removes before publishing (e.g. key/..) can expose a key.
  return address.split("/").slice(3).some((segment) =>
    segment === key || decodedSegment(segment) === key ||
    // A literal percent in a neighbouring component must not prevent
    // decoding the key on the other side of an escaped slash.
    segment.split(/%2f/i).some((part) => decodedSegment(part).trim() === key));
}

// A copied device or topic URL can answer 2xx at the wrong publish endpoint.
// Compare path components, but never decode or rewrite the outbound URL.
function copiedPathError(kind: TargetKind, config: TargetConfig, url: URL, previousKey?: TargetConfig[string]) {
  // A new server field can contain the old device link even if the old
  // server field was clean. Neither key may become part of a public URL.
  if ((kind === "bark" && containsDeviceKey(config.server_base_url, config.device_key)) ||
      containsDeviceKey(config.server_base_url, previousKey)) return "contains_device_key";
  if (kind === "ntfy") {
    const last = url.pathname.split(/\/|%2f/i).filter(Boolean).at(-1);
    if (last && decodedSegment(last) === config.topic) return "contains_topic";
  }
  return null;
}

export function targetPublishUrl(kind: TargetKind, config: TargetConfig): URL | null {
  if (kind === "mqtt" || typeof config.server_base_url !== "string") return null;
  const result = parseTargetUrl(config.server_base_url);
  if ("error" in result || copiedPathError(kind, config, result.url)) return null;
  return publishUrl(kind, result.url);
}

export function targetConfigSupported(kind: TargetKind, config: TargetConfig): boolean {
  return targetPublishUrl(kind, config) !== null;
}

export async function normalizeTargetConfig(
  kind: TargetKind, config: Record<string, unknown>, previous?: { kind: TargetKind; config: TargetConfig },
): Promise<TargetConfig> {
  if (kind === "mqtt") throw new ApiError("unsupported_target", 422);
  if (Object.keys(config).some((field) => !allowedFields[kind].includes(field))) configError("config", "extra_forbidden");
  // Validate the exact base string dispatch will parse. Removing the final
  // slash can expose a trailing space that URL would otherwise percent-encode.
  const savedBaseUrl = stringField(config, "server_base_url").replace(/\/+$/, "");
  const resolved = parseTargetUrl(savedBaseUrl);
  if ("error" in resolved) {
    if (resolved.error === "unsupported_target") throw new ApiError("unsupported_target", 422);
    configError("config.server_base_url", "value_error");
  }
  const result: TargetConfig = { server_base_url: savedBaseUrl };
  const retargeted = previous !== undefined &&
    targetPublishUrl(previous.kind, previous.config)?.href !== publishUrl(kind, new URL(savedBaseUrl)).href;
  // Reuse a stored credential only for the same provider kind and publish endpoint.
  const input = previous?.kind === kind && !retargeted ? mergeTargetSecrets(config, previous.config) : config;
  if (kind === "bark") {
    result.device_key = stringField(input, "device_key");
  } else if (kind === "ntfy") {
    const topic = stringField(config, "topic");
    const token = stringField(input, "access_token", true);
    if (retargeted && token === undefined) configError("config.access_token", "missing");
    if (token === "" && input.access_token !== "") configError("config.access_token", "string_too_short");
    if (!/^[A-Za-z0-9_-]+$/.test(topic)) configError("config.topic", "value_error");
    if (topic.length > ntfyTopicMaxLength) configError("config.topic", "string_too_long");
    if (token && /[\r\n]/.test(token)) configError("config.access_token", "value_error");
    result.topic = topic;
    if (token !== undefined) result.access_token = token;
  } else {
    const token = stringField(input, "app_token");
    if (/[\r\n]/.test(token)) configError("config.app_token", "value_error");
    result.app_token = token;
  }
  const previousKey = previous?.kind === "bark" ? previous.config.device_key : undefined;
  const pathError = copiedPathError(kind, result, resolved.url, previousKey);
  if (pathError) configError("config.server_base_url", pathError);
  try {
    await assertPublicHost(resolved.url.hostname, AbortSignal.timeout(5_000));
  } catch {
    configError("config.server_base_url", "destination_blocked");
  }
  return result;
}

function mergeTargetSecrets(config: Record<string, unknown>, previous: TargetConfig): Record<string, unknown> {
  const result = { ...config };
  for (const field of secretFields) {
    if (!Object.hasOwn(result, field) && Object.hasOwn(previous, field)) result[field] = previous[field];
  }
  return result;
}

export function redactTargetConfig(config: TargetConfig): TargetConfig {
  const result = { ...config };
  if (containsDeviceKey(config.server_base_url, config.device_key)) delete result.server_base_url;
  for (const field of secretFields) delete result[field];
  return result;
}
