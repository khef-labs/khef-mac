import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { KhefClient } from '../../mcp-server/src/clients/khef-client';
import { handleTool, tools } from '../../mcp-server/src/tools/voice';

class FakeClient extends KhefClient {
  instances: Array<{ id: string; last_seen_at: string }> = [];
  currentSession: { id: string; nickname: string } | null = { id: 'session-nonah', nickname: 'nonah' };
  sent: Array<{ instanceId: string; content: string; sourceSessionId: string }> = [];
  requestedSessionIds: string[] = [];

  constructor() {
    super('http://unused');
  }

  override async getActiveSessionBySessionId(sessionId: string) {
    this.requestedSessionIds.push(sessionId);
    if (!this.currentSession) throw new Error('not registered');
    return { session: this.currentSession };
  }

  override async listVoiceInstances() {
    return { instances: this.instances };
  }

  override async sendVoiceReply(instanceId: string, content: string, sourceSessionId: string) {
    this.sent.push({ instanceId, content, sourceSessionId });
    return { reply: { id: 'reply-1', exchange_id: null, content } };
  }
}

describe('say_to_voice MCP tool', () => {
  let client: FakeClient;

  beforeEach(() => {
    process.env.KHEF_SESSION_ID = 'session-nonah';
    client = new FakeClient();
  });

  afterEach(() => {
    delete process.env.KHEF_SESSION_ID;
  });

  async function call(args: Record<string, unknown>) {
    return handleTool('say_to_voice', args, client, {} as never);
  }

  it('describes an explicitly user-invoked tool', () => {
    expect(tools[0].description).toMatch(/Roger explicitly asks/i);
    expect(tools[0].description).toMatch(/never.*autonomous notification/i);
  });

  it('auto-resolves one live instance and preserves the raw content', async () => {
    client.instances = [{ id: 'instance-1', last_seen_at: '2026-09-18T00:00:00.000Z' }];
    const content = '  **Read this** exactly.  ';

    const result = await call({ content });

    expect(result?.isError).not.toBe(true);
    expect(client.sent).toEqual([{
      instanceId: 'instance-1',
      content,
      sourceSessionId: 'session-nonah',
    }]);
  });

  it('attributes delivery to the hook-injected Codex caller', async () => {
    delete process.env.KHEF_SESSION_ID;
    client.currentSession = { id: 'session-darla', nickname: 'darla' };
    client.instances = [{ id: 'instance-1', last_seen_at: '2026-09-18T00:00:00.000Z' }];

    await call({ content: 'hello', caller_session_id: 'session-darla' });

    expect(client.requestedSessionIds).toEqual(['session-darla']);
    expect(client.sent[0].sourceSessionId).toBe('session-darla');
  });

  it('returns structured candidates instead of guessing among multiple instances', async () => {
    client.instances = [
      { id: 'newer', last_seen_at: '2026-09-18T00:00:02.000Z' },
      { id: 'older', last_seen_at: '2026-09-18T00:00:01.000Z' },
    ];

    const result = await call({ content: 'hello' });

    expect(result?.isError).toBe(true);
    expect(result?.structuredContent).toEqual({
      error: 'multiple_voice_instances',
      instances: client.instances,
    });
    expect(client.sent).toEqual([]);
  });

  it('reports that the app is not running when no instance is live', async () => {
    const result = await call({ content: 'hello' });
    expect(result?.isError).toBe(true);
    expect(result?.structuredContent).toEqual({ error: 'voice_app_not_running', instances: [] });
  });

  it('refuses an explicitly named instance that is not live', async () => {
    client.instances = [{ id: 'live-one', last_seen_at: '2026-09-18T00:00:00.000Z' }];
    const result = await call({ content: 'hello', instance_id: 'expired-one' });
    expect(result?.isError).toBe(true);
    expect(client.sent).toEqual([]);
  });

  it('fails clearly when the calling session cannot be resolved', async () => {
    client.currentSession = null;
    const result = await call({ content: 'hello' });
    expect(result?.isError).toBe(true);
    expect(result?.content[0].text).toMatch(/could not resolve the calling session/i);
    expect(client.sent).toEqual([]);
  });

  it('enforces non-empty and UTF-16 maximum content at runtime', async () => {
    client.instances = [{ id: 'instance-1', last_seen_at: '2026-09-18T00:00:00.000Z' }];
    expect((await call({ content: '   ' }))?.isError).toBe(true);
    // One emoji occupies two UTF-16 code units; String.length is the intended
    // contract rather than Unicode scalar or grapheme count.
    expect((await call({ content: '😀'.repeat(10_000) }))?.isError).not.toBe(true);
    expect((await call({ content: '😀'.repeat(10_001) }))?.isError).toBe(true);
    expect(client.sent).toHaveLength(1);
  });
});
