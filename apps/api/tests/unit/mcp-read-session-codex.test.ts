import { describe, expect, it } from 'vitest';
import { KhefClient } from '../../mcp-server/src/clients/khef-client';
import { formatReadSession } from '../../mcp-server/src/formatters/sessions';
import { handleTool } from '../../mcp-server/src/tools/sessions';

const SESSION_ID = '00000000-0000-7000-8000-c76a346d547e';
const LONG_ASSISTANT_TURN = `Here is the latest turn. ${'detail '.repeat(100)}Complete ending.`;

class FakeClient extends KhefClient {
  requestedTail: number | undefined;

  constructor() {
    super('http://unused');
  }

  override async getSyncedSession() {
    return {
      session: {
        id: SESSION_ID,
        assistant: { handle: 'codex-cli' },
        file_path: `/tmp/rollout-${SESSION_ID}.jsonl`,
      },
    };
  }

  override async readSyncedSessionTranscript(_sessionId: string, options: { tail?: number } = {}) {
    this.requestedTail = options.tail;
    return {
      session: {
        id: SESSION_ID,
        size: 512,
        entry_count: 4,
        entries: [
          { type: 'event_msg', timestamp: '2026-09-23T12:00:00Z', payload: { type: 'token_count' } },
          {
            type: 'response_item',
            timestamp: '2026-09-23T12:00:01Z',
            payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Read the latest turn' }] },
          },
          {
            type: 'response_item',
            timestamp: '2026-09-23T12:00:02Z',
            payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: LONG_ASSISTANT_TURN }] },
          },
        ],
      },
      pagination: { total_count: 4, limit: 3, offset: 1, has_more: false },
    };
  }

  override async readSession(): Promise<never> {
    throw new Error('Claude-style session reader should not be used for Codex');
  }
}

describe('read_session MCP tool for Codex', () => {
  it('uses the synced transcript path, forwards tail, and renders Codex messages', async () => {
    const client = new FakeClient();
    const result = await handleTool(
      'read_session',
      { session_id: SESSION_ID, tail: 3 },
      client,
      {} as never
    );

    expect(client.requestedTail).toBe(3);
    expect(result?.isError).not.toBe(true);
    const text = result?.content[0].text ?? '';
    expect(text).toContain('--- [3] USER (12:00:01) ---');
    expect(text).toContain('Read the latest turn');
    expect(text).toContain('--- [4] ASSISTANT (12:00:02) ---');
    expect(text).toContain(LONG_ASSISTANT_TURN);
    expect(text).not.toContain('EVENT_MSG');
  });

  it('supports opting into compact turn previews with full=false', async () => {
    const result = await handleTool(
      'read_session',
      { session_id: SESSION_ID, tail: 3, full: false },
      new FakeClient(),
      {} as never
    );

    const text = result?.content[0].text ?? '';
    expect(text).toContain('Here is the latest turn.');
    expect(text).not.toContain('Complete ending.');
  });
});

describe('read_session full turn formatting for Claude', () => {
  const longClaudeTurn = `Claude response. ${'detail '.repeat(100)}Complete ending.`;
  const transcript = {
    session: {
      id: SESSION_ID,
      entries: [{
        type: 'assistant',
        message: { content: [{ type: 'text', text: longClaudeTurn }] },
      }],
    },
    pagination: { offset: 0 },
  };

  it('returns complete Claude turns by default', () => {
    expect(formatReadSession(transcript)).toContain(longClaudeTurn);
  });

  it('keeps the compact Claude preview available with full=false', () => {
    const text = formatReadSession(transcript, { full: false });
    expect(text).toContain('Claude response.');
    expect(text).not.toContain('Complete ending.');
  });
});
