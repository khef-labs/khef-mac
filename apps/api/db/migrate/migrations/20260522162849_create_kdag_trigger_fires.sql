-- Migration: Create kdag.trigger_fires ledger for crash-safe trigger firing
-- Created: 2026-05-22
--
-- One row per fire attempt. The runner INSERTs a 'claimed' row keyed on
-- (trigger_id, dedupe_key, debounce_window_start) BEFORE creating the kdag
-- job, so a crash mid-fire cannot duplicate and two evaluations inside the
-- same debounce window collide on insert. debounce_window_start is the
-- floor of NOW to the debounce_seconds boundary (deterministic), so concurrent
-- ticks converge on the same key. dedupe_key is defined by the evaluator
-- (e.g. "session:<uuid>").

-- UP
CREATE TABLE kdag.trigger_fires (
  id                    UUID PRIMARY KEY DEFAULT uuid_generate_v7(),
  trigger_id            UUID NOT NULL REFERENCES kdag.triggers(id) ON DELETE CASCADE,
  dedupe_key            TEXT NOT NULL,
  debounce_window_start TIMESTAMPTZ NOT NULL,
  status                VARCHAR(20) NOT NULL DEFAULT 'claimed',
  job_id                UUID REFERENCES kdag.jobs(id) ON DELETE SET NULL,
  run_id                UUID REFERENCES kdag.job_runs(id) ON DELETE SET NULL,
  error                 TEXT,
  claimed_at            TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  resolved_at           TIMESTAMPTZ,
  CONSTRAINT kdag_trigger_fires_status_check CHECK (status IN ('claimed', 'queued', 'failed_to_create', 'failed_to_run', 'abandoned', 'skipped')),
  UNIQUE (trigger_id, dedupe_key, debounce_window_start)
);

CREATE INDEX idx_kdag_trigger_fires_lookup ON kdag.trigger_fires(trigger_id, dedupe_key, claimed_at DESC);
CREATE INDEX idx_kdag_trigger_fires_stuck  ON kdag.trigger_fires(claimed_at) WHERE status = 'claimed';

-- DOWN
DROP INDEX IF EXISTS kdag.idx_kdag_trigger_fires_stuck;
DROP INDEX IF EXISTS kdag.idx_kdag_trigger_fires_lookup;
DROP TABLE IF EXISTS kdag.trigger_fires;
