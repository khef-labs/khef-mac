-- Seed: kapi khef collection + 7 folders (one per group) + Local environment.
--
-- This is the source of truth for the built-in `khef` kapi collection that
-- ships with khef. A fresh checkout used to have no collection at all (the
-- previous kapi_requests.sql silently skipped every row), so the kapi feature
-- was unreachable until a user manually created a collection. This seed
-- replaces that gap.
--
-- Grouping model: in the kapi UI, a folder is a top-level grouping under a
-- collection (the rows in the `kapi.folders` table; previously called
-- `kapi.definitions`). All folders share the same `base_url='{{host}}'` so
-- the env's `host` var drives them uniformly. Nested groups inside a folder
-- live in `kapi.subfolders` (previously `kapi.request_folders`) and are not
-- used by the UI today.
--
-- What lands on a fresh database:
--
--   collection : handle=khef                  (built-in)
--     environ  : handle=local                 (is_active=true)
--       env_var: host=http://localhost:3201
--     folder   : handle=khef-health           "Khef · Health & meta"
--     folder   : handle=khef-task-runner      "Khef · Task runner"
--     folder   : handle=khef-sessions         "Khef · Sessions"
--     folder   : handle=khef-kdag             "Khef · Kdag"
--     folder   : handle=khef-memories         "Khef · Memories"
--     folder   : handle=khef-assistants       "Khef · Assistants"
--     folder   : handle=khef-notifications    "Khef · Notifications"
--
-- Idempotency model: full reset of seeded folders on each reseed. The
-- collection row itself is upserted. The 7 folders named below are deleted
-- (cascading their requests away) and re-inserted from this file. Run history
-- (kapi.runs) is preserved because runs.request_id has ON DELETE SET NULL.
-- The legacy `khef-local` and `test-def-two` folders are explicitly deleted
-- on first reseed (the former replaced by this split; the latter was a stale
-- test fixture). Any other user-created folders under the `khef` collection
-- are left untouched.

-- ============================================================================
-- 1. Collection
-- ============================================================================
INSERT INTO kapi.collections (handle, name, description)
VALUES (
  'khef',
  'khef',
  'Built-in khef API request collection. Used to dogfood the khef API itself — health, triggers, sessions, kdag, memories, etc.'
)
ON CONFLICT (handle) DO UPDATE SET
  name = EXCLUDED.name,
  description = EXCLUDED.description,
  updated_at = NOW();

-- ============================================================================
-- 2. Environment + env_var for {{host}}
-- ============================================================================
DO $seed$
DECLARE
  v_coll_id uuid;
  v_env_id  uuid;
BEGIN
  SELECT id INTO v_coll_id FROM kapi.collections WHERE handle = 'khef';

  INSERT INTO kapi.environments (collection_id, handle, name, is_active)
  VALUES (v_coll_id, 'local', 'Local', true)
  ON CONFLICT (collection_id, handle) DO UPDATE SET
    name = EXCLUDED.name,
    is_active = EXCLUDED.is_active,
    updated_at = NOW()
  RETURNING id INTO v_env_id;

  IF v_env_id IS NULL THEN
    SELECT id INTO v_env_id FROM kapi.environments
    WHERE collection_id = v_coll_id AND handle = 'local';
  END IF;

  INSERT INTO kapi.env_vars (environment_id, key, value, is_secret, description)
  VALUES (v_env_id, 'host', 'http://localhost:3201', false,
          'Base URL of the dev khef API. Override per machine if your API runs on a different port.')
  ON CONFLICT (environment_id, key) DO UPDATE SET
    value = EXCLUDED.value,
    is_secret = EXCLUDED.is_secret,
    description = EXCLUDED.description,
    updated_at = NOW();

  INSERT INTO kapi.env_vars (environment_id, key, value, is_secret, description)
  VALUES (v_env_id, 'usage_backfill_days', '30', false,
          'Rolling file-mtime window used by the bounded daily-usage backfill request.')
  ON CONFLICT (environment_id, key) DO UPDATE SET
    value = EXCLUDED.value,
    is_secret = EXCLUDED.is_secret,
    description = EXCLUDED.description,
    updated_at = NOW();
END $seed$;

-- ============================================================================
-- 3. Drop legacy single-folder shape (replaced by per-group folders)
--    and old test fixture. Cascades remove their requests + folders. Run
--    history rows in kapi.runs keep their request_id pointer as SET NULL.
-- ============================================================================
DO $seed$
DECLARE
  v_coll_id uuid;
BEGIN
  SELECT id INTO v_coll_id FROM kapi.collections WHERE handle = 'khef';
  DELETE FROM kapi.folders
   WHERE collection_id = v_coll_id
     AND handle IN ('khef-local', 'test-def-two');
END $seed$;

-- ============================================================================
-- 4. Seven folders (sidebar groups) + their requests.
--    Each block resets its own folder by deleting and re-inserting.
-- ============================================================================

-- ---------- Health & meta ---------------------------------------------------
DO $seed$
DECLARE
  v_coll_id uuid;
  v_folder_id  uuid;
BEGIN
  SELECT id INTO v_coll_id FROM kapi.collections WHERE handle = 'khef';

  INSERT INTO kapi.folders (collection_id, handle, name, description, base_url)
  VALUES (v_coll_id, 'khef-health', 'Khef · Health & meta',
          'API liveness, stats, and system health checks.', '{{host}}')
  ON CONFLICT (collection_id, handle) DO UPDATE SET
    name = EXCLUDED.name,
    description = EXCLUDED.description,
    base_url = EXCLUDED.base_url,
    updated_at = NOW()
  RETURNING id INTO v_folder_id;

  IF v_folder_id IS NULL THEN
    SELECT id INTO v_folder_id FROM kapi.folders
    WHERE collection_id = v_coll_id AND handle = 'khef-health';
  END IF;

  DELETE FROM kapi.requests WHERE folder_id = v_folder_id;

  INSERT INTO kapi.requests (folder_id, name, method, path, order_index) VALUES
    (v_folder_id, 'Health check',  'GET', '/health',            0),
    (v_folder_id, 'Stats',         'GET', '/api/stats',         1),
    (v_folder_id, 'System health', 'GET', '/api/system/health', 2);
END $seed$;

-- ---------- Task runner -----------------------------------------------------
DO $seed$
DECLARE
  v_coll_id uuid;
  v_folder_id  uuid;
BEGIN
  SELECT id INTO v_coll_id FROM kapi.collections WHERE handle = 'khef';

  INSERT INTO kapi.folders (collection_id, handle, name, description, base_url)
  VALUES (v_coll_id, 'khef-task-runner', 'Khef · Task runner',
          'Inspect and operate the kdag task-runner: triggers, schedules, dry-run evaluation.', '{{host}}')
  ON CONFLICT (collection_id, handle) DO UPDATE SET
    name = EXCLUDED.name,
    description = EXCLUDED.description,
    base_url = EXCLUDED.base_url,
    updated_at = NOW()
  RETURNING id INTO v_folder_id;

  IF v_folder_id IS NULL THEN
    SELECT id INTO v_folder_id FROM kapi.folders
    WHERE collection_id = v_coll_id AND handle = 'khef-task-runner';
  END IF;

  DELETE FROM kapi.requests WHERE folder_id = v_folder_id;

  INSERT INTO kapi.requests (folder_id, name, method, path, order_index) VALUES
    (v_folder_id, 'Task-runner status',         'GET',  '/api/task-runner/status',                          0),
    (v_folder_id, 'List triggers',               'GET',  '/api/task-runner/triggers',                        1),
    (v_folder_id, 'Get trigger',                 'GET',  '/api/task-runner/triggers/{{trigger_id}}',         2),
    (v_folder_id, 'Evaluate trigger (dry-run)',  'POST', '/api/task-runner/triggers/{{trigger_id}}/evaluate',3),
    (v_folder_id, 'List schedules',              'GET',  '/api/task-runner/schedules',                       5),
    (v_folder_id, 'Run schedule now',            'POST', '/api/task-runner/schedules/{{schedule_id}}/run',   6);

  INSERT INTO kapi.requests (folder_id, name, method, path,
                             body_type, body_content, body_language, order_index)
  VALUES (
    v_folder_id, 'Patch trigger', 'PATCH', '/api/task-runner/triggers/{{trigger_id}}',
    'raw',
    E'{\n  "enabled": true,\n  "notify_on_completion": true,\n  "condition_config": { "threshold": 600000 }\n}',
    'json',
    4
  );
END $seed$;

-- ---------- Sessions --------------------------------------------------------
DO $seed$
DECLARE
  v_coll_id uuid;
  v_folder_id  uuid;
BEGIN
  SELECT id INTO v_coll_id FROM kapi.collections WHERE handle = 'khef';

  INSERT INTO kapi.folders (collection_id, handle, name, description, base_url)
  VALUES (v_coll_id, 'khef-sessions', 'Khef · Sessions',
          'Active sessions, lookups by DB id / file UUID / nickname, summaries, sync trigger.', '{{host}}')
  ON CONFLICT (collection_id, handle) DO UPDATE SET
    name = EXCLUDED.name,
    description = EXCLUDED.description,
    base_url = EXCLUDED.base_url,
    updated_at = NOW()
  RETURNING id INTO v_folder_id;

  IF v_folder_id IS NULL THEN
    SELECT id INTO v_folder_id FROM kapi.folders
    WHERE collection_id = v_coll_id AND handle = 'khef-sessions';
  END IF;

  DELETE FROM kapi.requests WHERE folder_id = v_folder_id;

  INSERT INTO kapi.requests (folder_id, name, method, path, order_index) VALUES
    (v_folder_id, 'List active sessions',     'GET',  '/api/active-sessions',                                  0),
    (v_folder_id, 'Get session',              'GET',  '/api/sessions/{{session_id}}',                          1),
    (v_folder_id, 'Get session summary',      'GET',  '/api/sessions/{{session_id}}/summary',                  2),
    (v_folder_id, 'Most recent by nickname',  'GET',  '/api/sessions/most-recent-by-nickname/{{nickname}}',    3),
    (v_folder_id, 'Trigger session sync',     'POST', '/api/sessions/sync',                                    4);

  INSERT INTO kapi.requests (
    folder_id, name, method, path, query_params,
    pre_script_content, test_script_content, order_index
  ) VALUES (
    v_folder_id,
    'Backfill daily usage (bounded)',
    'POST',
    '/api/sessions/sync',
    '[{"key":"force","value":"true","enabled":true},{"key":"assistant","value":"claude-code","enabled":true}]'::jsonb,
    E'const rawDays = Number(env.usage_backfill_days);\nconst days = Number.isInteger(rawDays) && rawDays >= 1 ? rawDays : 30;\nconst since = new Date(Date.now() - days * 86400000).toISOString();\nconst separator = khef.request.url.includes("?") ? "&" : "?";\nkhef.request.url += separator + "modified_since=" + encodeURIComponent(since);\nkhef.log("Backfill cutoff", since, "(" + days + " days)");',
    E'const result = JSON.parse(khef.response.body);\nkhef.expect(khef.response.status === 200, "sync returned HTTP 200");\nkhef.expect(result.errors === 0, "sync completed without file errors");',
    5
  );

  INSERT INTO kapi.requests (
    folder_id, name, method, path, query_params,
    pre_script_content, test_script_content, order_index
  ) VALUES (
    v_folder_id,
    'Backfill Codex daily usage (bounded)',
    'POST',
    '/api/sessions/sync',
    '[{"key":"force","value":"true","enabled":true},{"key":"assistant","value":"codex-cli","enabled":true}]'::jsonb,
    E'const rawDays = Number(env.usage_backfill_days);\nconst days = Number.isInteger(rawDays) && rawDays >= 1 ? rawDays : 30;\nconst since = new Date(Date.now() - days * 86400000).toISOString();\nconst separator = khef.request.url.includes("?") ? "&" : "?";\nkhef.request.url += separator + "modified_since=" + encodeURIComponent(since);\nkhef.log("Backfill cutoff", since, "(" + days + " days)");',
    E'const result = JSON.parse(khef.response.body);\nkhef.expect(khef.response.status === 200, "sync returned HTTP 200");\nkhef.expect(result.errors === 0, "sync completed without file errors");',
    6
  );

  -- Full transcript refresh, including model/effort settings on unchanged files.
  -- No assistant/date filter: bypass the regular 20-file batch limit for both providers.
  INSERT INTO kapi.requests (
    folder_id, name, method, path, query_params, test_script_content, order_index
  ) VALUES (
    v_folder_id,
    'Backfill all sessions (full sync)',
    'POST',
    '/api/sessions/sync',
    '[{"key":"force","value":"true","enabled":true}]'::jsonb,
    E'const result = JSON.parse(khef.response.body);\nkhef.expect(khef.response.status === 200, "sync returned HTTP 200");\nkhef.expect(result.errors === 0, "sync completed without file errors");',
    7
  );
END $seed$;

-- ---------- Kdag ------------------------------------------------------------
DO $seed$
DECLARE
  v_coll_id uuid;
  v_folder_id  uuid;
BEGIN
  SELECT id INTO v_coll_id FROM kapi.collections WHERE handle = 'khef';

  INSERT INTO kapi.folders (collection_id, handle, name, description, base_url)
  VALUES (v_coll_id, 'khef-kdag', 'Khef · Kdag',
          'kdag pipeline jobs: list definitions, inspect/retry jobs, fire a new session_summary.', '{{host}}')
  ON CONFLICT (collection_id, handle) DO UPDATE SET
    name = EXCLUDED.name,
    description = EXCLUDED.description,
    base_url = EXCLUDED.base_url,
    updated_at = NOW()
  RETURNING id INTO v_folder_id;

  IF v_folder_id IS NULL THEN
    SELECT id INTO v_folder_id FROM kapi.folders
    WHERE collection_id = v_coll_id AND handle = 'khef-kdag';
  END IF;

  DELETE FROM kapi.requests WHERE folder_id = v_folder_id;

  INSERT INTO kapi.requests (folder_id, name, method, path, order_index) VALUES
    (v_folder_id, 'List job definitions', 'GET',  '/api/kdag/definitions',         0),
    (v_folder_id, 'List jobs',            'GET',  '/api/kdag/jobs',                1),
    (v_folder_id, 'Get job',              'GET',  '/api/kdag/job/{{job_id}}',      2),
    (v_folder_id, 'Retry / run job',      'POST', '/api/kdag/job/{{job_id}}/run',  4);

  INSERT INTO kapi.requests (folder_id, name, method, path,
                             body_type, body_content, body_language, order_index)
  VALUES (
    v_folder_id, 'Create job (session_summary)', 'POST', '/api/kdag/job',
    'raw',
    E'{\n  "job_type": "session_summary",\n  "ref_type": "session",\n  "ref_id": "{{session_id}}",\n  "mode": "full"\n}',
    'json',
    3
  );
END $seed$;

-- ---------- Memories --------------------------------------------------------
DO $seed$
DECLARE
  v_coll_id uuid;
  v_folder_id  uuid;
BEGIN
  SELECT id INTO v_coll_id FROM kapi.collections WHERE handle = 'khef';

  INSERT INTO kapi.folders (collection_id, handle, name, description, base_url)
  VALUES (v_coll_id, 'khef-memories', 'Khef · Memories',
          'Project + memory CRUD and full-text search.', '{{host}}')
  ON CONFLICT (collection_id, handle) DO UPDATE SET
    name = EXCLUDED.name,
    description = EXCLUDED.description,
    base_url = EXCLUDED.base_url,
    updated_at = NOW()
  RETURNING id INTO v_folder_id;

  IF v_folder_id IS NULL THEN
    SELECT id INTO v_folder_id FROM kapi.folders
    WHERE collection_id = v_coll_id AND handle = 'khef-memories';
  END IF;

  DELETE FROM kapi.requests WHERE folder_id = v_folder_id;

  INSERT INTO kapi.requests (folder_id, name, method, path, query_params, order_index) VALUES
    (v_folder_id, 'List projects',           'GET', '/api/projects',                              '[]'::jsonb, 0),
    (v_folder_id, 'List memories (project)', 'GET', '/api/projects/{{project_handle}}/memories',
        '[{"key":"limit","value":"20","enabled":true}]'::jsonb, 1),
    (v_folder_id, 'Get memory by id',        'GET', '/api/memories/{{memory_id}}',                '[]'::jsonb, 2),
    (v_folder_id, 'Search memories',         'GET', '/api/memories/search',
        '[{"key":"q","value":"{{q}}","enabled":true},{"key":"limit","value":"20","enabled":true}]'::jsonb, 3);
END $seed$;

-- ---------- Assistants ------------------------------------------------------
DO $seed$
DECLARE
  v_coll_id uuid;
  v_folder_id  uuid;
BEGIN
  SELECT id INTO v_coll_id FROM kapi.collections WHERE handle = 'khef';

  INSERT INTO kapi.folders (collection_id, handle, name, description, base_url)
  VALUES (v_coll_id, 'khef-assistants', 'Khef · Assistants',
          'Inspect registered assistants (claude-code, codex-cli) and their config files.', '{{host}}')
  ON CONFLICT (collection_id, handle) DO UPDATE SET
    name = EXCLUDED.name,
    description = EXCLUDED.description,
    base_url = EXCLUDED.base_url,
    updated_at = NOW()
  RETURNING id INTO v_folder_id;

  IF v_folder_id IS NULL THEN
    SELECT id INTO v_folder_id FROM kapi.folders
    WHERE collection_id = v_coll_id AND handle = 'khef-assistants';
  END IF;

  DELETE FROM kapi.requests WHERE folder_id = v_folder_id;

  INSERT INTO kapi.requests (folder_id, name, method, path, query_params, order_index) VALUES
    (v_folder_id, 'List assistants',                  'GET', '/api/assistants',                       '[]'::jsonb, 0),
    (v_folder_id, 'Get codex-cli assistant',          'GET', '/api/assistants/codex-cli',             '[]'::jsonb, 1),
    (v_folder_id, 'List global configs (codex-cli)',  'GET', '/api/assistants/codex-cli/configs',
        '[{"key":"scope","value":"global","enabled":true}]'::jsonb, 2),
    (v_folder_id, 'List global configs (claude-code)','GET', '/api/assistants/claude-code/configs',
        '[{"key":"scope","value":"global","enabled":true}]'::jsonb, 3);
END $seed$;

-- ---------- Notifications ---------------------------------------------------
DO $seed$
DECLARE
  v_coll_id uuid;
  v_folder_id  uuid;
BEGIN
  SELECT id INTO v_coll_id FROM kapi.collections WHERE handle = 'khef';

  INSERT INTO kapi.folders (collection_id, handle, name, description, base_url)
  VALUES (v_coll_id, 'khef-notifications', 'Khef · Notifications',
          'In-app notification feed.', '{{host}}')
  ON CONFLICT (collection_id, handle) DO UPDATE SET
    name = EXCLUDED.name,
    description = EXCLUDED.description,
    base_url = EXCLUDED.base_url,
    updated_at = NOW()
  RETURNING id INTO v_folder_id;

  IF v_folder_id IS NULL THEN
    SELECT id INTO v_folder_id FROM kapi.folders
    WHERE collection_id = v_coll_id AND handle = 'khef-notifications';
  END IF;

  DELETE FROM kapi.requests WHERE folder_id = v_folder_id;

  INSERT INTO kapi.requests (folder_id, name, method, path, order_index) VALUES
    (v_folder_id, 'List notifications',   'GET',  '/api/notifications',                              0),
    (v_folder_id, 'Dismiss notification', 'POST', '/api/notifications/{{notification_id}}/dismiss',  1);
END $seed$;
