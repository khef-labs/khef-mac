import { describe, it, expect } from 'vitest';
import { execFile } from 'child_process';
import { promisify } from 'util';
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from 'fs';
import { join, resolve, dirname } from 'path';
import { tmpdir } from 'os';
import { fileURLToPath } from 'url';

const execFileAsync = promisify(execFile);
const __dirname = dirname(fileURLToPath(import.meta.url));
const HOOKS_PATH = resolve(__dirname, '../../../../lib/utils/hooks/hooks.reference.json');
const INSTALLER_PATH = resolve(__dirname, '../../../../lib/utils/hooks/install-hooks.js');

/**
 * Every hook command is a shell one-liner concatenated by hand. A syntax error
 * here is not a test failure — it is a machine-wide outage: a broken
 * UserPromptSubmit breaks EVERY prompt submission in EVERY Claude session.
 *
 * This nearly shipped once. The existing command ends with a backgrounded `&`,
 * and appending "; ..." produced `&;`, which bash rejects. Caught by a manual
 * `bash -n`; this test makes that check a gate.
 */
describe('hooks.reference.json shell syntax', () => {
  const raw = readFileSync(HOOKS_PATH, 'utf8');
  const parsed = JSON.parse(raw) as {
    hooks: Record<string, Array<{ hooks: Array<{ type: string; command: string }> }>>;
  };

  const commands: Array<{ event: string; index: number; command: string }> = [];
  for (const [event, matchers] of Object.entries(parsed.hooks)) {
    matchers.forEach((matcher, mi) => {
      (matcher.hooks ?? []).forEach((hook, hi) => {
        if (hook.type === 'command' && typeof hook.command === 'string') {
          commands.push({ event, index: mi * 100 + hi, command: hook.command });
        }
      });
    });
  }

  it('finds hook commands to check', () => {
    expect(commands.length).toBeGreaterThan(0);
  });

  it.each(commands.map((c) => [`${c.event}#${c.index}`, c.command]))(
    'bash -n passes for %s',
    async (_label, command) => {
      const dir = mkdtempSync(join(tmpdir(), 'khef-hooks-'));
      try {
        const file = join(dir, 'hook.sh');
        writeFileSync(file, command as string);
        await expect(execFileAsync('bash', ['-n', file])).resolves.toBeTruthy();
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  /**
   * Hooks run under /bin/sh, whose `echo` INTERPRETS backslash escapes. A real
   * `last_assistant_message` contains \n, \t and quotes, so `echo "$INPUT" | jq`
   * injects literal U+0000-U+001F control characters and jq rejects the stream.
   *
   * This shipped: eight Stop hooks fired and every one failed this way, while
   * `& exit 0` reported success. A single-line probe cannot catch it, because it
   * has no escapes to misinterpret.
   *
   * Exercises the PARSING PRIMITIVE under the real shell, not a full rendered
   * command — those make network calls. The live end-to-end exchange is what
   * proves the complete Stop command.
   */
  it('reads a realistic multiline payload without corrupting it', async () => {
    const payload = JSON.stringify({
      session_id: 'test-session',
      last_assistant_message:
        'Line one\nLine two\twith tab\nA "quote" and a \\ backslash\n```\ncode\n```',
      hook_event_name: 'Stop',
    });

    const dir = mkdtempSync(join(tmpdir(), 'khef-hook-payload-'));
    try {
      const payloadFile = join(dir, 'payload.json');
      writeFileSync(payloadFile, payload);

      const file = join(dir, 'hook.sh');
      // The form every hook now uses to reparse its stdin.
      writeFileSync(
        file,
        `INPUT=$(cat "${payloadFile}")\nprintf '%s' "$INPUT" | jq -r '.last_assistant_message // ""'\n`,
      );
      const { stdout, stderr } = await execFileAsync('/bin/sh', [file]);
      expect(stderr ?? '', 'printf form corrupted the JSON').not.toMatch(/parse error/i);

      // No parse error is not enough: a valid-but-truncated extraction would
      // also be silent. Assert the value survived byte for byte.
      const expected = JSON.parse(payload).last_assistant_message as string;
      expect(stdout.replace(/\n$/, ''), 'extracted value differs from the original').toBe(expected);

      // And prove the old form DOES fail, so this test cannot silently pass.
      const bad = join(dir, 'bad.sh');
      writeFileSync(
        bad,
        `INPUT=$(cat "${payloadFile}")\necho "$INPUT" | jq -r '.last_assistant_message // ""' >/dev/null\n`,
      );
      let sawParseError = false;
      try {
        const res = await execFileAsync('/bin/sh', [bad]);
        sawParseError = /parse error/i.test(res.stderr ?? '');
      } catch (err) {
        sawParseError = /parse error/i.test(String((err as { stderr?: string }).stderr ?? err));
      }
      expect(sawParseError, 'the echo form should corrupt this payload').toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('never pipes hook JSON through echo, which /bin/sh expands', () => {
    for (const { event, command } of commands) {
      expect(command, `${event} uses echo "$INPUT" | jq`).not.toMatch(/echo\s+"\$INPUT"\s*\|\s*jq/);
    }
  });

  it('keeps a trailing newline', () => {
    expect(raw.endsWith('\n')).toBe(true);
  });

  it('does not escape non-ASCII into \\u sequences', () => {
    // A naive json.dump() rewrite escapes em-dashes in unrelated hooks, which
    // shows up as spurious diff noise on every edit.
    expect(raw).not.toMatch(/\\u[0-9a-f]{4}/i);
  });

  it('delegates Claude reporter lifecycle to the managed helper', () => {
    const start = commands.find(({ event }) => event === 'SessionStart')?.command ?? '';
    const end = commands.find(({ event }) => event === 'SessionEnd')?.command ?? '';

    expect(start).toContain('__KHEF_CLAUDE_VOICE_CAPABILITY_HOOK__" start "$PPID"');
    expect(end).toContain('__KHEF_CLAUDE_VOICE_CAPABILITY_HOOK__" stop "$PPID"');
  });

  it('does not reinterpret Kdag prompts as interactive summary requests', () => {
    const promptSubmit = commands.find(({ event }) => event === 'UserPromptSubmit')?.command ?? '';

    expect(promptSubmit).toContain('if [ "${KHEF_KDAG:-}" != "1" ]');
    expect(promptSubmit.indexOf('if [ "${KHEF_KDAG:-}" != "1" ]'))
      .toBeLessThan(promptSubmit.indexOf('THIS EXACT CURRENT PROMPT'));
  });

  it('installs an absolute helper path without changing unrelated settings', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'khef-hook-install-'));
    try {
      const settingsPath = join(dir, 'settings.json');
      writeFileSync(settingsPath, JSON.stringify({ model: 'keep-me', permissions: { allow: ['Read'] } }));

      await execFileAsync('node', [INSTALLER_PATH], {
        env: {
          ...process.env,
          KHEF_HOOKS_REFERENCE_PATH: HOOKS_PATH,
          KHEF_CLAUDE_SETTINGS_PATH: settingsPath,
        },
      });

      const installed = JSON.parse(readFileSync(settingsPath, 'utf8')) as {
        model: string;
        permissions: { allow: string[] };
        hooks: Record<string, Array<{ hooks: Array<{ command: string }> }>>;
      };
      expect(installed.model).toBe('keep-me');
      expect(installed.permissions.allow).toEqual(['Read']);

      const installedCommands = Object.values(installed.hooks)
        .flatMap((groups) => groups)
        .flatMap((group) => group.hooks)
        .map((hook) => hook.command);
      expect(installedCommands.join('\n')).not.toContain('__KHEF_CLAUDE_VOICE_CAPABILITY_HOOK__');
      expect(installedCommands.join('\n')).toContain(
        resolve(__dirname, '../../../../lib/shell/claude-voice-capability-hook.sh'),
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  /**
   * Scoped to the Voice endpoints deliberately.
   *
   * Several PRE-EXISTING curls (the SessionStart/UserPromptSubmit heartbeat and
   * nickname calls) are also unbounded and would block a prompt against a
   * stalled API. That is a real latent issue, but it predates the Voice work and
   * fixing it means changing hooks that run on every session — out of scope
   * here, and flagged to the user rather than silently widened.
   */
  it('bounds every Voice curl so a stalled API cannot block a prompt', () => {
    for (const { event, command } of commands) {
      if (!command.includes('/api/voice/')) continue;
      const calls = command.split('curl ').slice(1).filter((c) => c.includes('/api/voice/'));
      expect(calls.length, `${event} should contain a voice curl`).toBeGreaterThan(0);
      for (const call of calls) {
        const head = call.slice(0, 200);
        expect(head, `${event} has an unbounded voice curl`).toMatch(/--max-time/);
        expect(head, `${event} voice curl lacks a connect timeout`).toMatch(/--connect-timeout/);
      }
    }
  });
});
