import { query } from '../db/client';
import { transaction } from './browser-tab-store';

export async function latestTabs(machine: string) {
  // Errors keep the last known list with its original observation time. A known
  // Chrome closure supersedes it, including a successful zero-window scan.
  const captures = await query(
    `SELECT * FROM browser.captures WHERE machine=$1 ORDER BY observed_at DESC,id DESC LIMIT 1`,
    [machine],
  );
  const current = (
    await query(
      `SELECT * FROM browser.captures WHERE machine=$1 AND outcome IN ('ok','closed') ORDER BY observed_at DESC,id DESC LIMIT 1`,
      [machine],
    )
  )[0] as any;
  const tabs =
    current?.outcome === 'ok'
      ? await query(
          `SELECT s.id AS state_id,s.page_id,t.chrome_tab_id AS tab_id,t.chrome_launch,
    s.chrome_window_id AS window_id,s.window_position,s.tab_position,s.title_at_capture AS title,s.exact_url AS url,
    p.identity_url,p.host,ci.selected_in_window AS selected,(s.chrome_window_id=$2) AS front_window,
    coalesce((SELECT jsonb_agg(jsonb_build_object('id',tp.id,'name',tp.name) ORDER BY pt.position,tp.id)
      FROM browser.page_topics pt JOIN browser.topics tp ON tp.id=pt.topic_id WHERE pt.page_id=p.id),'[]') AS topics
    FROM browser.capture_items ci JOIN browser.tab_states s ON s.id=ci.state_id JOIN browser.tabs t ON t.id=s.tab_id
    JOIN browser.pages p ON p.id=s.page_id WHERE ci.capture_id=$1 ORDER BY s.window_position,s.tab_position`,
          [current.id, current.front_window_id],
        )
      : [];
  return { ...current, tabs, latest_attempt: captures[0] || null };
}

export async function listTopics() {
  return query(`WITH RECURSIVE descendants(root,id) AS (
    SELECT id,id FROM browser.topics UNION ALL SELECT d.root,t.id FROM descendants d JOIN browser.topics t ON t.parent_id=d.id
  ) SELECT t.*,count(DISTINCT pt.page_id)::int AS page_count FROM browser.topics t
    LEFT JOIN descendants d ON d.root=t.id LEFT JOIN browser.page_topics pt ON pt.topic_id=d.id
    GROUP BY t.id ORDER BY t.position,lower(t.name),t.id`);
}
export async function saveTopic(input: {
  id?: string;
  name: string;
  parent_id: string | null;
  position: number;
}) {
  if (
    !input.name?.trim() ||
    input.name.trim().length > 120 ||
    !Number.isInteger(input.position) ||
    input.position < 0
  )
    throw Error('Enter a topic name and valid position.');
  return transaction(async (db) => {
    // Acquire before the DML snapshot as well as in the defensive DB trigger.
    await db.query(
      "SELECT pg_advisory_xact_lock(hashtextextended('browser.topic-tree',0))",
    );
    const result = input.id
      ? await db.query(
          'UPDATE browser.topics SET name=$2,parent_id=$3,position=$4 WHERE id=$1 RETURNING *',
          [input.id, input.name.trim(), input.parent_id, input.position],
        )
      : await db.query(
          'INSERT INTO browser.topics(name,parent_id,position) VALUES($1,$2,$3) RETURNING *',
          [input.name.trim(), input.parent_id, input.position],
        );
    if (!result.rows[0]) throw Error('Topic not found.');
    return result.rows[0];
  });
}
export async function deleteTopic(id: string) {
  return transaction(async (db) => {
    await db.query(
      "SELECT pg_advisory_xact_lock(hashtextextended('browser.topic-tree',0))",
    );
    if (
      (
        await db.query(
          'SELECT 1 FROM browser.topics WHERE parent_id=$1 LIMIT 1',
          [id],
        )
      ).rowCount
    )
      throw Error('Move or remove child topics first.');
    const result = await db.query(
      'DELETE FROM browser.topics WHERE id=$1 RETURNING id',
      [id],
    );
    if (!result.rowCount) throw Error('Topic not found.');
    return { deleted: true };
  });
}
export async function pageMembership(
  page: string,
  topic: string,
  position: number,
  remove = false,
) {
  if (!Number.isInteger(position) || position < 0)
    throw Error('Invalid membership position.');
  return transaction(async (db) => {
    await db.query("SELECT pg_advisory_xact_lock(hashtextextended('browser.topic-tree',0))");
    if (!remove && !(await db.query('SELECT 1 WHERE browser.page_visible($1)', [page])).rowCount)
      throw Error('This page is no longer in the library.');
    if (remove)
      await db.query(
        'DELETE FROM browser.page_topics WHERE page_id=$1 AND topic_id=$2',
        [page, topic],
      );
    else
      await db.query(
        `INSERT INTO browser.page_topics(page_id,topic_id,position) VALUES($1,$2,$3)
      ON CONFLICT(page_id,topic_id) DO UPDATE SET position=excluded.position`,
        [page, topic, position],
      );
    return { saved: true };
  });
}

export type SearchScope = 'open' | 'parked' | 'topics' | 'history' | 'all';
export async function topicPages(machine: string, topic: string) {
  const latest = await latestTabs(machine);
  if (topic === 'none') {
    const unique = new Map<string, unknown>();
    for (const tab of latest.tabs as any[])
      if (!tab.topics.length)
        unique.set(String(tab.page_id), {
          ...tab,
          title: tab.title,
          scope: 'open',
        });
    return {
      pages: [...unique.values()].slice(0, 500),
      truncated: unique.size > 500,
      observed_at: latest.observed_at,
    };
  }
  const rows = await query(
    `WITH RECURSIVE tree AS (SELECT id FROM browser.topics WHERE id=$1
    UNION ALL SELECT t.id FROM browser.topics t JOIN tree d ON t.parent_id=d.id)
    SELECT p.id AS page_id,p.latest_title AS title,p.identity_url AS url,p.host,min(pt.position) FILTER (WHERE pt.topic_id IN (SELECT id FROM tree)) AS position,
      jsonb_agg(jsonb_build_object('id',t.id::text,'name',t.name) ORDER BY pt.position,t.id) AS topics
    FROM browser.pages p JOIN browser.page_topics pt ON pt.page_id=p.id JOIN browser.topics t ON t.id=pt.topic_id
    WHERE EXISTS(SELECT FROM browser.page_topics assigned WHERE assigned.page_id=p.id AND assigned.topic_id IN (SELECT id FROM tree))
    GROUP BY p.id ORDER BY position,p.id LIMIT 501`,
    [topic],
  );
  const open = new Map(
    (latest.tabs as any[]).map((t) => [String(t.page_id), t]),
  );
  return {
    pages: rows.slice(0, 500).map((row: any) => ({
      ...row,
      ...(open.get(String(row.page_id)) || {}),
      scope: open.has(String(row.page_id)) ? 'open' : 'topics',
    })),
    truncated: rows.length > 500,
  };
}
export async function searchTabs(
  machine: string,
  text: string,
  scope: SearchScope,
  topic?: string,
  capturedOnly = false,
) {
  if (
    text.length > 200 ||
    !['open', 'parked', 'topics', 'history', 'all'].includes(scope)
  )
    throw Error('Invalid search scope or query.');
  const pattern = '%' + text.replace(/[\\%_]/g, '\\$&') + '%';
  const latest = (
    await query<{ id: string; outcome: string }>(
      `SELECT id,outcome FROM browser.captures WHERE machine=$1 AND outcome IN ('ok','closed') ORDER BY observed_at DESC,id DESC LIMIT 1`,
      [machine],
    )
  )[0];
  const open = latest?.outcome === 'ok' ? latest.id : null;
  // Each result has a concrete action target. History is deduplicated by page,
  // while open tabs retain their IDs and parked copies share one restore action.
  const rows = await query<any>(
    `WITH RECURSIVE descendants(root,id) AS (
    SELECT id,id FROM browser.topics UNION ALL SELECT d.root,t.id FROM descendants d JOIN browser.topics t ON t.parent_id=d.id
  ), matched AS (
    SELECT p.* FROM browser.pages p WHERE p.identity_url ILIKE $1 OR p.latest_title ILIKE $1
      OR EXISTS(SELECT FROM browser.tab_states s WHERE s.page_id=p.id AND (s.exact_url ILIKE $1 OR s.title_at_capture ILIKE $1))
      OR EXISTS(SELECT FROM browser.page_topics pt JOIN descendants d ON d.id=pt.topic_id JOIN browser.topics t ON t.id=d.root WHERE pt.page_id=p.id AND t.name ILIKE $1)
  ), results AS (
    SELECT 'open' AS scope,p.id AS page_id,p.latest_title AS title,s.exact_url AS url,p.host,s.id AS state_id,
      NULL::uuid AS batch_id,NULL::bigint AS parking_window_id,NULL::bigint AS original_state_id,s.window_position,s.tab_position,
      NULL::bigint AS topic_id,0 AS position,1 AS copies
      FROM matched p JOIN browser.tab_states s ON s.page_id=p.id JOIN browser.capture_items ci ON ci.state_id=s.id WHERE ci.capture_id=$2
    UNION ALL
    (SELECT DISTINCT ON (b.id,s.exact_url) 'parked',p.id,s.title_at_capture,s.exact_url,p.host,s.id,b.id,w.id,i.original_state_id,
      s.window_position,s.tab_position,NULL::bigint,0,(count(*) OVER (PARTITION BY b.id,s.exact_url))::int
      FROM matched p JOIN browser.tab_states s ON s.page_id=p.id JOIN browser.parking_items i ON i.original_state_id=s.id
      JOIN browser.parking_windows w ON w.id=i.parking_window_id JOIN browser.parking_batches b ON b.id=w.batch_id
      WHERE NOT $5::boolean AND b.machine=$3 AND b.finished_at IS NULL AND i.status IN ('closed','restoring')
      ORDER BY b.id,s.exact_url,(i.status='restoring') DESC,s.window_position,s.tab_position,s.id)
    UNION ALL
    SELECT 'topics',NULL::bigint,t.name,''::text,''::text,NULL::bigint,NULL::uuid,NULL::bigint,NULL::bigint,NULL::integer,NULL::integer,t.id,t.position,1
      FROM browser.topics t WHERE t.name ILIKE $1
    UNION ALL
    SELECT 'history',p.id,p.latest_title,p.identity_url,p.host,NULL::bigint,NULL::uuid,NULL::bigint,NULL::bigint,NULL::integer,NULL::integer,NULL::bigint,0,1
      FROM matched p WHERE EXISTS(SELECT FROM browser.tab_states s JOIN browser.capture_items ci ON ci.state_id=s.id
        JOIN browser.captures c ON c.id=ci.capture_id
        LEFT JOIN browser.library_removals r ON r.machine=c.machine AND r.page_id=s.page_id
        WHERE s.page_id=p.id AND c.machine=$3 AND (NOT $5::boolean OR r.removed_at IS NULL OR c.observed_at>r.removed_at))
  ) SELECT filtered.*,totals.counts FROM
    (SELECT coalesce(jsonb_object_agg(scope,n),'{}') AS counts FROM (SELECT scope,count(*)::int n FROM results GROUP BY scope) grouped) totals
    LEFT JOIN LATERAL (SELECT * FROM results WHERE ($4='all' OR scope=$4)
      ORDER BY scope,position,window_position,tab_position,page_id LIMIT 501) filtered ON true`,
    [pattern, open, machine, scope, capturedOnly],
  );
  const matches = rows.filter((row) => row.scope);
  return {
    results: matches.slice(0, 500).map(({ counts, ...row }) => row),
    counts: rows[0]?.counts || {},
    truncated: matches.length > 500,
  };
}
