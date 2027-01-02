-- Isolated REST ledger only. Existing reservations remain spent. Do not
-- reconstruct a missing response, attempt UUID or diagnostic timestamp.
ALTER TABLE rest_attempts ADD COLUMN attempt_id TEXT;
CREATE UNIQUE INDEX rest_attempt_uuid ON rest_attempts(attempt_id);
-- REPLACE can otherwise silently evict a spent pair through the new index.
CREATE TRIGGER rest_attempt_uuid_no_replace BEFORE INSERT ON rest_attempts
WHEN NEW.attempt_id IS NOT NULL AND EXISTS (
  SELECT 1 FROM rest_attempts WHERE attempt_id=NEW.attempt_id
)
BEGIN SELECT RAISE(ABORT, 'rest_attempt_uuid_immutable'); END;
ALTER TABLE rest_attempts ADD COLUMN phase TEXT NOT NULL DEFAULT 'reserved'
  CHECK (phase IN ('reserved','signing','transport','body','validation'));
ALTER TABLE rest_attempts ADD COLUMN observed_ms INTEGER CHECK (observed_ms >= reserved_ms);
ALTER TABLE rest_attempts ADD COLUMN reason TEXT CHECK (reason IN (
  'invalid_scope','signing_failed','transport_failed','timeout','redirect','rate_limit',
  'auth_or_challenge','http_unresolved','missing_body','body_too_large','body_read_failed',
  'invalid_envelope','unexpected_schema','unknown_response','challenge','success',
  'already_redeemed','interrupted','unresolved'
));
ALTER TABLE rest_attempts ADD COLUMN http_status INTEGER CHECK (http_status BETWEEN 100 AND 599);
ALTER TABLE rest_attempts ADD COLUMN api_code INTEGER CHECK (api_code BETWEEN 0 AND 999);
ALTER TABLE rest_attempts ADD COLUMN err_code INTEGER CHECK (err_code BETWEEN 0 AND 99999);
ALTER TABLE rest_attempts ADD COLUMN api_msg TEXT CHECK (api_msg IN (
  'SUCCESS','RECEIVED','SAME TYPE EXCHANGE','TIME ERROR','CDK NOT FOUND',
  'USER INFO ERROR','TOO FREQUENT','SIGN ERROR','NOT LOGIN','TIMEOUT RETRY',
  'USED','STOVE_LV ERROR','RECHARGE_MONEY ERROR','RECHARGE_MONEY_VIP ERROR','role not exist'
));

-- Outcome finalization is independent. No observer can rewrite a terminal
-- observation or move it to another queue attempt.
CREATE TRIGGER rest_diagnostics_sealed BEFORE UPDATE OF
  attempt_id,phase,observed_ms,reason,http_status,api_code,err_code,api_msg ON rest_attempts
WHEN NEW.attempt_id IS NOT OLD.attempt_id OR OLD.reason IS NOT NULL
BEGIN SELECT RAISE(ABORT, 'rest_diagnostics_sealed'); END;

-- Manual evidence never rewrites an API outcome or clears a dispatch hold.
CREATE TABLE rest_player_confirmations (
  attempt_id TEXT PRIMARY KEY REFERENCES rest_attempts(attempt_id),
  confirmed_ms INTEGER NOT NULL
) STRICT;
CREATE TRIGGER rest_confirmation_valid BEFORE INSERT ON rest_player_confirmations
WHEN EXISTS (SELECT 1 FROM rest_player_confirmations WHERE attempt_id=NEW.attempt_id)
  OR NOT EXISTS (SELECT 1 FROM rest_attempts WHERE attempt_id=NEW.attempt_id
    AND COALESCE(observed_ms,reserved_ms) <= NEW.confirmed_ms
    AND (reason IS NOT NULL OR completed_ms IS NOT NULL))
BEGIN SELECT RAISE(ABORT, 'rest_confirmation_invalid'); END;
CREATE TRIGGER rest_confirmation_immutable BEFORE UPDATE ON rest_player_confirmations
BEGIN SELECT RAISE(ABORT, 'rest_confirmation_immutable'); END;
CREATE TRIGGER rest_confirmation_keep BEFORE DELETE ON rest_player_confirmations
BEGIN SELECT RAISE(ABORT, 'rest_confirmation_keep'); END;

-- Inspect this projection rather than exporting requests or player identities.
CREATE VIEW rest_attempt_diagnostics AS
SELECT attempt_id, reserved_ms, COALESCE(observed_ms,reserved_ms) AS observed_ms,
  COALESCE(observed_ms,reserved_ms)-reserved_ms AS elapsed_ms, phase,
  reason, http_status, api_code, err_code, api_msg, outcome, confirmed_ms AS player_confirmed_ms
FROM rest_attempts LEFT JOIN rest_player_confirmations USING (attempt_id);
