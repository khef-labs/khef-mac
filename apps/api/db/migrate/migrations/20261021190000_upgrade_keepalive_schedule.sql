-- Upgrade only the shipped 55-minute keepalive cadence. Preserve custom timing,
-- enabled state, recipient inputs, timezone, and misfire policy.
-- UP
UPDATE kdag.schedules
   SET cron_expression = '@every 1m',
       name = CASE WHEN name = 'Ping Active Sessions every 55 minutes'
                   THEN 'Check session freshness every minute' ELSE name END,
       next_run_at = LEAST(next_run_at, NOW() + INTERVAL '1 minute')
 WHERE id = '01a13597-a080-7338-94b7-6e1040734d99'
   AND cron_expression = '@every 55m'
   AND kdag_job_request->>'definition_key' = 'ping-active-sessions';

-- DOWN
-- Timing edits are user-owned; do not undo them on rollback.
SELECT 1;
