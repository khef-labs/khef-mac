-- Migration: add vector.pauseUnderLoad load-guard setting (DBG-002 Phase 3).
-- Created: 2026-07-22
--
-- Optional per-machine circuit breaker for the vector-sync worker. The value is a
-- MULTIPLIER of os.cpus().length: a sync cycle is skipped when the 1-minute load
-- average exceeds value × core count. Expressed as a multiplier (not an absolute
-- loadavg) so the same setting is portable across machines with different core
-- counts. Default '0' = OFF: the embed concurrency semaphore + server-retry-with-
-- backoff already bound the embed stampede deterministically; this guard only adds
-- value when OTHER processes are the pressure source, which is per-machine
-- knowledge. A skipped cycle logs at WARN and is re-checked on the next normal
-- cadence, so recovery is automatic when load drops.

-- UP
INSERT INTO settings (key, value, description, value_type) VALUES
  ('vector.pauseUnderLoad', '0', 'Skip vector-sync cycles when 1-min load average exceeds this multiple of CPU core count (0 = disabled)', 'number')
ON CONFLICT (key) DO NOTHING;

-- DOWN
DELETE FROM settings WHERE key = 'vector.pauseUnderLoad';
