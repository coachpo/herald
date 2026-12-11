import { useEffect, useId, useRef, useState } from "react";
import {
  isSupportedKind,
  type EditableTarget,
  type RoutingImpact,
  type TargetAvailability,
} from "../lib/targetAvailability";
import type { TargetInput } from "../../lib/types";
import { Feedback } from "../../components/Feedback";
import { RoutingImpactDetails } from "./RoutingImpactDetails";

const serverHelp = {
  bark: "The Bark server root, such as https://api.day.app, without your device key.",
  ntfy: "The ntfy server root, such as https://ntfy.sh, not a topic URL.",
  gotify: "Your Gotify server address, without /message.",
};

export interface TargetFormProps {
  readonly target: EditableTarget | null;
  readonly busy: boolean;
  readonly error: string;
  /** What saving this availability would break in the saved routing. */
  readonly impact: (next: TargetAvailability) => RoutingImpact | null;
  /** `cleared` names saved secrets to remove; other blank secrets keep their saved values. */
  readonly onSubmit: (input: TargetInput, cleared: readonly string[]) => Promise<void>;
  readonly onCancel: () => void;
}

export function TargetForm({
  target,
  busy,
  error,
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
  // Blank secrets mean "keep"; the optional ntfy token needs an explicit removal.
  const [clearAccessToken, setClearAccessToken] = useState(false);
  const impact = impactOf({ enabled: draft.enabled, is_default: draft.is_default });
  const errorRegion = useRef<HTMLDivElement>(null);
  // The submit button sits below a scrolled form; bring a new save error into view.
  useEffect(() => {
    if (error) errorRegion.current?.scrollIntoView({ block: "nearest" });
  }, [error]);
  const field = (name: string, value: string | number | boolean) => {
    setDraft((previous) => ({
      ...previous,
      config: { ...previous.config, [name]: value },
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
    const help = options.help ??
      (options.secret && target ? "Leave blank to keep the stored credential." : undefined);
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
          required={options.required && !(options.secret && target)}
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
      {error && (
        <div ref={errorRegion} className="form-error">
          <Feedback tone="error">{error}</Feedback>
        </div>
      )}
      <fieldset className="form-section" disabled={busy}>
        <legend>Destination</legend>
        <div className="form-grid">
          <label className="field" htmlFor={`${id}-name`}>
            Target name
            <input
              id={`${id}-name`}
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
            required: true,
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
              disabled: clearAccessToken,
              help: clearAccessToken ? "Saving removes the stored access token." : undefined,
            })}
            {target && (
              <label className="checkbox-row">
                <input
                  type="checkbox"
                  checked={clearAccessToken}
                  onChange={(event) => setClearAccessToken(event.target.checked)}
                />
                Remove the saved access token
              </label>
            )}
          </>
        )}
        {draft.kind === "gotify" &&
          textField("app_token", "Application token", {
            required: true,
            secret: true,
          })}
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
          Automatic routing uses enabled default targets only when no rule
          matches. Existing queued deliveries are not changed.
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
        <button type="submit" className="button" disabled={busy}>
          {busy ? "Saving…" : target ? "Save target" : "Create target"}
        </button>
      </div>
    </form>
  );
}
