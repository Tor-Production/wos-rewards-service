-- Main staging only. Bind the review's UTC through second to ?1.
-- Keep every row, including any earlier unconfirmed distribution.
SELECT t.chat_id, t.message_id, t.code, t.published_at, t.status, t.event_id, t.operation_id, o.operation_id AS matched_operation_id
FROM tdlib_code_events t
LEFT JOIN gift_codes g ON g.code = t.code AND g.source = 'tdlib-staging'
  AND g.first_seen_event_id = t.event_id AND g.status = 'active'
LEFT JOIN operations o ON o.operation_id = t.operation_id AND o.trigger_ref = g.code
  AND o.type = 'code_distribution_run' AND o.trigger_kind = 'discovered_code'
WHERE t.chat_id = '-1002321668147'
  AND julianday(t.published_at) > julianday('2026-12-29T16:00:13Z')
  AND julianday(t.published_at) <= julianday(?1)
ORDER BY julianday(t.published_at), CAST(t.message_id AS INTEGER);
