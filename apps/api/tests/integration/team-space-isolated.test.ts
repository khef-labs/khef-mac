import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { Client } from 'pg';
import { randomUUID } from 'node:crypto';
import { readFileSync, mkdirSync, writeFileSync } from 'node:fs';
import Fastify from 'fastify';
import { resolve } from 'node:path';
import { TEST_DATABASE_URL } from '../setup';
import golden from '../fixtures/team-space-golden.json';
const fixture = vi.hoisted(() => ({
  db: null as Client | null,
  offline: true,
  scores: [] as Array<{ id: string; score: number }>,
  leased: 0,
  blockPooledWhileLeased: false,
}));
vi.mock('../../src/db/client', () => ({
  query: async (sql: string, params?: any[]) => {
    if (fixture.blockPooledWhileLeased && fixture.leased)
      throw new Error('Constrained pool: no second connection available');
    return (await fixture.db!.query(sql, params)).rows;
  },
  querySingle: async (sql: string, params?: any[]) =>
    (await fixture.db!.query(sql, params)).rows[0] ?? null,
  getClient: async () => {
    fixture.leased++;
    return {
      query: (sql: string, params?: any[]) => fixture.db!.query(sql, params),
      release() {
        fixture.leased--;
      },
    };
  },
  default: {
    query: (sql: string, params?: any[]) => fixture.db!.query(sql, params),
    connect: async () => ({
      query: (sql: string, params?: any[]) => fixture.db!.query(sql, params),
      release() {},
    }),
  },
}));
vi.mock('../../src/utils/hidden-projects', () => ({
  getHiddenProjectHandles: async () => ['hidden'],
}));
vi.mock('../../src/services/kvec-service', () => ({
  getMemoriesCollection: async () => {
    if (fixture.offline)
      throw Object.assign(new Error('Offline fixture'), {
        code: 'ECONNREFUSED',
      });
    const rows = () =>
      fixture.scores.map((row) => ({
        score: row.score,
        metadata: { memory_id: row.id },
      }));
    return {
      embed: async () => [[1, 0]],
      query: async () => rows(),
      queryWithEmbedding: async () => rows(),
    };
  },
}));
import { searchTeamSpace } from '../../src/services/team-space-search';
import { lexicalMemoryIds } from '../../src/services/lexical-memory-search';
import { listCollectionHomes } from '../../src/services/collection-space';
import unifiedSearch from '../../src/routes/unified-search';
import teamSpaceRoutes from '../../src/routes/team-space';
import collectionRoutes, {
  globalCollectionsRoute,
} from '../../src/routes/collections';

const schema = `team_space_${randomUUID().replaceAll('-', '')}`;
const db = new Client({ connectionString: TEST_DATABASE_URL });
const other = new Client({ connectionString: TEST_DATABASE_URL });
const ids = new Map<string, string>();
function id(key: string) {
  if (!ids.has(key)) ids.set(key, randomUUID());
  return ids.get(key)!;
}
const sql = (name: string) =>
  readFileSync(
    resolve(__dirname, '../../db/migrate/migrations', name),
    'utf8',
  ).split('-- DOWN')[0];

describe('Team Space populated migration and ownership constraints', () => {
  beforeAll(async () => {
    await db.connect();
    await other.connect();
    fixture.db = db;
    await db.query(`CREATE SCHEMA ${schema}; SET search_path TO ${schema};
      CREATE TABLE projects(id uuid PRIMARY KEY,handle text,name text,display_name text);
      CREATE TABLE session_teams(id uuid PRIMARY KEY,name text,lead_session_id text);
      CREATE TABLE memories(id uuid PRIMARY KEY,project_id uuid REFERENCES projects(id),handle text,title text,content text);
      CREATE TABLE collections(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        handle text NOT NULL,name text NOT NULL,description text,created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now(),board_config jsonb NOT NULL DEFAULT '{}',
        CONSTRAINT uq_collections_project_handle UNIQUE(project_id,handle));
      CREATE TABLE collection_memories(collection_id uuid REFERENCES collections(id) ON DELETE CASCADE,
        memory_id uuid REFERENCES memories(id) ON DELETE CASCADE,position integer NOT NULL DEFAULT 0,
        added_at timestamptz NOT NULL DEFAULT now(),PRIMARY KEY(collection_id,memory_id));`);
    await other.query(`SET search_path TO ${schema}`);
    await db.query(
      sql('20260318192415_add_collection_subcollections_and_view_mode.sql'),
    );
    for (const project of golden.projects)
      await db.query('INSERT INTO projects VALUES($1,$2,$2,$2)', [
        id('project:' + project),
        project,
      ]);
    for (const team of ['search', 'editors'])
      await db.query('INSERT INTO session_teams(id,name) VALUES($1,$2)', [
        id('team:' + team),
        team,
      ]);
    await db.query(
      "INSERT INTO collections(id,project_id,handle,name) VALUES($1,$2,'legacy','Legacy root')",
      [id('legacy'), id('project:discovery')],
    );
    await db.query(
      "INSERT INTO collections(id,project_id,handle,name,parent_id) VALUES($1,$2,'legacy-child','Legacy child',$3)",
      [id('legacy-child'), id('project:discovery'), id('legacy')],
    );
    await db.query(
      "INSERT INTO memories VALUES($1,$2,'legacy-memory','Legacy artifact','Unchanged text')",
      [id('legacy-memory'), id('project:editor')],
    );
    await db.query(
      'INSERT INTO collection_memories(collection_id,memory_id,position) VALUES($1,$2,17)',
      [id('legacy-child'), id('legacy-memory')],
    );
    await db.query(sql('20261210150000_team_space.sql'));
    await db.query(`CREATE TABLE memory_types(id uuid PRIMARY KEY,name text,parent_id uuid,is_parent_type boolean DEFAULT false);
      CREATE TABLE memory_type_statuses(id uuid PRIMARY KEY,memory_type_id uuid,status_value text,display_name text,sort_order integer DEFAULT 0);
      ALTER TABLE memories ADD COLUMN memory_type_id uuid,ADD COLUMN status_id uuid,
        ADD COLUMN created_at timestamptz DEFAULT now(),ADD COLUMN updated_at timestamptz DEFAULT now(),
        ADD COLUMN content_tsv tsvector GENERATED ALWAYS AS(to_tsvector('english',coalesce(content,''))) STORED;
      CREATE TABLE memory_chunks(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),memory_id uuid,chunk_index int,content text,
        content_tsv tsvector GENERATED ALWAYS AS(to_tsvector('english',coalesce(content,''))) STORED);
      CREATE TABLE metadata(id uuid PRIMARY KEY,entity_type text,field text);
      CREATE TABLE memory_metadata(memory_id uuid,metadata_id uuid,value text);
      CREATE TABLE tags(id uuid PRIMARY KEY,name text);
      CREATE TABLE memory_tags(memory_id uuid,tag_id uuid);`);
    await db.query(`ALTER TABLE memory_metadata ADD COLUMN id uuid PRIMARY KEY DEFAULT gen_random_uuid();
      CREATE TABLE assistants(id uuid PRIMARY KEY,handle text);
      CREATE TABLE sessions(id text PRIMARY KEY,name text,project_id uuid,assistant_id uuid,updated_at timestamptz DEFAULT now());
      CREATE TABLE session_chunks(id uuid PRIMARY KEY,session_id text,chunk_index int,content text);`);
    for (const migration of [
      '20261210100000_url_mentions.sql',
      '20261210101000_url_projection_provenance.sql',
      '20261210102000_url_index_version.sql',
    ])
      await db.query(sql(migration));
    await db.query(
      "INSERT INTO memory_types(id,name) VALUES($1,'assistant-note')",
      [id('type')],
    );
    await db.query(
      "INSERT INTO memory_type_statuses(id,memory_type_id,status_value) VALUES($1,$2,'transient')",
      [id('status'), id('type')],
    );
    await db.query(
      `ALTER TABLE memories ALTER COLUMN status_id SET DEFAULT '${id('status')}'::uuid`,
    );
    await db.query('UPDATE memories SET status_id=$1', [id('status')]);
    await db.query('UPDATE memories SET memory_type_id=$1', [id('type')]);
    for (const memory of golden.memories)
      await db.query(
        'INSERT INTO memories(id,project_id,handle,title,content,memory_type_id,created_at,updated_at) VALUES($1,$2,$3,$4,$5,$6,$7,$7)',
        [
          id('memory:' + memory.handle),
          id('project:' + memory.project),
          memory.handle,
          memory.title,
          memory.content,
          id('type'),
          '2026-12-01T12:00:00Z',
        ],
      );
    for (const collection of golden.collections as any[]) {
      const column = collection.home.startsWith('team:')
        ? 'team_id'
        : 'project_id';
      const collectionId = id(
        `collection:${collection.home}:${collection.handle}`,
      );
      await db.query(
        `INSERT INTO collections(id,${column},handle,name,parent_id) VALUES($1,$2,$3,$4,$5)`,
        [
          collectionId,
          id(collection.home),
          collection.handle,
          collection.name,
          collection.parent
            ? id(`collection:${collection.home}:${collection.parent}`)
            : null,
        ],
      );
      for (const memory of collection.memories)
        await db.query(
          'INSERT INTO collection_memories(collection_id,memory_id) VALUES($1,$2)',
          [collectionId, id('memory:' + memory)],
        );
      for (const team of collection.linked_to ?? [])
        await db.query(
          'INSERT INTO team_collection_links(team_id,collection_id) VALUES($1,$2)',
          [id('team:' + team), collectionId],
        );
    }
  });
  afterAll(async () => {
    await other.query('ROLLBACK');
    await db.query('ROLLBACK');
    await db.query(`DROP SCHEMA ${schema} CASCADE`);
    await Promise.all([db.end(), other.end()]);
  });
  async function create(handle: string, home: string, parent?: string) {
    const column = home.startsWith('team:') ? 'team_id' : 'project_id';
    const value = randomUUID();
    await db.query(
      `INSERT INTO collections(id,${column},handle,name,parent_id) VALUES($1,$2,$3,$3,$4)`,
      [value, id(home), handle, parent ?? null],
    );
    return value;
  }
  it('retains populated project collections, hierarchy, cross-project identity and ordering', async () => {
    const result = await db.query(
      `SELECT c.id,c.parent_id,c.project_id,c.team_id,cm.memory_id,cm.position,m.project_id AS memory_project
      FROM collections c JOIN collection_memories cm ON cm.collection_id=c.id JOIN memories m ON m.id=cm.memory_id WHERE c.id=$1`,
      [id('legacy-child')],
    );
    expect(result.rows).toEqual([
      {
        id: id('legacy-child'),
        parent_id: id('legacy'),
        project_id: id('project:discovery'),
        team_id: null,
        memory_id: id('legacy-memory'),
        position: 17,
        memory_project: id('project:editor'),
      },
    ]);
  });
  it('requires exactly one home and makes handle uniqueness home-specific', async () => {
    await expect(
      db.query(
        "INSERT INTO collections(handle,name) VALUES('homeless','No home')",
      ),
    ).rejects.toMatchObject({ constraint: 'collection_exactly_one_home' });
    await expect(
      db.query(
        "INSERT INTO collections(project_id,team_id,handle,name) VALUES($1,$2,'two','Two homes')",
        [id('project:discovery'), id('team:search')],
      ),
    ).rejects.toMatchObject({ constraint: 'collection_exactly_one_home' });
    await create('shared-name', 'team:search');
    await create('shared-name', 'team:editors');
    await create('shared-name', 'project:editor');
    await expect(create('shared-name', 'team:search')).rejects.toMatchObject({
      code: '23505',
    });
  });
  it('enforces same-home root parents and rejects self-parenting or deeper nesting', async () => {
    const root = await create('root', 'team:search');
    const child = await create('child', 'team:search', root);
    await expect(
      create('wrong-home', 'team:editors', root),
    ).rejects.toMatchObject({ constraint: 'collection_parent_same_home_root' });
    await expect(
      create('grandchild', 'team:search', child),
    ).rejects.toMatchObject({ constraint: 'collection_parent_same_home_root' });
    const self = randomUUID();
    await expect(
      db.query(
        "INSERT INTO collections(id,team_id,handle,name,parent_id) VALUES($1,$2,'self','Self',$1)",
        [self, id('team:search')],
      ),
    ).rejects.toMatchObject({ constraint: 'collection_not_self_parent' });
    await expect(
      db.query('UPDATE collections SET parent_id=$1 WHERE id=$2', [
        id('legacy'),
        root,
      ]),
    ).rejects.toMatchObject({ constraint: 'collection_parent_same_home_root' });
  });
  it('prevents concurrent duplicate links and forbids linking the implicit owner', async () => {
    const collection = await create('linked-project', 'project:discovery');
    const results = await Promise.allSettled(
      [db, other].map((client) =>
        client.query(
          'INSERT INTO team_collection_links(team_id,collection_id) VALUES($1,$2)',
          [id('team:search'), collection],
        ),
      ),
    );
    expect(
      results.filter((result) => result.status === 'fulfilled'),
    ).toHaveLength(1);
    expect(
      results.filter((result) => result.status === 'rejected'),
    ).toHaveLength(1);
    const owned = await create('implicit', 'team:search');
    await expect(
      db.query(
        'INSERT INTO team_collection_links(team_id,collection_id) VALUES($1,$2)',
        [id('team:search'), owned],
      ),
    ).rejects.toMatchObject({ constraint: 'team_collection_not_owner' });
  });
  it('blocks deleting an owning team; unlink and collection deletion preserve artifacts', async () => {
    const owned = await create('preserved', 'team:editors');
    await db.query(
      'INSERT INTO collection_memories(collection_id,memory_id) VALUES($1,$2)',
      [owned, id('legacy-memory')],
    );
    await db.query(
      'INSERT INTO team_collection_links(team_id,collection_id) VALUES($1,$2)',
      [id('team:search'), owned],
    );
    await expect(
      db.query('DELETE FROM session_teams WHERE id=$1', [id('team:editors')]),
    ).rejects.toMatchObject({ code: '23503' });
    await db.query(
      'DELETE FROM team_collection_links WHERE team_id=$1 AND collection_id=$2',
      [id('team:search'), owned],
    );
    expect(
      (await db.query('SELECT id FROM collections WHERE id=$1', [owned])).rows,
    ).toHaveLength(1);
    await db.query('DELETE FROM collections WHERE id=$1', [owned]);
    expect(
      (
        await db.query('SELECT id FROM memories WHERE id=$1', [
          id('legacy-memory'),
        ])
      ).rows,
    ).toHaveLength(1);
  });
  it('keeps a concurrent parent move from creating grandchildren', async () => {
    const root = await create('race-root', 'team:search');
    const destination = await create('race-destination', 'team:search');
    await db.query('BEGIN');
    await db.query('UPDATE collections SET parent_id=$1 WHERE id=$2', [
      destination,
      root,
    ]);
    const insertion = other.query(
      "INSERT INTO collections(team_id,handle,name,parent_id) VALUES($1,'race-child','Race child',$2)",
      [id('team:search'), root],
    );
    const outcome = insertion.then(
      () => null,
      (error) => error,
    );
    await db.query('COMMIT');
    expect(await outcome).toMatchObject({
      constraint: 'collection_parent_same_home_root',
    });
  });
  it('refuses rollback with owned collections or links and can roll back an empty team space', async () => {
    const down = readFileSync(
      resolve(
        __dirname,
        '../../db/migrate/migrations/20261210150000_team_space.sql',
      ),
      'utf8',
    ).split('-- DOWN')[1];
    await db.query('BEGIN');
    try {
      await db.query('SAVEPOINT owned');
      await expect(db.query(down)).rejects.toThrow(
        'Team-owned collections must be preserved',
      );
      await db.query('ROLLBACK TO SAVEPOINT owned');
      await db.query('DELETE FROM collections WHERE team_id IS NOT NULL');
      expect(
        (await db.query('SELECT count(*)::int AS n FROM team_collection_links'))
          .rows[0].n,
      ).toBeGreaterThan(0);
      await db.query('SAVEPOINT linked');
      await expect(db.query(down)).rejects.toThrow(
        'Explicitly unlink team collection associations',
      );
      await db.query('ROLLBACK TO SAVEPOINT linked');
      await db.query('DELETE FROM team_collection_links');
      await db.query(down);
      expect(
        (
          await db.query(
            "SELECT column_name FROM information_schema.columns WHERE table_schema=$1 AND table_name='collections' AND column_name='team_id'",
            [schema],
          )
        ).rows,
      ).toHaveLength(0);
    } finally {
      await db.query('ROLLBACK');
    }
  });
  it('evaluates the frozen search judgments against the unscoped baseline and Team Space', async () => {
    const before: any[] = [],
      after: any[] = [];
    for (const judgment of golden.judgments as any[]) {
      const baselineIds = await lexicalMemoryIds(
        judgment.query,
        'NOT EXISTS(SELECT 1 FROM projects hp WHERE hp.id=m.project_id AND hp.handle=ANY($1::text[])) AND ',
        [['hidden']],
        200,
      );
      const baselineRows = await db.query(
        'SELECT id,handle FROM memories WHERE id=ANY($1::uuid[])',
        [baselineIds],
      );
      const handles = new Map(
        baselineRows.rows.map((row) => [row.id, row.handle]),
      );
      before.push({
        query: judgment.query,
        memories: baselineIds.map((id) => handles.get(id)),
        collections: [],
      });
      const result = await searchTeamSpace(judgment.query, {
        teamId: id('team:search'),
        mode: 'keyword',
        limit: 20,
        offset: 0,
      });
      const ranked = result.memories.map((row: any) => row.handle);
      after.push({
        query: judgment.query,
        memories: ranked,
        paths: result.memories.map((row: any) => row.path),
        collections: result.collections.map((row: any) => ({
          handle: row.handle,
          home: row.home,
        })),
      });
      if (judgment.collection_first)
        expect(result.collections[0]?.handle).toBe(judgment.collection_first);
      if (judgment.before) {
        expect(ranked).toContain(judgment.before);
        expect(ranked).toContain(judgment.after);
        expect(ranked.indexOf(judgment.before)).toBeLessThan(
          ranked.indexOf(judgment.after),
        );
      }
      if (judgment.exact_memories)
        expect(ranked).toEqual(judgment.exact_memories);
      for (const excluded of judgment.excluded_memories ?? [])
        expect(ranked).not.toContain(excluded);
      for (const excluded of judgment.excluded_breadcrumbs ?? [])
        expect(
          result.memories.some((row: any) => row.path.includes(excluded)),
        ).toBe(false);
    }
    const output = resolve(__dirname, '../../../../shadow');
    mkdirSync(output, { recursive: true });
    writeFileSync(
      resolve(output, 'team-space-before.json'),
      JSON.stringify(before, null, 2),
    );
    writeFileSync(
      resolve(output, 'team-space-after.json'),
      JSON.stringify(after, null, 2),
    );
    expect(
      before.find((row) => row.query === 'Recovery guide').memories,
    ).toContain('unlinked-match');
  });
  it('deduplicates before counts/page selection, preserves exact collection ordering and excludes hidden paths', async () => {
    const options = {
      teamId: id('team:search'),
      mode: 'keyword' as const,
      limit: 1,
      offset: 0,
    };
    const first = await searchTeamSpace('Release checklist', options);
    const second = await searchTeamSpace('Release checklist', {
      ...options,
      offset: 1,
    });
    expect(first.meta.memory_pagination.total_count).toBe(2);
    expect(first.memories[0].handle).toBe('owned-tie');
    expect(second.memories[0].handle).toBe('linked-tie');
    const duplicate = await searchTeamSpace('Recovery guide', options);
    expect(duplicate.meta.memory_pagination.total_count).toBe(1);
    expect(duplicate.memories[0].path).not.toContain('Private plans');
    const collections = await listCollectionHomes({
      teamId: options.teamId,
      q: 'Team playbook',
      limit: 1,
      offset: 100,
    });
    expect(collections.collections).toEqual([]);
    expect(collections.pagination.total_count).toBe(2);
    const globalProject = await listCollectionHomes({
      project: 'editor',
      q: 'team-playbook',
    });
    expect(globalProject.collections).toHaveLength(1);
    expect(globalProject.collections[0].home.kind).toBe('project');
    const scoped = await searchTeamSpace('Release checklist', {
      ...options,
      project: 'discovery',
    });
    expect(scoped.memories.map((row: any) => row.handle)).toEqual([
      'linked-tie',
    ]);
  });
  it('uses the same API ordering and reports hybrid degradation rather than losing lexical matches', async () => {
    const app = Fastify();
    app.register(unifiedSearch, { prefix: '/api/search' });
    app.register(teamSpaceRoutes, { prefix: '/api/session-teams/:id/space' });
    try {
      const response = await app.inject({
        url: `/api/search?${new URLSearchParams({ q: 'OAuth token expiry', team_id: id('team:search'), mode: 'hybrid' })}`,
      });
      expect(response.statusCode, response.body).toBe(200);
      expect(response.json().memories[0].handle).toBe('linked-strong');
      expect(response.json().meta.memory_search_meta).toMatchObject({
        requested_mode: 'hybrid',
        executed_mode: 'keyword',
        degraded: true,
      });
      const semantic = await app.inject({
        url: `/api/search?${new URLSearchParams({ q: 'OAuth token expiry', team_id: id('team:search'), mode: 'semantic' })}`,
      });
      expect(semantic.statusCode, semantic.body).toBe(503);
      const space = await app.inject({
        url: `/api/session-teams/${id('team:search')}/space`,
      });
      expect(space.statusCode, space.body).toBe(200);
      expect(
        space
          .json()
          .collections.some((row: any) => row.name === 'Private plans'),
      ).toBe(false);
    } finally {
      await app.close();
    }
  });
  it('retains directly linked children while inherited-only children leave scope after unlinking the root', async () => {
    await db.query(
      'DELETE FROM team_collection_links WHERE team_id=$1 AND collection_id=$2',
      [id('team:search'), id('collection:project:discovery:root')],
    );
    const result = await searchTeamSpace('Nested scope membership', {
      teamId: id('team:search'),
      mode: 'keyword',
      limit: 20,
      offset: 0,
    });
    expect(result.memories.map((row: any) => row.handle)).toEqual([
      'direct-child-match',
    ]);
    expect(result.memories[0].path).not.toContain('Root');
  });
  it('honors multi-project restrictions through text and complete URL routes and bounds degraded pages', async () => {
    const app = Fastify();
    app.register(unifiedSearch, { prefix: '/api/search' });
    const target = 'https://team-golden.test/exact';
    for (const [handle, project, collection] of [
      ['url-a', 'discovery', 'search-relevance'],
      ['url-b', 'editor', 'editor-search'],
    ]) {
      await db.query(
        'INSERT INTO memories(id,project_id,handle,title,content,memory_type_id) VALUES($1,$2,$3,$3,$4,$5)',
        [id(handle), id('project:' + project), handle, target, id('type')],
      );
      await db.query(
        'INSERT INTO collection_memories(collection_id,memory_id) VALUES($1,$2)',
        [id(`collection:project:${project}:${collection}`), id(handle)],
      );
    }
    try {
      for (const q of ['Release checklist', target]) {
        const response = await app.inject({
          url:
            '/api/search?' +
            new URLSearchParams({
              q,
              team_id: id('team:search'),
              project_ids: id('project:editor'),
            }),
        });
        expect(response.statusCode, response.body).toBe(200);
        const rows = response.json().memories;
        if (q === target)
          expect(rows.map((row: any) => row.id)).toEqual([id('url-b')]);
        else expect(rows.map((row: any) => row.handle)).toEqual([]);
        expect(rows.some((row: any) => row.path.includes('discovery'))).toBe(
          false,
        );
        expect(response.json().meta.backends.sort()).toEqual([
          'collections',
          'memories',
        ]);
      }
      const degraded = await searchTeamSpace('xyzzynothinghere', {
        teamId: id('team:search'),
        mode: 'hybrid',
        limit: 10,
        offset: 100,
      });
      expect(degraded.memories).toEqual([]);
      expect(degraded.meta.memory_pagination.has_more).toBe(false);
      expect(degraded.meta.memory_pagination.total_count_is_exact).toBe(false);
      expect(
        (
          await app.inject({
            url:
              '/api/search?' +
              new URLSearchParams({ q: 'Release', team_id: '-'.repeat(36) }),
          })
        ).statusCode,
      ).toBe(400);
    } finally {
      await app.close();
    }
  });
  it('creates and links homes atomically and exposes only visible membership counts on generic routes', async () => {
    const app = Fastify();
    app.register(teamSpaceRoutes, { prefix: '/api/session-teams/:id/space' });
    app.register(collectionRoutes, {
      prefix: '/api/session-teams/:projectId/collections',
      teamOwned: true,
    });
    app.register(globalCollectionsRoute, { prefix: '/api/collections' });
    try {
      const owned = id('collection:team:search:team-playbook');
      const list = await app.inject({
        url: `/api/session-teams/${id('team:search')}/collections`,
      });
      expect(list.statusCode, list.body).toBe(200);
      expect(
        list.json().collections.find((row: any) => row.id === owned)
          .memory_count,
      ).toBe(2);
      const detail = await app.inject({
        url: `/api/session-teams/${id('team:search')}/collections/${owned}`,
      });
      expect(detail.statusCode, detail.body).toBe(200);
      expect(detail.json().collection.memories).toHaveLength(2);
      expect(
        detail
          .json()
          .collection.memories.find((row: any) => row.handle === 'owned-tie')
          .project_id,
      ).toBe(id('project:editor'));
      fixture.blockPooledWhileLeased = true;
      const created = await app.inject({
        method: 'POST',
        url: `/api/session-teams/${id('team:search')}/space/collections`,
        payload: {
          name: 'Project home',
          handle: 'atomic-project-home',
          project_id: id('project:editor'),
        },
      });
      expect(created.statusCode, created.body).toBe(201);
      expect(fixture.leased).toBe(0);
      fixture.blockPooledWhileLeased = false;
      const collection = created.json().collection;
      expect(collection.home.kind).toBe('project');
      const linked = await app.inject({
        url: `/api/session-teams/${id('team:search')}/space?q=atomic-project-home`,
      });
      expect(linked.json().collections[0].relationship).toBe('linked');
      expect(
        (
          await app.inject({
            method: 'DELETE',
            url: `/api/session-teams/${id('team:search')}/space/links/${owned}`,
          })
        ).statusCode,
      ).toBe(409);
      expect(
        (
          await app.inject({
            method: 'DELETE',
            url: `/api/session-teams/${id('team:search')}/space/links/${collection.id}`,
          })
        ).statusCode,
      ).toBe(204);
      expect(
        (await app.inject({ url: `/api/collections/${collection.id}` }))
          .statusCode,
      ).toBe(200);
    } finally {
      fixture.blockPooledWhileLeased = false;
      await app.close();
    }
  });
  it('keeps stronger semantic evidence first, uses ownership for ties and rechecks vector eligibility', async () => {
    fixture.offline = false;
    try {
      fixture.scores = [
        { id: id('memory:owned-weak'), score: 0.7 },
        { id: id('memory:linked-strong'), score: 0.9 },
        { id: id('memory:hidden-inside-visible'), score: 1 },
        { id: id('memory:unlinked-match'), score: 1 },
      ];
      const options = {
        teamId: id('team:search'),
        mode: 'semantic' as const,
        limit: 20,
        offset: 0,
      };
      const strong = await searchTeamSpace('credential renewal', options);
      expect(strong.memories.map((row: any) => row.handle)).toEqual([
        'linked-strong',
        'owned-weak',
      ]);
      fixture.scores = [
        { id: id('memory:linked-tie'), score: 0.88 },
        { id: id('memory:owned-tie'), score: 0.88 },
      ];
      expect(
        (await searchTeamSpace('release', options)).memories.map(
          (row: any) => row.handle,
        ),
      ).toEqual(['owned-tie', 'linked-tie']);
      fixture.scores = [
        { id: id('memory:linked-tie'), score: 0.9 },
        { id: id('memory:owned-tie'), score: 0.89 },
      ];
      expect(
        (
          await searchTeamSpace('Release checklist', {
            ...options,
            mode: 'hybrid',
          })
        ).memories[0].handle,
      ).toBe('owned-tie');
    } finally {
      fixture.offline = true;
      fixture.scores = [];
    }
  });
  it('global collection lookup ranks exact handles/names before paging and preserves project-home scope', async () => {
    const app = Fastify();
    app.register(unifiedSearch, { prefix: '/api/search' });
    try {
      const get = async (offset: number, project?: string) =>
        (
          await app.inject({
            url:
              '/api/search?' +
              new URLSearchParams({
                q: 'Team playbook',
                backends: 'collections',
                limit: '1',
                offset: String(offset),
                ...(project ? { project } : {}),
              }),
          })
        ).json();
      const first = await get(0),
        second = await get(1);
      expect(first.collections[0].name).toBe('Team playbook');
      expect(second.collections[0].name).toBe('Team playbook');
      expect(first.collections[0].id).not.toBe(second.collections[0].id);
      expect(first.meta.collection_pagination).toMatchObject({ total_count: 2, limit: 1, offset: 0, has_more: true });
      expect(second.meta.collection_pagination).toMatchObject({ total_count: 2, limit: 1, offset: 1, has_more: false });
      expect((await get(2)).meta.collection_pagination).toMatchObject({ total_count: 2, offset: 2, has_more: false });
      expect((await get(0, 'editor')).collections[0].home.kind).toBe('project');
      expect((await get(0, 'hidden')).collections).toHaveLength(0);
    } finally {
      await app.close();
    }
  });
});
