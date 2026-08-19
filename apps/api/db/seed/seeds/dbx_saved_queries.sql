-- Seed: dbx saved queries
--
-- Source of truth for built-in saved queries shipped with khef. Each query
-- upserts on (connection_id, handle) and replaces its declared params wholesale.
-- Snapshots and run history are NOT touched here — those are user state.
--
-- Pattern per query: a DO block that runs upsert → delete params → insert params
-- sequentially in the same transaction. (A pure CTE chain doesn't work here
-- because data-modifying CTEs share a snapshot — the param INSERT can't see
-- the DELETE, so unique-constraint checks race and 23505.)
--
-- Use dollar-quoted strings ($sql$ ... $sql$) for SQL bodies so embedded
-- single-quotes and :name tokens stay readable.
--
-- All seeded queries bind to the builtin connection (resolved at run time).
-- connection_id is NOT NULL on the table; we look it up via is_builtin = true.

-- ============================================================================
-- memories-by-tag
-- ============================================================================
DO $seed$
DECLARE
  v_id uuid;
  v_conn_id uuid;
BEGIN
  SELECT id INTO v_conn_id FROM dbx.connections WHERE is_builtin = true LIMIT 1;

  INSERT INTO dbx.saved_queries (handle, name, description, sql, schema_scope, is_readonly, is_shared, connection_id)
  VALUES (
    'memories-by-tag',
    'Memories by tag',
    'All memories carrying tag :tag, optionally scoped to a project.',
    $sql$SELECT m.handle, m.title, p.handle AS project, m.updated_at
FROM memories m
JOIN projects p ON p.id = m.project_id
JOIN memory_tags jt ON jt.memory_id = m.id
JOIN tags t ON t.id = jt.tag_id
WHERE t.name = :tag
  AND (:project::text IS NULL OR p.handle = :project)
ORDER BY m.updated_at DESC
LIMIT :limit$sql$,
    'public',
    true,
    true,
    v_conn_id
  )
  ON CONFLICT (connection_id, handle) DO UPDATE SET
    name = EXCLUDED.name,
    description = EXCLUDED.description,
    sql = EXCLUDED.sql,
    schema_scope = EXCLUDED.schema_scope,
    is_readonly = EXCLUDED.is_readonly,
    is_shared = EXCLUDED.is_shared,
    owner_session_id = NULL,
    updated_at = NOW()
  RETURNING id INTO v_id;

  DELETE FROM dbx.saved_query_params WHERE query_id = v_id;

  INSERT INTO dbx.saved_query_params (query_id, name, value_type, required, default_value, options, sort_order)
  VALUES
    (v_id, 'tag',     'text',   true,  NULL,  NULL, 0),
    (v_id, 'project', 'text',   false, NULL,  NULL, 1),
    (v_id, 'limit',   'number', false, '25',  NULL, 2);
END $seed$;

-- ============================================================================
-- configs-by-path
-- Find configs by path pattern with their linked assistant. Used to debug
-- assistant discovery — e.g. "did codex-cli's ~/.codex/config.toml get
-- imported and linked correctly?"
-- ============================================================================
DO $seed$
DECLARE
  v_id uuid;
  v_conn_id uuid;
BEGIN
  SELECT id INTO v_conn_id FROM dbx.connections WHERE is_builtin = true LIMIT 1;

  INSERT INTO dbx.saved_queries (handle, name, description, sql, schema_scope, is_readonly, is_shared, connection_id)
  VALUES (
    'configs-by-path',
    'Configs by path',
    'Configs matching a path LIKE pattern, joined to their linked assistant. Use ''%/.codex/%'' or ''%/.claude/%'' to scope to one assistant''s files.',
    $sql$SELECT c.path, c.scope, c.is_import, c.parent_config_id, a.handle AS linked_to
FROM configs c
LEFT JOIN assistant_configs ac ON ac.config_id = c.id
LEFT JOIN assistants a ON a.id = ac.assistant_id
WHERE c.path LIKE :path_pattern
ORDER BY a.handle NULLS FIRST, c.path$sql$,
    'public',
    true,
    true,
    v_conn_id
  )
  ON CONFLICT (connection_id, handle) DO UPDATE SET
    name = EXCLUDED.name,
    description = EXCLUDED.description,
    sql = EXCLUDED.sql,
    schema_scope = EXCLUDED.schema_scope,
    is_readonly = EXCLUDED.is_readonly,
    is_shared = EXCLUDED.is_shared,
    owner_session_id = NULL,
    updated_at = NOW()
  RETURNING id INTO v_id;

  DELETE FROM dbx.saved_query_params WHERE query_id = v_id;

  INSERT INTO dbx.saved_query_params (query_id, name, value_type, required, default_value, options, sort_order)
  VALUES
    (v_id, 'path_pattern', 'text', true, NULL, NULL, 0);
END $seed$;

-- ============================================================================
-- assistant-config-counts
-- Per-assistant count of linked global configs with an is_import breakdown.
-- Used to spot discovery gaps (linked=0) vs import filtering bugs (linked>0
-- but imported=0). Optional :assistant filter narrows to a single handle.
-- ============================================================================
DO $seed$
DECLARE
  v_id uuid;
  v_conn_id uuid;
BEGIN
  SELECT id INTO v_conn_id FROM dbx.connections WHERE is_builtin = true LIMIT 1;

  INSERT INTO dbx.saved_queries (handle, name, description, sql, schema_scope, is_readonly, is_shared, connection_id)
  VALUES (
    'assistant-config-counts',
    'Assistant config counts',
    'Per-assistant linked-config counts (global scope), with an is_import breakdown. Optional :assistant handle filter.',
    $sql$SELECT a.handle,
  COUNT(ac.config_id) AS linked_global_configs,
  COUNT(ac.config_id) FILTER (WHERE c.is_import) AS imported_count
FROM assistants a
LEFT JOIN assistant_configs ac ON ac.assistant_id = a.id
LEFT JOIN configs c ON c.id = ac.config_id AND c.scope = 'global'
WHERE (:assistant::text IS NULL OR a.handle = :assistant)
GROUP BY a.handle
ORDER BY a.handle$sql$,
    'public',
    true,
    true,
    v_conn_id
  )
  ON CONFLICT (connection_id, handle) DO UPDATE SET
    name = EXCLUDED.name,
    description = EXCLUDED.description,
    sql = EXCLUDED.sql,
    schema_scope = EXCLUDED.schema_scope,
    is_readonly = EXCLUDED.is_readonly,
    is_shared = EXCLUDED.is_shared,
    owner_session_id = NULL,
    updated_at = NOW()
  RETURNING id INTO v_id;

  DELETE FROM dbx.saved_query_params WHERE query_id = v_id;

  INSERT INTO dbx.saved_query_params (query_id, name, value_type, required, default_value, options, sort_order)
  VALUES
    (v_id, 'assistant', 'text', false, NULL, NULL, 0);
END $seed$;

-- ============================================================================
-- kdag-job-burst-by-launch-kind
-- Diagnostic: bucket recent session_summary jobs by
-- launched_by_kind + requested_by. Answers "are the runaway jobs coming from
-- the trigger fire path or from a UI/MCP/external POST?" When most rows show
-- launched_by_kind = 'trigger', the auto-trigger evaluator is firing in a
-- loop. When most rows show launched_by_kind = 'manual' + requested_by = 'ui',
-- a manual summary-job caller is being driven from outside the executor.
-- ============================================================================
DO $seed$
DECLARE
  v_id uuid;
  v_conn_id uuid;
BEGIN
  SELECT id INTO v_conn_id FROM dbx.connections WHERE is_builtin = true LIMIT 1;

  INSERT INTO dbx.saved_queries (handle, name, description, sql, schema_scope, is_readonly, is_shared, connection_id)
  VALUES (
    'kdag-job-burst-by-launch-kind',
    'kdag job burst: launched_by_kind breakdown',
    'Recent session_summary jobs grouped by launched_by_kind and requested_by. Use to diagnose runaway auto-summarize fires.',
    $sql$SELECT
  jt.key                                     AS job_type,
  j.launched_by_kind,
  j.requested_by,
  COUNT(*)                                   AS jobs,
  MIN(j.created_at)                          AS first_seen,
  MAX(j.created_at)                          AS last_seen
  FROM kdag.jobs j
  JOIN kdag.job_types jt ON jt.id = j.job_type_id
  WHERE j.created_at > NOW() - make_interval(hours => :hours)
    AND jt.key = 'session_summary'
  GROUP BY jt.key, j.launched_by_kind, j.requested_by
  ORDER BY jobs DESC$sql$,
    'kdag',
    true,
    true,
    v_conn_id
  )
  ON CONFLICT (connection_id, handle) DO UPDATE SET
    name = EXCLUDED.name,
    description = EXCLUDED.description,
    sql = EXCLUDED.sql,
    schema_scope = EXCLUDED.schema_scope,
    is_readonly = EXCLUDED.is_readonly,
    is_shared = EXCLUDED.is_shared,
    owner_session_id = NULL,
    updated_at = NOW()
  RETURNING id INTO v_id;

  DELETE FROM dbx.saved_query_params WHERE query_id = v_id;

  INSERT INTO dbx.saved_query_params (query_id, name, value_type, required, default_value, options, sort_order)
  VALUES
    (v_id, 'hours', 'number', false, '48', NULL, 0);
END $seed$;

-- ============================================================================
-- kdag-job-burst-per-session
-- Retired with the session-rehydrate summary system. Delete the saved query
-- and let ON DELETE CASCADE clean params, favorites, and snapshots.
-- ============================================================================
DO $seed$
DECLARE
  v_id uuid;
BEGIN
  SELECT id INTO v_id
  FROM dbx.saved_queries
  WHERE handle = 'kdag-job-burst-per-session'
  LIMIT 1;

  IF v_id IS NOT NULL THEN
    DELETE FROM dbx.saved_queries WHERE id = v_id;
  END IF;
END $seed$;

-- ============================================================================
-- kdag-trigger-fires-recent
-- Diagnostic: recent kdag.trigger_fires entries with the resolved trigger
-- name + linked job. Shows whether the trigger fire ledger is being claimed
-- (trigger evaluator IS firing) or empty (jobs are coming from another
-- path). Pair with kdag-job-burst-by-launch-kind: if trigger_fires has
-- entries but launched_by_kind = 'manual', the launch context plumbing is
-- broken; if trigger_fires is empty but jobs exist, the fire path is being
-- bypassed.
-- ============================================================================
DO $seed$
DECLARE
  v_id uuid;
  v_conn_id uuid;
BEGIN
  SELECT id INTO v_conn_id FROM dbx.connections WHERE is_builtin = true LIMIT 1;

  INSERT INTO dbx.saved_queries (handle, name, description, sql, schema_scope, is_readonly, is_shared, connection_id)
  VALUES (
    'kdag-trigger-fires-recent',
    'kdag trigger fires: recent ledger entries',
    'Recent kdag.trigger_fires rows in the last :hours hours, joined to trigger name and any linked job. Status will be one of claimed / queued / failed_to_create / failed_to_run. Use this with kdag-job-burst-by-launch-kind to triangulate: trigger fires present + manual-tagged jobs = launch context plumbing leak; no trigger fires + many jobs = the fire path is being bypassed entirely.',
    $sql$SELECT
  t.name                                     AS trigger_name,
  t.key                                      AS trigger_key,
  tf.dedupe_key,
  tf.status,
  tf.claimed_at,
  tf.resolved_at,
  tf.debounce_window_start,
  tf.job_id,
  j.launched_by_kind                         AS job_launched_by_kind,
  jr.status                                  AS run_status,
  tf.error
FROM kdag.trigger_fires tf
JOIN kdag.triggers t       ON t.id = tf.trigger_id
LEFT JOIN kdag.jobs j      ON j.id = tf.job_id
LEFT JOIN kdag.job_runs jr ON jr.id = tf.run_id
WHERE tf.claimed_at > NOW() - make_interval(hours => :hours)
  AND (:trigger_key::text IS NULL OR t.key = :trigger_key)
ORDER BY tf.claimed_at DESC
LIMIT :limit$sql$,
    'kdag',
    true,
    true,
    v_conn_id
  )
  ON CONFLICT (connection_id, handle) DO UPDATE SET
    name = EXCLUDED.name,
    description = EXCLUDED.description,
    sql = EXCLUDED.sql,
    schema_scope = EXCLUDED.schema_scope,
    is_readonly = EXCLUDED.is_readonly,
    is_shared = EXCLUDED.is_shared,
    owner_session_id = NULL,
    updated_at = NOW()
  RETURNING id INTO v_id;

  DELETE FROM dbx.saved_query_params WHERE query_id = v_id;

  INSERT INTO dbx.saved_query_params (query_id, name, value_type, required, default_value, options, sort_order)
  VALUES
    (v_id, 'hours',       'number', false, '48',  NULL, 0),
    (v_id, 'trigger_key', 'text',   false, NULL,  NULL, 1),
    (v_id, 'limit',       'number', false, '100', NULL, 2);
END $seed$;

-- ============================================================================
-- session-summary-current-pointer
-- Read-only inspect step for the "current summary is junk / stale" wedge
-- (plan 019ecd70 follow-up — the kdag:notifier nudge that got summarized into
-- a ~200-char "Compaction complete. Standing by..." snapshot and promoted to
-- current, wedging session "delta" at 676k showing "waiting for /compact").
--
-- Lists a session's live snapshots newest-first with content length and which
-- one session_summaries.current_snapshot_id points at. Use it to identify the
-- real summary (large content_len) vs a degenerate one (tiny content_len) so
-- you can feed the right snapshot id to repair-session-summary-current.
--
-- Pass :session_nickname (e.g. 'delta'). Matches sessions.nickname.
-- ============================================================================
DO $seed$
DECLARE
  v_id uuid;
  v_conn_id uuid;
BEGIN
  SELECT id INTO v_conn_id FROM dbx.connections WHERE is_builtin = true LIMIT 1;

  INSERT INTO dbx.saved_queries (handle, name, description, sql, schema_scope, is_readonly, is_shared, connection_id)
  VALUES (
    'session-summary-current-pointer',
    'Session summary: current-pointer inspect',
    'Read-only. Lists a session''s live summary snapshots newest-first with content length and the is_current flag (which one session_summaries.current_snapshot_id points at). Use to spot a junk/stale current summary (tiny content_len marked current while a longer real summary sits below it), then feed the real snapshot id to repair-session-summary-current. Pass :session_nickname. Plan 019ecd70 follow-up.',
    $sql$SELECT
  sss.id,
  sss.created_at,
  sss.chunk_count,
  length(sss.content)                         AS content_len,
  (ss.current_snapshot_id = sss.id)           AS is_current,
  left(sss.content, 100)                       AS head
FROM session_summary_snapshots sss
JOIN sessions s ON s.id = sss.session_id
LEFT JOIN session_summaries ss ON ss.session_id = s.id
WHERE s.nickname = :session_nickname
  AND sss.trashed_at IS NULL
ORDER BY sss.created_at DESC
LIMIT 20$sql$,
    'public',
    true,
    true,
    v_conn_id
  )
  ON CONFLICT (connection_id, handle) DO UPDATE SET
    name = EXCLUDED.name,
    description = EXCLUDED.description,
    sql = EXCLUDED.sql,
    schema_scope = EXCLUDED.schema_scope,
    is_readonly = EXCLUDED.is_readonly,
    is_shared = EXCLUDED.is_shared,
    owner_session_id = NULL,
    updated_at = NOW()
  RETURNING id INTO v_id;

  DELETE FROM dbx.saved_query_params WHERE query_id = v_id;

  INSERT INTO dbx.saved_query_params (query_id, name, value_type, required, default_value, options, sort_order)
  VALUES
    (v_id, 'session_nickname', 'text', true, NULL, NULL, 0);
END $seed$;

-- ============================================================================
-- repair-session-summary-current
-- WRITE query (is_readonly = false). Re-points a session's current summary
-- pointer to an explicitly-named snapshot. Repairs the junk/stale-current
-- wedge after session-summary-current-pointer identifies the real summary.
--
-- Both params are required and the UPDATE is guarded so it can only point at a
-- snapshot that actually belongs to the named session and is live
-- (trashed_at IS NULL) — a wrong/foreign snapshot id updates 0 rows rather
-- than corrupting the pointer. Returns the affected row so the operator sees
-- the result.
--
-- This is the only seeded write query; it ships is_readonly=false on purpose.
-- The nudge filter in session-sync (same plan) prevents the junk summary from
-- recurring, so this is a one-off repair tool, not routine maintenance.
--
-- Pass :session_nickname and :target_snapshot_id (the real summary's id from
-- the inspect query). Plan 019ecd70 follow-up.
-- ============================================================================
DO $seed$
DECLARE
  v_id uuid;
  v_conn_id uuid;
BEGIN
  SELECT id INTO v_conn_id FROM dbx.connections WHERE is_builtin = true LIMIT 1;

  INSERT INTO dbx.saved_queries (handle, name, description, sql, schema_scope, is_readonly, is_shared, connection_id)
  VALUES (
    'repair-session-summary-current',
    'Session summary: repair current pointer (WRITE)',
    'WRITE query. Re-points session_summaries.current_snapshot_id for :session_nickname to :target_snapshot_id, guarded so the target must belong to that session and be live (else 0 rows updated). Use after session-summary-current-pointer to fix a junk/stale current summary (e.g. the kdag:notifier "standing by" snapshot that wedged delta). One-off repair — the session-sync nudge filter prevents recurrence. Plan 019ecd70 follow-up.',
    $sql$UPDATE session_summaries ss
   SET current_snapshot_id = :target_snapshot_id::uuid,
       updated_at = NOW()
  FROM sessions s
 WHERE ss.session_id = s.id
   AND s.nickname = :session_nickname
   AND EXISTS (
     SELECT 1 FROM session_summary_snapshots sss
      WHERE sss.id = :target_snapshot_id::uuid
        AND sss.session_id = s.id
        AND sss.trashed_at IS NULL
   )
RETURNING ss.session_id, ss.current_snapshot_id, ss.updated_at$sql$,
    'public',
    false,
    true,
    v_conn_id
  )
  ON CONFLICT (connection_id, handle) DO UPDATE SET
    name = EXCLUDED.name,
    description = EXCLUDED.description,
    sql = EXCLUDED.sql,
    schema_scope = EXCLUDED.schema_scope,
    is_readonly = EXCLUDED.is_readonly,
    is_shared = EXCLUDED.is_shared,
    owner_session_id = NULL,
    updated_at = NOW()
  RETURNING id INTO v_id;

  DELETE FROM dbx.saved_query_params WHERE query_id = v_id;

  INSERT INTO dbx.saved_query_params (query_id, name, value_type, required, default_value, options, sort_order)
  VALUES
    (v_id, 'session_nickname',   'text', true, NULL, NULL, 0),
    (v_id, 'target_snapshot_id', 'text', true, NULL, NULL, 1);
END $seed$;

-- ============================================================================
-- Folders (dbx.saved_query_folders)
-- ============================================================================
-- Creates the built-in connection's folders and files unfiled queries into
-- them by name prefix. Only rows with folder_id IS NULL are touched, so a
-- user moving a query to another folder (or back to Ungrouped via a folder
-- delete) is never overridden by a reseed.
DO $seed$
DECLARE
  v_conn_id uuid;
  v_session_folder uuid;
  v_kdag_folder uuid;
BEGIN
  SELECT id INTO v_conn_id FROM dbx.connections WHERE is_builtin = true LIMIT 1;
  IF v_conn_id IS NULL THEN
    RETURN;
  END IF;

  INSERT INTO dbx.saved_query_folders (connection_id, name, sort_order)
  VALUES (v_conn_id, 'Session summary', 0)
  ON CONFLICT (connection_id, LOWER(name)) DO UPDATE SET updated_at = NOW()
  RETURNING id INTO v_session_folder;

  INSERT INTO dbx.saved_query_folders (connection_id, name, sort_order)
  VALUES (v_conn_id, 'kdag', 1)
  ON CONFLICT (connection_id, LOWER(name)) DO UPDATE SET updated_at = NOW()
  RETURNING id INTO v_kdag_folder;

  UPDATE dbx.saved_queries
  SET folder_id = v_session_folder
  WHERE connection_id = v_conn_id
    AND folder_id IS NULL
    AND (name ILIKE 'session summary%' OR handle IN ('session-summary-current-pointer', 'repair-session-summary-current'));

  UPDATE dbx.saved_queries
  SET folder_id = v_kdag_folder
  WHERE connection_id = v_conn_id
    AND folder_id IS NULL
    AND (name ILIKE 'kdag%' OR handle IN ('kdag-job-burst-by-launch-kind', 'kdag-trigger-fires-recent'));
END $seed$;
