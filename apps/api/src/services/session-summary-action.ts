import { randomUUID } from 'crypto';

export type SummaryActionPhase = 'starting' | 'queued' | 'summarizing' | 'summarized' | 'compacting' | 'loading' | 'ready' | 'failed';
export interface SummaryAction {
  id: string;
  session_id: string;
  compact: boolean;
  phase: SummaryActionPhase;
  job_id: string | null;
  snapshot_id: string | null;
  error: string | null;
  waiting_for_input: boolean;
  started_at: string;
}
export interface SummaryActionDependencies {
  summarize(sessionId: string, assistant: string): Promise<{ jobId: string; queued: boolean }>;
  job(jobId: string): Promise<{ status: string; snapshotId?: string | null; error?: string | null }>;
  compactStatus(sessionId: string): Promise<{
    available: boolean; reason: string | null;
    operation: { id: string; phase: 'compacting' | 'loading' | 'ready' | 'failed'; error: string | null; waiting_for_input: boolean } | null;
  }>;
  compact(sessionId: string, snapshotId: string): Promise<{ id: string }>;
}
const finished = (phase: SummaryActionPhase) => ['summarized', 'ready', 'failed'].includes(phase);

export class SummaryActionError extends Error {
  constructor(message: string, readonly statusCode = 409) { super(message); }
}

/** Server-owned sequencing; never replay terminal commands after an API restart. */
export class SessionSummaryActionService {
  private actions = new Map<string, SummaryAction>();
  private timers = new Map<string, NodeJS.Timeout>();
  private compactIds = new Map<string, string>();
  private snapshotWaitStartedAt = new WeakMap<SummaryAction, number>();
  private disposed = false;
  constructor(
    private deps: SummaryActionDependencies,
    private pollMs = 2000,
    private timeoutMs = 2 * 60 * 60_000,
    private snapshotWaitMs = 30_000,
  ) {}

  list(): SummaryAction[] { return [...this.actions.values()].map(action => ({ ...action })); }

  async start(sessionId: string, assistant: string, compact: boolean): Promise<SummaryAction> {
    const previous = this.actions.get(sessionId);
    if (previous && !finished(previous.phase)) throw new SummaryActionError('A summary action is already running for this session.');
    // Claim synchronously, before any async preflight or job creation.
    const action: SummaryAction = {
      id: randomUUID(), session_id: sessionId, compact, phase: 'starting',
      job_id: null, snapshot_id: null, error: null, waiting_for_input: false,
      started_at: new Date().toISOString(),
    };
    this.actions.set(sessionId, action);
    try {
      const state = await this.deps.compactStatus(sessionId);
      if (state.operation && ['compacting', 'loading'].includes(state.operation.phase)) {
        throw new SummaryActionError('This session is already compacting or loading a summary.');
      }
      if (compact && !state.available) throw new SummaryActionError(state.reason || 'Resume this session at an empty terminal prompt first.');
      const job = await this.deps.summarize(sessionId, assistant);
      action.job_id = job.jobId;
      action.phase = job.queued ? 'queued' : 'summarizing';
      this.schedule(action);
      return { ...action };
    } catch (error) {
      this.fail(action, (error as Error).message);
      throw error;
    }
  }

  private fail(action: SummaryAction, error: string) {
    action.phase = 'failed';
    action.error = error;
    action.waiting_for_input = false;
  }

  private schedule(action: SummaryAction) {
    if (this.disposed || finished(action.phase)) return;
    const timer = setTimeout(() => { void this.advance(action); }, this.pollMs);
    timer.unref();
    this.timers.set(action.session_id, timer);
  }

  private async advance(action: SummaryAction) {
    this.timers.delete(action.session_id);
    if (this.disposed || this.actions.get(action.session_id) !== action) return;
    try {
      if (Date.now() - Date.parse(action.started_at) > this.timeoutMs) throw new Error('Summary action timed out. Check the job and terminal before retrying.');
      if (action.phase === 'queued' || action.phase === 'summarizing') {
        const job = await this.deps.job(action.job_id!);
        if (this.disposed) return;
        if (['failed', 'cancelled', 'canceled'].includes(job.status)) throw new Error(job.error || 'Summary job failed or was cancelled.');
        if (job.status === 'completed') {
          if (!job.snapshotId) {
            // Kdag marks the run complete before publishing its snapshot.
            // Allow that write to finish, while bounding a genuinely missing snapshot.
            const waitStartedAt = this.snapshotWaitStartedAt.get(action) ?? Date.now();
            this.snapshotWaitStartedAt.set(action, waitStartedAt);
            if (Date.now() - waitStartedAt >= this.snapshotWaitMs) {
              throw new Error('Summary completed without a saved snapshot. Compaction was not started.');
            }
            action.phase = 'summarizing';
            this.schedule(action);
            return;
          }
          this.snapshotWaitStartedAt.delete(action);
          action.snapshot_id = job.snapshotId;
          if (!action.compact) {
            action.phase = 'summarized';
          } else {
            // Recheck: the session may have become busy while its summary ran.
            const state = await this.deps.compactStatus(action.session_id);
            if (this.disposed) return;
            if (!state.available) throw new Error(state.reason || 'Session is no longer ready. Summary saved; check the terminal before compacting.');
            const operation = await this.deps.compact(action.session_id, job.snapshotId);
            this.compactIds.set(action.id, operation.id);
            action.phase = 'compacting';
          }
        } else {
          action.phase = job.status === 'queued' ? 'queued' : 'summarizing';
        }
      } else {
        const state = await this.deps.compactStatus(action.session_id);
        const operation = state.operation;
        if (!operation || operation.id !== this.compactIds.get(action.id)) {
          throw new Error('Compaction tracking was interrupted. Check the terminal before retrying.');
        }
        action.phase = operation.phase;
        action.error = operation.error;
        action.waiting_for_input = operation.waiting_for_input;
      }
    } catch (error) {
      this.fail(action, (error as Error).message);
    }
    this.schedule(action);
  }

  dispose() {
    this.disposed = true;
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
  }
}
