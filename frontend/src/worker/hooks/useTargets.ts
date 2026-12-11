import { useCallback, useState } from "react";
import { api, ApiError, errorText } from "../../lib/api";
import {
  isEditableTarget,
  targetValidationText,
  targetWriteError,
  type EditableTarget,
  type RoutingImpact,
} from "../lib/targetAvailability";
import type { Config, Target, TargetInput } from "../../lib/types";

export type TargetNotice = { readonly tone: "success" | "warning"; readonly text: string };

interface UseTargetsOptions {
  readonly token: string;
  readonly reload: () => Promise<Target[] | undefined>;
  readonly report: (error: unknown) => void;
}

// The Worker keeps a saved secret that an update omits; an empty optional token removes it.
function targetPayload(input: TargetInput, cleared: readonly string[]): TargetInput {
  const config: Config = { ...input.config };
  for (const key of ["device_key", "access_token", "app_token"]) {
    if (cleared.includes(key)) config[key] = "";
    else if (config[key] === "") delete config[key];
  }
  return { ...input, config };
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

export function useTargets({ token, reload, report }: UseTargetsOptions) {
  const [editor, setEditor] = useState<{ target: EditableTarget | null } | null>(null);
  const [deleting, setDeleting] = useState<Target | null>(null);
  const [disabling, setDisabling] = useState<EditableTarget | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [notice, setNotice] = useState<TargetNotice | null>(null);
  const [listError, setListError] = useState("");
  const [formError, setFormError] = useState("");
  const [deleteError, setDeleteError] = useState("");
  const [disableError, setDisableError] = useState("");
  const [needsRefresh, setNeedsRefresh] = useState(false);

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
  const edit = async (target: EditableTarget) => {
    if (busy || needsRefresh) return;
    setBusy(`edit:${target.id}`);
    setFormError("");
    setListError("");
    setNotice(null);
    try {
      const current = (await reload())?.find(({ id }) => id === target.id);
      if (current && isEditableTarget(current)) {
        setEditor({ target: current });
      } else {
        setListError(current
          ? "This target is no longer supported, so it can’t be edited."
          : "This target no longer exists. The list now shows the saved targets.");
        // Its Edit button may be gone; keep keyboard focus on the page.
        requestAnimationFrame(() => document.querySelector<HTMLElement>("main h1")?.focus({ preventScroll: true }));
      }
    } catch (error) {
      report(error);
      setListError(`Couldn’t load this target’s saved settings. ${errorText(error)}`);
    } finally {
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
    if (busy === "save") return;
    setEditor(null);
    setFormError("");
  };

  const save = async (input: TargetInput, impact: RoutingImpact | null, cleared: readonly string[]) => {
    if (busy || !editor || needsRefresh) return;
    setBusy("save");
    setFormError("");
    try {
      await api<Target>(
        token,
        editor.target ? `/targets/${editor.target.id}` : "/targets",
        {
          method: editor.target ? "PUT" : "POST",
          body: JSON.stringify(targetPayload(input, cleared)),
        },
      );
    } catch (error) {
      report(error);
      setFormError(targetWriteError(error));
      setBusy(null);
      return;
    }
    // A saved mutation must not remain a resubmittable create form if refresh fails.
    setNotice(routingNotice(editor.target ? "Target updated." : "Target created.", impact));
    setEditor(null);
    await refreshAfterMutation();
    setBusy(null);
  };

  // Callers check `busy` before starting; this may continue a toggle already marked busy.
  const setAvailability = async (target: EditableTarget, impact: RoutingImpact | null, confirmed: boolean) => {
    setBusy(`toggle:${target.id}`);
    setListError("");
    setDisableError("");
    setNotice(null);
    try {
      await api<void>(token, `/targets/${encodeURIComponent(target.id)}`, {
        method: "PATCH",
        body: JSON.stringify({ enabled: !target.enabled }),
      });
    } catch (error) {
      report(error);
      const message = !target.enabled && error instanceof ApiError && error.status === 422 && error.message === "validation_error"
        ? `Couldn’t enable this target. ${targetValidationText(error) ?? "Check its server URL and DNS, or edit the target settings before enabling."}`
        : targetWriteError(error);
      if (confirmed) setDisableError(message);
      else setListError(message);
      setBusy(null);
      return;
    }
    setDisabling(null);
    setNotice(
      target.enabled
        ? routingNotice("Target disabled for new messages. Already queued deliveries are unchanged.", impact)
        : { tone: "success", text: "Target enabled for new messages." },
    );
    await refreshAfterMutation();
    setBusy(null);
  };

  // Disabling a target that routing still needs rejects matching receipts, so
  // ask first; enabling, or a disable with no such effect, applies at once.
  // The check reads the rules the server holds now, not this tab's snapshot.
  const toggle = async (target: EditableTarget, currentImpact: () => Promise<RoutingImpact | null>) => {
    if (busy || needsRefresh) return;
    if (!target.enabled) {
      await setAvailability(target, null, false);
      return;
    }
    setBusy(`toggle:${target.id}`);
    const impact = await currentImpact();
    if (!impact) {
      await setAvailability(target, null, false);
      return;
    }
    setBusy(null);
    setListError("");
    setDisableError("");
    setNotice(null);
    setDisabling(target);
  };
  // The caller passes the impact it shows now; rules may have loaded since the click.
  const confirmDisable = (impact: RoutingImpact | null) => {
    if (disabling && !busy) void setAvailability(disabling, impact, true);
  };
  const closeDisable = () => {
    if (busy?.startsWith("toggle:")) return;
    setDisabling(null);
    setDisableError("");
  };

  const confirmDelete = (target: Target) => {
    if (busy || needsRefresh) return;
    setDeleteError("");
    setDeleting(target);
    setNotice(null);
  };
  const closeDelete = () => {
    if (busy === "delete") return;
    setDeleting(null);
    setDeleteError("");
  };

  const remove = async () => {
    if (busy || !deleting || needsRefresh) return;
    setBusy("delete");
    setDeleteError("");
    try {
      await api<void>(token, `/targets/${deleting.id}`, { method: "DELETE" });
    } catch (error) {
      report(error);
      setDeleteError(
        error instanceof ApiError && error.message === "target_referenced_by_routing"
          ? "Remove this target from every routing rule, including disabled rules, and save the rules before deleting it."
          : error instanceof ApiError && error.message === "target_has_unfinished_deliveries"
            ? "This target still has unfinished deliveries (queued, sending, retrying, or failed), so it can’t be deleted. Failed deliveries stay until a manual retry succeeds."
            : errorText(error),
      );
      setBusy(null);
      return;
    }
    setDeleting(null);
    setNotice({ tone: "success", text: "Target deleted. Successful delivery history is kept." });
    await refreshAfterMutation();
    setBusy(null);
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
