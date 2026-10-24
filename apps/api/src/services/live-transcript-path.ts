import { readdir, stat } from 'fs/promises';
import { homedir } from 'os';
import { join } from 'path';

interface TranscriptSession {
  id: string;
  file_path: string;
  assistant_handle: string;
}

const roots = {
  'claude-code': join(homedir(), '.claude', 'projects'),
  'codex-cli': join(homedir(), '.codex', 'sessions'),
};
const recovered = new Map<string, string>();

async function isFile(path: string): Promise<boolean> {
  try { return (await stat(path)).isFile(); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

/** Claude can report a new cwd's transcript path before creating it on resume. */
export async function resolveLiveTranscriptPath(
  session: TranscriptSession,
  basePath = roots[session.assistant_handle as keyof typeof roots],
): Promise<string> {
  // Always prefer the reported path once it appears. Do not repair the DB to
  // point at a fallback: Claude may still be about to create the reported file.
  if (session.file_path && await isFile(session.file_path)) return session.file_path;
  const key = `${basePath}:${session.id}`;
  const cached = recovered.get(key);
  if (cached && await isFile(cached)) return cached;
  if (!basePath || !session.id || /[/\\\x00-\x1f]/.test(session.id)) {
    throw new Error('The live session transcript is not available. Send a message in the resumed session and retry.');
  }
  const candidates: string[] = [];
  async function search(directory: string, depth: number): Promise<void> {
    let entries;
    try { entries = await readdir(directory, { withFileTypes: true }); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw error;
    }
    for (const entry of entries) {
      const path = join(directory, entry.name);
      if (entry.isFile() && (entry.name === `${session.id}.jsonl` ||
          (session.assistant_handle === 'codex-cli' && entry.name.endsWith(`-${session.id}.jsonl`)))) {
        candidates.push(path);
      } else if (entry.isDirectory() && depth > 0) {
        await search(path, depth - 1);
      }
    }
  }
  await search(basePath, session.assistant_handle === 'claude-code' ? 1 : 3);
  if (candidates.length > 1) {
    throw new Error('Multiple transcripts match this session. Send a message in its resumed terminal so the current path is created.');
  }
  if (!candidates.length) {
    recovered.delete(key);
    throw new Error('The live session transcript is not available yet. Send a message in the resumed session and retry.');
  }
  if (recovered.size >= 256) recovered.delete(recovered.keys().next().value!);
  recovered.set(key, candidates[0]);
  return candidates[0];
}
