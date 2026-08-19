import { EventEmitter } from 'node:events';
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';

const spawnMock = vi.hoisted(() => vi.fn());
const spawnedChildren = vi.hoisted(() => [] as FakeChild[]);

interface FakeChild extends EventEmitter {
  stdout: EventEmitter;
  stderr: EventEmitter;
  connected: boolean;
  kill: ReturnType<typeof vi.fn>;
  send: ReturnType<typeof vi.fn>;
}

function makeChild(): FakeChild {
  const child = new EventEmitter() as FakeChild;
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.connected = true;
  child.kill = vi.fn(() => {
    child.connected = false;
    child.emit('exit', null, 'SIGTERM');
    return true;
  });
  child.send = vi.fn();
  return child;
}

vi.mock('child_process', () => ({
  spawn: spawnMock,
}));

describe('pty-daemon client startup', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.useFakeTimers();
    spawnedChildren.length = 0;
    spawnMock.mockReset();
    spawnMock.mockImplementation(() => {
      const child = makeChild();
      spawnedChildren.push(child);
      return child;
    });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('recovers after readiness timeout and keeps optional pid listing quiet before ready', async () => {
    const { startPtyDaemon, listDaemonPtyPids } = await import('../../src/services/pty-daemon');

    const firstStart = startPtyDaemon();
    const firstStartResult = firstStart.then(
      () => null,
      (err: Error) => err,
    );
    expect(spawnedChildren).toHaveLength(1);

    const pidsBeforeReady = await listDaemonPtyPids();
    expect(pidsBeforeReady.size).toBe(0);
    expect(spawnedChildren[0].send).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(5000);
    await expect(firstStartResult).resolves.toMatchObject({
      message: 'Timed out waiting for PTY daemon readiness',
    });
    expect(spawnedChildren[0].kill).toHaveBeenCalledWith('SIGTERM');

    const secondStart = startPtyDaemon();
    expect(spawnedChildren).toHaveLength(2);
    spawnedChildren[1].emit('message', { type: 'daemon_ready' });
    await expect(secondStart).resolves.toBeUndefined();
  });
});
