-- One gate for the selected RSSHub route. The snapshot token fences concurrent ticks.
CREATE TABLE telegram_source_state (
  source_id TEXT PRIMARY KEY CHECK (source_id='telegram-wosrewards-staging'),
  next_fetch_at TEXT NOT NULL,
  stopped INTEGER NOT NULL DEFAULT 0 CHECK (stopped IN (0,1)),
  initialized INTEGER NOT NULL DEFAULT 0 CHECK (initialized IN (0,1)),
  baseline_at TEXT,
  high_water_post_id INTEGER NOT NULL DEFAULT 0
    CHECK (typeof(high_water_post_id)='integer' AND high_water_post_id BETWEEN 0 AND 2147483647),
  fetch_token TEXT,
  snapshot_token TEXT,
  snapshot_at TEXT,
  pending_snapshot_json TEXT,
  CHECK ((initialized=0) = (baseline_at IS NULL)),
  CHECK ((pending_snapshot_json IS NULL) = (snapshot_token IS NULL)),
  CHECK ((pending_snapshot_json IS NULL) = (snapshot_at IS NULL)),
  CHECK (fetch_token IS NULL OR snapshot_token IS NULL)
);

-- The source identifies the channel. Telegram post IDs stay stable across edits.
CREATE TABLE telegram_post_observations (
  source_id TEXT NOT NULL REFERENCES telegram_source_state(source_id),
  post_id INTEGER NOT NULL CHECK (typeof(post_id)='integer' AND post_id BETWEEN 1 AND 2147483647),
  code TEXT CHECK (code IS NULL OR (length(code) BETWEEN 1 AND 64 AND code NOT GLOB '*[^A-Za-z0-9_-]*')),
  source_published_at TEXT NOT NULL,
  first_observed_at TEXT NOT NULL,
  baseline INTEGER NOT NULL CHECK (baseline IN (0,1)),
  PRIMARY KEY(source_id,post_id)
);
CREATE INDEX idx_telegram_observations_code ON telegram_post_observations(code) WHERE code IS NOT NULL;

CREATE TRIGGER telegram_post_observation_immutable BEFORE UPDATE ON telegram_post_observations
BEGIN SELECT RAISE(ABORT,'telegram_post_provenance_immutable'); END;

CREATE TRIGGER telegram_community_code_reactivation AFTER INSERT ON telegram_post_observations
WHEN NEW.code IS NOT NULL AND NEW.baseline=0
BEGIN
  UPDATE gift_codes SET status='active' WHERE code=NEW.code
    AND source='community-json-wosc-staging' AND status='disabled';
END;
