import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { appendFile, mkdtemp, rm, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { randomUUID } from 'crypto';

const mocks = vi.hoisted(() => ({ session: vi.fn(), running: vi.fn(), path: vi.fn(), submit: vi.fn() }));
vi.mock('../../src/services/active-sessions', () => ({ getActiveSessionBySessionId: mocks.session }));
vi.mock('../../src/services/compact-summary', () => ({ compactSummaryService: { isRunning: mocks.running } }));
vi.mock('../../src/services/live-transcript-path', () => ({ resolveLiveTranscriptPath: mocks.path }));
vi.mock('../../src/services/session-command', () => ({
  submitSessionCommand: mocks.submit,
  SessionCommandNotReadyError: class SessionCommandNotReadyError extends Error {},
  SessionCommandNotSubmittedError: class SessionCommandNotSubmittedError extends Error {},
}));
import { deliverLiveNudge } from '../../src/services/live-message-terminal';
import { SessionCommandNotReadyError, SessionCommandNotSubmittedError } from '../../src/services/session-command';

const row = (value: object) => JSON.stringify({ timestamp: new Date(Date.now() + 1000).toISOString(), ...value }) + '\n';
describe('guarded live-message delivery', () => {
  let dir: string;
  let path: string;
  let id: string;
  beforeEach(async () => {
    vi.clearAllMocks();
    dir = await mkdtemp(join(tmpdir(), 'live-message-terminal-'));
    path = join(dir, 'session.jsonl');
    id = randomUUID();
    mocks.session.mockResolvedValue({ status: 'active', pid: process.pid, assistant_handle: 'claude-code', terminal_session_id: 'guid' });
    mocks.running.mockReturnValue(false);
    mocks.path.mockResolvedValue(path);
    mocks.submit.mockImplementation(async (_session, _text, beforeWrite) => await beforeWrite());
    await writeFile(path, row({ type: 'assistant', message: { stop_reason: 'end_turn' } }));
  });
  afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

    it.each(['claude-code', 'codex-cli'])('submits only at an idle %s prompt', async assistant_handle => {
    mocks.session.mockResolvedValue({ status: 'active', pid: process.pid, assistant_handle, terminal_session_id: 'guid' });
    if (assistant_handle === 'codex-cli') await writeFile(path, row({ type: 'event_msg', payload: { type: 'task_complete' } }));
    expect(await deliverLiveNudge(id, 'hello')).toMatchObject({ delivered: true, queued: false, delivery_method: 'iterm' });
      expect(mocks.submit).toHaveBeenCalledWith(expect.objectContaining({ assistant_handle }), 'hello', expect.any(Function),
        assistant_handle === 'codex-cli' ? { requireCursorProof: false, forcePrompt: true } : { requireCursorProof: false });
  });
    it('passes a manual prompt override only for an explicit force delivery', async () => {
      expect(await deliverLiveNudge(id, 'hello', undefined, { forcePrompt: true })).toMatchObject({ delivered: true });
      expect(mocks.submit).toHaveBeenCalledWith(expect.any(Object), 'hello', expect.any(Function),
        { requireCursorProof: false, forcePrompt: true });
    });
  it('waits during a daemon PTY assistant response', async () => {
    mocks.session.mockResolvedValue({ status: 'active', pid: process.pid, assistant_handle: 'claude-code', terminal_session_id: null });
    await appendFile(path, row({ type: 'user', message: { content: 'working' } }));
    expect(await deliverLiveNudge(id, 'hello')).toMatchObject({ delivered: false, queued: true });
    expect(mocks.submit).not.toHaveBeenCalled();
  });
    it.each(['claude-code', 'codex-cli'])('delivers to a clear %s iTerm prompt when the transcript missed completion', async assistant_handle => {
    mocks.session.mockResolvedValue({ status: 'active', pid: process.pid, assistant_handle, terminal_session_id: 'guid' });
    await appendFile(path, row({ type: 'user', message: { content: 'work completed, but no end event was recorded' } }));
    expect(await deliverLiveNudge(id, 'hello')).toMatchObject({ delivered: true, delivery_method: 'iterm' });
      expect(mocks.submit).toHaveBeenCalledWith(expect.any(Object), 'hello', expect.any(Function),
        assistant_handle === 'codex-cli' ? { requireCursorProof: false, forcePrompt: true } : { requireCursorProof: true });
  });
  it('keeps a message queued when the iTerm composer contains a draft despite a stale transcript', async () => {
    await appendFile(path, row({ type: 'user', message: { content: 'working' } }));
    mocks.submit.mockRejectedValueOnce(new SessionCommandNotReadyError('The terminal must show an empty assistant prompt.'));
    expect(await deliverLiveNudge(id, 'hello')).toMatchObject({ delivered: false, queued: true });
  });
  it('waits during compaction', async () => {
    mocks.running.mockReturnValue(true);
    expect(await deliverLiveNudge(id, 'hello')).toMatchObject({ queued: true });
    expect(mocks.submit).not.toHaveBeenCalled();
  });
  it('retries a typed draft refusal without blocking the next attempt', async () => {
    mocks.submit.mockRejectedValueOnce(new SessionCommandNotReadyError('Clear the terminal input'));
    expect(await deliverLiveNudge(id, 'hello')).toMatchObject({ queued: true });
    expect(await deliverLiveNudge(id, 'hello')).toMatchObject({ delivered: true });
  });
  it('blocks another write during the uncertainty grace period', async () => {
    mocks.submit.mockImplementationOnce(async (_session, _text, beforeWrite) => { await beforeWrite(); throw new Error('write timed out'); });
    expect(await deliverLiveNudge(id, 'hello')).toMatchObject({ delivered: false, queued: false });
    expect(await deliverLiveNudge(id, 'second')).toMatchObject({ queued: true });
    expect(mocks.submit).toHaveBeenCalledTimes(1);
  });

  it.each(['claude-code', 'codex-cli'])('unblocks the next %s message when an acknowledged write has no turn-start event', async assistant_handle => {
    mocks.session.mockResolvedValue({ status: 'active', pid: process.pid, assistant_handle, terminal_session_id: 'guid' });
    if (assistant_handle === 'codex-cli') await writeFile(path, row({ type: 'event_msg', payload: { type: 'task_complete' } }));
    expect((await deliverLiveNudge(id, 'first')).delivered).toBe(true);
    expect((await deliverLiveNudge(id, 'second')).queued).toBe(true);
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 16_000);
    try { expect((await deliverLiveNudge(id, 'second')).delivered).toBe(true); }
    finally { clock.mockRestore(); }
    expect(mocks.submit.mock.calls.map(call => call[1])).toEqual(['first', 'second']);
  });

  it('still refuses a typed draft after the turn-start wait expires and recovers when cleared', async () => {
    await deliverLiveNudge(id, 'first');
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 16_000);
    try {
      mocks.submit.mockRejectedValueOnce(new SessionCommandNotReadyError('Clear the terminal input'));
      expect(await deliverLiveNudge(id, 'second')).toMatchObject({ queued: true, delivery_error: 'Clear the terminal input' });
      expect((await deliverLiveNudge(id, 'second')).delivered).toBe(true);
    } finally { clock.mockRestore(); }
  });

  it('waits for a busy terminal even after the turn-start deadline passes', async () => {
    await deliverLiveNudge(id, 'first');
    await appendFile(path, row({ type: 'user', message: { content: 'first' } }));
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 16_000);
    try {
      mocks.submit.mockRejectedValueOnce(new SessionCommandNotReadyError('The terminal must show an empty assistant prompt.'));
      expect((await deliverLiveNudge(id, 'second')).queued).toBe(true);
      expect(mocks.submit).toHaveBeenCalledTimes(2);
      await appendFile(path, row({ type: 'assistant', message: { stop_reason: 'end_turn' } }));
      expect((await deliverLiveNudge(id, 'second')).delivered).toBe(true);
    } finally { clock.mockRestore(); }
  });

  it('allows a guarded retry after an uncertain write never starts a transcript turn', async () => {
    mocks.submit.mockImplementationOnce(async (_session, _text, beforeWrite) => { await beforeWrite(); throw new Error('write timed out'); });
    expect(await deliverLiveNudge(id, 'hello')).toMatchObject({ delivered: false, queued: false });
    expect(await deliverLiveNudge(id, 'hello')).toMatchObject({ delivered: false, queued: true });
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 16_000);
    try { expect(await deliverLiveNudge(id, 'hello')).toMatchObject({ delivered: true }); }
    finally { clock.mockRestore(); }
    expect(mocks.submit).toHaveBeenCalledTimes(2);
  });

  it('keeps waiting after an uncertain write when the terminal is still busy', async () => {
    mocks.submit.mockImplementationOnce(async (_session, _text, beforeWrite) => { await beforeWrite(); throw new Error('write timed out'); });
    await deliverLiveNudge(id, 'hello');
    await appendFile(path, row({ type: 'user', message: { content: 'hello' } }));
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 16_000);
    try {
      mocks.submit.mockRejectedValueOnce(new SessionCommandNotReadyError('The terminal must show an empty assistant prompt.'));
      expect(await deliverLiveNudge(id, 'hello')).toMatchObject({ delivered: false, queued: true });
    }
    finally { clock.mockRestore(); }
    expect(mocks.submit).toHaveBeenCalledTimes(2);
  });

  it('does not strand subsequent messages behind a turn when the write could not start', async () => {
    mocks.submit.mockImplementationOnce(async (_session, _text, beforeWrite) => {
      await beforeWrite();
      throw new SessionCommandNotSubmittedError('Terminal command could not start (AppleScript -2741).');
    });
    expect(await deliverLiveNudge(id, 'hello')).toMatchObject({ delivered: false, queued: true });
    // No new transcript turn exists: the first command never executed.
    expect(await deliverLiveNudge(id, 'hello')).toMatchObject({ delivered: true, queued: false });
    expect(mocks.submit).toHaveBeenCalledTimes(2);
  });
  it('waits for a new complete turn after a nudge, including transcript lag', async () => {
    expect((await deliverLiveNudge(id, 'first')).delivered).toBe(true);
    expect((await deliverLiveNudge(id, 'second')).queued).toBe(true);
    await appendFile(path, row({ type: 'user', message: { content: 'first' } }));
    expect((await deliverLiveNudge(id, 'second')).queued).toBe(true);
    await appendFile(path, row({ type: 'assistant', message: { stop_reason: 'end_turn' } }));
    expect((await deliverLiveNudge(id, 'second')).delivered).toBe(true);
    expect(mocks.submit).toHaveBeenCalledTimes(2);
  });
  it('does not type a message removed during readiness checks', async () => {
    expect(await deliverLiveNudge(id, 'gone', async () => false)).toEqual({ delivered: false, queued: false });
    expect(mocks.submit).not.toHaveBeenCalled();
  });
  it('rechecks idle after a slow terminal read when the draft was submitted meanwhile', async () => {
    mocks.submit.mockImplementationOnce(async (_session, _text, beforeWrite) => {
      await appendFile(path, row({ type: 'user', message: { content: 'test' } }));
      return await beforeWrite();
    });
    expect(await deliverLiveNudge(id, 'hello')).toMatchObject({ delivered: false, queued: true });
  });
  it('does not write when the inbox was read during the terminal read', async () => {
    const pending = vi.fn().mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    expect(await deliverLiveNudge(id, 'hello', pending)).toEqual({ delivered: false, queued: false });
    expect(pending).toHaveBeenCalledTimes(2);
  });
  it('queues inactive and missing-transcript sessions without submitting', async () => {
    mocks.session.mockResolvedValueOnce(null);
    expect((await deliverLiveNudge(id, 'hello')).queued).toBe(true);
    mocks.path.mockRejectedValueOnce(new Error('transcript not created yet'));
    expect((await deliverLiveNudge(id, 'hello')).queued).toBe(true);
    expect(mocks.submit).not.toHaveBeenCalled();
  });
});
