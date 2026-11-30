-- Keep all 0010 cooldowns, access denials, outstanding fetches, snapshots and post observations.
-- Only the first new reservation starts the Telegram pilot's nonrenewing window.
ALTER TABLE telegram_source_state ADD COLUMN pilot_ends_at TEXT;
ALTER TABLE telegram_source_state ADD COLUMN pilot_attempts INTEGER NOT NULL DEFAULT 0
  CHECK (typeof(pilot_attempts) = 'integer' AND pilot_attempts BETWEEN 0 AND 12 AND
         ((pilot_attempts = 0 AND pilot_ends_at IS NULL) OR
          (pilot_attempts > 0 AND pilot_ends_at IS NOT NULL)));
