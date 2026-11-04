import { execFile } from 'child_process';
import { promisify } from 'util';
import { mkdtemp, writeFile, rm } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { ghostSuggestionBlocker, hasEmptyPromptAtCursor, readItermScreen } from './iterm-screen';
import type { ActiveSessionRow } from './active-sessions';
import { findPtyIdByPid, ptyHasPendingInput, writeCommandToPty } from './pty-daemon';

const exec = promisify(execFile);

export class SessionCommandNotReadyError extends Error {}
/** The subprocess failed before any terminal write could have executed. */
export class SessionCommandNotSubmittedError extends Error {}

function terminalGuid(session: ActiveSessionRow): string | null {
  const guid = session.terminal_session_id?.trim().split(':').pop();
  if (!guid) return null;
  if (!/^[a-zA-Z0-9-]+$/.test(guid)) throw new Error('Invalid terminal identifier.');
  return guid;
}

function terminalScript(guid: string, action: string): string {
  return `tell application "iTerm2"
    repeat with w in windows
      repeat with t in tabs of w
        repeat with s in sessions of t
          if id of s is "${guid}" then
            ${action}
          end if
        end repeat
      end repeat
    end repeat
    error "Session terminal was closed."
  end tell`;
}

export function hasEmptyAssistantPrompt(screen: string): boolean {
  const lines = screen.split(/\r?\n/).reverse();
  const prompt = lines.find(line => /^\s*[❯›>]\s*/.test(line));
  if (prompt === undefined) return false;
  const input = prompt.replace(/^\s*[❯›>]\s*/, '').trim();
  // Nonempty text needs cursor/style evidence, including built-in placeholders.
  return input === '';
}

async function runItermScript(script: string, args: string[] = [], writing = false): Promise<string> {
  try {
    const { stdout } = await exec('osascript', ['-e', script, ...args], { timeout: 5000 });
    return stdout;
  } catch (error) {
    // execFile.message includes every argument, which used to contain the whole
    // terminal screen. Never propagate it (or raw stderr) into operation errors.
    const failure = error as { stderr?: string; code?: string | number; killed?: boolean };
    const appleCode = failure.stderr?.match(/\((-?\d+)\)\s*$/m)?.[1];
    const diagnostic = appleCode ? ` (AppleScript ${appleCode})` : '';
    if (appleCode === '-1743') {
      throw new SessionCommandNotSubmittedError('Allow the Khef API process to control iTerm2 in macOS System Settings → Privacy & Security → Automation.');
    }
    if (appleCode === '-600' || failure.stderr?.includes('Session terminal was closed.')) {
      throw new SessionCommandNotSubmittedError('Session terminal was closed. Resume the session and retry.');
    }
    // Syntax errors and spawn failures cannot have executed the write. Retrying
    // those must not install a barrier waiting for a turn that never started.
    if (['-2740', '-2741'].includes(appleCode ?? '') || ['ENOENT', 'E2BIG', 'EACCES'].includes(String(failure.code))) {
      throw new SessionCommandNotSubmittedError(`Terminal command could not start${diagnostic}. Check the API terminal configuration before retrying.`);
    }
    const reason = failure.killed ? 'iTerm2 did not respond in time.' : `Could not ${writing ? 'send the command to' : 'read'} iTerm2${diagnostic}.`;
    throw new Error(`${reason} ${writing ? 'Check the terminal before retrying; the command may already have been sent.' : 'Check that iTerm2 is running and the session is open.'}`);
  }
}

export async function assertSessionCommandReady(session: ActiveSessionRow, opts?: { requireCursorProof?: boolean; forcePrompt?: boolean }): Promise<string | undefined> {
  const guid = terminalGuid(session);
  if (guid) {
    const stdout = await runItermScript(terminalScript(guid, 'return contents of s'));
    // osascript appends a linefeed to its result; it is not part of the screen.
    const screen = stdout.replace(/\n$/, '');
      // An explicit manual force send uses the stable-screen write guard below,
      // without depending on iTerm's optional cursor/style inspection API.
      if (opts?.forcePrompt) return screen;
    if (!hasEmptyAssistantPrompt(screen)) {
      try {
        const blocker = ghostSuggestionBlocker(await readItermScreen(guid));
          if (!blocker) return screen;
        throw new SessionCommandNotReadyError(`The terminal must show an empty assistant prompt. ${blocker}`);
      } catch (error) {
        throw new SessionCommandNotReadyError((error as Error).message);
      }
    }
    if (opts?.requireCursorProof) {
      try {
        if (!hasEmptyPromptAtCursor(await readItermScreen(guid))) {
          throw new SessionCommandNotReadyError('Waiting for the cursor at an empty assistant prompt.');
        }
      } catch (error) {
        throw new SessionCommandNotReadyError((error as Error).message);
      }
    }
    return screen;
  }
  const pty = session.pid ? await findPtyIdByPid(session.pid) : null;
  if (!pty) throw new Error('No connected terminal was found for this session.');
  if (await ptyHasPendingInput(pty)) throw new SessionCommandNotReadyError('Clear the terminal input before retrying.');
}

export async function submitSessionCommand(
  session: ActiveSessionRow,
  command: string,
  beforeWrite?: () => Promise<boolean>,
  opts?: { requireCursorProof?: boolean; forcePrompt?: boolean },
): Promise<boolean> {
  if (/[\x00-\x1f\x7f]/.test(command)) throw new Error('Command must be a single line.');
  const screen = await assertSessionCommandReady(session, opts);
  const guid = terminalGuid(session);
  if (guid) {
    // Reading a terminal can take seconds. Revalidate the turn and inbox after
    // that read, then compare the screen again inside the actual write script.
    // Keep screen text out of AppleScript source and command-line arguments.
    // A private UTF-8 file avoids parser/argument-size limits and is removed
    // whether the guarded write succeeds, is rejected, or times out.
    const directory = await mkdtemp(join(tmpdir(), 'khef-terminal-'));
    let stdout: string;
    try {
      const path = join(directory, 'screen.txt');
      await writeFile(path, screen!, { encoding: 'utf8', mode: 0o600 });
      if (beforeWrite && !await beforeWrite()) return false;
      // Explicit paste boundaries keep Codex from swallowing Return as a newline.
      stdout = await runItermScript(`on run argv
        set expectedScreen to read (POSIX file (item 1 of argv)) as «class utf8»
        set commandText to item 2 of argv
        ${terminalScript(guid, `
          if (contents of s) is not expectedScreen then return "prompt_changed"
          tell s to write text ((ASCII character 27) & "[200~" & commandText & (ASCII character 27) & "[201~") newline no
          delay 0.3
          tell s to write text ""
          return "ok"`)}
      end run`, [path, command], true);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
    if (stdout.trim() === 'prompt_changed') throw new SessionCommandNotReadyError('The terminal changed during delivery. Waiting for a clear prompt.');
    if (stdout.trim() !== 'ok') throw new Error('Terminal submission was not confirmed.');
  } else {
    const pty = session.pid ? await findPtyIdByPid(session.pid) : null;
    if (!pty) throw new Error('Session terminal was closed.');
    if (beforeWrite && !await beforeWrite()) return false;
    try {
      await writeCommandToPty(pty, command);
    } catch (error) {
      if ((error as Error).message.includes('Clear the terminal input')) {
        throw new SessionCommandNotReadyError((error as Error).message);
      }
      throw error;
    }
  }
  return true;
}
