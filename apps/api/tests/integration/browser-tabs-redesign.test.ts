import { it, expect } from 'vitest';
import { Client } from 'pg';
import { readFileSync } from 'node:fs';
import { TEST_DATABASE_URL } from '../setup';
import {
  persistScan,
  pageIdentity,
} from '../../src/services/browser-tab-store';
const files = [
  '20261203170000_browser_tabs.sql',
  '20261203180000_unique_browser_tabs.sql',
  '20261204120000_browser_tab_parking.sql',
  '20261204150000_tabs_redesign.sql',
];
const sql = (name: string, schema: string, down = false) => {
  const parts = readFileSync(
    new URL('../../db/migrate/migrations/' + name, import.meta.url),
    'utf8',
  ).split('-- DOWN');
  return parts[down ? 1 : 0]
    .replaceAll('browser.', schema + '.')
    .replace('SCHEMA IF NOT EXISTS browser', 'SCHEMA IF NOT EXISTS ' + schema);
};
it('page identity normalizes only scheme/host/default port and retains destination selectors', () => {
  expect(
    pageIdentity('HTTPS://EXAMPLE.COM:443/a/../b?q=One&q=Two#Section'),
  ).toBe('https://example.com/a/../b?q=One&q=Two#Section');
  expect(pageIdentity('https://example.com/?a=1&b=2')).not.toBe(
    pageIdentity('https://example.com/?b=2&a=1'),
  );
  expect(pageIdentity('chrome://NEWtab/')).toBe('chrome://NEWtab/');
  expect(pageIdentity('file:///tmp/MyFile')).toBe('file:///tmp/MyFile');
});
it('fresh/upgrade schema, attempt history, immutable states, titles, topics and active batch constraints', async () => {
  const client = new Client({ connectionString: TEST_DATABASE_URL });
  await client.connect();
  const s = 'review_redesign_' + Date.now();
  await client.query('BEGIN');
  const db = {
    query: (q: string, p: any[]) =>
      client.query(q.replaceAll('browser.', s + '.'), p),
  } as any;
  try {
    for (const file of files.slice(0, 3)) await client.query(sql(file, s));
    await client.query(
      `INSERT INTO ${s}.tab_parking(machine,instance,phase,kept,items) VALUES('old-prototype','old-launch','parking',1,'[]')`,
    );
    await client.query(
      `INSERT INTO ${s}.tab_captures(observed_at,machine,source,outcome) VALUES(now(),'old-prototype','manual','closed')`,
    );
    await client.query(sql(files[3], s));
    expect(
      (
        await client.query(
          `SELECT count(*)::int n FROM information_schema.tables WHERE table_schema=$1 AND table_type='BASE TABLE'`,
          [s],
        )
      ).rows[0].n,
    ).toBe(10);
    const tab = {
      tab_id: '1',
      window_id: 'w',
      window_position: 1,
      tab_position: 1,
      title: 'Original',
      url: 'https://EXAMPLE.com:443/docs?account=1#part',
      selected: true,
    };
    const sample = {
      machine: 'fixture',
      observed_at: new Date('2026-12-04T12:00Z'),
      chrome_launch: 'a',
      front_window_id: 'w',
      source: 'scheduled',
      outcome: 'ok',
      message: null,
      job_id: '00000000-0000-4000-8000-000000000001',
      tabs: [tab],
    } as any;
    const first = await persistScan(db, sample);
    const repeat = await persistScan(db, {
      ...sample,
      job_id: undefined,
      observed_at: new Date('2026-12-04T13:00Z'),
    });
    expect(first.id).not.toBe(repeat.id);
    expect(first.state_ids).toEqual(repeat.state_ids);
    await persistScan(db, {
      ...sample,
      outcome: 'denied',
      chrome_launch: null,
      tabs: [],
    });
    await persistScan(db, { ...sample, job_id: undefined, chrome_launch: 'b' });
    await persistScan(db, {
      ...sample,
      job_id: undefined,
      observed_at: new Date('2026-12-04T14:00Z'),
      tabs: [{ ...tab, title: 'New title' }],
    });
    await persistScan(db, {
      ...sample,
      job_id: undefined,
      observed_at: new Date('2026-12-04T11:00Z'),
      tabs: [{ ...tab, title: 'Stale title' }],
    });
    expect(
      (await client.query(`SELECT latest_title FROM ${s}.pages`)).rows[0]
        .latest_title,
    ).toBe('New title');
    expect(
      (await client.query(`SELECT count(*)::int n FROM ${s}.tabs`)).rows[0].n,
    ).toBe(2);
    expect(
      (
        await client.query(
          `SELECT title_at_capture FROM ${s}.tab_states WHERE id=$1`,
          [first.state_ids[0]],
        )
      ).rows[0].title_at_capture,
    ).toBe('Original');
    const {
      rows: [root],
    } = await client.query(
      `INSERT INTO ${s}.topics(name) VALUES('Work') RETURNING id`,
    );
    const {
      rows: [child],
    } = await client.query(
      `INSERT INTO ${s}.topics(name,parent_id) VALUES('Docs',$1) RETURNING id`,
      [root.id],
    );
    async function rejected(statement: string, params: any[], code: string) {
      await client.query('SAVEPOINT invalid');
      try {
        await client.query(statement, params);
        throw Error('expected rejection');
      } catch (e: any) {
        expect(e.code).toBe(code);
      } finally {
        await client.query('ROLLBACK TO SAVEPOINT invalid');
      }
    }
    await rejected(`INSERT INTO ${s}.topics(name) VALUES('work')`, [], '23505');
    await rejected(
      `INSERT INTO ${s}.topics(id,parent_id,name) OVERRIDING SYSTEM VALUE VALUES(999,999,'Self')`,
      [],
      '23514',
    );
    await rejected(
      `UPDATE ${s}.topics SET parent_id=$1 WHERE id=$2`,
      [child.id, root.id],
      '23514',
    );
    await rejected(`DELETE FROM ${s}.topics WHERE id=$1`, [root.id], '23503');
    await client.query(
      `INSERT INTO ${s}.parking_batches(machine,phase) VALUES('fixture','preview')`,
    );
    await rejected(
      `INSERT INTO ${s}.parking_batches(machine,phase) VALUES('fixture','parked')`,
      [],
      '23505',
    );
    await client.query(sql(files[3], s, true));
    await client.query(sql(files[3], s));
    expect(
      (await client.query(`SELECT count(*)::int n FROM ${s}.pages`)).rows[0].n,
    ).toBe(0);
  } finally {
    await client.query('ROLLBACK');
    await client.end();
  }
});
