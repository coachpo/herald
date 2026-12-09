import { ApiError, errorText } from "../../lib/api";
import type { SupportedKind, Target } from "../../lib/types";

export type EditableTarget = Target & { kind: SupportedKind };

export function isSupportedKind(value: string): value is SupportedKind {
  return value === "bark" || value === "ntfy" || value === "gotify";
}

export function isEditableTarget(target: Target): target is EditableTarget {
  return isSupportedKind(target.kind) && target.delivery_error === undefined;
}

export function canSelectTarget(target: Target): boolean {
  return target.enabled && isEditableTarget(target);
}

export function targetWriteError(error: unknown): string {
  if (
    error instanceof ApiError &&
    error.status === 422 &&
    error.message === "unsupported_target"
  ) {
    return "Unsupported target. Use Bark, ntfy, or Gotify with a public domain on HTTP port 80 or HTTPS port 443.";
  }
  return errorText(error);
}
