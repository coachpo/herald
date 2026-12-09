import { useId, useState } from "react";
import { isSupportedKind, type EditableTarget } from "../lib/targetAvailability";
import type { TargetInput } from "../../lib/types";
import { Feedback } from "../../components/Feedback";

export interface TargetFormProps {
  readonly target: EditableTarget | null;
  readonly busy: boolean;
  readonly error: string;
  readonly onSubmit: (input: TargetInput) => Promise<void>;
  readonly onCancel: () => void;
}

export function TargetForm({
  target,
  busy,
  error,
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
    } = {},
  ) => {
    const help =
      options.secret && target
        ? "Leave blank to keep the stored credential."
        : options.help;
    return (
      <label className="field" htmlFor={`${id}-${name}`}>
        {label}
        <input
          id={`${id}-${name}`}
          type={options.secret ? "password" : options.url ? "url" : "text"}
          autoComplete={options.secret ? "new-password" : "off"}
          value={String(draft.config[name] ?? "")}
          onChange={(event) => field(name, event.target.value)}
          required={options.required && !(options.secret && target)}
          placeholder={options.placeholder}
          pattern={options.pattern}
          aria-describedby={help ? `${id}-${name}-help` : undefined}
        />
        {help && (
          <span className="field-help" id={`${id}-${name}-help`}>
            {help}
          </span>
        )}
      </label>
    );
  };

  return (
    <form
      className="stack"
      onSubmit={(event) => {
        event.preventDefault();
        void onSubmit(draft);
      }}
      aria-busy={busy}
    >
      <p className="muted small">
        Credentials are encrypted on your server and are never returned to this
        dashboard.
      </p>
      {error && <Feedback tone="error">{error}</Feedback>}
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
          <label className="field" htmlFor={`${id}-provider`}>
            Provider
            <select
              id={`${id}-provider`}
              value={draft.kind}
              disabled={Boolean(target)}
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
              <span className="field-help">
                Provider is fixed for this target.
              </span>
            )}
          </label>
        </div>
      </fieldset>

      <fieldset className="form-section" disabled={busy}>
        <legend>Provider connection</legend>
        {textField("server_base_url", "Server URL", {
          required: true,
          url: true,
          help: "Use a public domain on HTTP port 80 or HTTPS port 443.",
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
              pattern: "[A-Za-z0-9_-]+",
              help: "Letters, numbers, underscores and hyphens only.",
            })}
            {textField("access_token", "Access token (optional)", {
              secret: true,
            })}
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
