import { afterEach, describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { chunkMessages, detectCompactions, matchProject, parseCodexSession, readCodexSessionMeta } from '../../src/services/session-sync';

const TEMP_DIRS: string[] = [];

function writeJsonl(lines: unknown[]): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-session-sync-'));
  TEMP_DIRS.push(dir);
  const filePath = path.join(
    dir,
    'rollout-2026-05-01T20-26-22-00000000-0000-0000-0000-000000000000.jsonl'
  );
  fs.writeFileSync(filePath, lines.map((line) => JSON.stringify(line)).join('\n'), 'utf8');
  return filePath;
}

afterEach(() => {
  for (const dir of TEMP_DIRS.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('Codex session sync parsing', () => {
  for (const tail of [false, true]) {
    it(`keeps the fork identity instead of overwriting its parent during ${tail ? 'tail' : 'full'} parsing`, async () => {
      const childId = '00000000-0000-7000-8000-000000000001';
      const parentId = '00000000-0000-7000-8000-000000000002';
      const childMeta = {
        timestamp: '2026-12-05T16:55:12.000Z', type: 'session_meta',
        payload: { id: childId, cwd: '/tmp/child', timestamp: '2026-12-05T16:55:12.000Z' },
      };
      const filePath = writeJsonl([
        childMeta,
        { timestamp: '2026-12-05T16:55:12.000Z', type: 'session_meta',
          payload: { id: parentId, cwd: '/tmp/parent', timestamp: '2026-11-24T00:00:00.000Z' } },
        { timestamp: '2026-12-05T17:21:26.000Z', type: 'response_item',
          payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Fork work' }] } },
      ]);
      const registered = await readCodexSessionMeta(filePath);
      const parsed = await parseCodexSession(filePath, tail ? {
        startByte: Buffer.byteLength(JSON.stringify(childMeta) + '\n'),
        prior: {
          startedAt: new Date('2026-12-05T16:55:12.000Z'),
          messageCountBefore: 0, totalInputTokens: 0, totalOutputTokens: 0,
          totalCacheCreationTokens: 0, totalCacheReadTokens: 0, contextWindowTokens: 0,
          contextProseChars: 0, contextToolResultChars: 0, contextBaselineTokens: null,
          contextBaselineAt: null, contextBaselineSharedTokens: null, model: null,
          providerRateLimits: null,
        },
      } : {});

      expect(parsed.sessionId).toBe(registered?.sessionId);
      expect(parsed.sessionId).toBe(childId);
      expect(parsed.startedAt?.toISOString()).toBe('2026-12-05T16:55:12.000Z');
      if (!tail) expect(parsed.projectPath).toBe('/tmp/child');
      expect(parsed.endedAt?.toISOString()).toBe('2026-12-05T17:21:26.000Z');
      expect(parsed.messages.map(message => message.content)).toEqual(['Fork work']);
    });
  }

  it('records top-level compacted events used by current Codex rollouts', async () => {
    const filePath = writeJsonl([
      { type: 'session_meta', payload: { id: '00000000-0000-7000-8000-c50780fce854', cwd: '/tmp' } },
      { timestamp: '2026-10-13T00:38:36.000Z', type: 'response_item', payload: {
        type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Before compaction' }],
      } },
      { timestamp: '2026-10-13T00:38:37.436Z', type: 'compacted', payload: {
        message: '', replacement_history: [{ type: 'compaction', encrypted_content: 'ciphertext' }],
      } },
      { timestamp: '2026-10-13T00:38:38.000Z', type: 'response_item', payload: {
        type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'After compaction' }],
      } },
    ]);

    const parsed = await parseCodexSession(filePath);
    const events = detectCompactions(chunkMessages(parsed.messages));

    expect(parsed.messages.map((message) => message.content)).toContain(
      '[Tool: context_compaction] Codex stored this compaction summary as encrypted_content; Khef cannot decrypt it.'
    );
    expect(events).toEqual([expect.objectContaining({
      kind: 'context_compaction',
      eventAt: new Date('2026-10-13T00:38:37.436Z'),
      content: 'Assistant: [Tool: context_compaction] Codex stored this compaction summary as encrypted_content; Khef cannot decrypt it.',
    })]);
  });

  it('keeps two nearby compacted events in distinct chunks', async () => {
    const filePath = writeJsonl([
      { type: 'session_meta', payload: { id: '00000000-0000-7000-8000-c50780fce854', cwd: '/tmp' } },
      { timestamp: '2026-10-13T00:38:37.436Z', type: 'compacted', payload: {
        message: '', replacement_history: [{ type: 'compaction', encrypted_content: 'first' }],
      } },
      { timestamp: '2026-10-13T00:38:38.436Z', type: 'compacted', payload: {
        message: '', replacement_history: [{ type: 'compaction', encrypted_content: 'second' }],
      } },
    ]);
    const parsed = await parseCodexSession(filePath);
    const chunks = chunkMessages(parsed.messages);
    const events = detectCompactions(chunks);
    expect(events).toHaveLength(2);
    expect(events.map(event => event.eventAt?.toISOString())).toEqual([
      '2026-10-13T00:38:37.436Z', '2026-10-13T00:38:38.436Z',
    ]);
    expect(new Set(events.map(event => event.chunkIndex)).size).toBe(2);
  });

  it('parses modern response_item Codex JSONL records', async () => {
    const filePath = writeJsonl([
      {
        timestamp: '2026-05-02T01:27:37.903Z',
        type: 'session_meta',
        payload: {
          id: '00000000-0000-7000-8000-c50780fce854',
          timestamp: '2026-05-02T01:26:22.968Z',
          cwd: '/Users/example/projects/example-org/example-project',
          originator: 'codex-tui',
          cli_version: '0.125.0',
        },
      },
      {
        timestamp: '2026-05-02T01:27:38.000Z',
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'developer',
          content: [{ type: 'input_text', text: 'do not index developer setup' }],
        },
      },
      {
        timestamp: '2026-05-02T01:27:39.000Z',
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'user',
          content: [{ type: 'input_text', text: 'Please inspect Codex sync.' }],
        },
      },
      {
        timestamp: '2026-05-02T01:27:40.000Z',
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'assistant',
          content: [{ type: 'output_text', text: 'I will inspect the session file.' }],
        },
      },
      {
        timestamp: '2026-05-02T01:27:41.000Z',
        type: 'response_item',
        payload: {
          type: 'function_call',
          name: 'exec_command',
          call_id: 'call_exec',
          arguments: '{"cmd":"rg codex"}',
        },
      },
      {
        timestamp: '2026-05-02T01:27:42.000Z',
        type: 'response_item',
        payload: {
          type: 'function_call',
          name: 'check_live_messages',
          call_id: 'call_messages',
          arguments: '{"session_id":"00000000-0000-7000-8000-c50780fce854"}',
        },
      },
      {
        timestamp: '2026-05-02T01:27:43.000Z',
        type: 'response_item',
        payload: {
          type: 'function_call_output',
          call_id: 'call_exec',
          output: 'large shell output should not be chunked',
        },
      },
      {
        timestamp: '2026-05-02T01:27:44.000Z',
        type: 'response_item',
        payload: {
          type: 'function_call_output',
          call_id: 'call_messages',
          output: 'live inbox content',
        },
      },
      {
        timestamp: '2026-05-02T01:27:45.000Z',
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'user',
          content: [{ type: 'compaction', encrypted_content: 'ciphertext' }],
        },
      },
      {
        timestamp: '2026-05-02T01:27:46.000Z',
        type: 'event_msg',
        payload: {
          type: 'context_compacted',
        },
      },
      {
        timestamp: '2026-05-02T01:27:46.500Z',
        type: 'turn_context',
        payload: { model: 'gpt-5.3-codex' },
      },
      {
        timestamp: '2026-05-02T01:27:47.000Z',
        type: 'event_msg',
        payload: {
          type: 'token_count',
          info: {
            total_token_usage: {
              input_tokens: 1000,
              cached_input_tokens: 400,
              cache_write_input_tokens: 20,
              output_tokens: 75,
              reasoning_output_tokens: 20,
              total_tokens: 1075,
            },
            last_token_usage: {
              input_tokens: 250,
              cached_input_tokens: 100,
              cache_write_input_tokens: 5,
              output_tokens: 50,
              reasoning_output_tokens: 10,
              total_tokens: 300,
            },
            model_context_window: 258400,
          },
          rate_limits: {
            primary: { used_percent: 42.5, window_minutes: 10080, resets_at: 1777777777 },
            secondary: null,
            plan_type: 'plus',
          },
        },
      },
    ]);

    const parsed = await parseCodexSession(filePath);

    expect(parsed.sessionId).toBe('00000000-0000-7000-8000-c50780fce854');
    expect(parsed.name).toBe('rollout');
    expect(parsed.projectPath).toBe('/Users/example/projects/example-org/example-project');
    expect(parsed.startedAt?.toISOString()).toBe('2026-05-02T01:26:22.968Z');
    expect(parsed.endedAt?.toISOString()).toBe('2026-05-02T01:27:47.000Z');
    expect(parsed.messages.map((m) => m.content)).toEqual([
      'Please inspect Codex sync.',
      'I will inspect the session file.',
      '[Tool: exec_command] {"cmd":"rg codex"}',
      '[Tool: check_live_messages] {"session_id":"00000000-0000-7000-8000-c50780fce854"}',
      '[Tool Result: check_live_messages] live inbox content',
      '[Tool: context_compaction] Codex stored this compaction summary as encrypted_content; Khef cannot decrypt it.',
      '[Tool: context_compaction] Codex reported that context compaction completed.',
    ]);
    expect(parsed.usage.model).toBe('gpt-5.3-codex');
    expect(parsed.usage.totalInputTokens).toBe(580);
    expect(parsed.usage.totalCacheReadTokens).toBe(400);
    expect(parsed.usage.totalCacheCreationTokens).toBe(20);
    expect(parsed.usage.totalOutputTokens).toBe(75);
    expect(parsed.usage.contextWindowTokens).toBe(250);
    expect(parsed.usage.buckets).toEqual([
      expect.objectContaining({
        model: 'gpt-5.3-codex',
        inputTokens: 145,
        cacheReadTokens: 100,
        cacheCreationTokens: 5,
        outputTokens: 50,
      }),
    ]);
    expect(parsed.usage.providerRateLimits).toMatchObject({
      primary: { used_percent: 42.5, window_minutes: 10080 },
      plan_type: 'plus',
    });
    expect(parsed.usage.providerRateLimitsAt?.toISOString()).toBe('2026-05-02T01:27:47.000Z');
  });

  it('captures provider rate limits below the tail usage watermark', async () => {
    const filePath = writeJsonl([
      { type: 'session_meta', payload: { id: '00000000-0000-7000-8000-c50780fce854', timestamp: '2026-05-02T01:26:22.968Z', cwd: '/tmp', model: 'gpt-5.3-codex' } },
      {
        type: 'event_msg',
        timestamp: '2026-05-02T01:27:47.000Z',
        payload: {
          type: 'token_count',
          info: { total_token_usage: { input_tokens: 10, output_tokens: 5 }, last_token_usage: { input_tokens: 10, output_tokens: 5 } },
          rate_limits: { primary: { used_percent: 42.5, window_minutes: 10080, resets_at: 1777777777 }, plan_type: 'plus' },
        },
      },
    ]);

    // usageFromByte past every record: token totals must not accrue (they are
    // cumulative and already stored), but rate_limits is a last-value-wins
    // snapshot and must still be read, or a session synced before the column
    // existed could never backfill its quota.
    const size = fs.statSync(filePath).size;
    const parsed = await parseCodexSession(filePath, { usageFromByte: size });

    expect(parsed.usage.totalInputTokens).toBe(0);
    expect(parsed.usage.providerRateLimits).toMatchObject({
      primary: { used_percent: 42.5, window_minutes: 10080 },
      plan_type: 'plus',
    });
  });

  it('matches Codex sessions to projects using session cwd', () => {
    const projectMap = new Map<string, string>([
      ['/Users/example/projects/example-org/example-project'.replace(/\//g, '-'), 'project-id'],
    ]);

    expect(
      matchProject(
        '/Users/example/.codex/sessions/2026/05/01/rollout-2026.jsonl',
        projectMap,
        '/Users/example/projects/example-org/example-project'
      )
    ).toBe('project-id');
  });
});

describe('readCodexSessionMeta', () => {
  it('returns sessionId, cwd, and startedAt from session_meta without parsing the whole file', async () => {
    const filePath = writeJsonl([
      {
        timestamp: '2026-05-02T01:27:37.903Z',
        type: 'session_meta',
        payload: {
          id: '00000000-0000-7000-8000-c50780fce854',
          timestamp: '2026-05-02T01:26:22.968Z',
          cwd: '/Users/example/projects/example-org/example-project',
        },
      },
      // Trailing transcript content the reader should skip past.
      {
        timestamp: '2026-05-02T01:27:39.000Z',
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'user',
          content: [{ type: 'input_text', text: 'should not affect metadata' }],
        },
      },
    ]);

    const meta = await readCodexSessionMeta(filePath);

    expect(meta).not.toBeNull();
    expect(meta!.sessionId).toBe('00000000-0000-7000-8000-c50780fce854');
    expect(meta!.cwd).toBe('/Users/example/projects/example-org/example-project');
    expect(meta!.startedAt?.toISOString()).toBe('2026-05-02T01:26:22.968Z');
    expect(meta!.filePath).toBe(filePath);
    expect(meta!.mtime).toBeInstanceOf(Date);
  });

  it('returns null when no session_meta is present in the head window', async () => {
    const filePath = writeJsonl([
      { timestamp: '2026-05-02T01:27:39.000Z', type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hi' }] } },
    ]);

    expect(await readCodexSessionMeta(filePath, { maxLines: 5 })).toBeNull();
  });

  it('skips malformed JSON lines while scanning for session_meta', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-meta-malformed-'));
    TEMP_DIRS.push(dir);
    const filePath = path.join(dir, 'rollout-2026-05-01T20-26-22-00000000-0000-7000-8000-c50780fce854.jsonl');
    const lines = [
      'not-json-at-all',
      JSON.stringify({
        type: 'session_meta',
        payload: {
          id: '00000000-0000-7000-8000-c50780fce854',
          cwd: '/Users/example/projects/example-org/example-project',
          timestamp: '2026-05-02T01:26:22.968Z',
        },
      }),
    ];
    fs.writeFileSync(filePath, lines.join('\n'), 'utf8');

    const meta = await readCodexSessionMeta(filePath);
    expect(meta?.sessionId).toBe('00000000-0000-7000-8000-c50780fce854');
  });
});
