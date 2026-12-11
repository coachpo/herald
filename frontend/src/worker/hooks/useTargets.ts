import { useState } from "react";
import { api, ApiError, errorText } from "../../lib/api";
import { targetWriteError, type EditableTarget } from "../lib/targetAvailability";
import type { Config, Target, TargetInput } from "../../lib/types";

interface UseTargetsOptions {
  readonly token: string;
  readonly reload: () => Promise<void>;
  readonly report: (error: unknown) => void;
}

function targetPayload(input: TargetInput): TargetInput {
  const config: Config = { ...input.config };
  for (const key of ["device_key", "access_token", "app_token"]) {
    if (config[key] === "") delete config[key];
  }
  return { ...input, config };
}

export function useTargets({ token, reload, report }: UseTargetsOptions) {
  const [editor, setEditor] = useState<{ target: EditableTarget | null } | null>(null);
  const [deleting, setDeleting] = useState<Target | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [notice, setNotice] = useState("");
  const [listError, setListError] = useState("");
  const [formError, setFormError] = useState("");
  const [deleteError, setDeleteError] = useState("");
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
    setNotice("");
    setEditor({ target: null });
  };
  const edit = (target: EditableTarget) => {
    if (busy || needsRefresh) return;
    setFormError("");
    setNotice("");
    setEditor({ target });
  };
  const closeEditor = () => {
    if (busy === "save") return;
    setEditor(null);
    setFormError("");
  };

  const save = async (input: TargetInput) => {
    if (busy || !editor || needsRefresh) return;
    setBusy("save");
    setFormError("");
    try {
      await api<Target>(
        token,
        editor.target ? `/targets/${editor.target.id}` : "/targets",
        {
          method: editor.target ? "PUT" : "POST",
          body: JSON.stringify(targetPayload(input)),
        },
      );
    } catch (error) {
      report(error);
      setFormError(targetWriteError(error));
      setBusy(null);
      return;
    }
    // A saved mutation must not remain a resubmittable create form if refresh fails.
    setNotice(editor.target ? "Target updated." : "Target created.");
    setEditor(null);
    await refreshAfterMutation();
    setBusy(null);
  };

  const toggle = async (target: EditableTarget) => {
    if (busy || needsRefresh) return;
    setBusy(`toggle:${target.id}`);
    setListError("");
    setNotice("");
    try {
      await api<void>(token, `/targets/${encodeURIComponent(target.id)}`, {
        method: "PATCH",
        body: JSON.stringify({ enabled: !target.enabled }),
      });
    } catch (error) {
      report(error);
      setListError(!target.enabled && error instanceof ApiError && error.status === 422 && error.message === "validation_error"
        ? "Couldn’t validate this target’s saved configuration. Check its server URL and DNS, or edit the target settings before enabling."
        : targetWriteError(error));
      setBusy(null);
      return;
    }
    setNotice(
      target.enabled
        ? "Target disabled for new messages. Already queued deliveries are unchanged."
        : "Target enabled for new messages.",
    );
    await refreshAfterMutation();
    setBusy(null);
  };

  const confirmDelete = (target: Target) => {
    if (busy || needsRefresh) return;
    setDeleteError("");
    setDeleting(target);
    setNotice("");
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
          : errorText(error),
      );
      setBusy(null);
      return;
    }
    setDeleting(null);
    setNotice("Target deleted. Successful delivery history is kept.");
    await refreshAfterMutation();
    setBusy(null);
  };

  return {
    editor,
    deleting,
    busy,
    notice,
    listError,
    formError,
    deleteError,
    needsRefresh,
    create,
    edit,
    closeEditor,
    save,
    toggle,
    confirmDelete,
    closeDelete,
    remove,
    refresh,
  };
}
