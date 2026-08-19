/**
 * Unit tests for the connection-acquisition retry in db/client.ts.
 *
 * pg-pool throws 'timeout exceeded when trying to connect' (and 'Connection
 * terminated due to connection timeout') BEFORE any statement reaches the
 * server when it cannot hand out a connection within connectionTimeoutMillis.
 * Under a connection storm a warm connection often frees moments later, so the
 * client retries these specific acquire failures with backoff instead of
 * surfacing a 500. The retry must NOT fire on ordinary query errors (which may
 * have already executed server-side).
 *
 * pg's Pool is mocked so behavior is exercised with no real database.
 */

import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';

const queryMock = vi.hoisted(() => vi.fn());
const connectMock = vi.hoisted(() => vi.fn());
const endMock = vi.hoisted(() => vi.fn());

vi.mock('pg', () => {
  class FakePool {
    query = queryMock;
    connect = connectMock;
    on = vi.fn();
    end = endMock;
  }
  return { Pool: FakePool, PoolClient: class {} };
});

// Imported after the mock is registered.
import pool, { query, querySingle, getClient } from '../../src/db/client';

const ACQUIRE_ERR = () => new Error('timeout exceeded when trying to connect');
const ACQUIRE_ERR_2 = () => new Error('Connection terminated due to connection timeout');

beforeEach(() => {
  queryMock.mockReset();
  connectMock.mockReset();
  endMock.mockReset();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('db client acquire-timeout retry', () => {
  it('retries query() past a transient acquire timeout and resolves', async () => {
    queryMock
      .mockRejectedValueOnce(ACQUIRE_ERR())
      .mockResolvedValueOnce({ rows: [{ ok: 1 }] });

    const rows = await query('SELECT 1');
    expect(rows).toEqual([{ ok: 1 }]);
    expect(queryMock).toHaveBeenCalledTimes(2);
  });

  it('retries on the "Connection terminated" variant too', async () => {
    queryMock
      .mockRejectedValueOnce(ACQUIRE_ERR_2())
      .mockResolvedValueOnce({ rows: [{ ok: 2 }] });

    const rows = await query('SELECT 1');
    expect(rows).toEqual([{ ok: 2 }]);
    expect(queryMock).toHaveBeenCalledTimes(2);
  });

  it('does NOT retry an ordinary query error (could have executed server-side)', async () => {
    queryMock.mockRejectedValueOnce(new Error('duplicate key value violates unique constraint'));

    await expect(query('INSERT ...')).rejects.toThrow(/duplicate key/);
    expect(queryMock).toHaveBeenCalledTimes(1);
  });

  it('gives up after exhausting retries and throws the acquire error', async () => {
    queryMock.mockRejectedValue(ACQUIRE_ERR());

    await expect(query('SELECT 1')).rejects.toThrow(/timeout exceeded when trying to connect/);
    // 1 initial + 3 retries = 4 attempts.
    expect(queryMock).toHaveBeenCalledTimes(4);
  });

  it('querySingle() also retries and returns the first row', async () => {
    queryMock
      .mockRejectedValueOnce(ACQUIRE_ERR())
      .mockResolvedValueOnce({ rows: [{ id: 'abc' }] });

    const row = await querySingle<{ id: string }>('SELECT id ...');
    expect(row).toEqual({ id: 'abc' });
    expect(queryMock).toHaveBeenCalledTimes(2);
  });

  it('getClient() retries acquisition and returns the client', async () => {
    const fakeClient = { release: vi.fn() };
    connectMock
      .mockRejectedValueOnce(ACQUIRE_ERR())
      .mockResolvedValueOnce(fakeClient);

    const client = await getClient();
    expect(client).toBe(fakeClient);
    expect(connectMock).toHaveBeenCalledTimes(2);
  });

  // The default pool proxy is what the background loops (active-sessions,
  // vector-sync, session-sync) and direct pool.query() callers use, so its
  // query/connect branches must retry too.
  it('default pool.query() retries past an acquire timeout', async () => {
    queryMock
      .mockRejectedValueOnce(ACQUIRE_ERR())
      .mockResolvedValueOnce({ rows: [{ ok: 9 }] });

    const result = await pool.query('SELECT 1');
    expect(result.rows).toEqual([{ ok: 9 }]);
    expect(queryMock).toHaveBeenCalledTimes(2);
  });

  it('default pool.connect() retries past an acquire timeout', async () => {
    const fakeClient = { release: vi.fn() };
    connectMock
      .mockRejectedValueOnce(ACQUIRE_ERR())
      .mockResolvedValueOnce(fakeClient);

    const client = await pool.connect();
    expect(client).toBe(fakeClient);
    expect(connectMock).toHaveBeenCalledTimes(2);
  });

  it('default pool.query() does NOT retry an ordinary error', async () => {
    queryMock.mockRejectedValueOnce(new Error('syntax error at or near "FROM"'));

    await expect(pool.query('SELECT')).rejects.toThrow(/syntax error/);
    expect(queryMock).toHaveBeenCalledTimes(1);
  });

  it('passes through non-wrapped pool members bound to the pool (e.g. end())', async () => {
    // end() is not wrapped; the proxy must still return it bound to the pool so
    // `this` is correct. Calling it should hit the FakePool.end mock.
    endMock.mockResolvedValueOnce(undefined);
    await (pool as any).end();
    expect(endMock).toHaveBeenCalledTimes(1);
  });
});
