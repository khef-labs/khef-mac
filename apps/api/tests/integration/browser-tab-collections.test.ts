import { beforeAll, afterAll, expect, it, vi } from 'vitest';
import { Pool } from 'pg';
import Fastify from 'fastify';
import { TEST_DATABASE_URL } from '../setup';
import {
  browserMigrationFiles,
  browserMigrationSQL,
} from '../helpers/browser-tabs-fixture';
import { persistScan, transaction } from '../../src/services/browser-tab-store';
import { collectionRoutes } from '../../src/routes/browser-tab-collections';

const state = vi.hoisted(() => ({ pool: null as Pool | null, schema: '' }));
vi.mock('../../src/db/client', () => ({
  query: async (sql: string, params: unknown[]) =>
    (
      await state.pool!.query(
        sql.replaceAll('browser.', state.schema + '.'),
        params,
      )
    ).rows,
  getClient: async () => {
    const db = await state.pool!.connect();
    return {
      query: (sql: string, params?: unknown[]) =>
        db.query(sql.replaceAll('browser.', state.schema + '.'), params),
      release: () => db.release(),
    };
  },
}));
const app = Fastify();
let p1: string, p2: string;
beforeAll(async () => {
  state.schema = 'test_tab_collections_' + process.pid + '_' + Date.now();
  state.pool = new Pool({ connectionString: TEST_DATABASE_URL });
  for (const name of browserMigrationFiles)
    await state.pool.query(browserMigrationSQL(name, state.schema));
  await transaction((db) =>
    persistScan(db, {
      machine: 'Fixture',
      observed_at: new Date(),
      chrome_launch: 'launch',
      front_window_id: '1',
      source: 'manual',
      outcome: 'ok',
      message: null,
      tabs: ['a', 'b'].map((title, index) => ({
        url: 'https://docs.test/' + title,
        title,
        window_id: '1',
        tab_id: String(index + 1),
        window_position: 1,
        tab_position: index + 1,
        selected: index === 0,
      })),
    }),
  );
  const seed = await state.pool.query(
    'SELECT id FROM ' + state.schema + '.pages ORDER BY identity_url',
  );
  [p1, p2] = seed.rows.map((r) => r.id);
  await app.register(collectionRoutes);
});
afterAll(async () => {
  await app.close();
  if (state.pool) {
    await state.pool.query(
      'DROP SCHEMA IF EXISTS ' + state.schema + ' CASCADE',
    );
    await state.pool.end();
  }
});
const post = (url: string, payload: any) =>
  app.inject({ method: 'POST', url, payload });
async function create(name: string, parent_id: string | null = null) {
  const r = await post('/collections', { name, parent_id });
  expect(r.statusCode, r.body).toBe(200);
  return String(r.json().id);
}
async function contents(id: string) {
  const res = await app.inject({
    method: 'GET',
    url: '/collections/' + id + '/pages?machine=Fixture',
  });
  expect(res.statusCode, res.body).toBe(200);
  return res
    .json()
    .pages.map((p: any) => ({ id: p.page_id, position: p.position }));
}
it('places bulk references atomically, handles retries/concurrency, and removes only requested memberships', async () => {
  const a = await create('Work'),
    b = await create('Docs', a);
  const add = (ids: string[]) =>
    post('/collections/place', { page_ids: ids, collection_id: a });
  const responses = await Promise.all([add([p1, p1]), add([p1, p2])]);
  expect(responses.map((r) => r.statusCode)).toEqual([200, 200]);
  expect(responses.flatMap((r) => r.json().inserted).sort()).toEqual(
    [p1, p2].sort(),
  );
  expect(await contents(a)).toHaveLength(2);
  expect(await contents(b)).toEqual([]);
  await post('/collections/remove', { collection_id: a, page_ids: [p2] });
  expect((await add([p2, '999999'])).statusCode).toBe(409);
  expect((await contents(a)).map((r: any) => r.id)).toEqual([p1]);
  const from = { kind: 'page', id: p1 };
  await post('/collections/place', { collection_id: b, page_ids: [p1] });
  const mv = await post('/collections/move', {
    item: from,
    source: a,
    destination: b,
  });
  expect(mv.statusCode, mv.body).toBe(200);
  expect(await contents(a)).toEqual([]);
  expect((await contents(b)).map((r: any) => r.id)).toEqual([p1]);
});
it('reorders folders among pages and rejects cycles, stale moves and sibling name collisions', async () => {
  const a = await create('Reading');
  await post('/collections/place', { collection_id: a, page_ids: [p1, p2] });
  const b = await create('Papers', a);
  const relocate = (
    item: any,
    source: string | null,
    destination: string | null,
    before?: any,
  ) => post('/collections/move', { item, source, destination, before });
  const r = await relocate({ kind: 'folder', id: b }, a, a, {
    kind: 'page',
    id: p2,
  });
  expect(r.statusCode, r.body).toBe(200);
  expect(await contents(a)).toEqual([
    { id: p1, position: 0 },
    { id: p2, position: 2 },
  ]);
  expect((await relocate({ kind: 'folder', id: a }, null, b)).statusCode).toBe(
    409,
  );
  expect((await relocate({ kind: 'page', id: p2 }, b, a)).statusCode).toBe(409);
  expect(
    (
      await relocate({ kind: 'page', id: p1 }, a, a, {
        kind: 'page',
        id: '999999',
      })
    ).statusCode,
  ).toBe(409);
  expect(
    (await post('/collections', { name: 'pApErS', parent_id: a })).statusCode,
  ).toBe(409);
  expect(
    (await app.inject({ method: 'DELETE', url: '/collections/' + a }))
      .statusCode,
  ).toBe(409);
  expect((await relocate({ kind: 'folder', id: b }, a, null)).statusCode).toBe(
    200,
  );
  expect(
    (await app.inject({ method: 'DELETE', url: '/collections/' + a }))
      .statusCode,
  ).toBe(200);
});
it('placement undo cannot remove a reference that another action re-created', async () => {
  const folder = await create('Placement undo');
  const body = { collection_id: folder, page_ids: [p1, p2] };
  const first = (await post('/collections/place', body)).json();
  expect(first.inserted.sort()).toEqual([p1, p2].sort());
  await post('/collections/remove', { ...body, page_ids: [p2] });
  await post('/collections/place', { ...body, page_ids: [p2] });
  const reverted = await post('/collections/remove', {
    ...body,
    undo_token: first.undo_token,
  });
  expect(reverted.json().removed).toBe(1);
  expect((await contents(folder)).map((p: any) => p.id)).toEqual([p2]);
  expect(
    (await post('/collections/remove', { ...body, undo_token: null }))
      .statusCode,
  ).toBe(409);
});
