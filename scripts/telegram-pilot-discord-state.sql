SELECT COUNT(*) FILTER (WHERE status = 'pending') AS pending,
       COUNT(*) FILTER (WHERE status = 'pending' AND attempts > 0) AS pending_attempted,
       COUNT(*) FILTER (WHERE status = 'claimed') AS claimed,
       COUNT(*) FILTER (WHERE status = 'sent') AS sent,
       EXISTS (
         SELECT 1 FROM dispatch_control WHERE scope = 'discord' AND claim_token IS NOT NULL
       ) AS dispatcher_claimed
FROM discord_output_deliveries;
