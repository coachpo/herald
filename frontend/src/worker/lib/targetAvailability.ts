import { ApiError, errorText, type ValidationIssue } from "../../lib/api";
import type { RoutingRule, SupportedKind, Target } from "../../lib/types";

export type EditableTarget = Target & { kind: SupportedKind };
export type TargetAvailability = Pick<Target, "enabled" | "is_default">;
export type RoutingImpact = {
  /** Enabled saved rules that select the target, or null when the saved rules are unknown. */
  readonly rules: readonly { readonly position: number; readonly id: string }[] | null;
  /** No other enabled default target, supported or not, would remain for messages that match no rule. */
  readonly lastDefault: boolean;
};

export function isSupportedKind(value: string): value is SupportedKind {
  return value === "bark" || value === "ntfy" || value === "gotify";
}

export function isEditableTarget(target: Target): target is EditableTarget {
  return isSupportedKind(target.kind);
}

// An invalid saved destination can be repaired under its original ID, but
// cannot be enabled or newly selected in a rule until the full save succeeds.
export function isSupportedTarget(target: Target): boolean {
  return isEditableTarget(target) && target.delivery_error === undefined;
}

export function canSelectTarget(target: Target): boolean {
  return target.enabled && isSupportedTarget(target);
}

// Labels collapse whitespace. Keep the saved spelling and IDs untouched.
export function renderedName(name: string) {
  return name.trim().replace(/\s+/g, " ");
}

export function repeatedNames(names: readonly string[]) {
  const seen = new Set<string>();
  const repeated = new Set<string>();
  for (const raw of names) {
    const name = renderedName(raw);
    if (seen.has(name)) repeated.add(name);
    seen.add(name);
  }
  return repeated;
}

/** Distinguish same-named choices using only fields from the redacted target list. */
export function targetHints(targets: readonly Target[]) {
  const repeated = repeatedNames(targets.map(({ name }) => name));
  const ambiguous = targets.filter(({ name }) => repeated.has(renderedName(name)));
  const destination = ({ kind, config }: Target) =>
    [kind, config.server_base_url, config.topic].filter(Boolean).join(" · ");
  const sameDestination = repeatedNames(ambiguous.map(destination));
  const hints = new Map<string, string>();
  for (const target of ambiguous) {
    const label = destination(target);
    hints.set(target.id, sameDestination.has(renderedName(label)) ? `${label} · ${target.id}` : label);
  }
  return hints;
}

/**
 * Receipts reject the whole message when a matching rule selects a disabled
 * target, or when no rule matches and no enabled default remains. Report what
 * changing a target to `next` (or deleting it, as `{ enabled: false }`) would
 * break, measured against the saved rules that new receipts use.
 */
export function routingImpact(
  target: Target,
  next: TargetAvailability,
  targets: readonly Target[],
  savedRules: readonly RoutingRule[] | null,
): RoutingImpact | null {
  // The fallback selects every enabled default, supported or not.
  const lastDefault = canSelectTarget(target) && target.is_default && !(next.enabled && next.is_default) &&
    !targets.some((other) => other.id !== target.id && other.is_default && other.enabled);
  const rules = !(target.enabled && !next.enabled) ? []
    : savedRules === null ? null
      : savedRules.flatMap((rule, index) =>
        rule.enabled && rule.target_ids.includes(target.id) ? [{ position: index + 1, id: rule.id }] : []);
  return rules?.length === 0 && !lastDefault ? null : { rules, lastDefault };
}

const fieldLabels: Record<string, string> = {
  name: "Target name",
  "config.server_base_url": "Server URL",
  "config.topic": "Topic",
  "config.device_key": "Device key",
  "config.access_token": "Access token",
  "config.app_token": "Application token",
};

function issueText({ field, code }: ValidationIssue): string {
  if (field === "config.server_base_url") {
    switch (code) {
      case "contains_topic":
        return "The server URL ends with the topic. Enter the ntfy server root, such as https://ntfy.sh, and put the topic in the Topic field.";
      case "contains_device_key":
        return "The server URL contains the device key. Enter the Bark server root, such as https://api.day.app, and put the key in the Device key field.";
      case "destination_blocked":
        return "Herald couldn’t confirm that the server URL’s domain resolves only to public addresses: a DNS lookup failed or timed out, the domain has no A or AAAA record, or a record points to a private, loopback, or reserved address. Check both its A and AAAA records.";
      case "value_error":
        return "The server URL must be an http:// or https:// address without a user name, query, or fragment.";
    }
  }
  if (field === "config.topic" && code === "string_too_long") return "The topic can have at most 64 characters.";
  if (field === "config.topic" && code === "value_error") {
    return "The topic can contain only letters, numbers, underscores, and hyphens.";
  }
  if (field === "config" && code === "extra_forbidden") {
    return "The configuration includes a field this provider doesn’t accept.";
  }
  const label = fieldLabels[field] ?? field;
  if (code === "missing" || code === "string_too_short" || code === "too_small") return `${label} is required.`;
  if (code === "value_error" && (field === "config.access_token" || field === "config.app_token")) {
    return `${label} must be a single line.`;
  }
  return `${label} isn’t valid (${code}).`;
}

/** Explain the fields a 422 validation_error rejected, or null without details. */
export function targetValidationText(error: unknown): string | null {
  return error instanceof ApiError && error.status === 422 &&
    error.message === "validation_error" && error.errors.length > 0
    ? error.errors.map(issueText).join(" ")
    : null;
}

export function targetWriteError(error: unknown): string {
  if (
    error instanceof ApiError &&
    error.status === 422 &&
    error.message === "unsupported_target"
  ) {
    return "Unsupported target. Use Bark, ntfy, or Gotify with a public domain on HTTP port 80 or HTTPS port 443.";
  }
  return targetValidationText(error) ?? errorText(error);
}
