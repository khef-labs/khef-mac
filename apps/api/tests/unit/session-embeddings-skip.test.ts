import { afterEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { randomUUID } from 'crypto';

const state = vi.hoisted(() => ({
  root: '',
  ingestContent: vi.fn(async () => 1),
  deleteDocument: vi.fn(async () => undefined),
  indexedFiles: [] as string[],
}));
vi.mock('../../src/db/client', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../src/db/client')>(),
  default: {
    query: vi.fn(async () => ({ rows: state.indexedFiles.map(file_path => ({ file_path })) })),
  },
}));

vi.mock('../../src/services/sessions', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../src/services/sessions')>(),
  getSessionsBasePath: () => state.root,
}));
vi.mock('../../src/services/kvec-service', () => ({
  getSessionsCollection: async () => ({
    ingestContent: state.ingestContent,
    deleteDocument: state.deleteDocument,
  }),
}));

import { syncSessionEmbeddings } from '../../src/services/session-embeddings';

describe('periodic session embeddings', () => {
  afterEach(() => {
    if (state.root) fs.rmSync(state.root, { recursive: true, force: true });
    state.root = '';
    state.ingestContent.mockClear();
    state.deleteDocument.mockClear();
    state.indexedFiles = [];
    vi.useRealTimers();
  });

  it('skips unchanged JSONL before extraction and reprocesses changed or forced files', async () => {
    state.root = fs.mkdtempSync(path.join(os.tmpdir(), 'khef-session-embed-'));
    const projectDir = path.join(state.root, 'project');
    fs.mkdirSync(projectDir);
    const filePath = path.join(projectDir, `${randomUUID()}.jsonl`);
    const entry = (text: string) => JSON.stringify({ type: 'user', message: { content: [{ type: 'text', text }] } }) + '\n';
    fs.writeFileSync(filePath, entry('A substantial session message that is long enough to be indexed.'));

    expect((await syncSessionEmbeddings('claude-code')).synced).toBe(1);
    expect(state.ingestContent).toHaveBeenCalledTimes(1);
    expect((await syncSessionEmbeddings('claude-code')).skipped).toBe(1);
    expect(state.ingestContent).toHaveBeenCalledTimes(1);

    fs.appendFileSync(filePath, entry('A new message that should cause the transcript to be indexed again.'));
    expect((await syncSessionEmbeddings('claude-code')).synced).toBe(1);
    expect(state.ingestContent).toHaveBeenCalledTimes(2);

    expect((await syncSessionEmbeddings('claude-code', { force: true })).synced).toBe(1);
    expect(state.ingestContent).toHaveBeenCalledTimes(3);
    expect(state.deleteDocument).toHaveBeenCalledTimes(1);

    // Auditing an intact document still avoids transcript extraction.
    vi.useFakeTimers();
    vi.setSystemTime(Date.now() + 10 * 60_000 + 1);
    state.indexedFiles = [`session:claude-code/project/${path.basename(filePath, '.jsonl')}`];
    expect((await syncSessionEmbeddings('claude-code')).skipped).toBe(1);
    expect(state.ingestContent).toHaveBeenCalledTimes(3);

    // A deleted kvec document is discovered by the next bounded index audit.
    state.indexedFiles = [];
    vi.setSystemTime(Date.now() + 10 * 60_000 + 1);
    expect((await syncSessionEmbeddings('claude-code')).synced).toBe(1);
    expect(state.ingestContent).toHaveBeenCalledTimes(4);
  });
});
