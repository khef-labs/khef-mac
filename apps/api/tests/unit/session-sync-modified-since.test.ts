import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import sessionSearchRoutes, { parseModifiedSince } from '../../src/routes/session-search';

describe('session sync modified_since', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    app = Fastify();
    app.register(sessionSearchRoutes, { prefix: '/api/sessions' });
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
  });

  it('accepts RFC 3339 instants with UTC or an explicit offset', () => {
    expect(parseModifiedSince('2026-07-26T12:34:56Z')?.toISOString()).toBe('2026-07-26T12:34:56.000Z');
    expect(parseModifiedSince('2026-07-26T07:34:56-05:00')?.toISOString()).toBe('2026-07-26T12:34:56.000Z');
  });

  it.each([
    'last-30-days',
    '2026-07-26',
    '2026-02-30T00:00:00Z',
    '2026-07-26T25:00:00Z',
  ])('rejects invalid cutoff %s with a 400 response', async (value) => {
    const response = await app.inject({
      method: 'POST',
      url: `/api/sessions/sync?modified_since=${encodeURIComponent(value)}`,
    });

    expect(response.statusCode).toBe(400);
    expect(response.json().error).toContain('modified_since');
  });
});
