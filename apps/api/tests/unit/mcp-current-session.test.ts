import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { KhefClient } from '../../mcp-server/src/clients/khef-client';
import { resolveCurrentSession, setMcpClientName } from '../../mcp-server/src/lib/current-session';
import { handleTool as handleLiveMessageTool } from '../../mcp-server/src/tools/live-messages';

type Session = {
  id: string;
  nickname: string;
  terminal_session_id?: string;
};

class FakeClient extends KhefClient {
  sessions: Session[] = [];
  ancestorSession: Session | null = null;
  sent: Array<{ to: string; from: string; content: string; nickname?: string }> = [];

  constructor() {
    super('http://unused');
  }

  override async getActiveSessionBySessionId(sessionId: string) {
    const session = this.sessions.find((candidate) => candidate.id === sessionId);
    if (!session) throw new Error('not registered');
    return { session };
  }

  override async getActiveSessionByPid() {
    return this.ancestorSession ? { session: this.ancestorSession } : null;
  }

  override async scanActiveSessions() {
    return { sessions: this.sessions };
  }

  override async sendLiveMessage(to: string, from: string, content: string, nickname?: string) {
    this.sent.push({ to, from, content, nickname });
    return { delivered: true, recipients: 1 };
  }
}

describe('resolveCurrentSession', () => {
  let client: FakeClient;

  beforeEach(() => {
    delete process.env.KHEF_SESSION_ID;
    delete process.env.KHEF_TERMINAL_SESSION_ID;
    delete process.env.ITERM_SESSION_ID;
    setMcpClientName(null);
    client = new FakeClient();
  });

  afterEach(() => {
    delete process.env.KHEF_SESSION_ID;
    delete process.env.KHEF_TERMINAL_SESSION_ID;
    delete process.env.ITERM_SESSION_ID;
    setMcpClientName(null);
  });

  it('uses a hook-injected caller session before process or terminal fallbacks', async () => {
    const darla = { id: 'darla-session', nickname: 'darla' };
    const stale = { id: 'stale-session', nickname: 'stale', terminal_session_id: 'stale-terminal' };
    client.sessions = [darla, stale];
    client.ancestorSession = stale;
    process.env.ITERM_SESSION_ID = 'w0t0p0:stale-terminal';

    await expect(resolveCurrentSession(client, darla.id)).resolves.toEqual({
      session: darla,
      source: 'caller_session_id',
    });
  });

  it('keeps KHEF_SESSION_ID stronger than a conflicting injected caller id', async () => {
    const claude = { id: 'claude-session', nickname: 'claude' };
    const injected = { id: 'injected-session', nickname: 'injected' };
    client.sessions = [claude, injected];
    process.env.KHEF_SESSION_ID = claude.id;

    await expect(resolveCurrentSession(client, injected.id)).resolves.toEqual({
      session: claude,
      source: 'KHEF_SESSION_ID',
    });
  });

  it('fails closed for Codex instead of reusing an inherited terminal GUID', async () => {
    client.sessions = [
      { id: 'other-session', nickname: 'other', terminal_session_id: 'shared-daemon-terminal' },
    ];
    process.env.ITERM_SESSION_ID = 'w0t0p0:shared-daemon-terminal';
    setMcpClientName('codex-mcp-client');

    await expect(resolveCurrentSession(client)).rejects.toThrow(/caller_session_id hook value was missing/);
  });

  it('prefers the calling process ancestry over a stale terminal GUID', async () => {
    const zelda = { id: 'zelda-session', nickname: 'zelda', terminal_session_id: 'zelda-terminal' };
    const biddy = { id: 'biddy-session', nickname: 'biddy', terminal_session_id: 'biddy-terminal' };
    client.sessions = [biddy, zelda];
    client.ancestorSession = zelda;
    process.env.ITERM_SESSION_ID = 'w0t0p0:biddy-terminal';

    await expect(resolveCurrentSession(client)).resolves.toEqual({
      session: zelda,
      source: 'ancestor_pid',
    });
  });

  it('uses a terminal GUID only when process ancestry cannot identify the caller', async () => {
    const zelda = { id: 'zelda-session', nickname: 'zelda', terminal_session_id: 'zelda-terminal' };
    client.sessions = [zelda];
    process.env.ITERM_SESSION_ID = 'w0t0p0:zelda-terminal';

    await expect(resolveCurrentSession(client)).resolves.toEqual({
      session: zelda,
      source: 'ITERM_SESSION_ID',
    });
  });

  it('fails closed when a terminal GUID matches multiple active sessions', async () => {
    client.sessions = [
      { id: 'zelda-session', nickname: 'zelda', terminal_session_id: 'shared-terminal' },
      { id: 'biddy-session', nickname: 'biddy', terminal_session_id: 'shared-terminal' },
    ];
    process.env.ITERM_SESSION_ID = 'w0t0p0:shared-terminal';

    await expect(resolveCurrentSession(client)).rejects.toThrow(
      /matches 2 active sessions and no ancestor PID identified the caller/
    );
  });

  it('attributes live messages to the process-resolved session', async () => {
    const zelda = { id: 'zelda-session', nickname: 'zelda', terminal_session_id: 'zelda-terminal' };
    const biddy = { id: 'biddy-session', nickname: 'biddy', terminal_session_id: 'biddy-terminal' };
    client.sessions = [biddy, zelda];
    client.ancestorSession = zelda;
    process.env.ITERM_SESSION_ID = 'w0t0p0:biddy-terminal';

    await handleLiveMessageTool('send_live_message', {
      to_session_id: 'twila-session',
      content: 'status?',
    }, client, {} as never);

    expect(client.sent).toEqual([{
      to: 'twila-session',
      from: 'zelda-session',
      content: 'status?',
      nickname: 'zelda',
    }]);
  });

  it('attributes live messages to the hook-injected caller', async () => {
    const darla = { id: 'darla-session', nickname: 'darla' };
    const stale = { id: 'stale-session', nickname: 'stale' };
    client.sessions = [darla, stale];
    client.ancestorSession = stale;

    await handleLiveMessageTool('send_live_message', {
      to_session_id: 'twila-session',
      content: 'status?',
      caller_session_id: darla.id,
    }, client, {} as never);

    expect(client.sent).toEqual([{
      to: 'twila-session',
      from: 'darla-session',
      content: 'status?',
      nickname: 'darla',
    }]);
  });

  it('rejects a nickname or partial UUID supplied as the sender identity', async () => {
    for (const fromSessionId of ['darla', '01a0c425-948e']) {
      const result = await handleLiveMessageTool('send_live_message', {
        to_session_id: 'twila-session',
        from_session_id: fromSessionId,
        content: 'status?',
      }, client, {} as never);

      expect(result?.isError).toBe(true);
      expect(result?.content[0].text).toMatch(/full session UUID/);
    }
    expect(client.sent).toEqual([]);
  });

  it('rejects an explicit sender UUID that conflicts with the trusted Codex caller', async () => {
    const result = await handleLiveMessageTool('send_live_message', {
      to_session_id: 'twila-session',
      from_session_id: '11111111-1111-1111-1111-111111111111',
      caller_session_id: '22222222-2222-2222-2222-222222222222',
      content: 'status?',
    }, client, {} as never);

    expect(result?.isError).toBe(true);
    expect(result?.content[0].text).toMatch(/does not match the calling Codex session UUID/);
    expect(client.sent).toEqual([]);
  });
});
