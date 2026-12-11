import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { Pool } from 'pg';
import { hostname } from 'node:os';
import { randomUUID } from 'node:crypto';
import { TEST_DATABASE_URL } from '../setup';
import {
  browserMigrationFiles,
  browserMigrationSQL,
} from '../helpers/browser-tabs-fixture';

const fixture = vi.hoisted(() => ({
  pool: null as any,
  schema: '',
  chrome: vi.fn(),
  machine: 'sessions-fixture-' + Date.now(),
}));
vi.mock('node:os', () => ({ hostname: () => fixture.machine }));
vi.mock('../../src/db/client', () => ({
  getClient: async () => {
    const client = await fixture.pool.connect();
    return {
      query: (sql: string, values?: unknown[]) =>
        client.query(sql.replaceAll('browser.', fixture.schema + '.'), values),
      release: () => client.release(),
    };
  },
  query: async (sql: string, values?: unknown[]) =>
    (
      await fixture.pool.query(
        sql.replaceAll('browser.', fixture.schema + '.'),
        values,
      )
    ).rows,
}));
vi.mock('../../src/services/chrome-parking', () => ({
  chromeParking: fixture.chrome,
  RestorePaused: class extends Error {},
}));
import {
  listSessions,
  sessionAction,
} from '../../src/services/browser-tab-sessions';
import { persistScan, transaction } from '../../src/services/browser-tab-store';
import { parkingAction } from '../../src/services/browser-tab-parking';
import { parkingStatus } from '../../src/services/browser-tab-parking';

let pages: string[] = [];
let states: string[] = [];
const local = hostname();
beforeAll(async () => {
  fixture.schema = 'tabs_sessions_' + Date.now();
  fixture.pool = new Pool({ connectionString: TEST_DATABASE_URL, max: 6 });
  for (const file of browserMigrationFiles)
    await fixture.pool.query(browserMigrationSQL(file, fixture.schema));
  const capture = await transaction((db) =>
    persistScan(db, {
      machine: local,
      observed_at: new Date(),
      chrome_launch: 'fixture-launch',
      front_window_id: '1',
      source: 'manual',
      outcome: 'ok',
      message: null,
      tabs: [1, 2, 3].map((index) => ({
        tab_id: String(index),
        window_id: '1',
        window_position: 1,
        tab_position: index,
        title: 'Page ' + index,
        url: 'https://example.com/' + index + '?q=' + index + '#exact',
        selected: index === 1,
      })),
    }),
  );
  states = capture.state_ids;
  pages = (
    await fixture.pool.query(
      `SELECT page_id::text FROM ${fixture.schema}.tab_states WHERE id=ANY($1::bigint[]) ORDER BY tab_position`,
      [states],
    )
  ).rows.map((row: any) => row.page_id);
});
afterAll(async () => {
  if (fixture.pool) {
    await fixture.pool.query(`DROP SCHEMA IF EXISTS ${fixture.schema} CASCADE`);
    await fixture.pool.end();
  }
});
const read = async (id: string) =>
  (await listSessions()).sessions.find((session: any) => session.id === id);

it('saves a custom arrangement, moves tabs across windows, and undoes removal without changing captures', async () => {
  const created = await sessionAction({
    action: 'create',
    name: 'Work',
    page_ids: pages.slice(0, 2),
  });
  const id = created.id!;
  await sessionAction({ action: 'add-window', id });
  let session = await read(id);
  const tab = session.windows[0].tabs[0];
  await sessionAction({
    action: 'move-tab',
    id,
    tab_id: tab.id,
    window_id: session.windows[1].id,
    position: 1,
  });
  session = await read(id);
  expect(session.windows.map((window: any) => window.tabs.length)).toEqual([
    1, 1,
  ]);
  await sessionAction({ action: 'remove-tab', id, tab_id: tab.id });
  expect((await read(id)).windows[1].tabs).toHaveLength(0);
  await sessionAction({ action: 'undo-remove-tab', id, tab_id: tab.id });
  expect((await read(id)).windows[1].tabs[0].url).toBe(
    'https://example.com/1?q=1#exact',
  );
  const copy = await sessionAction({ action: 'copy', id });
  expect(
    (await read(copy.id!)).windows.map((window: any) => window.tabs.length),
  ).toEqual([1, 1]);
  await sessionAction({
    action: 'update',
    id,
    name: 'Renamed',
    labels: ['khef', 'design'],
    notes: 'Saved exact addresses',
  });
  expect((await read(id)).labels).toEqual(['khef', 'design']);
  expect(
    (
      await fixture.pool.query(
        `SELECT count(*) FROM ${fixture.schema}.capture_items`,
      )
    ).rows[0].count,
  ).toBe('3');
});

it('creates independent restore snapshots, replays request IDs once, and retains history beyond ten completions', async () => {
  const id = (
    await sessionAction({
      action: 'create',
      name: 'Repeatable',
      page_ids: [pages[0]],
    })
  ).id!;
  const request = randomUUID();
  const first = await sessionAction({
    action: 'restore',
    id,
    request_id: request,
  });
  expect(first.created).toBe(true);
  const tab = (await read(id)).windows[0].tabs[0];
  await sessionAction({ action: 'remove-tab', id, tab_id: tab.id });
  const items = await fixture.pool.query(
    `SELECT s.exact_url FROM ${fixture.schema}.parking_items i JOIN ${fixture.schema}.parking_windows w ON w.id=i.parking_window_id JOIN ${fixture.schema}.tab_states s ON s.id=i.original_state_id WHERE w.batch_id=$1`,
    [first.batch_id],
  );
  expect(items.rows[0].exact_url).toBe('https://example.com/1?q=1#exact');
  await fixture.pool.query(
    `UPDATE ${fixture.schema}.parking_batches SET phase='restored',finished_at=now() WHERE id=$1`,
    [first.batch_id],
  );
  expect(
    await sessionAction({ action: 'restore', id, request_id: request }),
  ).toMatchObject({ created: false, batch_id: first.batch_id });
  await sessionAction({ action: 'undo-remove-tab', id, tab_id: tab.id });
  for (let index = 0; index < 11; index++) {
    const attempt = await sessionAction({
      action: 'restore',
      id,
      request_id: randomUUID(),
    });
    await fixture.pool.query(
      `UPDATE ${fixture.schema}.parking_batches SET phase='restored',finished_at=now() WHERE id=$1`,
      [attempt.batch_id],
    );
  }
  expect((await read(id)).restore_count).toBe(12);
  expect(
    await sessionAction({ action: 'restore', id, request_id: request }),
  ).toMatchObject({ created: false, batch_id: first.batch_id });
});

it('keeps custom state local even after another machine captures a newer variant', async () => {
  await transaction((db) =>
    persistScan(db, {
      machine: 'other-mac',
      observed_at: new Date(Date.now() + 60000),
      chrome_launch: 'remote',
      front_window_id: '1',
      source: 'manual',
      outcome: 'ok',
      message: null,
      tabs: [
        {
          tab_id: '1',
          window_id: '1',
          window_position: 1,
          tab_position: 1,
          title: 'Remote title',
          url: 'https://example.com/1?q=1#exact',
          selected: true,
        },
      ],
    }),
  );
  const id = (await sessionAction({ action: 'create', page_ids: [pages[0]] }))
    .id!;
  expect((await read(id)).windows[0].tabs[0].title).toBe('Page 1');
  const remote = (
    await fixture.pool.query(
      `INSERT INTO ${fixture.schema}.saved_sessions(kind,machine,name) VALUES('custom','other-mac','Remote') RETURNING id`,
    )
  ).rows[0].id;
  expect(
    (await listSessions('other-mac')).sessions.some(
      (session: any) => session.id === remote,
    ),
  ).toBe(true);
  expect(
    (await listSessions()).sessions.some(
      (session: any) => session.id === remote,
    ),
  ).toBe(false);
  await expect(
    sessionAction({ action: 'update', id: remote, name: 'Wrong host' }),
  ).rejects.toThrow('Session not found');
});

it('snapshots parked and kept identities before pruning, and never revives a removed saved tab', async () => {
  const batch = (
    await fixture.pool.query(
      `INSERT INTO ${fixture.schema}.parking_batches(machine,phase,session_name,session_labels) VALUES($1,'parking','Parked work',ARRAY['home']) RETURNING id`,
      [local],
    )
  ).rows[0].id;
  const window = (
    await fixture.pool.query(
      `INSERT INTO ${fixture.schema}.parking_windows(batch_id,original_window_id,original_position) VALUES($1,'1',1) RETURNING id`,
      [batch],
    )
  ).rows[0].id;
  await fixture.pool.query(
    `INSERT INTO ${fixture.schema}.parking_items(parking_window_id,original_state_id,status,keep_reason) VALUES($1,$2,'kept','selected'),($1,$3,'ready',NULL)`,
    [window, states[0], states[1]],
  );
  await fixture.pool.query(
    `UPDATE ${fixture.schema}.parking_items SET status='closed' WHERE parking_window_id=$1 AND original_state_id=$2`,
    [window, states[1]],
  );
  const session = (await listSessions()).sessions.find(
    (session: any) => session.source_batch_id === batch,
  );
  expect(session.name).toBe('Parked work');
  expect(session.kept_count).toBe(1);
  expect(session.kept_tabs[0]).toMatchObject({
    state_id: states[0],
    reason: 'selected',
    window_position: 1,
  });
  const tab = session.windows[0].tabs[0];
  await sessionAction({ action: 'remove-tab', id: session.id, tab_id: tab.id });
  await fixture.pool.query(
    `UPDATE ${fixture.schema}.parking_items SET status='restoring' WHERE parking_window_id=$1 AND original_state_id=$2`,
    [window, states[1]],
  );
  expect((await read(session.id)).windows[0].tabs).toHaveLength(0);
  await fixture.pool.query(
    `UPDATE ${fixture.schema}.parking_batches SET phase='restored',finished_at=now() WHERE id=$1`,
    [batch],
  );
  await fixture.pool.query(
    `DELETE FROM ${fixture.schema}.parking_batches WHERE id=$1`,
    [batch],
  );
  expect((await read(session.id)).kept_tabs).toHaveLength(1);
  await sessionAction({
    action: 'undo-remove-tab',
    id: session.id,
    tab_id: tab.id,
  });
  expect((await read(session.id)).windows[0].tabs[0].url).toBe(
    'https://example.com/2?q=2#exact',
  );
});

it('validates labels, scopes window/tab identifiers, and serializes conflicting restore requests', async () => {
  const id = (await sessionAction({ action: 'create', page_ids: [pages[1]] }))
    .id!;
  await expect(
    sessionAction({ action: 'update', id, labels: ['Home', 'home'] }),
  ).rejects.toThrow('distinct');
  await expect(
    sessionAction({ action: 'remove-tab', id, tab_id: '9999999' }),
  ).rejects.toThrow('not found');
  await expect(
    sessionAction({
      action: 'restore',
      id,
      request_id: randomUUID(),
      window_id: '9999999',
    }),
  ).rejects.toThrow('not found');
  const results = await Promise.allSettled([
    sessionAction({ action: 'restore', id, request_id: randomUUID() }),
    sessionAction({ action: 'restore', id, request_id: randomUUID() }),
  ]);
  expect(
    results.filter((result) => result.status === 'fulfilled'),
  ).toHaveLength(1);
  const result = results.find(
    (result) => result.status === 'fulfilled',
  ) as PromiseFulfilledResult<any>;
  await fixture.pool.query(
    `UPDATE ${fixture.schema}.parking_batches SET phase='restored',finished_at=now() WHERE id=$1`,
    [result.value.batch_id],
  );
});

it('uses one explicit current-window destination and executes the worker without mutating its source session', async () => {
  const id = (await sessionAction({ action: 'create', page_ids: [pages[0]] }))
    .id!;
  fixture.chrome.mockResolvedValue({
    instance: 'new-launch',
    windows: [{ id: 'current', position: 1 }],
  });
  const result = await sessionAction({
    action: 'restore',
    id,
    request_id: randomUUID(),
    mode: 'current_window',
  });
  const windows = (
    await fixture.pool.query(
      `SELECT * FROM ${fixture.schema}.parking_windows WHERE batch_id=$1`,
      [result.batch_id],
    )
  ).rows;
  expect(windows).toHaveLength(1);
  expect(windows[0]).toMatchObject({
    restore_launch: 'new-launch',
    restore_window_id: 'current',
  });
  fixture.chrome.mockImplementation(async (action: string) => {
    if (action === 'allocate') return { alreadyOpen: true };
    if (action === 'windows')
      return { instance: 'new-launch', windows: [{ id: 'current' }] };
    throw Error('Unexpected bridge action: ' + action);
  });
  await parkingAction('restore', result.batch_id);
  expect((await read(id)).windows[0].tabs).toHaveLength(1);
  expect((await read(id)).restore_count).toBe(1);
});

it('reconciles an orphaned restore by batch ID and preserves a pending Stop before any Chrome call', async () => {
  const id = (await sessionAction({ action: 'create', page_ids: [pages[0]] }))
    .id!;
  const result = await sessionAction({
    action: 'restore',
    id,
    request_id: randomUUID(),
  });
  expect((await parkingStatus(local, true)).worker_active).toBe(false);
  await fixture.pool.query(
    `UPDATE ${fixture.schema}.parking_batches SET pause_requested_at=now(),pause_reason='user-stop' WHERE id=$1`,
    [result.batch_id],
  );
  fixture.chrome.mockClear();
  const status = await parkingAction('resume', result.batch_id);
  expect(status.batch.phase).toBe('stopped');
  expect(fixture.chrome).not.toHaveBeenCalled();
  await fixture.pool.query(
    `UPDATE ${fixture.schema}.parking_batches SET phase='restoring',pause_requested_at=NULL,pause_reason=NULL WHERE id=$1`,
    [result.batch_id],
  );
  await parkingAction('resume', result.batch_id);
  expect((await read(id)).restore_count).toBe(1);
});

it('reports real worker ownership without acquiring or leaking the worker lock', async () => {
  const client = await fixture.pool.connect();
  try {
    expect((await parkingStatus(local, true)).worker_active).toBe(false);
    await client.query('SELECT pg_advisory_lock(hashtextextended($1,0))', [
      'browser.parking:' + local,
    ]);
    expect((await parkingStatus(local, true)).worker_active).toBe(true);
    expect((await parkingStatus('another-fixture-machine', true)).worker_active).toBe(false);
    await client.query('SELECT pg_advisory_unlock(hashtextextended($1,0))', [
      'browser.parking:' + local,
    ]);
    expect((await parkingStatus(local, true)).worker_active).toBe(false);
  } finally {
    await client.query('SELECT pg_advisory_unlock_all()');
    client.release();
  }
});

it('binds restore retries to exact mode and window scope, with paused attempts requiring explicit continuation', async () => {
  const id = (await sessionAction({ action: 'create', page_ids: [pages[0]] }))
    .id!;
  const window = (await read(id)).windows[0].id;
  const request_id = randomUUID();
  const first = await sessionAction({
    action: 'restore',
    id,
    request_id,
    window_id: window,
  });
  await expect(
    sessionAction({ action: 'restore', id, request_id }),
  ).rejects.toThrow('selection or mode');
  await expect(
    sessionAction({
      action: 'restore',
      id,
      request_id,
      window_id: window,
      mode: 'current_window',
    }),
  ).rejects.toThrow('selection or mode');
  expect(
    await sessionAction({
      action: 'restore',
      id,
      request_id,
      window_id: window,
    }),
  ).toMatchObject({ created: false, resume: true });
  await fixture.pool.query(
    `UPDATE ${fixture.schema}.parking_batches SET phase='paused' WHERE id=$1`,
    [first.batch_id],
  );
  expect(
    await sessionAction({
      action: 'restore',
      id,
      request_id,
      window_id: window,
    }),
  ).toMatchObject({ created: false, resume: false });
  await parkingAction('restore', first.batch_id);
});

it('places only confirmed parked pages in the chosen collection and retains the intent after partial progress', async () => {
  const topic = (
    await fixture.pool.query(
      `INSERT INTO ${fixture.schema}.topics(name) VALUES('Parked collection') RETURNING id`,
    )
  ).rows[0].id;
  const batch = (
    await fixture.pool.query(
      `INSERT INTO ${fixture.schema}.parking_batches(machine,phase,session_collection_id) VALUES($1,'parking',$2) RETURNING id`,
      [local, topic],
    )
  ).rows[0].id;
  const window = (
    await fixture.pool.query(
      `INSERT INTO ${fixture.schema}.parking_windows(batch_id,original_window_id,original_position) VALUES($1,'1',1) RETURNING id`,
      [batch],
    )
  ).rows[0].id;
  await fixture.pool.query(
    `INSERT INTO ${fixture.schema}.parking_items(parking_window_id,original_state_id,status,keep_reason) VALUES($1,$2,'kept','selected'),($1,$3,'ready',NULL),($1,$4,'ready',NULL)`,
    [window, ...states],
  );
  await fixture.pool.query(
    `UPDATE ${fixture.schema}.parking_items SET status='closed' WHERE parking_window_id=$1 AND original_state_id=$2`,
    [window, states[1]],
  );
  let placed = (
    await fixture.pool.query(
      `SELECT page_id::text FROM ${fixture.schema}.page_topics WHERE topic_id=$1`,
      [topic],
    )
  ).rows;
  expect(placed.map((row: any) => row.page_id)).toEqual([pages[1]]);
  await fixture.pool.query(
    `UPDATE ${fixture.schema}.parking_items SET status='closed' WHERE parking_window_id=$1 AND original_state_id=$2`,
    [window, states[2]],
  );
  placed = (
    await fixture.pool.query(
      `SELECT page_id::text FROM ${fixture.schema}.page_topics WHERE topic_id=$1 ORDER BY page_id`,
      [topic],
    )
  ).rows;
  expect(placed.map((row: any) => row.page_id)).toEqual(pages.slice(1));
  await fixture.pool.query(
    `UPDATE ${fixture.schema}.parking_batches SET phase='parked' WHERE id=$1`,
    [batch],
  );
});
