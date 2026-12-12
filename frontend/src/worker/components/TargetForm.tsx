import { useEffect, useId, useRef, useState } from "react";
import {
  isSupportedKind,
  routingImpact,
  type EditableTarget,
  type RoutingImpact,
  type TargetAvailability,
} from "../lib/targetAvailability";
import type { RoutingRule, SupportedKind, Target, TargetInput } from "../../lib/types";
import { Feedback } from "../../components/Feedback";
import { Modal } from "../../components/Modal";
import type { TargetEditConflict, useTargets } from "../hooks/useTargets";
import { RoutingImpactDetails } from "./RoutingImpactDetails";

const serverHelp = {
  bark: "The Bark server root, such as https://api.day.app, without your device key.",
  ntfy: "The ntfy server root, such as https://ntfy.sh, not a topic URL.",
  gotify: "Your Gotify server address, without /message.",
};
const credentialField = { bark: "device_key", ntfy: "access_token", gotify: "app_token" };

function publishAddress(kind: SupportedKind, value: TargetInput["config"][string] | undefined): string | null {
  if (typeof value !== "string") return null;
  try {
    const url = new URL(value);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    if (kind !== "ntfy") {
      url.pathname = `${url.pathname.replace(/\/+$/, "")}/${kind === "bark" ? "push" : "message"}`;
    }
    return url.href;
  } catch {
    return null;
  }
}

interface TargetEditorProps {
  readonly manager: ReturnType<typeof useTargets>;
  readonly targets: readonly Target[];
  readonly latestRules: readonly RoutingRule[] | null;
}

export function TargetEditor({ manager, targets, latestRules }: TargetEditorProps) {
  if (!manager.editor) return null;
  const { target, conflict } = manager.editor;
  const busy = manager.busy === "save" || manager.busy === "review";
  const impact = (next: TargetAvailability) => target ? routingImpact(target, next, targets, latestRules) : null;
  return (
    <Modal title={target ? "Edit target" : "Add delivery target"} onClose={manager.closeEditor} busy={busy}>
      <TargetForm
        target={target}
        busy={busy}
        error={manager.formError}
        conflict={conflict}
        onRefreshConflict={() => void manager.refreshEditorConflict()}
        onAcceptLatestRevision={manager.acceptLatestRevision}
        impact={impact}
        onSubmit={(input, cleared) => manager.save(input, impact(input), cleared)}
        onCancel={manager.closeEditor}
      />
    </Modal>
  );
}

interface TargetFormProps {
  readonly target: EditableTarget | null;
  readonly busy: boolean;
  readonly error: string;
  readonly conflict: TargetEditConflict | undefined;
  readonly onRefreshConflict: () => void;
  readonly onAcceptLatestRevision: () => void;
  /** What saving this availability would break in the saved routing. */
  readonly impact: (next: TargetAvailability) => RoutingImpact | null;
  /** `cleared` names saved secrets to remove. */
  readonly onSubmit: (input: TargetInput, cleared: readonly string[]) => Promise<void>;
  readonly onCancel: () => void;
}

function TargetForm({
  target,
  busy,
  error,
  conflict,
  onRefreshConflict,
  onAcceptLatestRevision,
  impact: impactOf,
  onSubmit,
  onCancel,
}: TargetFormProps) {
  const id = useId();
  const [draft, setDraft] = useState<TargetInput>(() =>
    target
      ? {
          name: target.name,
          kind: target.kind,
          config: { ...target.config },
          enabled: target.enabled,
          is_default: target.is_default,
        }
      : {
          name: "",
          kind: "bark",
          config: {},
          enabled: true,
          is_default: false,
        },
  );
  const [clearAccessToken, setClearAccessToken] = useState(false);
  const impact = impactOf({ enabled: draft.enabled, is_default: draft.is_default });
  const address = publishAddress(draft.kind, String(draft.config.server_base_url ?? "").trim().replace(/\/+$/, ""));
  const addressChanged = Boolean(target && (target.delivery_error ||
    (address && address !== publishAddress(target.kind, target.config.server_base_url))));
  const connectionChanged = target && (addressChanged || draft.config.topic !== target.config.topic ||
    clearAccessToken || String(draft.config[credentialField[draft.kind]] ?? "").trim() !== "");
  const review = conflict?.latest;
  const nameInput = useRef<HTMLInputElement>(null);
  const errorRegion = useRef<HTMLDivElement>(null);
  // The submit button sits below a scrolled form; bring a new save error into view.
  useEffect(() => {
    if (error || conflict) errorRegion.current?.scrollIntoView({ block: "nearest" });
  }, [error, conflict]);
  const field = (name: string, value: string | number | boolean) => {
    const changedAddress = name === "server_base_url" && address !==
      publishAddress(draft.kind, String(value).trim().replace(/\/+$/, ""));
    if (changedAddress) setClearAccessToken(false);
    setDraft((previous) => ({
      ...previous,
      config: {
        ...previous.config,
        ...(changedAddress ? { [credentialField[previous.kind]]: "" } : {}),
        [name]: value,
      },
    }));
  };
  const textField = (
    name: string,
    label: string,
    options: {
      secret?: boolean;
      required?: boolean;
      placeholder?: string;
      help?: string;
      pattern?: string;
      url?: boolean;
      disabled?: boolean;
    } = {},
  ) => {
    const help = options.help ?? (options.secret && target
      ? addressChanged
        ? "Enter the credential for the new server address."
        : "Leave blank to keep the stored credential."
      : undefined);
    // Keep help text out of the accessible name; it is the field's description.
    return (
      <div className="field">
        <label htmlFor={`${id}-${name}`}>{label}</label>
        <input
          id={`${id}-${name}`}
          type={options.secret ? "password" : options.url ? "url" : "text"}
          autoComplete={options.secret ? "new-password" : "off"}
          value={String(draft.config[name] ?? "")}
          onChange={(event) => field(name, event.target.value)}
          required={options.required}
          placeholder={options.placeholder}
          pattern={options.pattern}
          disabled={options.disabled}
          aria-describedby={help ? `${id}-${name}-help` : undefined}
        />
        {help && (
          <span className="field-help" id={`${id}-${name}-help`}>
            {help}
          </span>
        )}
      </div>
    );
  };

  return (
    <form
      className="stack"
      onSubmit={(event) => {
        event.preventDefault();
        void onSubmit(draft, draft.kind === "ntfy" && clearAccessToken ? ["access_token"] : []);
      }}
      aria-busy={busy}
    >
      <p className="muted small">
        Credentials are encrypted on your server and are never returned to this
        dashboard.
      </p>
      {(error || conflict) && (
        <div ref={errorRegion} className="form-error">
          {error && <Feedback tone="error">{error}</Feedback>}
          {conflict && (
            <Feedback tone="error">
              <div className="stack">
                <strong>This target changed after you opened the editor.</strong>
                {review === undefined ? (
                  <>
                    <p>Couldn’t load the saved settings. Refresh them to compare with your draft.</p>
                    <button type="button" className="button secondary" onClick={onRefreshConflict} disabled={busy}>
                      Refresh saved settings
                    </button>
                  </>
                ) : review === null ? (
                  <p>This target was deleted or is no longer editable. Your draft cannot be saved.</p>
                ) : (
                  <>
                    <p>Current saved settings:</p>
                    <ul>
                      <li>Target name: {review.name}</li>
                      <li>Provider: {review.kind}</li>
                      <li>Server URL: <span className="identifier">{String(review.config.server_base_url ?? "Hidden")}</span></li>
                      {review.kind === "ntfy" && <li>Topic: {String(review.config.topic)}</li>}
                      <li>{review.enabled ? "Enabled" : "Disabled"} for new messages</li>
                      <li>{review.is_default ? "Fallback default target" : "Not a fallback default target"}</li>
                    </ul>
                    {review.kind === draft.kind ? (
                      <>
                        <p>Compare these settings with your draft before continuing. Using the latest revision keeps your draft; saving it will replace the saved settings.</p>
                        <button
                          type="button"
                          className="button secondary"
                          disabled={busy}
                          onClick={() => {
                            onAcceptLatestRevision();
                            nameInput.current?.focus();
                          }}
                        >
                          Use latest revision
                        </button>
                      </>
                    ) : (
                      <p>The provider changed. Close this editor and reopen the saved target to edit the new provider.</p>
                    )}
                  </>
                )}
              </div>
            </Feedback>
          )}
        </div>
      )}
      <fieldset className="form-section" disabled={busy}>
        <legend>Destination</legend>
        <div className="form-grid">
          <label className="field" htmlFor={`${id}-name`}>
            Target name
            <input
              id={`${id}-name`}
              ref={nameInput}
              value={draft.name}
              onChange={(event) =>
                setDraft((previous) => ({
                  ...previous,
                  name: event.target.value,
                }))
              }
              required
              maxLength={200}
              autoComplete="off"
              placeholder="e.g. Personal phone"
            />
          </label>
          <div className="field">
            <label htmlFor={`${id}-provider`}>Provider</label>
            <select
              id={`${id}-provider`}
              value={draft.kind}
              disabled={Boolean(target)}
              aria-describedby={target ? `${id}-provider-help` : undefined}
              onChange={(event) => {
                const kind = event.target.value;
                if (isSupportedKind(kind))
                  setDraft((previous) => ({ ...previous, kind, config: {} }));
              }}
            >
              <option value="bark">Bark</option>
              <option value="ntfy">ntfy</option>
              <option value="gotify">Gotify</option>
            </select>
            {target && (
              <span className="field-help" id={`${id}-provider-help`}>
                Provider is fixed for this target.
              </span>
            )}
          </div>
        </div>
      </fieldset>

      <fieldset className="form-section" disabled={busy}>
        <legend>Provider connection</legend>
        {textField("server_base_url", "Server URL", {
          required: true,
          url: true,
          help: `${serverHelp[draft.kind]} Use a public domain on HTTP port 80 or HTTPS port 443.`,
        })}
        {draft.kind === "bark" &&
          textField("device_key", "Device key", {
            required: !target || addressChanged,
            secret: true,
          })}
        {draft.kind === "ntfy" && (
          <>
            {textField("topic", "Topic", {
              required: true,
              // Browsers compile pattern with the v flag, which needs an escaped "-".
              pattern: "[A-Za-z0-9_\\-]{1,64}",
              help: "Up to 64 letters, numbers, underscores and hyphens.",
            })}
            {textField("access_token", "Access token (optional)", {
              secret: true,
              required: addressChanged && !clearAccessToken,
              disabled: clearAccessToken,
              help: clearAccessToken
                ? addressChanged
                  ? "The new server address will be used without an access token."
                  : "Saving removes the stored access token."
                : addressChanged
                  ? "Enter the token for the new server address or choose to use it without a token."
                  : undefined,
            })}
            {target && (
              <label className="checkbox-row">
                <input
                  type="checkbox"
                  checked={clearAccessToken}
                  onChange={(event) => setClearAccessToken(event.target.checked)}
                />
                {addressChanged ? "Use the new address without a token" : "Remove the saved access token"}
              </label>
            )}
          </>
        )}
        {draft.kind === "gotify" &&
          textField("app_token", "Application token", {
            required: !target || addressChanged,
            secret: true,
          })}
        {connectionChanged && (
          <Feedback tone="warning">
            Queued deliveries and manual retries use the new settings on their next attempt.
            Saving does not requeue failed deliveries.
          </Feedback>
        )}
      </fieldset>

      <fieldset className="form-section" disabled={busy}>
        <legend>Routing</legend>
        <label className="checkbox-row">
          <input
            type="checkbox"
            checked={draft.enabled}
            onChange={(event) =>
              setDraft((previous) => ({
                ...previous,
                enabled: event.target.checked,
              }))
            }
          />
          Enabled for new messages
        </label>
        <label className="checkbox-row">
          <input
            type="checkbox"
            checked={draft.is_default}
            onChange={(event) =>
              setDraft((previous) => ({
                ...previous,
                is_default: event.target.checked,
              }))
            }
          />
          Fallback default target
        </label>
        <p className="field-help">
          These choices apply to new messages. Automatic routing uses enabled
          defaults only when no rule matches.
        </p>
        {impact && (
          <Feedback tone="warning">
            <RoutingImpactDetails impact={impact} />
          </Feedback>
        )}
      </fieldset>

      <div className="form-actions">
        <button
          type="button"
          className="button secondary"
          disabled={busy}
          onClick={onCancel}
        >
          Cancel
        </button>
        <button type="submit" className="button" disabled={busy || Boolean(conflict)}>
          {busy ? "Saving…" : target ? "Save target" : "Create target"}
        </button>
      </div>
    </form>
  );
}
