-- TDLib pushes use their raw message IDs and do not share the RSSHub cursor or budget.
CREATE TABLE tdlib_code_events (
  event_id TEXT PRIMARY KEY NOT NULL,
  chat_id TEXT NOT NULL CHECK (chat_id = printf('%lld', chat_id) AND CAST(chat_id AS INTEGER) BETWEEN -9007199254740991 AND -1),
  message_id TEXT NOT NULL CHECK (message_id = printf('%lld', message_id) AND CAST(message_id AS INTEGER) BETWEEN 1 AND 9007199254740991),
  code TEXT NOT NULL CHECK (length(code) BETWEEN 1 AND 64 AND code NOT GLOB '*[^A-Za-z0-9_-]*'),
  published_at TEXT NOT NULL,
  accepted_at TEXT NOT NULL,
  acceptance_id TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending','accepted','duplicate_code')),
  operation_id TEXT REFERENCES operations(operation_id),
  CHECK (event_id = 'tdlib:' || chat_id || ':' || message_id),
  CHECK ((status = 'accepted') = (operation_id IS NOT NULL))
);
CREATE INDEX idx_tdlib_events_code ON tdlib_code_events(code);
CREATE TRIGGER tdlib_event_provenance_immutable
BEFORE UPDATE ON tdlib_code_events
WHEN OLD.status <> 'pending' OR NEW.event_id <> OLD.event_id OR NEW.chat_id <> OLD.chat_id
  OR NEW.message_id <> OLD.message_id OR NEW.code <> OLD.code OR NEW.published_at <> OLD.published_at
  OR NEW.accepted_at <> OLD.accepted_at OR NEW.acceptance_id <> OLD.acceptance_id
BEGIN SELECT RAISE(ABORT,'tdlib_event_provenance_immutable'); END;

-- A newly confirmed TDLib post also counts after the community source withdrew the code.
CREATE TRIGGER tdlib_community_code_reactivation AFTER UPDATE OF status ON tdlib_code_events
WHEN NEW.status IN ('accepted','duplicate_code')
BEGIN
  UPDATE gift_codes SET status='active' WHERE code=NEW.code
    AND source='community-json-wosc-staging' AND status='disabled'
    AND EXISTS(SELECT 1 FROM community_json_code_observations
      WHERE source_id='community-json-wosc-staging' AND code=NEW.code AND source_active=0);
END;
