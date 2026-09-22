import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { Client } from 'pg';
import { readFileSync } from 'fs';
import { join } from 'path';
import { TEST_DATABASE_URL } from '../setup';

// Exercises the non-empty orphan path of 20260905032733_reconstruct_orphan_sessions_and_add_fks.
//
// The migration is already applied to the test DB by setupTestDb(), and the test DB has no
// orphans -- so a plain migrate run exercises NOTHING here. Every assertion in that migration
// would pass vacuously. This suite rolls the migration back, seeds the four orphan shapes that
// exist on dev, replays UP, and asserts the outcome.
//
// Shapes covered: an ordinary single-path orphan, a duplicate old/current-dir orphan (which
// must collapse to ONE session on the canonical dir), an agent-shaped id, and a legacy-only
// orphan whose dir must be canonicalized onto the khef family.

const MIGRATION = join(
  __dirname, '../../db/migrate/migrations',
  '20260905032733_reconstruct_orphan_sessions_and_add_fks.sql'
);

// Two later migrations changed the schema this one was written against: 20260905140814
// renamed sessions.session_id -> sessions.id, and 20260905152210 dropped db_id from the
// session_search_details view. The migration under test guards on the OLD column being
// present, deliberately, so it cannot silently run against a schema it predates.
//
// A historical migration must be exercised in its own schema, so this suite unwinds the
// later ones in reverse chronological order and reapplies them in forward order:
//
//   DOWN: alias-retirement -> rename -> [reconstruction test runs] -> UP: rename -> alias
//
// Order matters in both directions. Replaying the rename while the alias migration has
// already reshaped the view fails the rename's own view assertion -- which is correct
// behaviour, not something to weaken the applied migration for.
const RENAME = join(
  __dirname, '../../db/migrate/migrations',
  '20260905140814_rename_sessions_session_id_to_id.sql'
);
const ALIAS = join(
  __dirname, '../../db/migrate/migrations',
  '20260905152210_retire_session_search_details_db_id.sql'
);

const PLACEHOLDER_PREFIX = '/dev/null/khef-placeholder/';

function parseMigration(file: string = MIGRATION): { up: string; down: string } {
  const content = readFileSync(file, 'utf-8');
  const parts = content.split(/^--\s*DOWN\s*$/m);
  expect(parts.length).toBe(2);
  const upMatch = parts[0].match(/^--\s*UP\s*$/m);
  const up = upMatch?.index !== undefined
    ? parts[0].substring(upMatch.index + upMatch[0].length)
    : parts[0];
  return { up: up.trim(), down: parts[1].trim() };
}

const DUP = 'mig-dup-0000-0000-0000-000000000001';   // two dirs: khef + legacy mem-zen
const SOLO = 'mig-solo-0000-0000-0000-00000000002';  // legacy-only, must canonicalize
const PLAIN = 'mig-plain-0000-0000-0000-00000000003'; // non-khef dir, keeps its own
const AGENT = 'agent-mig9f01';                        // agent-shaped subagent transcript
const ANCHOR = 'mig-anchor-0000-0000-0000-0000000004'; // real session providing project_id
const UIDIR = 'mig-uidir-0000-0000-0000-00000000005';  // dead -khef-ui dir, must fold to khef

describe('migration: reconstruct orphan sessions and add FKs', () => {
  let client: Client;
  let up: string;
  let down: string;
  let rename: { up: string; down: string };
  let alias: { up: string; down: string };
  let assistantId: string;
  let projectId: string;

  beforeAll(async () => {
    ({ up, down } = parseMigration());
    rename = parseMigration(RENAME);
    alias = parseMigration(ALIAS);
    client = new Client({ connectionString: TEST_DATABASE_URL });
    await client.connect();
    // Unwind newest first: the alias retirement sits on top of the rename.
    await client.query(alias.down);
    await client.query(rename.down);
    const a = await client.query<{ id: string }>(
      `SELECT id FROM assistants WHERE handle = 'claude-code' LIMIT 1`
    );
    assistantId = a.rows[0].id;
    const p = await client.query<{ id: string }>(`SELECT id FROM projects LIMIT 1`);
    projectId = p.rows[0].id;
  });

  afterAll(async () => {
    await cleanup();
    // Leave the DB in the migrated state the rest of the suite expects: the reconstruction
    // migration applied, then the rename re-applied on top of it.
    //
    // The rename restore is deliberately NOT swallowed. If it fails, every later suite runs
    // against a schema that disagrees with schema_migrations -- which is exactly what happened
    // once, and the silent catch meant the only symptom was dozens of unrelated files failing
    // with 'column id does not exist'. Fail loudly here instead.
    await client.query(down).catch(() => {});
    await client.query(up).catch(() => {});
    // Reapply in forward chronological order. Neither restore is swallowed: a silent failure
    // here leaves every later suite running against a schema that disagrees with
    // schema_migrations, which once surfaced only as dozens of unrelated files failing.
    await client.query(rename.up);
    await client.query(alias.up);
    await client.end();
  });

  async function cleanup() {
    await client.query(`ALTER TABLE session_embeddings DROP CONSTRAINT IF EXISTS session_embeddings_session_id_fkey`);
    await client.query(`ALTER TABLE session_team_members DROP CONSTRAINT IF EXISTS session_team_members_session_id_fkey`);
    await client.query(`DELETE FROM session_embeddings WHERE session_id = ANY($1::text[])`, [[DUP, SOLO, PLAIN, AGENT, UIDIR]]);
    await client.query(`DELETE FROM sessions WHERE file_path LIKE $1`, [`${PLACEHOLDER_PREFIX}%`]);
    await client.query(`DELETE FROM sessions WHERE session_id = $1`, [ANCHOR]);
  }

  beforeEach(async () => {
    await cleanup();
    // A REAL session on the canonical khef dir. Without it the test DB has no session to
    // resolve project_id from, the majority-vote subquery legitimately yields NULL, and the
    // project_id assertions below would pass no matter what the migration does.
    await client.query(
      `INSERT INTO sessions (session_id, assistant_id, file_path, project_dir, project_id, status, started_at)
       VALUES ($1, $2, '/tmp/mig-anchor.jsonl', '-Users-roger-projects-khef', $3, 'inactive', NOW())`,
      [ANCHOR, assistantId, projectId]
    );
    // Seed the orphan shapes. The legacy copy of DUP is embedded LATER than the khef copy,
    // mirroring dev -- so a most-recent tiebreak would pick the wrong (legacy) dir.
    await client.query(
      `INSERT INTO session_embeddings (assistant_handle, project_dir, session_id, file_size, chunk_count, embedded_at)
       VALUES ('claude-code','-Users-roger-projects-khef',    $1, 2387540, 14, '2026-02-05T23:51:04Z'),
              ('claude-code','-Users-roger-projects-mem-zen', $1, 2387540, 14, '2026-02-07T04:37:36Z'),
              ('claude-code','-Users-roger-projects-dev-mem', $2, 1000, 3, '2026-02-06T00:00:00Z'),
              ('claude-code','-Users-roger-Media-Voice',      $3, 800,  2, '2026-02-06T00:00:00Z'),
              ('claude-code','-Users-roger-projects-bash-utils', $4, 500, 1, '2026-02-06T00:00:00Z'),
              ('claude-code','-Users-roger-projects-khef-ui', $5, 600, 2, '2026-02-06T00:00:00Z')`,
      [DUP, SOLO, PLAIN, AGENT, UIDIR]
    );
  });

  it('creates exactly one placeholder per distinct orphan id', async () => {
    await client.query(up);
    const r = await client.query<{ session_id: string }>(
      `SELECT session_id FROM sessions WHERE file_path LIKE $1 ORDER BY session_id`,
      [`${PLACEHOLDER_PREFIX}%`]
    );
    // 6 embedding rows, 5 distinct ids -> 5 placeholders (the duplicate pair collapses).
    expect(r.rows.map(x => x.session_id).sort()).toEqual([DUP, SOLO, PLAIN, AGENT, UIDIR].sort());
  });

  it('preserves every vector record', async () => {
    const before = await client.query<{ n: string }>(`SELECT count(*) AS n FROM session_embeddings`);
    await client.query(up);
    const after = await client.query<{ n: string }>(`SELECT count(*) AS n FROM session_embeddings`);
    expect(after.rows[0].n).toBe(before.rows[0].n);

    // Both copies of the duplicated id survive -- collapsing is a SESSION-level operation.
    const dup = await client.query<{ n: string }>(
      `SELECT count(*) AS n FROM session_embeddings WHERE session_id = $1`, [DUP]
    );
    expect(dup.rows[0].n).toBe('2');
  });

  it('canonicalizes legacy khef-family dirs and resolves project_id', async () => {
    await client.query(up);
    const r = await client.query<{ session_id: string; project_dir: string; project_id: string | null }>(
      `SELECT session_id, project_dir, project_id FROM sessions WHERE file_path LIKE $1`,
      [`${PLACEHOLDER_PREFIX}%`]
    );
    const by = Object.fromEntries(r.rows.map(x => [x.session_id, x]));

    // Duplicate pair collapsed onto the khef dir, not the newer legacy one.
    expect(by[DUP].project_dir).toBe('-Users-roger-projects-khef');
    // Legacy-only dir folded onto the khef family rather than stranded on a dead path.
    expect(by[SOLO].project_dir).toBe('-Users-roger-projects-khef');
    // -khef-ui is itself a dead dir with no project, so it folds onto khef too rather than
    // leaving placeholders stranded with a NULL project_id.
    expect(by[UIDIR].project_dir).toBe('-Users-roger-projects-khef');
    expect(by[UIDIR].project_id).toBe(projectId);
    // Non-khef dirs keep their own value.
    expect(by[PLAIN].project_dir).toBe('-Users-roger-Media-Voice');
    expect(by[AGENT].project_dir).toBe('-Users-roger-projects-bash-utils');

    // project_id resolves from the CANONICAL dir, so khef-family placeholders are reachable
    // from project-filtered session APIs instead of stranded with a NULL project.
    expect(by[DUP].project_id).toBe(projectId);
    // The legacy-only orphan inherits the SAME project as the canonical dir it folded onto.
    expect(by[SOLO].project_id).toBe(projectId);

    // A dir with no session association stays NULL rather than borrowing an unrelated project.
    expect(by[PLAIN].project_id).toBeNull();

    // No placeholder is left on a legacy alias.
    const stranded = await client.query<{ n: string }>(
      `SELECT count(*) AS n FROM sessions
        WHERE file_path LIKE $1
          AND project_dir IN ('-Users-roger-projects-mem-zen','-Users-roger-projects-mem-zen-ui',
                              '-Users-roger-projects-dev-mem','-Users-roger-projects-dev-mem-ui')`,
      [`${PLACEHOLDER_PREFIX}%`]
    );
    expect(stranded.rows[0].n).toBe('0');
  });

  it('marks placeholders inactive with a synthetic non-scanned path', async () => {
    await client.query(up);
    const r = await client.query<{ status: string; file_path: string; summary: string }>(
      `SELECT status, file_path, summary FROM sessions WHERE session_id = $1`, [SOLO]
    );
    expect(r.rows[0].status).toBe('inactive');
    expect(r.rows[0].file_path.startsWith(PLACEHOLDER_PREFIX)).toBe(true);
    expect(r.rows[0].summary).toContain('Placeholder row reconstructed');
  });

  it('installs both foreign keys with ON DELETE CASCADE', async () => {
    await client.query(up);
    const r = await client.query<{ conname: string; def: string }>(
      `SELECT conname, pg_get_constraintdef(oid) AS def FROM pg_constraint
        WHERE conname IN ('session_embeddings_session_id_fkey','session_team_members_session_id_fkey')
        ORDER BY conname`
    );
    expect(r.rows).toHaveLength(2);
    for (const row of r.rows) expect(row.def).toContain('ON DELETE CASCADE');
  });

  it('cascades embedding deletes when a session is removed', async () => {
    await client.query(up);
    await client.query(`DELETE FROM sessions WHERE session_id = $1`, [SOLO]);
    const r = await client.query<{ n: string }>(
      `SELECT count(*) AS n FROM session_embeddings WHERE session_id = $1`, [SOLO]
    );
    expect(r.rows[0].n).toBe('0');
  });

  it('aborts rather than installing a FK over an unresolved reference', async () => {
    // An orphan the migration cannot resolve: its assistant_handle matches no assistants row,
    // so no placeholder is created for it and the reference stays dangling.
    await client.query(
      `INSERT INTO session_embeddings (assistant_handle, project_dir, session_id, file_size, chunk_count)
       VALUES ('no-such-assistant','-x-','mig-unresolvable-0000-0000-0001',1,1)`
    );
    await expect(client.query(up)).rejects.toThrow(/unresolved session references|placeholder parity/i);
    await client.query('ROLLBACK').catch(() => {});
    await client.query(`DELETE FROM session_embeddings WHERE session_id = 'mig-unresolvable-0000-0000-0001'`);
  });

  it('DOWN removes placeholders and FKs while preserving vector records', async () => {
    await client.query(up);
    const mid = await client.query<{ n: string }>(`SELECT count(*) AS n FROM session_embeddings`);

    await client.query(down);

    const placeholders = await client.query<{ n: string }>(
      `SELECT count(*) AS n FROM sessions WHERE file_path LIKE $1`, [`${PLACEHOLDER_PREFIX}%`]
    );
    expect(placeholders.rows[0].n).toBe('0');

    const fks = await client.query<{ n: string }>(
      `SELECT count(*) AS n FROM pg_constraint
        WHERE conname IN ('session_embeddings_session_id_fkey','session_team_members_session_id_fkey')`
    );
    expect(fks.rows[0].n).toBe('0');

    // The vector records return to the orphaned state UP found them in -- none lost.
    const after = await client.query<{ n: string }>(`SELECT count(*) AS n FROM session_embeddings`);
    expect(after.rows[0].n).toBe(mid.rows[0].n);
  });
});
