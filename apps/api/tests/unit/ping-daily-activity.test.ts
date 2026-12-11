import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtemp, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileHasHumanPromptToday, gatePingRecipients } from '../../scripts/kdag/ping-daily-activity';
import { DEFAULT_PING_QUIET_HOURS } from '../../scripts/kdag/ping-active-session-targets';
import { inspectConversationActivity } from '../../src/services/conversation-activity';

const now = new Date('2026-10-19T15:00:00Z'); // 10 AM Chicago
const line = (entry: object) => JSON.stringify(entry);
let directory: string;

async function transcript(name: string, entries: object[]): Promise<string> {
  const filePath = join(directory, `${name}.jsonl`);
  await writeFile(filePath, entries.map(line).join('\n') + '\n');
  await utimes(filePath, now, now);
  return filePath;
}

beforeAll(async () => { directory = await mkdtemp(join(tmpdir(), 'khef-ping-activity-')); });
afterAll(async () => { if (directory) await rm(directory, { recursive: true, force: true }); });

describe('daily ping activity', () => {
    it('activates on delivered UI, Voice, and inter-session messages while ignoring scheduled pings', async () => {
      const messages = [
        ['ui', 'Message from khef-ui: Please review this memory… (use check_live_messages to read)'],
        ['voice', 'Live message from roger: [khef-voice:00000000-0000-7000-8000-c2d5fb32af83] Check this'],
        ['session', 'Live message from rafa (00000000-0000-7000-8000-32c4270bc735): Can you review this?'],
      ] as const;
      for (const [name, content] of messages) {
        const delivered = name === 'session'
          ? { type: 'user', timestamp: '2026-10-19T14:00:00Z', message: { content } }
          : { type: 'response_item', timestamp: '2026-10-19T14:00:00Z', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: content }] } };
        const filePath = await transcript(name, [
          { type: 'response_item', timestamp: '2026-10-19T13:00:00Z', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Live message from kdag: ping' }] } },
          delivered,
        ]);
        const activity = await inspectConversationActivity(filePath, now, 'America/Chicago');
        expect(activity.hasPrompt, name).toBe(true);
        expect(activity.lastActivityAt, name).toBe('2026-10-19T14:00:00.000Z');
        const gated = await gatePingRecipients([{ id: name, status: 'active', file_path: filePath }], [name], now, DEFAULT_PING_QUIET_HOURS);
        expect(gated.recipients, name).toEqual([name]);
      }
    });
    it('uses the recovered live transcript when the registered path is stale', async () => {
      const recovered = await transcript('recovered', [{ type: 'user', timestamp: '2026-10-19T14:00:00Z', message: { content: 'resumed session' } }]);
      const sessions = [{ id: 'resumed', status: 'active', file_path: join(directory, 'not-created.jsonl'), assistant: { handle: 'claude-code' } }];
      const result = await gatePingRecipients(sessions, ['resumed'], now, DEFAULT_PING_QUIET_HOURS, async session => {
        expect(session).toMatchObject({ id: 'resumed', assistant_handle: 'claude-code' });
        return recovered;
      });
      expect(result.recipients).toEqual(['resumed']);
    });
  it('activates a compacted Claude session on the summary-load command alone', async () => {
    const timestamp = '2026-10-19T14:05:00Z';
    const command = '<command-message>get-session-summary</command-message>\n'
      + '<command-name>/get-session-summary</command-name>\n'
      + '<command-args>Fetch the archived snapshot with get_session_summary.</command-args>';
    const file = await transcript('summary-load', [
      { type: 'system', subtype: 'compact_boundary', timestamp },
      { type: 'user', isCompactSummary: true, timestamp, message: { content: 'Previous conversation' } },
      { type: 'user', timestamp, message: { content: command } },
    ]);
    const sessions = [{ id: 'restored', status: 'active', file_path: file }];
    const gate = (at: Date) => gatePingRecipients(sessions, ['restored'], at, DEFAULT_PING_QUIET_HOURS);
    expect((await gate(new Date(now.getTime() - 1))).sessionResults[0].reason).toBe('recent_activity');
    expect((await gate(now)).recipients).toEqual(['restored']);
    expect((await gate(new Date('2026-10-20T15:00:00Z'))).awaitingFirstMessage).toEqual(['restored']);
  });

  it('ignores Kdag nudges, tool results, and bootstrap messages', async () => {
    const filePath = await transcript('synthetic', [
      { type: 'response_item', timestamp: '2026-10-19T14:00:00Z', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '# AGENTS.md instructions for /repo' }] } },
      { type: 'response_item', timestamp: '2026-10-19T14:01:00Z', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Live message from kdag: ping' }] } },
        { type: 'response_item', timestamp: '2026-10-19T14:01:30Z', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Message from kdag: scheduled notice… (use check_live_messages to read)' }] } },
        { type: 'response_item', timestamp: '2026-10-19T14:01:45Z', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Live message from system:kdag-ping: ping' }] } },
      { type: 'user', timestamp: '2026-10-19T14:02:00Z', message: { content: '<command-name>/compact</command-name>\n<command-args>/get-session-summary</command-args>' } },
      { type: 'user', timestamp: '2026-10-19T14:02:00Z', message: { content: [{ type: 'tool_result', content: 'done' }] } },
    ]);
    expect(await fileHasHumanPromptToday(filePath, now, 'America/Chicago')).toBe(false);
  });

  it('recognizes Claude and Codex human prompts on the current local day', async () => {
    const claude = await transcript('claude', [
      { type: 'user', timestamp: '2026-10-19T14:00:00Z', message: { content: 'Message from hana (uuid): ping' } },
      { type: 'user', timestamp: '2026-10-19T14:05:00Z', message: { content: 'Review this change' } },
    ]);
    const codex = await transcript('codex', [
      { type: 'response_item', timestamp: '2026-10-19T14:10:00Z', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Fix the API' }] } },
      { type: 'response_item', timestamp: '2026-10-19T14:11:00Z', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Live message from kdag: ping' }] } },
      { type: 'response_item', timestamp: '2026-10-19T14:12:00Z', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'x'.repeat(70_000) }] } },
    ]);
    expect(await fileHasHumanPromptToday(claude, now, 'America/Chicago')).toBe(true);
    expect(await fileHasHumanPromptToday(codex, now, 'America/Chicago')).toBe(true);
  });

  it('resets each session at local midnight and gates recipients independently', async () => {
    const yesterday = await transcript('yesterday', [
      { type: 'user', timestamp: '2026-10-19T04:59:00Z', message: { content: 'Late yesterday' } },
      { type: 'user', timestamp: '2026-10-19T14:00:00Z', message: { content: 'Live message from kdag: ping' } },
    ]);
    const today = await transcript('today', [
      { type: 'user', timestamp: '2026-10-19T14:00:00Z', message: { content: 'Morning message' } },
    ]);
    const sessions = [
      { id: 'old', status: 'active', file_path: yesterday },
      { id: 'ready', status: 'active', file_path: today },
    ];
    const gated = await gatePingRecipients(sessions, ['old', 'ready'], now, DEFAULT_PING_QUIET_HOURS);
    expect(gated.recipients).toEqual(['ready']);
    expect(gated.awaitingFirstMessage).toEqual(['old']);
    expect(gated.sessionResults).toMatchObject([
      { session_id: 'old', status: 'skipped', reason: 'no_human_prompt_today' },
      { session_id: 'ready', status: 'eligible' },
    ]);
    const disabled = await gatePingRecipients(sessions, ['old', 'ready'], now, { ...DEFAULT_PING_QUIET_HOURS, enabled: false });
    expect(disabled.recipients).toEqual(['old', 'ready']);
    expect(disabled.awaitingFirstMessage).toEqual([]);
    expect(disabled.sessionResults.map((result) => result.status)).toEqual(['eligible', 'eligible']);
  });

  it('reports missing transcripts separately from no prompt and scans files with stale mtimes', async () => {
    const filePath = await transcript('stale-mtime', [
      { type: 'user', timestamp: '2026-10-19T14:00:00Z', message: { content: 'Today despite stale mtime' } },
    ]);
    await utimes(filePath, new Date('2026-10-18T14:00:00Z'), new Date('2026-10-18T14:00:00Z'));
    const sessions = [
      { id: 'no-path', status: 'active', nickname: 'No path' },
      { id: 'missing-file', status: 'active', nickname: 'Missing file', file_path: join(directory, 'missing.jsonl') },
      { id: 'stale-mtime', status: 'active', nickname: 'Present', file_path: filePath },
    ];
    const gated = await gatePingRecipients(sessions, sessions.map((session) => session.id), now, DEFAULT_PING_QUIET_HOURS);
    expect(gated.recipients).toEqual(['stale-mtime']);
    expect(gated.sessionResults).toMatchObject([
      { session_id: 'no-path', nickname: 'No path', status: 'skipped', reason: 'missing_transcript_path' },
      { session_id: 'missing-file', nickname: 'Missing file', status: 'skipped', reason: 'transcript_not_found' },
      { session_id: 'stale-mtime', nickname: 'Present', status: 'eligible' },
    ]);
  });
  it('skips recent human prompts and recent completions independently of file mtime', async () => {
    const recent = await transcript('recent-human', [{ type: 'user', timestamp: '2026-10-19T14:59:00Z', message: { content: 'just typed' } }]);
    const completed = await transcript('recent-completion', [
      { type: 'user', timestamp: '2026-10-19T13:00:00Z', message: { content: 'long task' } },
      { type: 'assistant', timestamp: '2026-10-19T14:55:00Z', message: { stop_reason: 'end_turn' } },
    ]);
    const heartbeat = await transcript('heartbeat-only', [
      { type: 'user', timestamp: '2026-10-19T14:00:00Z', message: { content: 'old task' } },
      { type: 'last-prompt', timestamp: '2026-10-19T14:59:00Z' },
    ]);
    const sessions = [{ id: 'recent', status: 'active', file_path: recent }, { id: 'completed', status: 'active', file_path: completed }, { id: 'heartbeat', status: 'active', file_path: heartbeat }];
    const result = await gatePingRecipients(sessions, sessions.map(s => s.id), now, DEFAULT_PING_QUIET_HOURS);
    expect(result.recipients).toEqual(['heartbeat']);
    expect(result.sessionResults.slice(0, 2).map(s => s.reason)).toEqual(['recent_activity', 'recent_activity']);
  });
  it('treats 55 minutes as the due boundary and recognizes Codex completion', async () => {
    const due = await transcript('due-boundary', [{ type: 'user', timestamp: '2026-10-19T14:05:00Z', message: { content: 'exactly due' } }]);
    const codex = await transcript('codex-completed', [
      { type: 'response_item', timestamp: '2026-10-19T13:00:00Z', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'task' }] } },
      { type: 'event_msg', timestamp: '2026-10-19T14:30:00Z', payload: { type: 'task_complete' } },
    ]);
    const result = await gatePingRecipients([{ id: 'due', status: 'active', file_path: due }, { id: 'codex', status: 'active', file_path: codex }], ['due', 'codex'], now, DEFAULT_PING_QUIET_HOURS);
    expect(result.recipients).toEqual(['due']);
    expect(result.sessionResults[1].reason).toBe('recent_activity');
  });

});
