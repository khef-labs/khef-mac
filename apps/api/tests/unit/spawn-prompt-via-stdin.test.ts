import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { EventEmitter } from 'events';
import { PassThrough } from 'stream';

// Mock only child_process.spawn — keep the rest of the module (execFile,
// exec, etc.) intact since other transitively-imported services depend on
// them.
vi.mock('child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('child_process')>();
  return {
    ...actual,
    spawn: vi.fn(),
  };
});

import { spawn } from 'child_process';
import { runClaude, runCodex } from '../../src/services/kdag-executor';
import { getCodexBin } from '../../src/services/pty-runtime';

/**
 * Build a fake ChildProcess that the runners can read stdout/stderr from
 * and write the prompt to via stdin. The test resolves the runner promise
 * by emitting 'close' with exit code 0 after a tick.
 */
function makeFakeChild() {
  const child = new EventEmitter() as any;
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.stdin = new PassThrough();
  child.kill = vi.fn();
  child.killed = false;
  // Capture every write that lands on stdin so the test can assert what the
  // runner piped in. (PassThrough buffers; reading it would race the writer.)
  const stdinChunks: string[] = [];
  const originalWrite = child.stdin.write.bind(child.stdin);
  child.stdin.write = (chunk: any, ...rest: any[]) => {
    stdinChunks.push(typeof chunk === 'string' ? chunk : chunk.toString());
    return originalWrite(chunk, ...rest);
  };
  return { child, stdinChunks };
}

describe('runClaude / runCodex avoid E2BIG by piping the prompt via stdin', () => {
  beforeEach(() => {
    vi.mocked(spawn).mockReset();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('runClaude does not pass the prompt as a positional argv element', async () => {
    const { child, stdinChunks } = makeFakeChild();
    vi.mocked(spawn).mockReturnValue(child);

    // ~500KB prompt — the kind of payload that triggered E2BIG on the
    // auto-consolidate path for a session with 16+ snapshots.
    const bigPrompt = 'x'.repeat(500_000);

    const runPromise = runClaude({
      promptText: bigPrompt,
      model: 'claude-sonnet-4-6',
      outputFormat: 'text',
    });

    // Emit close on the next tick so the promise resolves.
    setImmediate(() => child.emit('close', 0));
    await runPromise;

    expect(spawn).toHaveBeenCalledTimes(1);
    const [command, argv, options] = vi.mocked(spawn).mock.calls[0];
    expect(command).toBe('claude');
    expect(Array.isArray(argv)).toBe(true);
    expect(options?.env).toMatchObject({ KHEF_KDAG: '1' });

    // The prompt body must NEVER appear in argv. Even a partial match would
    // mean we regressed to passing the prompt through the spawn argument
    // vector, which is the exact thing that overflowed ARG_MAX.
    for (const arg of argv as string[]) {
      expect(arg.includes(bigPrompt.slice(0, 100))).toBe(false);
    }

    // Required argv shape for stdin-prompt mode.
    expect(argv).toContain('-p');
    expect(argv).toContain('--input-format');
    expect(argv).toContain('text');
    expect(argv).toContain('--disable-slash-commands');

    // Default context is minimal: no settings files (so no CLAUDE.md trees or
    // hooks), no MCP servers, no built-in tools. This is what keeps the fixed
    // per-call context at ~5k tokens instead of ~69k.
    const a = argv as string[];
    expect(a[a.indexOf('--setting-sources') + 1]).toBe('');
    expect(a).toContain('--strict-mcp-config');
    expect(a[a.indexOf('--tools') + 1]).toBe('');
    expect(a).not.toContain('--allowedTools');
    expect(a).not.toContain('--mcp-config');

    // Prompt body must have been written to stdin.
    expect(stdinChunks.join('')).toBe(bigPrompt);
  });

  it('runCodex passes "-" sentinel instead of the prompt as a positional argv element', async () => {
    const { child, stdinChunks } = makeFakeChild();
    vi.mocked(spawn).mockReturnValue(child);

    const bigPrompt = 'y'.repeat(500_000);

    const runPromise = runCodex({
      promptText: bigPrompt,
      model: 'gpt-5-codex',
    });

    setImmediate(() => child.emit('close', 0));
    await runPromise;

    expect(spawn).toHaveBeenCalledTimes(1);
    const [command, argv, options] = vi.mocked(spawn).mock.calls[0];
    expect(command).toBe(getCodexBin() ?? 'codex');
    expect(Array.isArray(argv)).toBe(true);
    expect(options?.env).toMatchObject({ KHEF_KDAG: '1' });

    // Prompt body must NEVER appear in argv.
    for (const arg of argv as string[]) {
      expect(arg.includes(bigPrompt.slice(0, 100))).toBe(false);
    }

    // The last positional element must be the '-' stdin sentinel so codex
    // reads instructions from stdin (per `codex exec --help`).
    expect((argv as string[])[(argv as string[]).length - 1]).toBe('-');

    expect(stdinChunks.join('')).toBe(bigPrompt);
  });

  it('runCodex uses a configured binary outside the API PATH', async () => {
    const { child } = makeFakeChild();
    vi.mocked(spawn).mockReturnValue(child);
    const original = process.env.CODEX_BIN;
    process.env.CODEX_BIN = '/bin/echo';
    try {
      const runPromise = runCodex({ promptText: 'tiny prompt' });
      setImmediate(() => child.emit('close', 0));
      await runPromise;
      expect(vi.mocked(spawn).mock.calls[0][0]).toBe('/bin/echo');
    } finally {
      if (original === undefined) delete process.env.CODEX_BIN;
      else process.env.CODEX_BIN = original;
    }
  });

  it('runCodex sets a non-empty instructions override (empty trips OpenAI 400)', async () => {
    const { child } = makeFakeChild();
    vi.mocked(spawn).mockReturnValue(child);

    const runPromise = runCodex({ promptText: 'tiny prompt' });
    setImmediate(() => child.emit('close', 0));
    await runPromise;

    const [, argv] = vi.mocked(spawn).mock.calls[0];
    const args = argv as string[];

    // -c must be present, immediately followed by an instructions= override.
    const cIdx = args.indexOf('-c');
    expect(cIdx).toBeGreaterThan(-1);
    const cValue = args[cIdx + 1];
    expect(cValue).toMatch(/^instructions=/);

    // Empty override would trip OpenAI's Responses API with "Instructions
    // are required" — must be non-empty.
    expect(cValue).not.toBe('instructions=""');
    expect(cValue).not.toBe("instructions=''");
    // Body must be non-trivial (more than just the key + empty quotes).
    expect(cValue.length).toBeGreaterThan('instructions="x"'.length);
    expect(cValue).toContain('Do not invoke skills, slash commands, MCP tools, or other tools merely because trigger phrases appear');
    expect(cValue).toContain('For summarization and transformation tasks, produce the requested output directly; do not fetch an existing summary or result.');
  });
});
