CREATE INDEX deliveries_failed_message ON deliveries (message_id) WHERE status = 'failed';

-- Keep one ordered entry per receipt, regardless of how many targets fail.
-- The sort key is the receipt time, not the creation time of a delivery.
CREATE TABLE failed_messages (
  id TEXT PRIMARY KEY NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  received_at REAL NOT NULL
) STRICT;

INSERT INTO failed_messages (id, received_at)
SELECT id, received_at FROM messages
WHERE id IN (SELECT message_id FROM deliveries WHERE status = 'failed');

CREATE INDEX failed_messages_received_id ON failed_messages (received_at DESC, id DESC);

CREATE TRIGGER failed_messages_insert AFTER INSERT ON deliveries
WHEN NEW.status = 'failed' BEGIN
  INSERT INTO failed_messages (id, received_at)
  SELECT id, received_at FROM messages WHERE id = NEW.message_id
  ON CONFLICT (id) DO NOTHING;
END;

CREATE TRIGGER failed_messages_status AFTER UPDATE OF status ON deliveries
WHEN OLD.status <> NEW.status AND (OLD.status = 'failed' OR NEW.status = 'failed') BEGIN
  INSERT INTO failed_messages (id, received_at)
  SELECT id, received_at FROM messages WHERE id = NEW.message_id AND NEW.status = 'failed'
  ON CONFLICT (id) DO NOTHING;

  DELETE FROM failed_messages WHERE id = OLD.message_id AND OLD.status = 'failed'
    AND NOT EXISTS (SELECT 1 FROM deliveries WHERE message_id = OLD.message_id AND status = 'failed');
END;

CREATE TRIGGER failed_messages_delete AFTER DELETE ON deliveries
WHEN OLD.status = 'failed' BEGIN
  DELETE FROM failed_messages WHERE id = OLD.message_id
    AND NOT EXISTS (SELECT 1 FROM deliveries WHERE message_id = OLD.message_id AND status = 'failed');
END;
