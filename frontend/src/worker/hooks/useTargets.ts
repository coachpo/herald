import { useCallback, useEffect, useRef, useState } from "react";
import { api, ApiError, errorText, writeRejected } from "../../lib/api";
import type { RoutingManager } from "../../hooks/useRouting";
import {
  isEditableTarget,
  routingImpact,
  targetValidationText,
  targetWriteError,
  type EditableTarget,
  type RoutingImpact,
  type TargetAvailability,
} from "../lib/targetAvailability";
import type { Config, Target, TargetInput } from "../../lib/types";

export type TargetNotice = { readonly tone: "success" | "warning"; readonly text: string };
export type TargetEditConflict = { readonly latest: EditableTarget | null | undefined };

type TargetEditor = { target: EditableTarget | null; conflict?: TargetEditConflict };

interface UseTargetsOptions {
  readonly token: string;
  readonly reload: (signal?: AbortSignal) => Promise<Target[] | undefined>;
  readonly checkLatest: RoutingManager["checkLatest"];
  readonly editContext?: string | null;
  readonly onMissing: (targetId: string) => void;
  readonly report: (error: unknown) => void;
}

// Blank inputs do not supply a credential unless the operator chooses no token.
function targetPayload(input: TargetInput, cleared: readonly string[]): TargetInput {
  const config: Config = { ...input.config };
  for (const key of ["device_key", "access_token", "app_token"]) {
    const value = config[key];
    if (cleared.includes(key)) config[key] = "";
    else if (typeof value === "string" && !value.trim()) delete config[key];
  }
  return { ...input, config };
}

// Matching a name cannot confirm creation: targets can share a name.
// Full writes identify the saved revision; PATCH and DELETE acknowledge with 204.
async function confirmedTargetWrite(
  token: string,
  path: string,
  init: RequestInit,
  expected?: { id?: string; revision: number },
): Promise<boolean> {
  let saved: Target | undefined;
  try {
    saved = await api<Target | undefined>(token, path, init);
  } catch (error) {
    if (writeRejected(error)) throw error;
    return false;
  }
  if (!expected) return saved === undefined;
  return typeof saved?.id === "string" && saved.id.trim() !== "" &&
    (expected.id === undefined || saved.id === expected.id) && saved.revision === expected.revision;
}

function routingNotice(done: string, impact: RoutingImpact | null): TargetNotice {
  if (!impact) return { tone: "success", text: done };
  const rules = impact.rules;
  return {
    tone: "warning",
    text: [
      done,
      rules === null
        ? "Messages that match an enabled rule selecting this target are rejected."
        : rules.length === 1
          ? "Messages that match the enabled rule selecting it are rejected until you enable it again or remove it from that rule."
          : rules.length > 1
            ? `Messages that match the ${rules.length} enabled rules selecting it are rejected until you enable it again or remove it from those rules.`
            : "",
      impact.lastDefault
        ? "Automatically routed messages that match no rule are rejected until an enabled target is marked as the fallback default."
        : "",
    ].filter(Boolean).join(" "),
  };
}

export function useTargets({ token, reload, checkLatest, report, editContext, onMissing }: UseTargetsOptions) {
  const [editor, setEditor] = useState<TargetEditor | null>(null);
  const [deleting, setDeleting] = useState<Target | null>(null);
  const [disabling, setDisabling] = useState<{ target: EditableTarget; impact: RoutingImpact } | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [notice, setNotice] = useState<TargetNotice | null>(null);
  const [listError, setListError] = useState("");
  const [formError, setFormError] = useState("");
  const [deleteError, setDeleteError] = useState("");
  const [disableError, setDisableError] = useState("");
  const [needsRefresh, setNeedsRefresh] = useState(false);
  const review = useRef<AbortController | null>(null);
  useEffect(() => () => review.current?.abort(), []);
  const opening = useRef<AbortController | null>(null);
  useEffect(() => () => opening.current?.abort(), [editContext]);

  // The target's own revision fences its write, not changes to other defaults
  // or rules. Read the dependencies of this specific change before proceeding.
  const checkImpact = async (target: Target, next: TargetAvailability) => {
    const disabling = target.enabled && !next.enabled;
    const dropsDefault = target.enabled && target.is_default && (disabling || !next.is_default);
    if (!disabling && !dropsDefault) return null;
    const controller = new AbortController();
    review.current = controller;
    try {
      const [targets, rules] = await Promise.all([
        dropsDefault ? reload(controller.signal) : [],
        disabling ? checkLatest(controller.signal) : [],
      ]);
      if (controller.signal.aborted || !targets || rules === undefined) return undefined;
      return routingImpact(target, next, targets, rules);
    } finally {
      controller.abort();
      review.current = null;
    }
  };

  const handleConflict = (target: Target, error: unknown) => {
    if (!(error instanceof ApiError)) return;
    if (error.status === 404 && error.message === "target_not_found") {
      onMissing(target.id);
      return "missing";
    }
    if (error.status === 409 && error.message === "target_changed") return "changed";
  };

  const refreshConflict = async (message: string) => {
    try {
      await reload();
      setListError(`${message} Review the current target before trying again.`);
    } catch (error) {
      report(error);
      setNeedsRefresh(true);
      setListError(`${message} Refresh the list and review the current target before trying again.`);
    }
  };

  const refreshAfterMutation = async () => {
    setNeedsRefresh(true);
    try {
      await reload();
      setNeedsRefresh(false);
      setListError("");
    } catch (error) {
      report(error);
      setListError(
        "Your change was saved, but the target list could not be refreshed. Refresh the list before making another change.",
      );
    }
  };

  const refresh = async () => {
    if (busy) return;
    setBusy("refresh");
    setListError("");
    try {
      await reload();
      setNeedsRefresh(false);
    } catch (error) {
      report(error);
      setListError(errorText(error));
    } finally {
      setBusy(null);
    }
  };

  const create = () => {
    if (busy || needsRefresh) return;
    setFormError("");
    setNotice(null);
    setEditor({ target: null });
  };
  // A full save replaces every field, so start from the saved target, not the
  // list this tab loaded earlier: another session may have changed it.
  const edit = async (targetId: string) => {
    if (busy || needsRefresh) return;
    const controller = new AbortController();
    opening.current = controller;
    setBusy(`edit:${targetId}`);
    setFormError("");
    setListError("");
    setNotice(null);
    try {
      const [targets, rules] = await Promise.all([reload(controller.signal), checkLatest(controller.signal)]);
      if (controller.signal.aborted || !targets || rules === undefined) return;
      const current = targets.find(({ id }) => id === targetId);
      if (current && isEditableTarget(current)) {
        setEditor({ target: current });
        return;
      }
      if (!current) onMissing(targetId);
      setListError(current
        ? "This target is no longer supported, so it can’t be edited."
        : "This target no longer exists.");
      // Its Edit button may be gone; keep keyboard focus on the page.
      requestAnimationFrame(() => document.querySelector<HTMLElement>("main h1")?.focus({ preventScroll: true }));
    } catch (error) {
      if (controller.signal.aborted) return;
      report(error);
      setListError(`Couldn’t load this target’s saved settings. ${errorText(error)}`);
    } finally {
      controller.abort();
      opening.current = null;
      setBusy(null);
    }
  };

  /** Quietly bring the shared list up to date when the view opens. */
  const sync = useCallback(async () => {
    try {
      await reload();
      setListError("");
    } catch (error) {
      report(error);
      setListError(`Couldn’t refresh the target list. ${errorText(error)}`);
    }
  }, [reload, report]);
  const closeEditor = () => {
    if (busy === "save" || busy === "review") return;
    setEditor(null);
    setFormError("");
  };

  const reviewSavedSettings = async (target: EditableTarget) => {
    let latest: TargetEditConflict["latest"];
    try {
      const saved = await reload();
      if (saved) {
        const found = saved.find(({ id }) => id === target.id);
        if (!found) onMissing(target.id);
        latest = found && isEditableTarget(found) ? found : null;
      }
    } catch (error) {
      report(error);
    }
    setEditor({ target, conflict: { latest } });
  };

  const refreshEditorConflict = async () => {
    if (busy || !editor?.target || !editor.conflict) return;
    setBusy("review");
    await reviewSavedSettings(editor.target);
    setBusy(null);
  };

  const acceptLatestRevision = () => {
    const latest = editor?.conflict?.latest;
    if (busy || !latest || latest.kind !== editor.target?.kind) return;
    // Keep the user's draft mounted; only the comparison baseline changes.
    setEditor({ target: latest });
  };

  const save = async (input: TargetInput, reviewed: RoutingImpact | null, cleared: readonly string[]) => {
    if (busy || !editor || editor.conflict || needsRefresh) return;
    setBusy("save");
    setFormError("");
    const { target } = editor;
    const payload = targetPayload(input, cleared);
    try {
      const impact = target ? await checkImpact(target, input) : null;
      if (impact === undefined) return;
      if (impact && JSON.stringify(impact) !== JSON.stringify(reviewed)) {
        setFormError("Routing changed. Review the impact on new messages before saving again.");
        return;
      }
      const confirmed = await confirmedTargetWrite(
        token,
        target ? `/targets/${encodeURIComponent(target.id)}` : "/targets",
        {
          method: target ? "PUT" : "POST",
          body: JSON.stringify(target ? { ...payload, revision: target.revision } : payload),
        },
        target ? { id: target.id, revision: target.revision + 1 } : { revision: 0 },
      );
      if (!confirmed) {
        setFormError(target
          ? "Couldn’t confirm the update. Check the saved settings before retrying a delivery."
          : "Couldn’t confirm creation. Check the saved targets before adding another copy.");
        try {
          await reload();
        } catch (failure) {
          report(failure);
          setListError("The target list could not be refreshed. Refresh it before checking the saved settings.");
        }
        return;
      }
      // A saved mutation must not remain a resubmittable create form if refresh fails.
      setNotice(routingNotice(target ? "Target updated." : "Target created.", impact));
      setEditor(null);
      await refreshAfterMutation();
    } catch (error) {
      report(error);
      const conflict = target && handleConflict(target, error);
      if (target && conflict === "missing") {
        setEditor({ target, conflict: { latest: null } });
        await sync();
      } else if (target && conflict === "changed") {
        await reviewSavedSettings(target);
      } else setFormError(targetWriteError(error));
    } finally {
      setBusy(null);
    }
  };

  // Only apply a disable immediately if it has no impact or the operator
  // has already reviewed the same impact. Never advance the clicked revision.
  const toggle = async (target: EditableTarget, reviewed?: RoutingImpact) => {
    if (busy || needsRefresh) return;
    setBusy(`toggle:${target.id}`);
    setListError("");
    setDisableError("");
    setNotice(null);
    try {
      const impact = await checkImpact(target, { enabled: !target.enabled, is_default: target.is_default });
      if (impact === undefined) return;
      if (impact && JSON.stringify(impact) !== JSON.stringify(reviewed)) {
        setDisabling({ target, impact });
        return;
      }
      const confirmed = await confirmedTargetWrite(token, `/targets/${encodeURIComponent(target.id)}`, {
        method: "PATCH",
        body: JSON.stringify({ enabled: !target.enabled, revision: target.revision }),
      });
      setDisabling(null);
      if (!confirmed) {
        await refreshConflict("Couldn’t confirm the availability change.");
        return;
      }
      setNotice(
        target.enabled
          ? routingNotice("Target disabled for new messages. Already queued deliveries are unchanged.", impact)
          : { tone: "success", text: "Target enabled for new messages." },
      );
      await refreshAfterMutation();
    } catch (error) {
      report(error);
      if (handleConflict(target, error)) {
        setDisabling(null);
        await refreshConflict("This target changed before its availability was saved.");
        return;
      }
      const message = !target.enabled && error instanceof ApiError && error.status === 422 && error.message === "validation_error"
        ? `Couldn’t enable this target. ${targetValidationText(error) ?? "Check its server URL and DNS, or edit the target settings before enabling."}`
        : targetWriteError(error);
      if (reviewed) setDisableError(message);
      else setListError(message);
    } finally {
      setBusy(null);
    }
  };
  const confirmDisable = () => {
    if (disabling) void toggle(disabling.target, disabling.impact);
  };
  const closeDisable = () => {
    if (busy?.startsWith("toggle:")) return;
    setDisabling(null);
    setDisableError("");
  };

  const confirmDelete = async (target: Target) => {
    if (busy || needsRefresh) return;
    setBusy(`delete:${target.id}`);
    setDeleteError("");
    setListError("");
    setNotice(null);
    try {
      const current = (await reload())?.find(({ id }) => id === target.id);
      if (!current) setListError("This target no longer exists.");
      else if (current.revision !== target.revision) {
        setListError("This target changed. Review the current target before deleting it.");
      } else setDeleting(current);
    } catch (error) {
      report(error);
      setListError(`Couldn’t check the saved targets. ${errorText(error)}`);
    } finally {
      setBusy(null);
    }
  };
  const closeDelete = () => {
    if (busy === "delete") return;
    setDeleting(null);
    setDeleteError("");
  };

  const remove = async (reviewedLastDefault: boolean) => {
    if (busy || !deleting || needsRefresh) return;
    setBusy("delete");
    setDeleteError("");
    try {
      if (!reviewedLastDefault && deleting.enabled && deleting.is_default) {
        const latest = await checkImpact(deleting, { enabled: false, is_default: false });
        if (latest === undefined) return;
        if (latest?.lastDefault) {
          setDeleteError("The default targets changed. Review the impact before deleting this target.");
          return;
        }
      }
      const confirmed = await confirmedTargetWrite(token,
        `/targets/${encodeURIComponent(deleting.id)}?revision=${deleting.revision}`, { method: "DELETE" });
      setDeleting(null);
      if (!confirmed) {
        await refreshConflict("Couldn’t confirm deletion.");
        return;
      }
      onMissing(deleting.id);
      setNotice({ tone: "success", text: "Target deleted. Delivery history is kept; failed deliveries can no longer be retried." });
      await refreshAfterMutation();
    } catch (error) {
      report(error);
      if (handleConflict(deleting, error)) {
        setDeleting(null);
        await refreshConflict("This target changed before it could be deleted.");
        return;
      }
      setDeleteError(
        error instanceof ApiError && error.message === "target_referenced_by_routing"
          ? "Remove this target from every routing rule, including disabled rules, and save the rules before deleting it."
          : error instanceof ApiError && error.message === "target_has_unfinished_deliveries"
            ? "This target still has queued, sending, or retrying deliveries, so it can’t be deleted until they finish."
            : errorText(error),
      );
    } finally {
      setBusy(null);
    }
  };

  return {
    editor,
    deleting,
    disabling,
    busy,
    notice,
    listError,
    formError,
    deleteError,
    disableError,
    needsRefresh,
    sync,
    clearListError: () => setListError(""),
    create,
    edit,
    closeEditor,
    refreshEditorConflict,
    acceptLatestRevision,
    save,
    toggle,
    confirmDisable,
    closeDisable,
    confirmDelete,
    closeDelete,
    remove,
    refresh,
  };
}
