import { inspectConversationActivity, KEEPALIVE_IDLE_MS } from '../../src/services/conversation-activity';
import type { ActiveSessionTarget, PingQuietHours } from './ping-active-session-targets';
import { resolveLiveTranscriptPath } from '../../src/services/live-transcript-path';

export interface PingSessionResult {
  session_id: string;
  nickname: string | null;
  assistant: string | null;
  project: string | null;
  status: 'eligible' | 'skipped' | 'sent' | 'failed';
  reason?: string;
  transcript_modified_at?: string;
  last_activity_at?: string;
  error?: string;
}

export async function fileHasHumanPromptToday(filePath: string, now: Date, timezone: string): Promise<boolean> {
  return (await inspectConversationActivity(filePath, now, timezone)).hasPrompt;
}

export async function gatePingRecipients(
  sessions: ActiveSessionTarget[],
  selected: string[],
  now: Date,
  quiet: PingQuietHours,
  resolveTranscript = resolveLiveTranscriptPath,
): Promise<{ recipients: string[]; awaitingFirstMessage: string[]; sessionResults: PingSessionResult[] }> {
  const byId = new Map(sessions.map((session) => [session.id, session]));
  const recipients: string[] = [];
  const awaitingFirstMessage: string[] = [];
  const sessionResults: PingSessionResult[] = [];
  for (const sessionId of selected) {
    const session = byId.get(sessionId);
    const result: PingSessionResult = {
      session_id: sessionId,
      nickname: session?.nickname ?? null,
      assistant: session?.assistant?.handle ?? null,
      project: session?.project?.handle ?? null,
      status: 'eligible',
    };
    sessionResults.push(result);
      if (!session) {
      result.status = 'skipped';
      result.reason = 'missing_transcript_path';
      awaitingFirstMessage.push(sessionId);
      continue;
    }
    try {
      let filePath: string;
      try {
        filePath = await resolveTranscript({ id: session.id, file_path: session.file_path ?? '', assistant_handle: session.assistant?.handle ?? '' });
      } catch (error) {
        result.status = 'skipped';
        result.reason = session.file_path ? 'transcript_not_found' : 'missing_transcript_path';
        result.error = error instanceof Error ? error.message : String(error);
        continue;
      }
      const activity = await inspectConversationActivity(filePath, now, quiet.timezone);
      if (activity.transcriptModifiedAt) result.transcript_modified_at = activity.transcriptModifiedAt;
      if (activity.lastActivityAt) result.last_activity_at = activity.lastActivityAt;
      if (activity.reason === 'transcript_not_found') {
        result.status = 'skipped';
        result.reason = activity.reason;
      } else if (activity.lastActivityAt && now.getTime() - Date.parse(activity.lastActivityAt) < KEEPALIVE_IDLE_MS) {
        result.status = 'skipped';
        result.reason = 'recent_activity';
      } else if (activity.hasPrompt || !quiet.enabled) {
        recipients.push(sessionId);
      } else {
        result.status = 'skipped';
        result.reason = activity.reason;
        awaitingFirstMessage.push(sessionId);
      }
    } catch (error) {
      result.status = 'skipped';
      result.reason = 'transcript_read_error';
      result.error = error instanceof Error ? error.message : String(error);
      awaitingFirstMessage.push(sessionId);
    }
  }
  return { recipients, awaitingFirstMessage, sessionResults };
}

