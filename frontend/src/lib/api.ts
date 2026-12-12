import type { Health, RoutingConfig } from "./types";

export type ValidationIssue = { readonly field: string; readonly code: string };

export class ApiError extends Error {
  constructor(
    message: string,
    public status: number,
    public errors: readonly ValidationIssue[] = [],
  ) {
    super(message);
  }
}

/** Only a definite rejection rules out a commit. A timeout, server error or
 * unreadable confirmation can arrive after the write succeeded. */
export function writeRejected(error: unknown): error is ApiError {
  if (!(error instanceof ApiError)) return false;
  if (error.status === 503) {
    // Missing bindings fail before storage. A D1 storage_unavailable response
    // at the same status, on the other hand, can follow a committed batch.
    return error.message === "auth_not_configured" || error.message === "service_not_configured";
  }
  return error.status >= 400 && error.status < 500 && error.status !== 408;
}

function validationIssues(value: unknown): ValidationIssue[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((issue: unknown) =>
    issue !== null && typeof issue === "object" &&
    "field" in issue && typeof issue.field === "string" &&
    "code" in issue && typeof issue.code === "string"
      ? [{ field: issue.field, code: issue.code }]
      : []);
}

export async function api<T>(
  token: string,
  path: string,
  init: RequestInit = {},
): Promise<T> {
  const headers = new Headers(init.headers);
  headers.set("Authorization", `Bearer ${token}`);
  headers.set("Accept", "application/json");
  if (init.body) headers.set("Content-Type", "application/json");
  const response = await fetch(`/api${path}`, {
    ...init,
    headers,
    credentials: "omit",
  });
  if (!response.ok) {
    let message = `Request failed (${response.status})`;
    let errors: ValidationIssue[] = [];
    try {
      const data: { detail?: unknown; errors?: unknown } | null = await response.json();
      if (typeof data?.detail === "string") message = data.detail;
      errors = validationIssues(data?.errors);
    } catch {
      /* Keep the HTTP status if an intermediary returns non-JSON. */
    }
    throw new ApiError(message, response.status, errors);
  }
  return response.status === 204 ? (undefined as T) : response.json();
}

// Worker error codes that any request can return; route-specific codes are
// explained by their callers, and unknown codes are shown as received.
const commonErrors = new Map([
  ["auth_not_configured", "Herald’s authentication isn’t configured. Check that HERALD_ADMIN_TOKEN and HERALD_INGEST_TOKEN are distinct and each at least 32 characters."],
  ["storage_unavailable", "Herald couldn’t read or write its storage (storage_unavailable). Try again; if it keeps failing, check the D1 database and that HERALD_ENCRYPTION_KEY is the key the saved targets were encrypted with."],
  ["service_not_configured", "The Worker isn’t fully configured (service_not_configured). Check its HERALD_ENCRYPTION_KEY secret."],
  ["internal_error", "The Worker hit an unexpected error (internal_error)."],
  ["body_too_large", "The request is larger than Herald’s 1 MiB limit (body_too_large)."],
]);

export function errorText(error: unknown): string {
  if (!(error instanceof Error)) return "Request failed";
  return (error instanceof ApiError ? commonErrors.get(error.message) : undefined) ?? error.message;
}
export function getRouting(token: string, signal?: AbortSignal) {
  return api<RoutingConfig>(token, "/routing", { signal });
}

export function putRouting(token: string, config: RoutingConfig) {
  return api<RoutingConfig>(token, "/routing", {
    method: "PUT",
    body: JSON.stringify(config),
  });
}

function isHealth(value: unknown): value is Health {
  if (value === null || typeof value !== "object" || !("database" in value)) return false;
  if (value.database === "unavailable") return true;
  if (value.database !== "connected" || !("scheduler" in value) || !("version" in value)) return false;
  const scheduler = value.scheduler;
  return typeof value.version === "string" && scheduler !== null && typeof scheduler === "object" &&
    "status" in scheduler && (scheduler.status === "active" || scheduler.status === "not_scanned" || scheduler.status === "stale") &&
    "last_success_at" in scheduler && (scheduler.last_success_at === null || typeof scheduler.last_success_at === "string") &&
    "due_count" in scheduler && typeof scheduler.due_count === "number";
}

/** Read the public health route. It needs no token, and its 503 bodies are data. */
export async function getHealth(signal?: AbortSignal): Promise<Health> {
  const response = await fetch("/health", {
    headers: { Accept: "application/json" },
    credentials: "omit",
    signal,
  });
  let data: unknown = null;
  try {
    data = await response.json();
  } catch {
    /* An intermediary may answer with non-JSON; report the HTTP status. */
  }
  if (isHealth(data)) return data;
  throw new ApiError(`Request failed (${response.status})`, response.status);
}
