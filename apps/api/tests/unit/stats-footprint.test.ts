import { describe, expect, it, vi } from 'vitest';

const vmmap = vi.hoisted(() => ({ calls: 0, active: 0, peak: 0, failPid: '' }));

vi.mock('child_process', () => ({
  execFile: (_command: string, args: string[], _options: unknown, callback: (error: Error | null, result?: { stdout: string; stderr: string }) => void) => {
    vmmap.calls++;
    vmmap.active++;
    vmmap.peak = Math.max(vmmap.peak, vmmap.active);
    setTimeout(() => {
      vmmap.active--;
      if (args[1] === vmmap.failPid) callback(new Error('process exited'));
      else callback(null, { stdout: 'Physical footprint: 1G\n', stderr: '' });
    }, 10);
  },
}));

import { getPhysFootprint } from '../../src/routes/stats';

describe('phys_footprint sampling', () => {
  it('shares an in-flight vmmap reading for the same PID', async () => {
    const results = await Promise.all(Array.from({ length: 8 }, () => getPhysFootprint(900001)));
    expect(results).toEqual(Array(8).fill(1024 ** 3));
    expect(vmmap.calls).toBe(1);
    expect(await getPhysFootprint(900001)).toBe(1024 ** 3);
    expect(vmmap.calls).toBe(1);
  });

  it('limits vmmap subprocesses across concurrent PIDs', async () => {
    vmmap.peak = 0;
    const results = await Promise.all(Array.from({ length: 12 }, (_, i) => getPhysFootprint(900100 + i)));
    expect(results).toEqual(Array(12).fill(1024 ** 3));
    expect(vmmap.peak).toBeLessThanOrEqual(4);
    expect(vmmap.peak).toBeGreaterThan(1);
  });

  it('briefly caches failed readings so repeated requests do not respawn vmmap', async () => {
    vmmap.failPid = '900999';
    const callsBefore = vmmap.calls;
    expect(await getPhysFootprint(900999)).toBeNull();
    expect(await getPhysFootprint(900999)).toBeNull();
    expect(vmmap.calls - callsBefore).toBe(1);
    vmmap.failPid = '';
  });

  it('allows a longer refresh interval for the process list', async () => {
    const clock = vi.spyOn(Date, 'now');
    const callsBefore = vmmap.calls;
    try {
      clock.mockReturnValue(1_000_000);
      await getPhysFootprint(900201, 120_000);
      clock.mockReturnValue(1_031_000);
      await getPhysFootprint(900201, 120_000);
      expect(vmmap.calls - callsBefore).toBe(1);

      clock.mockReturnValue(1_121_000);
      await getPhysFootprint(900201, 120_000);
      expect(vmmap.calls - callsBefore).toBe(2);
    } finally {
      clock.mockRestore();
    }
  });
});
