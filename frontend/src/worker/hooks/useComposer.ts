import { useEffect, useRef, useState, type FormEvent } from "react";
import { api, ApiError, errorText } from "../../lib/api";
import { canSelectTarget } from "../lib/targetAvailability";
import type { Target } from "../../lib/types";

type Draft = { title: string; body: string; priority: number; target_ids: string[] | null };
type Submission = { draft: Draft; key: string; unconfirmed: boolean };

function sameDraft(a: Draft, b: Draft): boolean {
  return a.title === b.title && a.body === b.body && a.priority === b.priority &&
    a.target_ids?.length === b.target_ids?.length &&
    (a.target_ids === null || a.target_ids.every((id, i) => id === b.target_ids?.[i]));
}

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
  const [submission, setSubmission] = useState<Submission | null>(null);
  const request = useRef<AbortController | null>(null);
  useEffect(() => () => request.current?.abort(), []);

  const available = targets.filter(canSelectTarget);
  const unavailableIds = selected.filter((id) =>
    !available.some((target) => target.id === id),
  );
  const explicitReady = selected.length > 0 && unavailableIds.length === 0;
  const draft = { title, body, priority, target_ids: explicit ? [...selected].sort() : null };
  const previous = submission && sameDraft(draft, submission.draft) ? submission : null;
  const recovering = previous?.unconfirmed ?? false;
  // The server checks the original receipt before it checks whether the targets are still available.
  const canSubmit = !!body.trim() && (!explicit || explicitReady || recovering);
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (request.current || !canSubmit) return;
    const key = previous?.key ?? crypto.randomUUID();
    const controller = new AbortController();
    request.current = controller;
    setBusy(true);
    setError("");
    let messageId: string;
    try {
      const response = await api<unknown>(
        token,
        "/messages",
        {
          method: "POST",
          signal: controller.signal,
          body: JSON.stringify({ ...draft, idempotency_key: key }),
        },
      );
      if (controller.signal.aborted) return;
      if (response === null || typeof response !== "object" ||
          !("message_id" in response) || typeof response.message_id !== "string" || !response.message_id.trim() ||
          !("duplicate" in response) || typeof response.duplicate !== "boolean") {
        throw new Error("Invalid message receipt");
      }
      messageId = response.message_id;
    } catch (failure) {
      if (controller.signal.aborted) return;
      const unconfirmed = !(failure instanceof ApiError) || failure.status === 408 || failure.status >= 500;
      setSubmission({ draft, key, unconfirmed: unconfirmed || recovering });
      if (unconfirmed) {
        setError("Storage wasn’t confirmed. Submit this draft unchanged to retry without queuing a duplicate.");
      } else if (failure.status === 400 && failure.message === "target_unavailable") {
        setError("At least one selected target is unavailable. Nothing was stored or queued. Check your targets and routing rules.");
      } else {
        setError(`Couldn’t send the message. ${errorText(failure)}`);
      }
      report(failure);
      return;
    } finally {
      request.current = null;
      if (!controller.signal.aborted) setBusy(false);
    }
    setSubmission(null);
    onStored(messageId);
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
    recovering,
    canSubmit,
    submit,
  };
}
