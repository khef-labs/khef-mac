import { describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { runScanCycle, scanTaskDirs } from '../../src/services/active-sessions';

describe('active session scan limits', () => {
  it('bounds concurrent fuser checks across task directories', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'khef-task-scan-'));
    try {
      for (let i = 0; i < 12; i++) fs.mkdirSync(path.join(root, `task-${i}`));
      let active = 0;
      let peak = 0;
      const check = async () => {
        active++;
        peak = Math.max(peak, active);
        await new Promise(resolve => setTimeout(resolve, 5));
        active--;
        return 123;
      };
      const result = await scanTaskDirs(root, check);
      expect(result.size).toBe(12);
      expect(peak).toBeLessThanOrEqual(4);
      expect(peak).toBeGreaterThan(1);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('skips a scan cycle while the previous one is unfinished', async () => {
    let finish: (() => void) | undefined;
    const work = vi.fn(() => new Promise<void>(resolve => { finish = resolve }));
    const first = runScanCycle(work);
    await runScanCycle(work);
    expect(work).toHaveBeenCalledTimes(1);
    finish?.();
    await first;
    const next = vi.fn(async () => undefined);
    await runScanCycle(next);
    expect(next).toHaveBeenCalledTimes(1);
  });
});
