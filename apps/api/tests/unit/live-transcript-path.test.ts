import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtemp, mkdir, rm, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { resolveLiveTranscriptPath } from '../../src/services/live-transcript-path';

describe('live transcript path resolution', () => {
  let root: string;
  const id = '91d67c98-0216-4a1c-907e-4ed44b8f3fd4';
  beforeEach(async () => { root = await mkdtemp(join(tmpdir(), 'live-transcript-')); });
  afterEach(async () => { await rm(root, { recursive: true, force: true }); });

  async function transcript(directory: string, filename = `${id}.jsonl`) {
    const folder = join(root, directory);
    await mkdir(folder, { recursive: true });
    const path = join(folder, filename);
    await writeFile(path, '{}\n');
    return path;
  }

  it('recovers a Claude transcript from its previous project directory', async () => {
    const existing = await transcript('old-project');
    const session = { id, assistant_handle: 'claude-code', file_path: join(root, 'new-project', `${id}.jsonl`) };
    expect(await resolveLiveTranscriptPath(session, root)).toBe(existing);
    // A later command can materialize the registered destination. Prefer it
    // even if the fallback has already been cached and still exists.
    await transcript('new-project');
    expect(await resolveLiveTranscriptPath(session, root)).toBe(session.file_path);
  });

  it('finds a Codex rollout by exact physical session ID under date directories', async () => {
    const existing = await transcript('2026/10/21', `rollout-2026-10-21T12-00-00-${id}.jsonl`);
    expect(await resolveLiveTranscriptPath({ id, assistant_handle: 'codex-cli', file_path: '/missing/rollout.jsonl' }, root)).toBe(existing);
  });

  it('does not guess between multiple matching histories', async () => {
    await transcript('one');
    await transcript('two');
    await expect(resolveLiveTranscriptPath({ id, assistant_handle: 'claude-code', file_path: '/missing/transcript.jsonl' }, root))
      .rejects.toThrow('Multiple transcripts');
  });

  it('gives a recoverable message when no transcript has been created', async () => {
    await expect(resolveLiveTranscriptPath({ id, assistant_handle: 'claude-code', file_path: '/missing/transcript.jsonl' }, root))
      .rejects.toThrow('Send a message in the resumed session');
  });
});
