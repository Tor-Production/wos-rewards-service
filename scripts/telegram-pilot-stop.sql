INSERT INTO telegram_source_state (source_id, next_fetch_at, stopped)
VALUES ('telegram-wosrewards-staging', strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), 1)
ON CONFLICT (source_id) DO UPDATE SET stopped = 1
RETURNING stopped, pilot_attempts, pilot_ends_at, next_fetch_at,
          fetch_token IS NOT NULL AS request_held,
          pending_snapshot_json IS NOT NULL AS snapshot_pending;
