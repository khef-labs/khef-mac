import { describe, expect, it, vi } from 'vitest';
import type { Client } from 'pg';
import { seedSchedules } from '../../db/seed/schedules';

describe('seedSchedules', () => {
  it('creates the ping schedule with its target input and fixed interval', async () => {
    const query = vi.fn()
      .mockResolvedValueOnce({ rows: [{ id: 'definition-id' }] })
      .mockResolvedValueOnce({ rows: [{ id: 'schedule-id' }] });

    await seedSchedules({ query } as unknown as Client);

    expect(query).toHaveBeenCalledTimes(2);
    const [sql, params] = query.mock.calls[1] as [string, unknown[]];
    expect(sql).toContain('ON CONFLICT (id) DO NOTHING');
    expect(params[0]).toBe('01a13597-a080-7338-94b7-6e1040734d99');
    expect(params[4]).toBe('@every 1m');
    expect(params[6]).toBe('definition-id');
    expect(JSON.parse(params[7] as string)).toEqual({
      definition_key: 'ping-active-sessions',
      inputs: { targets: '{"include":["all"],"exclude":[],"quiet_hours":{"enabled":true,"start":"20:00","timezone":"America/Chicago"}}' },
    });
    expect(params[9]).toBe('skip');
  });

  it('leaves an existing schedule untouched', async () => {
    const query = vi.fn()
      .mockResolvedValueOnce({ rows: [{ id: 'definition-id' }] })
      .mockResolvedValueOnce({ rows: [] });

    await seedSchedules({ query } as unknown as Client);

    expect(query).toHaveBeenCalledTimes(2);
    expect(query.mock.calls[1][0]).toContain('ON CONFLICT (id) DO NOTHING');
  });
});
