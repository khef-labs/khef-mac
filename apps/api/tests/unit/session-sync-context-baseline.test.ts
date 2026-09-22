import { afterEach, describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { parseClaudeSession, parseCodexSession, type ResumeState } from '../../src/services/session-sync';

// Context baseline: the first non-zero assistant usage total after the last
// compaction boundary, i.e. the window before any work in the current cycle
// (system prompt, instructions, tool schemas, first message). Null until a
// non-zero turn lands; reset to null at a Claude continuation prompt or a
// Codex context_compacted event; never cleared by a later zero-usage turn and
// never replaced by a later non-zero turn.

const TEMP_DIRS: string[] = [];

function writeJsonl(name: string, lines: unknown[]): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'session-baseline-'));
  TEMP_DIRS.push(dir);
  const filePath = path.join(dir, name);
  fs.writeFileSync(filePath, lines.map((line) => JSON.stringify(line)).join('\n'), 'utf8');
  return filePath;
}

afterEach(() => {
  for (const dir of TEMP_DIRS.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

const CONTINUATION = 'This session is being continued from a previous conversation that ran out of context.';

function claudeAssistant(ts: string, text: string, usage: { input?: number; cache_creation?: number; cache_read?: number }) {
  return {
    timestamp: ts,
    type: 'assistant',
    message: {
      role: 'assistant',
      model: 'claude-test',
      content: [{ type: 'text', text }],
      usage: {
        input_tokens: usage.input ?? 0,
        output_tokens: 1,
        cache_creation_input_tokens: usage.cache_creation ?? 0,
        cache_read_input_tokens: usage.cache_read ?? 0,
      },
    },
  };
}

function claudeUser(ts: string, text: string) {
  return { timestamp: ts, type: 'user', message: { role: 'user', content: text } };
}

function claudeFile(lines: unknown[]): string {
  return writeJsonl('00000000-0000-0000-0000-00000000b001.jsonl', lines);
}

function priorFrom(parsed: Awaited<ReturnType<typeof parseClaudeSession>>): ResumeState {
  return {
    messageCountBefore: 0,
    totalInputTokens: parsed.usage.totalInputTokens,
    totalOutputTokens: parsed.usage.totalOutputTokens,
    totalCacheCreationTokens: parsed.usage.totalCacheCreationTokens,
    totalCacheReadTokens: parsed.usage.totalCacheReadTokens,
    contextWindowTokens: parsed.usage.contextWindowTokens,
    contextProseChars: parsed.usage.contextProseChars,
    contextToolResultChars: parsed.usage.contextToolResultChars,
    contextBaselineTokens: parsed.usage.contextBaselineTokens,
    contextBaselineAt: parsed.usage.contextBaselineAt,
    contextBaselineSharedTokens: parsed.usage.contextBaselineSharedTokens,
    model: 'claude-test',
    providerRateLimits: null,
  };
}

describe('parseClaudeSession: context baseline', () => {
  it('captures the first non-zero usage total with its timestamp and keeps it through later turns', async () => {
    const filePath = claudeFile([
      claudeUser('2026-09-08T20:00:00.000Z', 'hello'),
      claudeAssistant('2026-09-08T20:00:10.000Z', 'first', { input: 2, cache_creation: 139604, cache_read: 26445 }),
      claudeAssistant('2026-09-08T20:00:20.000Z', 'second', { input: 5000, cache_read: 166051 }),
    ]);
    const parsed = await parseClaudeSession(filePath);
    expect(parsed.usage.contextBaselineTokens).toBe(166051);
    expect(parsed.usage.contextBaselineAt?.toISOString()).toBe('2026-09-08T20:00:10.000Z');
    // The shared prefix is the baseline turn's cache read, not the later turn's.
    expect(parsed.usage.contextBaselineSharedTokens).toBe(26445);
    // The window itself moved on; the baseline did not.
    expect(parsed.usage.contextWindowTokens).toBe(171051);
  });

  it('skips a zero-usage turn before the first real turn and never lets a later zero clear the baseline', async () => {
    const filePath = claudeFile([
      claudeUser('2026-09-08T20:00:00.000Z', 'hello'),
      claudeAssistant('2026-09-08T20:00:05.000Z', '[Tool: Read] /tmp/x', {}),            // all-zero usage
      claudeAssistant('2026-09-08T20:00:10.000Z', 'first real', { input: 100000 }),
      claudeAssistant('2026-09-08T20:00:15.000Z', '[Tool: Bash] ls', {}),                // all-zero usage again
    ]);
    const parsed = await parseClaudeSession(filePath);
    expect(parsed.usage.contextBaselineTokens).toBe(100000);
    expect(parsed.usage.contextBaselineAt?.toISOString()).toBe('2026-09-08T20:00:10.000Z');
  });

  it('is null when no assistant turn has reported usage yet', async () => {
    const filePath = claudeFile([
      claudeUser('2026-09-08T20:00:00.000Z', 'hello'),
      claudeAssistant('2026-09-08T20:00:05.000Z', 'streaming-incomplete', {}),
    ]);
    const parsed = await parseClaudeSession(filePath);
    expect(parsed.usage.contextBaselineTokens).toBeNull();
    expect(parsed.usage.contextBaselineAt).toBeNull();
    expect(parsed.usage.contextBaselineSharedTokens).toBeNull();
  });

  it('resets at a /compact continuation prompt and re-captures from the next non-zero turn', async () => {
    const filePath = claudeFile([
      claudeUser('2026-09-08T20:00:00.000Z', 'hello'),
      claudeAssistant('2026-09-08T20:00:10.000Z', 'first', { input: 150000 }),
      claudeAssistant('2026-09-08T20:30:00.000Z', 'late', { input: 800000 }),
      claudeUser('2026-09-08T21:00:00.000Z', CONTINUATION),
      claudeAssistant('2026-09-08T21:00:10.000Z', 'resumed', { input: 2, cache_creation: 170000, cache_read: 26000 }),
      claudeAssistant('2026-09-08T21:05:00.000Z', 'more', { input: 40000, cache_read: 196002 }),
    ]);
    const parsed = await parseClaudeSession(filePath);
    expect(parsed.usage.contextBaselineTokens).toBe(196002);
    expect(parsed.usage.contextBaselineAt?.toISOString()).toBe('2026-09-08T21:00:10.000Z');
    // Reset with the baseline and re-captured from the post-compact turn.
    expect(parsed.usage.contextBaselineSharedTokens).toBe(26000);
  });

  it('carries the prior baseline on a tail parse when the boundary sits before the tail', async () => {
    const filePath = claudeFile([
      claudeUser('2026-09-08T20:00:00.000Z', 'hello'),
      claudeAssistant('2026-09-08T20:00:10.000Z', 'first', { input: 150000 }),
    ]);
    const full = await parseClaudeSession(filePath);
    expect(full.usage.contextBaselineTokens).toBe(150000);

    // Append a turn and tail-parse from the old EOF with the prior state.
    const oldSize = fs.statSync(filePath).size;
    fs.appendFileSync(filePath, '\n' + JSON.stringify(claudeAssistant('2026-09-08T20:10:00.000Z', 'later', { input: 400000 })));
    const tail = await parseClaudeSession(filePath, { startByte: oldSize + 1, usageFromByte: oldSize + 1, prior: priorFrom(full) });
    expect(tail.usage.contextBaselineTokens).toBe(150000);
    expect(tail.usage.contextBaselineAt?.toISOString()).toBe('2026-09-08T20:00:10.000Z');
    expect(tail.usage.contextWindowTokens).toBe(400000);
  });

  it('resets and re-captures on a tail parse when the boundary sits inside the tail', async () => {
    const filePath = claudeFile([
      claudeUser('2026-09-08T20:00:00.000Z', 'hello'),
      claudeAssistant('2026-09-08T20:00:10.000Z', 'first', { input: 150000 }),
    ]);
    const full = await parseClaudeSession(filePath);

    const oldSize = fs.statSync(filePath).size;
    fs.appendFileSync(filePath, '\n' + [
      claudeUser('2026-09-08T21:00:00.000Z', CONTINUATION),
      claudeAssistant('2026-09-08T21:00:10.000Z', 'resumed', { input: 180000 }),
    ].map((l) => JSON.stringify(l)).join('\n'));
    const tail = await parseClaudeSession(filePath, { startByte: oldSize + 1, usageFromByte: oldSize + 1, prior: priorFrom(full) });
    expect(tail.usage.contextBaselineTokens).toBe(180000);
    expect(tail.usage.contextBaselineAt?.toISOString()).toBe('2026-09-08T21:00:10.000Z');
  });
});

function codexTokenCount(ts: string, lastInput: number, cached = 0) {
  return {
    timestamp: ts,
    type: 'event_msg',
    payload: {
      type: 'token_count',
      info: {
        total_token_usage: { input_tokens: lastInput, cached_input_tokens: cached, cache_write_input_tokens: 0, output_tokens: 10, total_tokens: lastInput + 10 },
        last_token_usage: { input_tokens: lastInput, cached_input_tokens: cached, cache_write_input_tokens: 0, output_tokens: 10, total_tokens: lastInput + 10 },
        model_context_window: 258400,
      },
    },
  };
}

function codexFile(lines: unknown[]): string {
  return writeJsonl('rollout-2026-09-08T20-00-00-00000000-0000-0000-0000-00000000c001.jsonl', [
    {
      timestamp: '2026-09-08T20:00:00.000Z',
      type: 'session_meta',
      payload: { id: '00000000-0000-0000-0000-00000000c001', timestamp: '2026-09-08T20:00:00.000Z', cwd: '/tmp/codex-baseline' },
    },
    ...lines,
  ]);
}

describe('parseCodexSession: context baseline', () => {
  it('captures the first non-zero token_count and keeps it through later counts', async () => {
    const filePath = codexFile([
      { timestamp: '2026-09-08T20:00:01.000Z', type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hi' }] } },
      codexTokenCount('2026-09-08T20:00:02.000Z', 0),
      codexTokenCount('2026-09-08T20:00:03.000Z', 42000, 30000),
      codexTokenCount('2026-09-08T20:00:04.000Z', 90000, 80000),
    ]);
    const parsed = await parseCodexSession(filePath);
    expect(parsed.usage.contextBaselineTokens).toBe(42000);
    expect(parsed.usage.contextBaselineSharedTokens).toBe(30000);
    expect(parsed.usage.contextBaselineAt?.toISOString()).toBe('2026-09-08T20:00:03.000Z');
    expect(parsed.usage.contextWindowTokens).toBe(90000);
  });

  it('resets at context_compacted and re-captures from the next token_count', async () => {
    const filePath = codexFile([
      codexTokenCount('2026-09-08T20:00:03.000Z', 42000),
      codexTokenCount('2026-09-08T20:30:00.000Z', 200000),
      { timestamp: '2026-09-08T21:00:00.000Z', type: 'event_msg', payload: { type: 'context_compacted' } },
      codexTokenCount('2026-09-08T21:00:05.000Z', 61000),
      codexTokenCount('2026-09-08T21:10:00.000Z', 95000),
    ]);
    const parsed = await parseCodexSession(filePath);
    expect(parsed.usage.contextBaselineTokens).toBe(61000);
    expect(parsed.usage.contextBaselineAt?.toISOString()).toBe('2026-09-08T21:00:05.000Z');
  });
});
