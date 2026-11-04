import { describe, expect, it, vi, beforeEach } from 'vitest';
import { readFileSync, statSync, existsSync } from 'fs';
const exec = vi.hoisted(() => vi.fn());
vi.mock('child_process', async original => ({
  ...await original<typeof import('child_process')>(), execFile: exec,
}));
vi.mock('../../src/services/pty-daemon', () => ({
  findPtyIdByPid: vi.fn(async () => 'pty1'),
  ptyHasPendingInput: vi.fn(async () => false),
  writeCommandToPty: vi.fn(async () => {}),
}));
vi.mock('../../src/services/iterm-screen', () => ({
  hasEmptyPromptAtCursor: vi.fn(() => false),
  ghostSuggestionBlocker: vi.fn(() => 'Prompt text is not marked as a suggestion.'),
  readItermScreen: vi.fn(async () => ({})),
}));
import { ghostSuggestionBlocker, hasEmptyPromptAtCursor, readItermScreen } from '../../src/services/iterm-screen';
import { hasEmptyAssistantPrompt, submitSessionCommand, assertSessionCommandReady, SessionCommandNotSubmittedError } from '../../src/services/session-command';
import { writeCommandToPty, ptyHasPendingInput } from '../../src/services/pty-daemon';
import type { ActiveSessionRow } from '../../src/services/active-sessions';

describe('session command delivery', () => {
  beforeEach(() => { vi.clearAllMocks(); });
  it('recognizes both assistant prompts and rejects drafts and unknown screens', () => {
    expect(hasEmptyAssistantPrompt('done\n❯ \nstatus')).toBe(true);
    expect(hasEmptyAssistantPrompt('done\n› \nstatus')).toBe(true);
    expect(hasEmptyAssistantPrompt('done\n›  \nstatus')).toBe(true);
    expect(hasEmptyAssistantPrompt('› Implement {feature}\nstatus')).toBe(false);
    expect(hasEmptyAssistantPrompt('❯ Try "fix the tests"\nstatus')).toBe(false);
    expect(hasEmptyAssistantPrompt('› my unsent draft\nstatus')).toBe(false);
    expect(hasEmptyAssistantPrompt('$ ')).toBe(false);
  });

  it('sends an unprefixed command to the exact iTerm session with paste boundaries', async () => {
    exec.mockImplementation((_command, args, _options, callback) => callback(null, {
      stdout: args[1].includes('return contents') ? '› \n' : 'ok\n',
    }));
    await submitSessionCommand({ terminal_session_id: 'w0t0:terminal-guid' } as ActiveSessionRow, '/compact');
    const script = exec.mock.lastCall![1][1] as string;
    expect(script).toContain('if id of s is "terminal-guid"');
    expect(script).toContain('"[200~" & commandText');
    expect(exec.mock.lastCall![1][3]).toBe('/compact');
    expect(script).toMatch(/newline no\s+delay 0\.3\s+tell s to write text ""/);
    expect(script).not.toContain('Live message');
  });

  it('never writes over an iTerm draft', async () => {
    exec.mockImplementation((_command, _args, _options, callback) => callback(null, { stdout: '› unsent draft\n' }));
    await expect(submitSessionCommand({ terminal_session_id: 'guid' } as ActiveSessionRow, '/compact')).rejects.toThrow('empty assistant prompt');
    expect(exec).toHaveBeenCalledTimes(1);
  });

  it('requires live cursor proof when a stale transcript reports busy', async () => {
    exec.mockImplementation((_command, args, _options, callback) => callback(null, {
      stdout: args[1].includes('return contents') ? '› \n' : 'ok\n',
    }));
    const session = { terminal_session_id: 'guid' } as ActiveSessionRow;
    await expect(submitSessionCommand(session, 'message', undefined, { requireCursorProof: true })).rejects.toThrow('cursor at an empty');
    expect(exec).toHaveBeenCalledTimes(1);
    vi.mocked(hasEmptyPromptAtCursor).mockReturnValueOnce(true);
    expect(await submitSessionCommand(session, 'message', undefined, { requireCursorProof: true })).toBe(true);
    expect(exec).toHaveBeenCalledTimes(3);
  });

  it('allows a verified ghost suggestion without accepting it with Tab', async () => {
    exec.mockImplementation((_command, args, _options, callback) => callback(null, { stdout: args[1].includes('return contents') ? '❯ fix the claude compact stall\n' : 'ok\n' }));
    vi.mocked(ghostSuggestionBlocker).mockReturnValueOnce(null);
    await submitSessionCommand({ terminal_session_id: 'guid' } as ActiveSessionRow, 'test message');
    expect(exec).toHaveBeenCalledTimes(2);
    expect(exec.mock.lastCall![1][3]).toBe('test message');
  });

    it('manual force delivery skips optional iTerm prompt inspection', async () => {
    exec.mockImplementation((_command, args, _options, callback) => callback(null, {
      stdout: args[1].includes('return contents') ? '❯ ok, hold for instructions\n' : 'ok\n',
    }));
    const session = { terminal_session_id: 'guid' } as ActiveSessionRow;
    await expect(submitSessionCommand(session, 'message')).rejects.toThrow('not marked as a suggestion');
    expect(await submitSessionCommand(session, 'message', undefined, { forcePrompt: true })).toBe(true);
    expect(exec).toHaveBeenCalledTimes(3);
      expect(readItermScreen).toHaveBeenCalledTimes(1);
      expect(ghostSuggestionBlocker).toHaveBeenCalledTimes(1);
  });

  it('revalidates after reading the prompt and skips an already consumed message', async () => {
    const events: string[] = [];
    exec.mockImplementation((_command, _args, _options, callback) => { events.push('read'); callback(null, { stdout: '› \n' }); });
    const sent = await submitSessionCommand({ terminal_session_id: 'guid' } as ActiveSessionRow, 'message', async () => { events.push('revalidate'); return false; });
    expect(sent).toBe(false);
    expect(events).toEqual(['read', 'revalidate']);
    expect(exec).toHaveBeenCalledTimes(1);
  });

  it('rejects a screen change between readiness and the actual write', async () => {
    exec.mockImplementation((_command, args, _options, callback) => callback(null, { stdout: args[1].includes('return contents') ? '› \n\n' : 'prompt_changed\n' }));
    await expect(submitSessionCommand({ terminal_session_id: 'guid' } as ActiveSessionRow, 'message')).rejects.toThrow('terminal changed');
    const script = exec.mock.lastCall![1][1] as string;
    expect(script.indexOf('if (contents of s) is not')).toBeLessThan(script.indexOf('tell s to write text'));
    expect(script).toContain('is not expectedScreen');
    expect(existsSync(exec.mock.lastCall![1][2])).toBe(false);
  });

  it('compares a large Unicode screen through a private file without embedding its contents in the script', async () => {
    const screen = 'private transcript “quotes” \\ slash\r\n'.repeat(10_000) + '› \n';
    let path = '';
    exec.mockImplementation((_command, args, _options, callback) => {
      if (args[1].includes('return contents')) return callback(null, { stdout: screen + '\n' });
      path = args[2];
      expect(readFileSync(path, 'utf8')).toBe(screen);
      expect(statSync(path).mode & 0o777).toBe(0o600);
      expect(args[1].length).toBeLessThan(2000);
      expect(args.join(' ')).not.toContain('private transcript');
      callback(null, { stdout: 'ok\n' });
    });
    await submitSessionCommand({ terminal_session_id: 'guid' } as ActiveSessionRow, '/compact');
    expect(existsSync(path)).toBe(false);
  });

  it('redacts subprocess output and cleans up the screen file on submission failure', async () => {
    let path = '';
    exec.mockImplementation((_command, args, _options, callback) => {
      if (args[1].includes('return contents')) return callback(null, { stdout: 'private transcript\n› \n' });
      path = args[2];
      callback(Object.assign(new Error('Command failed: osascript -e private transcript'), { stderr: 'private transcript: syntax error (-2741)\n' }));
    });
    const error = await submitSessionCommand({ terminal_session_id: 'guid' } as ActiveSessionRow, '/compact').catch(error => error as Error);
    expect(error.message).toContain('AppleScript -2741');
    expect(error).toBeInstanceOf(SessionCommandNotSubmittedError);
    expect(error.message).toContain('could not start');
    expect(error.message).not.toMatch(/private transcript|osascript|Command failed/);
    expect(existsSync(path)).toBe(false);
    expect(exec).toHaveBeenCalledTimes(2);
  });

  it('reports automation permission denial without exposing script or stderr', async () => {
    exec.mockImplementation((_command, _args, _options, callback) => callback(Object.assign(new Error('Command failed: osascript'), { stderr: 'not authorized (-1743)\n' })));
    await expect(assertSessionCommandReady({ terminal_session_id: 'guid' } as ActiveSessionRow)).rejects.toThrow('Privacy & Security → Automation');
  });

  it('does not automatically retry a write that times out', async () => {
    exec.mockImplementation((_command, args, _options, callback) => {
      if (args[1].includes('return contents')) return callback(null, { stdout: '› \n' });
      callback(Object.assign(new Error('Command failed: osascript'), { killed: true }));
    });
    await expect(submitSessionCommand({ terminal_session_id: 'guid' } as ActiveSessionRow, '/compact')).rejects.toThrow('command may already have been sent');
    expect(exec).toHaveBeenCalledTimes(2);
  });

  it('uses guarded daemon input for in-browser sessions', async () => {
    await submitSessionCommand({ terminal_session_id: null, pid: 123 } as ActiveSessionRow, '/compact');
    expect(writeCommandToPty).toHaveBeenCalledWith('pty1', '/compact');
    vi.mocked(ptyHasPendingInput).mockResolvedValueOnce(true);
    await expect(submitSessionCommand({ terminal_session_id: null, pid: 123 } as ActiveSessionRow, '/compact')).rejects.toThrow('Clear');
    expect(writeCommandToPty).toHaveBeenCalledTimes(1);
  });
});
