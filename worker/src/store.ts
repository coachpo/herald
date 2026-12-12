import { d1 } from "./d1.ts";
import { ApiError } from "./errors.ts";
import type { MessageInput, RoutingInput, TargetInput, TargetUpdate } from "./models.ts";
import { matchRules } from "./routing.ts";
import { configKeyFingerprint, decryptConfig, encryptConfig } from "./security.ts";
import {
  normalizeTargetConfig,
  redactTargetConfig,
  targetConfigSupported,
  type TargetConfig,
  type TargetKind,
} from "./target-config.ts";

type RuleRow = { revision: number; rules_json: string };
type ConfigRow = RuleRow & { config_epoch: number };
type EligibleTarget = { id: string; is_default: 0 | 1; egress_policy: 0 | 1 };
type SavedReceipt = { id: string; content_hash: string };
type CommitState = { config_epoch: number; id: string | null; content_hash: string | null };
type TargetRow = {
  id: string;
  revision: number;
  name: string;
  kind: TargetKind;
  config_encrypted: string;
  is_default: 0 | 1;
  enabled: 0 | 1;
};
type RoutingDecision = {
  mode: "explicit" | "rules" | "defaults";
  rules_revision: number | null;
  matched_rule_ids: string[];
};

const unfinished = `EXISTS (
  SELECT 1 FROM deliveries WHERE target_id = ?1 AND status <> 'sent'
)`;

const activeDeliveries = `EXISTS (
  SELECT 1 FROM deliveries WHERE target_id = ?1 AND status IN ('pending', 'sending', 'retry')
)`;

const referenced = `EXISTS (
  SELECT 1 FROM routing_config, json_each(rules_json) AS rule, json_each(rule.value, '$.target_ids') AS target
  WHERE routing_config.id = 1 AND target.value = ?1
)`;

const MAX_SNAPSHOT_ATTEMPTS = 5;
const noSavedReceipt = `NOT EXISTS (SELECT 1 FROM messages WHERE idempotency_key = ?)`;

function replay(id: string, fingerprint: string | null, requested: string) {
  if (fingerprint !== requested) throw new ApiError("idempotency_conflict", 409);
  return { message_id: id, duplicate: true };
}

export class Store {
  constructor(
    private readonly db: D1Database,
    private readonly encryptionKey: string,
    private readonly beforeReceiptCommit?: () => Promise<void>,
  ) {}

  async getRouting(): Promise<RoutingInput> {
    const row = await d1(() => this.db.prepare(
      "SELECT revision, rules_json FROM routing_config WHERE id = 1",
    ).first<RuleRow>());
    if (!row) throw new ApiError("storage_unavailable", 503);
    return { revision: row.revision, rules: JSON.parse(row.rules_json) };
  }

  async updateRouting({ revision, rules }: RoutingInput): Promise<RoutingInput> {
    // Keep references (including those of disabled rules) and target deletion
    // serialized in D1. A referenced target need not be enabled.
    const references = [...new Set(rules.flatMap((rule) => rule.target_ids))];
    const [update, current] = await d1(() => this.db.batch<{ revision: number }>([
      this.db.prepare(`
        UPDATE routing_config
        SET revision = revision + 1, rules_json = ?1
        WHERE id = 1 AND revision = ?2 AND NOT EXISTS (
          SELECT 1 FROM json_each(?3) AS ref
          WHERE NOT EXISTS (SELECT 1 FROM targets WHERE id = ref.value)
        )
        RETURNING revision
      `).bind(JSON.stringify(rules), revision, JSON.stringify(references)),
      this.db.prepare("SELECT revision FROM routing_config WHERE id = 1"),
    ]));
    const state = current.results[0];
    if (!state) throw new ApiError("storage_unavailable", 503);
    if (update.results.length) return { revision: state.revision, rules };
    if (state.revision !== revision) throw new ApiError("routing_changed", 409);
    throw new ApiError("target_unavailable", 400);
  }

  private targetResponse(row: TargetRow, config: TargetConfig) {
    return {
      id: row.id,
      revision: row.revision,
      name: row.name,
      kind: row.kind,
      is_default: Boolean(row.is_default),
      enabled: Boolean(row.enabled),
      config: redactTargetConfig(config),
      ...(!targetConfigSupported(row.kind, config) ? { delivery_error: "unsupported_target" } : {}),
    };
  }

  private async prepareTarget(id: string, target: TargetInput, previous?: TargetRow) {
    const saved = previous
      ? { kind: previous.kind, config: await decryptConfig(previous.config_encrypted, this.encryptionKey) }
      : undefined;
    // URL validation, DNS and cryptography run outside the write batch.
    const config = await normalizeTargetConfig(target.kind, target.config, saved);
    const row: TargetRow = {
      id,
      revision: previous ? previous.revision + 1 : 0,
      name: target.name,
      kind: target.kind,
      config_encrypted: await encryptConfig(config, this.encryptionKey),
      is_default: target.is_default ? 1 : 0,
      enabled: target.enabled ? 1 : 0,
    };
    return { config, row };
  }

  async listTargets() {
    const { results } = await d1(() => this.db.prepare(
      "SELECT * FROM targets ORDER BY name, id",
    ).all<TargetRow>());
    return Promise.all(results.map(async (row) =>
      this.targetResponse(row, await decryptConfig(row.config_encrypted, this.encryptionKey))
    ));
  }

  async createTarget(target: TargetInput) {
    const { row, config } = await this.prepareTarget(crypto.randomUUID(), target);
    const fingerprint = await configKeyFingerprint(this.encryptionKey);
    // The first target fixes the key for all configurations until no targets
    // remain. Two runtimes with different keys cannot create mixed ciphertext.
    const [, inserted] = await d1(() => this.db.batch<{ id: string }>([
      this.db.prepare(`
        INSERT INTO target_config_key (id, fingerprint) VALUES (1, ?)
        ON CONFLICT (id) DO UPDATE SET fingerprint = excluded.fingerprint
        WHERE NOT EXISTS (SELECT 1 FROM targets)
      `).bind(fingerprint),
      this.db.prepare(`
        INSERT INTO targets (id, name, kind, config_encrypted, is_default, enabled, egress_policy)
        SELECT ?1, ?2, ?3, ?4, ?5, ?6, 1 FROM target_config_key WHERE id = 1 AND fingerprint = ?7
        RETURNING id
      `).bind(row.id, row.name, row.kind, row.config_encrypted, row.is_default, row.enabled, fingerprint),
    ]));
    if (!inserted.results.length) throw new ApiError("storage_unavailable", 503);
    return this.targetResponse(row, config);
  }

  async updateTarget(id: string, target: TargetUpdate) {
    const previous = await d1(() => this.db.prepare(
      "SELECT * FROM targets WHERE id = ?",
    ).bind(id).first<TargetRow>());
    if (!previous) throw new ApiError("target_not_found", 404);
    if (previous.revision !== target.revision) throw new ApiError("target_changed", 409);
    const { row, config } = await this.prepareTarget(id, target, previous);
    const fingerprint = await configKeyFingerprint(this.encryptionKey);

    // Check again after validation: another write may have changed the row during DNS.
    const [update, current] = await d1(() => this.db.batch<{ revision: number; key_matches: number }>([
      this.db.prepare(`
        UPDATE targets
        SET name = ?2, kind = ?3, config_encrypted = ?4, is_default = ?5, enabled = ?6, egress_policy = 1,
            revision = revision + 1
        WHERE id = ?1 AND revision = ?7 AND (kind = ?3 OR NOT ${unfinished})
          AND EXISTS (SELECT 1 FROM target_config_key WHERE id = 1 AND fingerprint = ?8)
        RETURNING revision, 1 AS key_matches
      `).bind(id, row.name, row.kind, row.config_encrypted, row.is_default, row.enabled,
        target.revision, fingerprint),
      this.db.prepare(`
        SELECT revision,
               EXISTS (SELECT 1 FROM target_config_key WHERE id = 1 AND fingerprint = ?2) AS key_matches
        FROM targets WHERE id = ?1
      `).bind(id, fingerprint),
    ]));
    if (update.results.length) return this.targetResponse(row, config);
    const state = current.results[0];
    if (!state) throw new ApiError("target_not_found", 404);
    if (state.revision !== target.revision) throw new ApiError("target_changed", 409);
    if (!state.key_matches) throw new ApiError("storage_unavailable", 503);
    throw new ApiError("target_has_unfinished_deliveries", 409);
  }

  async setTargetEnabled(id: string, enabled: boolean, revision: number): Promise<void> {
    const fingerprint = await configKeyFingerprint(this.encryptionKey);
    if (enabled) {
      const current = await d1(() => this.db.prepare(
        "SELECT kind, config_encrypted, revision FROM targets WHERE id = ?",
      ).bind(id).first<Pick<TargetRow, "kind" | "config_encrypted" | "revision">>());
      if (!current) throw new ApiError("target_not_found", 404);
      if (current.revision !== revision) throw new ApiError("target_changed", 409);
      const config = await decryptConfig(current.config_encrypted, this.encryptionKey);
      // Enablement does not write normalized values. Check the URL with the
      // dispatch parser and require the provider fields to pass as stored.
      if (!targetConfigSupported(current.kind, config)) throw new ApiError("unsupported_target", 422);
      const normalized = await normalizeTargetConfig(current.kind, config);
      const changed = Object.entries(normalized).find(([field, value]) => field !== "server_base_url" && config[field] !== value);
      if (changed) throw new ApiError("validation_error", 422, [{ field: `config.${changed[0]}`, code: "value_error" }]);
    }

    // Disable without reading the destination. The revision fence also stops
    // enablement if the destination changed during validation.
    const keyMatches = "EXISTS (SELECT 1 FROM target_config_key WHERE id = 1 AND fingerprint = ?3)";
    const [update, current] = await d1(() => this.db.batch<{ revision: number; key_matches: number }>([
      this.db.prepare(`
        UPDATE targets SET enabled = ?2, revision = revision + 1
        WHERE id = ?1 AND enabled <> ?2 AND ${keyMatches} AND revision = ?4
        RETURNING revision, 1 AS key_matches
      `).bind(id, enabled ? 1 : 0, fingerprint, revision),
      this.db.prepare(`
        SELECT revision, EXISTS (SELECT 1 FROM target_config_key WHERE id = 1 AND fingerprint = ?2) AS key_matches
        FROM targets WHERE id = ?1
      `).bind(id, fingerprint),
    ]));
    if (update.results.length) return;
    const state = current.results[0];
    if (!state) throw new ApiError("target_not_found", 404);
    if (state.revision !== revision) throw new ApiError("target_changed", 409);
    if (!state.key_matches) throw new ApiError("storage_unavailable", 503);
  }

  async deleteTarget(id: string, revision?: number): Promise<void> {
    const [remove, current] = await d1(() => this.db.batch<{ revision: number; active: number }>([
      this.db.prepare(`
        DELETE FROM targets WHERE id = ?1 AND (?2 IS NULL OR revision = ?2)
          AND NOT ${activeDeliveries} AND NOT ${referenced}
        RETURNING revision, 0 AS active
      `).bind(id, revision ?? null),
      this.db.prepare(`
        SELECT revision, ${activeDeliveries} AS active FROM targets WHERE id = ?1
      `).bind(id),
    ]));
    if (remove.results.length) return;
    const state = current.results[0];
    if (!state) throw new ApiError("target_not_found", 404);
    if (revision !== undefined && state.revision !== revision) throw new ApiError("target_changed", 409);
    if (state.active) throw new ApiError("target_has_unfinished_deliveries", 409);
    throw new ApiError("target_referenced_by_routing", 409);
  }

  private async unsupportedLegacyTargets(selectedIds: string[], epoch: number): Promise<boolean> {
    if (!selectedIds.length) return false;
    // Older rows have no policy marker. Check only selected configurations, no
    // DNS. A changed snapshot is still fenced by the final receipt batch.
    const { results } = await d1(() => this.db.prepare(`
      SELECT target.kind, target.config_encrypted
      FROM json_each(?1) AS selected JOIN targets AS target ON target.id = selected.value
      WHERE EXISTS (SELECT 1 FROM routing_config WHERE id = 1 AND config_epoch = ?2)
    `).bind(JSON.stringify(selectedIds), epoch).all<Pick<TargetRow, "kind" | "config_encrypted">>());
    for (const target of results) {
      if (!targetConfigSupported(target.kind, await decryptConfig(target.config_encrypted, this.encryptionKey))) return true;
    }
    return false;
  }

  async receive(message: MessageInput) {
    const explicit = message.target_ids == null ? null : [...new Set(message.target_ids)].sort();
    const key = message.idempotency_key ?? null;
    const canonical = { body: message.body, priority: message.priority, target_ids: explicit, title: message.title };
    const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(canonical)));
    const fingerprint = [...new Uint8Array(hash)].map((byte) => byte.toString(16).padStart(2, "0")).join("");

    const candidate = crypto.randomUUID();
    for (let attempt = 0; attempt < MAX_SNAPSHOT_ATTEMPTS; attempt++) {
      // We intentionally don't use Sessions/read replicas for receipt decisions.
      // Check the key and read one primary snapshot; a replay never reads or matches rules.
      const [previous, config, enabled] = await d1(() => this.db.batch<SavedReceipt | ConfigRow | EligibleTarget>([
        this.db.prepare("SELECT id, content_hash FROM messages WHERE idempotency_key = ?").bind(key),
        this.db.prepare(`
          SELECT revision, rules_json, config_epoch FROM routing_config WHERE id = 1 AND ${noSavedReceipt}
        `).bind(key),
        this.db.prepare(`
          SELECT id, is_default, egress_policy FROM targets WHERE enabled = 1 AND ${noSavedReceipt} ORDER BY id
        `).bind(key),
      ]));
      const saved = previous.results[0] as SavedReceipt | undefined;
      if (saved) return replay(saved.id, saved.content_hash, fingerprint);
      const snapshot = config.results[0] as ConfigRow | undefined;
      if (!snapshot) throw new ApiError("storage_unavailable", 503);
      const targets = enabled.results as EligibleTarget[];
      const decision: RoutingDecision = { mode: "explicit", rules_revision: null, matched_rule_ids: [] };
      let selected = explicit;
      if (selected === null) {
        const { targetIds, matchedRuleIds } = matchRules(JSON.parse(snapshot.rules_json), message);
        decision.mode = matchedRuleIds.length ? "rules" : "defaults";
        decision.rules_revision = snapshot.revision;
        decision.matched_rule_ids = matchedRuleIds;
        selected = matchedRuleIds.length ? targetIds : targets.filter((target) => target.is_default).map((target) => target.id);
      }

      const available = new Map(targets.map((target) => [target.id, target.egress_policy]));
      const selectionError = selected.some((id) => !available.has(id)) ? "target_unavailable"
        : selected.length === 0 ? "no_targets"
        : await this.unsupportedLegacyTargets(selected.filter((id) => available.get(id) === 0), snapshot.config_epoch)
          ? "target_unavailable"
        : null;
      await this.beforeReceiptCommit?.();
      const receivedAt = Date.now() / 1000;

      // This batch arbitrates the key and epoch together. Only the candidate
      // that actually inserted its message can create deliveries. Even an
      // invalid selection must check for a concurrent receipt or changed epoch.
      const [, , , result] = await d1(() => this.db.batch<CommitState>([
        this.db.prepare(`
          INSERT INTO messages (id, title, body, priority, received_at, idempotency_key, content_hash)
          SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7 FROM routing_config
          WHERE id = 1 AND config_epoch = ?8 AND ?9
          ON CONFLICT (idempotency_key) DO NOTHING
        `).bind(candidate, message.title, message.body, message.priority, receivedAt, key,
          fingerprint, snapshot.config_epoch, selectionError === null ? 1 : 0),
        this.db.prepare(`
          INSERT INTO routing_decisions (message_id, routing_decision_json)
          SELECT id, ?2 FROM messages WHERE id = ?1
        `).bind(candidate, JSON.stringify(decision)),
        this.db.prepare(`
          INSERT INTO deliveries (id, message_id, target_id, target_name, kind, status, available_at, created_at, updated_at)
          SELECT lower(hex(randomblob(16))), message.id, target.id, target.name, target.kind,
                 'pending', message.received_at, message.received_at, message.received_at
          FROM messages AS message, json_each(?2) AS selected JOIN targets AS target ON target.id = selected.value
          WHERE message.id = ?1 ORDER BY target.id
        `).bind(candidate, JSON.stringify(selected)),
        this.db.prepare(`
          SELECT config.config_epoch, message.id, message.content_hash FROM routing_config AS config
          LEFT JOIN messages AS message ON message.id = ?1 OR message.idempotency_key = ?2
          WHERE config.id = 1
        `).bind(candidate, key),
      ]));
      const state = result.results[0];
      if (!state) throw new ApiError("storage_unavailable", 503);
      if (state.id === candidate) return { message_id: candidate, duplicate: false };
      if (state.id !== null) return replay(state.id, state.content_hash, fingerprint);
      if (state.config_epoch !== snapshot.config_epoch) continue;
      if (selectionError) throw new ApiError(selectionError, 400);
      throw new ApiError("storage_unavailable", 503);
    }
    throw new ApiError("storage_unavailable", 503);
  }
}
