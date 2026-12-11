import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import { query } from '../db/client';
import { transaction } from './browser-tab-store';

export type CollectionItem = { kind: 'folder' | 'page'; id: string };
export type MoveItem = {
  item: CollectionItem;
  source: string | null;
  destination: string | null;
  before?: CollectionItem | null;
};

function checkId(value: unknown): asserts value is string {
  if (typeof value !== 'string' || !/^[1-9]\d{0,18}$/.test(value))
    throw Error('Choose a valid folder or page.');
}

function checkItem(item: CollectionItem) {
  if (!item || !['folder', 'page'].includes(item.kind))
    throw Error('Choose a folder or page.');
  checkId(item.id);
}

function sameItem(a: CollectionItem, b: CollectionItem) {
  return a.kind === b.kind && a.id === b.id;
}

async function lockTree(db: PoolClient) {
  await db.query(
    "SELECT pg_advisory_xact_lock(hashtextextended('browser.topic-tree',0))",
  );
}

async function requireFolder(db: PoolClient, id: string | null) {
  if (id === null) return;
  checkId(id);
  if (
    !(await db.query('SELECT id FROM browser.topics WHERE id=$1', [id]))
      .rowCount
  )
    throw Error('This collection is no longer available.');
}

async function contents(db: PoolClient, parent: string | null) {
  return (
    await db.query<CollectionItem & { position: number }>(
      `SELECT 'folder' AS kind,id,position FROM browser.topics WHERE parent_id IS NOT DISTINCT FROM $1
     UNION ALL SELECT 'page',page_id,position FROM browser.page_topics WHERE topic_id=$1
     ORDER BY position,kind,id`,
      [parent],
    )
  ).rows;
}

export async function collectionPages(id: string, machine: string) {
  checkId(id);
  return query(
    `WITH latest AS (
      SELECT id FROM browser.captures WHERE machine=$2 AND outcome IN ('ok','closed')
      ORDER BY observed_at DESC,id DESC LIMIT 1
    ) SELECT p.id AS page_id,p.host,p.latest_title AS title,p.identity_url AS url,pt.position,
      EXISTS(SELECT FROM latest l JOIN browser.capture_items ci ON ci.capture_id=l.id
        JOIN browser.tab_states s ON s.id=ci.state_id WHERE s.page_id=p.id) AS open_now
    FROM browser.page_topics pt JOIN browser.pages p ON p.id=pt.page_id
    WHERE pt.topic_id=$1 ORDER BY pt.position,p.id`,
    [id, machine],
  );
}

export async function placePages(
  collection: string,
  pageIds: string[],
  remove = false,
  undoToken?: string,
) {
  checkId(collection);
  if (!Array.isArray(pageIds) || !pageIds.length)
    throw Error('Choose at least one page.');
  if (
    undoToken !== undefined &&
    (typeof undoToken !== 'string' ||
      !/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(undoToken))
  )
    throw Error('Choose a valid placement to undo.');
  const ids = [...new Set(pageIds)];
  ids.forEach(checkId);
  return transaction(async (db) => {
    await lockTree(db);
    await requireFolder(db, collection);
    if (remove) {
      const res = await db.query(
        'DELETE FROM browser.page_topics WHERE topic_id=$1 AND page_id=ANY($2::bigint[]) AND ($3::uuid IS NULL OR placement_token=$3)',
        [collection, ids, undoToken ?? null],
      );
      return { removed: res.rowCount };
    }
    const {
      rows: [visible],
    } = await db.query(
      'SELECT count(*)::int AS count FROM unnest($1::bigint[]) p(id) WHERE browser.page_visible(p.id)',
      [ids],
    );
    if (visible.count !== ids.length)
      throw Error('A selected page is no longer in the library.');
    const existing = await contents(db, collection);
    const position = (existing.at(-1)?.position ?? -1) + 1;
    const placementToken = randomUUID();
    const res = await db.query(
      `INSERT INTO browser.page_topics(topic_id,page_id,position,placement_token)
        SELECT $1,id,($3::integer+ord-1)::integer,$4 FROM unnest($2::bigint[]) WITH ORDINALITY AS p(id,ord)
        ON CONFLICT(topic_id,page_id) DO NOTHING RETURNING page_id`,
      [collection, ids, position, placementToken],
    );
    return {
      inserted: res.rows.map((row) => String(row.page_id)),
      placed: res.rowCount,
      undo_token: placementToken,
    };
  });
}

export async function moveCollectionItem(input: MoveItem) {
  checkItem(input.item);
  if (input.before) checkItem(input.before);
  const { item, source, destination, before } = input;
  if (source !== null) checkId(source);
  if (destination !== null) checkId(destination);
  if (item.kind === 'page' && (source === null || destination === null))
    throw Error('Pages belong inside a collection.');
  return transaction(async (db) => {
    await lockTree(db);
    await requireFolder(db, destination);
    const from = await contents(db, source);
    if (!from.some((row) => sameItem(row, item)))
      throw Error('This item has already moved. Refresh the folder.');
    if (source === destination && before && sameItem(item, before))
      return { moved: true };
    const target =
      source === destination ? from : await contents(db, destination);
    const order = target.filter((row) => !sameItem(row, item));
    const index = before
      ? order.findIndex((row) => sameItem(row, before))
      : order.length;
    if (index < 0)
      throw Error('The destination has changed. Refresh the folder.');
    if (source !== destination) {
      if (item.kind === 'folder') {
        await db.query('UPDATE browser.topics SET parent_id=$1 WHERE id=$2', [
          destination,
          item.id,
        ]);
      } else {
        await db.query(
          'INSERT INTO browser.page_topics(topic_id,page_id) VALUES($1,$2) ON CONFLICT DO NOTHING',
          [destination, item.id],
        );
        await db.query(
          'DELETE FROM browser.page_topics WHERE topic_id=$1 AND page_id=$2',
          [source, item.id],
        );
        if (!before && target.some((row) => sameItem(row, item)))
          return { moved: true };
      }
    }
    const sorted: CollectionItem[] = [
      ...order.slice(0, index),
      item,
      ...order.slice(index),
    ];
    const values = [JSON.stringify(sorted)];
    await db.query(
      `UPDATE browser.topics f SET position=x.ord-1 FROM jsonb_array_elements($1::jsonb) WITH ORDINALITY AS x(v,ord)
      WHERE x.v->>'kind'='folder' AND f.id=(x.v->>'id')::bigint AND f.position<>x.ord-1`,
      values,
    );
    await db.query(
      `UPDATE browser.page_topics p SET position=x.ord-1 FROM jsonb_array_elements($1::jsonb) WITH ORDINALITY AS x(v,ord)
      WHERE x.v->>'kind'='page' AND p.topic_id=$2 AND p.page_id=(x.v->>'id')::bigint AND p.position<>x.ord-1`,
      [...values, destination],
    );
    return { moved: true };
  });
}

export async function saveCollection(
  name: string,
  parent: string | null,
  id?: string,
) {
  if (typeof name !== 'string' || !name.trim() || name.trim().length > 120)
    throw Error('Enter a collection name of 1 to 120 characters.');
  if (id) checkId(id);
  return transaction(async (db) => {
    await lockTree(db);
    if (id) {
      const row = (
        await db.query(
          'UPDATE browser.topics SET name=$1 WHERE id=$2 RETURNING *',
          [name.trim(), id],
        )
      ).rows[0];
      if (!row) throw Error('This collection is no longer available.');
      return row;
    }
    await requireFolder(db, parent);
    const list = await contents(db, parent);
    return (
      await db.query(
        'INSERT INTO browser.topics(name,parent_id,position) VALUES($1,$2,$3) RETURNING *',
        [name.trim(), parent, (list.at(-1)?.position ?? -1) + 1],
      )
    ).rows[0];
  });
}
