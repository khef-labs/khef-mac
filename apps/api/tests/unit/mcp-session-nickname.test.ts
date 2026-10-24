import { describe, expect, it, vi } from 'vitest';
import { handleTool } from '../../mcp-server/src/tools/active-sessions';
import { formatCurrentSession } from '../../mcp-server/src/formatters/active-sessions';

describe('get_nickname', () => {
  it('reports the active named identity even when the session nickname is stale', async () => {
    const client = {
      getActiveSessionBySessionId: vi.fn().mockResolvedValue({ session: { id: 'session-1', nickname: 'original' } }),
      getSessionIdentityBySession: vi.fn().mockResolvedValue({
        identity: { name: 'minni', current_session_id: 'session-1' },
      }),
    };

    const result = await handleTool('get_nickname', { session_id: 'session-1' }, client as any, {} as any);

    expect(result?.content[0]).toEqual({ type: 'text', text: 'Your nickname is **minni**' });
  });

  it('keeps the assigned nickname for a former holder', async () => {
    const client = {
      getActiveSessionBySessionId: vi.fn().mockResolvedValue({ session: { id: 'session-1', nickname: 'minni~1' } }),
      getSessionIdentityBySession: vi.fn().mockResolvedValue({
        identity: { name: 'minni', current_session_id: 'session-2' },
      }),
    };

    const result = await handleTool('get_nickname', { session_id: 'session-1' }, client as any, {} as any);

    expect(result?.content[0]).toEqual({ type: 'text', text: 'Your nickname is **minni~1**' });
  });
});

it('exposes the registered terminal ID for the badge handoff', () => {
  const output = formatCurrentSession({ session: {
    id: 'session-1',
    nickname: 'minni',
    status: 'active',
    terminal_session_id: 'terminal-guid-1',
  } });

  expect(output).toContain('Terminal ID: terminal-guid-1');
});
