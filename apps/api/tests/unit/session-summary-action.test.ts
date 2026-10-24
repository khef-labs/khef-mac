import Fastify from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SessionSummaryActionService, type SummaryActionDependencies } from '../../src/services/session-summary-action';
import { registerSessionSummaryActions } from '../../src/routes/session-summary-actions';
import { compactSummaryService } from '../../src/services/compact-summary';

const SESSION = '11111111-1111-4111-8111-111111111111';
const SNAPSHOT = '22222222-2222-4222-8222-222222222222';
function fixture() {
  const deps: SummaryActionDependencies = {
    summarize: vi.fn().mockResolvedValue({ jobId: 'job-1', queued: true }),
    job: vi.fn().mockResolvedValue({ status: 'running' }),
    compactStatus: vi.fn().mockResolvedValue({ operation: null, available: true, reason: null }),
    compact: vi.fn().mockResolvedValue({ id: 'compact-1' }),
  };
  return { deps, service: new SessionSummaryActionService(deps, 10, 1000, 50) };
}
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

describe('session summary action sequencing', () => {
  it('summarizes without compacting and rejects overlapping starts', async () => {
    vi.useFakeTimers();
    const { deps, service } = fixture();
    const first = service.start(SESSION, 'codex-cli', false);
    await expect(service.start(SESSION, 'codex-cli', true)).rejects.toThrow('already running');
    expect((await first).phase).toBe('queued');
    await vi.advanceTimersByTimeAsync(10);
    expect(service.list()[0].phase).toBe('summarizing');
    vi.mocked(deps.job).mockResolvedValue({ status: 'completed', snapshotId: SNAPSHOT });
    await vi.advanceTimersByTimeAsync(10);
    expect(service.list()[0].phase).toBe('summarized');
    expect(deps.compact).not.toHaveBeenCalled();
    service.dispose();
  });

  it('uses the completed job snapshot exactly once and follows compact/load confirmation', async () => {
    vi.useFakeTimers();
    const { deps, service } = fixture();
    await service.start(SESSION, 'claude-code', true);
    await vi.advanceTimersByTimeAsync(10);
    expect(deps.compact).not.toHaveBeenCalled();
    vi.mocked(deps.job).mockResolvedValue({ status: 'completed', snapshotId: SNAPSHOT });
    await vi.advanceTimersByTimeAsync(10);
    expect(deps.compact).toHaveBeenCalledExactlyOnceWith(SESSION, SNAPSHOT);
    const operation = { id: 'compact-1', phase: 'loading' as const, error: null, waiting_for_input: true };
    vi.mocked(deps.compactStatus).mockResolvedValue({ available: false, reason: null, operation });
    await vi.advanceTimersByTimeAsync(10);
    expect(service.list()[0]).toMatchObject({ phase: 'loading', waiting_for_input: true });
    vi.mocked(deps.compactStatus).mockResolvedValue({ available: true, reason: null, operation: { ...operation, phase: 'ready', waiting_for_input: false } });
    await vi.advanceTimersByTimeAsync(10);
    expect(service.list()[0].phase).toBe('ready');
    expect(deps.compact).toHaveBeenCalledTimes(1);
    service.dispose();
  });

  it.each(['failed', 'cancelled'])('does not compact a %s summary job', async status => {
    vi.useFakeTimers();
    const { deps, service } = fixture();
    vi.mocked(deps.job).mockResolvedValue({ status, error: 'Summary unsuccessful' });
    await service.start(SESSION, 'claude-code', true);
    await vi.advanceTimersByTimeAsync(10);
    expect(service.list()[0]).toMatchObject({ phase: 'failed', error: 'Summary unsuccessful' });
    expect(deps.compact).not.toHaveBeenCalled();
    service.dispose();
  });

  it.each([false, true])('waits for snapshot publication before continuing (compact=%s)', async compactAfter => {
    vi.useFakeTimers();
    const { deps, service } = fixture();
    vi.mocked(deps.job).mockResolvedValue({ status: 'completed', snapshotId: null });
    await service.start(SESSION, 'codex-cli', compactAfter);
    await vi.advanceTimersByTimeAsync(20);
    expect(service.list()[0]).toMatchObject({ phase: 'summarizing', error: null, snapshot_id: null });
    expect(deps.compact).not.toHaveBeenCalled();
    await expect(service.start(SESSION, 'codex-cli', compactAfter)).rejects.toThrow('already running');

    vi.mocked(deps.job).mockResolvedValue({ status: 'completed', snapshotId: SNAPSHOT });
    await vi.advanceTimersByTimeAsync(10);
    expect(service.list()[0]).toMatchObject({ phase: compactAfter ? 'compacting' : 'summarized', snapshot_id: SNAPSHOT });
    if (compactAfter) {
      expect(deps.compact).toHaveBeenCalledExactlyOnceWith(SESSION, SNAPSHOT);
      vi.mocked(deps.compactStatus).mockResolvedValue({
        available: true, reason: null,
        operation: { id: 'compact-1', phase: 'ready', error: null, waiting_for_input: false },
      });
    }
    await vi.advanceTimersByTimeAsync(20);
    expect(service.list()[0].phase).toBe(compactAfter ? 'ready' : 'summarized');
    expect(deps.compact).toHaveBeenCalledTimes(compactAfter ? 1 : 0);
    service.dispose();
  });

  it('stops waiting for a snapshot after the publication deadline', async () => {
    vi.useFakeTimers();
    const { deps, service } = fixture();
    vi.mocked(deps.job).mockResolvedValue({ status: 'completed' });
    await service.start(SESSION, 'codex-cli', true);
    await vi.advanceTimersByTimeAsync(60);
    expect(service.list()[0].phase).toBe('failed');
    expect(service.list()[0].error).toContain('without a saved snapshot');
    const calls = vi.mocked(deps.job).mock.calls.length;
    vi.mocked(deps.job).mockResolvedValue({ status: 'completed', snapshotId: SNAPSHOT });
    await vi.advanceTimersByTimeAsync(100);
    expect(deps.job).toHaveBeenCalledTimes(calls);
    expect(deps.compact).not.toHaveBeenCalled();
    service.dispose();
  });

  it('does not compact after a session becomes busy', async () => {
    vi.useFakeTimers();
    const { deps, service } = fixture();
    vi.mocked(deps.job).mockResolvedValue({ status: 'completed', snapshotId: SNAPSHOT });
    await service.start(SESSION, 'codex-cli', true);
    vi.mocked(deps.compactStatus).mockResolvedValue({ operation: null, available: false, reason: 'Session busy' });
    await vi.advanceTimersByTimeAsync(10);
    expect(service.list()[0].error).toBe('Session busy');
    expect(deps.compact).not.toHaveBeenCalled();
    service.dispose();
  });

  it('refuses unavailable compaction and stops when tracking disappears', async () => {
    vi.useFakeTimers();
    const { deps, service } = fixture();
    vi.mocked(deps.compactStatus).mockResolvedValue({ operation: null, available: false, reason: 'Resume first' });
    await expect(service.start(SESSION, 'codex-cli', true)).rejects.toThrow('Resume first');
    expect(deps.summarize).not.toHaveBeenCalled();
    vi.mocked(deps.compactStatus).mockResolvedValue({ operation: null, available: true, reason: null });
    vi.mocked(deps.job).mockResolvedValue({ status: 'completed', snapshotId: SNAPSHOT });
    await service.start(SESSION, 'codex-cli', true);
    await vi.advanceTimersByTimeAsync(20);
    expect(service.list()[0].error).toContain('tracking was interrupted');
    expect(deps.compact).toHaveBeenCalledTimes(1);
    service.dispose();
  });

  it('stops polling on disposal and bounds time spent on stalled jobs', async () => {
    vi.useFakeTimers();
    const { deps, service } = fixture();
    await service.start(SESSION, 'codex-cli', false);
    await vi.advanceTimersByTimeAsync(1020);
    expect(service.list()[0].error).toContain('timed out');
    service.dispose();
    const calls = vi.mocked(deps.job).mock.calls.length;
    await vi.advanceTimersByTimeAsync(100);
    expect(deps.job).toHaveBeenCalledTimes(calls);
  });
});

describe('production summary action HTTP wiring', () => {
  it.each([false, true])('uses the existing job endpoints and exposes progress (compact=%s)', async compactAfter => {
    const app = Fastify();
    const create = vi.fn();
    let jobStatus = 'queued';
    app.post('/api/kdag/job/plan', async () => ({ plan: { mode: 'incremental' } }));
    app.post('/api/kdag/job', async request => {
      create(request.body);
      return { job: { id: 'job-1' } };
    });
    app.post('/api/kdag/job/job-1/run', async () => ({ status: 'queued' }));
    app.get('/api/kdag/job/job-1', async () => ({ runs: [{ status: jobStatus, summary_snapshot_id: SNAPSHOT }] }));
    vi.spyOn(compactSummaryService, 'status').mockResolvedValue({ operation: null, available: true, reason: null });
    const compact = vi.spyOn(compactSummaryService, 'start').mockResolvedValue({
      id: 'compact-1', session_id: SESSION, snapshot_id: SNAPSHOT, phase: 'compacting',
      started_at: new Date().toISOString(), error: null, waiting_for_input: false,
    });
    await app.register(async scope => registerSessionSummaryActions(scope), { prefix: '/api/sessions' });
    await app.ready();
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    const response = await app.inject({ method: 'POST', url: '/api/sessions/' + SESSION + '/summary-action', payload: { assistant_handle: 'codex-cli', compact: compactAfter } });
    expect(response.statusCode).toBe(202);
    expect(create).toHaveBeenCalledWith({ job_type: 'session_summary', session_id: SESSION, assistant_handle: 'codex-cli', mode: 'incremental' });
    jobStatus = 'completed';
    await vi.advanceTimersByTimeAsync(2000);
    const refreshed = await app.inject('/api/sessions/summary-actions');
    expect(refreshed.json().actions[0]).toMatchObject({ phase: compactAfter ? 'compacting' : 'summarized', snapshot_id: SNAPSHOT });
    if (compactAfter) expect(compact).toHaveBeenCalledExactlyOnceWith(SESSION, SNAPSHOT);
    else expect(compact).not.toHaveBeenCalled();
    await app.close();
  });

  async function modeApp(planReply: { status: number; body: object }) {
    const app = Fastify();
    const create = vi.fn();
    app.post('/api/kdag/job/plan', async (_request, reply) => reply.code(planReply.status).send(planReply.body));
    app.post('/api/kdag/job', async request => { create(request.body); return { job: { id: 'job-1' } }; });
    app.post('/api/kdag/job/job-1/run', async () => ({ status: 'queued' }));
    app.get('/api/kdag/job/job-1', async () => ({ runs: [{ status: 'running' }] }));
    vi.spyOn(compactSummaryService, 'status').mockResolvedValue({ operation: null, available: true, reason: null });
    await app.register(async scope => registerSessionSummaryActions(scope), { prefix: '/api/sessions' });
    await app.ready();
    return { app, create };
  }
  const start = (app: ReturnType<typeof Fastify>) => app.inject({
    method: 'POST', url: '/api/sessions/' + SESSION + '/summary-action', payload: { assistant_handle: 'claude-code', compact: false },
  });
  const check = (app: ReturnType<typeof Fastify>) => app.inject('/api/sessions/' + SESSION + '/summary-action/availability?assistant_handle=claude-code');

  it('creates the first summary with a full run when none exists', async () => {
    const { app, create } = await modeApp({ status: 400, body: { error: 'No existing summary to update. Use full mode.', code: 'no_existing_summary' } });
    expect((await check(app)).json()).toEqual({ available: true, mode: 'full', reason: null });
    expect((await start(app)).statusCode).toBe(202);
    expect(create).toHaveBeenCalledWith(expect.objectContaining({ mode: 'full' }));
    await app.close();
  });

  it('refuses to start when the transcript has nothing new', async () => {
    const { app, create } = await modeApp({ status: 400, body: { error: 'No new session content since the last summary. Nothing to update.', code: 'no_new_content' } });
    expect((await check(app)).json()).toEqual({ available: false, mode: null, reason: 'No new session content since the last summary.' });
    const response = await start(app);
    expect(response.statusCode).toBe(400);
    expect(response.json().error).toBe('No new session content since the last summary.');
    expect(create).not.toHaveBeenCalled();
    await app.close();
  });

  it('never falls back to a full run for other planning errors', async () => {
    const { app, create } = await modeApp({ status: 409, body: { error: 'The current summary is incomplete and no complete prior snapshot was found.' } });
    expect((await check(app)).statusCode).toBe(409);
    expect((await start(app)).statusCode).toBe(409);
    expect(create).not.toHaveBeenCalled();
    await app.close();
  });
});
