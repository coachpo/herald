import { useEffect, useRef, useState, type FormEvent } from "react";
import { api, ApiError, errorText } from "../../lib/api";
import { canSelectTarget } from "../lib/targetAvailability";
import type { Target } from "../../lib/types";

export function useComposer(
  token: string,
  targets: Target[],
  onStored: (id: string) => void,
  report: (error: unknown) => void,
) {
  const [title, setTitle] = useState("");
  const [body, setBody] = useState("");
  const [priority, setPriority] = useState(3);
  const [explicit, setExplicit] = useState(false);
  const [selected, setSelected] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const request = useRef<AbortController | null>(null);
  useEffect(() => () => request.current?.abort(), []);

  const available = targets.filter(canSelectTarget);
  const unavailableIds = selected.filter((id) =>
    !available.some((target) => target.id === id),
  );
  const explicitReady = selected.length > 0 && unavailableIds.length === 0;
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (request.current || !body.trim() || (explicit && !explicitReady)) return;
    const controller = new AbortController();
    request.current = controller;
    setBusy(true);
    setError("");
    try {
      const { message_id } = await api<{ message_id: string; duplicate: boolean }>(
        token,
        "/messages",
        {
          method: "POST",
          signal: controller.signal,
          body: JSON.stringify({
            title,
            body,
            priority,
            ...(explicit ? { target_ids: selected } : {}),
          }),
        },
      );
      if (!controller.signal.aborted) onStored(message_id);
    } catch (failure) {
      if (controller.signal.aborted) return;
      setError(
        failure instanceof ApiError &&
        failure.status === 400 &&
        failure.message === "target_unavailable"
          ? "At least one selected target is unavailable. Nothing was stored or queued. Check your targets and routing rules."
          : errorText(failure),
      );
      report(failure);
    } finally {
      request.current = null;
      if (!controller.signal.aborted) setBusy(false);
    }
  };
  return {
    title,
    setTitle,
    body,
    setBody,
    priority,
    setPriority,
    explicit,
    setExplicit,
    selected,
    setSelected,
    busy,
    error,
    available,
    unavailableIds,
    explicitReady,
    submit,
  };
}
