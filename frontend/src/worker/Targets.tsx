import { useEffect, useMemo } from "react";
import { Feedback } from "../components/Feedback";
import { Icon } from "../components/Icon";
import { Modal } from "../components/Modal";
import { TargetEditor } from "./components/TargetForm";
import { RoutingRules } from "./components/RoutingRules";
import { RoutingImpactDetails } from "./components/RoutingImpactDetails";
import { useTargets } from "./hooks/useTargets";
import type { RoutingManager } from "../hooks/useRouting";
import { isEditableTarget, isSupportedTarget, routingImpact, targetHints } from "./lib/targetAvailability";
import type { Target } from "../lib/types";

export interface TargetsProps {
  readonly routing: RoutingManager;
  readonly token: string;
  readonly targets: readonly Target[];
  readonly reload: (signal?: AbortSignal) => Promise<Target[] | undefined>;
  readonly onTargetMissing: (targetId: string) => void;
  readonly report: (error: unknown) => void;
  readonly loading?: boolean;
  readonly onRefresh?: () => void;
}

const providerNames = {
  bark: "Bark",
  ntfy: "ntfy",
  mqtt: "MQTT",
  gotify: "Gotify",
};

export function Targets({
  routing,
  token,
  targets,
  reload,
  onTargetMissing,
  report,
  loading = false,
  onRefresh,
}: TargetsProps) {
  const manager = useTargets({ token, reload, report, checkLatest: routing.checkLatest, onMissing: onTargetMissing });
  const locked = manager.busy !== null || manager.needsRefresh || loading;
  const hints = useMemo(() => targetHints(targets), [targets]);
  const targetLabel = ({ id, name }: Target) => hints.has(id) ? `${name} · ${hints.get(id)}` : name;
  const { sync } = manager;
  const { checkLatest } = routing;
  // Another session may have changed targets or rules since this tab loaded them.
  useEffect(() => {
    void sync();
    void checkLatest();
  }, [sync, checkLatest]);
  const deleteImpact = manager.deleting &&
    routingImpact(manager.deleting, { enabled: false, is_default: false }, targets, routing.latestRules);

  return (
    <main id="main-content" className="stack">
      <div className="page-heading">
        <div>
          <h1 tabIndex={-1}>Delivery targets</h1>
          <p className="muted">Choose where your notifications go.</p>
        </div>
        <div className="heading-actions">
          <button
            type="button"
            className="button secondary"
            disabled={manager.busy !== null || loading}
            onClick={() => {
              if (onRefresh && !manager.needsRefresh) {
                manager.clearListError();
                onRefresh();
              } else void manager.refresh();
            }}
          >
            <Icon name="refresh" size={16} />
            {manager.busy === "refresh" || loading ? "Refreshing…" : "Refresh"}
          </button>
          <button
            type="button"
            className="button"
            disabled={locked}
            onClick={manager.create}
          >
            <Icon name="plus" size={16} /> Add target
          </button>
        </div>
      </div>

      {manager.notice && <Feedback tone={manager.notice.tone}>{manager.notice.text}</Feedback>}
      {manager.listError && (
        <Feedback tone="error" onRetry={() => void manager.refresh()}>
          {manager.listError}
        </Feedback>
      )}

      <section
        className="panel target-list"
        aria-label="Delivery targets"
        aria-busy={loading || manager.busy === "refresh"}
      >
        {loading && targets.length === 0 ? (
          <div className="empty-state" role="status">
            <p>Loading delivery targets…</p>
          </div>
        ) : targets.length === 0 ? (
          <div className="empty-state">
            <Icon name="target" size={28} />
            <h2>No destinations yet</h2>
            <p className="muted">
              Add a delivery target, then select it in routing rules, make it a
              fallback default, or choose it when sending.
            </p>
            <button
              type="button"
              className="button"
              disabled={locked}
              onClick={manager.create}
            >
              Add your first target
            </button>
          </div>
        ) : (
          targets.map((target) => {
            const editable = isEditableTarget(target);
            const supported = isSupportedTarget(target);
            const label = targetLabel(target);
            return (
              <article className="target-row" key={target.id}>
                <div className="target-identity">
                  <h2>{target.name}</h2>
                  <p className="muted small">{providerNames[target.kind]}</p>
                  <span className="identifier small">{target.id}</span>
                </div>
                <div className="target-endpoint">
                  <p className="identifier">
                    {String(
                      target.config.server_base_url ??
                        target.config.broker_host ??
                        "Server URL hidden",
                    )}
                    {target.kind === "mqtt"
                      ? `:${target.config.broker_port ?? 1883}`
                      : ""}
                  </p>
                  {target.config.topic && (
                    <p className="muted small">
                      Topic:{" "}
                      <span className="identifier">
                        {String(target.config.topic)}
                      </span>
                    </p>
                  )}
                </div>
                <div className="target-routing">
                  <span
                    className={`status ${!supported ? "failed" : target.enabled ? "sent" : "neutral"}`}
                  >
                    {!supported ? "Unsupported target" : target.enabled ? "Enabled" : "Disabled"}
                  </span>
                  {target.is_default && <span className="tag">Default</span>}
                </div>
                <div className="target-actions">
                  {editable && (
                    <button
                      type="button"
                      className="button ghost"
                      // Disabling the focused button would drop keyboard focus
                      // before the editor opens; edit() ignores repeat clicks.
                      disabled={locked && manager.busy !== `edit:${target.id}`}
                      aria-disabled={manager.busy === `edit:${target.id}` || undefined}
                      onClick={() => void manager.edit(target.id)}
                      aria-label={manager.busy === `edit:${target.id}` ? `Opening ${label}` : `Edit ${label}`}
                    >
                      {manager.busy === `edit:${target.id}` ? "Opening…" : "Edit"}
                    </button>
                  )}
                  {editable && (supported || target.enabled) && (
                    <button
                      type="button"
                      className="button ghost"
                      // Stays focusable while its own check or save runs.
                      disabled={locked && manager.busy !== `toggle:${target.id}`}
                      aria-disabled={manager.busy === `toggle:${target.id}` || undefined}
                      onClick={() => void manager.toggle(target)}
                      aria-label={`${target.enabled ? "Disable" : "Enable"} ${label}`}
                    >
                      {manager.busy === `toggle:${target.id}`
                        ? "Saving…"
                        : target.enabled
                          ? "Disable"
                          : "Enable"}
                    </button>
                  )}
                  <button
                    type="button"
                    className="button ghost danger"
                    disabled={locked && manager.busy !== `delete:${target.id}`}
                    aria-disabled={manager.busy === `delete:${target.id}` || undefined}
                    onClick={() => void manager.confirmDelete(target)}
                    aria-label={`Delete ${label}`}
                  >
                    Delete
                  </button>
                </div>
              </article>
            );
          })
        )}
      </section>

      <p className="muted small">
        Enabled default targets receive automatically routed messages only when
        no routing rule matches. A message is rejected and not stored if any
        target it selects is disabled or unsupported, including a target chosen
        by a matching rule. Disabling a target does not cancel deliveries
        already queued.
      </p>

      <RoutingRules manager={routing} targets={targets} targetsLoading={loading} hints={hints} />

      <TargetEditor manager={manager} targets={targets} latestRules={routing.latestRules} />

      {manager.disabling && (
        <Modal
          title="Disable delivery target?"
          onClose={manager.closeDisable}
          busy={manager.busy !== null}
        >
          <div className="stack">
            <p>
              Disable <strong>{targetLabel(manager.disabling.target)}</strong> for new
              messages? Deliveries already queued are unchanged.
            </p>
            <RoutingImpactDetails impact={manager.disabling.impact} />
            {manager.disableError && (
              <Feedback tone="error">{manager.disableError}</Feedback>
            )}
            <div className="form-actions">
              <button
                type="button"
                className="button secondary"
                disabled={manager.busy !== null}
                onClick={manager.closeDisable}
              >
                Keep enabled
              </button>
              <button
                type="button"
                className="button danger"
                disabled={manager.busy !== null}
                onClick={manager.confirmDisable}
              >
                {manager.busy === `toggle:${manager.disabling.target.id}`
                  ? "Disabling…"
                  : "Disable target"}
              </button>
            </div>
          </div>
        </Modal>
      )}

      {manager.deleting && (
        <Modal
          title="Delete delivery target?"
          onClose={manager.closeDelete}
          busy={manager.busy === "delete"}
        >
          <div className="stack">
            <p>
              Delete <strong>{targetLabel(manager.deleting)}</strong>? This cannot be
              undone.
            </p>
            <p className="muted">
              Remove this target from every routing rule, including disabled
              rules, and save the rules first. Targets with queued, sending, or
              retrying deliveries cannot be deleted yet. Delivery history is kept,
              but failed deliveries can no longer be retried after deletion.
            </p>
            {deleteImpact?.lastDefault && (
              <Feedback tone="warning">
                This is the only enabled default target. After it is deleted,
                automatically routed messages that match no rule are rejected
                and not stored.
              </Feedback>
            )}
            {manager.deleteError && (
              <Feedback tone="error">{manager.deleteError}</Feedback>
            )}
            <div className="form-actions">
              <button
                type="button"
                className="button secondary"
                disabled={manager.busy === "delete"}
                onClick={manager.closeDelete}
              >
                Cancel
              </button>
              <button
                type="button"
                className="button danger"
                disabled={manager.busy === "delete"}
                onClick={() => void manager.remove(Boolean(deleteImpact?.lastDefault))}
              >
                {manager.busy === "delete" ? "Deleting…" : "Delete target"}
              </button>
            </div>
          </div>
        </Modal>
      )}
    </main>
  );
}
