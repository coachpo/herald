import { useEffect } from "react";

/**
 * Call `poll` every `intervalMs` while active. Skip ticks while the tab is
 * hidden and poll at once when it becomes visible again, so a returning
 * operator sees current state without waiting for the next tick.
 */
export function usePolling(poll: () => void, intervalMs: number, active: boolean) {
  useEffect(() => {
    if (!active) return;
    const visiblePoll = () => {
      if (document.visibilityState === "visible") poll();
    };
    const interval = window.setInterval(visiblePoll, intervalMs);
    document.addEventListener("visibilitychange", visiblePoll);
    return () => {
      window.clearInterval(interval);
      document.removeEventListener("visibilitychange", visiblePoll);
    };
  }, [poll, intervalMs, active]);
}
