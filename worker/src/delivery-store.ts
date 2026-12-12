import { d1 } from "./d1.ts";
import { ApiError } from "./errors.ts";
import type { TargetKind } from "./target-config.ts";

type DeliveryStatus = "pending" | "sending" | "retry" | "sent" | "failed";
type ClaimOptions = {
  now?: number;
  fingerprint: string;
  concurrency: number;
  leaseSeconds: number;
  maxAttempts: number;
};
type FinishOptions = {
  now?: number;
  maxAttempts: number;
  backoffBaseSeconds: number;
  backoffMaxSeconds: number;
};
type ClaimRow = {
  id: string;
  message_id: string;
  lease_token: string;
  lease_expires_at: number;
  attempts: number;
  cycle_attempts: number;
  kind: TargetKind | null;
  enabled: 0 | 1 | null;
  config_encrypted: string | null;
};
type Message = { title: string; body: string; priority: number };
type MessageRow = Message & { id: string };
export type ClaimedDelivery = Omit<ClaimRow, "enabled" | "message_id"> & {
  enabled: boolean;
  message: Message;
};
export type DeliveryRow = {
  id: string;
  message_id: string;
  target_id: string | null;
  target_name: string;
  kind: TargetKind;
  status: DeliveryStatus;
  attempts: number;
  cycle_attempts: number;
  last_error: string | null;
  available_at: number;
  created_at: number;
  updated_at: number;
  completed_at: number | null;
};
export type DeliveryView = Omit<DeliveryRow, "available_at" | "created_at" | "updated_at" | "completed_at"> & {
  available_at: string;
  created_at: string;
  updated_at: string;
  completed_at: string | null;
};
export type DeliveryHealth = { now: number; last_success_at: number | null; due_count: number };
type RetrySkipReason = "delivery_not_found" | "only_failed_deliveries_can_retry" | "target_unavailable";
type RetryResult = { delivery_id: string } & (
  { status: "requeued" } | { status: "skipped"; reason: RetrySkipReason }
);
type RetryOutcome = { id: string } & (
  { delivery: DeliveryRow; reason?: never } | { delivery?: never; reason: RetrySkipReason }
);
export const deliveryViewColumns = `id, message_id, target_id, target_name, kind, status, attempts, cycle_attempts,
                                     last_error, available_at, created_at, updated_at, completed_at`;

// Keep lease decisions on D1's clock, evaluated when each statement runs.
// The optional argument is an explicit test clock, in seconds since epoch.
const clock = (parameter: number) => `COALESCE(?${parameter}, unixepoch('subsec'))`;
const matchingKey = `(
  NOT EXISTS (SELECT 1 FROM targets) OR
  COALESCE((SELECT fingerprint = ?1 FROM target_config_key WHERE id = 1), 0)
)`;
const expiredLease = (stamp: string) => `(
  status = 'sending' AND (lease_expires_at IS NULL OR lease_expires_at <= ${stamp})
)`;
const openStatus = "status IN ('pending', 'retry')";

export function deliveryView(delivery: DeliveryRow): DeliveryView {
  const iso = (stamp: number) => new Date(stamp * 1_000).toISOString();
  return {
    ...delivery,
    available_at: iso(delivery.available_at),
    created_at: iso(delivery.created_at),
    updated_at: iso(delivery.updated_at),
    completed_at: delivery.completed_at === null ? null : iso(delivery.completed_at),
  };
}

export class DeliveryStore {
  constructor(private readonly db: D1Database) {}

  async claim(options: ClaimOptions): Promise<ClaimedDelivery[]> {
    const lease = crypto.randomUUID();
    const now = options.now ?? null;
    const stamp = clock(2);
    // Guard both mutations with the same key check inside the batch. The current
    // ciphertext and message are read before any target change can interleave,
    // but as separate rows to keep large bodies and ciphertext out of one row.
    const [verified, , , claimed, messages] = await d1(() =>
      this.db.batch<{ key_matches: number } | ClaimRow | MessageRow>([
        this.db.prepare(`SELECT ${matchingKey} AS key_matches`).bind(options.fingerprint),
        this.db.prepare(`
          UPDATE deliveries
          SET status = CASE WHEN cycle_attempts >= ?3 THEN 'failed' ELSE 'retry' END,
              last_error = CASE WHEN status = 'sending' THEN 'interrupted' ELSE 'attempts_exhausted' END,
              lease_token = NULL, lease_expires_at = NULL,
              available_at = ${stamp}, updated_at = ${stamp},
              completed_at = CASE WHEN cycle_attempts >= ?3 THEN ${stamp} END
          WHERE ${matchingKey} AND id IN (
            -- These states are disjoint and each can use its partial index.
            SELECT id FROM deliveries WHERE ${expiredLease(stamp)}
            UNION ALL
            SELECT id FROM deliveries WHERE ${openStatus} AND cycle_attempts >= ?3
          )
        `).bind(options.fingerprint, now, options.maxAttempts),
        this.db.prepare(`
          UPDATE deliveries
          SET status = 'sending', lease_token = ?3, lease_expires_at = ${stamp} + ?4,
              attempts = attempts + 1, cycle_attempts = cycle_attempts + 1, updated_at = ${stamp}
          WHERE ${matchingKey} AND id IN (
            SELECT id FROM deliveries
            WHERE ${openStatus} AND available_at <= ${stamp}
            ORDER BY available_at, id
            LIMIT MAX(0, ?5 - (SELECT COUNT(*) FROM deliveries WHERE status = 'sending'))
          )
        `).bind(options.fingerprint, now, lease, options.leaseSeconds, options.concurrency),
        this.db.prepare(`
          SELECT d.id, d.message_id, d.lease_token, d.lease_expires_at, d.attempts, d.cycle_attempts,
                 t.kind, t.enabled, t.config_encrypted
          FROM deliveries AS d LEFT JOIN targets AS t ON t.id = d.target_id
          WHERE d.status = 'sending' AND d.lease_token = ?
          ORDER BY d.available_at, d.id
        `).bind(lease),
        this.db.prepare(`
          SELECT id, title, body, priority FROM messages
          WHERE id IN (SELECT message_id FROM deliveries WHERE status = 'sending' AND lease_token = ?)
        `).bind(lease),
      ]),
    );
    const key = verified.results[0] as { key_matches: number };
    if (!key.key_matches) throw new ApiError("storage_unavailable", 503);
    const byId = new Map((messages.results as MessageRow[]).map(({ id, ...message }) => [id, message]));
    return (claimed.results as ClaimRow[]).map(({ message_id, enabled, ...delivery }) =>
      ({ ...delivery, enabled: Boolean(enabled), message: byId.get(message_id)! }),
    );
  }

  async finish(
    claim: ClaimedDelivery,
    outcome: { error: string | null; permanent?: boolean },
    options: FinishOptions,
  ): Promise<boolean> {
    const stamp = clock(3);
    const terminal = "(?4 IS NULL OR ?5 = 1 OR cycle_attempts >= ?6)";
    const { results } = await d1(() => this.db.prepare(`
      UPDATE deliveries
      SET status = CASE WHEN ?4 IS NULL THEN 'sent' WHEN ${terminal} THEN 'failed' ELSE 'retry' END,
          last_error = ?4, lease_token = NULL, lease_expires_at = NULL,
          available_at = CASE WHEN ${terminal} THEN ${stamp}
                              ELSE ${stamp} + MIN(?8, ?7 * (1 << MIN(cycle_attempts - 1, 30))) END,
          updated_at = ${stamp}, completed_at = CASE WHEN ${terminal} THEN ${stamp} END
      WHERE id = ?1 AND status = 'sending' AND lease_token = ?2 AND lease_expires_at > ${stamp}
      RETURNING id
    `).bind(claim.id, claim.lease_token, options.now ?? null, outcome.error, Number(outcome.permanent ?? false),
      options.maxAttempts, options.backoffBaseSeconds, options.backoffMaxSeconds).all<{ id: string }>());
    return results.length === 1;
  }

  async completeScan(now?: number): Promise<void> {
    const stamp = clock(1);
    await d1(() => this.db.prepare(`
      UPDATE delivery_scan_state SET last_success_at = MAX(COALESCE(last_success_at, ${stamp}), ${stamp})
      WHERE id = 1
    `).bind(now ?? null).run());
  }

  async health(now?: number): Promise<DeliveryHealth> {
    const stamp = clock(1);
    const health = await d1(() => this.db.prepare(`
      SELECT ${stamp} AS now, last_success_at,
             (SELECT COUNT(*) FROM deliveries WHERE ${openStatus} AND available_at <= ${stamp})
             + (SELECT COUNT(*) FROM deliveries WHERE ${expiredLease(stamp)}) AS due_count
      FROM delivery_scan_state WHERE id = 1
    `).bind(now ?? null).first<DeliveryHealth>());
    if (!health) throw new ApiError("storage_unavailable", 503);
    return health;
  }

  private async requeueFailed(ids: string[], now?: number): Promise<RetryOutcome[]> {
    const uniqueIds = [...new Set(ids)];
    const selected = "id IN (SELECT value FROM json_each(?1))";
    const selection = JSON.stringify(uniqueIds);
    const stamp = clock(2);
    // The target FK becomes null when a target is removed. Keep that failure in
    // history and resolve skips in the same transaction as the queue change.
    const [updated, current] = await d1(() => this.db.batch<DeliveryRow | Pick<DeliveryRow, "id" | "status">>([
      this.db.prepare(`
        UPDATE deliveries
        SET status = 'pending', cycle_attempts = 0, available_at = ${stamp},
            completed_at = NULL, updated_at = ${stamp}
        WHERE ${selected} AND status = 'failed' AND target_id IS NOT NULL
        RETURNING ${deliveryViewColumns}
      `).bind(selection, now ?? null),
      this.db.prepare(`SELECT id, status FROM deliveries WHERE ${selected}`).bind(selection),
    ]));
    const requeued = new Map((updated.results as DeliveryRow[]).map((row) => [row.id, row]));
    const status = new Map(current.results.map((row) => [row.id, row.status]));
    return uniqueIds.map((id) => {
      const delivery = requeued.get(id);
      if (delivery) return { id, delivery };
      const state = status.get(id);
      const reason = state === undefined ? "delivery_not_found" :
        state === "failed" ? "target_unavailable" : "only_failed_deliveries_can_retry";
      return { id, reason };
    });
  }

  async retry(id: string, now?: number): Promise<DeliveryView> {
    const [outcome] = await this.requeueFailed([id], now);
    if (outcome.delivery) return deliveryView(outcome.delivery);
    throw new ApiError(outcome.reason, outcome.reason === "delivery_not_found" ? 404 : 409);
  }

  async retryMany(ids: string[], now?: number): Promise<{ results: RetryResult[] }> {
    const outcomes = await this.requeueFailed(ids, now);
    return {
      results: outcomes.map(({ id, reason }) => reason === undefined
        ? { delivery_id: id, status: "requeued" }
        : { delivery_id: id, status: "skipped", reason }),
    };
  }

  async cleanup(retentionDays: number, now?: number): Promise<number> {
    const [, count] = await d1(() => this.db.batch<{ deleted: number }>([
      this.db.prepare(`
        DELETE FROM messages
        WHERE EXISTS (SELECT 1 FROM deliveries WHERE message_id = messages.id)
          AND NOT EXISTS (
            SELECT 1 FROM deliveries WHERE message_id = messages.id
            AND (status <> 'sent' OR completed_at IS NULL OR completed_at >= ${clock(1)} - ?2 * 86400)
          )
      `).bind(now ?? null, retentionDays),
      // SQLite changes() excludes the dependent deliveries and decisions
      // removed by foreign-key cascades; the public count is of messages.
      this.db.prepare("SELECT changes() AS deleted"),
    ]));
    return count.results[0].deleted;
  }
}
