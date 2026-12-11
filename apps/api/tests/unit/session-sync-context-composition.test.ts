import { afterEach, describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { parseClaudeSession, measureClaudeContentComposition, measureToolResultChars } from '../../src/services/session-sync';
import { ARTIFACT_CONTINUATION } from '../fixtures/claude-artifact-continuation';

// Context composition counters: how much of the loaded context window a session
// summary can see (text, thinking, tool-call inputs) vs cannot (tool results,
// which session-sync strips from session_chunks). Both counters measure chars
// since the last /compact continuation prompt.

const TEMP_DIRS: string[] = [];

function writeJsonl(lines: unknown[]): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-session-composition-'));
  TEMP_DIRS.push(dir);
  const filePath = path.join(dir, '00000000-0000-0000-0000-000000000001.jsonl');
  fs.writeFileSync(filePath, lines.map((line) => JSON.stringify(line)).join('\n'), 'utf8');
  return filePath;
}

afterEach(() => {
  for (const dir of TEMP_DIRS.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

const USAGE = { input_tokens: 10, output_tokens: 5, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 };

function assistant(ts: string, content: unknown[]) {
  return { timestamp: ts, type: 'assistant', message: { role: 'assistant', model: 'claude-test', content, usage: USAGE } };
}

function user(ts: string, content: unknown) {
  return { timestamp: ts, type: 'user', message: { role: 'user', content } };
}

const CONTINUATION = 'This session is being continued from a previous conversation that ran out of context. Summary: earlier work.';

describe('measureClaudeContentComposition', () => {
  it('accepts artifact notices in string and text-block prompts but not quotes', () => {
    expect(measureClaudeContentComposition(ARTIFACT_CONTINUATION).isContinuation).toBe(true);
    expect(measureClaudeContentComposition([{type:'text',text:ARTIFACT_CONTINUATION}]).isContinuation).toBe(true);
    expect(measureClaudeContentComposition(`Quoted:\n${ARTIFACT_CONTINUATION}`).isContinuation).toBe(false);
  });
  it('counts text, thinking, and tool-call inputs as prose and tool_result payloads as tool chars', () => {
    const comp = measureClaudeContentComposition([
      { type: 'text', text: 'hello' },                       // 5
      { type: 'thinking', thinking: 'hmm' },                  // 3
      { type: 'tool_use', id: 't1', name: 'Read', input: { a: 1 } }, // {"a":1} = 7
      { type: 'tool_result', tool_use_id: 't1', content: 'x'.repeat(40) },
    ]);
    expect(comp.proseChars).toBe(15);
    expect(comp.toolResultChars).toBe(40);
    expect(comp.isContinuation).toBe(false);
  });

  it('measures structured tool_result content as its JSON length and treats a string user message as prose', () => {
    expect(measureToolResultChars([{ type: 'text', text: 'abc' }])).toBe(JSON.stringify([{ type: 'text', text: 'abc' }]).length);
    expect(measureToolResultChars(null)).toBe(0);
    const comp = measureClaudeContentComposition('plain user text');
    expect(comp.proseChars).toBe('plain user text'.length);
    expect(comp.toolResultChars).toBe(0);
  });

  it('flags the /compact continuation prompt', () => {
    expect(measureClaudeContentComposition(CONTINUATION).isContinuation).toBe(true);
    expect(measureClaudeContentComposition([{ type: 'text', text: CONTINUATION }]).isContinuation).toBe(true);
    expect(measureClaudeContentComposition('ordinary question').isContinuation).toBe(false);
  });
});

describe('parseClaudeSession: context composition counters', () => {
  it('accumulates prose and tool-result chars across the transcript', async () => {
    const filePath = writeJsonl([
      user('2026-09-08T20:00:00.000Z', 'hello'),                                          // prose 5
      assistant('2026-09-08T20:00:10.000Z', [
        { type: 'text', text: 'ok' },                                                      // prose 2
        { type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'ls' } },            // {"command":"ls"} = 16
      ]),
      user('2026-09-08T20:00:20.000Z', [
        { type: 'tool_result', tool_use_id: 't1', content: 'R'.repeat(500) },              // tool 500
      ]),
      assistant('2026-09-08T20:00:30.000Z', [{ type: 'text', text: 'done' }]),            // prose 4
    ]);
    const parsed = await parseClaudeSession(filePath);
    expect(parsed.usage.contextProseChars).toBe(5 + 2 + 16 + 4);
    expect(parsed.usage.contextToolResultChars).toBe(500);
  });

  it.each([CONTINUATION, ARTIFACT_CONTINUATION])('resets counters at plain and artifact-prefixed continuation prompts (%s)', async continuation => {
    const filePath = writeJsonl([
      user('2026-09-08T20:00:00.000Z', 'before compact'),
      assistant('2026-09-08T20:00:10.000Z', [
        { type: 'tool_use', id: 't1', name: 'Read', input: { file_path: '/tmp/big' } },
      ]),
      user('2026-09-08T20:00:20.000Z', [
        { type: 'tool_result', tool_use_id: 't1', content: 'B'.repeat(9000) },
      ]),
      // /compact happens here; Claude Code injects the continuation prompt.
      user('2026-09-08T20:10:00.000Z', continuation),
      assistant('2026-09-08T20:10:10.000Z', [{ type: 'text', text: 'resuming' }]),        // prose 8
      user('2026-09-08T20:10:20.000Z', [
        { type: 'tool_result', tool_use_id: 't1', content: 'C'.repeat(30) },              // tool 30
      ]),
    ]);
    const parsed = await parseClaudeSession(filePath);
    // The continuation prompt itself is in the new window, so it counts as prose.
    expect(parsed.usage.contextProseChars).toBe(continuation.length + 8);
    expect(parsed.usage.contextToolResultChars).toBe(30);
  });

  it('seeds from prior state on a tail parse and only counts records past the usage watermark', async () => {
    const filePath = writeJsonl([
      user('2026-09-08T20:00:00.000Z', 'first'),
      assistant('2026-09-08T20:00:10.000Z', [{ type: 'text', text: 'second' }]),
    ]);
    const full = await parseClaudeSession(filePath);
    expect(full.usage.contextProseChars).toBe(5 + 6);

    // Re-read the whole file as a "tail" whose usage watermark sits at EOF:
    // nothing new past the watermark, so the prior values must carry unchanged.
    const size = fs.statSync(filePath).size;
    const tail = await parseClaudeSession(filePath, {
      startByte: 0,
      usageFromByte: size,
      prior: {
        messageCountBefore: 0,
        totalInputTokens: full.usage.totalInputTokens,
        totalOutputTokens: full.usage.totalOutputTokens,
        totalCacheCreationTokens: 0,
        totalCacheReadTokens: 0,
        contextWindowTokens: full.usage.contextWindowTokens,
        contextProseChars: full.usage.contextProseChars,
        contextToolResultChars: 123,
        model: 'claude-test',
        providerRateLimits: null,
      },
    });
    expect(tail.usage.contextProseChars).toBe(11);
    expect(tail.usage.contextToolResultChars).toBe(123);
  });
});
