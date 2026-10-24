#!/usr/bin/env tsx

import { deliverLiveMessage } from '../../src/services/live-messages';
import { isPingAfterCutoff, parsePingTargets, pingSelectionSkipReason, selectPingRecipients, type ActiveSessionTarget } from './ping-active-session-targets';
import { gatePingRecipients, type PingSessionResult } from './ping-daily-activity';

async function readInput(): Promise<string> {
  if (process.stdin.isTTY) return '';
  let content = '';
  for await (const chunk of process.stdin) content += chunk.toString();
  return content;
}

async function main(): Promise<void> {
  const targets = parsePingTargets(await readInput());
  const now = new Date();
  if (isPingAfterCutoff(now, targets.quiet_hours)) {
    process.stdout.write(`${JSON.stringify({ skipped: true, reason: 'daily_cutoff', quiet_hours: targets.quiet_hours })}\n`);
    return;
  }
  const apiBase = process.env.KHEF_API_URL || `http://localhost:${process.env.PORT || 3201}`;
  const response = await fetch(new URL('/api/active-sessions', apiBase), {
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) {
    throw new Error(`Could not list active sessions: HTTP ${response.status}`);
  }

  const data = await response.json() as { sessions?: ActiveSessionTarget[] };
  if (!Array.isArray(data.sessions)) {
    throw new Error('Active sessions response has no sessions array');
  }

  const selected = selectPingRecipients(data.sessions, targets);
  const { recipients, awaitingFirstMessage, sessionResults } = await gatePingRecipients(data.sessions, selected, now, targets.quiet_hours);
  const resultsById = new Map(sessionResults.map((result) => [result.session_id, result]));
  const allSessionResults: PingSessionResult[] = data.sessions.map((session) => {
    const selectedResult = resultsById.get(session.id);
    if (selectedResult) return selectedResult;
    return {
      session_id: session.id,
      nickname: session.nickname ?? null,
      assistant: session.assistant?.handle ?? null,
      project: session.project?.handle ?? null,
      status: 'skipped',
      reason: pingSelectionSkipReason(session, targets) ?? 'not_selected',
    };
  });

  if (process.argv.includes('--dry-run')) {
    process.stdout.write(`${JSON.stringify({ dry_run: true, evaluated_at: now.toISOString(), targets, recipients, awaiting_first_message: awaitingFirstMessage, session_results: allSessionResults })}\n`);
    return;
  }

  const failures: Array<{ session_id: string; error: string }> = [];
  const skippedDelivery: Array<{ session_id: string; error?: string }> = [];
  let terminalWriteAccepted = 0;
  for (const sessionId of recipients) {
    const sessionResult = resultsById.get(sessionId)!;
    try {
      const result = await deliverLiveMessage('system:kdag-ping', sessionId, 'ping', { senderLabel: 'kdag', keepaliveQuietHours: targets.quiet_hours });
      if (result.delivered) {
        terminalWriteAccepted += 1;
        sessionResult.status = 'sent';
      } else {
        sessionResult.status = 'skipped';
        sessionResult.reason = result.skip_reason ?? 'recipient_not_ready';
        if (result.delivery_error) sessionResult.error = result.delivery_error;
        skippedDelivery.push({ session_id: sessionId, ...(result.delivery_error ? { error: result.delivery_error } : {}) });
      }
    } catch (error) {
      sessionResult.status = 'failed';
      sessionResult.reason = 'delivery_error';
      sessionResult.error = error instanceof Error ? error.message : String(error);
      failures.push({ session_id: sessionId, error: sessionResult.error });
    }
  }

  // deliverLiveMessage opens a shared Redis connection that keeps a standalone
  // code-step process alive after all sends have completed.
  process.stdout.write(
    `${JSON.stringify({ evaluated_at: now.toISOString(), recipients: recipients.length, targeted_sessions: recipients, awaiting_first_message: awaitingFirstMessage, session_results: allSessionResults, sent: terminalWriteAccepted, terminal_write_accepted: terminalWriteAccepted, skipped_delivery: skippedDelivery, failures })}\n`,
    () => process.exit(failures.length > 0 ? 1 : 0),
  );
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
