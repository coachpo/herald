import { useEffect, useRef, useState } from "react";
import type { Health, Settings } from "../lib/types";
import { api, errorText, writeRejected } from "../lib/api";
import { dateTime } from "../lib/presentation";
import type { HealthState } from "./hooks/useHealth";
import { schedulerCauses } from "./components/SchedulerNotice";
import { Feedback } from "../components/Feedback";
import { Modal } from "../components/Modal";
import { Icon } from "../components/Icon";

interface ConnectionProps {
  readonly token: string;
  readonly settings: Settings | null;
  readonly health: HealthState;
  readonly onDisconnect: () => void;
  readonly report: (error: unknown) => void;
}

const schedulerStates = {
  active: {
    label: "Active",
    tone: "sent",
    detail: "A delivery scan completed recently. This doesn’t prove that a provider accepted or displayed a message; check each delivery’s result.",
  },
  not_scanned: {
    label: "No scan yet",
    tone: "pending",
    detail: `No delivery scan has completed, so queued messages wait. ${schedulerCauses}`,
  },
  stale: {
    label: "No recent scan",
    tone: "pending",
    detail: `No delivery scan has completed recently, so queued messages wait. ${schedulerCauses}`,
  },
} as const;

function SchedulerStatus({ health, checkedAt }: { readonly health: Health; readonly checkedAt?: Date }) {
  const checked = checkedAt && (
    <p className="small muted">Checked at {checkedAt.toLocaleTimeString()}</p>
  );
  if (health.database === "unavailable") {
    return (
      <>
        <p role="status">
          <span className="status failed">Database unavailable</span>{" "}
          Herald couldn’t reach its database, so it can’t accept or forward
          messages.
        </p>
        {checked}
      </>
    );
  }
  const { status, last_success_at: lastScan, due_count: due } = health.scheduler;
  const state = schedulerStates[status];
  return (
    <>
      <p role="status">
        <span className={`status ${state.tone}`}>{state.label}</span>
      </p>
      <p>
        Last successful scan:{" "}
        {lastScan ? <time dateTime={lastScan}>{dateTime(lastScan)}</time> : "none yet"}
        <br />
        Deliveries due now: {due}
        <br />
        Worker version: {health.version}
      </p>
      <p className="small muted">{state.detail}</p>
      {checked}
    </>
  );
}

export function Connection({
  token,
  settings,
  health,
  onDisconnect,
  report,
}: ConnectionProps) {
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [cleanupResult, setCleanupResult] = useState<number | "unconfirmed" | null>(null);
  const cleanupRequest = useRef<AbortController | null>(null);
  useEffect(() => () => cleanupRequest.current?.abort(), []);
  const cleanup = async () => {
    if (cleanupRequest.current) return;
    const controller = new AbortController();
    cleanupRequest.current = controller;
    setBusy(true);
    setError("");
    setCleanupResult(null);
    try {
      const result = await api<{ deleted: number }>(token, "/cleanup", {
        method: "POST",
        signal: controller.signal,
      });
      if (controller.signal.aborted) return;
      if (!Number.isSafeInteger(result?.deleted) || result.deleted < 0) throw new Error("Invalid cleanup result");
      setCleanupResult(result.deleted);
      setConfirm(false);
    } catch (failure) {
      if (controller.signal.aborted) return;
      if (writeRejected(failure)) setError(errorText(failure));
      else {
        setCleanupResult("unconfirmed");
        setConfirm(false);
      }
      report(failure);
    } finally {
      if (!controller.signal.aborted) {
        cleanupRequest.current = null;
        setBusy(false);
      }
    }
  };
  return (
    <main id="main-content" className="connection-page">
      <div className="page-heading">
        <div>
          <h1 tabIndex={-1}>Connection</h1>
          <p className="muted">
            Ingest from your scripts. Keep control of your history.
          </p>
        </div>
      </div>
      <section className="settings-section">
        <div>
          <h2>Receive from your scripts</h2>
          <p className="muted">
            Use the separate <code>HERALD_INGEST_TOKEN</code> configured for your
            Herald Worker, not your management token.
          </p>
        </div>
        <div className="settings-content">
          {!settings ? (
            <p role="status" className="muted">
              Connection settings are not available yet.
            </p>
          ) : (
            <>
              <p>
                POST JSON to <code>{settings.ingest_path}</code> with{" "}
                <code>Authorization: Bearer $HERALD_INGEST_TOKEN</code>.
              </p>
              <pre>{`curl -X POST "${window.location.origin}${settings.ingest_path}" \\\n  -H "Authorization: Bearer $HERALD_INGEST_TOKEN" \\\n  -H 'Content-Type: application/json' \\\n  -d '{"body":"Hello from my script"}'`}</pre>
              <p className="small muted">
                Omit <code>target_ids</code> to select targets by routing rules;
                only zero matching rules falls back to all enabled default
                targets. Include a nonempty array of target IDs to bypass rules
                and defaults. A successful receipt confirms storage; forwarding
                is asynchronous.
              </p>
            </>
          )}
        </div>
      </section>
      <section className="settings-section">
        <div>
          <h2>Delivery scheduler</h2>
          <p className="muted">
            Scheduled scans forward queued messages and retry failed attempts.
          </p>
        </div>
        <div className="settings-content">
          {health.health ? (
            <SchedulerStatus health={health.health} checkedAt={health.checkedAt} />
          ) : !health.error ? (
            <p role="status" className="muted">Checking the scheduler…</p>
          ) : null}
          {health.error && (
            <Feedback tone="error">
              Couldn’t check the scheduler. {health.error}
            </Feedback>
          )}
          {/* Stays enabled so focus survives the check; a repeat press replaces it. */}
          <button className="secondary" onClick={health.check} aria-disabled={health.checking || undefined}>
            <Icon name="refresh" />
            {health.checking ? "Checking…" : "Check again"}
          </button>
        </div>
      </section>
      <section className="settings-section">
        <div>
          <h2>Delivered history</h2>
          <p className="muted">
            Remove old successful history without losing unfinished work.
          </p>
        </div>
        <div className="settings-content">
          <p>
            {settings
              ? `Only messages with all deliveries completed more than ${settings.retention_days} days ago are removed. Pending, retrying and failed deliveries are always kept.`
              : "Load connection settings to see the configured retention period."}
          </p>
          <button
            className="secondary danger"
            disabled={!settings || busy}
            onClick={() => {
              setConfirm(true);
              setError("");
            }}
          >
            <Icon name="clock" />
            Clean up delivered history
          </button>
          {cleanupResult === "unconfirmed" ? (
            <Feedback tone="warning">
              Couldn’t confirm the cleanup result. Check Messages before running cleanup again.
            </Feedback>
          ) : cleanupResult !== null && (
            <Feedback tone="success">
              Removed {cleanupResult} fully delivered message{cleanupResult === 1 ? "" : "s"}.
              Unfinished and failed deliveries were kept.
            </Feedback>
          )}
        </div>
      </section>
      <section className="settings-section">
        <div>
          <h2>Management session</h2>
          <p className="muted">
            This tab is connected with your management token.
          </p>
        </div>
        <div className="settings-content">
          <p>
            Disconnecting clears the token from this tab. Herald continues
            delivering queued messages on the server.
          </p>
          <button className="secondary" onClick={onDisconnect}>
            <Icon name="logout" />
            Disconnect
          </button>
        </div>
      </section>
      {confirm && (
        <Modal
          title="Clean up delivered history?"
          busy={busy}
          onClose={() => setConfirm(false)}
        >
          <p>
            Remove fully delivered messages whose deliveries completed more than{" "}
            {settings?.retention_days} days ago? This cannot be undone.
            Unfinished and failed deliveries will not be removed.
          </p>
          {error && (
            <Feedback tone="error">Couldn’t clean up history. {error}</Feedback>
          )}
          <div className="form-actions">
            <button
              className="secondary"
              disabled={busy}
              onClick={() => setConfirm(false)}
            >
              Cancel
            </button>
            <button disabled={busy} onClick={() => void cleanup()}>
              {busy ? "Cleaning up…" : "Clean up history"}
            </button>
          </div>
        </Modal>
      )}
    </main>
  );
}
