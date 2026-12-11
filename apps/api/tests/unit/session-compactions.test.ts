import { describe, it, expect } from 'vitest';
import { detectCompactions, chunkMessages } from '../../src/services/session-sync';
import { ARTIFACT_CONTINUATION } from '../fixtures/claude-artifact-continuation';

describe('detectCompactions', () => {
  it.each([ARTIFACT_CONTINUATION, ARTIFACT_CONTINUATION.replace(/\n/g, '\r\n')])('recognizes artifact-prefixed continuation markers and preserves their timestamp', content => {
    const timestamp = new Date('2026-11-18T14:00:00Z');
    const chunks = chunkMessages([
      {role:'user',content:'Earlier work'},
      {role:'user',content,timestamp},
      {role:'assistant',content:'Resuming'},
    ]);
    expect(chunks).toHaveLength(2);
    expect(detectCompactions(chunks)).toEqual([
      {chunkIndex:1,kind:'continuation',content:`User: ${content}`,eventAt:timestamp},
    ]);
  });

  it.each([
    `Here is a quoted prompt:\n${ARTIFACT_CONTINUATION}`,
    `\`\`\`\n${ARTIFACT_CONTINUATION}\n\`\`\``,
    '<artifact-content-authored-by-others/>\nAn unrelated notice\n\nThis session is being continued',
  ])('ignores quoted prompts and unrelated artifact notices', content => {
    expect(detectCompactions(chunkMessages([{role:'user',content}]))).toEqual([]);
  });
  it('detects a Claude /compact continuation chunk', () => {
    const result = detectCompactions([
      { chunkIndex: 0, content: 'User: This session is being continued from a previous conversation...', messageCount: 1 },
    ]);
    expect(result).toEqual([
      { chunkIndex: 0, kind: 'continuation', content: 'User: This session is being continued from a previous conversation...' },
    ]);
  });

  it('detects a Codex context_compaction marker at a message boundary', () => {
    const content = 'Assistant: did stuff\n\nAssistant: [Tool: context_compaction] summary here';
    const result = detectCompactions([
      { chunkIndex: 2, content, messageCount: 2 },
    ]);
    expect(result).toEqual([
      { chunkIndex: 2, kind: 'context_compaction', content },
    ]);
  });

  it('ignores chunks that merely quote the context_compaction marker mid-message', () => {
    // A conversation discussing the detection SQL contains the literal marker
    // text but not as a message line — must not be tagged a compaction.
    expect(detectCompactions([
      {
        chunkIndex: 3,
        content: "Assistant: derived on the fly from `content LIKE '%[Tool: context_compaction]%'`",
        messageCount: 1,
      },
    ])).toEqual([]);
  });

  it('ignores ordinary chunks', () => {
    expect(detectCompactions([
      { chunkIndex: 0, content: 'User: hello\n\nAssistant: hi there', messageCount: 2 },
    ])).toEqual([]);
  });

  it('only matches the continuation phrase at the start of the chunk', () => {
    // The phrase appears mid-chunk, not as the leading message — not a compaction.
    expect(detectCompactions([
      { chunkIndex: 1, content: 'Assistant: This session is being continued is a phrase we discussed', messageCount: 1 },
    ])).toEqual([]);
  });

  it('returns one entry per matching chunk, preserving order', () => {
    const result = detectCompactions([
      { chunkIndex: 0, content: 'User: This session is being continued...', messageCount: 1 },
      { chunkIndex: 1, content: 'User: normal turn', messageCount: 1 },
      { chunkIndex: 2, content: 'Assistant: [Tool: context_compaction] done', messageCount: 1 },
    ]);
    expect(result.map(c => c.chunkIndex)).toEqual([0, 2]);
    expect(result.map(c => c.kind)).toEqual(['continuation', 'context_compaction']);
  });

  it('carries the chunk markerTimestamp through as eventAt', () => {
    const ts = new Date('2026-05-14T23:22:16.254Z');
    const result = detectCompactions([
      { chunkIndex: 0, content: 'User: This session is being continued...', messageCount: 1, markerTimestamp: ts },
    ]);
    expect(result).toHaveLength(1);
    expect(result[0].eventAt).toEqual(ts);
  });

  it('leaves eventAt undefined when the chunk has no markerTimestamp', () => {
    const result = detectCompactions([
      { chunkIndex: 2, content: 'Assistant: [Tool: context_compaction] done', messageCount: 1 },
    ]);
    expect(result).toHaveLength(1);
    expect(result[0].eventAt).toBeUndefined();
  });
});

describe('chunkMessages marker timestamp capture', () => {
  const ts = (s: string) => new Date(s);

  it('captures the continuation message timestamp on its chunk', () => {
    const chunks = chunkMessages([
      { role: 'user', content: 'This session is being continued from a previous conversation', timestamp: ts('2026-05-14T23:22:16.254Z') },
      { role: 'assistant', content: 'Resuming work.', timestamp: ts('2026-05-14T23:22:18.000Z') },
    ]);
    expect(chunks).toHaveLength(1);
    expect(chunks[0].markerTimestamp).toEqual(ts('2026-05-14T23:22:16.254Z'));

    // End-to-end: detectCompactions surfaces it as the real /compact time.
    const detected = detectCompactions(chunks);
    expect(detected).toHaveLength(1);
    expect(detected[0].kind).toBe('continuation');
    expect(detected[0].eventAt).toEqual(ts('2026-05-14T23:22:16.254Z'));
  });

  it('leaves markerTimestamp undefined for an ordinary chunk', () => {
    const chunks = chunkMessages([
      { role: 'user', content: 'hello', timestamp: ts('2026-05-14T00:00:00.000Z') },
      { role: 'assistant', content: 'hi', timestamp: ts('2026-05-14T00:00:01.000Z') },
    ]);
    expect(chunks).toHaveLength(1);
    expect(chunks[0].markerTimestamp).toBeUndefined();
  });

  it('captures the marker timestamp even when the message carries no usable timestamp as undefined', () => {
    const chunks = chunkMessages([
      { role: 'user', content: 'This session is being continued from a previous conversation', timestamp: undefined },
    ]);
    expect(chunks).toHaveLength(1);
    // No timestamp on the message → no markerTimestamp → event_at stays NULL.
    expect(chunks[0].markerTimestamp).toBeUndefined();
  });

    it('preserves both events and timestamps when consecutive compactions are tiny', () => {
      // Compactions must not merge: storage associates one event with each chunk.
    const chunks = chunkMessages([
      { role: 'user', content: 'This session is being continued (one)', timestamp: ts('2026-05-14T01:00:00.000Z') },
      { role: 'assistant', content: '[Tool: context_compaction] (two)', timestamp: ts('2026-05-14T02:00:00.000Z') },
    ]);
      expect(chunks).toHaveLength(2);
      expect(detectCompactions(chunks)).toEqual([
        {
          chunkIndex: 0,
          kind: 'continuation',
          content: 'User: This session is being continued (one)',
          eventAt: ts('2026-05-14T01:00:00.000Z'),
        },
        {
          chunkIndex: 1,
          kind: 'context_compaction',
          content: 'Assistant: [Tool: context_compaction] (two)',
          eventAt: ts('2026-05-14T02:00:00.000Z'),
        },
      ]);
  });
});
