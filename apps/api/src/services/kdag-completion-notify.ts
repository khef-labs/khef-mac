/**
 * Completion-notification hook for kdag jobs.
 *
 * Called from each of the job_runs status-flip sites in
 * apps/api/src/services/kdag-executor.ts (3 success/failure pairs across the
 * Claude single-call, single-prompt, and map_reduce executor paths). Builds an
 * requested completion notifications. Some channels are trigger-scoped; others
 * are opt-in columns on kdag.jobs.
 *
 * Trigger identification uses kdag.jobs.launched_by_kind/_id (persisted at job
 * creation) rather than inferring from the kdag.trigger_fires ledger. The
 * ledger's job_id is written AFTER createAndRunKdagJobFromRequest returns and
 * short-running jobs can complete before the ledger lands — using the kdag.jobs
 * row eliminates that race.
 *
 * Retry semantics: notification id is stable per job (`kdag.triggered.<job_id>`).
 * When the status flips between failed and completed (e.g. user retries a
 * failed run), the shim calls raiseNotification with `resurface: true` so the
 * stored notification clears its `dismissed` flag, bumps `revision`, and the
 * UI re-toasts via the explicit 'resurfaced' SSE event.
 *
 * Failure mode: wrapped in try/catch. The notification path never breaks the
 * executor's completion path. A failed lookup or notification emit logs a
 * warn and returns silently.
 */

import { querySingle } from '../db/client';
import { logger } from '../lib/logger';
import { getBooleanSetting } from './settings';
import { deliverLiveMessage } from './live-messages';
import { getNotification, raiseNotification } from './notifications';
import type { NotificationSeverity } from './notifications';
import { postOsBanner } from './os-notify';

const log = logger.child({ component: 'kdag-completion-notify' });

// Independent channels with different scope:
//   bell  = trigger-scoped (only triggered jobs ever bell)
//   live_message = channel-scoped (any job with notify_live_session_id set,
//                  regardless of how it was launched)
const BELL_TOGGLE_KEY = 'notifications.triggered.bell';
const LIVE_MESSAGE_TOGGLE_KEY = 'notifications.kdag.live_message';
// Channel 3: "summary ready" bell. Job-type-scoped (any session_summary
// completion, regardless of launch kind) — the trigger bell above is
// trigger-only, so a MANUAL summary completion raised no bell before this.
// This is the in-app producer the Phase-2 "summary ready" desktop notification
// mirrors.
const SUMMARY_READY_TOGGLE_KEY = 'notifications.summary_ready.bell';
// Channel 4: server-side native macOS banner. Channel-scoped: any job with
// notify_os_banner set, regardless of launch kind. Trigger-launched jobs still
// honor notify_on_completion.
const OS_BANNER_TOGGLE_KEY = 'notifications.desktop.os_banner';
const NOTIF_KIND = 'kdag.triggered';
const SUMMARY_READY_KIND = 'summary-ready';
const LIVE_MESSAGE_SENDER = 'kdag:notifier';
const ERROR_BODY_MAX = 100;

// ASCII control characters (U+0000 — U+001F and U+007F). Built from String.fromCharCode
// to avoid embedding literal control bytes in the source file.
const CONTROL_CHAR_RE = new RegExp(
  `[${String.fromCharCode(...Array.from({ length: 32 }, (_v, i) => i), 127)}]+`,
  'g',
);

export interface NotifyInput {
  job: {
    id: string;
    job_type_key: string;
    definition_key: string | null;
    launched_by_kind: 'manual' | 'trigger' | 'schedule' | 'mcp';
    launched_by_id: string | null;
    /** File UUID (sessions.session_id) of the session that should receive a
     *  live message on completion. NULL means no live message is sent. */
    notify_live_session_id: string | null;
    /** Per-job opt-in for a native macOS banner on completion/failure. */
    notify_os_banner: boolean;
  };
  runId: string;
  status: 'completed' | 'failed';
  durationMs: number;
  errorMessage?: string;
  /** Session id from the transcript input, if any. The shim looks this up via
   *  inputs.find(input_type_key === 'transcript')?.ref_id at the call site —
   *  avoids re-querying job_inputs here. */
  sessionId?: string | null;
}

interface TriggerRow {
  name: string | null;
  notify_on_completion: boolean;
}

interface SessionRow {
  nickname: string | null;
  session_id: string | null;
}

/**
 * Best-effort completion notification for triggered jobs. Never throws; logs
 * and swallows any internal failure so the executor's completion path stays
 * clean.
 */
export async function notifyKdagJobCompletion(input: NotifyInput): Promise<void> {
  try {
    await notifyInner(input);
  } catch (err: any) {
    log.warn(
      { err: err?.message ?? String(err), jobId: input.job.id, status: input.status },
      'kdag completion notification failed — swallowing',
    );
  }
}

async function notifyInner(input: NotifyInput): Promise<void> {
  const { job, sessionId } = input;

  // Session enrichment is needed by multiple channels for session-bound jobs.
  // Look it up once from the transcript ref_id passed by the executor.
  let sessionNickname: string | null = null;
  let sessionFileUuid: string | null = null;
  if (sessionId) {
    const row = await querySingle<SessionRow>(
      'SELECT nickname, session_id FROM sessions WHERE id = $1',
      [sessionId],
    );
    sessionNickname = row?.nickname ?? null;
    sessionFileUuid = row?.session_id ?? null;
  }

  // Trigger row may be gone (user deleted between launch and completion);
  // looked up once and reused by trigger-gated channels. For non-trigger jobs
  // this stays null and channel-scoped branches proceed without a per-trigger
  // gate.
  let triggerRow: TriggerRow | null = null;
  let triggerName = '(deleted trigger)';
  if (job.launched_by_kind === 'trigger' && job.launched_by_id) {
    triggerRow = await querySingle<TriggerRow>(
      'SELECT name, notify_on_completion FROM kdag.triggers WHERE id = $1',
      [job.launched_by_id],
    );
    if (triggerRow) {
      triggerName = triggerRow.name ?? '(unnamed trigger)';
    }
  }

  // Channel 1: in-app bell + toast. Trigger-scoped.
  await emitBell(input, { sessionNickname, triggerRow, triggerName }).catch((err) => {
    log.warn(
      { err: err?.message ?? String(err), jobId: input.job.id, status: input.status, channel: 'bell' },
      'bell channel failed — continuing to live-message channel',
    );
  });

  // Channel 3: "summary ready" bell. Job-type-scoped — fires for any
  // session_summary completion (manual included), which Channel 1 never did.
  await emitSummaryReadyBell(input, { sessionNickname }).catch((err) => {
    log.warn(
      { err: err?.message ?? String(err), jobId: input.job.id, status: input.status, channel: 'summary_ready' },
      'summary-ready channel failed — continuing',
    );
  });

  // Channel 2: live-message to notify_live_session_id. Channel-scoped: any
  // job with the target set, regardless of launched_by_kind.
  await emitLiveMessage(input, { sessionNickname, triggerRow, triggerName }).catch((err) => {
    log.warn(
      { err: err?.message ?? String(err), jobId: input.job.id, status: input.status, channel: 'live_message' },
      'live-message channel failed',
    );
  });

  // Channel 4: server-side native OS banner. Channel-scoped: any job with
  // notify_os_banner set, regardless of launched_by_kind.
  await emitOsBanner(input, { sessionNickname, sessionFileUuid, triggerRow }).catch((err) => {
    log.warn(
      { err: err?.message ?? String(err), jobId: input.job.id, status: input.status, channel: 'os_banner' },
      'OS banner channel failed',
    );
  });
}

interface ChannelContext {
  sessionNickname: string | null;
  triggerRow: TriggerRow | null;
  triggerName: string;
}

/**
 * Bell + toast channel. Trigger-scoped: only triggered jobs ever bell. The
 * per-trigger notify_on_completion flag silences this channel; the global
 * notifications.triggered.bell setting silences it globally.
 */
async function emitBell(input: NotifyInput, ctx: ChannelContext): Promise<void> {
  const { job, runId, status, durationMs, errorMessage, sessionId } = input;
  const { sessionNickname, triggerRow, triggerName } = ctx;

  // Trigger-only for now; schedules and manual runs stay silent for the bell.
  if (job.launched_by_kind !== 'trigger') return;

  // Global silencer wins.
  const globallyEnabled = await getBooleanSetting(BELL_TOGGLE_KEY, true);
  if (!globallyEnabled) return;

  // Per-trigger silencer (when the trigger row exists).
  if (triggerRow && !triggerRow.notify_on_completion) return;

  const id = `${NOTIF_KIND}.${job.id}`;
  const severity: NotificationSeverity = status === 'completed' ? 'success' : 'error';
  const definitionLabel = job.definition_key ?? job.job_type_key;
  const title = status === 'completed'
    ? `${definitionLabel} completed`
    : `${definitionLabel} failed`;

  const bodyParts = [triggerName];
  if (sessionNickname) bodyParts.push(sessionNickname);
  bodyParts.push(formatDuration(durationMs));
  let body = bodyParts.join(' · ');
  if (status === 'failed' && errorMessage) {
    body += ` — ${truncateError(errorMessage)}`;
  }

  // Resurface when the status flipped vs the existing notification (failed→completed
  // on retry). Initial raises and same-status re-raises don't need resurface.
  const existing = getNotification(id);
  const existingStatus = (existing?.meta as { status?: string } | undefined)?.status;
  const shouldResurface = !!(existing && existingStatus && existingStatus !== status);

  raiseNotification({
    id,
    kind: NOTIF_KIND,
    severity,
    title,
    body,
    meta: {
      job_id: job.id,
      run_id: runId,
      trigger_id: job.launched_by_id,
      trigger_name: triggerName,
      definition_key: job.definition_key,
      job_type_key: job.job_type_key,
      session_id: sessionId ?? null,
      duration_ms: durationMs,
      status,
      // Full error message in meta; body carries a truncated excerpt.
      error_message: errorMessage ?? null,
    },
    resurface: shouldResurface,
  });
}

/**
 * "Summary ready" bell channel. Job-type-scoped: fires for ANY session_summary
 * job that completes successfully, regardless of launched_by_kind. This is the
 * producer that makes a MANUAL summary completion surface in the bell at all —
 * Channel 1 (emitBell) is trigger-only, so before this, a user running a summary
 * by hand got no in-app notification when it finished.
 *
 * The Phase-2 desktop mirror picks this up like any other bell notification
 * (kind = 'summary-ready'); it never touches the terminal / live-message path.
 *
 * Only success: a failed summary is surfaced by the trigger bell (if triggered)
 * or the job page; "ready" is meaningless for a failure.
 *
 * Notification id is stable per session so re-summarizing the same session
 * resurfaces one row rather than stacking. Falls back to the job id when no
 * session id is available (shouldn't happen for session_summary, but defensive).
 */
async function emitSummaryReadyBell(
  input: NotifyInput,
  ctx: { sessionNickname: string | null },
): Promise<void> {
  const { job, runId, status, durationMs, sessionId } = input;

  if (job.job_type_key !== 'session_summary') return;
  if (status !== 'completed') return;

  const enabled = await getBooleanSetting(SUMMARY_READY_TOGGLE_KEY, true);
  if (!enabled) return;

  const who = ctx.sessionNickname ? ` (${ctx.sessionNickname})` : '';
  const duration = formatDuration(durationMs);
  const id = `${SUMMARY_READY_KIND}.${sessionId ?? job.id}`;

  // Resurface so a re-summary of the same session re-toasts even though the id
  // is stable (and clears any prior dismissal).
  const existing = getNotification(id);

  raiseNotification({
    id,
    kind: SUMMARY_READY_KIND,
    severity: 'success',
    title: `Summary ready${who}`,
    body: duration ? `Session summary completed in ${duration}. Safe to /compact.` : 'Session summary completed. Safe to /compact.',
    meta: {
      job_id: job.id,
      run_id: runId,
      session_id: sessionId ?? null,
      session_nickname: ctx.sessionNickname,
      duration_ms: durationMs,
      job_type_key: job.job_type_key,
    },
    resurface: !!existing,
  });
}

/**
 * Live-message channel. Channel-scoped: any job whose notify_live_session_id
 * is set gets a live message on completion, regardless of how it was
 * launched. Trigger-launched jobs still honor the per-trigger
 * notify_on_completion flag so the user has a single toggle that silences
 * BOTH channels for a trigger.
 *
 * Sender is the synthetic 'kdag:notifier' string — opaque to the live-message
 * service, recognizable to humans + agents reading their inbox.
 *
 * Surfacing model: calls deliverLiveMessage so the receiving agent gets a
 * synchronous iTerm / daemon-PTY nudge AS SOON AS the job completes if its
 * terminal is reachable, AND the message persists to Redis so it surfaces via
 * the "You have N live message(s)" UserPromptSubmit hook banner on the next
 * prompt if the live nudge missed (target session not active, terminal
 * unregistered, daemon PTY gone, etc.). Best of both modes — the historical
 * trade-off of "sendLiveMessage is enough because the hook fires on next
 * prompt" was right in principle but gave a 20+ minute latency when the
 * receiving session WAS active and just hadn't typed yet. deliverLiveMessage
 * collapses that latency to "as fast as osascript can type" while keeping
 * the durable inbox fallback.
 *
 * The senderLabel='kdag:notifier' makes deliverLiveMessage render the typed
 * nudge as "Live message from kdag:notifier: ..." so the agent knows where
 * the prompt came from at a glance.
 */
async function emitLiveMessage(input: NotifyInput, ctx: ChannelContext): Promise<void> {
  const { job, runId, status, durationMs, errorMessage } = input;
  const { sessionNickname, triggerRow } = ctx;

  if (!job.notify_live_session_id) return;

  const globallyEnabled = await getBooleanSetting(LIVE_MESSAGE_TOGGLE_KEY, true);
  if (!globallyEnabled) return;

  // For trigger-launched jobs, respect the per-trigger silencer too.
  if (job.launched_by_kind === 'trigger' && triggerRow && !triggerRow.notify_on_completion) return;

  const body = composeLiveMessageBody({
    jobId: job.id,
    runId,
    jobTypeKey: job.job_type_key,
    definitionKey: job.definition_key,
    sessionNickname,
    status,
    durationMs,
    errorMessage,
  });

  await deliverLiveMessage(LIVE_MESSAGE_SENDER, job.notify_live_session_id, body, {
    senderLabel: LIVE_MESSAGE_SENDER,
  });
}

/**
 * Native OS banner channel. Channel-scoped: any job whose notify_os_banner is
 * true gets a server-side macOS banner on completion/failure. When a session
 * file UUID is available, postOsBanner can use iTerm OSC 9 as fallback;
 * otherwise terminal-notifier is the only delivery path.
 */
async function emitOsBanner(
  input: NotifyInput,
  ctx: { sessionNickname: string | null; sessionFileUuid: string | null; triggerRow: TriggerRow | null },
): Promise<void> {
  const { job, status, durationMs, errorMessage } = input;

  if (!job.notify_os_banner) return;

  const globallyEnabled = await getBooleanSetting(OS_BANNER_TOGGLE_KEY, true);
  if (!globallyEnabled) return;

  // For trigger-launched jobs, respect the per-trigger silencer too.
  if (job.launched_by_kind === 'trigger' && ctx.triggerRow && !ctx.triggerRow.notify_on_completion) return;

  const label = job.definition_key ?? job.job_type_key;
  const duration = formatDuration(durationMs);
  const subtitle = `${label} ${status}`;
  const bodyParts: string[] = [];
  if (ctx.sessionNickname) bodyParts.push(ctx.sessionNickname);
  if (duration) bodyParts.push(duration);
  let body = bodyParts.join(' · ');
  if (status === 'failed' && errorMessage) {
    body = body ? `${body} — ${truncateError(errorMessage)}` : truncateError(errorMessage);
  }
  if (!body) {
    body = status === 'completed' ? 'Job completed.' : 'Job failed.';
  }

  await postOsBanner({
    sessionFileUuid: job.notify_live_session_id ?? ctx.sessionFileUuid ?? undefined,
    group: `khef.kdag-job.${job.id}`,
    title: 'khef',
    subtitle,
    body,
  });
}

interface ComposeBodyInput {
  jobId: string;
  runId: string;
  jobTypeKey: string;
  definitionKey: string | null;
  sessionNickname: string | null;
  status: 'completed' | 'failed';
  durationMs: number;
  errorMessage?: string;
}

/**
 * Compose the body of the completion live message. Specialized phrasing for
 * the two session-bound job types so the agent knows the next safe action;
 * generic fallback otherwise. Failures prepend FAILED and append a
 * truncated error excerpt.
 */
function composeLiveMessageBody(c: ComposeBodyInput): string {
  const duration = formatDuration(c.durationMs);
  const failurePrefix = c.status === 'failed' ? 'FAILED: ' : '';
  const errorSuffix =
    c.status === 'failed' && c.errorMessage ? ` — ${truncateError(c.errorMessage)}` : '';

  if (c.status === 'completed' && c.jobTypeKey === 'session_summary') {
    const who = c.sessionNickname ? `${c.sessionNickname}, ` : '';
    return `Your session summary just landed (${who}${duration}). Safe to /compact and /rehydrate.`;
  }
  const label = c.definitionKey ?? c.jobTypeKey;
  return `${failurePrefix}Kdag job ${label} ${c.status} in ${duration}. View: http://localhost:5174/kdag/jobs/${c.jobId}${errorSuffix}`;
}

function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return '';
  const totalSeconds = Math.round(ms / 1000);
  if (totalSeconds < 60) return `${totalSeconds}s`;
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  if (minutes < 60) return seconds === 0 ? `${minutes}m` : `${minutes}m ${seconds}s`;
  const hours = Math.floor(minutes / 60);
  const remMin = minutes % 60;
  return remMin === 0 ? `${hours}h` : `${hours}h ${remMin}m`;
}

/**
 * Strip ASCII control characters, collapse runs of whitespace to single
 * spaces, then trim and truncate. Keeps the body line single-line and bounded.
 */
export function truncateError(raw: string): string {
  const stripped = raw.replace(CONTROL_CHAR_RE, ' ').replace(/\s+/g, ' ').trim();
  if (stripped.length <= ERROR_BODY_MAX) return stripped;
  return stripped.slice(0, ERROR_BODY_MAX - 1).trimEnd() + '…';
}
