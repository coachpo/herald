import { Feedback } from "../../components/Feedback";
import { dateTime } from "../../lib/presentation";
import type { Health } from "../../lib/types";

interface SchedulerNoticeProps {
  readonly health?: Health;
}

/** Why scans may be missing; the same causes apply before the first scan and later. */
export const schedulerCauses =
  "A deployed Worker scans every minute on its Cron Trigger; a local development server scans only when you trigger it. Storage errors or a changed encryption key also stop scans.";

/** Deliveries are due, but no delivery scan has completed recently. */
export function schedulerNeedsNotice(health?: Health): boolean {
  return health?.database === "connected" && health.scheduler.status !== "active" &&
    health.scheduler.due_count > 0;
}

/** Explain why due deliveries are not moving when scheduled scans have stopped. */
export function SchedulerNotice({ health }: SchedulerNoticeProps) {
  if (!schedulerNeedsNotice(health) || health?.database !== "connected") return null;
  const { last_success_at: lastScan, due_count: due } = health.scheduler;
  const waiting = `${due} ${due === 1 ? "delivery is" : "deliveries are"} due.`;
  return (
    <Feedback tone="warning">
      {lastScan === null ? (
        <>No delivery scan has completed yet, and {waiting}</>
      ) : (
        <>
          No delivery scan has completed since{" "}
          <time dateTime={lastScan}>{dateTime(lastScan)}</time>, and {waiting}
        </>
      )}{" "}
      {schedulerCauses}
    </Feedback>
  );
}
