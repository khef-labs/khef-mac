import { randomUUID } from 'crypto';
import { stat } from 'fs/promises';
import { querySingle } from '../db/client';
import { getActiveSessionBySessionId, type ActiveSessionRow } from './active-sessions';
import { getSessionIdentityScopeForSession } from './session-identities';
import { assertSessionCommandReady, submitSessionCommand, SessionCommandNotReadyError } from './session-command';
import { CompactSummaryCursor, CompactSummaryTranscript, readCompactSummaryTail } from './compact-summary-transcript';
import { resolveLiveTranscriptPath } from './live-transcript-path';

export type CompactSummaryPhase = 'compacting' | 'loading' | 'ready' | 'failed';
export interface CompactSummaryOperation {
  id: string;
  session_id: string;
  snapshot_id: string;
  phase: CompactSummaryPhase;
  started_at: string;
  error: string | null;
  waiting_for_input: boolean;
}

export class CompactSummaryError extends Error {
  constructor(message: string, readonly statusCode = 409) { super(message); }
}

interface Dependencies {
  session(id: string): Promise<ActiveSessionRow | null>;
  snapshot(sessionId: string, snapshotId: string): Promise<boolean>;
  ready(session: ActiveSessionRow): Promise<void>;
  submit(session: ActiveSessionRow, command: string): Promise<void>;
  tail(path: string): Promise<CompactSummaryTranscript>;
  size(path: string): Promise<number>;
  alive(pid: number): boolean;
  resolvePath?(session: ActiveSessionRow): Promise<string>;
}

/** Snapshot availability depends on session ownership, not retained job history. */
export async function summarySnapshotBelongsToSession(sessionId: string, snapshotId: string): Promise<boolean> {
  const scope = await getSessionIdentityScopeForSession(sessionId);
  const row = await querySingle<{ id: string }>(
    `SELECT sss.id FROM session_summary_snapshots sss
     WHERE sss.id = $1 AND sss.trashed_at IS NULL
     AND (sss.session_id = ANY($2::text[]) OR sss.identity_id = $3::uuid)`,
    [snapshotId, scope?.members.map(m => m.session_id) ?? [sessionId], scope?.identity.id ?? null],
  );
  return !!row;
}

const production: Dependencies = {
  session: getActiveSessionBySessionId,
  resolvePath: resolveLiveTranscriptPath,
  snapshot: summarySnapshotBelongsToSession,
  ready: async session => { await assertSessionCommandReady(session); },
  submit: async (session, command) => { await submitSessionCommand(session, command); },
  tail: readCompactSummaryTail,
  size: async path => (await stat(path)).size,
  alive(pid) { try { process.kill(pid, 0); return true; } catch { return false; } },
};

interface Running {
  operation: CompactSummaryOperation;
  session: ActiveSessionRow;
  cursor: CompactSummaryCursor;
  transcript: CompactSummaryTranscript;
  deadline: number;
  timer?: NodeJS.Timeout;
}

/** A process-local operation journal. Never replay terminal writes after restart. */
export class CompactSummaryService {
  private operations = new Map<string, Running>();
  private starting = new Set<string>();
  constructor(private deps: Dependencies = production, private timeoutMs = 10 * 60_000) {}

  isRunning(id: string): boolean {
    const phase = this.operations.get(id)?.operation.phase;
    return this.starting.has(id) || phase === 'compacting' || phase === 'loading';
  }

  private async liveSession(id: string): Promise<ActiveSessionRow> {
    const session = await this.deps.session(id);
    if (!session) throw new CompactSummaryError('Session not found.', 404);
    if (!['claude-code', 'codex-cli'].includes(session.assistant_handle)) {
      throw new CompactSummaryError('This action supports Claude Code and Codex sessions.', 400);
    }
    if (session.status !== 'active' || !session.pid || !this.deps.alive(session.pid)) {
      throw new CompactSummaryError('Resume this session in a terminal first.');
    }
    return this.deps.resolvePath ? { ...session, file_path: await this.deps.resolvePath(session) } : session;
  }

  async status(id: string) {
    const running = this.operations.get(id);
    const operation = running?.operation ?? null;
    if (operation && !['ready', 'failed'].includes(operation.phase)) {
      return { operation: { ...operation }, available: false, reason: null };
    }
    try {
      const session = await this.liveSession(id);
      if (!(await this.deps.tail(session.file_path)).idle) {
        return { operation, available: false, reason: 'Wait for the session to finish responding.' };
      }
      return { operation: operation ? { ...operation } : null, available: true, reason: null };
    } catch (error) {
      return { operation: operation ? { ...operation } : null, available: false, reason: (error as Error).message };
    }
  }

  async start(id: string, snapshotId: string): Promise<CompactSummaryOperation> {
    snapshotId = snapshotId.toLowerCase();
    const existing = this.operations.get(id)?.operation;
    if (this.starting.has(id) || (existing && !['ready', 'failed'].includes(existing.phase))) {
      throw new CompactSummaryError('This session is already compacting or loading a summary.');
    }
    this.starting.add(id);
    try {
      const session = await this.liveSession(id);
      if (!await this.deps.snapshot(id, snapshotId)) {
        throw new CompactSummaryError('A completed summary snapshot for this session is required.', 400);
      }
      if (!(await this.deps.tail(session.file_path)).idle) {
        throw new CompactSummaryError('Wait for the session to finish responding.');
      }
      await this.deps.ready(session);
      const running: Running = {
        operation: {
          id: randomUUID(), session_id: id, snapshot_id: snapshotId,
          phase: 'compacting', started_at: new Date().toISOString(), error: null, waiting_for_input: false,
        },
        session,
        cursor: new CompactSummaryCursor(session.file_path, await this.deps.size(session.file_path)),
        transcript: new CompactSummaryTranscript(snapshotId, Date.now()),
        deadline: Date.now() + this.timeoutMs,
      };
      this.operations.set(id, running);
      try {
        await this.deps.submit(session, '/compact');
        this.schedule(running);
      } catch (error) {
        this.fail(running, (error as Error).message);
      }
      return { ...running.operation };
    } catch (error) {
      if (error instanceof CompactSummaryError) throw error;
      throw new CompactSummaryError((error as Error).message);
    } finally {
      this.starting.delete(id);
    }
  }

  private schedule(running: Running): void {
    running.timer = setTimeout(() => { void this.tick(running); }, 1000);
    running.timer.unref();
  }

  private fail(running: Running, message: string): void {
    running.operation.phase = 'failed';
    running.operation.error = message;
    running.operation.waiting_for_input = false;
    this.expire(running);
  }

  private expire(running: Running): void {
    running.timer = setTimeout(() => {
      if (this.operations.get(running.operation.session_id) === running) this.operations.delete(running.operation.session_id);
    }, 30 * 60_000);
    running.timer.unref();
  }

  private async tick(running: Running): Promise<void> {
    try {
      if (Date.now() > running.deadline) {
        throw new Error(running.operation.phase === 'compacting'
          ? running.transcript.compactions > 0
            ? 'Compaction completed, but the terminal did not become ready for summary loading. No summary-load request was sent.'
            : 'Compaction was not confirmed. Check the terminal; no summary-load request was sent.'
          : 'Summary loading was not confirmed. Check the terminal before retrying.');
      }
      const session = await this.liveSession(running.operation.session_id);
      if (session.pid !== running.session.pid ||
          session.terminal_session_id !== running.session.terminal_session_id) {
        throw new Error('The session moved to another terminal. Check it before retrying.');
      }
      if (session.file_path !== running.cursor.path) {
        // Cross-directory resume can materialize the new path only on the
        // first command. Read its copied history from the beginning, with the
        // operation timestamp gate excluding all earlier lifecycle evidence.
        running.cursor = new CompactSummaryCursor(session.file_path);
      }
      await running.cursor.read(running.transcript);
      if (running.operation.phase === 'compacting' && running.transcript.compactions > 0 && running.transcript.idle) {
        // A fresh lifecycle event, rather than a fixed delay, gates this write.
        try {
          await this.deps.ready(session);
        } catch (error) {
          if (!(error instanceof SessionCommandNotReadyError)) throw error;
          running.operation.waiting_for_input = true;
          this.schedule(running);
          return;
        }
        if (!await this.deps.snapshot(session.id, running.operation.snapshot_id)) {
          throw new Error('The selected summary was removed. Generate or select a summary before retrying.');
        }
        running.operation.waiting_for_input = false;
        running.operation.phase = 'loading';
        try {
          await this.deps.submit(session, summaryLoadCommand(session.assistant_handle, running.operation.snapshot_id));
        } catch (error) {
          if (!(error instanceof SessionCommandNotReadyError)) throw error;
          // No bytes were submitted: the user started editing between the
          // readiness check and the guarded write. Keep waiting, without replay.
          running.operation.phase = 'compacting';
          running.operation.waiting_for_input = true;
        }
      } else if (running.operation.phase === 'loading' && running.transcript.loaded && running.transcript.idle) {
        running.operation.phase = 'ready';
        this.expire(running);
        return;
      }
      this.schedule(running);
    } catch (error) {
      this.fail(running, (error as Error).message);
    }
  }

  dispose(): void {
    for (const running of this.operations.values()) clearTimeout(running.timer);
    this.operations.clear();
  }
}

export function summaryLoadCommand(assistant: string, snapshotId: string): string {
  // Claude expands the installed slash command; Codex selects the named skill
  // with $ syntax. Both receive an explicit snapshot ID to avoid nickname drift.
  const invocation = assistant === 'claude-code' ? '/get-session-summary' : '$get-session-summary';
  return `${invocation} Fetch the archived snapshot with get_session_summary(id: "${snapshotId}"). Read it fully and acknowledge the snapshot ID. If the returned snapshot ID differs, report that instead of claiming it loaded.`;
}

export const compactSummaryService = new CompactSummaryService();
