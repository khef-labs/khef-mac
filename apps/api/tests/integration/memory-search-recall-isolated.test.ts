import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import Fastify, { FastifyInstance } from 'fastify';
import { Client } from 'pg';
import { randomUUID } from 'crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'fs';
import { resolve } from 'path';
import { evaluateMemorySearch } from '../helpers/memory-search-golden';
import { TEST_DATABASE_URL } from '../setup';

const db = vi.hoisted(() => ({ client: null as Client | null,
  conceptStatement: null as { sql: string; params?: unknown[] } | null,
  strictStatement: null as { sql: string; params?: unknown[] } | null }));
const semantic = vi.hoisted(() => ({ failure: 'embedding-refusal', ids: [] as string[], calls: 0, vectorCalls: 0 }));
vi.mock('../../src/db/client', async original => ({
  ...await original<typeof import('../../src/db/client')>(),
  query: async (sql: string, params?: unknown[]) => {
    if (!db.conceptStatement && sql.includes('concept_candidates')) {
      db.conceptStatement = { sql, params: structuredClone(params) };
    }
    if (!db.strictStatement && sql.includes('matching_memories') && !sql.includes('concept_candidates')) {
      db.strictStatement = { sql, params: structuredClone(params) };
    }
    return (await db.client!.query(sql, params)).rows;
  },
  querySingle: async (sql: string, params?: unknown[]) => (await db.client!.query(sql, params)).rows[0] ?? null,
  default: { query: (sql: string, params?: unknown[]) => db.client!.query(sql, params) },
}));
vi.mock('../../src/utils/hidden-projects', () => ({ getHiddenProjectHandles: async () => ['hidden'] }));
vi.mock('../../src/services/kvec-service', () => {
  const embed = async () => {
    semantic.calls++;
    if (semantic.failure === 'embedding-timeout') return new Promise<number[][]>(() => {});
    if (semantic.failure === 'embedding-refusal') throw Object.assign(new Error('fixture offline'), { code: 'ECONNREFUSED' });
    return [[1, 0]];
  };
  const index = async () => {
    if (semantic.failure === 'index-timeout') return new Promise<any[]>(() => {});
    if (semantic.failure === 'index-refusal') throw Object.assign(new Error('fixture index offline'), { code: 'ECONNRESET' });
    return semantic.ids.map((memory_id, index) => ({ score: 0.9 / (index + 1) ** 2, metadata: { memory_id } }));
  };
  const vectorOnly = async () => {
    semantic.vectorCalls++;
    if (semantic.failure === 'index-timeout') return new Promise<any>(() => {});
    throw new Error('vector-only retrieval should have been skipped');
  };
  return {
    getKvec: () => ({ getEmbedder: () => ({ embed }) }),
    getMemoriesCollection: async () => {
      if (semantic.failure === 'collection-timeout') return new Promise<any>(() => {});
      return { embed, query: async () => { await embed(); return index(); }, queryWithEmbedding: index };
    },
    getSourceCollection: vectorOnly, getCommitsCollection: vectorOnly,
    getOrCreateDocsCollection: vectorOnly, getSessionsCollection: vectorOnly,
  };
});

import memoryRoutes from '../../src/routes/memories';
import projectMemoryRoutes from '../../src/routes/project-memories';
import unifiedSearch from '../../src/routes/unified-search';
import { hybridMemorySearch, SemanticUnavailableError } from '../../src/services/hybrid-memory-search';

const schema = `recall_${randomUUID().replaceAll('-', '')}`;
const project = randomUUID();
const type = randomUUID();
const status = randomUUID();
const baseline = process.env.KHEF_SEARCH_BASELINE === '1';
const samples = [
  { q: 'PDOA SSRF private address', target: 'pdoa-outbound-check', title: 'PDOA outbound URL validation',
    content: 'PDOA checks internal IPs and rejects redirects that fail the public IP guard.' },
  { q: 'Quenby OAuth token expiry', target: 'quenby-renewal', title: 'Quenby credential renewal',
    content: 'Quenby checks authorization credentials for expiration before refreshing the bearer value.' },
];
const measurements: unknown[] = [];
const seedIds = new Map<string, string>();
const previousDeadline = process.env.KHEF_SEMANTIC_DEADLINE_MS;

describe('offline memory recall with isolated PostgreSQL fixtures', () => {
  let app: FastifyInstance;
  beforeAll(async () => {
    process.env.KHEF_SEMANTIC_DEADLINE_MS = '25';
    db.client = new Client({ connectionString: TEST_DATABASE_URL });
    await db.client.connect();
    await db.client.query(`CREATE SCHEMA ${schema}; SET search_path TO ${schema};
      CREATE TABLE projects(id uuid PRIMARY KEY, handle text, name text, display_name text);
      CREATE TABLE memory_types(id uuid PRIMARY KEY, name text, parent_id uuid, is_parent_type boolean DEFAULT false);
      CREATE TABLE memory_type_statuses(id uuid PRIMARY KEY, memory_type_id uuid, status_value text);
      CREATE TABLE memories(id uuid PRIMARY KEY, project_id uuid, handle text, title text, content text,
        memory_type_id uuid, status_id uuid, status_updated_at timestamptz DEFAULT now(),
        created_at timestamptz DEFAULT now(), updated_at timestamptz DEFAULT now(),
        content_tsv tsvector GENERATED ALWAYS AS (to_tsvector('english',coalesce(content,''))) STORED);
      CREATE INDEX ON memories USING gin(content_tsv);
      CREATE TABLE memory_chunks(memory_id uuid, content text,
        content_tsv tsvector GENERATED ALWAYS AS (to_tsvector('english',coalesce(content,''))) STORED);
      CREATE INDEX ON memory_chunks USING gin(content_tsv);
      CREATE INDEX ON memory_chunks(memory_id);
      CREATE TABLE metadata(id uuid PRIMARY KEY, entity_type text, field text);
      CREATE TABLE memory_metadata(memory_id uuid, metadata_id uuid, value text);
      CREATE TABLE tags(id uuid PRIMARY KEY, name text);
      CREATE TABLE memory_tags(memory_id uuid, tag_id uuid);
      CREATE INDEX ON memory_tags(memory_id);
      CREATE TABLE assistants(id uuid PRIMARY KEY, handle text);
      CREATE TABLE sessions(id text PRIMARY KEY, name text, summary text, assistant_id uuid, project_id uuid);
      CREATE TABLE session_chunks(session_id text, chunk_index int, content text);
    `);
    const migration = readFileSync(resolve(__dirname,
      '../../db/migrate/migrations/20261209160000_index_memory_recall_anchors.sql'), 'utf8').split('-- DOWN')[0];
    await db.client.query(migration);
    await db.client.query("INSERT INTO projects VALUES($1,'recall','Recall','Recall')", [project]);
    await db.client.query("INSERT INTO memory_types(id,name) VALUES($1,'assistant-note')", [type]);
    await db.client.query("INSERT INTO memory_type_statuses VALUES($1,$2,'transient')", [status, type]);
    for (const sample of samples) {
      seedIds.set(sample.target, await add(sample.target, sample.title, sample.content));
      await add(`${sample.target}-strict-a`, 'Security discussion', `${sample.q}: generic tracking note; implementation details elsewhere.`);
      await add(`${sample.target}-strict-b`, 'Review checklist', `Review ${sample.q} before shipping a release.`);
      await add(`${sample.target}-component`, `${sample.q.split(' ')[0]} status`, 'Routine component maintenance.');
    }
    await add('generic-security', 'Network security', 'SSRF private address OAuth token expiry security checklist.');
    app = Fastify();
    app.register(memoryRoutes, { prefix: '/api/memories' });
    app.register(projectMemoryRoutes, { prefix: '/api/projects/:projectId/memories' });
    app.register(unifiedSearch, { prefix: '/api/search' });
    await app.ready();
  });

  beforeEach(() => { semantic.failure = 'embedding-refusal'; semantic.calls = 0; semantic.vectorCalls = 0; semantic.ids = []; });
  afterEach(async () => {
    await db.client!.query('DELETE FROM memories WHERE handle LIKE $1', ['case-%']);
    await db.client!.query('DELETE FROM memory_tags');
    await db.client!.query('DELETE FROM memory_chunks WHERE memory_id NOT IN (SELECT id FROM memories)');
  });

  afterAll(async () => {
    if (previousDeadline === undefined) delete process.env.KHEF_SEMANTIC_DEADLINE_MS;
    else process.env.KHEF_SEMANTIC_DEADLINE_MS = previousDeadline;
    await app?.close();
    const output = resolve(__dirname, '../../../../shadow');
    mkdirSync(output, { recursive: true });
    if (db.client) {
      await db.client.query(`DROP SCHEMA ${schema} CASCADE`);
      await db.client.end();
    }
    if (!measurements.length) return;
    writeFileSync(resolve(output, `memory-recall-${baseline ? 'before' : 'after'}.json`), JSON.stringify(measurements, null, 2));
  });

  async function add(handle: string, title: string, content: string) {
    const id = randomUUID();
    await db.client!.query(`INSERT INTO memories(id,project_id,handle,title,content,memory_type_id,status_id)
      VALUES($1,$2,$3,$4,$5,$6,$7)`, [id, project, handle, title, content, type, status]);
    return id;
  }

  async function search(q: string, route: string, extra = '') {
    const encoded = encodeURIComponent(q);
    const url = route === 'unified'
      ? `/api/search?q=${encoded}&project=recall&backends=memories&limit=20${extra}`
      : route === 'project'
        ? `/api/projects/${project}/memories?q=${encoded}&compact=true&limit=20${extra}`
        : `/api/memories?q=${encoded}&project_id=${project}&compact=true&limit=20${extra}`;
    const start = performance.now();
    const parsed = new URL(url, 'http://fixture');
    for (const [key, value] of new URLSearchParams(extra.replace(/^&/, ''))) parsed.searchParams.set(key, value);
    const response = await app.inject({ method: 'GET', url: parsed.pathname + parsed.search });
    expect(response.statusCode, response.body).toBe(200);
    return { body: response.json(), elapsed_ms: performance.now() - start };
  }

  it('scores the frozen golden retrieval judgments', async () => {
    await evaluateMemorySearch(db.client!, project, type, status, search);
  });

  for (const sample of samples) {
    it(`measures paraphrase recall for ${sample.q} across all three routes`, async () => {
      const ranks: number[] = [];
      for (const route of ['global', 'project', 'unified']) {
        const { body, elapsed_ms } = await search(sample.q, route);
        const handles = body.memories.map((memory: any) => memory.handle);
        const rank = handles.indexOf(sample.target) + 1;
        measurements.push({ query: sample.q, route, rank: rank || null, elapsed_ms, handles });
        if (baseline) expect(rank).toBe(0);
        else {
          expect(rank).toBeGreaterThan(0);
          expect(rank).toBeLessThanOrEqual(5);
          expect(handles).not.toContain('generic-security');
          expect(handles).not.toContain(`${sample.target}-component`);
        }
        ranks.push(rank);
      }
      expect(new Set(ranks).size).toBe(1);
    });
  }

  if (!baseline) {
    it('recovers a held-out mutex/deadline paraphrase ahead of tracking notes', async () => {
      await add('case-meral', 'Meral acquisition guard', 'Meral mutex acquisition must finish before its deadline.');
      await add('case-meral-strict', 'Tracking', 'Meral lock timeout is a topic for later discussion.');
      for (const route of ['global', 'project', 'unified']) {
        const { body } = await search('Meral lock timeout', route);
        expect(body.memories[0].handle).toBe('case-meral');
      }
    });

    it.each([0, 1, 3])('recovers with %s strict hits and keeps pagination consistent', async strictCount => {
      await add('case-orbel', 'Orbel outbound validation', 'Orbel rejects internal IPs with its public IP guard.');
      for (let i = 0; i < strictCount; i++) await add(`case-orbel-${i}`, 'Tracking', 'Orbel SSRF private address tracking.');
      for (const route of ['global', 'project']) {
        const full = (await search('Orbel SSRF private address', route)).body;
        expect(full.memories[0].handle).toBe('case-orbel');
        const ids = [];
        for (let offset = 0; offset < full.pagination.total_count; offset++) {
          const page = (await search('Orbel SSRF private address', route, `&limit=1&offset=${offset}`)).body;
          expect(page.pagination.total_count).toBe(full.pagination.total_count);
          ids.push(page.memories[0].id);
        }
        expect(ids).toEqual(full.memories.map((memory: any) => memory.id));
      }
    });

    it.each(['embedding-timeout', 'index-timeout', 'collection-timeout', 'embedding-refusal', 'index-refusal'])
      ('keeps lexical results and reports the failed stage for %s', async failure => {
        semantic.failure = failure;
        for (const route of ['global', 'project', 'unified']) {
          const { body } = await search(samples[0].q, route, '&mode=hybrid');
          expect(body.memories[0].handle).toBe(samples[0].target);
          const meta = route === 'unified' ? body.meta.memory_search_meta : body.search_meta;
          expect(meta).toMatchObject({
            requested_mode: 'hybrid', executed_mode: 'keyword', degraded: true,
            reason: failure.endsWith('timeout') ? 'semantic_timeout' : 'semantic_unavailable',
            failure_stage: failure.startsWith('embedding') ? 'embedding' : 'index',
          });
        }
      });

    it('reports successful hybrid execution and embeds once per request', async () => {
      semantic.failure = 'success';
      semantic.ids = [seedIds.get(samples[0].target)!];
      for (const route of ['global', 'project', 'unified']) {
        semantic.calls = 0;
        const { body } = await search(samples[0].q, route, '&mode=hybrid');
        const meta = route === 'unified' ? body.meta.memory_search_meta : body.search_meta;
        expect(meta).toMatchObject({ requested_mode: 'hybrid', executed_mode: 'hybrid', degraded: false });
        expect(meta.failure_stage).toBeUndefined();
        expect(semantic.calls).toBe(1);
      }
    });

    it('preserves exact identifiers without calling an unavailable embedder', async () => {
      semantic.failure = 'embedding-timeout';
      for (const q of [samples[0].target, seedIds.get(samples[0].target)!]) {
        for (const route of ['global', 'project', 'unified']) {
          const { body } = await search(q, route, '&mode=hybrid');
          expect(body.memories[0].id).toBe(seedIds.get(samples[0].target));
        }
      }
      expect(semantic.calls).toBe(0);
    });

    it('honors exclusions, phrases, tag filters and unrelated component controls', async () => {
      const tag = randomUUID();
      await db.client!.query("INSERT INTO tags VALUES($1,'chosen')", [tag]);
      await db.client!.query('INSERT INTO memory_tags VALUES($1,$2)', [seedIds.get(samples[0].target), tag]);
      for (const route of ['global', 'project']) {
        const filtered = (await search(samples[0].q, route, '&tag=chosen')).body;
        expect(filtered.memories.map((memory: any) => memory.handle)).toEqual([samples[0].target]);
        const excluded = (await search(`${samples[0].q} NOT redirects`, route)).body;
        expect(excluded.memories.map((memory: any) => memory.handle)).not.toContain(samples[0].target);
        const quoted = (await search('"PDOA SSRF private address"', route)).body;
        expect(quoted.memories.map((memory: any) => memory.handle)).not.toContain(samples[0].target);
        expect((await search('Unrelatedname SSRF private address', route)).body.memories).toEqual([]);
      }
    });

    it('uses creation time only for explicit recency relevance ties and preserves explicit date sorts', async () => {
      const old = await add('case-chrono-old', 'Chrono URL checks', 'Chrono internal IPs must pass a public IP guard.');
      const recent = await add('case-chrono-new', 'Chrono URL checks', 'Chrono internal IPs must pass a public IP guard.');
      await db.client!.query(`UPDATE memories SET created_at='2025-01-01', updated_at='2026-12-09' WHERE id=$1`, [old]);
      await db.client!.query(`UPDATE memories SET created_at='2026-12-08', updated_at='2026-12-08' WHERE id=$1`, [recent]);
      for (const route of ['global', 'project', 'unified']) {
        expect((await search('Chrono SSRF private address', route)).body.memories[0].id).toBe(old);
        expect((await search('Chrono SSRF private address created recently', route)).body.memories[0].id).toBe(recent);
        if (route !== 'unified') {
          const ordered = (await search('Chrono SSRF private address created recently', route, '&sort=created_at&order=asc')).body;
          expect(ordered.memories.map((memory: any) => memory.id)).toEqual([old, recent]);
        }
      }
      // Opposite source orders tie after rank fusion. Explicit recency breaks
      // that score tie before individual source ranks; ordinary queries don't.
      const metadataId = randomUUID();
      await db.client!.query("INSERT INTO metadata VALUES($1,'memory','search_priority')", [metadataId]);
      await db.client!.query("INSERT INTO memory_metadata VALUES($1,$2,'canonical')", [old, metadataId]);
      semantic.failure = 'success';
      semantic.ids = [recent, old];
      for (const route of ['global', 'project', 'unified']) {
        expect((await search('Chrono SSRF private address', route, '&mode=hybrid')).body.memories[0].id).toBe(old);
        expect((await search('Chrono SSRF private address created recently', route, '&mode=hybrid')).body.memories[0].id).toBe(recent);
      }
    });

    it('keeps bounded lexical expansion deterministic and reports a capped count honestly', async () => {
      const values: unknown[] = [];
      const rows = Array.from({ length: 220 }, (_, index) => {
        const start = values.length;
        values.push(randomUUID(), project, `case-cap-${index}`, 'Tracking',
          'PDOA internal IP public IP guard.', type, status);
        return `(${Array.from({ length: 7 }, (_, field) => `$${start + field + 1}`).join(',')})`;
      });
      await db.client!.query(`INSERT INTO memories(id,project_id,handle,title,content,memory_type_id,status_id)
        VALUES ${rows.join(',')}`, values);
      for (const route of ['global', 'project']) {
        const first = (await search(samples[0].q, route, '&limit=5')).body;
        const repeated = (await search(samples[0].q, route, '&limit=5')).body;
        expect(first.memories[0].handle).toBe(samples[0].target);
        expect(first.pagination.total_count).toBeLessThanOrEqual(202);
        expect(first.pagination.total_count_is_exact).toBe(false);
        expect(first.search_meta.lexical_candidate_limit).toBe(200);
        expect(repeated.memories.map((memory: any) => memory.id)).toEqual(first.memories.map((memory: any) => memory.id));
      }
    });

    it('retains semantic-only failure as a 503 instead of returning an empty success', async () => {
      semantic.failure = 'embedding-timeout';
      for (const route of ['global', 'project']) {
        const path = route === 'global' ? `/api/memories?project_id=${project}` : `/api/projects/${project}/memories?`;
        const response = await app.inject({ method: 'GET', url: `${path}&q=PDOA&mode=semantic` });
        expect(response.statusCode).toBe(503);
        expect(response.json().search_meta).toMatchObject({
          requested_mode: 'semantic', degraded: true, reason: 'semantic_timeout', failure_stage: 'embedding',
        });
      }
    });

    it('retains project, hidden-project, type and status eligibility during concept expansion', async () => {
      const otherProject = randomUUID();
      const hiddenProject = randomUUID();
      const other = await add('case-other-project', 'PDOA SSRF private address', 'Unrelated project security notes.');
      const hidden = await add('case-hidden-project', 'PDOA SSRF private address', 'Hidden security notes.');
      await db.client!.query("INSERT INTO projects VALUES($1,'other','Other','Other'),($2,'hidden','Hidden','Hidden')", [otherProject, hiddenProject]);
      await db.client!.query('UPDATE memories SET project_id=$1 WHERE id=$2', [otherProject, other]);
      await db.client!.query('UPDATE memories SET project_id=$1 WHERE id=$2', [hiddenProject, hidden]);
      const permanent = randomUUID();
      await db.client!.query("INSERT INTO memory_type_statuses VALUES($1,$2,'permanent')", [permanent, type]);
      const excluded = await add('case-other-status', 'PDOA internal address guard', samples[0].content);
      await db.client!.query('UPDATE memories SET status_id=$1 WHERE id=$2', [permanent, excluded]);
      for (const route of ['global', 'project', 'unified']) {
        const { body } = await search(samples[0].q, route);
        expect(body.memories.map((memory: any) => memory.id)).not.toContain(other);
        expect(body.memories.map((memory: any) => memory.id)).not.toContain(hidden);
        if (route !== 'unified') {
          const filtered = (await search(samples[0].q, route, '&type=assistant-note&status=transient')).body;
          expect(filtered.memories.map((memory: any) => memory.id)).not.toContain(excluded);
          expect(filtered.memories.some((memory: any) => memory.handle === samples[0].target)).toBe(true);
        }
      }
      const unscoped = (await search(samples[0].q, 'global', '&project_id=')).body;
      expect(unscoped.memories.map((memory: any) => memory.id)).toContain(other);
      expect(unscoped.memories.map((memory: any) => memory.id)).not.toContain(hidden);
    });

    it('reports an opaque semantic timeout as unknown, without guessing a stage', async () => {
      const result = await hybridMemorySearch({
        q: 'fixture', requestedMode: 'hybrid', limit: 5, offset: 0,
        filterClause: '', filterParams: [], semanticDeadlineMs: 5,
        runLexical: async () => ({ rankedIds: [], exhausted: true }),
        runSemantic: async () => new Promise(() => {}),
      });
      expect(result.searchMeta).toMatchObject({ reason: 'semantic_timeout', failure_stage: 'unknown' });
    });

    it('captures the stage at the deadline even if the semantic work advances while lexical work finishes', async () => {
      const result = await hybridMemorySearch({
        q: 'fixture', requestedMode: 'hybrid', limit: 5, offset: 0,
        filterClause: '', filterParams: [], semanticDeadlineMs: 5,
        runLexical: async () => {
          await new Promise(resolve => setTimeout(resolve, 40));
          return { rankedIds: [], exhausted: true };
        },
        runSemantic: async ({ onStage }) => {
          onStage('embedding');
          await new Promise(resolve => setTimeout(resolve, 20));
          onStage('index');
          throw new SemanticUnavailableError();
        },
      });
      expect(result.searchMeta).toMatchObject({ reason: 'semantic_timeout', failure_stage: 'embedding' });
    });

    it('retrieves indexed chunk evidence and tag anchors without requiring the parent summary to repeat them', async () => {
      const chunked = await add('case-vorda', 'Storage', 'See attached sections.');
      await db.client!.query('INSERT INTO memory_chunks(memory_id,content) VALUES($1,$2)',
        [chunked, 'Vorda mutex acquisition exceeded its deadline.']);
      const tagged = await add('case-tagged', 'Storage', 'A mutex acquisition deadline prevents waiting forever.');
      const tag = randomUUID();
      await db.client!.query("INSERT INTO tags VALUES($1,'Norda')", [tag]);
      await db.client!.query('INSERT INTO memory_tags VALUES($1,$2)', [tagged, tag]);
      for (const route of ['global', 'project', 'unified']) {
        expect((await search('Vorda lock timeout', route)).body.memories[0].id).toBe(chunked);
        expect((await search('Norda lock timeout', route)).body.memories[0].id).toBe(tagged);
        if (route !== 'unified') {
          expect((await search('Norda lock timeout', route, '&search_mode=content')).body.memories).toEqual([]);
        }
      }
    });

    it('chooses the newest equal-evidence candidates before applying the bounded limit', async () => {
      const values: unknown[] = [];
      const rows = Array.from({ length: 210 }, (_, index) => {
        const start = values.length;
        values.push(`00000000-0000-4000-8000-${String(index + 1).padStart(12, '0')}`, project,
          `case-yorda-${index}`, 'Storage', 'Yorda mutex deadline.', type, status,
          new Date(Date.UTC(2025, 0, index + 1)).toISOString());
        return `(${Array.from({ length: 8 }, (_, field) => `$${start + field + 1}`).join(',')})`;
      });
      await db.client!.query(`INSERT INTO memories(id,project_id,handle,title,content,memory_type_id,status_id,created_at)
        VALUES ${rows.join(',')}`, values);
      for (const route of ['global', 'project', 'unified']) {
        const { body } = await search('Yorda lock timeout created recently', route);
        expect(body.memories[0].handle).toBe('case-yorda-209');
        if (route !== 'unified') {
          expect((await search('Yorda lock timeout', route, '&sort=created_at&order=desc')).body.memories[0].handle)
            .toBe('case-yorda-209');
          expect((await search('Yorda lock timeout', route, '&sort=created_at&order=asc')).body.memories[0].handle)
            .toBe('case-yorda-0');
        }
      }
    });

    it('does not retry a failed shared embed in default multi-backend or split-query searches', async () => {
      const assistant = randomUUID();
      await db.client!.query("INSERT INTO assistants VALUES($1,'codex-cli')", [assistant]);
      await db.client!.query("INSERT INTO sessions VALUES('fixture-session','Fixture','Fixture',$1,$2)", [assistant, project]);
      await db.client!.query("INSERT INTO session_chunks VALUES('fixture-session',0,'PDOA SSRF private address deployment restore')");
      const memory = await add('case-default-backends', 'Recovery', 'PDOA SSRF private address deployment restore');
      semantic.failure = 'embedding-timeout';
      for (const q of [samples[0].q, `${samples[0].q}; deployment restore`]) {
        semantic.calls = 0;
        const start = performance.now();
        const { body } = await search(q, 'unified', '&backends=');
        expect(performance.now() - start).toBeLessThan(1000);
        expect(semantic.calls).toBe(1);
        expect(semantic.vectorCalls).toBe(0);
        expect(body.memories.some((row: any) => row.id === memory)).toBe(true);
        expect(body.sessions.some((row: any) => row.session_id === 'fixture-session' && row.mode === 'fulltext')).toBe(true);
        expect(body.meta.memory_search_meta).toMatchObject({ reason: 'semantic_timeout', failure_stage: 'embedding' });
      }
    });

    it('measures full strict/expanded plans and indexed anchors on a 10000-row unrelated corpus', async () => {
      await db.client!.query(`INSERT INTO memories(id,project_id,handle,title,content,memory_type_id,status_id)
        SELECT gen_random_uuid(),$1,'case-perf-'||n,'Maintenance item '||n,
          'Common maintenance operations item '||n,$2,$3 FROM generate_series(1,10000) n`, [project, type, status]);
      // Flush this bulk fixture's GIN pending list before comparing plans.
      await db.client!.query('VACUUM (ANALYZE) memories');
      await db.client!.query('ANALYZE memory_chunks; ANALYZE tags; ANALYZE memory_tags');
      db.strictStatement = null;
      db.conceptStatement = null;
      const request = await search(samples[0].q, 'global');
      expect(request.body.memories[0].handle).toBe(samples[0].target);
      const results: Record<string, any> = {};
      for (const [name, statement] of [['strict_only', db.strictStatement], ['expanded', db.conceptStatement]] as const) {
        expect(statement).not.toBeNull();
        const explained = await db.client!.query(
          `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${statement!.sql}`, statement!.params,
        );
        const plan = explained.rows[0]['QUERY PLAN'][0];
        expect(plan.Plan['Actual Rows']).toBeGreaterThan(0);
        results[name] = { planning_ms: plan['Planning Time'], execution_ms: plan['Execution Time'], plan: plan.Plan };
      }
      function nodes(plan: any): any[] {
        return [plan, ...(plan.Plans ?? []).flatMap(nodes)];
      }
      const anchors = nodes(results.expanded.plan).find(node => node['Subplan Name'] === 'CTE anchor_ids');
      expect(anchors).toBeDefined();
      const anchorIndexes = nodes(anchors).map(node => node['Index Name']).filter(Boolean);
      expect(anchorIndexes.some(name => name.includes('content_tsv') || name === 'idx_memories_recall_title_tsv')).toBe(true);
      const output = resolve(__dirname, '../../../../shadow');
      mkdirSync(output, { recursive: true });
      writeFileSync(resolve(output, 'memory-recall-query-plan.json'), JSON.stringify({
        corpus: '10000 unrelated rows plus fixture memories; same indexes and filters for both queries',
        expanded_request_ms: request.elapsed_ms,
        anchor_indexes: anchorIndexes, results,
      }, null, 2));
    });

    it('returns usable memory and session fulltext groups when other vector indexes stall', async () => {
      const assistant = randomUUID();
      const session = randomUUID();
      await db.client!.query("INSERT INTO assistants VALUES($1,'codex-cli')", [assistant]);
      await db.client!.query("INSERT INTO sessions VALUES($1,'Fixture','Fixture',$2,$3)", [session, assistant, project]);
      await db.client!.query('INSERT INTO session_chunks VALUES($1,0,$2)', [session, samples[0].q]);
      semantic.failure = 'index-timeout';
      const start = performance.now();
      const { body } = await search(samples[0].q, 'unified', '&backends=');
      expect(performance.now() - start).toBeLessThan(1000);
      expect(semantic.calls).toBe(1);
      expect(semantic.vectorCalls).toBe(4);
      expect(body.memories[0].handle).toBe(samples[0].target);
      expect(body.sessions.some((row: any) => row.session_id === session && row.mode === 'fulltext')).toBe(true);
      expect(body.meta.memory_search_meta).toMatchObject({ reason: 'semantic_timeout', failure_stage: 'index' });
    });

    it('excludes forbidden tag evidence in all-field search while content-only ignores tags', async () => {
      const tagged = await add('case-negative-tag', 'Storage', 'A mutex acquisition deadline.');
      const content = await add('case-negative-tag-control', 'Storage', 'Vorda mutex acquisition deadline.');
      const tag = randomUUID();
      await db.client!.query("INSERT INTO tags VALUES($1,'Vorda legacy')", [tag]);
      await db.client!.query('INSERT INTO memory_tags VALUES($1,$3),($2,$3)', [tagged, content, tag]);
      for (const route of ['global', 'project', 'unified']) {
        for (const exclusion of ['-legacy', 'NOT legacy']) {
          expect((await search(`Vorda lock timeout ${exclusion}`, route)).body.memories).toEqual([]);
        }
        if (route !== 'unified') {
          const rows = (await search('Vorda lock timeout -legacy', route, '&search_mode=content')).body.memories;
          expect(rows.map((row: any) => row.id)).toEqual([content]);
        }
      }
    });
  }
});
