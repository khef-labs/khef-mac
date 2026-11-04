import { describe, expect, it, vi } from 'vitest';

const commands = vi.hoisted(() => ({ names: [] as string[] }));
vi.mock('child_process', () => ({
  execFile: (command: string, _args: string[], callback: (error: Error | null, result: { stdout: string; stderr: string }) => void) => {
    commands.names.push(command);
    const stdout = command === 'top'
      ? 'Processes: 1\nPID MEM CMPRS CPU\n123 100M 20M 3.0\n'
      : 'PID PPID ARGS\n123 1 /Applications/Test.app/Contents/MacOS/Test\n';
    setTimeout(() => callback(null, { stdout, stderr: '' }), 5);
  },
}));

import { gatherProcessRows } from '../../src/routes/stats';

describe('process snapshots', () => {
  it('shares simultaneous top and ps calls and briefly reuses the result', async () => {
    const [first, second] = await Promise.all([gatherProcessRows(), gatherProcessRows()]);
    expect(first).toEqual(second);
    expect(first).toHaveLength(1);
    expect(commands.names.sort()).toEqual(['ps', 'top']);
    await gatherProcessRows();
    expect(commands.names).toHaveLength(2);
  });
});
