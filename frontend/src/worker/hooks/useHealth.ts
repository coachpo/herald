import { useCallback, useEffect, useRef, useState } from "react";
import { errorText, getHealth } from "../../lib/api";
import { usePolling } from "../../hooks/usePolling";
import type { Health } from "../../lib/types";

// The scheduler heartbeat changes once per Cron minute; views also reload on demand.
const healthPollMs = 30_000;

export function useHealth() {
  const [state, setState] = useState<{ health?: Health; checkedAt?: Date; error?: string }>({});
  const [checking, setChecking] = useState(false);
  const request = useRef<AbortController | null>(null);
  // Only a check the operator starts shows as busy; background polls stay quiet.
  const load = useCallback(async (manual = false) => {
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    if (manual) setChecking(true);
    try {
      const health = await getHealth(controller.signal);
      if (!controller.signal.aborted) setState({ health, checkedAt: new Date() });
    } catch (failure) {
      if (!controller.signal.aborted) setState((previous) => ({ ...previous, error: errorText(failure) }));
    } finally {
      if (request.current === controller) {
        request.current = null;
        setChecking(false);
      }
    }
  }, []);
  const poll = useCallback(() => void load(), [load]);
  const check = useCallback(() => void load(true), [load]);

  useEffect(() => {
    void load();
    return () => {
      request.current?.abort();
      request.current = null;
    };
  }, [load]);
  usePolling(poll, healthPollMs, true);
  return { ...state, checking, reload: poll, check };
}

export type HealthState = ReturnType<typeof useHealth>;
