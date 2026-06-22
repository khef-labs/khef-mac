/**
 * Server-side OS notification path for terminal-owned sessions.
 *
 * macOS attributes AppleScript `display notification` to the script runner
 * (`osascript`), not iTerm, so it can return success while never showing a
 * banner. The reliable iTerm-native route is OSC 9:
 *
 *   ESC ] 9 ; message BEL
 *
 * The API resolves the target pane's controlling tty from the active session's
 * PID (`ps -o tty= -p <pid>`), with an iTerm AppleScript lookup as fallback
 * when the PID path is unavailable. It then writes the OSC sequence directly to
 * the tty slave. That is terminal output to iTerm, not keyboard input to the
 * shell: it does not use `write text`, does not press Return, and does not
 * enter the session transcript.
 *
 * The primary path is `terminal-notifier` when installed: it gives khef full
 * control over title/body, avoiding iTerm's OSC 9 prefix ("Session <title> ...")
 * that buries the useful advisory text. If terminal-notifier is absent or fails,
 * OSC 9 remains a best-effort fallback.
 *
 * Best-effort: macOS-only, and every failure returns false after logging at
 * debug/warn level. The in-app notification remains the durable record.
 */

import { execFile } from 'child_process';
import { promises as fs } from 'fs';
import { promisify } from 'util';
import { logger } from '../lib/logger';
import { getActiveSessionBySessionId } from './active-sessions';

const execFileAsync = promisify(execFile);
const log = logger.child({ component: 'os-notify' });

const OSC = '\x1b]';
const BEL = '\x07';
const MAX_OSC_MESSAGE_CHARS = 240;
const TERMINAL_NOTIFIER_CANDIDATES = [
  process.env.TERMINAL_NOTIFIER_PATH,
  '/opt/homebrew/bin/terminal-notifier',
  '/usr/local/bin/terminal-notifier',
  'terminal-notifier',
].filter((v): v is string => !!v);

let terminalNotifierMissingLogged = false;

function normalizeTerminalSessionId(terminalSessionId: string): string {
  return terminalSessionId.trim().split(':').pop() || terminalSessionId.trim();
}

function escapeAppleScript(s: string): string {
  return s.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

function sanitizeOscMessage(s: string): string {
  return s
    .replace(/[\x00-\x1F\x7F]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_OSC_MESSAGE_CHARS);
}

function isSafeTtyPath(ttyPath: string): boolean {
  return /^\/dev\/tty[a-zA-Z0-9._-]+$/.test(ttyPath);
}

function normalizeTtyPath(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed === '??') return null;
  const ttyPath = trimmed.startsWith('/dev/') ? trimmed : `/dev/${trimmed}`;
  return isSafeTtyPath(ttyPath) ? ttyPath : null;
}

async function ttyForPid(pid: number | null | undefined): Promise<string | null> {
  if (!pid || !Number.isInteger(pid) || pid <= 0) return null;
  try {
    const { stdout } = await execFileAsync('/bin/ps', ['-o', 'tty=', '-p', String(pid)], { timeout: 3000 });
    const ttyPath = normalizeTtyPath(stdout);
    if (!ttyPath) {
      log.debug({ pid, stdout: stdout.trim() }, 'no controlling tty found for OS notification pid');
      return null;
    }
    return ttyPath;
  } catch (err: any) {
    log.debug({ pid, err: err?.message ?? String(err) }, 'failed to resolve tty from pid for OS notification');
    return null;
  }
}

async function ttyForItermSession(terminalSessionId: string): Promise<string | null> {
  const normalized = normalizeTerminalSessionId(terminalSessionId);
  if (!normalized) return null;
  const escapedId = escapeAppleScript(normalized);
  const script = `
if application id "com.googlecode.iterm2" is not running then
  return "not_running"
end if
tell application id "com.googlecode.iterm2"
  repeat with w in windows
    repeat with t in tabs of w
      repeat with s in sessions of t
        if id of s is "${escapedId}" then
          return tty of s
        end if
      end repeat
    end repeat
  end repeat
end tell
return "not_found"`;

  const { stdout } = await execFileAsync('osascript', ['-e', script], { timeout: 5000 });
  const ttyPath = stdout.trim();
  if (!ttyPath || ttyPath === 'not_found' || ttyPath === 'not_running') return null;
  const normalizedPath = normalizeTtyPath(ttyPath);
  if (!normalizedPath) {
    log.warn({ ttyPath }, 'iTerm returned an unexpected tty path for OS notification');
    return null;
  }
  return normalizedPath;
}

async function writeItermNotificationToTty(ttyPath: string, message: string): Promise<void> {
  const osc = `${OSC}9;${message}${BEL}`;
  const handle = await fs.open(ttyPath, 'w');
  try {
    await handle.write(osc);
  } finally {
    await handle.close();
  }
}

async function terminalNotifierPath(): Promise<string | null> {
  for (const candidate of TERMINAL_NOTIFIER_CANDIDATES) {
    if (candidate.includes('/')) {
      try {
        await fs.access(candidate);
        return candidate;
      } catch {
        continue;
      }
    }
    return candidate;
  }
  return null;
}

async function postTerminalNotifierBanner(opts: {
  sessionFileUuid?: string;
  group?: string;
  title: string;
  body?: string;
  subtitle?: string;
}): Promise<boolean> {
  const binary = await terminalNotifierPath();
  if (!binary) return false;

  const args = [
    '-title', opts.title,
    '-message', opts.body ?? '',
    '-group', opts.group ?? (
      opts.sessionFileUuid
        ? `khef.session-context-advisory.${opts.sessionFileUuid}`
        : 'khef.os-banner'
    ),
  ];
  if (opts.subtitle) args.push('-subtitle', opts.subtitle);

  try {
    await execFileAsync(binary, args, { timeout: 5000 });
    log.info({ sessionFileUuid: opts.sessionFileUuid, binary }, 'terminal-notifier OS banner posted');
    return true;
  } catch (err: any) {
    if (err?.code === 'ENOENT') {
      if (!terminalNotifierMissingLogged) {
        terminalNotifierMissingLogged = true;
        log.warn(
          { install: 'brew install terminal-notifier' },
          'terminal-notifier not found; falling back to iTerm OSC notification',
        );
      }
    } else {
      log.warn(
        { sessionFileUuid: opts.sessionFileUuid, err: err?.message ?? String(err) },
          'terminal-notifier OS banner failed; falling back to iTerm OSC notification',
      );
    }
    return false;
  }
}

async function postItermOscBanner(opts: {
  sessionFileUuid?: string;
  title: string;
  body?: string;
  subtitle?: string;
}): Promise<boolean> {
  if (!opts.sessionFileUuid) {
    log.debug('no session target available for iTerm OSC notification fallback');
    return false;
  }
  const activeSession = await getActiveSessionBySessionId(opts.sessionFileUuid);
  if (!activeSession) {
    log.debug({ sessionFileUuid: opts.sessionFileUuid }, 'no active session found for OS notification');
    return false;
  }

  const terminalSessionId = activeSession.terminal_session_id?.trim();
  const ttyPath = await ttyForPid(activeSession.pid)
    ?? (terminalSessionId ? await ttyForItermSession(terminalSessionId) : null);
  if (!ttyPath) {
    log.debug(
      { sessionFileUuid: opts.sessionFileUuid, pid: activeSession.pid, terminalSessionId },
      'session tty not found for OS notification',
    );
    return false;
  }

  const title = opts.subtitle ? `${opts.title}: ${opts.subtitle}` : opts.title;
  const body = opts.body ? ` ${opts.body}` : '';
  const message = sanitizeOscMessage(`${title}.${body}`);
  if (!message) return false;

  await writeItermNotificationToTty(ttyPath, message);
  log.info({ sessionFileUuid: opts.sessionFileUuid, ttyPath }, 'iTerm OSC notification posted');
  return true;
}

/**
 * Post a native OS notification. Returns true when either
 * terminal-notifier or the iTerm OSC fallback reported delivery. Never throws.
 */
export async function postOsBanner(opts: {
  sessionFileUuid?: string;
  group?: string;
  title: string;
  body?: string;
  subtitle?: string;
}): Promise<boolean> {
  if (process.platform !== 'darwin') return false;

  try {
    if (await postTerminalNotifierBanner(opts)) return true;
    return await postItermOscBanner(opts);
  } catch (err: any) {
    log.warn(
      { sessionFileUuid: opts.sessionFileUuid, err: err?.message ?? String(err) },
      'OS notification failed - swallowing',
    );
    return false;
  }
}
