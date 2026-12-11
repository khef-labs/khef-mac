import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { appendFile, mkdtemp, rm, stat, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { setTimeout as realTimeout } from 'timers';
import { CompactSummaryService, summaryLoadCommand } from '../../src/services/compact-summary';
import { CompactSummaryCursor, CompactSummaryTranscript, readCompactSummaryTail } from '../../src/services/compact-summary-transcript';
import type { ActiveSessionRow } from '../../src/services/active-sessions';
import { SessionCommandNotReadyError } from '../../src/services/session-command';

const SESSION = '11111111-1111-4111-8111-111111111111';
const SNAPSHOT = '22222222-2222-4222-8222-222222222222';
const record = (value: unknown) => `${JSON.stringify({ timestamp: new Date().toISOString(), ...(value as object) })}\n`;
const event = (type: string) => ({ type: 'event_msg', payload: { type } });

describe('compact and load summary', () => {
  let directory: string;
  let file: string;
  let service: CompactSummaryService;
  let session: ActiveSessionRow;
  let deps: any;

  beforeEach(async () => {
    vi.useFakeTimers();
    directory = await mkdtemp(join(tmpdir(), 'compact-summary-'));
    file = join(directory, 'session.jsonl');
    await writeFile(file, record(event('task_complete')));
    session = {
      id: SESSION, assistant_handle: 'codex-cli', status: 'active', pid: 123,
      file_path: file, terminal_session_id: 'terminal-guid',
    } as ActiveSessionRow;
    deps = {
      session: vi.fn(async () => session), snapshot: vi.fn(async () => true),
      ready: vi.fn(async () => {}), submit: vi.fn(async () => {}),
      tail: readCompactSummaryTail, size: async (path: string) => (await stat(path)).size,
      alive: vi.fn(() => true),
    };
    service = new CompactSummaryService(deps, 10_000);
  });

  afterEach(async () => {
    service.dispose();
    vi.useRealTimers();
    await rm(directory, { recursive: true, force: true });
  });

  // Let the async file reads inside the scheduled tick settle. Real I/O does
  // not advance Vitest's fake timer clock.
  async function tick() {
    await vi.advanceTimersByTimeAsync(1000);
    await new Promise<void>(resolve => realTimeout(resolve, 25));
  }

  for (const assistant of ['claude-code', 'codex-cli']) {
    it(`sequences compact, pinned fetch and confirmed result for ${assistant}`, async () => {
      session.assistant_handle = assistant;
      if (assistant === 'claude-code') await writeFile(file, record({ type: 'system', subtype: 'turn_duration' }));
      expect((await service.start(SESSION, SNAPSHOT)).phase).toBe('compacting');
      expect(deps.submit.mock.calls.map((call: any) => call[1])).toEqual(['/compact']);
      await tick();
      expect(deps.submit).toHaveBeenCalledTimes(1);
      if (assistant === 'codex-cli') {
        await appendFile(file, record({ type: 'compacted', payload: {} }));
        await tick();
        expect(deps.submit).toHaveBeenCalledTimes(1); // Wait for task_complete too.
        await appendFile(file, record(event('task_complete')));
      } else {
        await appendFile(file, record({ type: 'system', subtype: 'compact_boundary' }));
        await appendFile(file, [
          { type: 'user', isCompactSummary: true, message: { content: 'This session is being continued…' } },
          { type: 'user', isMeta: true, message: { content: '<local-command-caveat>Local command output</local-command-caveat>' } },
          { type: 'user', message: { content: '<command-name>/compact</command-name>' } },
          { type: 'user', message: { content: '<local-command-stdout>Compacted</local-command-stdout>' } },
        ].map(record).join(''));
      }
      await tick();
      expect(deps.submit).toHaveBeenLastCalledWith(session, summaryLoadCommand(assistant, SNAPSHOT));
      expect((await service.status(SESSION)).operation?.phase).toBe('loading');
      if (assistant === 'claude-code') {
        await appendFile(file, record({ type: 'assistant', message: { stop_reason: 'tool_use', content: [
          { type: 'tool_use', id: 'fetch1', name: 'mcp__khef__get_session_summary', input: { id: SNAPSHOT } },
        ] } }));
        await appendFile(file, record({ type: 'user', message: { content: [
          { type: 'tool_result', tool_use_id: 'fetch1', content: `# Session Summary\nSnapshot: ${SNAPSHOT}\nSaved summary content` },
        ] } }));
      } else {
        await appendFile(file, record({ type: 'response_item', payload: {
          type: 'custom_tool_call', call_id: 'fetch1', name: 'exec',
          input: `text(await tools.mcp__khef__get_session_summary({id: '${SNAPSHOT}'}))`,
        } }));
        await appendFile(file, record({ type: 'response_item', payload: {
          type: 'custom_tool_call_output', call_id: 'fetch1', output: `# Session Summary\nSnapshot: ${SNAPSHOT}\nSaved summary content`,
        } }));
      }
      await tick();
      expect((await service.status(SESSION)).operation?.phase).toBe('loading'); // Still responding.
      await appendFile(file, record(assistant === 'claude-code'
        ? { type: 'system', subtype: 'turn_duration' } : event('task_complete')));
      await tick();
      expect((await service.status(SESSION)).operation?.phase).toBe('ready');
    });
  }

  it('rejects concurrent starts before either has sent a command', async () => {
    const results = await Promise.allSettled([service.start(SESSION, SNAPSHOT), service.start(SESSION, SNAPSHOT)]);
    expect(results.map(r => r.status).sort()).toEqual(['fulfilled', 'rejected']);
    expect(deps.submit).toHaveBeenCalledTimes(1);
  });

  it('rejects busy, dead and unsupported sessions, and missing snapshots without typing', async () => {
    await appendFile(file, record(event('task_started')));
    await expect(service.start(SESSION, SNAPSHOT)).rejects.toThrow('finish responding');
    await writeFile(file, record(event('task_complete')));
    deps.alive.mockReturnValue(false);
    await expect(service.start(SESSION, SNAPSHOT)).rejects.toThrow('Resume');
    deps.alive.mockReturnValue(true);
    session.assistant_handle = 'other';
    await expect(service.start(SESSION, SNAPSHOT)).rejects.toThrow('supports');
    session.assistant_handle = 'codex-cli';
    deps.snapshot.mockResolvedValue(false);
    await expect(service.start(SESSION, SNAPSHOT)).rejects.toThrow('completed summary');
    expect(deps.submit).not.toHaveBeenCalled();
  });

  it('rejects drafts before sending compact', async () => {
    deps.ready.mockRejectedValue(new Error('Clear terminal input'));
    await expect(service.start(SESSION, SNAPSHOT)).rejects.toThrow('Clear terminal input');
    expect(deps.submit).not.toHaveBeenCalled();
  });

  it('waits for a draft to clear after compaction, without compacting again', async () => {
    await service.start(SESSION, SNAPSHOT);
    deps.ready.mockRejectedValueOnce(new SessionCommandNotReadyError('Clear input'));
    await appendFile(file, record({ type: 'compacted' }) + record(event('task_complete')));
    await tick();
    expect((await service.status(SESSION)).operation?.waiting_for_input).toBe(true);
    expect(deps.submit).toHaveBeenCalledTimes(1);
    await tick();
    expect((await service.status(SESSION)).operation?.phase).toBe('loading');
    expect(deps.submit.mock.calls.map((call: any) => call[1])).toEqual(['/compact', summaryLoadCommand('codex-cli', SNAPSHOT)]);
  });

  it('does not reuse an old compaction or send a load after timeout', async () => {
    await writeFile(file, record({ type: 'compacted' }) + record(event('task_complete')));
    await service.start(SESSION, SNAPSHOT);
    await vi.advanceTimersByTimeAsync(11_000);
    await new Promise<void>(resolve => realTimeout(resolve, 25));
    await tick();
    expect(deps.submit).toHaveBeenCalledTimes(1);
    expect((await service.status(SESSION)).operation?.phase).toBe('failed');
  });

  it('reports a completed compaction when waiting for an empty prompt times out', async () => {
    await service.start(SESSION, SNAPSHOT);
    deps.ready.mockRejectedValue(new SessionCommandNotReadyError('Clear input'));
    await appendFile(file, record({ type: 'compacted' }) + record(event('task_complete')));
    await tick();
    expect((await service.status(SESSION)).operation?.waiting_for_input).toBe(true);
    await vi.advanceTimersByTimeAsync(11_000);
    await new Promise<void>(resolve => realTimeout(resolve, 25));
    await tick();
    expect((await service.status(SESSION)).operation).toMatchObject({
      phase: 'failed', waiting_for_input: false,
      error: expect.stringContaining('Compaction completed'),
    });
    expect(deps.submit).toHaveBeenCalledTimes(1);
  });

  it('stops on terminal replacement instead of sending to a new process', async () => {
    await service.start(SESSION, SNAPSHOT);
    session = { ...session, pid: 456 };
    await appendFile(file, record({ type: 'compacted' }) + record(event('task_complete')));
    await tick();
    expect((await service.status(SESSION)).operation?.error).toContain('another terminal');
    expect(deps.submit).toHaveBeenCalledTimes(1);
  });

  it('follows a lazily created transcript after cross-directory resume and ignores copied history', async () => {
    const destination = join(directory, 'resumed.jsonl');
    await service.start(SESSION, SNAPSHOT);
    session = { ...session, file_path: destination };
    await writeFile(destination, record({ type: 'compacted', timestamp: '2000-01-01T00:00:00Z' }) +
      record({ ...event('task_complete'), timestamp: '2000-01-01T00:00:01Z' }));
    await tick();
    expect(deps.submit).toHaveBeenCalledTimes(1);
    expect((await service.status(SESSION)).operation?.phase).toBe('compacting');
    await appendFile(destination, record({ type: 'compacted' }) + record(event('task_complete')));
    await tick();
    expect(deps.submit).toHaveBeenCalledTimes(2);
    expect((await service.status(SESSION)).operation?.phase).toBe('loading');
  });

  it('reports a failed write without claiming compact succeeded', async () => {
    deps.submit.mockRejectedValue(new Error('terminal closed'));
    expect((await service.start(SESSION, SNAPSHOT)).phase).toBe('failed');
    expect((await service.status(SESSION)).operation?.error).toBe('terminal closed');
  });

  it('ignores partial records, quoted markers, unrelated and failed results', async () => {
    const state = new CompactSummaryTranscript(SNAPSHOT);
    const cursor = new CompactSummaryCursor(file, (await stat(file)).size);
    await appendFile(file, '{"type":"compacted"');
    await cursor.read(state);
    expect(state.compactions).toBe(0);
    await appendFile(file, '}\n');
    await cursor.read(state);
    expect(state.compactions).toBe(1);
    state.observe({ type: 'user', message: { content: 'Please /compact' } });
    expect(state.compactions).toBe(1);
    state.observe({ type: 'response_item', payload: { type: 'function_call_output', call_id: 'other', output: SNAPSHOT } });
    state.observe({ type: 'assistant', message: { content: [
      { type: 'tool_use', id: 'fetch', name: 'get_session_summary', input: { id: SNAPSHOT } },
    ] } });
    state.observe({ type: 'user', message: { content: [
      { type: 'tool_result', tool_use_id: 'fetch', is_error: true, content: SNAPSHOT },
    ] } });
    expect(state.loaded).toBe(false);
  });
});
