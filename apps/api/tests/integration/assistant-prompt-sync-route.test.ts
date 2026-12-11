import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import Fastify, { FastifyInstance } from 'fastify';

vi.mock('../../src/db/client', async importOriginal => ({
  ...await importOriginal<typeof import('../../src/db/client')>(),
  query: vi.fn(),
}));
vi.mock('../../src/services/assistant-commands', async importOriginal => ({
  ...await importOriginal<typeof import('../../src/services/assistant-commands')>(),
  syncBuiltInCommands: vi.fn(),
}));
vi.mock('../../src/services/assistant-prompt-sync', async importOriginal => ({
  ...await importOriginal<typeof import('../../src/services/assistant-prompt-sync')>(),
  syncAssistantPromptCopies: vi.fn(),
}));

import { query } from '../../src/db/client';
import { syncBuiltInCommands } from '../../src/services/assistant-commands';
import { AssistantPromptSyncConflict, syncAssistantPromptCopies } from '../../src/services/assistant-prompt-sync';
import assistantRoutes from '../../src/routes/assistants';

let app: FastifyInstance;
beforeEach(async () => {
  vi.clearAllMocks();
  vi.mocked(query).mockResolvedValue([{ id: 'claude' }]);
  vi.mocked(syncBuiltInCommands).mockReturnValue([
    { name: 'widget', file_path: '/fixture/widget.md', action: 'updated' },
  ]);
  app = Fastify();
  await app.register(assistantRoutes, { prefix: '/api/assistants' });
});
afterEach(async () => { await app.close(); });

it('returns an actionable 409 for source conflicts without syncing another assistant', async () => {
  vi.mocked(syncAssistantPromptCopies).mockRejectedValueOnce(
    new AssistantPromptSyncConflict('Linked installed files differ; run npm run commands:sync.'),
  );
  const response = await app.inject({ method: 'POST', url: '/api/assistants/claude-code/commands/sync' });
  expect(response.statusCode).toBe(409);
  expect(response.json()).toEqual({
    error: 'Linked installed files differ; run npm run commands:sync.',
    code: 'PROMPT_SOURCE_CONFLICT', retry_command: 'npm run commands:sync',
  });
  expect(syncBuiltInCommands).toHaveBeenCalledExactlyOnceWith('claude-code');
});

it('keeps unexpected database failures as server errors', async () => {
  vi.mocked(syncAssistantPromptCopies).mockRejectedValueOnce(new Error('database unavailable'));
  const response = await app.inject({ method: 'POST', url: '/api/assistants/claude-code/commands/sync' });
  expect(response.statusCode).toBe(500);
  expect(response.json().error).toBe('database unavailable');
});

it('reports both file and database results on success', async () => {
  vi.mocked(syncAssistantPromptCopies).mockResolvedValueOnce([{ id: 'one', action: 'updated' }]);
  const response = await app.inject({ method: 'POST', url: '/api/assistants/claude-code/commands/sync' });
  expect(response.statusCode).toBe(200);
  expect(response.json().database_results).toEqual([{ id: 'one', action: 'updated' }]);
  expect(syncAssistantPromptCopies).toHaveBeenCalledWith('claude-code', ['/fixture/widget.md']);
});
