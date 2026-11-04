import { afterEach, describe, expect, it, vi } from 'vitest';
import Fastify from 'fastify';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { randomUUID } from 'crypto';

const state = vi.hoisted(() => ({
  id: '',
  filePath: '',
  syncOneSessionFile: vi.fn(async () => ({ sessionId: state.id, skipped: false })),
}));

vi.mock('../../src/db/client', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../src/db/client')>(),
  querySingle: vi.fn(async () => ({ file_path: state.filePath })),
}));
vi.mock('../../src/services/session-sync', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../src/services/session-sync')>(),
  loadSessionProjectMap: vi.fn(async () => new Map()),
  syncOneSessionFile: state.syncOneSessionFile,
}));

import sessionSearchRoutes from '../../src/routes/session-search';

describe('single-session sync route', () => {
  afterEach(() => {
    if (state.filePath) fs.rmSync(state.filePath, { force: true });
    state.filePath = '';
    state.syncOneSessionFile.mockClear();
  });

  it('syncs only the session file stored for the requested ID', async () => {
    state.id = randomUUID();
    state.filePath = path.join(os.tmpdir(), `khef-sync-route-${state.id}.jsonl`);
    fs.writeFileSync(state.filePath, '');
    const app = Fastify();
    await app.register(sessionSearchRoutes, { prefix: '/api/sessions' });
    try {
      const response = await app.inject({ method: 'POST', url: `/api/sessions/${state.id}/sync` });
      expect(response.statusCode).toBe(200);
      expect(state.syncOneSessionFile).toHaveBeenCalledOnce();
      expect(state.syncOneSessionFile.mock.calls[0][0]).toBe(state.filePath);
    } finally {
      await app.close();
    }
  });
});
