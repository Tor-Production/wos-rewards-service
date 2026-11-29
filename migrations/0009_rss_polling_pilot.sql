-- Existing snapshots and provenance keep their 0008 semantics until the first pilot reservation.
ALTER TABLE rss_source_state ADD COLUMN pilot_ends_at TEXT;
ALTER TABLE rss_source_state ADD COLUMN pilot_attempts INTEGER NOT NULL DEFAULT 0
  CHECK (typeof(pilot_attempts) = 'integer' AND pilot_attempts BETWEEN 0 AND 12 AND
         ((pilot_attempts = 0 AND pilot_ends_at IS NULL) OR
          (pilot_attempts > 0 AND pilot_ends_at IS NOT NULL)));

-- A legacy reservation could send its GET as late as its lease expiry. Carry that gap
-- across the upgrade, and retain any longer Retry-After already stored by 0008.
UPDATE rss_source_state
SET next_fetch_at = MAX(next_fetch_at, strftime('%Y-%m-%dT%H:%M:%fZ',
    MAX(updated_at, COALESCE(claim_expires_at, updated_at)), '+4 hours'));
