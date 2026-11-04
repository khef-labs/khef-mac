import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';

import { killProcess, isPidAlive } from '../../src/services/process-kill';
import { gatherProcessRows } from '../../src/routes/stats';

/**
 * The Stats page kill action accepts an arbitrary client-supplied PID, so it
 * has none of the "this PID came out of our own database" safety that
 * terminateSession relies on. These tests pin the guards that stand in for it.
 */
describe('killProcess guards', () => {
  const spawned: ChildProcess[] = [];

  function spawnSleeper(): ChildProcess {
    // A real child so the liveness and signal paths are exercised end to end
    // rather than mocked.
    const child = spawn('sleep', ['30'], { stdio: 'ignore' });
    spawned.push(child);
    return child;
  }

  async function waitForExit(child: ChildProcess, timeoutMs = 5000): Promise<boolean> {
    if (child.exitCode !== null || child.signalCode !== null) return true;
    return new Promise((resolve) => {
      const timer = setTimeout(() => resolve(false), timeoutMs);
      child.once('exit', () => {
        clearTimeout(timer);
        resolve(true);
      });
    });
  }

  afterEach(() => {
    for (const child of spawned) {
      if (child.exitCode === null && child.signalCode === null) {
        try { child.kill('SIGKILL'); } catch { /* already gone */ }
      }
    }
    spawned.length = 0;
    vi.restoreAllMocks();
  });

  it('refuses to kill the khef API process itself', async () => {
    const result = await killProcess(process.pid, 'SIGTERM');
    expect(result.killed).toBe(false);
    expect(result.reason).toBe('self');
    expect(result.message).toContain('khef API process');
  });

  it('refuses init (pid 1)', async () => {
    const result = await killProcess(1, 'SIGKILL');
    expect(result.killed).toBe(false);
    expect(result.reason).toBe('protected-pid');
  });

  it('refuses khef stack siblings, not just ancestors', async () => {
    // The ancestor walk protects this process and its parents, but the UI proxy
    // and Vite dev server are siblings. Killing the PID listening on the API
    // port during manual testing took down server/proxy.js and the web UI —
    // this pins the pattern-based guard that now covers them.
    const child = spawn('node', [
      '-e',
      // Give the process an argv that matches the proxy pattern without
      // actually being the proxy.
      'process.title="khef/apps/ui/server/proxy.js"; setTimeout(()=>{}, 30000)',
    ], { stdio: 'ignore' });
    spawned.push(child);

    // The guard reads `ps` args, which for `node -e` include the script text,
    // so the pattern matches on the inline source above.
    const result = await killProcess(child.pid!, 'SIGTERM');
    expect(result.killed).toBe(false);
    expect(result.reason).toBe('protected-pid');
    expect(result.message).toContain('khef stack');
    expect(isPidAlive(child.pid!)).toBe(true);
  });

  it('refuses a pid that is not running', async () => {
    const child = spawnSleeper();
    const pid = child.pid!;
    child.kill('SIGKILL');
    await waitForExit(child);

    const result = await killProcess(pid, 'SIGTERM');
    expect(result.killed).toBe(false);
    expect(result.reason).toBe('not-alive');
  });

  it('refuses an invalid pid', async () => {
    for (const bad of [0, -1, 1.5, Number.NaN]) {
      const result = await killProcess(bad, 'SIGTERM');
      expect(result.killed).toBe(false);
    }
  });

  it('refuses when the live process name no longer matches what the caller saw', async () => {
    // The recycled-PID case: the Stats page caches rows for up to 30s, so the
    // PID the user clicked may since belong to something else.
    const child = spawnSleeper();
    const result = await killProcess(child.pid!, 'SIGTERM', 'Google Chrome');

    expect(result.killed).toBe(false);
    expect(result.reason).toBe('name-mismatch');
    expect(result.matched_name).toBe('sleep 30');
    // Critically, the process is untouched.
    expect(isPidAlive(child.pid!)).toBe(true);
  });

  it('checks a fresh process list even when the Stats snapshot is cached', async () => {
    await gatherProcessRows();
    const child = spawnSleeper();
    const result = await killProcess(child.pid!, 'SIGTERM', 'Google Chrome');

    expect(result.killed).toBe(false);
    expect(result.reason).toBe('name-mismatch');
    expect(result.matched_name).toBe('sleep 30');
    expect(isPidAlive(child.pid!)).toBe(true);
  });

  it('kills with SIGTERM when the name matches', async () => {
    const child = spawnSleeper();
    const result = await killProcess(child.pid!, 'SIGTERM', 'sleep 30');

    expect(result.killed).toBe(true);
    expect(result.signal).toBe('SIGTERM');
    expect(await waitForExit(child)).toBe(true);
    expect(child.signalCode).toBe('SIGTERM');
  });

  it('kills with SIGKILL when asked', async () => {
    const child = spawnSleeper();
    const result = await killProcess(child.pid!, 'SIGKILL', 'sleep 30');

    expect(result.killed).toBe(true);
    expect(result.signal).toBe('SIGKILL');
    expect(await waitForExit(child)).toBe(true);
    expect(child.signalCode).toBe('SIGKILL');
  });

  it('kills without an expected name (identity check is opt-in)', async () => {
    const child = spawnSleeper();
    const result = await killProcess(child.pid!, 'SIGTERM');

    expect(result.killed).toBe(true);
    expect(await waitForExit(child)).toBe(true);
  });
});
