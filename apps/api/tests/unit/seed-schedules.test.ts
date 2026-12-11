import { describe, expect, it, vi } from 'vitest';
import type { Client } from 'pg';
import { seedSchedules } from '../../db/seed/schedules';

describe('seedSchedules', () => {
  function mockQuery(existing = false) {
    return vi.fn(async (sql: string, params: unknown[]) => {
      if (sql.startsWith('SELECT id FROM kdag.job_definitions')) {
        return { rows: [{ id: `definition-${params[0]}` }] };
      }
      if (sql.includes('INSERT INTO kdag.schedules')) {
        return { rows: existing ? [] : [{ id: params[0] }] };
      }
      throw new Error(`Unexpected schedule query: ${sql}`);
    });
  }

  it('creates the ping schedule with its target input and fixed interval', async () => {
    const query = mockQuery();

    await seedSchedules({ query } as unknown as Client);

    const [sql, params] = query.mock.calls.find(([sql, params]) =>
      sql.includes('INSERT INTO kdag.schedules') && params[0] === '01a13597-a080-7338-94b7-6e1040734d99')!;
    expect(sql).toContain('ON CONFLICT (id) DO NOTHING');
    expect(params[0]).toBe('01a13597-a080-7338-94b7-6e1040734d99');
    expect(params[4]).toBe('@every 1m');
    expect(params[6]).toBe('definition-ping-active-sessions');
    expect(JSON.parse(params[7] as string)).toEqual({
      definition_key: 'ping-active-sessions',
      inputs: { targets: '{"include":["all"],"exclude":[],"quiet_hours":{"enabled":true,"start":"20:00","timezone":"America/Chicago"}}' },
    });
    expect(params[9]).toBe('skip');
  });

  it('leaves an existing schedule untouched', async () => {
    const query = mockQuery(true);

    await seedSchedules({ query } as unknown as Client);

    const inserts = query.mock.calls.filter(([sql]) => sql.includes('INSERT INTO kdag.schedules'));
    expect(inserts.length).toBeGreaterThanOrEqual(2);
    for (const [sql] of inserts) expect(sql).toContain('ON CONFLICT (id) DO NOTHING');
  });

  it('seeds hourly browser capture against its own definition', async () => {
    const query = mockQuery();
    await seedSchedules({ query } as unknown as Client);
    const [, params] = query.mock.calls.find(([sql, params]) =>
      sql.includes('INSERT INTO kdag.schedules') && params[6] === 'definition-capture-browser-tabs')!;
    expect(params[4]).toBe('0 * * * *');
    expect(JSON.parse(params[7] as string)).toMatchObject({ definition_key: 'capture-browser-tabs' });
  });
});
