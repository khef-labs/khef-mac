import { describe, expect, it } from 'vitest';
import { withSessionFileLock } from '../../src/services/session-sync';

describe('session file sync lock', () => {
  it('serializes the same file while allowing another file to sync', async () => {
    const events: string[] = [];
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>(resolve => { releaseFirst = resolve; });

    const first = withSessionFileLock('/sessions/one.jsonl', async () => {
      events.push('first start');
      await firstGate;
      events.push('first end');
    });
    const second = withSessionFileLock('/sessions/one.jsonl', async () => {
      events.push('second start');
    });
    const other = withSessionFileLock('/sessions/two.jsonl', async () => {
      events.push('other start');
    });

    await other;
    expect(events).toEqual(['first start', 'other start']);
    releaseFirst();
    await Promise.all([first, second]);
    expect(events).toEqual(['first start', 'other start', 'first end', 'second start']);
  });

  it('releases the queue after a failed sync', async () => {
    const failed = withSessionFileLock('/sessions/failure.jsonl', async () => {
      throw new Error('parse failed');
    });
    const next = withSessionFileLock('/sessions/failure.jsonl', async () => 'recovered');
    await expect(failed).rejects.toThrow('parse failed');
    await expect(next).resolves.toBe('recovered');
  });
});
