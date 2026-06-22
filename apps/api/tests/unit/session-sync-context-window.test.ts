import { afterEach, describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { parseClaudeSession } from '../../src/services/session-sync';

const TEMP_DIRS: string[] = [];

function writeJsonl(lines: unknown[]): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-session-sync-'));
  TEMP_DIRS.push(dir);
  const filePath = path.join(dir, '00000000-0000-0000-0000-000000000000.jsonl');
  fs.writeFileSync(filePath, lines.map((line) => JSON.stringify(line)).join('\n'), 'utf8');
  return filePath;
}

afterEach(() => {
  for (const dir of TEMP_DIRS.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/** Convenience builder for assistant-message JSONL entries with a usage payload. */
function assistantTurn(opts: {
  ts: string;
  text: string;
  input?: number;
  output?: number;
  cache_creation?: number;
  cache_read?: number;
}) {
  return {
    timestamp: opts.ts,
    type: 'assistant',
    message: {
      role: 'assistant',
      model: 'claude-test',
      content: [{ type: 'text', text: opts.text }],
      usage: {
        input_tokens: opts.input ?? 0,
        output_tokens: opts.output ?? 0,
        cache_creation_input_tokens: opts.cache_creation ?? 0,
        cache_read_input_tokens: opts.cache_read ?? 0,
      },
    },
  };
}

function userTurn(opts: { ts: string; text: string }) {
  return {
    timestamp: opts.ts,
    type: 'user',
    message: {
      role: 'user',
      content: [{ type: 'text', text: opts.text }],
    },
  };
}

describe('parseClaudeSession: contextWindowTokens watermark', () => {
  it('ignores an all-zero last-turn usage so the running value is preserved (plan 019eb31d follow-up)', async () => {
    // Defect repro: a healthy 800k-context turn is followed by a tool-use-only
    // (or streaming-incomplete) turn with all-zero usage. Old behavior:
    // lastContextWindowTokens overwritten to 0, sessions.context_window_tokens
    // poisoned, upsertSessionSummary wrote watermark=0, dup summary 30 min later.
    // New behavior: zero samples are ignored so the 800k value carries.
    const filePath = writeJsonl([
      userTurn({ ts: '2026-06-12T20:00:00.000Z', text: 'first user' }),
      assistantTurn({
        ts: '2026-06-12T20:00:10.000Z',
        text: 'healthy turn',
        input: 1000,
        cache_creation: 50000,
        cache_read: 750000, // 1k + 50k + 750k = 801k active window
      }),
      // Tool-only or streaming-incomplete turn that lands with no usage tokens.
      assistantTurn({
        ts: '2026-06-12T20:00:20.000Z',
        text: '[Tool: Read] /tmp/x',
        input: 0,
        cache_creation: 0,
        cache_read: 0,
      }),
    ]);

    const parsed = await parseClaudeSession(filePath);
    expect(parsed.usage.contextWindowTokens).toBe(801000);
  });

  it('post-compact assistant turn with a real usage payload still overwrites the stale pre-compact high', async () => {
    // The "ignore zero" guard above must NOT prevent a legitimate post-/compact
    // drop. After a /compact, the continuation turn forces a model invocation
    // whose assistant message carries a fresh (smaller) usage payload. Kirby's
    // concern: the guard could otherwise leave the session row stuck above
    // threshold forever. Verify by simulating the post-compact assistant
    // message overwriting an 800k high with a 50k window.
    const filePath = writeJsonl([
      userTurn({ ts: '2026-06-12T20:00:00.000Z', text: 'first user' }),
      assistantTurn({
        ts: '2026-06-12T20:00:10.000Z',
        text: 'healthy turn',
        input: 1000,
        cache_creation: 50000,
        cache_read: 750000, // 801k
      }),
      userTurn({ ts: '2026-06-12T20:00:20.000Z', text: 'This session is being continued from a previous conversation...' }),
      assistantTurn({
        ts: '2026-06-12T20:00:30.000Z',
        text: 'post-compact recap',
        input: 5000,
        cache_creation: 10000,
        cache_read: 35000, // 50k = the new active window post-compact
      }),
    ]);

    const parsed = await parseClaudeSession(filePath);
    // Post-compact value overwrites stale pre-compact high.
    expect(parsed.usage.contextWindowTokens).toBe(50000);
  });

  it('first assistant turn with positive usage establishes the watermark from zero', async () => {
    // Sanity check: a fresh session (no prior positive value) takes the first
    // assistant message's usage value normally.
    const filePath = writeJsonl([
      userTurn({ ts: '2026-06-12T20:00:00.000Z', text: 'first user' }),
      assistantTurn({
        ts: '2026-06-12T20:00:10.000Z',
        text: 'first response',
        input: 1000,
        cache_creation: 50000,
        cache_read: 0,
      }),
    ]);

    const parsed = await parseClaudeSession(filePath);
    expect(parsed.usage.contextWindowTokens).toBe(51000);
  });

  it('all-zero usage on the first assistant turn leaves contextWindowTokens at 0 (no prior value to preserve)', async () => {
    // Edge case: very-early-session state where the only assistant turn has
    // no usage payload (e.g., a malformed early turn). The running value
    // stays 0 — there's no positive predecessor to carry forward. The
    // evaluator's threshold gate will reject this row, which is correct.
    const filePath = writeJsonl([
      userTurn({ ts: '2026-06-12T20:00:00.000Z', text: 'first user' }),
      assistantTurn({
        ts: '2026-06-12T20:00:10.000Z',
        text: '[Tool: Read] /tmp/x',
        input: 0,
        cache_creation: 0,
        cache_read: 0,
      }),
    ]);

    const parsed = await parseClaudeSession(filePath);
    expect(parsed.usage.contextWindowTokens).toBe(0);
  });
});

/** User-message JSONL entry with STRING content (the shape live-message
 *  nudges take — deliverLiveMessage types raw text into the terminal). */
function userStringTurn(opts: { ts: string; text: string }) {
  return {
    timestamp: opts.ts,
    type: 'user',
    message: { role: 'user', content: opts.text },
  };
}

describe('parseClaudeSession: synthetic live-message nudge filtering (plan 019ecd70 follow-up)', () => {
  it('drops a kdag:notifier completion nudge from the parsed messages', async () => {
    const filePath = writeJsonl([
      userStringTurn({ ts: '2026-06-16T20:00:00.000Z', text: 'real user question about the code' }),
      assistantTurn({ ts: '2026-06-16T20:00:10.000Z', text: 'real assistant answer', input: 1000, cache_read: 50000 }),
      // The junk: the completion notifier typed into the terminal as a user turn.
      userStringTurn({
        ts: '2026-06-16T20:05:00.000Z',
        text: 'Live message from kdag:notifier: Your session summary just landed (delta, 6m fix). Safe to /compact and /rehydrate.',
      }),
    ]);

    const parsed = await parseClaudeSession(filePath);
    const texts = parsed.messages.map(m => m.content).join('\n');
    expect(texts).not.toContain('Live message from kdag:notifier');
    expect(texts).not.toContain('Your session summary just landed');
    // Real conversation is preserved.
    expect(texts).toContain('real user question about the code');
    expect(texts).toContain('real assistant answer');
    expect(parsed.messages).toHaveLength(2);
  });

  it('drops agent-questions and system synthetic nudges too', async () => {
    const filePath = writeJsonl([
      userStringTurn({ ts: '2026-06-16T20:00:00.000Z', text: 'Live message from agent-questions: Roger answered your question.' }),
      userStringTurn({ ts: '2026-06-16T20:00:05.000Z', text: 'Live message from system: maintenance window starting.' }),
      assistantTurn({ ts: '2026-06-16T20:00:10.000Z', text: 'kept', input: 1000, cache_read: 50000 }),
    ]);

    const parsed = await parseClaudeSession(filePath);
    expect(parsed.messages).toHaveLength(1);
    expect(parsed.messages[0].content).toBe('kept');
  });

  it('does NOT drop a real user message that merely mentions a live message', async () => {
    // The filter matches only the machine-generated prefix at the START of the
    // text. A user discussing live messages mid-sentence is preserved.
    const filePath = writeJsonl([
      userStringTurn({ ts: '2026-06-16T20:00:00.000Z', text: 'Can you check the Live message from kdag:notifier handling in the code?' }),
      assistantTurn({ ts: '2026-06-16T20:00:10.000Z', text: 'sure', input: 1000, cache_read: 50000 }),
    ]);

    const parsed = await parseClaudeSession(filePath);
    const texts = parsed.messages.map(m => m.content).join('\n')
    expect(texts).toContain('Can you check the Live message from kdag:notifier handling')
    expect(parsed.messages).toHaveLength(2);
  });

  it('does NOT drop a synthetic-nudge-looking ASSISTANT message (only user turns are nudges)', async () => {
    const filePath = writeJsonl([
      assistantTurn({ ts: '2026-06-16T20:00:10.000Z', text: 'Live message from kdag:notifier: (assistant quoting it back)', input: 1000, cache_read: 50000 }),
    ]);

    const parsed = await parseClaudeSession(filePath);
    expect(parsed.messages).toHaveLength(1);
    expect(parsed.messages[0].content).toContain('Live message from kdag:notifier');
  });
});
