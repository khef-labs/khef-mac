import { stat } from 'fs/promises';
import { getActiveSessionBySessionId } from './active-sessions';
import { compactSummaryService } from './compact-summary';
import { CompactSummaryCursor, CompactSummaryTranscript, readCompactSummaryTail } from './compact-summary-transcript';
import { resolveLiveTranscriptPath } from './live-transcript-path';
import { submitSessionCommand, SessionCommandNotReadyError, SessionCommandNotSubmittedError } from './session-command';

export interface LiveTerminalDelivery {
  delivered: boolean;
  queued: boolean;
  delivery_method?: 'iterm' | 'daemon-pty';
  delivery_error?: string;
}

export const UNCERTAIN_DELIVERY_RETRY_MS = 15_000;
const TURN_START_WAIT_MS = 15_000;

// A send can return before UserPromptSubmit/task_started reaches disk. Until
// that turn finishes, do not let a second nudge slip into the same composer.
// A missing start event must not strand later messages forever. Expiring this
// barrier still requires an idle transcript and the guarded empty-prompt check.
const awaitingTurn = new Map<string, { pid: number; cursor: CompactSummaryCursor; state: CompactSummaryTranscript; startDeadline: number }>();

export async function deliverLiveNudge(
  sessionId: string,
  text: string,
  stillPending: () => Promise<boolean> = async () => true,
  opts?: { forcePrompt?: boolean },
): Promise<LiveTerminalDelivery> {
  let attempted = false;
  let method: LiveTerminalDelivery['delivery_method'];
  try {
    const session = await getActiveSessionBySessionId(sessionId);
    if (!session || session.status !== 'active' || !session.pid) throw new SessionCommandNotReadyError('Waiting for the recipient session to resume.');
    const pid = session.pid;
    try { process.kill(session.pid, 0); }
    catch { throw new SessionCommandNotReadyError('Waiting for the recipient session to resume.'); }
    if (!['claude-code', 'codex-cli'].includes(session.assistant_handle)) {
      throw new SessionCommandNotReadyError('Terminal delivery is available for Claude Code and Codex sessions.');
    }
    if (compactSummaryService.isRunning(sessionId)) throw new SessionCommandNotReadyError('Waiting for Compact & Load Summary to finish.');
    const path = await resolveLiveTranscriptPath(session);
    // iTerm exposes the actual composer. A transcript can miss a completion
    // event even after the prompt is clear, so only daemon PTYs need the
    // transcript as their primary idle signal.
    const hasItermPrompt = !!session.terminal_session_id;
    const initialTranscript = await readCompactSummaryTail(path);
    if (!hasItermPrompt && !initialTranscript.idle) {
      throw new SessionCommandNotReadyError('Waiting for the recipient to finish responding.');
    }
    const transcriptSizeAtInspection = (await stat(path)).size;
    const barrier = awaitingTurn.get(sessionId);
    if (barrier?.pid === session.pid) {
      if (barrier.cursor.path !== path) barrier.cursor = new CompactSummaryCursor(path);
      await barrier.cursor.read(barrier.state);
      const promptCanResolveBarrier = hasItermPrompt && Date.now() >= barrier.startDeadline;
      const retryUnstartedWrite = !barrier.state.activitySeen && Date.now() >= barrier.startDeadline;
      if (!promptCanResolveBarrier && !retryUnstartedWrite && (!barrier.state.activitySeen || !barrier.state.idle)) {
        throw new SessionCommandNotReadyError('Waiting for the previous message turn to finish.');
      }
    }
    awaitingTurn.delete(sessionId);
    if (!await stillPending()) return { delivered: false, queued: false };
    const state = new CompactSummaryTranscript(undefined, Date.now());
    const cursor = new CompactSummaryCursor(path, (await stat(path)).size);
    method = session.terminal_session_id ? 'iterm' : 'daemon-pty';
      // Codex prompts can show unstyled suggestions. Keep transcript and
      // stable-screen guards, but reserve iTerm cursor/style proof for Claude.
      const skipItermPromptInspection = opts?.forcePrompt || session.assistant_handle === 'codex-cli';
    let submitted: boolean;
    try { submitted = await submitSessionCommand(session, text, async () => {
      const currentTranscript = await readCompactSummaryTail(path);
      const transcriptChanged = (await stat(path)).size !== transcriptSizeAtInspection;
      if (compactSummaryService.isRunning(sessionId) ||
          !currentTranscript.idle && (!hasItermPrompt || transcriptChanged)) {
        throw new SessionCommandNotReadyError('Waiting for the recipient to finish responding.');
      }
      if (!await stillPending()) return false;
      // Start tracking at the last possible pre-write boundary.
      cursor.offset = (await stat(path)).size;
      attempted = true;
      if (awaitingTurn.size >= 256) awaitingTurn.delete(awaitingTurn.keys().next().value!);
      awaitingTurn.set(sessionId, { pid, cursor, state, startDeadline: Date.now() + TURN_START_WAIT_MS });
      return true;
    }, { requireCursorProof: hasItermPrompt && !initialTranscript.idle && !skipItermPromptInspection,
        ...(skipItermPromptInspection ? { forcePrompt: true } : {}) }); }
    catch (error) {
      if (error instanceof SessionCommandNotReadyError || error instanceof SessionCommandNotSubmittedError) awaitingTurn.delete(sessionId);
      throw error;
    }
    if (!submitted) return { delivered: false, queued: false };
    return { delivered: true, queued: false, delivery_method: method };
  } catch (error) {
    const queued = !attempted || error instanceof SessionCommandNotReadyError || error instanceof SessionCommandNotSubmittedError;
    // Ordinary inboxes retry uncertain sends after a grace period. If the first
    // command really started, its lifecycle and current prompt still gate the
    // retry. If it never started, don't wait forever for a nonexistent turn.
    if (!queued) {
      const barrier = awaitingTurn.get(sessionId);
      if (barrier) barrier.startDeadline = Date.now() + UNCERTAIN_DELIVERY_RETRY_MS;
    }
    return { delivered: false, queued, delivery_method: method, delivery_error: (error as Error).message };
  }
}
