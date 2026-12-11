import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { Client, type PoolClient } from 'pg';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import Fastify from 'fastify';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { TEST_DATABASE_URL } from '../setup';
import {
  registerUrlSources,
  indexUrlDocuments,
} from '../../src/services/url-mention-index';
const connection = vi.hoisted(() => ({ client: null as Client | null }));
vi.mock('../../src/db/client', async (original) => ({
  ...(await original<typeof import('../../src/db/client')>()),
  default: {
    query: (sql: string, params?: unknown[]) =>
      connection.client!.query(sql, params),
    connect: async () => ({
      query: (sql: string, params?: unknown[]) =>
        connection.client!.query(sql, params),
      release() {},
    }),
  },
}));
vi.mock('../../src/utils/hidden-projects', () => ({
  getHiddenProjectHandles: async () => ['hidden'],
}));
import { searchUrlMentions } from '../../src/services/url-mention-search';
vi.mock('../../src/services/kvec-service', () => ({
  getKvec: () => {
    throw new Error('URL lookup must not embed');
  },
}));
import unifiedSearch from '../../src/routes/unified-search';
import { externalUrlFilterCondition } from '../../src/utils/memory-search-sql';

const schema = `url_mentions_${randomUUID().replaceAll('-', '')}`;
const db = new Client({ connectionString: TEST_DATABASE_URL });
const other = new Client({ connectionString: TEST_DATABASE_URL });
const asPool = (client: Client) => client as unknown as PoolClient;
const url = 'https://tickets.test/ORG-2076';

describe('URL index lifecycle in an isolated PostgreSQL schema', () => {
  beforeAll(async () => {
    await db.connect();
    await other.connect();
    await db.query(`CREATE SCHEMA ${schema}; SET search_path TO ${schema};
      CREATE TABLE projects(id uuid PRIMARY KEY,handle text,display_name text);
      CREATE TABLE assistants(id uuid PRIMARY KEY,handle text);
      CREATE TABLE sessions(id text PRIMARY KEY,name text,project_id uuid,assistant_id uuid,updated_at timestamptz DEFAULT now());
      CREATE TABLE session_chunks(id uuid PRIMARY KEY,session_id text REFERENCES sessions(id) ON DELETE CASCADE,
        chunk_index integer,content text);
      CREATE TABLE memories(id uuid PRIMARY KEY,content text,title text,project_id uuid,updated_at timestamptz DEFAULT now());
      CREATE TABLE memory_chunks(id uuid PRIMARY KEY,memory_id uuid REFERENCES memories(id) ON DELETE CASCADE,
        chunk_index integer,content text);
      CREATE TABLE metadata(id uuid PRIMARY KEY,entity_type text,field text);
      CREATE TABLE memory_metadata(id uuid PRIMARY KEY,memory_id uuid REFERENCES memories(id) ON DELETE CASCADE,
        metadata_id uuid REFERENCES metadata(id) ON DELETE CASCADE,value text);
      INSERT INTO sessions(id) VALUES('one'),('two');`);
    connection.client = db;
    await other.query(`SET search_path TO ${schema}`);
    await db.query(
      readFileSync(
        resolve(
          __dirname,
          '../../db/migrate/migrations/20261210100000_url_mentions.sql',
        ),
        'utf8',
      ).split('-- DOWN')[0],
    );
    await db.query(
      readFileSync(
        resolve(
          __dirname,
          '../../db/migrate/migrations/20261210101000_url_projection_provenance.sql',
        ),
        'utf8',
      ).split('-- DOWN')[0],
    );
    await db.query(
      readFileSync(
        resolve(
          __dirname,
          '../../db/migrate/migrations/20261210102000_url_index_version.sql',
        ),
        'utf8',
      ).split('-- DOWN')[0],
    );
  });
  afterAll(async () => {
    await other.query('ROLLBACK');
    await db.query('ROLLBACK');
    await db.query(`DROP SCHEMA ${schema} CASCADE`);
    await Promise.all([db.end(), other.end()]);
  });
  async function drain() {
    await db.query('BEGIN');
    const complete = await registerUrlSources(asPool(db));
    await indexUrlDocuments(asPool(db));
    await db.query('COMMIT');
    return complete;
  }
  it('indexes repeated mentions once, invalidates edits immediately, and cascades reingest/deletion', async () => {
    const id = randomUUID();
    await db.query('INSERT INTO session_chunks VALUES($1,$2,0,$3)', [
      id,
      'one',
      `😀 ${url} [label](${url}) ${url}`,
    ]);
    await drain();
    await drain();
    expect(
      (
        await db.query(
          'SELECT * FROM url_occurrences WHERE document_id=$1 ORDER BY ordinal',
          [`session_chunk:${id}`],
        )
      ).rows,
    ).toMatchObject([
      { raw_ordinal: 0 },
      { raw_ordinal: 1 },
      { raw_ordinal: 2 },
    ]);
    await db.query('UPDATE session_chunks SET content=$2 WHERE id=$1', [
      id,
      url + '0',
    ]);
    expect(
      (
        await db.query('SELECT * FROM url_occurrences WHERE document_id=$1', [
          `session_chunk:${id}`,
        ])
      ).rows,
    ).toHaveLength(0);
    await drain();
    expect(
      (
        await db.query(
          'SELECT raw_url FROM url_occurrences WHERE document_id=$1',
          [`session_chunk:${id}`],
        )
      ).rows,
    ).toEqual([{ raw_url: url + '0' }]);
    await db.query('DELETE FROM session_chunks WHERE id=$1', [id]);
    expect(
      (
        await db.query('SELECT * FROM url_index_documents WHERE id=$1', [
          `session_chunk:${id}`,
        ])
      ).rows,
    ).toHaveLength(0);
  });
  it('reports incomplete registration when a historical row is locked and has no dirty document', async () => {
    const id = randomUUID();
    await db.query(
      'ALTER TABLE session_chunks DISABLE TRIGGER session_url_document',
    );
    await db.query('INSERT INTO session_chunks VALUES($1,$2,0,$3)', [
      id,
      'two',
      url,
    ]);
    await db.query(
      'ALTER TABLE session_chunks ENABLE TRIGGER session_url_document',
    );
    await db.query('UPDATE url_index_state SET registration_complete=false');
    await other.query('BEGIN');
    await other.query('SELECT id FROM session_chunks WHERE id=$1 FOR UPDATE', [
      id,
    ]);
    expect(await drain()).toBe(false);
    expect(
      (
        await db.query('SELECT * FROM url_index_documents WHERE id=$1', [
          `session_chunk:${id}`,
        ])
      ).rows,
    ).toHaveLength(0);
    expect(
      (await db.query('SELECT registration_complete FROM url_index_state'))
        .rows[0].registration_complete,
    ).toBe(false);
    await other.query('ROLLBACK');
    expect(await drain()).toBe(true);
  });
  it('keeps source metadata separate from body and handles definition eligibility changes', async () => {
    const memory = randomUUID(),
      field = randomUUID(),
      value = randomUUID();
    await db.query('INSERT INTO memories(id,content) VALUES($1,$2)', [
      memory,
      'body ' + url,
    ]);
    await db.query(
      "INSERT INTO metadata VALUES($1,'memory','external-source-url')",
      [field],
    );
    await db.query('INSERT INTO memory_metadata VALUES($1,$2,$3,$4)', [
      value,
      memory,
      field,
      url,
    ]);
    await drain();
    expect(
      (
        await db.query(
          `SELECT d.kind FROM url_occurrences o JOIN url_index_documents d ON d.id=o.document_id
      WHERE d.memory_id=$1 OR d.memory_metadata_id=$2 ORDER BY d.kind`,
          [memory, value],
        )
      ).rows,
    ).toEqual([{ kind: 'memory_body' }, { kind: 'memory_source' }]);
    await db.query("UPDATE metadata SET field='other-field' WHERE id=$1", [
      field,
    ]);
    expect(
      (
        await db.query(
          'SELECT * FROM url_index_documents WHERE memory_metadata_id=$1',
          [value],
        )
      ).rows,
    ).toHaveLength(0);
    await db.query(
      "UPDATE metadata SET field='external-source-url' WHERE id=$1",
      [field],
    );
    await drain();
    expect(
      (
        await db.query('SELECT * FROM url_occurrences WHERE document_id=$1', [
          `memory_source:${value}`,
        ])
      ).rows,
    ).toHaveLength(1);
    await db.query('DELETE FROM memories WHERE id=$1', [memory]);
    expect(
      (
        await db.query('SELECT * FROM url_occurrences WHERE document_id=$1', [
          `memory_source:${value}`,
        ])
      ).rows,
    ).toHaveLength(0);
  });
  it('allows a source writer to invalidate an older locked worker revision without deadlock', async () => {
    const id = randomUUID();
    await db.query('INSERT INTO session_chunks VALUES($1,$2,0,$3)', [
      id,
      'one',
      url,
    ]);
    await db.query('BEGIN');
    await indexUrlDocuments(asPool(db));
    await other.query('BEGIN');
    const writer = other.query(
      'UPDATE session_chunks SET content=$2 WHERE id=$1',
      [id, url + '/new'],
    );
    await db.query('COMMIT');
    await writer;
    await other.query('COMMIT');
    expect(
      (
        await db.query('SELECT * FROM url_occurrences WHERE document_id=$1', [
          `session_chunk:${id}`,
        ])
      ).rows,
    ).toHaveLength(0);
    await drain();
    expect(
      (
        await db.query(
          'SELECT raw_url FROM url_occurrences WHERE document_id=$1',
          [`session_chunk:${id}`],
        )
      ).rows,
    ).toEqual([{ raw_url: url + '/new' }]);
  });
  it('groups physical sessions, retains all four exact mentions and filters before counting/pagination', async () => {
    await db.query('DELETE FROM session_chunks');
    const project = randomUUID(),
      hidden = randomUUID();
    await db.query(
      "INSERT INTO projects VALUES($1,'visible','Visible'),($2,'hidden','Hidden')",
      [project, hidden],
    );
    await db.query('UPDATE sessions SET project_id=$1', [project]);
    await db.query(
      "INSERT INTO sessions(id,project_id) VALUES('longer',$1),('secret',$2)",
      [project, hidden],
    );
    for (const [session, text] of [
      ['one', `${url} [label](${url}) ${url}`],
      ['two', url],
      ['longer', url + '0'],
      ['secret', url],
    ]) {
      await db.query('INSERT INTO session_chunks VALUES($1,$2,0,$3)', [
        randomUUID(),
        session,
        text,
      ]);
    }
    const options = { backends: new Set(['sessions']), limit: 20, offset: 0 };
    const result = await searchUrlMentions(url, options);
    expect(result.sessions).toHaveLength(2);
    expect(result.meta.totals.sessions).toBe(2);
    expect(result.sessions.flatMap((row: any) => row.mentions)).toHaveLength(4);
    expect(result.meta.indexing_pending).toBe(false);
    const first = await searchUrlMentions(url, { ...options, limit: 1 });
    const second = await searchUrlMentions(url, {
      ...options,
      limit: 1,
      offset: 1,
    });
    expect((first.sessions[0] as any).id).not.toBe(
      (second.sessions[0] as any).id,
    );
    expect(
      (await searchUrlMentions(url, { ...options, project: 'missing' })).meta
        .totals.sessions,
    ).toBe(0);
    expect(
      (await searchUrlMentions(url, { ...options, excludeSessionId: 'one' }))
        .meta.totals.sessions,
    ).toBe(1);
    expect(
      (await searchUrlMentions(url, { ...options, projectIds: [hidden] })).meta
        .totals.sessions,
    ).toBe(0);
    expect(
      (
        await searchUrlMentions(url, {
          ...options,
          backends: new Set(['memories']),
        })
      ).sessions,
    ).toHaveLength(0);
  });
  it('uses complete bodies for mirrored chunks but preserves genuinely chunk-only evidence', async () => {
    const id = randomUUID();
    const body = 'prefix ' + url + '0 suffix';
    await db.query('INSERT INTO memories(id,content) VALUES($1,$2)', [
      id,
      body,
    ]);
    await db.query(
      'INSERT INTO memory_chunks VALUES($1,$2,0,$3),($4,$2,1,$5)',
      [
        randomUUID(),
        id,
        'prefix ' + url,
        randomUUID(),
        'chunk only https://other.test/unique',
      ],
    );
    await drain();
    const result = await searchUrlMentions(url + '0', {
      backends: new Set(['memories']),
      limit: 10,
      offset: 0,
    });
    expect((result.memories[0] as any).mentions).toHaveLength(1);
    expect(
      (
        await searchUrlMentions(url, {
          backends: new Set(['memories']),
          limit: 10,
          offset: 0,
        })
      ).memories,
    ).toHaveLength(0);
    expect(
      (
        await searchUrlMentions('https://other.test/unique', {
          backends: new Set(['memories']),
          limit: 10,
          offset: 0,
        })
      ).memories,
    ).toHaveLength(1);
    await db.query('UPDATE memories SET content=$2 WHERE id=$1', [
      id,
      'Edited body without the old link',
    ]);
    await drain();
    expect(
      (
        await searchUrlMentions(url, {
          backends: new Set(['memories']),
          limit: 10,
          offset: 0,
        })
      ).memories,
    ).toHaveLength(0);
    expect(
      (
        await searchUrlMentions(url + '0', {
          backends: new Set(['memories']),
          limit: 10,
          offset: 0,
        })
      ).memories,
    ).toHaveLength(0);
    await db.query(
      "UPDATE memory_chunks SET content='new chunk-only https://changed.test/page' WHERE memory_id=$1 AND chunk_index=0",
      [id],
    );
    await drain();
    expect(
      (
        await searchUrlMentions('https://changed.test/page', {
          backends: new Set(['memories']),
          limit: 10,
          offset: 0,
        })
      ).memories,
    ).toHaveLength(1);
  });
  it('places exact Google URL owners before newer equivalent variants before pagination', async () => {
    const exact =
      'https://docs.google.com/document/d/unique_doc/edit?usp=sharing';
    const variant = 'https://docs.google.com/document/d/unique_doc/view';
    await db.query(
      "UPDATE sessions SET updated_at=CASE id WHEN 'one' THEN '2020-01-01'::timestamptz ELSE now() END",
    );
    for (const [session, text] of [
      ['one', exact],
      ['two', variant],
    ]) {
      await db.query('INSERT INTO session_chunks VALUES($1,$2,1,$3)', [
        randomUUID(),
        session,
        text,
      ]);
    }
    const result = await searchUrlMentions(exact, {
      backends: new Set(['sessions']),
      limit: 1,
      offset: 0,
    });
    expect((result.sessions[0] as any).id).toBe('one');
    expect(result.meta.totals.sessions).toBe(2);
  });
  it('answers the real unified route offline with requested backends and rejects invalid paging', async () => {
    const app = Fastify();
    app.register(unifiedSearch, { prefix: '/api/search' });
    try {
      const response = await app.inject({
        url: `/api/search?q=${encodeURIComponent(url)}&backends=sessions`,
      });
      expect(response.statusCode, response.body).toBe(200);
      expect(response.json().meta.mode).toBe('url');
      expect(response.json().memories).toEqual([]);
      expect(response.json().sessions).toHaveLength(2);
      expect(
        (
          await app.inject({
            url: `/api/search?q=${encodeURIComponent(url)}&offset=-1`,
          })
        ).statusCode,
      ).toBe(400);
    } finally {
      await app.close();
    }
  });
  it('bounds repeated-link payloads independently of a large source body and skips clean registration scans', async () => {
    const largeUrl = 'https://large.test/repeated';
    const id = randomUUID();
    await db.query('INSERT INTO session_chunks VALUES($1,$2,2,$3)', [
      id,
      'one',
      'x'.repeat(1_000_000) + ' ' + Array(500).fill(largeUrl).join(' '),
    ]);
    const result = await searchUrlMentions(largeUrl, {
      backends: new Set(['sessions']),
      limit: 1,
      offset: 0,
    });
    expect((result.sessions[0] as any).mentions).toHaveLength(500);
    expect(JSON.stringify(result).length).toBeLessThan(600_000);
    const spy = vi.spyOn(db, 'query');
    try {
      await searchUrlMentions(largeUrl, {
        backends: new Set(['sessions']),
        limit: 1,
        offset: 0,
      });
      expect(
        spy.mock.calls.some(
          ([sql]) => typeof sql === 'string' && sql.includes('FOR KEY SHARE'),
        ),
      ).toBe(false);
    } finally {
      spy.mockRestore();
    }
  });
  it('labels source-only, body-only and both while the existing external_url filter stays metadata-only', async () => {
    const evidenceUrl = 'https://evidence.test/exact';
    const field = randomUUID();
    await db.query(
      "INSERT INTO metadata VALUES($1,'memory','external-source-url')",
      [field],
    );
    const ids: string[] = [];
    for (const kind of ['source', 'body', 'both']) {
      const id = randomUUID();
      ids.push(id);
      await db.query(
        'INSERT INTO memories(id,title,content) VALUES($1,$2,$3)',
        [id, kind, kind === 'source' ? 'no body link' : evidenceUrl],
      );
      if (kind !== 'body')
        await db.query('INSERT INTO memory_metadata VALUES($1,$2,$3,$4)', [
          randomUUID(),
          id,
          field,
          evidenceUrl,
        ]);
    }
    const result = await searchUrlMentions(evidenceUrl, {
      backends: new Set(['memories']),
      limit: 10,
      offset: 0,
    });
    const rows = result.memories as any[];
    expect(rows.find((row) => row.title === 'source').evidence).toEqual([
      'Source of memory',
    ]);
    expect(rows.find((row) => row.title === 'body').evidence).toEqual([
      'Mentioned in memory',
    ]);
    expect(rows.find((row) => row.title === 'both').evidence.sort()).toEqual([
      'Mentioned in memory',
      'Source of memory',
    ]);
    expect(
      (
        await db.query(
          `SELECT m.id FROM memories m WHERE ${externalUrlFilterCondition(1)} ORDER BY m.title`,
          [evidenceUrl],
        )
      ).rows,
    ).toEqual([{ id: ids[2] }, { id: ids[0] }]);
  });
  it('does not promote a projection when its parent changes before the first drain or historical registration', async () => {
    for (const historical of [false, true]) {
      const memory = randomUUID(),
        chunk = randomUUID();
      const oldUrl = `https://before-drain.test/${historical}`;
      await db.query('INSERT INTO memories(id,content) VALUES($1,$2)', [
        memory,
        'prefix ' + oldUrl,
      ]);
      if (historical)
        await db.query('ALTER TABLE memory_chunks DISABLE TRIGGER USER');
      await db.query('INSERT INTO memory_chunks VALUES($1,$2,0,$3)', [
        chunk,
        memory,
        oldUrl,
      ]);
      if (historical)
        await db.query('ALTER TABLE memory_chunks ENABLE TRIGGER USER');
      await db.query('UPDATE memories SET content=$2 WHERE id=$1', [
        memory,
        'Replacement body without the old URL',
      ]);
      await drain();
      expect(
        (
          await searchUrlMentions(oldUrl, {
            backends: new Set(['memories']),
            limit: 10,
            offset: 0,
          })
        ).memories,
      ).toHaveLength(0);
      expect(
        (
          await db.query(
            'SELECT is_projection FROM url_index_documents WHERE memory_chunk_id=$1',
            [chunk],
          )
        ).rows,
      ).toEqual([{ is_projection: true }]);
    }
  });
  it('keeps an old worker checkpoint pending and repairs the missing index format before publishing', async () => {
    const chunk = randomUUID();
    const target = 'https://version.test/checkpoint';
    await db.query('INSERT INTO session_chunks VALUES($1,$2,4,$3)', [
      chunk,
      'one',
      target,
    ]);
    // Emulate the running older worker: it marks revision clean without the
    // current SHA revision/provenance format or version marker.
    await db.query(
      'UPDATE url_index_documents SET indexed_revision=revision WHERE session_chunk_id=$1',
      [chunk],
    );
    await other.query('BEGIN');
    await other.query('SELECT pg_advisory_xact_lock(740216,1)');
    const pending = await searchUrlMentions(target, {
      backends: new Set(['sessions']),
      limit: 10,
      offset: 0,
    });
    expect(pending.meta.indexing_pending).toBe(true);
    expect(pending.sessions).toHaveLength(0);
    await other.query('ROLLBACK');
    const repaired = await searchUrlMentions(target, {
      backends: new Set(['sessions']),
      limit: 10,
      offset: 0,
    });
    expect((repaired.sessions[0] as any).mentions[0].href).toMatch(
      /mention_revision=[0-9a-f]{64}/,
    );
    expect(repaired.meta.indexing_pending).toBe(false);
  });
  it('drains historical registration from the standalone CLI and a second backfill is idempotent', async () => {
    const id = randomUUID();
    await db.query(
      'ALTER TABLE session_chunks DISABLE TRIGGER session_url_document',
    );
    await db.query('INSERT INTO session_chunks VALUES($1,$2,3,$3)', [
      id,
      'one',
      'https://historical.test/backfill',
    ]);
    await db.query(
      'ALTER TABLE session_chunks ENABLE TRIGGER session_url_document',
    );
    await db.query('UPDATE url_index_state SET registration_complete=false');
    const connectionUrl = new URL(TEST_DATABASE_URL);
    connectionUrl.searchParams.set('options', `-c search_path=${schema}`);
    const run = async () => {
      const { stdout } = await promisify(execFile)(
        process.execPath,
        ['--import', 'tsx', 'scripts/backfill-url-mentions.ts'],
        {
          cwd: resolve(__dirname, '../..'),
          env: { ...process.env, DATABASE_URL: connectionUrl.href },
          timeout: 15000,
        },
      );
      return JSON.parse(stdout.trim().split('\n').at(-1)!);
    };
    expect(await run()).toMatchObject({
      registration_complete: true,
      indexed: 1,
    });
    expect(await run()).toMatchObject({
      registration_complete: true,
      indexed: 0,
    });
    expect(
      (
        await db.query(
          'SELECT raw_url FROM url_occurrences WHERE document_id=$1',
          [`session_chunk:${id}`],
        )
      ).rows,
    ).toEqual([{ raw_url: 'https://historical.test/backfill' }]);
  });
});
