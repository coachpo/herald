import { useEffect, useRef, useState, type Dispatch, type FormEvent, type SetStateAction } from "react";
import { api, errorText, writeRejected } from "../../lib/api";
import { canSelectTarget } from "../lib/targetAvailability";
import type { Target } from "../../lib/types";

type Draft = { title: string; body: string; priority: number; target_ids: string[] | null };
type Submission = { draft: Draft; key: string };

/** The draft outlives the form, so leaving the view keeps text and an unconfirmed receipt key. */
export type ComposerState = {
  readonly title: string;
  readonly body: string;
  readonly priority: number;
  readonly explicit: boolean;
  readonly selected: readonly string[];
  readonly submission: Submission | null;
  readonly error: string;
};

export const emptyComposer: ComposerState = {
  title: "",
  body: "",
  priority: 3,
  explicit: false,
  selected: [],
  submission: null,
  error: "",
};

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
  state: ComposerState,
  setState: Dispatch<SetStateAction<ComposerState>>,
) {
  const { title, body, priority, explicit, selected, submission, error } = state;
  const [busy, setBusy] = useState(false);
  const request = useRef<AbortController | null>(null);
  useEffect(() => () => request.current?.abort(), []);

  const update = (change: Partial<ComposerState>) => setState((current) => ({ ...current, error: "", ...change }));
  const available = targets.filter(canSelectTarget);
  const unavailableIds = selected.filter((id) =>
    !available.some((target) => target.id === id),
  );
  const explicitReady = selected.length > 0 && unavailableIds.length === 0;
  const draft = { title, body, priority, target_ids: explicit ? [...selected].sort() : null };
  const previous = submission && sameDraft(draft, submission.draft) ? submission : null;
  const recovering = previous !== null;
  const restore = submission && !recovering && !busy ? () => {
    const { title, body, priority, target_ids } = submission.draft;
    update({ title, body, priority, explicit: target_ids !== null, selected: target_ids ?? [] });
  } : null;
  // The server checks the original receipt before it checks whether the targets are still available.
  const canSubmit = !!body.trim() && (!explicit || explicitReady || recovering);
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (request.current || !canSubmit) return;
    const key = previous?.key ?? crypto.randomUUID();
    const controller = new AbortController();
    request.current = controller;
    setBusy(true);
    // Keep the key with the exact request before dispatch. Leaving this view
    // can abort the response even when the Worker has already committed.
    update({ submission: { draft, key } });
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
      if (!writeRejected(failure)) return;
      // A definite rejection of an edit says nothing about the earlier
      // submission. Keep that key recoverable instead of replacing it.
      if (failure.status === 400 && failure.message === "target_unavailable") {
        update({
          submission,
          error: "At least one selected target is unavailable. Nothing was stored or queued. Check your targets and routing rules.",
        });
      } else if (failure.status === 400 && failure.message === "no_targets") {
        update({
          submission,
          error: "No target was selected: no routing rule matched this message and no default target is enabled. Nothing was stored or queued. Add a matching rule or a fallback default target, or choose specific targets.",
        });
      } else {
        update({ submission, error: `Couldn’t send the message. ${errorText(failure)}` });
      }
      report(failure);
      return;
    } finally {
      request.current = null;
      if (!controller.signal.aborted) setBusy(false);
    }
    // A confirmed receipt starts the next message from an empty form and a new key.
    setState(emptyComposer);
    onStored(messageId);
  };
  return {
    title,
    setTitle: (value: string) => update({ title: value }),
    body,
    setBody: (value: string) => update({ body: value }),
    priority,
    setPriority: (value: number) => update({ priority: value }),
    explicit,
    setExplicit: (value: boolean) => update({ explicit: value }),
    selected,
    setSelected: (next: (current: readonly string[]) => readonly string[]) =>
      setState((current) => ({ ...current, error: "", selected: next(current.selected) })),
    busy,
    error,
    available,
    unavailableIds,
    explicitReady,
    recovering,
    restore,
    canSubmit,
    submit,
  };
}
