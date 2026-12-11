import { Client } from 'pg';
import { expect, it } from 'vitest';
import { TEST_DATABASE_URL } from '../setup';
import {
  browserMigrationFiles,
  browserMigrationSQL,
} from '../helpers/browser-tabs-fixture';
import { persistScan, type Scan } from '../../src/services/browser-tab-store';
it('reuses states across captures while retaining their exact historical title and URL', async () => {
  const db = new Client({ connectionString: TEST_DATABASE_URL });
  await db.connect();
  await db.query('BEGIN');
  try {
    const schema = 'review_storage_' + Date.now();
    for (const file of browserMigrationFiles)
      await db.query(browserMigrationSQL(file, schema));
    const client = {
      query: (sql: string, params: any[]) =>
        db.query(sql.replaceAll('browser.', schema + '.'), params),
    };
    const sample: Scan = {
      machine: 'test-storage',
      chrome_launch: 'launch',
      observed_at: new Date(),
      front_window_id: 'w',
      source: 'manual',
      outcome: 'ok',
      message: null,
      tabs: [
        {
          tab_id: '1',
          window_id: 'w',
          window_position: 1,
          tab_position: 1,
          title: 'Docs',
          url: 'https://example.com/docs',
          selected: true,
        },
      ],
    };
    const first = await persistScan(client as any, sample);
    const repeat = await persistScan(client as any, sample);
    expect(first.state_ids).toEqual(repeat.state_ids);
    const next = await persistScan(client as any, {
      ...sample,
      tabs: [
        { ...sample.tabs[0], title: 'New', url: 'https://example.com/new' },
      ],
    });
    expect(first.state_ids).not.toEqual(next.state_ids);
    expect(
      (
        await client.query(
          'SELECT exact_url FROM browser.tab_states WHERE id=$1',
          [first.state_ids[0]],
        )
      ).rows[0].exact_url,
    ).toBe('https://example.com/docs');
  } finally {
    await db.query('ROLLBACK');
    await db.end();
  }
});

it('upgrades legacy removals without unlinking pages still visible on another machine or recaptured later', async () => {
  const db = new Client({ connectionString: TEST_DATABASE_URL });
  await db.connect();
  await db.query('BEGIN');
  try {
    const schema = 'review_library_upgrade_' + Date.now();
    const migration = '20261205120000_browser_page_library_actions.sql';
    for (const name of browserMigrationFiles.slice(
      0,
      browserMigrationFiles.indexOf(migration),
    )) {
      await db.query(browserMigrationSQL(name, schema));
    }
    const client = {
      query: (sql: string, params: unknown[]) =>
        db.query(sql.replaceAll('browser.', schema + '.'), params),
    };
    const seed = (machine: string, date: string, paths: string[]) =>
      persistScan(client as any, {
        machine,
        chrome_launch: 'fixture-launch',
        observed_at: new Date(date),
        front_window_id: 'w1',
        source: 'manual',
        outcome: 'ok',
        message: null,
        tabs: paths.map((path, i) => ({
          tab_id: String(i + 1),
          window_id: 'w1',
          window_position: 1,
          tab_position: i + 1,
          title: path,
          url: 'https://upgrade.test/' + path,
          selected: i === 0,
        })),
      });
    await seed('a', '2026-12-01T18:00:00Z', [
      'deleted',
      'shared',
      'recaptured',
    ]);
    await seed('b', '2026-12-01T18:00:00Z', ['shared']);
    const folder = (
      await db.query(
        `INSERT INTO ${schema}.topics(name) VALUES('Work') RETURNING id`,
      )
    ).rows[0].id;
    await db.query(
      `INSERT INTO ${schema}.page_topics(page_id,topic_id) SELECT id,$1 FROM ${schema}.pages`,
      [folder],
    );
    await db.query(`INSERT INTO ${schema}.library_removals(machine,page_id,removed_at)
      SELECT 'a',id,'2026-12-02T18:00:00Z' FROM ${schema}.pages`);
    await seed('a', '2026-12-03T18:00:00Z', ['recaptured']);
    await db.query(browserMigrationSQL(migration, schema));
    const { rows } = await db.query(
      `SELECT p.latest_title FROM ${schema}.pages p JOIN ${schema}.page_topics pt ON pt.page_id=p.id ORDER BY p.latest_title`,
    );
    expect(rows.map((page) => page.latest_title)).toEqual([
      'recaptured',
      'shared',
    ]);
    await db.query(browserMigrationSQL(migration, schema, true));
    await db.query(browserMigrationSQL(migration, schema));
  } finally {
    await db.query('ROLLBACK');
    await db.end();
  }
});
