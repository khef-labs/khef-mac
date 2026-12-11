import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { Client } from 'pg';
import { setupTestDb, TEST_DATABASE_URL } from '../setup';

process.env.DATABASE_URL = TEST_DATABASE_URL;

// phys_footprint readings come from vmmap, which is slow and host-dependent.
// Stub it so the refinement path is exercised deterministically.
const footprints = new Map<number, number | null>();
vi.mock('../../src/routes/stats', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/routes/stats')>();
  return {
    ...actual,
    getPhysFootprint: async (pid: number) => footprints.get(pid) ?? null,
  };
});

import {
  __runMemoryWatcherTickForTest,
  __setMemoryWatcherProcessSourceForTest,
} from '../../src/services/memory-watcher';
import {
  clearNotification,
  dismissNotification,
  getNotification,
  listNotifications,
} from '../../src/services/notifications';
import type { ProcessRow } from '../../src/routes/stats';

/**
 * The iTerm memory warning re-fired on every 30s tick because its title
 * embedded the live RSS figure, which formatGB renders to two decimals below
 * 10 GB. Any drift changed the title, raiseNotification emitted a delta, and
 * the UI re-toasted (and re-notified via the OS) a warning the user had
 * already dismissed.
 */
describe('memory watcher notifications', () => {
  let client: Client;
  const id = 'memory.iterm';
  const GB = 1024 * 1024 * 1024;

  // findRootAppName walks the ppid chain looking for a /<Name>.app/ segment,
  // so a root-owned process with iTerm in args is enough to attribute RSS.
  function itermRows(totalBytes: number): ProcessRow[] {
    return [
      {
        pid: 4242,
        ppid: 1,
        mem: totalBytes,
        cmprs: 0,
        cpu: 0,
        args: '/Applications/iTerm.app/Contents/MacOS/iTerm2',
      },
    ];
  }

  function chromeRenderer(pid: number, bytes: number, type = 'renderer'): ProcessRow {
    return {
      pid,
      ppid: 1,
      mem: bytes,
      cmprs: 0,
      cpu: 0,
      args: `/Applications/Google Chrome.app/Contents/MacOS/Google Chrome --type=${type}`,
    };
  }

  function useRss(totalBytes: number): void {
    __setMemoryWatcherProcessSourceForTest(async () => itermRows(totalBytes));
  }

  beforeAll(async () => {
    await setupTestDb();
    client = new Client({ connectionString: TEST_DATABASE_URL });
    await client.connect();
    // Warn above 20 GB — the shipped default, set explicitly so the test does
    // not depend on whatever the seeded settings row holds.
    await client.query(
      `INSERT INTO settings (key, value, value_type)
       VALUES ('memory.iterm.warn_bytes', $1, 'number')
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
      [String(20 * GB)]
    );
    await client.query(
      `INSERT INTO settings (key, value, value_type)
       VALUES ('memory.watch.enabled', 'true', 'boolean')
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`
    );
    await client.query(
      `INSERT INTO settings (key, value, value_type)
       VALUES ('memory.chrome.renderer.warn_bytes', $1, 'number')
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
      [String(2 * GB)]
    );
  });

  afterAll(async () => {
    __setMemoryWatcherProcessSourceForTest(null);
    clearNotification(id);
    clearNotification('memory.chrome.renderer.5252');
    clearNotification('memory.chrome.renderer.5253');
    await client.end();
  });

  beforeEach(() => {
    clearNotification(id);
    clearNotification('memory.chrome.renderer.5252');
    clearNotification('memory.chrome.renderer.5253');
    footprints.clear();
  });

  it('keeps the title stable as RSS drifts above the threshold', async () => {
    useRss(24 * GB);
    await __runMemoryWatcherTickForTest();
    const firstTitle = getNotification(id)?.title;
    expect(firstTitle).toBeTruthy();

    // Well within the 25% growth window, but enough to move the rendered GB.
    useRss(26 * GB);
    await __runMemoryWatcherTickForTest();

    expect(getNotification(id)?.title).toBe(firstTitle);
    // The live figure is still reported, just not in the title.
    expect(getNotification(id)?.body).toContain('GB');
  });

  it('does not re-raise a dismissed warning while RSS drifts below the re-alert point', async () => {
    useRss(24 * GB);
    await __runMemoryWatcherTickForTest();

    dismissNotification(id);
    const dismissedAt = getNotification(id)?.updated_at;
    const revision = getNotification(id)?.revision;

    // All below the 10% gate at 26.4 GB.
    for (const gb of [24.2, 24.8, 25.4, 26, 26.3]) {
      useRss(gb * GB);
      await __runMemoryWatcherTickForTest();
    }

    const after = getNotification(id);
    expect(after?.dismissed).toBe(true);
    expect(after?.revision).toBe(revision);
    expect(after?.updated_at).toBe(dismissedAt);
    expect(listNotifications().some((n) => n.id === id)).toBe(false);
  });

  it('re-alerts once RSS grows 10% past the dismissed value', async () => {
    useRss(24 * GB);
    await __runMemoryWatcherTickForTest();
    dismissNotification(id);

    // 24 * 1.10 = 26.4 GB is the re-alert point.
    useRss(27 * GB);
    await __runMemoryWatcherTickForTest();

    const after = getNotification(id);
    expect(after?.dismissed).toBe(false);
    expect(listNotifications().some((n) => n.id === id)).toBe(true);
  });

  it('does not re-alert an undismissed warning until RSS grows 10%', async () => {
    useRss(24 * GB);
    await __runMemoryWatcherTickForTest();
    const first = getNotification(id)?.notified_at;
    expect(first).toBeTruthy();

    // Rising, but all below 26.4 GB — a standing warning is not news yet.
    for (const gb of [24.5, 25, 25.9, 26.3]) {
      useRss(gb * GB);
      await __runMemoryWatcherTickForTest();
    }
    expect(getNotification(id)?.notified_at).toBe(first);

    // Past the gate — the user should hear about it again.
    useRss(27 * GB);
    await __runMemoryWatcherTickForTest();
    expect(getNotification(id)?.notified_at).not.toBe(first);
  });

  it('does not warn when the real footprint is below the threshold', async () => {
    // mem+cmprs says 22 GB, but the pages macOS compressed are far smaller in
    // RAM than their uncompressed size suggests — really 15 GB, under the 20 GB
    // threshold. Before refinement this fired a false alarm.
    useRss(22 * GB);
    footprints.set(4242, 15 * GB);

    await __runMemoryWatcherTickForTest();
    expect(getNotification(id)).toBeUndefined();
  });

  it('still warns when the real footprint is genuinely over the threshold', async () => {
    useRss(22 * GB);
    footprints.set(4242, 21 * GB);

    await __runMemoryWatcherTickForTest();
    const notif = getNotification(id);
    expect(notif).toBeTruthy();
    // The body reports the refined figure, not the inflated estimate.
    expect(notif?.body).toContain('21');
  });

  it('skips refinement when the estimate is far below the threshold', async () => {
    // 10 GB against a 20 GB threshold is under the 80% gate, so vmmap should
    // never be consulted — a deliberately absurd footprint proves it was not.
    useRss(10 * GB);
    footprints.set(4242, 19.9 * GB);

    await __runMemoryWatcherTickForTest();
    expect(getNotification(id)).toBeUndefined();
  });

  it('falls back to the estimate when a footprint reading is unavailable', async () => {
    // vmmap can fail on a process that exited mid-tick; that PID keeps its
    // estimate rather than dropping out of the total.
    useRss(22 * GB);
    footprints.set(4242, null);

    await __runMemoryWatcherTickForTest();
    expect(getNotification(id)).toBeTruthy();
  });

  it('does not re-alert when RSS wobbles across the threshold', async () => {
    // The reported case: RSS parked on the boundary (18.1 GB vs an 18.0 GB
    // threshold) dipping below and back for hours. Each dip used to delete the
    // record, making the next up-crossing a fresh first raise.
    useRss(20.1 * GB);
    await __runMemoryWatcherTickForTest();
    const first = getNotification(id)?.notified_at;
    expect(first).toBeTruthy();

    for (const gb of [19.9, 20.1, 19.8, 20.2, 19.95, 20.05]) {
      useRss(gb * GB);
      await __runMemoryWatcherTickForTest();
    }

    expect(getNotification(id)).toBeTruthy();
    expect(getNotification(id)?.notified_at).toBe(first);
  });

  it('clears the warning once RSS drops clearly below the threshold', async () => {
    useRss(24 * GB);
    await __runMemoryWatcherTickForTest();
    expect(getNotification(id)).toBeTruthy();

    // Inside the hysteresis band (18-20 GB against a 20 GB threshold) the
    // alert persists rather than clearing.
    useRss(19 * GB);
    await __runMemoryWatcherTickForTest();
    expect(getNotification(id)).toBeTruthy();

    // Clearly below — safe to drop.
    useRss(8 * GB);
    await __runMemoryWatcherTickForTest();
    expect(getNotification(id)).toBeUndefined();
  });

  it('warns on a heavy Chrome renderer but not a GPU process', async () => {
    __setMemoryWatcherProcessSourceForTest(async () => [
      chromeRenderer(5252, 2.5 * GB),
      chromeRenderer(5253, 3 * GB, 'gpu-process'),
    ]);
    footprints.set(5252, 2.2 * GB);
    await __runMemoryWatcherTickForTest();

    const warning = getNotification('memory.chrome.renderer.5252');
    expect(warning?.title).toBe('Chrome renderer above 2.00 GB');
    expect(warning?.body).toContain('PID 5252');
    expect(warning?.body).toContain('Chrome Task Manager');
    expect(getNotification('memory.chrome.renderer.5253')).toBeUndefined();
  });

  it('uses the renderer physical footprint and clears its warning when it exits', async () => {
    __setMemoryWatcherProcessSourceForTest(async () => [chromeRenderer(5252, 2.5 * GB)]);
    footprints.set(5252, 1.7 * GB);
    await __runMemoryWatcherTickForTest();
    expect(getNotification('memory.chrome.renderer.5252')).toBeUndefined();

    footprints.set(5252, 2.3 * GB);
    await __runMemoryWatcherTickForTest();
    expect(getNotification('memory.chrome.renderer.5252')).toBeTruthy();

    __setMemoryWatcherProcessSourceForTest(async () => []);
    await __runMemoryWatcherTickForTest();
    expect(getNotification('memory.chrome.renderer.5252')).toBeUndefined();
  });

    it('does not start another process scan while one tick is still running', async () => {
      let signalStarted: (() => void) | undefined;
      let release: (() => void) | undefined;
      const started = new Promise<void>(resolve => { signalStarted = resolve });
      const blocked = new Promise<void>(resolve => { release = resolve });
      let scans = 0;
      __setMemoryWatcherProcessSourceForTest(async () => {
        scans++;
        signalStarted?.();
        await blocked;
        return itermRows(8 * GB);
      });

      const first = __runMemoryWatcherTickForTest();
      await started;
      await __runMemoryWatcherTickForTest();
      expect(scans).toBe(1);
      release?.();
      await first;
    });
});
