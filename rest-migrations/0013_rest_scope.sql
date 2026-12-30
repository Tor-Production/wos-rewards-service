-- Isolated ledger ONLY, after the standard migrations. No window or player is enabled by migration.
-- Refuse to turn an existing mock ledger into a REST ledger.
CREATE TABLE rest_window (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  starts_at TEXT NOT NULL UNIQUE,
  ends_ms INTEGER NOT NULL CHECK (ends_ms > 0),
  max_requests INTEGER NOT NULL CHECK (max_requests BETWEEN 1 AND 10),
  stopped INTEGER NOT NULL DEFAULT 0 CHECK (stopped IN (0,1)),
  lease TEXT,
  lease_until_ms INTEGER
) STRICT;

CREATE TRIGGER rest_window_empty_history BEFORE INSERT ON rest_window
WHEN EXISTS (SELECT 1 FROM players) OR EXISTS (SELECT 1 FROM gift_codes)
  OR EXISTS (SELECT 1 FROM operations) OR EXISTS (SELECT 1 FROM redemptions)
  OR EXISTS (SELECT 1 FROM discord_output_deliveries) OR EXISTS (SELECT 1 FROM rest_window)
BEGIN SELECT RAISE(ABORT, 'rest_ledger_not_empty'); END;

CREATE TRIGGER rest_window_immutable BEFORE UPDATE ON rest_window
WHEN NEW.starts_at <> OLD.starts_at OR NEW.ends_ms <> OLD.ends_ms
  OR NEW.max_requests <> OLD.max_requests OR NEW.stopped < OLD.stopped
BEGIN SELECT RAISE(ABORT, 'rest_window_immutable'); END;
CREATE TRIGGER rest_window_keep BEFORE DELETE ON rest_window
BEGIN SELECT RAISE(ABORT, 'rest_window_keep'); END;

-- Registration alone is never authority. A separate grant pins the consenting account and State.
CREATE TABLE rest_grants (
  player_id TEXT PRIMARY KEY CHECK (length(player_id) BETWEEN 1 AND 20 AND player_id NOT GLOB '*[^0-9]*'),
  state TEXT NOT NULL CHECK (length(state) BETWEEN 1 AND 10 AND state NOT GLOB '*[^0-9]*'),
  revoked INTEGER NOT NULL DEFAULT 0 CHECK (revoked IN (0,1))
) STRICT;
-- SQLite REPLACE can implicitly delete the old row without firing a DELETE trigger.
CREATE TRIGGER rest_grants_no_replace BEFORE INSERT ON rest_grants
WHEN EXISTS (SELECT 1 FROM rest_grants WHERE player_id=NEW.player_id)
BEGIN SELECT RAISE(ABORT, 'rest_grant_immutable'); END;
CREATE TRIGGER rest_grants_pin BEFORE UPDATE ON rest_grants
WHEN NEW.player_id <> OLD.player_id OR NEW.state <> OLD.state OR NEW.revoked < OLD.revoked
BEGIN SELECT RAISE(ABORT, 'rest_grant_immutable'); END;
CREATE TRIGGER rest_grants_keep BEFORE DELETE ON rest_grants
BEGIN SELECT RAISE(ABORT, 'rest_grant_keep'); END;

CREATE TABLE rest_attempts (
  player_id TEXT NOT NULL REFERENCES players(player_id),
  code TEXT NOT NULL REFERENCES gift_codes(code),
  operation_id TEXT NOT NULL REFERENCES operations(operation_id),
  reserved_ms INTEGER NOT NULL,
  completed_ms INTEGER,
  outcome TEXT NOT NULL DEFAULT 'unresolved' CHECK (outcome IN ('unresolved','success','already_redeemed')),
  CHECK ((outcome='unresolved') = (completed_ms IS NULL)),
  PRIMARY KEY (player_id, code)
) STRICT;
CREATE TRIGGER rest_attempts_no_replace BEFORE INSERT ON rest_attempts
WHEN EXISTS (SELECT 1 FROM rest_attempts WHERE player_id=NEW.player_id AND code=NEW.code)
BEGIN SELECT RAISE(ABORT, 'rest_attempts_immutable'); END;
CREATE TRIGGER rest_attempts_keep BEFORE DELETE ON rest_attempts
BEGIN SELECT RAISE(ABORT, 'rest_attempts_keep'); END;
CREATE TRIGGER rest_attempts_immutable BEFORE UPDATE ON rest_attempts
WHEN OLD.outcome <> 'unresolved' OR NEW.player_id <> OLD.player_id OR NEW.code <> OLD.code
  OR NEW.operation_id <> OLD.operation_id OR NEW.reserved_ms <> OLD.reserved_ms
BEGIN SELECT RAISE(ABORT, 'rest_attempts_immutable'); END;
