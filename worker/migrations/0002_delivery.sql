ALTER TABLE targets ADD COLUMN egress_policy INTEGER NOT NULL DEFAULT 0 CHECK (egress_policy IN (0, 1));

ALTER TABLE deliveries ADD COLUMN lease_expires_at REAL;

CREATE INDEX deliveries_due ON deliveries (available_at, id) WHERE status IN ('pending', 'retry');
CREATE INDEX deliveries_active_lease ON deliveries (lease_expires_at) WHERE status = 'sending';

CREATE TABLE delivery_scan_state (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  last_success_at REAL
) STRICT;

INSERT INTO delivery_scan_state (id, last_success_at) VALUES (1, NULL);
