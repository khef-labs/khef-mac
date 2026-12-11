import { hostname } from 'node:os';
import { getClient, query } from '../db/client';
import { chromeParking, RestorePaused } from './chrome-parking';
import { scanChrome } from './browser-tabs';
import { persistScan } from './browser-tab-store';
import type { PoolClient } from 'pg';
import { sessionMetadata } from './browser-tab-sessions';
import {
  classifyRestoreMarkers,
  parseRestoreMarker,
} from './browser-tab-markers';

type Action =
  | 'prepare'
  | 'open'
  | 'park'
  | 'park-selected'
  | 'park-selected-cleanup'
  | 'restore'
  | 'resume'
  | 'cancel'
  | 'discard'
  | 'pause'
  | 'stop'
  | 'destination'
  | 'inspect'
  | 'accept'
  | 'delete-completed'
  | 'delete';
// Saved records can be removed independently of Chrome operations.
type Options = {
  session_name?: string;
  session_labels?: string[];
  session_collection_id?: string;
  batch_ids?: string[];
  delete_scope?: 'batch' | 'item';
  keep_state_ids?: string[];
  cleanup_state_ids?: string[];
  page_ids?: string[];
  state_ids?: string[];
  window_id?: string;
  restore_window_id?: string;
  restore_launch?: string;
  state_id?: string;
  confirm_url?: string;
};
export async function parkingStatus(machine = hostname(), workingOnly = false) {
  const rows = await query<any>(
    `SELECT b.*,
    coalesce((SELECT jsonb_agg(jsonb_build_object('id',w.id::text,'original_window_id',w.original_window_id,'original_position',w.original_position,
      'restore_window_id',w.restore_window_id,'restore_launch',w.restore_launch,'recreated',w.recreated,
      'items',coalesce((SELECT jsonb_agg(jsonb_build_object('state_id',s.id::text,'page_id',s.page_id::text,'title',s.title_at_capture,'url',s.exact_url,
        'position',s.tab_position,'status',i.status,'keep_reason',i.keep_reason,'cleanup',i.keep_reason IN ('obsolete-placeholder','placeholder-kept'),'last_error_code',i.last_error_code,'attempt_count',i.attempt_count)
          ORDER BY coalesce(i.restore_position,s.tab_position)) FROM browser.parking_items i JOIN browser.tab_states s ON s.id=i.original_state_id WHERE i.parking_window_id=w.id),'[]'))
      ORDER BY w.original_position) FROM browser.parking_windows w WHERE w.batch_id=b.id),'[]') AS windows
      FROM browser.parking_batches b WHERE b.machine=$1 AND (b.saved_session_id IS NULL OR b.finished_at IS NULL) ${workingOnly ? "AND b.finished_at IS NULL AND b.phase<>'parked'" : ''} ORDER BY coalesce(b.finished_at,b.created_at) DESC,b.created_at DESC,b.id DESC`,
    [machine],
  );
  for (const batch of rows) {
    const items = batch.windows.flatMap((w: any) => w.items);
    batch.total = items.filter(
      (i: any) => i.status !== 'kept' && !i.cleanup,
    ).length;
    batch.cleanup_ready = items.filter(
      (i: any) => i.cleanup && ['ready', 'closing'].includes(i.status),
    ).length;
    batch.cleanup_removed = items.filter(
      (i: any) => i.cleanup && i.last_error_code === 'placeholder-removed',
    ).length;
    batch.restored = items.filter((i: any) => i.status === 'restored').length;
    batch.remaining = items.filter(
      (i: any) =>
        !i.cleanup &&
        ['ready', 'closing', 'closed', 'restoring'].includes(i.status),
    ).length;
    batch.kept = items.filter((i: any) => i.status === 'kept').length;
    batch.ready = items.filter(
      (i: any) => !i.cleanup && ['ready', 'closing'].includes(i.status),
    ).length;
  }
  const [ownership] = await query<{ worker_active: boolean }>(
    `WITH key AS (SELECT hashtextextended($1,0) AS value)
       SELECT EXISTS(SELECT FROM pg_locks l,key WHERE l.locktype='advisory' AND l.granted
         AND l.database=(SELECT oid FROM pg_database WHERE datname=current_database())
         AND l.classid=((key.value >> 32) & 4294967295)::oid
         AND l.objid=(key.value & 4294967295)::oid AND l.objsubid=1) AS worker_active`,
    ['browser.parking:' + machine],
  );
  const workerActive = ownership.worker_active;
  return {
    worker_active: workerActive,
    batch:
      rows.find((b) => !b.finished_at && b.phase !== 'parked') ||
      rows.find((b) => !b.finished_at) ||
      null,
    batches: workingOnly ? [] : rows.filter((b) => !b.finished_at),
    earlier: workingOnly ? [] : rows.filter((b) => b.finished_at),
  };
}
const safeUrl = (url: string) =>
  /^(https?:|file:|chrome:\/\/newtab\/|about:blank$)/i.test(url);
async function items(db: PoolClient, id: string, lock = false) {
  return (
    await db.query(
      `SELECT i.*,w.batch_id,w.original_window_id,w.original_position,w.restore_launch,w.restore_window_id,w.allocation_windows,w.allocation_started_at,
  coalesce(i.restore_position,s.tab_position) AS tab_position,s.exact_url,t.chrome_tab_id,t.chrome_launch FROM browser.parking_items i
  JOIN browser.parking_windows w ON w.id=i.parking_window_id JOIN browser.tab_states s ON s.id=i.original_state_id
    JOIN browser.tabs t ON t.id=s.tab_id WHERE w.batch_id=$1 ORDER BY w.original_position,coalesce(i.restore_position,s.tab_position)${lock ? ' FOR UPDATE OF i' : ''}`,
      [id],
    )
  ).rows;
}
// Resolve all untouched parked copies together, including a single-result restore.
// Leave in-flight destinations individually recoverable if they need inspection.
async function finishRestore(
  db: PoolClient,
  batchId: string,
  row: { original_state_id: string; exact_url: string },
  verifiedUrl: string,
) {
  const result = await db.query(
    `UPDATE browser.parking_items i SET status='restored',verified_url=$4,last_error_code=NULL
       FROM browser.parking_windows w,browser.tab_states s
       WHERE w.batch_id=$1 AND w.id=i.parking_window_id AND s.id=i.original_state_id
         AND (i.original_state_id=$2 OR (i.status='closed' AND i.restore_tab_id IS NULL AND s.exact_url=$3))
       RETURNING i.original_state_id`,
    [batchId, row.original_state_id, row.exact_url, verifiedUrl],
  );
  return result.rows.map((r) => String(r.original_state_id));
}
export async function parkingAction(
  action: Action,
  id?: string,
  options: Options = {},
  chrome = chromeParking,
) {
  let workPerformed = false;
  const bridge = chrome;
  chrome = async (action, input) => {
    workPerformed = true;
    return bridge(action, input);
  };
  const machine = hostname();
  const status = async () => ({
    ...(await parkingStatus(machine)),
    work_performed: workPerformed,
  });
  if (action === 'pause' || action === 'stop') {
    const changed = await query(
      `UPDATE browser.parking_batches SET pause_requested_at=now(),pause_reason=$3
      WHERE id=$1 AND machine=$2 AND finished_at IS NULL AND phase IN ('restoring','parking') RETURNING id`,
      [id, machine, action === 'stop' ? 'user-stop' : 'user'],
    );
    if (!changed.length) throw Error('No active operation to pause.');
    return status();
  }
  const db = await getClient();
  let locked = false;
  try {
    locked = (
      await db.query(
        'SELECT pg_try_advisory_lock(hashtextextended($1,0)) locked',
        ['browser.parking:' + machine],
      )
    ).rows[0].locked;
    if (!locked) throw Error('Another parking operation is in progress.');
    if (action === 'delete-completed') {
      const ids = options.batch_ids;
      if (
        !Array.isArray(ids) ||
        !ids.length ||
        ids.length > 10 ||
        ids.some(
          (value) =>
            typeof value !== 'string' ||
            !/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value),
        )
      )
        throw Error('Confirm the completed batches to delete.');
      await db.query(
        'DELETE FROM browser.parking_batches WHERE machine=$1 AND finished_at IS NOT NULL AND saved_session_id IS NULL AND id=ANY($2::uuid[])',
        [machine, ids],
      );
      return status();
    }
    const working = (
      await db.query(
        "SELECT * FROM browser.parking_batches WHERE machine=$1 AND finished_at IS NULL AND phase<>'parked' ORDER BY created_at DESC LIMIT 1",
        [machine],
      )
    ).rows[0];
    let batch = working;
    if (!['prepare', 'open'].includes(action)) {
      if (typeof id !== 'string' || !/^[a-f0-9-]{36}$/i.test(id))
        throw Error('Choose a saved batch.');
      batch = (
        await db.query(
          'SELECT * FROM browser.parking_batches WHERE id=$1 AND machine=$2',
          [id, machine],
        )
      ).rows[0];
    }
    if (action === 'delete') {
      if (!batch) throw Error('Saved batch not found. Refresh Parked.');
      if (batch.saved_session_id)
        throw Error(
          'Use Stop or Discard for a restore attempt. Its history belongs to a reusable session.',
        );
      if (
        (working && ['parking', 'restoring'].includes(working.phase)) ||
        ['preview', 'parking', 'restoring'].includes(batch.phase)
      )
        throw Error(
          'Stop the active operation before deleting saved tabs or batches.',
        );
      if (!['batch', 'item'].includes(options.delete_scope || ''))
        throw Error('Choose an explicit batch or item deletion scope.');
      const item = options.delete_scope === 'item';
      if (
        !item &&
        (options.state_id !== undefined || options.window_id !== undefined)
      )
        throw Error('Batch deletion cannot include item identifiers.');
      if (
        item &&
        (typeof options.state_id !== 'string' ||
          !/^[1-9][0-9]*$/.test(options.state_id) ||
          typeof options.window_id !== 'string' ||
          !/^[1-9][0-9]*$/.test(options.window_id))
      )
        throw Error('Choose a concrete tab and window in this batch.');
      await db.query('BEGIN');
      try {
        await db.query(
          'SELECT id FROM browser.parking_batches WHERE id=$1 FOR UPDATE',
          [id],
        );
        if (item) {
          const deleted = await db.query(
            `DELETE FROM browser.parking_items i USING browser.parking_windows w
            WHERE w.batch_id=$1 AND w.id=$2 AND i.parking_window_id=w.id AND i.original_state_id=$3 RETURNING i.original_state_id`,
            [id, options.window_id, options.state_id],
          );
          if (!deleted.rowCount)
            throw Error('Saved tab not found in this batch. Refresh Parked.');
          const remaining = await items(db, id!);
          if (!remaining.length)
            await db.query('DELETE FROM browser.parking_batches WHERE id=$1', [
              id,
            ]);
          else if (
            !batch.finished_at &&
            ['parked', 'paused', 'stopped'].includes(batch.phase) &&
            !remaining.some((row) =>
              ['ready', 'closing', 'closed', 'restoring'].includes(row.status),
            )
          )
            await db.query(
              "UPDATE browser.parking_batches SET phase=CASE WHEN EXISTS (SELECT 1 FROM browser.parking_items i JOIN browser.parking_windows w ON w.id=i.parking_window_id WHERE w.batch_id=$1 AND i.status='restored') THEN 'restored' ELSE 'discarded' END,finished_at=now() WHERE id=$1",
              [id],
            );
        } else
          await db.query('DELETE FROM browser.parking_batches WHERE id=$1', [
            id,
          ]);
        await db.query('COMMIT');
      } catch (error) {
        await db.query('ROLLBACK');
        throw error;
      }
      return status();
    }
    if (action === 'open') {
      if (batch)
        throw Error(
          'Finish or discard the outstanding batch before opening a topic.',
        );
      if (
        !Array.isArray(options.page_ids) ||
        !options.page_ids.length ||
        options.page_ids.length > 500 ||
        options.page_ids.some((id) => !/^\d+$/.test(id))
      )
        throw Error('Choose up to 500 pages.');
      await db.query('BEGIN');
      try {
        batch = (
          await db.query(
            "INSERT INTO browser.parking_batches(machine,phase,purpose) VALUES($1,'parked','open-topic') RETURNING *",
            [machine],
          )
        ).rows[0];
        const w = (
          await db.query(
            'INSERT INTO browser.parking_windows(batch_id,original_window_id,original_position) VALUES($1,$2,1) RETURNING id',
            [batch.id, 'topic-' + batch.id],
          )
        ).rows[0];
        const pages = await db.query(
          `SELECT s.id,s.exact_url,input.pos FROM unnest($1::bigint[]) WITH ORDINALITY input(page,pos)
            CROSS JOIN LATERAL (SELECT s.id,s.exact_url FROM browser.tab_states s JOIN browser.capture_items ci ON ci.state_id=s.id
            JOIN browser.captures c ON c.id=ci.capture_id WHERE s.page_id=input.page ORDER BY c.observed_at DESC,s.id DESC LIMIT 1) s`,
          [options.page_ids],
        );
        if (pages.rows.length !== new Set(options.page_ids).size)
          throw Error('Some topic pages no longer have a saved destination.');
        for (const page of pages.rows)
          await db.query(
            'INSERT INTO browser.parking_items(parking_window_id,original_state_id,status,restore_position,keep_reason) VALUES($1,$2,$4,$3,$5)',
            [
              w.id,
              page.id,
              page.pos,
              safeUrl(page.exact_url) ? 'closed' : 'kept',
              safeUrl(page.exact_url) ? null : 'unsupported-url',
            ],
          );
        await db.query('COMMIT');
      } catch (error) {
        await db.query('ROLLBACK');
        throw error;
      }
      return status();
    }
    if (action === 'prepare') {
      if (batch?.phase === 'preview') return status();
      if (batch)
        throw Error(
          'Finish or delete the unfinished working batch before preparing another preview.',
        );
      if (
        options.page_ids &&
        (!Array.isArray(options.page_ids) ||
          options.page_ids.length > 20000 ||
          options.page_ids.some((id) => !/^\d+$/.test(id)))
      )
        throw Error('Invalid page selection.');
      if (
        options.state_ids &&
        (!Array.isArray(options.state_ids) ||
          options.state_ids.length > 500 ||
          options.state_ids.some((id) => !/^\d+$/.test(id)))
      )
        throw Error('Invalid tab selection.');
      const targets = options.state_ids
        ? (
            await db.query(
              `SELECT t.chrome_launch,t.chrome_tab_id FROM browser.tab_states s
          JOIN browser.tabs t ON t.id=s.tab_id WHERE s.id=ANY($1::bigint[]) AND t.machine=$2`,
              [options.state_ids, machine],
            )
          ).rows
        : null;
      await db.query('BEGIN');
      try {
        await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [
          'browser.capture-machine:' + machine,
        ]);
        const scan = await scanChrome(machine, 'parking');
        const capture = await persistScan(db, scan);
        if (scan.outcome !== 'ok') {
          await db.query('COMMIT');
          throw Error(scan.message || 'Unable to preview Chrome tabs.');
        }
        batch = (
          await db.query(
            "INSERT INTO browser.parking_batches(machine,phase) VALUES($1,'preview') RETURNING *",
            [machine],
          )
        ).rows[0];
        const states = (
          await db.query(
            `SELECT s.*,t.chrome_tab_id,t.chrome_launch,ci.selected_in_window FROM browser.capture_items ci JOIN browser.tab_states s ON s.id=ci.state_id JOIN browser.tabs t ON t.id=s.tab_id
          WHERE capture_id=$1 ORDER BY window_position,tab_position`,
            [capture.id],
          )
        ).rows;
        const markers = await classifyRestoreMarkers(
          db,
          states.map((state) => ({
            stateId: String(state.id),
            url: state.exact_url,
            launch: state.chrome_launch,
            tabId: state.chrome_tab_id,
          })),
          machine,
        );
        for (const state of states) {
          const w = (
            await db.query(
              `INSERT INTO browser.parking_windows(batch_id,original_window_id,original_position) VALUES($1,$2,$3)
            ON CONFLICT(batch_id,original_window_id) DO UPDATE SET original_position=excluded.original_position RETURNING id`,
              [batch.id, state.chrome_window_id, state.window_position],
            )
          ).rows[0];
          let reason: string | null = null;
          if (state.selected_in_window) reason = 'selected';
          else if (!markers.has(String(state.id)) && !safeUrl(state.exact_url))
            reason = 'unsupported-url';
          else if (
            targets &&
            !targets.some(
              (t) =>
                t.chrome_launch === state.chrome_launch &&
                t.chrome_tab_id === state.chrome_tab_id,
            )
          )
            reason = 'outside-selection';
          else if (
            options.page_ids &&
            !options.page_ids.includes(String(state.page_id))
          )
            reason = 'outside-selection';
          else if (markers.has(String(state.id)))
            reason = markers.get(String(state.id))!;
          else if (!safeUrl(state.exact_url)) reason = 'unsupported-url';
          await db.query(
            'INSERT INTO browser.parking_items(parking_window_id,original_state_id,status,keep_reason) VALUES($1,$2,$3,$4)',
            [
              w.id,
              state.id,
              reason && reason !== 'obsolete-placeholder' ? 'kept' : 'ready',
              reason,
            ],
          );
        }
        await db.query('COMMIT');
      } catch (error) {
        await db.query('ROLLBACK');
        throw error;
      }
      return status();
    }
    if (!batch || batch.id !== id || batch.finished_at)
      throw Error('This batch has changed. Refresh the page.');
    if (
      working &&
      working.id !== id &&
      [
        'park',
        'restore',
        'park-selected',
        'park-selected-cleanup',
        'destination',
        'accept',
      ].includes(action)
    )
      throw Error(
        'Another batch has unfinished work. Finish or delete it before starting this batch.',
      );
    let confirmedSelection = false;
    if (action === 'resume') {
      if (!batch.saved_session_id || batch.phase !== 'restoring')
        throw Error('Only an interrupted session restore can be resumed here.');
      if (batch.pause_requested_at) {
        await db.query(
          'UPDATE browser.parking_batches SET phase=$2 WHERE id=$1',
          [id, batch.pause_reason === 'user-stop' ? 'stopped' : 'paused'],
        );
        return status();
      }
      action = 'restore';
      confirmedSelection = true;
    }
    if (action === 'park-selected' || action === 'park-selected-cleanup') {
      const metadata = sessionMetadata(options);
      // A separate action is intentional: an older API must reject this request
      // rather than ignore the keep selection and close tabs promised to stay open.
      const keep = options.keep_state_ids;
      if (
        !Array.isArray(keep) ||
        keep.length > 20000 ||
        keep.some(
          (state) => typeof state !== 'string' || !/^[1-9]\d*$/.test(state),
        ) ||
        new Set(keep).size !== keep.length
      )
        throw Error('Choose distinct tab state IDs to keep open.');
      await db.query('BEGIN');
      try {
        const preview = (
          await db.query(
            "SELECT id FROM browser.parking_batches WHERE id=$1 AND machine=$2 AND phase='preview' AND finished_at IS NULL FOR UPDATE",
            [id, machine],
          )
        ).rows[0];
        if (!preview)
          throw Error(
            'This preview has already changed. Prepare a new preview.',
          );
        const rows = await items(db, id!, true);
        if (options.session_collection_id !== undefined) {
          if (
            typeof options.session_collection_id !== 'string' ||
            !/^[1-9][0-9]{0,18}$/.test(options.session_collection_id)
          )
            throw Error('Choose a collection.');
          await db.query(
            "SELECT pg_advisory_xact_lock(hashtextextended('browser.topic-tree',0))",
          );
          if (
            !(
              await db.query('SELECT id FROM browser.topics WHERE id=$1', [
                options.session_collection_id,
              ])
            ).rowCount
          )
            throw Error('Collection no longer exists.');
        }
        const eligible = new Set(
          rows
            .filter((row) => row.status === 'ready')
            .map((row) => String(row.original_state_id)),
        );
        if (keep.some((state) => !eligible.has(state)))
          throw Error(
            'Only eligible tabs in this preview can be selected to keep open.',
          );
        const cleanup = rows.filter(
          (row) =>
            row.status === 'ready' &&
            row.keep_reason === 'obsolete-placeholder',
        );
        if (cleanup.length && action !== 'park-selected-cleanup')
          throw Error(
            'This preview includes cleanup. Confirm its explicit placeholder list with the current UI.',
          );
        if (action === 'park-selected-cleanup') {
          const acknowledged = options.cleanup_state_ids;
          const expected = new Set(
            cleanup
              .filter((row) => !keep.includes(String(row.original_state_id)))
              .map((row) => String(row.original_state_id)),
          );
          if (
            !Array.isArray(acknowledged) ||
            acknowledged.length !== expected.size ||
            new Set(acknowledged).size !== acknowledged.length ||
            acknowledged.some(
              (state) => typeof state !== 'string' || !expected.has(state),
            )
          )
            throw Error(
              'Confirm the exact obsolete placeholders shown in this preview.',
            );
          const classified = await classifyRestoreMarkers(
            db,
            cleanup.map((row) => ({
              stateId: String(row.original_state_id),
              url: row.exact_url,
              launch: row.chrome_launch,
              tabId: row.chrome_tab_id,
            })),
            machine,
          );
          if (
            cleanup.some(
              (row) =>
                classified.get(String(row.original_state_id)) !==
                'obsolete-placeholder',
            )
          )
            throw Error(
              'A restore placeholder is now protected. Prepare a new preview.',
            );
        }
        await db.query(
          `UPDATE browser.parking_items SET status='kept',keep_reason=CASE WHEN keep_reason='obsolete-placeholder' THEN 'placeholder-kept' ELSE 'user-kept' END
          WHERE parking_window_id IN (SELECT id FROM browser.parking_windows WHERE batch_id=$1)
          AND original_state_id=ANY($2::bigint[]) AND status='ready'`,
          [id, keep],
        );
        await db.query(
          "UPDATE browser.parking_batches SET phase='parking',pause_requested_at=NULL,pause_reason=NULL,session_name=$2,session_labels=$3,session_collection_id=$4 WHERE id=$1",
          [
            id,
            metadata.name,
            metadata.labels,
            options.session_collection_id || null,
          ],
        );
        await db.query('COMMIT');
      } catch (error) {
        await db.query('ROLLBACK');
        throw error;
      }
      action = 'park';
      batch.phase = 'parking';
      confirmedSelection = true;
    }
    if (action === 'inspect' || action === 'accept') {
      const row = (await items(db, id!)).find(
        (i) =>
          String(i.parking_window_id) === options.window_id &&
          String(i.original_state_id) === options.state_id,
      );
      if (
        !row?.restore_tab_id ||
        !row.restore_launch ||
        !['restoring', 'closed'].includes(row.status)
      )
        throw Error('No unverified destination is available.');
      const result = await chrome('inspect', {
        item: {
          restored: {
            instance: row.restore_launch,
            window: row.restore_window_id,
            id: row.restore_tab_id,
          },
        },
      } as any);
      if (!result.current)
        throw Error('The destination no longer exists in this Chrome launch.');
      if (action === 'inspect')
        return { expected: row.exact_url, actual: result.current };
      if (result.current !== options.confirm_url)
        throw Error('The destination changed. Review it again.');
      await finishRestore(db, id!, row, result.current);
      if (
        !(await items(db, id!)).some((i) =>
          ['ready', 'closing', 'closed', 'restoring'].includes(i.status),
        )
      )
        await db.query(
          "UPDATE browser.parking_batches SET phase='restored',finished_at=now() WHERE id=$1",
          [id],
        );
      return status();
    }
    if (action === 'destination') {
      const unresolved = (await items(db, id!)).filter(
        (i) =>
          String(i.parking_window_id) === options.window_id &&
          ['closed', 'restoring'].includes(i.status),
      );
      if (
        !unresolved.length ||
        unresolved.some((i) => i.restore_tab_id) ||
        !unresolved.some((i) => i.last_error_code === 'allocation-uncertain')
      )
        throw Error('Only an unresolved window allocation can be remapped.');
      const current = await chrome('windows', {});
      if (
        current.instance !== options.restore_launch ||
        !current.windows.some((w: any) => w.id === options.restore_window_id)
      )
        throw Error('Destination window changed. Refresh the choices.');
      await db.query('BEGIN');
      try {
        const w = (
          await db.query(
            `UPDATE browser.parking_windows SET restore_launch=$3,restore_window_id=$4,recreated=true,allocation_started_at=NULL,allocation_windows=NULL
            WHERE id=$1 AND batch_id=$2 RETURNING id`,
            [
              options.window_id,
              id,
              current.instance,
              options.restore_window_id,
            ],
          )
        ).rows[0];
        if (!w) throw Error('Saved window not found.');
        await db.query(
          "UPDATE browser.parking_items SET restore_tab_id=NULL,last_error_code=NULL WHERE parking_window_id=$1 AND status IN ('closed','restoring')",
          [w.id],
        );
        await db.query('COMMIT');
      } catch (error) {
        await db.query('ROLLBACK');
        throw error;
      }
      return status();
    }
    if (action === 'cancel' || action === 'discard') {
      if (action === 'cancel' && batch.phase !== 'preview')
        throw Error('Use Discard to explicitly discard outstanding tabs.');
      await db.query('BEGIN');
      try {
        await db.query(
          "UPDATE browser.parking_items SET status='discarded' WHERE parking_window_id IN (SELECT id FROM browser.parking_windows WHERE batch_id=$1) AND status NOT IN ('restored','kept')",
          [id],
        );
        await db.query(
          "UPDATE browser.parking_batches SET phase='discarded',finished_at=now() WHERE id=$1",
          [id],
        );
        await db.query('COMMIT');
      } catch (error) {
        await db.query('ROLLBACK');
        throw error;
      }
      return status();
    }
    if (
      action === 'park' &&
      !['preview', 'parking', 'paused', 'stopped'].includes(batch.phase)
    )
      throw Error('This batch is already parked.');
    if (action === 'restore' && batch.phase === 'preview')
      throw Error('No tabs have been parked yet.');
    const work = await items(db, id!);
    if (
      action === 'park' &&
      batch.phase === 'preview' &&
      work.some(
        (row) =>
          row.keep_reason === 'obsolete-placeholder' && row.status === 'ready',
      )
    )
      throw Error(
        'This preview includes cleanup. Use its explicit placeholder confirmation.',
      );
    if (
      options.state_id &&
      !work.some(
        (row) =>
          String(row.original_state_id) === options.state_id &&
          ['closed', 'restoring'].includes(row.status),
      )
    )
      throw Error('This parked item is no longer available.');
    if (!confirmedSelection)
      await db.query(
        'UPDATE browser.parking_batches SET phase=$2,pause_requested_at=NULL,pause_reason=NULL WHERE id=$1',
        [id, action === 'park' ? 'parking' : 'restoring'],
      );
    const completed = new Set<string>();
    for (const row of work) {
      if (completed.has(String(row.original_state_id))) continue;
      if (
        options.state_id &&
        String(row.original_state_id) !== options.state_id
      )
        continue;
      if (['kept', 'restored', 'discarded'].includes(row.status)) continue;
      const control = (
        await db.query(
          'SELECT pause_requested_at,pause_reason FROM browser.parking_batches WHERE id=$1',
          [id],
        )
      ).rows[0];
      if (control.pause_requested_at) {
        await db.query(
          'UPDATE browser.parking_batches SET phase=$2 WHERE id=$1',
          [id, control.pause_reason === 'user-stop' ? 'stopped' : 'paused'],
        );
        return status();
      }
      const key = [row.parking_window_id, row.original_state_id];
      const save = async (status: string, code: string | null = null) => {
        await db.query(
          'UPDATE browser.parking_items SET status=$3,last_error_code=$4 WHERE parking_window_id=$1 AND original_state_id=$2',
          [...key, status, code],
        );
        row.status = status;
      };
      const input: any = {
        batchId: id,
        instance:
          batch.purpose === 'open-topic'
            ? 'topic-open:' + id
            : row.chrome_launch,
        marker: 'about:blank#khef-' + id + '-' + row.original_state_id,
        item: {
          id: row.chrome_tab_id,
          window: row.original_window_id,
          url: row.exact_url,
          position: row.tab_position - 1,
        },
      };
      try {
        const disposable = parseRestoreMarker(row.exact_url);
        if (action === 'restore' && disposable) {
          await db.query(
            "UPDATE browser.parking_items SET keep_reason='obsolete-placeholder' WHERE parking_window_id=$1 AND original_state_id=$2",
            key,
          );
          await save('discarded', 'placeholder-not-restorable');
          continue;
        }
        const cleanup =
          row.keep_reason === 'obsolete-placeholder' && !!disposable;
        if (cleanup && action === 'park') {
          const classified = await classifyRestoreMarkers(
            db,
            [
              {
                stateId: String(row.original_state_id),
                url: row.exact_url,
                launch: row.chrome_launch,
                tabId: row.chrome_tab_id,
              },
            ],
            machine,
          );
          if (
            classified.get(String(row.original_state_id)) !==
            'obsolete-placeholder'
          ) {
            await db.query(
              "UPDATE browser.parking_items SET status='kept',keep_reason=$3 WHERE parking_window_id=$1 AND original_state_id=$2",
              [
                ...key,
                classified.get(String(row.original_state_id)) ||
                  'active-placeholder',
              ],
            );
            continue;
          }
        }
        if (row.status === 'closing') {
          const exists = (await chrome('exists', input)).exists;
          await save(
            exists ? 'ready' : cleanup ? 'discarded' : 'closed',
            cleanup && !exists ? 'placeholder-removed' : null,
          );
        }
        if (action === 'park') {
          if (row.status !== 'ready') continue;
          await save('closing');
          try {
            if ((await chrome(cleanup ? 'cleanup' : 'park', input)).closed)
              await save(
                cleanup ? 'discarded' : 'closed',
                cleanup ? 'placeholder-removed' : null,
              );
            else {
              await db.query(
                "UPDATE browser.parking_items SET status='kept',keep_reason='changed-or-selected',last_error_code=NULL WHERE parking_window_id=$1 AND original_state_id=$2",
                key,
              );
            }
          } catch (error) {
            const check = await chrome('exists', input).catch(() => null);
            if (check?.exists === false)
              await save(
                cleanup ? 'discarded' : 'closed',
                cleanup ? 'placeholder-removed' : null,
              );
            else throw error;
          }
        } else {
          if (row.status === 'ready') {
            await db.query(
              "UPDATE browser.parking_items SET status='kept',keep_reason='not-closed' WHERE parking_window_id=$1 AND original_state_id=$2",
              key,
            );
            continue;
          }
          await save('restoring');
          await db.query(
            'UPDATE browser.parking_items SET attempt_count=attempt_count+1 WHERE parking_window_id=$1 AND original_state_id=$2',
            key,
          );
          let window = (
            await db.query(
              'SELECT * FROM browser.parking_windows WHERE id=$1',
              [row.parking_window_id],
            )
          ).rows[0];
          const allocate = async () => {
            const pause = (
              await db.query(
                'SELECT pause_requested_at,pause_reason FROM browser.parking_batches WHERE id=$1',
                [id],
              )
            ).rows[0];
            if (pause.pause_requested_at)
              throw Object.assign(Error('Pause requested'), {
                code: pause.pause_reason || 'user',
              });
            const before = await chrome('windows', {});
            const freshBaseline =
              !window.allocation_started_at ||
              window.allocation_launch !== before.instance;
            if (freshBaseline) {
              await db.query(
                'UPDATE browser.parking_windows SET allocation_started_at=now(),allocation_windows=$2,allocation_launch=$3 WHERE id=$1',
                [
                  window.id,
                  before.windows.map((w: any) => w.id),
                  before.instance,
                ],
              );
              window = {
                ...window,
                allocation_started_at: new Date(),
                allocation_launch: before.instance,
                allocation_windows: before.windows.map((w: any) => w.id),
              };
            }
            const destination = window.restore_launch
              ? {
                  instance: window.restore_launch,
                  window: window.restore_window_id,
                }
              : undefined;
            const restored = await chrome('allocate', {
              ...input,
              destination,
              allocationWindows: window.allocation_windows,
            });
            if (restored.alreadyOpen) {
              if (freshBaseline) {
                await db.query(
                  'UPDATE browser.parking_windows SET allocation_started_at=NULL,allocation_windows=NULL WHERE id=$1',
                  [window.id],
                );
              }
              return true;
            }
            // Commit destination and tab identity together before navigation.
            await db.query('BEGIN');
            try {
              await db.query(
                'UPDATE browser.parking_windows SET restore_launch=$2,restore_window_id=$3,recreated=($2<>$4 OR $3<>original_window_id),allocation_started_at=NULL,allocation_windows=NULL WHERE id=$1',
                [
                  window.id,
                  restored.instance,
                  restored.window,
                  row.chrome_launch,
                ],
              );
              await db.query(
                'UPDATE browser.parking_items SET restore_tab_id=$3 WHERE parking_window_id=$1 AND original_state_id=$2',
                [...key, restored.id],
              );
              await db.query('COMMIT');
            } catch (error) {
              await db.query('ROLLBACK');
              throw error;
            }
            input.item.restored = restored;
          };
          if (row.restore_tab_id && window.restore_launch)
            input.item.restored = {
              instance: window.restore_launch,
              window: window.restore_window_id,
              id: row.restore_tab_id,
            };
          else if (await allocate()) {
            for (const state of await finishRestore(
              db,
              id!,
              row,
              row.exact_url,
            ))
              completed.add(state);
            continue;
          }
          const pause = (
            await db.query(
              'SELECT pause_requested_at,pause_reason FROM browser.parking_batches WHERE id=$1',
              [id],
            )
          ).rows[0];
          if (pause.pause_requested_at)
            throw Object.assign(Error('Pause requested'), {
              code: pause.pause_reason || 'user',
            });
          let result = await chrome('navigate', input);
          if (result.missing) {
            // A positively missing destination can be forgotten. A divergent
            // existing destination cannot: it needs explicit user review.
            await db.query(
              'UPDATE browser.parking_items SET restore_tab_id=NULL WHERE parking_window_id=$1 AND original_state_id=$2',
              key,
            );
            result = (await allocate())
              ? { verified: true }
              : await chrome('navigate', input);
          }
          if (result.occupied)
            throw Object.assign(
              Error(
                'Destination was changed by Chrome or the user. Review it before retrying.',
              ),
              { code: 'destination-occupied' },
            );
          if (result.verified !== true)
            throw Object.assign(Error('Destination was not verified.'), {
              code: 'destination-unverified',
            });
          for (const state of await finishRestore(db, id!, row, row.exact_url))
            completed.add(state);
        }
      } catch (error) {
        const code =
          error instanceof RestorePaused
            ? 'chrome-background'
            : (error as { code?: string }).code || 'automation-error';
        await db.query(
          'UPDATE browser.parking_items SET last_error_code=$3 WHERE parking_window_id=$1 AND original_state_id=$2',
          [...key, code],
        );
        await db.query(
          'UPDATE browser.parking_batches SET phase=$3,pause_reason=$2 WHERE id=$1',
          [id, code, code === 'user-stop' ? 'stopped' : 'paused'],
        );
        return status();
      }
    }
    const remaining = (await items(db, id!)).filter((i) =>
      ['closing', 'closed', 'restoring'].includes(i.status),
    );
    if (action === 'restore' && !remaining.length)
      await db.query(
        "UPDATE browser.parking_batches SET phase='restored',finished_at=now() WHERE id=$1",
        [id],
      );
    else if (action === 'restore')
      await db.query(
        "UPDATE browser.parking_batches SET phase='parked' WHERE id=$1",
        [id],
      );
    else if (action === 'park' && !remaining.length)
      await db.query(
        "UPDATE browser.parking_batches SET phase='restored',finished_at=now() WHERE id=$1",
        [id],
      );
    else if (action === 'park')
      await db.query(
        "UPDATE browser.parking_batches SET phase='parked' WHERE id=$1",
        [id],
      );
    return status();
  } finally {
    if (locked) {
      try {
        await db.query('SELECT pg_advisory_unlock(hashtextextended($1,0))', [
          'browser.parking:' + machine,
        ]);
      } catch (error) {
        db.release(true);
        throw error;
      }
    }
    db.release();
  }
}
