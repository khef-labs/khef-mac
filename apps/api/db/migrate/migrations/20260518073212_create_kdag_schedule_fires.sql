-- Migration: Create kdag.schedule_fires ledger for crash-safe schedule firing
-- Created: 2026-05-18
--
-- One row per fire attempt. The runner INSERTs a 'claimed' row keyed on
-- (schedule_id, occurrence_at) BEFORE creating the kdag job, so a crash mid-
-- fire cannot duplicate. occurrence_at is the missed scheduled instant
-- (never wall-clock NOW) so concurrent ticks converge on the same key.

-- UP
CREATE TABLE kdag.schedule_fires (
  id            UUID PRIMARY KEY DEFAULT uuid_generate_v7(),
  schedule_id   UUID NOT NULL REFERENCES kdag.schedules(id) ON DELETE CASCADE,
  occurrence_at TIMESTAMPTZ NOT NULL,
  status        VARCHAR(20) NOT NULL DEFAULT 'claimed',
  job_id        UUID REFERENCES kdag.jobs(id) ON DELETE SET NULL,
  run_id        UUID REFERENCES kdag.job_runs(id) ON DELETE SET NULL,
  error         TEXT,
  claimed_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  resolved_at   TIMESTAMPTZ,
  CONSTRAINT kdag_schedule_fires_status_check CHECK (status IN ('claimed', 'queued', 'failed_to_create', 'failed_to_run', 'abandoned', 'skipped')),
  UNIQUE (schedule_id, occurrence_at)
);

CREATE INDEX idx_kdag_schedule_fires_lookup ON kdag.schedule_fires(schedule_id, occurrence_at DESC);
CREATE INDEX idx_kdag_schedule_fires_stuck  ON kdag.schedule_fires(claimed_at) WHERE status = 'claimed';

-- DOWN
DROP INDEX IF EXISTS kdag.idx_kdag_schedule_fires_stuck;
DROP INDEX IF EXISTS kdag.idx_kdag_schedule_fires_lookup;
DROP TABLE IF EXISTS kdag.schedule_fires;
