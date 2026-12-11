import { open, stat } from 'node:fs/promises';

export const KEEPALIVE_IDLE_MS = 55 * 60_000;

export interface ConversationActivity {
  hasPrompt: boolean;
  lastActivityAt?: string;
  reason?: 'transcript_not_found' | 'no_human_prompt_today';
  transcriptModifiedAt?: string;
}

function dayKey(date: Date, timezone: string): string {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(date);
  const value = (type: string) => parts.find((part) => part.type === type)?.value ?? '';
  return `${value('year')}-${value('month')}-${value('day')}`;
}

function humanPrompt(entry: any): boolean {
  let content: unknown;
  if (entry.type === 'user' && !entry.isMeta && !entry.isCompactSummary && !entry.isSidechain) content = entry.message?.content;
  else if (entry.type === 'response_item' && entry.payload?.type === 'message' && entry.payload.role === 'user') {
    content = entry.payload.content;
  } else if (entry.type === 'message' && entry.role === 'user') content = entry.content;
  else return false;

  const blocks = typeof content === 'string' ? [{ type: 'text', text: content }] : content;
  if (!Array.isArray(blocks)) return false;
  const text = blocks
    .filter((block) => ['text', 'input_text'].includes(block?.type) && typeof block.text === 'string')
    .map((block) => block.text.trim())
    .filter(Boolean)
    .join('\n');
  const hasImage = blocks.some((block) => ['image', 'input_image'].includes(block?.type));
  if (!text && !hasImage) return false; // Tool results are also user-role records.

  // Delivered Khef UI, Voice, and inter-session messages are conversation
  // activity. Scheduled/system nudges must not activate a session.
  if (/^(?:Live message from |Message from )(?:kdag(?:\s|\(|:)|system:)/i.test(text)) return false;
  // Claude records the session menu's summary-load prompt as a slash command.
  if (entry.type === 'user' && /^(?:<command-message>get-session-summary<\/command-message>\s*)?<command-name>\/get-session-summary<\/command-name>/.test(text)) return true;
  if (/^(?:\d+ live messages are waiting\.|<command-name>|<command-message>|<local-command-stdout>|<local-command-caveat>)/.test(text)) return false;
  if (/^(# AGENTS\.md instructions for|<environment_context>)/.test(text)) return false;
  return true;
}

/** Scan recent JSONL records from the end, stopping at the prior local day. */
export async function inspectConversationActivity(filePath: string, now: Date, timezone: string): Promise<ConversationActivity> {
  const today = dayKey(now, timezone);
  let lastActivityAt: string | undefined;
  const observeActivity = (entry: any, at: Date) => {
    const completed = entry.type === 'assistant' && ['end_turn', 'stop_sequence'].includes(entry.message?.stop_reason)
      || entry.type === 'system' && entry.subtype === 'turn_duration'
      || entry.type === 'event_msg' && ['task_complete', 'turn_aborted'].includes(entry.payload?.type);
    if (!entry.isSidechain && (humanPrompt(entry) || completed) && (!lastActivityAt || at.getTime() > Date.parse(lastActivityAt))) lastActivityAt = at.toISOString();
  };
  let file;
  try {
    const metadata = await stat(filePath);
    const transcriptModifiedAt = metadata.mtime.toISOString();
    file = await open(filePath, 'r');
    let position = metadata.size;
    let carry = Buffer.alloc(0);
    while (position > 0) {
      const length = Math.min(64 * 1024, position);
      position -= length;
      const chunk = Buffer.allocUnsafe(length);
      const { bytesRead } = await file.read(chunk, 0, length, position);
      const bytes = Buffer.concat([chunk.subarray(0, bytesRead), carry]);
      let end = bytes.length;
      for (let index = bytes.length - 1; index >= 0; index--) {
        if (bytes[index] !== 10) continue;
        const line = bytes.subarray(index + 1, end).toString('utf8');
        end = index;
        if (!line.trim()) continue;
        try {
          const entry = JSON.parse(line);
          const eventAt = new Date(entry.timestamp);
          if (Number.isNaN(eventAt.getTime())) continue;
          observeActivity(entry, eventAt);
          const eventDay = dayKey(eventAt, timezone);
          if (eventDay < today) return { hasPrompt: false, reason: 'no_human_prompt_today', transcriptModifiedAt, lastActivityAt };
          if (eventDay === today && humanPrompt(entry)) return { hasPrompt: true, transcriptModifiedAt, lastActivityAt };
        } catch { /* A partially written record is not a prompt. */ }
      }
      carry = bytes.subarray(0, end);
    }
    if (carry.length) {
      try {
        const entry = JSON.parse(carry.toString('utf8'));
        const eventAt = new Date(entry.timestamp);
        if (!Number.isNaN(eventAt.getTime())) observeActivity(entry, eventAt);
        if (!Number.isNaN(eventAt.getTime()) && dayKey(eventAt, timezone) === today) {
          const hasPrompt = humanPrompt(entry);
          return { hasPrompt, reason: hasPrompt ? undefined : 'no_human_prompt_today', transcriptModifiedAt, lastActivityAt };
        }
      } catch { /* Ignore a malformed first record. */ }
    }
    return { hasPrompt: false, reason: 'no_human_prompt_today', transcriptModifiedAt, lastActivityAt };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { hasPrompt: false, reason: 'transcript_not_found' };
    throw error;
  } finally {
    await file?.close();
  }
}

