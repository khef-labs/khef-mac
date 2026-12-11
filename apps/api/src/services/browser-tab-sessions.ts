import { hostname } from 'node:os';
import type { PoolClient } from 'pg';
import { getClient, query } from '../db/client';
import { chromeParking } from './chrome-parking';

const uuid = (value: unknown): value is string =>
  typeof value === 'string' &&
  /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value);
const key = (value: unknown): value is string =>
  typeof value === 'string' &&
  /^[1-9][0-9]{0,18}$/.test(value) &&
  BigInt(value) <= 9223372036854775807n;
function text(value: unknown, maximum: number, field: string) {
  if (typeof value !== 'string' || value.length > maximum)
    throw Error(`Invalid ${field}.`);
  return value.trim();
}
export function sessionLabels(value: unknown): string[] {
  if (!Array.isArray(value) || value.length > 20)
    throw Error('Choose up to 20 labels.');
  const labels = value.map((label) => text(label, 60, 'label'));
  if (
    labels.some((label) => !label) ||
    new Set(labels.map((label) => label.toLowerCase())).size !== labels.length
  )
    throw Error('Labels must be nonempty and distinct.');
  return labels;
}
export function sessionMetadata(input: {
  session_name?: unknown;
  session_labels?: unknown;
}) {
  return {
    name:
      input.session_name === undefined
        ? ''
        : text(input.session_name, 160, 'session name'),
    labels:
      input.session_labels === undefined
        ? []
        : sessionLabels(input.session_labels),
  };
}
export async function listSessions(machine = hostname()) {
  const sessions = await query<any>(
    `SELECT s.*,s.id::text,(SELECT count(*)::integer FROM browser.session_kept_tabs k WHERE k.session_id=s.id) AS kept_count,
    (SELECT count(*)::integer FROM browser.parking_batches b WHERE b.saved_session_id=s.id AND b.phase='restored') AS restore_count,
    (SELECT count(*)::integer FROM browser.parking_batches b WHERE b.saved_session_id=s.id) AS restore_attempt_count,
    (SELECT max(finished_at) FROM browser.parking_batches b WHERE b.saved_session_id=s.id AND b.phase='restored') AS last_restored_at,
    coalesce((SELECT jsonb_agg(jsonb_build_object('state_id',k.state_id::text,'page_id',k.page_id::text,'url',k.url,'title',k.title,'reason',k.reason,'window_position',k.window_position,'tab_position',k.tab_position) ORDER BY k.window_position,k.tab_position) FROM browser.session_kept_tabs k WHERE k.session_id=s.id),'[]') AS kept_tabs,
    coalesce((SELECT jsonb_agg(jsonb_build_object('id',w.id::text,'name',w.name,'position',w.position,
      'tabs',coalesce((SELECT jsonb_agg(jsonb_build_object('id',t.id::text,'state_id',t.state_id::text,
        'page_id',t.page_id::text,'title',t.title,'url',t.url,'position',t.position) ORDER BY t.position,t.id)
        FROM browser.session_tabs t WHERE t.window_id=w.id AND t.removed_at IS NULL),'[]')) ORDER BY w.position,w.id)
      FROM browser.session_windows w WHERE w.session_id=s.id),'[]') AS windows
    FROM browser.saved_sessions s WHERE s.deleted_at IS NULL AND s.machine=$1 ORDER BY s.created_at DESC,s.id DESC`,
    [machine],
  );
  return { sessions };
}
type Input = {
  action?: string;
  id?: string;
  name?: string;
  notes?: string;
  labels?: string[];
  window_id?: string;
  tab_id?: string;
  page_ids?: string[];
  position?: number;
  request_id?: string;
  mode?: 'new_windows' | 'current_window';
};
async function addPages(
  db: PoolClient,
  sessionId: string,
  windowId: string,
  input: unknown,
) {
  if (
    !Array.isArray(input) ||
    !input.length ||
    input.length > 500 ||
    input.some((id) => !key(id)) ||
    new Set(input).size !== input.length
  )
    throw Error('Choose up to 500 distinct pages.');
  const count = (
    await db.query(
      `SELECT count(*)::integer n FROM browser.session_tabs t JOIN browser.session_windows w ON w.id=t.window_id WHERE w.session_id=$1 AND t.removed_at IS NULL`,
      [sessionId],
    )
  ).rows[0].n;
  if (count + input.length > 20000)
    throw Error('A session can contain up to 20,000 tabs.');
  const states = (
    await db.query(
      `SELECT s.*,p.pos FROM unnest($1::bigint[]) WITH ORDINALITY p(id,pos)
    CROSS JOIN LATERAL (SELECT s.* FROM browser.tab_states s JOIN browser.capture_items ci ON ci.state_id=s.id
      JOIN browser.captures c ON c.id=ci.capture_id WHERE s.page_id=p.id AND c.machine=$2 AND browser.page_visible(p.id,$2) ORDER BY c.observed_at DESC,s.id DESC LIMIT 1) s`,
      [input, hostname()],
    )
  ).rows;
  if (states.length !== input.length)
    throw Error('Some pages no longer have a captured address.');
  const start = (
    await db.query(
      'SELECT coalesce(max(position),0)::integer n FROM browser.session_tabs WHERE window_id=$1',
      [windowId],
    )
  ).rows[0].n;
  for (const state of states) {
    if (
      !/^(https?:|file:|chrome:\/\/newtab\/|about:blank$)/i.test(
        state.exact_url,
      )
    )
      throw Error('This page cannot be restored.');
    await db.query(
      `INSERT INTO browser.session_tabs(window_id,state_id,page_id,url,title,position)
      VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT(window_id,state_id) DO UPDATE SET removed_at=NULL`,
      [
        windowId,
        state.id,
        state.page_id,
        state.exact_url,
        state.title_at_capture,
        start + Number(state.pos),
      ],
    );
  }
}
export async function sessionAction(input: Input) {
  const allowed = [
    'create',
    'update',
    'copy',
    'delete',
    'add-window',
    'add-tabs',
    'remove-tab',
    'undo-remove-tab',
    'move-tab',
    'move-window',
    'restore',
  ];
  if (!allowed.includes(input.action || ''))
    throw Error('Unknown session action.');
  const action = input.action!;
  if (action !== 'create' && !uuid(input.id))
    throw Error('Choose a saved session.');
  if (input.window_id !== undefined && !key(input.window_id))
    throw Error('Choose a session window.');
  if (input.tab_id !== undefined && !key(input.tab_id))
    throw Error('Choose a session tab.');
  if (
    input.position !== undefined &&
    (!Number.isInteger(input.position) ||
      input.position < 1 ||
      input.position > 20000)
  )
    throw Error('Invalid position.');
  const db = await getClient();
  let workerLock = false;
  try {
    if (action === 'restore') {
      if (!uuid(input.request_id))
        throw Error('A restore request ID is required.');
      workerLock = (
        await db.query(
          'SELECT pg_try_advisory_lock(hashtextextended($1,0)) locked',
          ['browser.parking:' + hostname()],
        )
      ).rows[0].locked;
      if (!workerLock) throw Error('Another Chrome operation is in progress.');
    }
    await db.query('BEGIN');
    await db.query(
      "SELECT pg_advisory_xact_lock(hashtextextended('browser.saved-sessions',0))",
    );
    let session =
      action === 'create'
        ? null
        : (
            await db.query(
              'SELECT * FROM browser.saved_sessions WHERE id=$1 AND deleted_at IS NULL AND machine=$2 FOR UPDATE',
              [input.id, hostname()],
            )
          ).rows[0];
    if (action !== 'create' && !session) throw Error('Session not found.');
    if (action === 'restore') {
      if (
        input.mode !== undefined &&
        !['new_windows', 'current_window'].includes(input.mode)
      )
        throw Error('Choose a restore mode.');
      const replay = (
        await db.query(
          'SELECT id,saved_session_id,machine,restore_mode,restore_scope,phase FROM browser.parking_batches WHERE restore_request_id=$1',
          [input.request_id],
        )
      ).rows[0];
      if (replay) {
        if (
          replay.saved_session_id !== input.id ||
          replay.machine !== hostname()
        )
          throw Error('Restore request belongs to another session.');
        if (
          replay.restore_mode !== (input.mode || 'new_windows') ||
          replay.restore_scope !== (input.window_id || 'all')
        )
          throw Error(
            'Restore request belongs to another window selection or mode.',
          );
        await db.query('COMMIT');
        return {
          id: input.id,
          batch_id: replay.id,
          created: false,
          resume: replay.phase === 'restoring',
        };
      }
      if (
        (
          await db.query(
            "SELECT id FROM browser.parking_batches WHERE machine=$1 AND finished_at IS NULL AND phase<>'parked'",
            [hostname()],
          )
        ).rowCount
      )
        throw Error('Finish the working operation before restoring a session.');
      const windows = (
        await db.query(
          'SELECT * FROM browser.session_windows WHERE session_id=$1 AND ($2::bigint IS NULL OR id=$2) ORDER BY position,id',
          [input.id, input.window_id || null],
        )
      ).rows;
      if (!windows.length) throw Error('Session window not found.');
      const tabs = (
        await db.query(
          `SELECT t.* FROM browser.session_tabs t JOIN browser.session_windows w ON w.id=t.window_id
        WHERE w.session_id=$1 AND t.removed_at IS NULL AND ($2::bigint IS NULL OR w.id=$2) ORDER BY w.position,w.id,t.position,t.id`,
          [input.id, input.window_id || null],
        )
      ).rows;
      if (!tabs.length) throw Error('Add pages before restoring this session.');
      const current =
        input.mode === 'current_window'
          ? await chromeParking('windows', {})
          : null;
      if (current && !current.windows.length)
        throw Error('Open a regular Chrome window first.');
      const batch = (
        await db.query(
          `INSERT INTO browser.parking_batches(machine,phase,purpose,saved_session_id,restore_request_id,restore_mode,restore_scope)
        VALUES($1,'restoring','open-topic',$2,$3,$4,$5) RETURNING id`,
          [
            hostname(),
            input.id,
            input.request_id,
            input.mode || 'new_windows',
            input.window_id || 'all',
          ],
        )
      ).rows[0];
      if (current) {
        const w = (
          await db.query(
            `INSERT INTO browser.parking_windows(batch_id,original_window_id,original_position,restore_launch,restore_window_id)
          VALUES($1,'session-current',1,$2,$3) RETURNING id`,
            [batch.id, current.instance, current.windows[0].id],
          )
        ).rows[0];
        let position = 0;
        for (const tab of tabs)
          await db.query(
            `INSERT INTO browser.parking_items(parking_window_id,original_state_id,status,restore_position)
          VALUES($1,$2,'closed',$3) ON CONFLICT DO NOTHING`,
            [w.id, tab.state_id, ++position],
          );
      } else {
        for (const [position, window] of windows.entries()) {
          const w = (
            await db.query(
              'INSERT INTO browser.parking_windows(batch_id,original_window_id,original_position) VALUES($1,$2,$3) RETURNING id',
              [batch.id, 'session-' + window.id, position + 1],
            )
          ).rows[0];
          let tabPosition = 0;
          for (const tab of tabs.filter((tab) => tab.window_id === window.id)) {
            await db.query(
              `INSERT INTO browser.parking_items(parking_window_id,original_state_id,status,restore_position)
            VALUES($1,$2,'closed',$3)`,
              [w.id, tab.state_id, ++tabPosition],
            );
          }
        }
      }
      await db.query('COMMIT');
      return { id: input.id, batch_id: batch.id, created: true };
    }
    if (action === 'create' || action === 'copy') {
      session = (
        await db.query(
          `INSERT INTO browser.saved_sessions(kind,machine,name,notes,labels,copied_from_id)
        VALUES('custom',$1,$2,$3,$4,$5) RETURNING *`,
          [
            hostname(),
            input.name === undefined
              ? session
                ? (session.name || 'Session') + ' copy'
                : ''
              : text(input.name, 160, 'name'),
            session?.notes || '',
            input.labels === undefined
              ? session?.labels || []
              : sessionLabels(input.labels),
            action === 'copy' ? input.id : null,
          ],
        )
      ).rows[0];
      if (action === 'copy') {
        const windows = (
          await db.query(
            'SELECT * FROM browser.session_windows WHERE session_id=$1 ORDER BY position,id',
            [input.id],
          )
        ).rows;
        for (const window of windows) {
          const copy = (
            await db.query(
              'INSERT INTO browser.session_windows(session_id,name,position) VALUES($1,$2,$3) RETURNING id',
              [session.id, window.name, window.position],
            )
          ).rows[0];
          await db.query(
            `INSERT INTO browser.session_tabs(window_id,state_id,page_id,url,title,position)
            SELECT $1,state_id,page_id,url,title,position FROM browser.session_tabs WHERE window_id=$2 AND removed_at IS NULL`,
            [copy.id, window.id],
          );
        }
      } else {
        const window = (
          await db.query(
            'INSERT INTO browser.session_windows(session_id,position) VALUES($1,1) RETURNING id',
            [session.id],
          )
        ).rows[0];
        if (input.page_ids?.length)
          await addPages(db, session.id, window.id, input.page_ids);
      }
    } else if (action === 'update') {
      await db.query(
        'UPDATE browser.saved_sessions SET name=$2,notes=$3,labels=$4 WHERE id=$1',
        [
          session.id,
          input.name === undefined
            ? session.name
            : text(input.name, 160, 'name'),
          input.notes === undefined
            ? session.notes
            : text(input.notes, 10000, 'notes'),
          input.labels === undefined
            ? session.labels
            : sessionLabels(input.labels),
        ],
      );
    } else if (action === 'delete') {
      await db.query(
        'UPDATE browser.saved_sessions SET deleted_at=now() WHERE id=$1',
        [session.id],
      );
    } else if (action === 'add-window') {
      const windows = (
        await db.query(
          'SELECT count(*)::integer n FROM browser.session_windows WHERE session_id=$1',
          [session.id],
        )
      ).rows[0].n;
      if (windows >= 200)
        throw Error('A session can contain up to 200 windows.');
      await db.query(
        `INSERT INTO browser.session_windows(session_id,name,position) SELECT $1,$2,coalesce(max(position),0)+1 FROM browser.session_windows WHERE session_id=$1`,
        [
          session.id,
          input.name === undefined ? '' : text(input.name, 160, 'window name'),
        ],
      );
    } else if (action === 'add-tabs') {
      const window = (
        await db.query(
          'SELECT id FROM browser.session_windows WHERE session_id=$1 AND ($2::bigint IS NULL OR id=$2) ORDER BY position,id LIMIT 1',
          [session.id, input.window_id || null],
        )
      ).rows[0];
      if (!window) throw Error('Session window not found.');
      await addPages(db, session.id, window.id, input.page_ids);
    } else if (action === 'remove-tab' || action === 'undo-remove-tab') {
      if (!input.tab_id) throw Error('Choose a session tab.');
      const changed = await db.query(
        `UPDATE browser.session_tabs t SET removed_at=${action === 'remove-tab' ? 'now()' : 'NULL'} FROM browser.session_windows w WHERE w.id=t.window_id AND w.session_id=$1 AND t.id=$2 RETURNING t.id`,
        [session.id, input.tab_id],
      );
      if (!changed.rowCount) throw Error('Session tab not found.');
    } else {
      const windowMove = action === 'move-window';
      if (!input.position || !(windowMove ? input.window_id : input.tab_id))
        throw Error('Choose an item and position.');
      if (!windowMove && input.window_id) {
        const destination = (
          await db.query(
            'SELECT id FROM browser.session_windows WHERE id=$1 AND session_id=$2',
            [input.window_id, session.id],
          )
        ).rows[0];
        if (!destination) throw Error('Destination window not found.');
        const moved = await db.query(
          `UPDATE browser.session_tabs t SET window_id=$3 FROM browser.session_windows w
          WHERE w.id=t.window_id AND w.session_id=$1 AND t.id=$2 AND t.removed_at IS NULL RETURNING t.id`,
          [session.id, input.tab_id, input.window_id],
        );
        if (!moved.rowCount) throw Error('Session tab not found.');
      }
      const rows = windowMove
        ? (
            await db.query(
              'SELECT id FROM browser.session_windows WHERE session_id=$1 ORDER BY position,id',
              [session.id],
            )
          ).rows
        : (
            await db.query(
              `SELECT t.id FROM browser.session_tabs t JOIN browser.session_windows w ON w.id=t.window_id WHERE w.session_id=$1 AND w.id=(SELECT window_id FROM browser.session_tabs WHERE id=$2) AND t.removed_at IS NULL ORDER BY t.position,t.id`,
              [session.id, input.tab_id],
            )
          ).rows;
      const source = rows.findIndex(
        (row) => row.id === (windowMove ? input.window_id : input.tab_id),
      );
      if (source < 0 || input.position > rows.length)
        throw Error('Item or position no longer exists.');
      rows.splice(input.position - 1, 0, rows.splice(source, 1)[0]);
      for (const [position, row] of rows.entries())
        await db.query(
          `UPDATE browser.${windowMove ? 'session_windows' : 'session_tabs'} SET position=$2 WHERE id=$1`,
          [row.id, position + 1],
        );
    }
    await db.query(
      'UPDATE browser.saved_sessions SET updated_at=now() WHERE id=$1',
      [session.id],
    );
    await db.query('COMMIT');
    return { id: session.id };
  } catch (error) {
    await db.query('ROLLBACK');
    throw error;
  } finally {
    let destroy = false;
    try {
      if (workerLock)
        await db.query('SELECT pg_advisory_unlock(hashtextextended($1,0))', [
          'browser.parking:' + hostname(),
        ]);
    } catch (error) {
      destroy = true;
      throw error;
    } finally {
      db.release(destroy);
    }
  }
}
