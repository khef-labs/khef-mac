import { randomUUID } from 'node:crypto';
import { hostname } from 'node:os';
import type { PoolClient } from 'pg';
import { query } from '../db/client';
import { pageIdentity, persistScan, transaction } from './browser-tab-store';
import { scanChrome } from './browser-tabs';

export async function libraryVersion(captureId?: string) {
  const [row] = await query<{ revision: string }>(
    'SELECT revision FROM browser.library_catalog_revision WHERE singleton',
  );
  return (captureId || 'empty') + ':' + row.revision;
}

export async function libraryPages(machine: string) {
  return query(
    `WITH latest AS (
      SELECT id FROM browser.captures WHERE machine=$1 AND outcome IN ('ok','closed')
      ORDER BY observed_at DESC,id DESC LIMIT 1
    ), samples AS (
      -- A page counts once per snapshot even if several windows contain it.
      SELECT DISTINCT ON (s.page_id,c.observed_at,c.id)
        s.page_id,c.id AS capture_id,c.observed_at,s.id AS state_id
      FROM browser.captures c JOIN browser.capture_items ci ON ci.capture_id=c.id
      JOIN browser.tab_states s ON s.id=ci.state_id WHERE c.machine=$1
      ORDER BY s.page_id,c.observed_at DESC,c.id DESC,s.window_position,s.tab_position
    ), observed AS (
      SELECT DISTINCT ON (page_id) page_id,state_id,capture_id,
        min(observed_at) OVER history AS first_seen_at,
        max(observed_at) OVER history AS last_seen_at,
        count(*) OVER history AS seen_count
      FROM samples WINDOW history AS (PARTITION BY page_id)
      ORDER BY page_id,observed_at DESC,capture_id DESC
    )
    SELECT o.page_id,s.exact_url AS url,s.title_at_capture AS title,p.host,
      o.first_seen_at,o.last_seen_at,o.seen_count::int,coalesce(o.capture_id=(SELECT id FROM latest),false) AS is_open,
      coalesce((SELECT jsonb_agg(jsonb_build_object('id',tp.id::text,'name',tp.name) ORDER BY pt.position,tp.id)
        FROM browser.page_topics pt JOIN browser.topics tp ON tp.id=pt.topic_id WHERE pt.page_id=p.id),'[]') AS topics
    FROM observed o JOIN browser.pages p ON p.id=o.page_id JOIN browser.tab_states s ON s.id=o.state_id
    LEFT JOIN browser.library_removals r ON r.machine=$1 AND r.page_id=o.page_id
    WHERE r.removed_at IS NULL OR o.last_seen_at>r.removed_at
    ORDER BY p.host,s.title_at_capture,o.page_id`,
    [machine],
  );
}

function assertLocal(machine: string) {
  if (machine !== hostname())
    throw Error('Choose a captured page on this Mac.');
}

async function lockMachine(db: PoolClient, machine: string) {
  await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [
    'browser.capture-machine:' + machine,
  ]);
}

// Collections are shared between machines. A page leaves its collections only
// when deletion removes its final visible library entry.
async function saveRemovedMemberships(
  db: PoolClient,
  machine: string,
  ids: string[],
) {
  await db.query(
    `DELETE FROM browser.removed_page_topics WHERE machine=$1 AND page_id=ANY($2::bigint[])`,
    [machine, ids],
  );
  await db.query(
    `WITH removed AS (
      DELETE FROM browser.page_topics pt WHERE pt.page_id=ANY($2::bigint[]) AND NOT browser.page_visible(pt.page_id)
      RETURNING page_id,topic_id,position
    )
    INSERT INTO browser.removed_page_topics(machine,page_id,topic_id,position)
    SELECT $1,page_id,topic_id,position FROM removed`,
    [machine, ids],
  );
}

export async function deleteLibraryPages(machine: string, pageIds: string[]) {
  assertLocal(machine);
  if (
    !Array.isArray(pageIds) ||
    !pageIds.length ||
    pageIds.some((id) => typeof id !== 'string' || !/^[1-9]\d*$/.test(id))
  )
    throw Error('Choose captured pages to delete.');
  const ids = [...new Set(pageIds)];
  const result = await transaction(async (db) => {
    await lockMachine(db, machine);
    const { rows } = await db.query(
      `SELECT p.identity_url FROM browser.pages p WHERE p.id=ANY($2::bigint[]) AND browser.page_visible(p.id,$1)`,
      [machine, ids],
    );
    if (rows.length !== ids.length)
      throw Error('One or more captured pages are no longer in this library.');
    const scan = await scanChrome(machine);
    await persistScan(db, scan);
    if (scan.outcome !== 'ok' && scan.outcome !== 'closed')
      return { error: scan.message || 'Could not check which tabs are open.' };
    const open = new Set(scan.tabs.map((tab) => pageIdentity(tab.url)));
    if (rows.some((page) => open.has(page.identity_url)))
      return {
        error: 'A selected page is open in Chrome. Close it before deleting.',
      };
    await db.query(
      "SELECT pg_advisory_xact_lock(hashtextextended('browser.topic-tree',0))",
    );
    const token = randomUUID();
    await db.query(
      `INSERT INTO browser.library_removals(machine,page_id,removed_at,undo_token)
       SELECT $1,id,clock_timestamp(),$3 FROM unnest($2::bigint[]) id
       ON CONFLICT(machine,page_id) DO UPDATE SET removed_at=excluded.removed_at,undo_token=excluded.undo_token`,
      [machine, ids, token],
    );
    await saveRemovedMemberships(db, machine, ids);
    return { removed: ids.length, undo_token: token };
  });
  if (result.undo_token === undefined) throw Error(result.error);
  return result;
}

export async function undoLibraryDelete(machine: string, token: string) {
  assertLocal(machine);
  if (
    typeof token !== 'string' ||
    !/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(token)
  )
    throw Error('Invalid page deletion.');
  return transaction(async (db) => {
    await lockMachine(db, machine);
    await db.query(
      "SELECT pg_advisory_xact_lock(hashtextextended('browser.topic-tree',0))",
    );
    const { rows } = await db.query(
      `SELECT r.page_id FROM browser.library_removals r
       WHERE machine=$1 AND undo_token=$2 AND NOT EXISTS (
         SELECT FROM browser.tab_states s JOIN browser.capture_items ci ON ci.state_id=s.id
         JOIN browser.captures c ON c.id=ci.capture_id
         WHERE c.machine=r.machine AND s.page_id=r.page_id AND c.observed_at>r.removed_at
       ) FOR UPDATE`,
      [machine, token],
    );
    const ids = rows.map((r) => r.page_id);
    // Whichever Mac brings a page back may undo its last global removal.
    // A subsequent capture starts a new collection lifetime for that page.
    await db.query(
      `INSERT INTO browser.page_topics(page_id,topic_id,position)
       SELECT DISTINCT ON (saved.page_id,saved.topic_id) saved.page_id,saved.topic_id,saved.position
       FROM browser.removed_page_topics saved JOIN browser.library_removals r USING(machine,page_id)
       WHERE saved.page_id=ANY($1::bigint[]) AND NOT EXISTS (
         SELECT FROM browser.tab_states s JOIN browser.capture_items ci ON ci.state_id=s.id
         JOIN browser.captures c ON c.id=ci.capture_id WHERE s.page_id=saved.page_id AND c.observed_at>r.removed_at
       ) ORDER BY saved.page_id,saved.topic_id,r.removed_at DESC
       ON CONFLICT(page_id,topic_id) DO NOTHING`,
      [ids],
    );
    await db.query(
      'DELETE FROM browser.removed_page_topics WHERE page_id=ANY($1::bigint[])',
      [ids],
    );
    // A page captured again is already visible and starts with its new memberships.
    await db.query(
      'DELETE FROM browser.library_removals WHERE machine=$1 AND undo_token=$2',
      [machine, token],
    );
    return { restored: ids.length };
  });
}

export async function removeLibraryPage(pageId: string, machine: string) {
  await deleteLibraryPages(machine, [pageId]);
  return { removed: true };
}
