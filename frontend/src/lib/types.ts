export type SupportedKind = "bark" | "ntfy" | "gotify";
export type Kind = SupportedKind | "mqtt";
export type Config = Record<string, string | number | boolean>;
export type Target = {
  id: string;
  revision: number;
  name: string;
  kind: Kind;
  config: Config;
  is_default: boolean;
  enabled: boolean;
  delivery_error?: "unsupported_target";
};
export type TargetInput = Omit<Target, "id" | "revision" | "kind" | "delivery_error"> & {
  kind: SupportedKind;
};
export type RoutingCondition =
  | { field: "priority"; op: "eq" | "gte" | "lte"; value: number }
  | { field: "title" | "body"; op: "eq" | "prefix" | "contains"; value: string };
export type RoutingRule = {
  id: string;
  enabled: boolean;
  all: RoutingCondition[];
  target_ids: string[];
};
export type RoutingConfig = { revision: number; rules: RoutingRule[] };
export type RoutingDecision = {
  mode: "explicit" | "rules" | "defaults";
  rules_revision: number | null;
  matched_rule_ids: string[];
};
export type Delivery = {
  id: string;
  message_id: string;
  target_id: string | null;
  target_name: string;
  kind: Kind;
  status: "pending" | "sending" | "retry" | "sent" | "failed";
  attempts: number;
  cycle_attempts: number;
  last_error: string | null;
  available_at: string;
  created_at: string;
  updated_at: string;
  completed_at: string | null;
};
export type RetrySkipReason =
  | "delivery_not_found"
  | "only_failed_deliveries_can_retry"
  | "target_unavailable";
export type DeliveryRetryResult =
  | { delivery_id: string; status: "requeued" }
  | { delivery_id: string; status: "skipped"; reason: RetrySkipReason };
export type DeliveryRetryBatch = { results: DeliveryRetryResult[] };
export type Message = {
  id: string;
  title: string;
  body: string;
  priority: number;
  received_at: string;
  routing_decision: RoutingDecision | null;
  deliveries: Delivery[];
};
export type DeliveryCounts = Record<Delivery["status"], number>;
export type MessageSummary = {
  id: string;
  title_preview: string;
  body_preview: string;
  priority: number;
  received_at: string;
  delivery_counts: DeliveryCounts;
};
export type MessagePage = { messages: MessageSummary[]; next_cursor: string | null };
export type Settings = {
  ingest_path: string;
  retention_days: number;
  max_attempts: number;
  delivery_timeout: number;
};
export type SchedulerHealth = {
  status: "active" | "not_scanned" | "stale";
  last_success_at: string | null;
  due_count: number;
};
export type Health =
  | {
      status: "ok" | "degraded";
      database: "connected";
      version: string;
      scheduler: SchedulerHealth;
    }
  | { status: "degraded"; database: "unavailable" };
