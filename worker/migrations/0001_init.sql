CREATE TABLE routing_config (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  revision INTEGER NOT NULL,
  rules_json TEXT NOT NULL,
  config_epoch INTEGER NOT NULL
) STRICT;

INSERT INTO routing_config (id, revision, rules_json, config_epoch) VALUES (1, 0, '[]', 0);

CREATE TABLE target_config_key (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  fingerprint TEXT NOT NULL
) STRICT;

CREATE TABLE targets (
  id TEXT PRIMARY KEY NOT NULL,
  name TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('bark', 'ntfy', 'mqtt', 'gotify')),
  config_encrypted TEXT NOT NULL,
  is_default INTEGER NOT NULL CHECK (is_default IN (0, 1)),
  enabled INTEGER NOT NULL CHECK (enabled IN (0, 1))
) STRICT;

-- A receipt validates this private epoch in its write batch. Only the public
-- rule revision is exposed by the routing API.
CREATE TRIGGER routing_config_update AFTER UPDATE OF revision, rules_json ON routing_config BEGIN
  UPDATE routing_config SET config_epoch = config_epoch + 1 WHERE id = 1;
END;

CREATE TRIGGER targets_config_insert AFTER INSERT ON targets BEGIN
  UPDATE routing_config SET config_epoch = config_epoch + 1 WHERE id = 1;
END;

CREATE TRIGGER targets_config_update AFTER UPDATE ON targets BEGIN
  UPDATE routing_config SET config_epoch = config_epoch + 1 WHERE id = 1;
END;

CREATE TRIGGER targets_config_delete AFTER DELETE ON targets BEGIN
  UPDATE routing_config SET config_epoch = config_epoch + 1 WHERE id = 1;
END;

CREATE TABLE messages (
  id TEXT PRIMARY KEY NOT NULL,
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  priority INTEGER NOT NULL CHECK (priority BETWEEN 1 AND 5),
  received_at REAL NOT NULL,
  idempotency_key TEXT UNIQUE,
  content_hash TEXT NOT NULL
) STRICT;

-- A near-limit message and a near-limit rule explanation must not share D1's row size limit.
CREATE TABLE routing_decisions (
  message_id TEXT PRIMARY KEY NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  routing_decision_json TEXT NOT NULL
) STRICT;

CREATE TABLE deliveries (
  id TEXT PRIMARY KEY NOT NULL,
  message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  target_id TEXT REFERENCES targets(id) ON DELETE SET NULL,
  target_name TEXT NOT NULL,
  kind TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending', 'sending', 'retry', 'sent', 'failed')),
  attempts INTEGER NOT NULL DEFAULT 0,
  cycle_attempts INTEGER NOT NULL DEFAULT 0,
  available_at REAL NOT NULL,
  lease_token TEXT,
  last_error TEXT,
  created_at REAL NOT NULL,
  updated_at REAL NOT NULL,
  completed_at REAL,
  UNIQUE (message_id, target_id)
) STRICT;

CREATE INDEX deliveries_target_status ON deliveries (target_id, status);
