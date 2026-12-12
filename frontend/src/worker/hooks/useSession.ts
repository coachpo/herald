import { useCallback, useEffect, useRef, useState } from "react";
import { api, ApiError, errorText } from "../../lib/api";
import type { Settings, Target } from "../../lib/types";

const TOKEN_KEY = "herald_admin_token";
const rejectedToken =
  "That management token wasn’t accepted. Enter the Worker’s HERALD_ADMIN_TOKEN value. If it is correct, check that HERALD_ADMIN_TOKEN and HERALD_INGEST_TOKEN are different and at least 32 characters each; otherwise the Worker rejects both.";

// Site-data blocking makes sessionStorage throw. The token then lives only in
// this page's memory; it never falls back to localStorage.
function storedToken(): string {
  try {
    return sessionStorage.getItem(TOKEN_KEY) ?? "";
  } catch {
    return "";
  }
}

function storeToken(token: string | null) {
  try {
    if (token === null) sessionStorage.removeItem(TOKEN_KEY);
    else sessionStorage.setItem(TOKEN_KEY, token);
  } catch {
    /* Keep the in-memory session when site storage is unavailable. */
  }
}

export function useSession() {
  const epochRef = useRef(0);
  const [epoch, setEpoch] = useState(0);
  const isCurrent = useCallback(() => epochRef.current === epoch, [epoch]);
  const [token, setToken] = useState(storedToken);
  const [authenticated, setAuthenticated] = useState(false);
  const [checking, setChecking] = useState(Boolean(token));
  const [error, setError] = useState("");
  const [targets, setTargets] = useState<Target[]>([]);
  const [settings, setSettings] = useState<Settings | null>(null);
  const [resourcesLoading, setResourcesLoading] = useState(false);
  const [resourceError, setResourceError] = useState("");
  // Refreshes can overlap. A response replaces the list unless a newer one has
  // already been applied, so a slow or failed newer refresh can't erase it.
  const targetsSequence = useRef(0);
  const appliedTargets = useRef(0);
  const applyTargets = useCallback((sequence: number, list: Target[]) => {
    if (sequence <= appliedTargets.current) return;
    appliedTargets.current = sequence;
    setTargets(list);
  }, []);

  const disconnect = useCallback(() => {
    epochRef.current += 1;
    setEpoch(epochRef.current);
    storeToken(null);
    setToken("");
    setAuthenticated(false);
    setChecking(false);
    setTargets([]);
    setSettings(null);
    setResourcesLoading(false);
    setError("");
    setResourceError("");
  }, []);
  const report = useCallback(
    (failure: unknown) => {
      if (!isCurrent()) return;
      if (failure instanceof ApiError && failure.status === 401) {
        disconnect();
        setError(
          "Your connection is no longer authorized. Connect with your management token again.",
        );
      }
    },
    [disconnect, isCurrent],
  );

  /** Refresh the shared list and return this response's targets, even if a newer refresh wins. */
  const reloadTargets = useCallback(async (signal?: AbortSignal): Promise<Target[] | undefined> => {
    if (!isCurrent()) return undefined;
    const sequence = ++targetsSequence.current;
    const result = await api<{ targets: Target[] }>(token, "/targets", { signal });
    if (signal?.aborted || !isCurrent()) return undefined;
    applyTargets(sequence, result.targets);
    return result.targets;
  }, [token, isCurrent, applyTargets]);

  const reloadResources = useCallback(
    async (signal?: AbortSignal) => {
      if (!isCurrent()) return;
      setResourcesLoading(true);
      setResourceError("");
      const sequence = ++targetsSequence.current;
      try {
        const [targetResult, settingsResult] = await Promise.all([
          api<{ targets: Target[] }>(token, "/targets", { signal }),
          api<Settings>(token, "/settings", { signal }),
        ]);
        if (signal?.aborted || !isCurrent()) return;
        applyTargets(sequence, targetResult.targets);
        setSettings(settingsResult);
        return targetResult.targets;
      } catch (failure) {
        if (signal?.aborted || !isCurrent()) return;
        report(failure);
        if (isCurrent()) setResourceError(errorText(failure));
      } finally {
        if (!signal?.aborted && isCurrent()) setResourcesLoading(false);
      }
    },
    [token, report, isCurrent, applyTargets],
  );

  useEffect(() => {
    if (!token || !isCurrent()) return;
    const controller = new AbortController();
    setChecking(true);
    void api<{ authenticated: boolean }>(token, "/session", {
      signal: controller.signal,
    })
      .then(async () => {
        if (controller.signal.aborted || !isCurrent()) return;
        storeToken(token);
        setAuthenticated(true);
        setChecking(false);
        setError("");
        await reloadResources(controller.signal);
      })
      .catch((failure) => {
        if (controller.signal.aborted || !isCurrent()) return;
        if (failure instanceof ApiError && failure.status === 401) {
          disconnect();
          setError(rejectedToken);
        } else {
          setError(errorText(failure));
        }
      })
      .finally(() => {
        if (!controller.signal.aborted && isCurrent()) setChecking(false);
      });
    return () => controller.abort();
  }, [token, isCurrent, disconnect, reloadResources]);

  const connect = (value: string) => {
    if (!value.trim()) return;
    epochRef.current += 1;
    setEpoch(epochRef.current);
    setError("");
    setChecking(true);
    setToken(value.trim());
  };
  return {
    token,
    authenticated,
    checking,
    error,
    connect,
    disconnect,
    report,
    targets,
    settings,
    reloadTargets,
    reloadResources,
    resourcesLoading,
    resourceError,
  };
}
