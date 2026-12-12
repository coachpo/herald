import { Buffer } from "node:buffer";
import { d1 } from "./d1.ts";
import { deliveryView, deliveryViewColumns, type DeliveryRow } from "./delivery-store.ts";
import { ApiError } from "./errors.ts";
import { encodeCursor, previewLength, type HistoryCursor } from "./message-page.ts";

type MessageRow = { id: string; title: string; body: string; priority: number; received_at: number };
type DecisionRow = { routing_decision_json: string };
type RoutingDecision = {
  mode: "explicit" | "rules" | "defaults";
  rules_revision: number | null;
  matched_rule_ids: string[];
};
type Counts = Record<DeliveryRow["status"], number>;
type Preview = string | number[];
type SummaryRow = Omit<MessageRow, "title" | "body"> & Counts & { title_preview: Preview; body_preview: Preview };
type HistoryQuery = { limit: number; before?: HistoryCursor; onlyFailed: boolean };

// SQLite's text substr stops at NUL. Only in that case return a bounded
// byte prefix, allowing four UTF-8 bytes for every preview character.
function previewColumn(column: "title" | "body") {
  const bytes = `substr(CAST(receipt.${column} AS BLOB), 1, ${4 * previewLength})`;
  return `CASE WHEN instr(${bytes}, x'00') THEN ${bytes} ELSE substr(receipt.${column}, 1, ${previewLength}) END`;
}

function previewText(value: Preview): string {
  return typeof value === "string" ? value : [...Buffer.from(value).toString("utf8")].slice(0, previewLength).join("");
}

function receivedAt(seconds: number): string {
  return new Date(seconds * 1000).toISOString();
}

function decisionView(record: DecisionRow): RoutingDecision {
  const { mode, rules_revision, matched_rule_ids } = JSON.parse(record.routing_decision_json) as RoutingDecision;
  return { mode, rules_revision, matched_rule_ids };
}

export class MessageHistory {
  constructor(private readonly db: D1Database) {}

  async list({ limit, before, onlyFailed }: HistoryQuery) {
    // Keep the failed-page lookup driven by its ordered receipt index. The
    // outer join still counts all deliveries on each selected receipt.
    const source = onlyFailed
      ? "failed_messages AS failed CROSS JOIN messages AS receipt ON receipt.id = failed.id"
      : "messages AS receipt";
    const position = onlyFailed ? "failed" : "receipt";
    const { results } = await d1(() => this.db.prepare(`
      WITH page AS (
        SELECT receipt.id, receipt.received_at, receipt.priority,
               ${previewColumn("title")} AS title_preview,
               ${previewColumn("body")} AS body_preview
        FROM ${source}
        ${before ? `WHERE (${position}.received_at, ${position}.id) < (?2, ?3)` : ""}
        ORDER BY ${position}.received_at DESC, ${position}.id DESC
        LIMIT ?1
      )
      SELECT page.*,
             COUNT(*) FILTER (WHERE d.status = 'pending') AS pending,
             COUNT(*) FILTER (WHERE d.status = 'sending') AS sending,
             COUNT(*) FILTER (WHERE d.status = 'retry') AS retry,
             COUNT(*) FILTER (WHERE d.status = 'sent') AS sent,
             COUNT(*) FILTER (WHERE d.status = 'failed') AS failed
      FROM page LEFT JOIN deliveries AS d ON d.message_id = page.id
      GROUP BY page.id
      ORDER BY page.received_at DESC, page.id DESC
    `).bind(limit + 1, ...(before ?? [])).all<SummaryRow>());
    const last = results[limit - 1];
    return {
      messages: results.slice(0, limit).map((row) => {
        const { id, priority, pending, sending, retry, sent, failed } = row;
        return {
          id, priority,
          title_preview: previewText(row.title_preview),
          body_preview: previewText(row.body_preview),
          received_at: receivedAt(row.received_at),
          delivery_counts: { pending, sending, retry, sent, failed },
        };
      }),
      // The cursor uses the exact D1 number, not the rounded display timestamp.
      next_cursor: results.length > limit ? encodeCursor([last.received_at, last.id]) : null,
    };
  }

  async detail(id: string) {
    // Keep a consistent read across messages, decisions, and delivery attempts
    // without joining the potentially large message and routing decision into one D1 row.
    const [message, decision, deliveries] = await d1(() => this.db.batch<MessageRow | DecisionRow | DeliveryRow>([
      this.db.prepare("SELECT id, title, body, priority, received_at FROM messages WHERE id = ?").bind(id),
      this.db.prepare("SELECT routing_decision_json FROM routing_decisions WHERE message_id = ?").bind(id),
      this.db.prepare(`
        SELECT ${deliveryViewColumns} FROM deliveries WHERE message_id = ? ORDER BY created_at, id
      `).bind(id),
    ]));
    const row = message.results[0] as MessageRow | undefined;
    if (!row) throw new ApiError("message_not_found", 404);
    const recorded = decision.results[0] as DecisionRow | undefined;
    return {
      ...row,
      received_at: receivedAt(row.received_at),
      routing_decision: recorded ? decisionView(recorded) : null,
      deliveries: (deliveries.results as DeliveryRow[]).map(deliveryView),
    };
  }
}
