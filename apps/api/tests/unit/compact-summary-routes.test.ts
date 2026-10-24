import Fastify from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import routes from '../../src/routes/compact-summary';
import { compactSummaryService, CompactSummaryError } from '../../src/services/compact-summary';

const SESSION = '11111111-1111-4111-8111-111111111111';
const SNAPSHOT = '22222222-2222-4222-8222-222222222222';

describe('compact-summary HTTP endpoints', () => {
  const app = Fastify();
  beforeEach(() => { vi.restoreAllMocks(); });
  afterEach(() => { vi.restoreAllMocks(); });
  app.register(routes, { prefix: '/api/sessions' });

  it('validates IDs without sending anything', async () => {
    const start = vi.spyOn(compactSummaryService, 'start');
    const result = await app.inject({ method: 'POST', url: `/api/sessions/${SESSION}/compact-summary`, payload: {} });
    expect(result.statusCode).toBe(400);
    expect(start).not.toHaveBeenCalled();
    expect((await app.inject('/api/sessions/%00/compact-summary')).statusCode).toBe(400);
  });

  it('returns accepted operation and status', async () => {
    const operation = {
      id: 'op1', session_id: SESSION, snapshot_id: SNAPSHOT, phase: 'compacting' as const,
      started_at: new Date().toISOString(), error: null, waiting_for_input: false,
    };
    vi.spyOn(compactSummaryService, 'start').mockResolvedValue(operation);
    vi.spyOn(compactSummaryService, 'status').mockResolvedValue({ operation, available: false, reason: null });
    const response = await app.inject({ method: 'POST', url: `/api/sessions/${SESSION}/compact-summary`, payload: { snapshot_id: SNAPSHOT } });
    expect(response.statusCode).toBe(202);
    expect(response.json().operation.snapshot_id).toBe(SNAPSHOT);
    expect((await app.inject(`/api/sessions/${SESSION}/compact-summary`)).json().operation.phase).toBe('compacting');
  });

  it('returns busy and absent-session errors', async () => {
    const start = vi.spyOn(compactSummaryService, 'start').mockRejectedValue(new CompactSummaryError('busy'));
    const request = { method: 'POST' as const, url: `/api/sessions/${SESSION}/compact-summary`, payload: { snapshot_id: SNAPSHOT } };
    expect((await app.inject(request)).statusCode).toBe(409);
    start.mockRejectedValue(new CompactSummaryError('Session not found', 404));
    expect((await app.inject(request)).statusCode).toBe(404);
  });

  it('treats physical session IDs as opaque', async () => {
    const status = vi.spyOn(compactSummaryService, 'status').mockResolvedValue({ operation: null, available: false, reason: 'Resume first' });
    expect((await app.inject('/api/sessions/agent-abc123/compact-summary')).statusCode).toBe(200);
    expect(status).toHaveBeenCalledWith('agent-abc123');
  });
});
