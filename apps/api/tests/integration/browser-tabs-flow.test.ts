import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { Pool } from 'pg';
import Fastify from 'fastify';
import browserTabRoutes from '../../src/routes/browser-tabs';
import { TEST_DATABASE_URL } from '../setup';
import { browserMigrationFiles, browserMigrationSQL } from '../helpers/browser-tabs-fixture';

const fixture = vi.hoisted(() => ({
  run: vi.fn(),
  pool: null as any,
  schema: '',
  failDestination: false,
  failSelectionCommit: false,
  afterSelectionCommit: null as null | (() => Promise<void>),
}));
const platformDescriptor = Object.getOwnPropertyDescriptor(
  process,
  'platform',
)!;
vi.mock('node:child_process', () => ({
  execFile: Object.assign(() => {}, {
    [Symbol.for('nodejs.util.promisify.custom')]: fixture.run,
  }),
}));
vi.mock('../../src/db/client', () => ({
  getClient: async () => {
    const client = await fixture.pool.connect();
    return {
      query: async (sql: string, values: unknown[]) => {
        if (fixture.failSelectionCommit && sql === 'COMMIT') {
          fixture.failSelectionCommit = false;
          throw Error('Injected selection commit failure');
        }
        if (
          fixture.failDestination &&
          sql.startsWith('UPDATE browser.parking_windows SET restore_launch=')
        ) {
          fixture.failDestination = false;
          throw Error('Injected destination write failure');
        }
        const result = await client.query(
          sql.replaceAll('browser.', fixture.schema + '.'),
          values,
        );
        if (sql === 'COMMIT' && fixture.afterSelectionCommit) {
          const hook = fixture.afterSelectionCommit;
          fixture.afterSelectionCommit = null;
          await hook();
        }
        return result;
      },
      release: (destroy?: boolean) => client.release(destroy),
    };
  },
  query: async (sql: string, values: unknown[]) =>
    (
      await fixture.pool.query(
        sql.replaceAll('browser.', fixture.schema + '.'),
        values,
      )
    ).rows,
}));
import {
  captureTabs,
  captureScript,
  readCaptures,
} from '../../src/services/browser-tabs';
import {
  latestTabs,
  listTopics,
  saveTopic,
  pageMembership,
  searchTabs,
} from '../../src/services/browser-tab-catalog';
import {
  parkingAction,
  parkingStatus,
} from '../../src/services/browser-tab-parking';
import {
  classifyRestoreMarkers,
  parseRestoreMarker,
} from '../../src/services/browser-tab-markers';
import { getClient } from '../../src/db/client';
import { createOpenTabDedupService } from '../../src/services/browser-tab-dedup';

beforeAll(async () => {
  Object.defineProperty(process, 'platform', {
    ...platformDescriptor,
    value: 'darwin',
  });
  fixture.schema = 'review_flow_' + Date.now();
  fixture.pool = new Pool({ connectionString: TEST_DATABASE_URL, max: 5 });
  for (const name of browserMigrationFiles) {
    await fixture.pool.query(browserMigrationSQL(name, fixture.schema));
  }
});
afterAll(async () => {
  Object.defineProperty(process, 'platform', platformDescriptor);
  if (fixture.pool) {
    await fixture.pool.query(`DROP SCHEMA IF EXISTS ${fixture.schema} CASCADE`);
    await fixture.pool.end();
  }
});
const job = '00000000-0000-4000-8000-000000000001';
const snapshot = {
  instance: 'launch-one',
  front_window_id: 'w1',
  tabs: [
    {
      tab_id: '1',
      window_id: 'w1',
      window_position: 1,
      tab_position: 1,
      title: 'Docs',
      url: 'https://EXAMPLE.com:443/docs?account=1#part',
      selected: true,
    },
  ],
};

it('records denied attempt then success, replays completed jobs without scanning, and deduplicates overlapping replays', async () => {
  fixture.run.mockRejectedValueOnce({
    stderr: 'Not authorized (-1743)',
    message: 'Command failed ' + captureScript,
  });
  expect((await captureTabs(job)).outcome).toBe('denied');
  fixture.run.mockResolvedValue({ stdout: JSON.stringify(snapshot) });
  const [first, replay] = await Promise.all([
    captureTabs(job),
    captureTabs(job),
  ]);
  expect(first.outcome).toBe('ok');
  expect(replay.id).toBe(first.id);
  expect(fixture.run).toHaveBeenCalledTimes(2);
  expect(
    (
      await fixture.pool.query(
        `SELECT outcome FROM ${fixture.schema}.captures WHERE job_id=$1 ORDER BY observed_at`,
        [job],
      )
    ).rows.map((r: any) => r.outcome),
  ).toEqual(['denied', 'ok']);
  const machine = (
    await fixture.pool.query(
      `SELECT machine FROM ${fixture.schema}.captures LIMIT 1`,
    )
  ).rows[0].machine;
  const latest = await latestTabs(machine);
  expect(latest.tabs).toHaveLength(1);
  expect((latest.tabs[0] as any).selected).toBe(true);
  const captures = await readCaptures(
    new Date(Date.now() - 60000),
    new Date(Date.now() + 60000),
    machine,
  );
  expect(captures[1].tabs[0].url).toBe(
    'https://example.com/docs?account=1#part',
  );
});
it('catalog preserves hierarchy counts, scopes substring search, and historical title matches are page-deduplicated', async () => {
  const machine = (
    await fixture.pool.query(
      `SELECT machine FROM ${fixture.schema}.captures LIMIT 1`,
    )
  ).rows[0].machine;
  const page = (
    await fixture.pool.query(`SELECT id FROM ${fixture.schema}.pages LIMIT 1`)
  ).rows[0].id;
  const root = await saveTopic({ name: 'Work', parent_id: null, position: 0 });
  const child = await saveTopic({
    name: 'Reference',
    parent_id: root.id,
    position: 0,
  });
  await saveTopic({ name: 'Empty folder', parent_id: null, position: 1 });
  await pageMembership(page, root.id, 0);
  await pageMembership(page, child.id, 0);
  expect((await listTopics()).find((t: any) => t.id === root.id)).toMatchObject(
    { page_count: 1 },
  );
  expect((await searchTabs(machine, 'Reference', 'open')).results).toHaveLength(
    1,
  );
  expect((await searchTabs(machine, 'Docs', 'history')).results).toHaveLength(
    1,
  );
  expect(
    (await searchTabs(machine, 'Empty folder', 'topics')).results,
  ).toMatchObject([{ title: 'Empty folder', scope: 'topics' }]);
  expect((await searchTabs(machine, 'missing', 'all')).results).toHaveLength(0);
  await expect(
    saveTopic({ id: root.id, name: 'Work', parent_id: child.id, position: 0 }),
  ).rejects.toThrow();
});
it('a denied scan preserves the last known list with its time; known Chrome closure supersedes it', async () => {
  const machine = (
    await fixture.pool.query(
      `SELECT machine FROM ${fixture.schema}.captures LIMIT 1`,
    )
  ).rows[0].machine;
  fixture.run.mockRejectedValueOnce({ stderr: 'Not authorized (-1743)' });
  await captureTabs();
  expect((await latestTabs(machine)).tabs).toHaveLength(1);
  fixture.run.mockRejectedValueOnce({ stderr: 'CHROME_CLOSED' });
  const closed = await captureTabs();
  expect(closed.outcome).toBe('closed');
  expect((await latestTabs(machine)).tabs).toHaveLength(0);
});
it('durable parking retains exclusions and reconciles a created marker after its destination write failed', async () => {
  fixture.run.mockResolvedValue({
    stdout: JSON.stringify({
      ...snapshot,
      tabs: [
        ...snapshot.tabs,
        {
          ...snapshot.tabs[0],
          tab_id: '2',
          tab_position: 2,
          selected: false,
          url: 'https://example.org/park',
        },
        {
          ...snapshot.tabs[0],
          tab_id: '3',
          tab_position: 3,
          selected: false,
          url: 'chrome://extensions',
        },
      ],
    }),
  });
  const preview = await parkingAction('prepare');
  expect(preview.batch).toMatchObject({ kept: 2, total: 1, phase: 'preview' });
  let physicalAllocations = 0;
  let created = false;
  let fail = true;
  const chrome = vi.fn(async (action: string) => {
    if (action === 'park') return { closed: true };
    if (action === 'windows') return { instance: 'new-launch', windows: [] };
    if (action === 'allocate') {
      if (!created) {
        physicalAllocations++;
        created = true;
      }
      if (fail) {
        fixture.failDestination = true;
        fail = false;
      }
      return { instance: 'new-launch', window: 'new-window', id: 'new-tab' };
    }
    if (action === 'navigate') return { verified: true };
    throw Error(action);
  });
  const parked = await parkingAction(
    'park',
    preview.batch.id,
    {},
    chrome as any,
  );
  expect(parked.batch.phase).toBe('parked');
  const interrupted = await parkingAction(
    'restore',
    preview.batch.id,
    {},
    chrome as any,
  );
  expect(interrupted.batch.phase).toBe('paused');
  expect(interrupted.batch.remaining).toBe(1);
  const finished = await parkingAction(
    'restore',
    preview.batch.id,
    {},
    chrome as any,
  );
  expect(finished.batch).toBeNull();
  expect(finished.earlier[0]).toMatchObject({
    phase: 'restored',
    restored: 1,
    kept: 2,
  });
  expect(physicalAllocations).toBe(1);
});
it('pause is writable while restore owns its worker lock; allocated destinations survive pause and divergent URLs retain their identity', async () => {
  const preview = await parkingAction('prepare');
  const id = preview.batch.id;
  let release!: () => void, entered!: () => void;
  const enteredPromise = new Promise<void>((r) => (entered = r)),
    releasePromise = new Promise<void>((r) => (release = r));
  let occupied = true,
    allocations = 0;
  const chrome = vi.fn(async (action: string) => {
    if (action === 'park') return { closed: true };
    if (action === 'windows')
      return { instance: 'current', windows: [{ id: 'w1' }] };
    if (action === 'allocate') {
      allocations++;
      entered();
      await releasePromise;
      return { instance: 'current', window: 'w1', id: 'created' };
    }
    if (action === 'navigate')
      return occupied ? { occupied: true } : { verified: true };
    if (action === 'inspect')
      return {
        current: 'https://example.org/sign-in',
        instance: 'current',
        window: 'w1',
        id: 'created',
      };
    throw Error(action);
  });
  await parkingAction('park', id, {}, chrome as any);
  const restoring = parkingAction('restore', id, {}, chrome as any);
  await enteredPromise;
  await parkingAction('pause', id);
  release();
  const paused = await restoring;
  expect(paused.batch.phase).toBe('paused');
  expect(chrome.mock.calls.filter((c) => c[0] === 'navigate')).toHaveLength(0);
  const diverged = await parkingAction('restore', id, {}, chrome as any);
  expect(diverged.batch.pause_reason).toBe('destination-occupied');
  await parkingAction('restore', id, {}, chrome as any);
  expect(allocations).toBe(1);
  const window = diverged.batch.windows[0];
  const item = window.items.find(
    (i: any) => i.last_error_code === 'destination-occupied',
  );
  const options = { window_id: window.id, state_id: item.state_id };
  expect(
    await parkingAction('inspect', id, options, chrome as any),
  ).toMatchObject({ actual: 'https://example.org/sign-in' });
  const accepted = await parkingAction(
    'accept',
    id,
    { ...options, confirm_url: 'https://example.org/sign-in' },
    chrome as any,
  );
  expect(accepted.batch).toBeNull();
});

it('archives a parking confirmation when every eligible tab changed or became selected', async () => {
  const preview = await parkingAction('prepare');
  const chrome = vi.fn(async (action: string) =>
    action === 'park' ? { closed: false } : { exists: true },
  );
  const finished = await parkingAction(
    'park',
    preview.batch.id,
    {},
    chrome as any,
  );
  expect(finished.batch).toBeNull();
  expect(finished.earlier[0].remaining).toBe(0);
  expect(
    finished.earlier[0].windows
      .flatMap((w: any) => w.items)
      .every((i: any) => i.status === 'kept'),
  ).toBe(true);
});
it('restoring one search result touches only that parked item and leaves the batch available', async () => {
  fixture.run.mockResolvedValue({
    stdout: JSON.stringify({
      ...snapshot,
      tabs: [
        snapshot.tabs[0],
        {
          ...snapshot.tabs[0],
          tab_id: '2',
          tab_position: 2,
          selected: false,
          url: 'https://example.org/one',
        },
        {
          ...snapshot.tabs[0],
          tab_id: '3',
          tab_position: 3,
          selected: false,
          url: 'https://example.org/two',
        },
      ],
    }),
  });
  const preview = await parkingAction('prepare');
  let allocated = 0;
  const chrome = vi.fn(async (action: string) => {
    if (action === 'park') return { closed: true };
    if (action === 'windows') return { instance: 'current', windows: [] };
    if (action === 'allocate')
      return { instance: 'current', window: 'new', id: 'new-' + ++allocated };
    if (action === 'navigate') return { verified: true };
    throw Error(action);
  });
  const parked = await parkingAction(
    'park',
    preview.batch.id,
    {},
    chrome as any,
  );
  const item = parked.batch.windows[0].items.find(
    (i: any) => i.status === 'closed',
  );
  const partial = await parkingAction(
    'restore',
    preview.batch.id,
    { state_id: item.state_id },
    chrome as any,
  );
  expect(partial.batch).toMatchObject({
    remaining: 1,
    restored: 1,
    phase: 'parked',
  });
  expect(allocated).toBe(1);
  await parkingAction('discard', preview.batch.id);
});
it('topic opening uses a durable batch and a fresh destination rather than the original Chrome window', async () => {
  const page = (
    await fixture.pool.query(
      `SELECT id FROM ${fixture.schema}.pages WHERE identity_url='https://example.org/one'`,
    )
  ).rows[0].id;
  const opened = await parkingAction('open', undefined, { page_ids: [page] });
  expect(opened.batch.purpose).toBe('open-topic');
  const chrome = vi.fn(async (action: string, input: any) => {
    if (action === 'windows') return { instance: 'current', windows: [] };
    if (action === 'allocate') {
      expect(input.instance).toMatch(/^topic-open:/);
      return { instance: 'current', window: 'topic-window', id: 'topic-tab' };
    }
    if (action === 'navigate') return { verified: true };
    throw Error(action);
  });
  expect(
    (await parkingAction('restore', opened.batch.id, {}, chrome as any)).batch,
  ).toBeNull();
  expect(chrome.mock.calls.some((c) => c[0] === 'park')).toBe(false);
});

it('a concrete-tab parking preview excludes other tabs of the same scan', async () => {
  const state = (
    await fixture.pool.query(
      `SELECT id FROM ${fixture.schema}.tab_states WHERE exact_url='https://example.org/one' ORDER BY id DESC LIMIT 1`,
    )
  ).rows[0].id;
  const preview = await parkingAction('prepare', undefined, {
    state_ids: [state],
  });
  expect(preview.batch).toMatchObject({ ready: 1, kept: 2, total: 1 });
  expect(
    preview.batch.windows[0].items.filter((i: any) => i.status === 'ready'),
  ).toHaveLength(1);
  await parkingAction('cancel', preview.batch.id);
});

it('requires a local UI origin and capture header before privileged route actions', async () => {
  const app = Fastify();
  await app.register(browserTabRoutes, { prefix: '/api/browser-tabs' });
  await app.ready();
  const calls = fixture.run.mock.calls.length;
  try {
    const capabilities = await app.inject({
      method: 'GET',
      url: '/api/browser-tabs/parking/capabilities',
    });
    expect(capabilities.statusCode).toBe(200);
    expect(capabilities.json()).toMatchObject({
      keep_selection: true,
      confirm_action: 'park-selected',
      placeholder_cleanup: true,
    });
    for (const path of [
      '/capture',
      '/parking/prepare',
      '/parking/restore',
      '/parking/park-selected',
      '/parking/park-selected-cleanup',
      '/parking/delete',
      '/dedup/preview',
      '/dedup/confirm',
      '/dedup/cancel',
      '/topics',
      '/membership',
      '/library/delete',
      '/library/undo',
    ]) {
      for (const headers of [
        { host: 'localhost' },
        {
          host: 'localhost',
          origin: 'https://evil.example',
          'x-khef-capture': '1',
        },
        {
          host: 'foreign.example',
          origin: 'http://localhost:5174',
          'x-khef-capture': '1',
        },
      ]) {
        expect(
          (
            await app.inject({
              method: 'POST',
              url: '/api/browser-tabs' + path,
              headers,
              payload: {},
            })
          ).statusCode,
        ).toBe(403);
      }
    }
    expect(fixture.run.mock.calls.length).toBe(calls);
    const leaf = await saveTopic({
      name: 'Delete fixture',
      parent_id: null,
      position: 99,
    });
    const deleted = await app.inject({
      method: 'DELETE',
      url: '/api/browser-tabs/topics/' + leaf.id,
      headers: {
        host: 'localhost',
        origin: 'http://localhost:5174',
        'x-khef-capture': '1',
      },
    });
    expect(deleted.statusCode).toBe(200);
  } finally {
    await app.close();
  }
});

async function selectablePreview() {
  const base = snapshot.tabs[0];
  fixture.run.mockResolvedValue({
    stdout: JSON.stringify({
      ...snapshot,
      tabs: [
        base,
        {
          ...base,
          tab_id: '2',
          tab_position: 2,
          selected: false,
          url: 'https://example.org/identical',
          title: 'Duplicate',
        },
        { ...base, tab_id: '3', window_id: 'w2', window_position: 2 },
        {
          ...base,
          tab_id: '4',
          window_id: 'w2',
          window_position: 2,
          tab_position: 2,
          selected: false,
          url: 'https://example.org/identical',
          title: 'Duplicate',
        },
        {
          ...base,
          tab_id: '5',
          window_id: 'w2',
          window_position: 2,
          tab_position: 3,
          selected: false,
          url: 'chrome://extensions',
        },
        {
          ...base,
          tab_id: '6',
          window_id: 'w2',
          window_position: 2,
          tab_position: 4,
          selected: false,
          url: 'https://example.org/outside',
        },
      ],
    }),
  });
  const captured = await captureTabs();
  const targets = (
    await fixture.pool.query(
      `SELECT s.id FROM ${fixture.schema}.capture_items ci JOIN ${fixture.schema}.tab_states s ON s.id=ci.state_id JOIN ${fixture.schema}.tabs t ON t.id=s.tab_id WHERE ci.capture_id=$1 AND t.chrome_tab_id IN ('2','4')`,
      [captured.id],
    )
  ).rows.map((r: any) => String(r.id));
  const preview = await parkingAction('prepare', undefined, {
    state_ids: targets,
  });
  const eligible = preview.batch.windows.flatMap((w: any) =>
    w.items
      .filter((i: any) => i.status === 'ready')
      .map((i: any) => ({ ...i, window: w.original_window_id })),
  );
  expect(preview.batch).toMatchObject({ ready: 2, kept: 4 });
  expect(eligible.map((i: any) => i.url)).toEqual([
    'https://example.org/identical',
    'https://example.org/identical',
  ]);
  const oldState = (
    await fixture.pool.query(
      `SELECT id FROM ${fixture.schema}.tab_states WHERE id NOT IN (SELECT i.original_state_id FROM ${fixture.schema}.parking_items i JOIN ${fixture.schema}.parking_windows w ON w.id=i.parking_window_id WHERE w.batch_id=$1) LIMIT 1`,
      [preview.batch.id],
    )
  ).rows[0].id;
  return { preview, eligible, oldState: String(oldState) };
}

it.each([true, false])(
  'restores one exact URL for copies across windows (already open: %s)',
  async (alreadyOpen) => {
    const { preview, eligible } = await selectablePreview();
    const chrome = vi.fn(async (action: string) => {
      if (action === 'park') return { closed: true };
      if (action === 'windows') return { instance: 'launch', windows: [] };
      if (action === 'allocate')
        return alreadyOpen
          ? { alreadyOpen: true }
          : { instance: 'launch', window: 'w1', id: 'restored' };
      if (action === 'navigate') return { verified: true };
      throw Error(action);
    });
    const id = preview.batch.id;
    await parkingAction('park', id, {}, chrome as any);
    const matches = await searchTabs(
      preview.batch.machine,
      'identical',
      'parked',
    );
    expect(matches.results).toMatchObject([{ copies: 2 }]);
    const done = await parkingAction(
      'restore',
      id,
      alreadyOpen ? { state_id: eligible[1].state_id } : {},
      chrome as any,
    );
    expect(done.batch).toBeNull();
    expect(done.earlier[0].restored).toBe(2);
    expect(chrome.mock.calls.filter(([a]) => a === 'allocate')).toHaveLength(1);
    expect(chrome.mock.calls.filter(([a]) => a === 'navigate')).toHaveLength(
      alreadyOpen ? 0 : 1,
    );
  },
);

it('confirms concrete keep IDs atomically, rejects invalid selections and keeps identical URLs in different windows distinct', async () => {
  const { preview, eligible, oldState } = await selectablePreview();
  const id = preview.batch.id,
    keep = eligible[0].state_id;
  const chrome = vi.fn(async (action: string, input: any) => {
    expect(action).toBe('park');
    const persisted = (
      await fixture.pool.query(
        `SELECT i.status,i.keep_reason,b.phase FROM ${fixture.schema}.parking_items i JOIN ${fixture.schema}.parking_windows w ON w.id=i.parking_window_id JOIN ${fixture.schema}.parking_batches b ON b.id=w.batch_id WHERE w.batch_id=$1 AND i.original_state_id=$2`,
        [id, keep],
      )
    ).rows[0];
    expect(persisted).toMatchObject({
      status: 'kept',
      keep_reason: 'user-kept',
      phase: 'parking',
    });
    expect(input.item).toMatchObject({ id: '4', window: 'w2' });
    return { closed: true };
  });
  const automatic = preview.batch.windows
    .flatMap((w: any) => w.items)
    .find((i: any) => i.status === 'kept').state_id;
  for (const bad of [
    undefined,
    null,
    'bad',
    [123],
    [keep, keep],
    ['0' + keep],
    [oldState],
    [automatic],
    ['999999999999999999999999999999'],
  ]) {
    await expect(
      parkingAction(
        'park-selected',
        id,
        { keep_state_ids: bad } as any,
        chrome as any,
      ),
    ).rejects.toThrow();
  }
  await expect(
    parkingAction(
      'park-selected',
      '00000000-0000-4000-8000-000000000099',
      { keep_state_ids: [keep] },
      chrome as any,
    ),
  ).rejects.toThrow('changed');
  expect(chrome).not.toHaveBeenCalled();
  const unchanged = (
    await fixture.pool.query(
      `SELECT phase FROM ${fixture.schema}.parking_batches WHERE id=$1`,
      [id],
    )
  ).rows[0];
  expect(unchanged.phase).toBe('preview');
  const parked = await parkingAction(
    'park-selected',
    id,
    { keep_state_ids: [keep] },
    chrome as any,
  );
  expect(parked.batch).toMatchObject({
    kept: 5,
    remaining: 1,
    phase: 'parked',
  });
  expect(chrome).toHaveBeenCalledTimes(1);
  await expect(
    parkingAction(
      'park-selected',
      id,
      { keep_state_ids: [keep] },
      chrome as any,
    ),
  ).rejects.toThrow('preview');
  expect(chrome).toHaveBeenCalledTimes(1);
  expect(
    parked.batch.windows
      .flatMap((w: any) => w.items)
      .filter((i: any) => i.status === 'kept')
      .map((i: any) => i.keep_reason),
  ).toEqual(
    expect.arrayContaining([
      'selected',
      'unsupported-url',
      'outside-selection',
      'user-kept',
    ]),
  );
  await parkingAction('discard', id);
});

it('rolls back failed keep commits before any bridge call and archives all-kept without closing or carrying selection into a new batch', async () => {
  const { preview, eligible } = await selectablePreview();
  const keep = eligible.map((i: any) => i.state_id),
    chrome = vi.fn();
  fixture.failSelectionCommit = true;
  await expect(
    parkingAction(
      'park-selected',
      preview.batch.id,
      { keep_state_ids: keep },
      chrome as any,
    ),
  ).rejects.toThrow('commit failure');
  const rows = (
    await fixture.pool.query(
      `SELECT i.status FROM ${fixture.schema}.parking_items i JOIN ${fixture.schema}.parking_windows w ON w.id=i.parking_window_id WHERE w.batch_id=$1 AND i.original_state_id=ANY($2::bigint[])`,
      [preview.batch.id, keep],
    )
  ).rows;
  expect(rows.map((r: any) => r.status)).toEqual(['ready', 'ready']);
  expect(chrome).not.toHaveBeenCalled();
  const finished = await parkingAction(
    'park-selected',
    preview.batch.id,
    { keep_state_ids: keep },
    chrome as any,
  );
  expect(finished.batch).toBeNull();
  expect(finished.earlier[0]).toMatchObject({
    kept: 6,
    remaining: 0,
    phase: 'restored',
  });
  expect(chrome).not.toHaveBeenCalled();
  const fresh = await selectablePreview();
  expect(fresh.preview.batch.id).not.toBe(preview.batch.id);
  expect(fresh.eligible).toHaveLength(2);
  await parkingAction('cancel', fresh.preview.batch.id);
  expect(chrome).not.toHaveBeenCalled();
});

it('preserves a stop written immediately after keep-selection commit and keeps choices when the worker resumes', async () => {
  const { preview, eligible } = await selectablePreview();
  const id = preview.batch.id,
    chrome = vi.fn(async () => ({ closed: true }));
  fixture.afterSelectionCommit = async () => {
    await parkingAction('stop', id);
  };
  const stopped = await parkingAction(
    'park-selected',
    id,
    { keep_state_ids: [eligible[0].state_id] },
    chrome as any,
  );
  expect(stopped.batch).toMatchObject({ phase: 'stopped', kept: 5 });
  expect(chrome).not.toHaveBeenCalled();
  const resumed = await parkingAction('park', id, {}, chrome as any);
  expect(resumed.batch).toMatchObject({
    phase: 'parked',
    kept: 5,
    remaining: 1,
  });
  expect(chrome).toHaveBeenCalledTimes(1);
  await parkingAction('discard', id);
});

it('serializes overlapping selected confirmations so only one worker can close a concrete tab', async () => {
  const { preview, eligible } = await selectablePreview();
  let entered!: () => void, release!: () => void;
  const started = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const chrome = vi.fn(async () => {
    entered();
    await gate;
    return { closed: true };
  });
  const options = { keep_state_ids: [eligible[0].state_id] };
  const first = parkingAction(
    'park-selected',
    preview.batch.id,
    options,
    chrome as any,
  );
  await started;
  try {
    await expect(
      parkingAction('park-selected', preview.batch.id, options, chrome as any),
    ).rejects.toThrow('in progress');
    expect(chrome).toHaveBeenCalledTimes(1);
  } finally {
    release();
  }
  const result = await first;
  expect(result.batch).toMatchObject({
    kept: 5,
    remaining: 1,
    phase: 'parked',
  });
  expect(chrome).toHaveBeenCalledTimes(1);
  await parkingAction('discard', preview.batch.id);
});

async function cleanupPreview(normal = true) {
  const source = (
    await fixture.pool.query(
      `INSERT INTO ${fixture.schema}.parking_batches(machine,phase,finished_at) VALUES('old-fixture','restored',now()) RETURNING id`,
    )
  ).rows[0].id;
  // An old completed owner is on another machine only for this initial insert;
  // mark it local to test terminal ownership independent of the active slot.
  const { hostname } = await import('node:os');
  await fixture.pool.query(
    `UPDATE ${fixture.schema}.parking_batches SET machine=$2 WHERE id=$1`,
    [source, hostname()],
  );
  const missing = '00000000-0000-4000-8000-000000009999';
  const urls = {
    orphan: `about:blank#khef-${missing}-42`,
    terminal: `about:blank#khef-${source}-43`,
    malformed: `about:blank#khef-${missing}-42?changed`,
    selected: `about:blank#khef-${missing}-44`,
    outside: `about:blank#khef-${missing}-45`,
  };
  const base = snapshot.tabs[0];
  fixture.run.mockResolvedValue({
    stdout: JSON.stringify({
      ...snapshot,
      tabs: [
        base,
        {
          ...base,
          tab_id: '2',
          selected: false,
          tab_position: 2,
          url: urls.orphan,
        },
        {
          ...base,
          tab_id: '3',
          selected: false,
          tab_position: 3,
          url: urls.terminal,
        },
        {
          ...base,
          tab_id: '4',
          selected: false,
          tab_position: 4,
          url: urls.malformed,
        },
        {
          ...base,
          tab_id: '5',
          window_id: 'w2',
          window_position: 2,
          url: urls.selected,
        },
        {
          ...base,
          tab_id: '6',
          window_id: 'w2',
          window_position: 2,
          tab_position: 2,
          selected: false,
          url: urls.outside,
        },
        ...(normal
          ? [
              {
                ...base,
                tab_id: '7',
                tab_position: 5,
                selected: false,
                url: 'https://example.org/real-page',
              },
            ]
          : []),
      ],
    }),
  });
  const capture = await captureTabs();
  const targets = (
    await fixture.pool.query(
      `SELECT s.id FROM ${fixture.schema}.capture_items ci JOIN ${fixture.schema}.tab_states s ON s.id=ci.state_id JOIN ${fixture.schema}.tabs t ON t.id=s.tab_id WHERE ci.capture_id=$1 AND t.chrome_tab_id IN ('2','3','4','7')`,
      [capture.id],
    )
  ).rows.map((row: any) => String(row.id));
  const preview = await parkingAction('prepare', undefined, {
    state_ids: targets,
  });
  const all = preview.batch.windows.flatMap((window: any) => window.items);
  const cleanup = all.filter((item: any) => item.cleanup);
  expect(preview.batch).toMatchObject({
    cleanup_ready: 2,
    ready: normal ? 1 : 0,
    kept: 4,
  });
  expect(cleanup).toHaveLength(2);
  expect(all.find((item: any) => item.url === urls.malformed)).toMatchObject({
    status: 'kept',
    keep_reason: 'unsupported-url',
  });
  expect(all.find((item: any) => item.url === urls.selected)).toMatchObject({
    status: 'kept',
    keep_reason: 'selected',
  });
  expect(all.find((item: any) => item.url === urls.outside)).toMatchObject({
    status: 'kept',
    keep_reason: 'outside-selection',
  });
  return { preview, cleanup, all, urls };
}

it('stages explicit obsolete-marker cleanup, preserves keeps and scope, and never restores removed markers', async () => {
  const { preview, cleanup } = await cleanupPreview();
  const id = preview.batch.id,
    remove = cleanup[0].state_id,
    keep = cleanup[1].state_id;
  const chrome = vi.fn(async (action: string, input: any) => {
    if (action === 'cleanup') {
      expect(input.item.url).toBe(cleanup[0].url);
      return { closed: true };
    }
    if (action === 'park') {
      expect(input.item.url).toBe('https://example.org/real-page');
      return { closed: true };
    }
    throw Error(action);
  });
  await expect(parkingAction('park', id, {}, chrome as any)).rejects.toThrow(
    'cleanup',
  );
  await expect(
    parkingAction('park-selected', id, { keep_state_ids: [] }, chrome as any),
  ).rejects.toThrow('cleanup');
  for (const acknowledgments of [
    undefined,
    [],
    [remove, remove],
    [remove, '9999999999'],
    [keep],
  ]) {
    await expect(
      parkingAction(
        'park-selected-cleanup',
        id,
        { keep_state_ids: [keep], cleanup_state_ids: acknowledgments },
        chrome as any,
      ),
    ).rejects.toThrow('exact obsolete');
  }
  expect(chrome).not.toHaveBeenCalled();
  const parked = await parkingAction(
    'park-selected-cleanup',
    id,
    { keep_state_ids: [keep], cleanup_state_ids: [remove] },
    chrome as any,
  );
  expect(parked.batch).toMatchObject({
    total: 1,
    remaining: 1,
    kept: 5,
    cleanup_removed: 1,
    cleanup_ready: 0,
  });
  expect(chrome.mock.calls.map((call) => call[0])).toEqual(['cleanup', 'park']);
  expect(
    parked.batch.windows
      .flatMap((w: any) => w.items)
      .find((item: any) => item.state_id === remove),
  ).toMatchObject({
    status: 'discarded',
    last_error_code: 'placeholder-removed',
  });
  const restore = vi.fn(async (action: string, input: any) => {
    if (action === 'windows') return { instance: 'new', windows: [] };
    if (action === 'allocate')
      return { instance: 'new', window: 'restore', id: 'restored' };
    if (action === 'navigate') {
      expect(input.item.url).toBe('https://example.org/real-page');
      return { verified: true };
    }
    throw Error(action);
  });
  const finished = await parkingAction('restore', id, {}, restore as any);
  expect(finished.batch).toBeNull();
  expect(finished.earlier[0]).toMatchObject({
    total: 1,
    restored: 1,
    cleanup_removed: 1,
  });
});

it('cleanup-only interruption remains resumable, reconciles a lost close acknowledgment and frees the active slot', async () => {
  const { preview, cleanup } = await cleanupPreview(false);
  const id = preview.batch.id,
    ids = cleanup.map((item: any) => item.state_id);
  const failed = vi.fn(async (action: string) => {
    if (action === 'cleanup') throw Error('Lost close response');
    return { exists: true };
  });
  const paused = await parkingAction(
    'park-selected-cleanup',
    id,
    { keep_state_ids: [], cleanup_state_ids: ids },
    failed as any,
  );
  expect(paused.batch).toMatchObject({
    phase: 'paused',
    ready: 0,
    remaining: 0,
    cleanup_ready: 2,
  });
  const retry = vi.fn(async (action: string) =>
    action === 'exists' ? { exists: false } : { closed: true },
  );
  const finished = await parkingAction('park', id, {}, retry as any);
  expect(finished.batch).toBeNull();
  expect(finished.earlier[0]).toMatchObject({
    total: 0,
    restored: 0,
    cleanup_removed: 2,
  });
  expect(retry.mock.calls.map((call) => call[0])).toEqual([
    'exists',
    'cleanup',
  ]);
  const next = await parkingAction('prepare');
  expect(next.batch.id).not.toBe(id);
  await parkingAction('cancel', next.batch.id);
});

it('legacy saved previews are not silently upgraded and restore cannot recreate marker URLs', async () => {
  const { preview, cleanup } = await cleanupPreview(false);
  const id = preview.batch.id;
  await fixture.pool.query(
    `UPDATE ${fixture.schema}.parking_items SET status='kept',keep_reason='unsupported-url' WHERE original_state_id=ANY($1::bigint[]) AND parking_window_id IN (SELECT id FROM ${fixture.schema}.parking_windows WHERE batch_id=$2)`,
    [cleanup.map((item: any) => item.state_id), id],
  );
  const reads = fixture.run.mock.calls.length;
  const reopened = await parkingAction('prepare');
  expect(reopened.batch.cleanup_ready).toBe(0);
  expect(fixture.run.mock.calls.length).toBe(reads);
  const chrome = vi.fn();
  await expect(
    parkingAction(
      'park-selected-cleanup',
      id,
      { keep_state_ids: [], cleanup_state_ids: [cleanup[0].state_id] },
      chrome as any,
    ),
  ).rejects.toThrow('exact obsolete');
  expect(chrome).not.toHaveBeenCalled();
  // Simulate a marker erroneously recorded as a closed page by an older worker.
  await fixture.pool.query(
    `UPDATE ${fixture.schema}.parking_items SET status='closed',keep_reason='obsolete-placeholder' WHERE original_state_id=$1 AND parking_window_id IN (SELECT id FROM ${fixture.schema}.parking_windows WHERE batch_id=$2)`,
    [cleanup[0].state_id, id],
  );
  await fixture.pool.query(
    `UPDATE ${fixture.schema}.parking_batches SET phase='parked' WHERE id=$1`,
    [id],
  );
  const finished = await parkingAction('restore', id, {}, chrome as any);
  expect(finished.batch).toBeNull();
  expect(chrome).not.toHaveBeenCalled();
});

it('classifies active, uncertain and live destination markers conservatively even if the named item is terminal', async () => {
  const { preview, all } = await cleanupPreview();
  const { hostname } = await import('node:os');
  const target = all.find(
    (item: any) => item.url === 'https://example.org/real-page',
  );
  const state = (
    await fixture.pool.query(
      `SELECT t.chrome_launch,t.chrome_tab_id FROM ${fixture.schema}.tab_states s JOIN ${fixture.schema}.tabs t ON t.id=s.tab_id WHERE s.id=$1`,
      [target.state_id],
    )
  ).rows[0];
  const candidate = {
    stateId: target.state_id,
    url: `about:blank#khef-${preview.batch.id}-${target.state_id}`,
    launch: state.chrome_launch,
    tabId: state.chrome_tab_id,
  };
  const db = await getClient();
  try {
    expect(
      (await classifyRestoreMarkers(db, [candidate], hostname())).get(
        target.state_id,
      ),
    ).toBe('active-placeholder');
    await fixture.pool.query(
      `UPDATE ${fixture.schema}.parking_items SET last_error_code='allocation-uncertain' WHERE original_state_id=$1`,
      [target.state_id],
    );
    expect(
      (await classifyRestoreMarkers(db, [candidate], hostname())).get(
        target.state_id,
      ),
    ).toBe('uncertain-placeholder');
    await fixture.pool.query(
      `UPDATE ${fixture.schema}.parking_items SET status='restored',last_error_code=NULL WHERE original_state_id=$1`,
      [target.state_id],
    );
    expect(
      (await classifyRestoreMarkers(db, [candidate], hostname())).get(
        target.state_id,
      ),
    ).toBe('obsolete-placeholder');
    await fixture.pool.query(
      `UPDATE ${fixture.schema}.parking_windows SET restore_launch=$2,restore_window_id='destination' WHERE batch_id=$1`,
      [preview.batch.id, candidate.launch],
    );
    await fixture.pool.query(
      `UPDATE ${fixture.schema}.parking_items SET restore_tab_id=$2 WHERE original_state_id=$1`,
      [target.state_id, candidate.tabId],
    );
    expect(
      (await classifyRestoreMarkers(db, [candidate], hostname())).get(
        target.state_id,
      ),
    ).toBe('active-placeholder');
  } finally {
    db.release();
  }
  await parkingAction('cancel', preview.batch.id);
});

it('rejects newly protected cleanup before close, permits terminal foreign owners, and honors keeping all temporary tabs', async () => {
  const { preview, cleanup, urls } = await cleanupPreview(false);
  const source = parseRestoreMarker(urls.orphan)!;
  await fixture.pool.query(
    `INSERT INTO ${fixture.schema}.parking_batches(id,machine,phase) VALUES($1,'foreign-active-marker','restoring')`,
    [source.batchId],
  );
  const chrome = vi.fn(),
    ids = cleanup.map((item: any) => item.state_id);
  await expect(
    parkingAction(
      'park-selected-cleanup',
      preview.batch.id,
      { keep_state_ids: [], cleanup_state_ids: ids },
      chrome as any,
    ),
  ).rejects.toThrow('now protected');
  expect(chrome).not.toHaveBeenCalled();
  await fixture.pool.query(
    `UPDATE ${fixture.schema}.parking_batches SET phase='restored',finished_at=now() WHERE id=$1`,
    [source.batchId],
  );
  const kept = await parkingAction(
    'park-selected-cleanup',
    preview.batch.id,
    { keep_state_ids: ids, cleanup_state_ids: [] },
    chrome as any,
  );
  expect(kept.batch).toBeNull();
  expect(kept.earlier[0]).toMatchObject({
    total: 0,
    kept: 6,
    cleanup_removed: 0,
    remaining: 0,
  });
  expect(chrome).not.toHaveBeenCalled();
});

function openDedupFixture() {
  let live = {
    ...snapshot,
    tabs: [
      {
        ...snapshot.tabs[0],
        tab_id: '11',
        url: 'https://selected.example/one',
        selected: true,
      },
      {
        ...snapshot.tabs[0],
        tab_id: '12',
        tab_position: 2,
        url: 'https://duplicate.example/?a=1#part',
        selected: false,
      },
      {
        ...snapshot.tabs[0],
        tab_id: '13',
        window_id: 'w2',
        window_position: 2,
        tab_position: 2,
        url: 'https://duplicate.example/?a=1#part',
        selected: false,
      },
      {
        ...snapshot.tabs[0],
        tab_id: '14',
        window_id: 'w2',
        window_position: 2,
        tab_position: 1,
        url: 'https://selected.example/two',
        selected: true,
      },
    ],
  };
  fixture.run.mockImplementation(async () => ({
    stdout: JSON.stringify(live),
  }));
  const chrome = vi.fn(async (_action: string, input: any) => {
    live = {
      ...live,
      tabs: live.tabs
        .filter((tab) => tab.tab_id !== input.item.id)
        .map((tab) => ({ ...tab })),
    };
    return { closed: true };
  });
  return {
    chrome,
    current: () => live,
    change: (change: (snapshot: typeof live) => typeof live) => {
      live = change(live);
    },
  };
}

it('dedup previews perform no close, then confirm once and capture the actual final list; result replay never closes again', async () => {
  const live = openDedupFixture(),
    service = createOpenTabDedupService({ chrome: live.chrome });
  const preview = await service.preview();
  expect(preview).toMatchObject({ close_count: 1, kept_count: 1 });
  expect(live.chrome).not.toHaveBeenCalled();
  const result = await service.confirm(preview.id);
  expect(result).toMatchObject({
    closed: 1,
    stopped: false,
    capture_updated: true,
  });
  expect(live.chrome).toHaveBeenCalledExactlyOnceWith(
    'dedup-close',
    expect.objectContaining({
      item: {
        id: '13',
        window: 'w2',
        url: 'https://duplicate.example/?a=1#part',
      },
      survivor: {
        id: '12',
        window: 'w1',
        url: 'https://duplicate.example/?a=1#part',
      },
    }),
  );
  expect(await service.confirm(preview.id)).toEqual(result);
  expect(live.chrome).toHaveBeenCalledTimes(1);
  const { hostname } = await import('node:os');
  expect((await latestTabs(hostname())).tabs).toHaveLength(3);
});

it('dedup fails closed for stale, expired, canceled, superseded and restarted previews', async () => {
  for (const change of [
    (live: ReturnType<typeof openDedupFixture>) =>
      live.change((value) => ({ ...value, instance: 'new-launch' })),
    (live: ReturnType<typeof openDedupFixture>) =>
      live.change((value) => ({
        ...value,
        tabs: value.tabs.map((tab) =>
          tab.tab_id === '13' ? { ...tab, selected: true } : tab,
        ),
      })),
    (live: ReturnType<typeof openDedupFixture>) =>
      live.change((value) => ({
        ...value,
        tabs: value.tabs.map((tab) =>
          tab.tab_id === '12'
            ? { ...tab, url: 'https://changed.example/' }
            : tab,
        ),
      })),
  ]) {
    const live = openDedupFixture(),
      service = createOpenTabDedupService({ chrome: live.chrome }),
      preview = await service.preview();
    change(live);
    expect(await service.confirm(preview.id)).toMatchObject({
      closed: 0,
      stopped: true,
    });
    expect(live.chrome).not.toHaveBeenCalled();
  }
  const live = openDedupFixture();
  let now = Date.now();
  const service = createOpenTabDedupService({
    chrome: live.chrome,
    now: () => now,
  });
  const expired = await service.preview();
  now += 6 * 60000;
  await expect(service.confirm(expired.id)).rejects.toThrow('expired');
  const canceled = await service.preview();
  service.cancel(canceled.id);
  await expect(service.confirm(canceled.id)).rejects.toThrow('expired');
  const old = await service.preview();
  await service.preview();
  await expect(service.confirm(old.id)).rejects.toThrow('expired');
  await expect(
    createOpenTabDedupService().confirm('unknown-token'),
  ).rejects.toThrow('expired');
  expect(live.chrome).not.toHaveBeenCalled();
});

it('dedup permits stable parked data while protecting unresolved restore destination IDs, and rejects active/uncertain recovery', async () => {
  const live = openDedupFixture();
  const { hostname } = await import('node:os');
  await captureTabs();
  const original = (
    await fixture.pool.query(
      `SELECT s.id FROM ${fixture.schema}.tab_states s JOIN ${fixture.schema}.tabs t ON t.id=s.tab_id WHERE t.chrome_tab_id='12' ORDER BY s.id DESC LIMIT 1`,
    )
  ).rows[0].id;
  const batch = (
    await fixture.pool.query(
      `INSERT INTO ${fixture.schema}.parking_batches(machine,phase) VALUES($1,'parked') RETURNING id`,
      [hostname()],
    )
  ).rows[0].id;
  const window = (
    await fixture.pool.query(
      `INSERT INTO ${fixture.schema}.parking_windows(batch_id,original_window_id,original_position,restore_launch,restore_window_id) VALUES($1,'w1',1,$2,'w2') RETURNING id`,
      [batch, live.current().instance],
    )
  ).rows[0].id;
  await fixture.pool.query(
    `INSERT INTO ${fixture.schema}.parking_items(parking_window_id,original_state_id,status,restore_tab_id) VALUES($1,$2,'closed','13')`,
    [window, original],
  );
  const service = createOpenTabDedupService({ chrome: live.chrome }),
    preview = await service.preview();
  expect(
    preview.groups[0].tabs.find((tab) => tab.tab_id === '13'),
  ).toMatchObject({ keep: true, reason: 'Needed by an unfinished restore' });
  expect((await service.confirm(preview.id)).closed).toBe(1);
  expect(live.chrome.mock.calls[0][1].item.id).toBe('12');
  expect(
    (
      await fixture.pool.query(
        `SELECT phase FROM ${fixture.schema}.parking_batches WHERE id=$1`,
        [batch],
      )
    ).rows[0].phase,
  ).toBe('parked');
  await fixture.pool.query(
    `UPDATE ${fixture.schema}.parking_windows SET allocation_started_at=now() WHERE id=$1`,
    [window],
  );
  await expect(service.preview()).rejects.toThrow('uncertain');
  await fixture.pool.query(
    `UPDATE ${fixture.schema}.parking_windows SET allocation_started_at=NULL WHERE id=$1`,
    [window],
  );
  await fixture.pool.query(
    `UPDATE ${fixture.schema}.parking_batches SET phase='preview' WHERE id=$1`,
    [batch],
  );
  await expect(service.preview()).rejects.toThrow('active preview');
  await parkingAction('cancel', batch);
});

it('dedup serializes overlapping confirmations and stops without replay after a live candidate becomes protected', async () => {
  const live = openDedupFixture();
  let entered!: () => void, release!: () => void;
  const started = new Promise<void>((resolve) => {
      entered = resolve;
    }),
    gate = new Promise<void>((resolve) => {
      release = resolve;
    });
  const chrome = vi.fn(async () => {
    entered();
    await gate;
    return { closed: false };
  });
  const service = createOpenTabDedupService({ chrome }),
    preview = await service.preview();
  const first = service.confirm(preview.id);
  await started;
  try {
    await expect(service.confirm(preview.id)).rejects.toThrow('already used');
    await expect(createOpenTabDedupService().preview()).rejects.toThrow(
      'in progress',
    );
  } finally {
    release();
  }
  const result = await first;
  expect(result).toMatchObject({ closed: 0, stopped: true });
  expect(chrome).toHaveBeenCalledTimes(1);
  expect(await service.confirm(preview.id)).toEqual(result);
  expect(chrome).toHaveBeenCalledTimes(1);
});

it('dedup stops after partial progress or an uncertain first close and never replays either operation', async () => {
  for (const uncertain of [false, true]) {
    const live = openDedupFixture();
    live.change((value) => ({
      ...value,
      tabs: [
        ...value.tabs,
        {
          ...value.tabs[1],
          tab_id: '15',
          window_id: 'w2',
          window_position: 2,
          tab_position: 3,
        },
        {
          ...value.tabs[1],
          tab_id: '16',
          window_id: 'w2',
          window_position: 2,
          tab_position: 4,
        },
      ],
    }));
    let attempts = 0;
    const chrome = vi.fn(async (action: string, input: any) => {
      if (++attempts > 1) return { closed: false };
      await live.chrome(action, input);
      if (uncertain) throw Error('Lost response after close');
      return { closed: true };
    });
    const service = createOpenTabDedupService({ chrome }),
      preview = await service.preview();
    const result = await service.confirm(preview.id);
    expect(result).toMatchObject({
      closed: uncertain ? 0 : 1,
      stopped: true,
      capture_updated: true,
    });
    if (uncertain) expect(result.message).toContain('uncertain');
    expect(chrome).toHaveBeenCalledTimes(uncertain ? 1 : 2);
    expect(live.current().tabs).toHaveLength(5);
    expect(await service.confirm(preview.id)).toEqual(result);
    expect(chrome).toHaveBeenCalledTimes(uncertain ? 1 : 2);
  }
});

it('removes only closed pages on this Mac and lists a removed page again when recaptured', async () => {
  const { libraryPages, removeLibraryPage } =
    await import('../../src/services/browser-tab-library');
  const { hostname } = await import('node:os');
  const machine = hostname();
  const url = 'https://library.example/future';
  const live = { ...snapshot, tabs: [{ ...snapshot.tabs[0], url }] };
  fixture.run.mockResolvedValue({ stdout: JSON.stringify(live) });
  await captureTabs();
  const page = (await libraryPages(machine)).find(
    (row: any) => row.url === url,
  ) as any;
  expect(page).toBeTruthy();
  await expect(removeLibraryPage(page.page_id, machine)).rejects.toThrow(
    'open in Chrome',
  );
  await expect(removeLibraryPage(page.page_id, 'other Mac')).rejects.toThrow(
    'this Mac',
  );
  fixture.run.mockRejectedValueOnce({ stderr: 'Not authorized (-1743)' });
  await expect(removeLibraryPage(page.page_id, machine)).rejects.toThrow();
  fixture.run.mockResolvedValue({
    stdout: JSON.stringify({ ...snapshot, tabs: [] }),
  });
  await captureTabs();
  expect((await libraryPages(machine)).some((r: any) => r.url === url)).toBe(
    true,
  );
  await removeLibraryPage(page.page_id, machine);
  expect((await libraryPages(machine)).some((r: any) => r.url === url)).toBe(
    false,
  );
  expect(
    (await searchTabs(machine, url, 'history', undefined, true)).results,
  ).toHaveLength(0);
  expect((await searchTabs(machine, url, 'history')).results).toHaveLength(1);
  fixture.run.mockResolvedValue({ stdout: JSON.stringify(live) });
  await captureTabs();
  expect(
    (await libraryPages(machine)).filter((r: any) => r.url === url),
  ).toHaveLength(1);
});

it('counts captures once per page and deletes or undoes an entire selection with its collection links', async () => {
  const { hostname } = await import('node:os');
  const { libraryPages, deleteLibraryPages, undoLibraryDelete } = await import(
    '../../src/services/browser-tab-library'
  );
  const machine = hostname();
  const tabs = ['one', 'one', 'two'].map((slug, i) => ({
    ...snapshot.tabs[0],
    tab_id: String(i + 1),
    tab_position: i + 1,
    url: 'https://page-actions.test/' + slug,
  }));
  const scan = (items: typeof tabs) =>
    fixture.run.mockResolvedValue({
      stdout: JSON.stringify({ ...snapshot, tabs: items }),
    });
  scan(tabs);
  await captureTabs();
  scan([tabs[0], tabs[2]]);
  await captureTabs();
  const visible = async () =>
    ((await libraryPages(machine)) as any[]).filter(
      (row) => row.host === 'page-actions.test',
    );
  let pages = await visible();
  expect(pages).toHaveLength(2);
  expect(
    pages.every(
      (page) =>
        page.seen_count === 2 &&
        page.is_open &&
        page.last_seen_at >= page.first_seen_at,
    ),
  ).toBe(true);
  const ids = pages.map((page) => page.page_id);
  const topic = await saveTopic({
    name: 'Page deletion test',
    parent_id: null,
    position: 11,
  });
  for (const id of ids) await pageMembership(id, topic.id, 3);
  scan([tabs[2]]);
  await expect(deleteLibraryPages(machine, ids)).rejects.toThrow(
    'open in Chrome',
  );
  expect((await visible()).every((row) => row.topics.length === 1)).toBe(true);
  scan([]);
  const { undo_token } = await deleteLibraryPages(machine, [...ids, ids[0]]);
  expect(await visible()).toEqual([]);
  expect(
    (await listTopics()).find((t: any) => t.id === topic.id),
  ).toMatchObject({ page_count: 0 });
  await expect(undoLibraryDelete('other Mac', undo_token)).rejects.toThrow(
    'this Mac',
  );
  expect(await undoLibraryDelete(machine, undo_token)).toEqual({ restored: 2 });
  pages = await visible();
  expect(pages).toHaveLength(2);
  expect(
    pages.every((row) => !row.is_open && row.topics[0].id === topic.id),
  ).toBe(true);
  expect(await undoLibraryDelete(machine, undo_token)).toEqual({ restored: 0 });

  const again = await deleteLibraryPages(machine, ids);
  scan([tabs[0]]);
  await captureTabs();
  expect(await undoLibraryDelete(machine, again.undo_token)).toEqual({
    restored: 1,
  });
  pages = await visible();
  expect(pages.find((p) => p.url.endsWith('/one'))).toMatchObject({
    is_open: true,
    topics: [],
    seen_count: 3,
  });
  expect(pages.find((p) => p.url.endsWith('/two'))).toMatchObject({
    is_open: false,
    topics: [{ id: topic.id }],
  });
});

it('keeps shared collection memberships while another Mac lists the same page', async () => {
  const { hostname } = await import('node:os');
  const { libraryPages, deleteLibraryPages } = await import(
    '../../src/services/browser-tab-library'
  );
  const { persistScan, transaction } = await import(
    '../../src/services/browser-tab-store'
  );
  const machine = hostname(),
    url = 'https://shared.page-actions.test/';
  const tabs = [{ ...snapshot.tabs[0], url }];
  fixture.run.mockResolvedValue({
    stdout: JSON.stringify({ ...snapshot, tabs }),
  });
  await captureTabs();
  await transaction((db) =>
    persistScan(db, {
      machine: 'remote-fixture',
      observed_at: new Date(),
      chrome_launch: 'remote-launch',
      front_window_id: 'w1',
      source: 'manual',
      outcome: 'ok',
      message: null,
      tabs,
    }),
  );
  const shared = ((await libraryPages(machine)) as any[]).find(
    (p) => p.url === url,
  );
  const folder = await saveTopic({
    name: 'Shared page deletion test',
    parent_id: null,
    position: 12,
  });
  await pageMembership(shared.page_id, folder.id, 4);
  fixture.run.mockResolvedValue({
    stdout: JSON.stringify({ ...snapshot, tabs: [] }),
  });
  await deleteLibraryPages(machine, [shared.page_id]);
  expect(
    ((await libraryPages(machine)) as any[]).some((p) => p.url === url),
  ).toBe(false);
  expect(
    ((await libraryPages('remote-fixture')) as any[]).find(
      (p) => p.url === url,
    ),
  ).toMatchObject({
    seen_count: 1,
    is_open: true,
    topics: [{ id: folder.id }],
  });
});

it('refreshes a cached library after changes made by another client without requiring a new Chrome capture', async () => {
  const app = Fastify();
  await app.register(browserTabRoutes, { prefix: '/api/browser-tabs' });
  const machine = (await import('node:os')).hostname();
  const url = 'https://catalog-version.test/';
  const read = async (version: string, host = machine) => {
    const req = await app.inject({
      url:
        '/api/browser-tabs/latest?' +
        new URLSearchParams({ machine: host, library_since: version }),
    });
    expect(req.statusCode).toBe(200);
    return req.json();
  };
  const write = (path: string, payload: Record<string, unknown>) =>
    app.inject({
      method: 'POST',
      url: '/api/browser-tabs/' + path,
      payload,
      headers: {
        host: 'localhost',
        origin: 'http://localhost:5174',
        'x-khef-capture': '1',
      },
    });
  try {
    const empty = await read('', 'uncaptured-fixture');
    expect(empty.library).toEqual([]);
    expect(
      (await read(empty.library_version, 'uncaptured-fixture')).library,
    ).toBeUndefined();
    fixture.run.mockResolvedValue({
      stdout: JSON.stringify({
        ...snapshot,
        tabs: [{ ...snapshot.tabs[0], url }],
      }),
    });
    await captureTabs();
    const cache = await read('');
    const page = cache.library.find((row: any) => row.url === url);
    expect((await read(cache.library_version)).library).toBeUndefined();
    const topic = await saveTopic({
      name: 'Library version',
      parent_id: null,
      position: 18,
    });
    await pageMembership(page.page_id, topic.id, 0);
    const assigned = await read(cache.library_version);
    expect(assigned.id).toBe(cache.id);
    expect(
      assigned.library.find((row: any) => row.url === url).topics,
    ).toMatchObject([{ id: topic.id }]);

    fixture.run.mockResolvedValue({
      stdout: JSON.stringify({ ...snapshot, tabs: [] }),
    });
    const deleted = await write('library/delete', {
      machine,
      page_ids: [page.page_id],
    });
    expect(deleted.statusCode).toBe(200);
    const hidden = await read(assigned.library_version);
    expect(hidden.library.some((row: any) => row.url === url)).toBe(false);
    await expect(pageMembership(page.page_id, topic.id, 1)).rejects.toThrow(
      'no longer in the library',
    );
    expect(
      (
        await write('library/undo', {
          machine,
          undo_token: deleted.json().undo_token,
        })
      ).json(),
    ).toEqual({ restored: 1 });
    const restored = await read(hidden.library_version);
    expect(restored.id).toBe(hidden.id);
    expect(
      restored.library.find((row: any) => row.url === url).topics,
    ).toMatchObject([{ id: topic.id }]);
    expect((await read(restored.library_version)).library).toBeUndefined();
  } finally {
    await app.close();
  }
});

function savedBatchBridge() {
  let created = 0;
  return vi.fn(async (action: string) => {
    if (action === 'park') return { closed: true };
    if (action === 'windows') return { instance: 'batch-restore', windows: [] };
    if (action === 'allocate')
      return {
        instance: 'batch-restore',
        window: 'restored-window',
        id: 'restored-' + ++created,
      };
    if (action === 'navigate') return { verified: true };
    throw Error(action);
  });
}
async function saveParkedBatch() {
  const { preview } = await selectablePreview(),
    chrome = savedBatchBridge();
  const result = await parkingAction(
    'park-selected',
    preview.batch.id,
    { keep_state_ids: [] },
    chrome as any,
  );
  return result.batches.find((row: any) => row.id === preview.batch.id);
}
it('allows multiple stable parked batches and restores only the explicitly requested older batch', async () => {
  const first = await saveParkedBatch(),
    second = await saveParkedBatch();
  expect(first.id).not.toBe(second.id);
  const { hostname } = await import('node:os');
  const before = await parkingStatus(hostname());
  expect(before.batches.map((row: any) => row.id)).toEqual(
    expect.arrayContaining([first.id, second.id]),
  );
  expect(await parkingStatus(hostname(), true)).toMatchObject({
    batch: null,
    batches: [],
    earlier: [],
  });
  const chrome = savedBatchBridge();
  const result = await parkingAction('restore', first.id, {}, chrome as any);
  expect(result.batches.map((row: any) => row.id)).toEqual([second.id]);
  expect(result.earlier.find((row: any) => row.id === first.id)).toMatchObject({
    phase: 'restored',
    remaining: 0,
  });
  expect(result.batches[0]).toMatchObject({ phase: 'parked', remaining: 2 });
  await parkingAction('delete', first.id, { delete_scope: 'batch' });
  await parkingAction('delete', second.id, { delete_scope: 'batch' });
});

it('requires explicit delete scope, confines item removal to one batch/window and retires the last restorable item without changing history', async () => {
  const first = await saveParkedBatch(),
    second = await saveParkedBatch();
  const window = first.windows[0],
    otherWindow = second.windows[0];
  const saved = first.windows.flatMap((row: any) =>
    row.items.filter((item: any) => item.status === 'closed'),
  );
  const counts = async () =>
    (
      await fixture.pool.query(
        `SELECT (SELECT count(*) FROM ${fixture.schema}.captures) captures,(SELECT count(*) FROM ${fixture.schema}.tab_states) states,(SELECT count(*) FROM ${fixture.schema}.pages) pages`,
      )
    ).rows[0];
  const before = await counts(),
    calls = fixture.run.mock.calls.length;
  for (const options of [
    {},
    { delete_scope: 'item' },
    {
      delete_scope: 'item',
      window_id: otherWindow.id,
      state_id: saved[0].state_id,
    },
    {
      delete_scope: 'batch',
      window_id: window.id,
      state_id: saved[0].state_id,
    },
  ]) {
    await expect(
      parkingAction('delete', first.id, options as any),
    ).rejects.toThrow();
  }
  const removed = await parkingAction('delete', first.id, {
    delete_scope: 'item',
    window_id: window.id,
    state_id: saved[0].state_id,
  });
  expect(
    removed.batches.find((row: any) => row.id === first.id).remaining,
  ).toBe(1);
  expect(
    removed.batches.find((row: any) => row.id === second.id).remaining,
  ).toBe(2);
  const retired = await parkingAction('delete', first.id, {
    delete_scope: 'item',
    window_id: first.windows.find((row: any) =>
      row.items.some((item: any) => item.state_id === saved[1].state_id),
    ).id,
    state_id: saved[1].state_id,
  });
  expect(retired.batches.some((row: any) => row.id === first.id)).toBe(false);
  expect(retired.earlier.find((row: any) => row.id === first.id)).toMatchObject(
    { phase: 'discarded', remaining: 0 },
  );
  expect(await counts()).toEqual(before);
  expect(fixture.run.mock.calls.length).toBe(calls);
  fixture.failSelectionCommit = true;
  await expect(
    parkingAction('delete', second.id, { delete_scope: 'batch' }),
  ).rejects.toThrow('commit failure');
  expect(
    (await parkingStatus()).batches.find((row: any) => row.id === second.id)
      .remaining,
  ).toBe(2);
  await parkingAction('delete', first.id, { delete_scope: 'batch' });
  await parkingAction('delete', second.id, { delete_scope: 'batch' });
  expect(await counts()).toEqual(before);
});

it('blocks deletion during active work or a held worker lock and rejects another machine batch', async () => {
  const first = await saveParkedBatch(),
    second = await saveParkedBatch();
  await fixture.pool.query(
    `UPDATE ${fixture.schema}.parking_batches SET phase='parking' WHERE id=$1`,
    [first.id],
  );
  await expect(
    parkingAction('delete', second.id, { delete_scope: 'batch' }),
  ).rejects.toThrow('Stop the active');
  await fixture.pool.query(
    `UPDATE ${fixture.schema}.parking_batches SET phase='parked' WHERE id=$1`,
    [first.id],
  );
  const db = await getClient(),
    { hostname } = await import('node:os');
  try {
    await db.query('SELECT pg_advisory_lock(hashtextextended($1,0))', [
      'browser.parking:' + hostname(),
    ]);
    await expect(
      parkingAction('delete', second.id, { delete_scope: 'batch' }),
    ).rejects.toThrow('in progress');
  } finally {
    await db.query('SELECT pg_advisory_unlock(hashtextextended($1,0))', [
      'browser.parking:' + hostname(),
    ]);
    db.release();
  }
  const foreign = (
    await fixture.pool.query(
      `INSERT INTO ${fixture.schema}.parking_batches(machine,phase) VALUES('foreign-delete','parked') RETURNING id`,
    )
  ).rows[0].id;
  await expect(
    parkingAction('delete', foreign, { delete_scope: 'batch' }),
  ).rejects.toThrow('not found');
  expect(
    (
      await fixture.pool.query(
        `SELECT id FROM ${fixture.schema}.parking_batches WHERE id=$1`,
        [foreign],
      )
    ).rowCount,
  ).toBe(1);
  await fixture.pool.query(
    `DELETE FROM ${fixture.schema}.parking_batches WHERE id=$1`,
    [foreign],
  );
  await parkingAction('delete', first.id, { delete_scope: 'batch' });
  await parkingAction('delete', second.id, { delete_scope: 'batch' });
});

it('keeps all saved batches and the latest ten completions per Mac, while working-only excludes archives; migration downgrade fails safely', async () => {
  const { hostname } = await import('node:os');
  const saved = (
    await fixture.pool.query(
      `INSERT INTO ${fixture.schema}.parking_batches(machine,phase,created_at) SELECT $1,'parked',now()-n*interval '1 day' FROM generate_series(1,40) n RETURNING id`,
      [hostname()],
    )
  ).rows.map((row: any) => row.id);
  const completed = (
    await fixture.pool.query(
      `INSERT INTO ${fixture.schema}.parking_batches(machine,phase,created_at,finished_at) SELECT $1,'restored',now()-n*interval '1 day',now() FROM generate_series(41,80) n RETURNING id`,
      [hostname()],
    )
  ).rows.map((row: any) => row.id);
  const full = await parkingStatus();
  expect(full.batches.map((row: any) => row.id)).toEqual(
    expect.arrayContaining(saved),
  );
  expect(full.earlier.map((row: any) => row.id)).toEqual(
    completed.slice(0, 10),
  );
  const otherMac = (
    await fixture.pool.query(
      `INSERT INTO ${fixture.schema}.parking_batches(machine,phase,finished_at) VALUES('other-machine','restored',now()) RETURNING id`,
    )
  ).rows[0].id;
  await expect(parkingAction('delete-completed')).rejects.toThrow('Confirm');
  await parkingAction('delete-completed', undefined, {
    batch_ids: [otherMac, saved[0], completed[0]],
  });
  expect(
    (await parkingStatus('other-machine')).earlier.some(
      (row: any) => row.id === otherMac,
    ),
  ).toBe(true);
  const cleared = await parkingAction('delete-completed', undefined, {
    batch_ids: completed.slice(1, 10),
  });
  expect(cleared.earlier).toHaveLength(0);
  expect(cleared.batches).toHaveLength(saved.length);
  const working = (
    await fixture.pool.query(
      `INSERT INTO ${fixture.schema}.parking_batches(machine,phase) VALUES($1,'preview') RETURNING id`,
      [hostname()],
    )
  ).rows[0].id;
  await expect(
    fixture.pool.query(
      `INSERT INTO ${fixture.schema}.parking_batches(machine,phase) VALUES($1,'paused')`,
      [hostname()],
    ),
  ).rejects.toThrow('unique');
  const light = await parkingStatus(hostname(), true);
  expect(light.batch.id).toBe(working);
  expect(light.batches).toEqual([]);
  expect(light.earlier).toEqual([]);
  await expect(
    fixture.pool.query(
      browserMigrationSQL(
        '20261204221000_multiple_parked_batches.sql',
        fixture.schema,
        true,
      ),
    ),
  ).rejects.toThrow('extra saved batches');
  expect((await parkingStatus()).batches).toHaveLength(saved.length + 1);
  await parkingAction('cancel', working);
  await parkingAction('delete', working, { delete_scope: 'batch' });
  await fixture.pool.query(
    `DELETE FROM ${fixture.schema}.parking_batches WHERE id=ANY($1::uuid[])`,
    [[...saved, ...completed]],
  );
  await fixture.pool.query(
    browserMigrationSQL(
      '20261204221000_multiple_parked_batches.sql',
      fixture.schema,
      true,
    ),
  );
  await fixture.pool.query(
    browserMigrationSQL(
      '20261204221000_multiple_parked_batches.sql',
      fixture.schema,
    ),
  );
});

it('resumes a committed session restore after dispatch interruption and keeps its completed request immutable', async () => {
  const { randomUUID } = await import('node:crypto');
  const { hostname } = await import('node:os');
  const { sessionAction, listSessions } = await import(
    '../../src/services/browser-tab-sessions'
  );
  const { libraryPages } = await import(
    '../../src/services/browser-tab-library'
  );
  const machine = hostname();
  const original = 'https://REPLAY-TEST.example:443/doc?q=1#saved';
  const recaptured = original.replace(
    'REPLAY-TEST.example:443',
    'replay-test.example',
  );
  const scan = (url: string) => ({
    ...snapshot,
    tabs: [{ ...snapshot.tabs[0], url }],
  });
  fixture.run.mockResolvedValue({ stdout: JSON.stringify(scan(original)) });
  await captureTabs();
  const page = ((await libraryPages(machine)) as any[]).find(
    (row) => row.url === original,
  );
  const { id } = await sessionAction({
    action: 'create',
    name: 'Replay fixture',
    page_ids: [page.page_id],
  });
  await sessionAction({ action: 'add-window', id });
  const read = async () =>
    (await listSessions(machine)).sessions.find((row) => row.id === id);
  const window = (await read()).windows[0];
  fixture.run.mockResolvedValue({ stdout: JSON.stringify(scan(recaptured)) });
  await captureTabs();

  // Inject an interruption between sessionAction's commit and the HTTP
  // route's call to the Chrome worker. A replay must finish the original run.
  const request = { action: 'restore', id, request_id: randomUUID() };
  const attempt = await sessionAction(request);
  expect((await read()).restore_count).toBe(0);
  const navigated: string[] = [];
  const allocations: string[] = [];
  fixture.run.mockImplementation(async (_program: string, argv: string[]) => {
    const action = argv[4];
    const input = argv[5] && JSON.parse(argv[5]);
    let result: unknown;
    if (action === undefined) result = scan(recaptured);
    else if (action === 'windows')
      result = { instance: 'replay-launch', windows: [] };
    else if (action === 'allocate') {
      allocations.push(input.marker);
      result = {
        instance: 'replay-launch',
        window: 'new-window',
        id: 'new-tab',
      };
    } else if (action === 'navigate') {
      navigated.push(input.item.url);
      result = { verified: true };
    } else throw Error('Unexpected Chrome action in restore replay: ' + action);
    return { stdout: JSON.stringify(result) };
  });
  const app = Fastify();
  await app.register(browserTabRoutes, { prefix: '/api/browser-tabs' });
  const post = (payload: Record<string, unknown>) =>
    app.inject({
      method: 'POST',
      url: '/api/browser-tabs/sessions',
      payload,
      headers: {
        host: 'localhost',
        origin: 'http://localhost:5174',
        'x-khef-capture': '1',
      },
    });
  try {
    const resumed = await post(request);
    expect(resumed.statusCode).toBe(200);
    expect(resumed.json().batch_id).toBe(attempt.batch_id);
    expect(navigated).toEqual([original]);
    expect((await read()).restore_count).toBe(1);
    expect((await post({ ...request, window_id: window.id })).statusCode).toBe(
      409,
    );
    expect(
      (await post({ ...request, mode: 'current_window' })).statusCode,
    ).toBe(409);

    await expect(
      parkingAction('delete', attempt.batch_id, { delete_scope: 'batch' }),
    ).rejects.toThrow();
    await parkingAction('delete-completed', undefined, {
      batch_ids: [attempt.batch_id!],
    });
    const repeat = await post(request);
    expect(repeat.statusCode).toBe(200);
    expect(repeat.json().batch_id).toBe(attempt.batch_id);
    expect(allocations).toHaveLength(1);
    expect(navigated).toEqual([original]);
  } finally {
    await app.close();
  }
});

it('shows when a restore worker owns the lock, and resumes an orphan without overriding a pending pause or stop', async () => {
  const { randomUUID } = await import('node:crypto');
  const { hostname } = await import('node:os');
  const { sessionAction } = await import(
    '../../src/services/browser-tab-sessions'
  );
  const { libraryPages } = await import(
    '../../src/services/browser-tab-library'
  );
  const machine = hostname(),
    url = 'https://worker-test.example/';
  fixture.run.mockResolvedValue({
    stdout: JSON.stringify({
      ...snapshot,
      tabs: [{ ...snapshot.tabs[0], url }],
    }),
  });
  await captureTabs();
  const page = ((await libraryPages(machine)) as any[]).find(
    (row) => row.url === url,
  );
  const session = await sessionAction({
    action: 'create',
    name: 'Worker fixture',
    page_ids: [page.page_id],
  });
  const start = (token = randomUUID()) =>
    sessionAction({
      action: 'restore',
      id: session.id,
      request_id: token,
    });
  const pending = await start();
  const app = Fastify();
  await app.register(browserTabRoutes, { prefix: '/api/browser-tabs' });
  const post = (path: string, payload: Record<string, unknown>) =>
    app.inject({
      method: 'POST',
      url: '/api/browser-tabs/' + path,
      payload,
      headers: {
        host: 'localhost',
        origin: 'http://localhost:5174',
        'x-khef-capture': '1',
      },
    });
  const read = async () =>
    (
      await app.inject({ url: '/api/browser-tabs/parking?working_only=1' })
    ).json();
  const writes: string[] = [];
  let release!: () => void, reached!: () => void;
  const navigated = new Promise<void>((resolve) => {
    reached = resolve;
  });
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  try {
    expect(await read()).toMatchObject({
      worker_active: false,
      batch: { id: pending.batch_id, phase: 'restoring' },
    });
    const worker = parkingAction('resume', pending.batch_id, {}, (async (
      action: string,
      input: any,
    ) => {
      if (action === 'windows')
        return { instance: 'working-launch', windows: [] };
      if (action === 'allocate')
        return { instance: 'working-launch', window: 'dest', id: 'tab-1' };
      if (action === 'navigate') {
        writes.push(input.item.url);
        reached();
        await gate;
        return { verified: true };
      }
      throw Error('Unexpected test bridge action ' + action);
    }) as any);
    await Promise.race([
      navigated,
      worker.then(() => {
        throw Error('Restore ended before the test navigation');
      }),
    ]);
    try {
      expect(await read()).toMatchObject({
        worker_active: true,
        batch: { id: pending.batch_id, phase: 'restoring' },
      });
      const conflict = await post('parking/resume', { id: pending.batch_id });
      expect(conflict.statusCode).toBe(409);
      expect(writes).toEqual([url]);
    } finally {
      release();
      await worker;
    }
    expect(await read()).toMatchObject({ worker_active: false, batch: null });
    for (const [action, phase] of [
      ['pause', 'paused'],
      ['stop', 'stopped'],
    ] as const) {
      const token = randomUUID();
      const interrupted = await start(token);
      await parkingAction(action, interrupted.batch_id);
      const calls = fixture.run.mock.calls.length;
      const response = action === 'pause'
        ? await post('parking/resume', { id: interrupted.batch_id })
        : await post('sessions', { action: 'restore', id: session.id, request_id: token });
      expect(response.statusCode).toBe(200);
      expect(await read()).toMatchObject({
        worker_active: false,
        batch: { id: interrupted.batch_id, phase },
      });
      expect(fixture.run.mock.calls.length).toBe(calls);
      await parkingAction('discard', interrupted.batch_id);
    }
  } finally {
    release();
    await app.close();
  }
});
