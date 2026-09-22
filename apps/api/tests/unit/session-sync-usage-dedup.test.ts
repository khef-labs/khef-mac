import { afterEach, describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { parseClaudeSession } from '../../src/services/session-sync';

const TEMP_DIRS: string[] = [];

/**
 * Claude Code writes one API response as several assistant entries — a
 * thinking/text block, then each tool_use — and every entry repeats the SAME
 * `message.usage`. These fixtures reproduce that shape.
 */
function assistantEntry(
  id: string,
  timestamp: string,
  block: Record<string, unknown>,
  usage: Record<string, number>,
): Record<string, unknown> {
  return {
    type: 'assistant',
    timestamp,
    message: {
      id,
      model: 'claude-opus-5',
      content: [block],
      usage,
    },
  };
}

function writeJsonl(lines: unknown[]): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-usage-dedup-'));
  TEMP_DIRS.push(dir);
  const filePath = path.join(dir, '00000000-0000-0000-0000-000000000000.jsonl');
  fs.writeFileSync(filePath, lines.map((line) => JSON.stringify(line)).join('\n') + '\n', 'utf8');
  return filePath;
}

afterEach(() => {
  for (const dir of TEMP_DIRS.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

const USAGE = {
  input_tokens: 10,
  output_tokens: 20,
  cache_read_input_tokens: 1_000,
  cache_creation_input_tokens: 100,
};

describe('Claude usage dedup by message.id', () => {
  it('accrues one response split across several entries exactly once', async () => {
    const filePath = writeJsonl([
      assistantEntry('msg_A', '2026-08-25T12:00:00.000Z', { type: 'text', text: 'working on it' }, USAGE),
      assistantEntry('msg_A', '2026-08-25T12:00:01.000Z', { type: 'tool_use', id: 't1', name: 'Bash', input: {} }, USAGE),
      assistantEntry('msg_A', '2026-08-25T12:00:02.000Z', { type: 'tool_use', id: 't2', name: 'Read', input: {} }, USAGE),
    ]);

    const parsed = await parseClaudeSession(filePath, { usageTimezone: 'UTC' });

    // Counted once, not three times.
    expect(parsed.usage.totalInputTokens).toBe(10);
    expect(parsed.usage.totalOutputTokens).toBe(20);
    expect(parsed.usage.totalCacheReadTokens).toBe(1_000);
    expect(parsed.usage.totalCacheCreationTokens).toBe(100);

    const buckets = parsed.usage.buckets ?? [];
    expect(buckets).toHaveLength(1);
    expect(buckets[0]).toMatchObject({ cacheReadTokens: 1_000, turnCount: 1 });
  });

  it('still accrues distinct responses separately', async () => {
    const filePath = writeJsonl([
      assistantEntry('msg_A', '2026-08-25T12:00:00.000Z', { type: 'text', text: 'first' }, USAGE),
      assistantEntry('msg_A', '2026-08-25T12:00:01.000Z', { type: 'tool_use', id: 't1', name: 'Bash', input: {} }, USAGE),
      assistantEntry('msg_B', '2026-08-25T12:05:00.000Z', { type: 'text', text: 'second' }, USAGE),
    ]);

    const parsed = await parseClaudeSession(filePath, { usageTimezone: 'UTC' });

    expect(parsed.usage.totalCacheReadTokens).toBe(2_000);
    expect(parsed.usage.totalOutputTokens).toBe(40);
  });

  it('keeps the content of repeated entries in the transcript', async () => {
    const filePath = writeJsonl([
      assistantEntry('msg_A', '2026-08-25T12:00:00.000Z', { type: 'text', text: 'visible text' }, USAGE),
      assistantEntry('msg_A', '2026-08-25T12:00:01.000Z', { type: 'tool_use', id: 't1', name: 'Bash', input: {} }, USAGE),
    ]);

    const parsed = await parseClaudeSession(filePath, { usageTimezone: 'UTC' });

    // Dedup must only suppress the usage accrual — the entries are still real
    // transcript content and both must survive.
    expect(parsed.messages).toHaveLength(2);
    expect(parsed.messages[0].content).toContain('visible text');
    expect(parsed.messages[1].content).toContain('Bash');
  });

  it('falls back to per-entry accrual when a message carries no id', async () => {
    const noId = (timestamp: string) => ({
      type: 'assistant',
      timestamp,
      message: { model: 'claude-opus-5', content: [{ type: 'text', text: 'legacy' }], usage: USAGE },
    });
    const filePath = writeJsonl([noId('2026-08-25T12:00:00.000Z'), noId('2026-08-25T12:00:01.000Z')]);

    const parsed = await parseClaudeSession(filePath, { usageTimezone: 'UTC' });

    // Dropping id-less turns would silently under-count instead of over-count.
    expect(parsed.usage.totalCacheReadTokens).toBe(2_000);
  });

  it('does not re-accrue a split response that straddles the tail watermark', async () => {
    const lines = [
      assistantEntry('msg_A', '2026-08-25T12:00:00.000Z', { type: 'text', text: 'first half' }, USAGE),
      assistantEntry('msg_A', '2026-08-25T12:00:01.000Z', { type: 'tool_use', id: 't1', name: 'Bash', input: {} }, USAGE),
    ];
    const filePath = writeJsonl(lines);

    // Simulate a prior sync that ended between the two entries: the tail re-reads
    // from byte 0 but only accrues past the watermark. The first entry's id must
    // still be collected so the second is recognized as a repeat.
    const firstLineBytes = Buffer.byteLength(JSON.stringify(lines[0]) + '\n', 'utf8');
    const parsed = await parseClaudeSession(filePath, {
      usageTimezone: 'UTC',
      usageFromByte: firstLineBytes,
    });

    expect(parsed.usage.totalCacheReadTokens).toBe(0);
    expect(parsed.usage.totalOutputTokens).toBe(0);
  });
});
