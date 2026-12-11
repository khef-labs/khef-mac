import { describe, expect, it } from 'vitest';
import { KhefClient } from '../../mcp-server/src/clients/khef-client';
import { handleTool, tools } from '../../mcp-server/src/tools/sessions';

const CHUNK_ID = '00000000-0000-7000-8000-4c871bc9c789';

class FakeClient extends KhefClient {
  requestedChunkId: string | null = null;

  constructor() {
    super('http://unused');
  }

  override async getSessionChunkById(chunkId: string) {
    this.requestedChunkId = chunkId;
    return {
      chunk: {
        id: chunkId,
        session_id: 'session-1',
        chunk_index: 12,
        message_count: 1,
        content: 'Assistant: imported the artifact',
      },
      session: {
        id: 'session-1',
        nickname: 'teena',
        assistant: { handle: 'codex-cli', name: 'Codex CLI' },
        project: { handle: 'khef' },
      },
    };
  }
}

describe('get_session_chunk_by_id MCP tool', () => {
  it('publishes a required chunk_id argument and explains chunk semantics', () => {
    const tool = tools.find((candidate) => candidate.name === 'get_session_chunk_by_id');
    expect(tool).toBeDefined();
    expect(tool?.inputSchema.required).toEqual(['chunk_id']);
    expect(tool?.description).toMatch(/can contain more than one transcript message/i);
  });

  it('fetches and formats the chunk with parent-session context', async () => {
    const client = new FakeClient();
    const result = await handleTool(
      'get_session_chunk_by_id',
      { chunk_id: CHUNK_ID },
      client,
      {} as never
    );

    expect(client.requestedChunkId).toBe(CHUNK_ID);
    expect(result?.isError).not.toBe(true);
    const text = result?.content[0].text ?? '';
    expect(text).toContain(`# Session Chunk: ${CHUNK_ID}`);
    expect(text).toContain('Session: session-1 (teena)');
    expect(text).toContain('Project: khef | Assistant: codex-cli');
    expect(text).toContain('Assistant: imported the artifact');
  });
});
