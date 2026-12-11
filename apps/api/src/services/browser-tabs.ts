import { execFile } from 'node:child_process';
import { hostname } from 'node:os';
import { promisify } from 'node:util';
import { query } from '../db/client';
import {
  assertScan,
  persistScan,
  transaction,
  type Scan,
} from './browser-tab-store';

const run = promisify(execFile);
export const captureScript = `
ObjC.import('AppKit');
const app = Application('com.google.Chrome');
const processes = $.NSRunningApplication.runningApplicationsWithBundleIdentifier('com.google.Chrome');
if (!processes.count || !app.running()) throw Error('CHROME_CLOSED');
const proc = processes.objectAtIndex(0);
const helper = Application.currentApplication(); helper.includeStandardAdditions = true;
const instance = String(proc.launchDate.timeIntervalSince1970 ||
  (proc.processIdentifier + ':' + helper.doShellScript('LC_ALL=C /bin/ps -p '+Number(proc.processIdentifier)+' -o lstart=')));
const allWindows = app.windows();
const windows = allWindows.filter(w => w.mode() === 'normal');
const chromeFront = $.NSWorkspace.sharedWorkspace.frontmostApplication.processIdentifier === proc.processIdentifier;
const front_window_id = chromeFront && allWindows.length && allWindows[0].mode() === 'normal' ? String(allWindows[0].id()) : null;
const tabs = [];
windows.forEach((w,wi) => {
  const selected = String(w.activeTab.id());
  w.tabs().forEach((t,ti) => tabs.push({ tab_id:String(t.id()),window_id:String(w.id()),
    window_position:wi+1,tab_position:ti+1,title:t.title(),url:t.url(),selected:String(t.id())===selected }));
});
JSON.stringify({instance,front_window_id,tabs});`;

export interface Observation {
  tab_id: string;
  window_id: string;
  window_position: number;
  tab_position: number;
  title: string;
  url: string;
  host: string;
  page_id?: string;
  exact_url?: string;
  state_id?: string;
  selected?: boolean;
}
export interface Capture {
  id: string;
  observed_at: Date;
  machine: string;
  instance: string | null;
  outcome: Scan['outcome'];
  message: string | null;
  tabs: Observation[];
}
export async function scanChrome(
  machine = hostname(),
  source: Scan['source'] = 'manual',
  job_id?: string,
): Promise<Scan> {
  const scan: Scan = {
    machine,
    source,
    job_id,
    observed_at: new Date(),
    chrome_launch: null,
    front_window_id: null,
    outcome: 'ok',
    message: null,
    tabs: [],
  };
  try {
    if (process.platform !== 'darwin') throw Error('unsupported');
    const { stdout } = await run(
      '/usr/bin/osascript',
      ['-l', 'JavaScript', '-e', captureScript],
      { timeout: 30000, maxBuffer: 16 * 1024 * 1024 },
    );
    const value = JSON.parse(stdout);
    if (
      typeof value.instance !== 'string' ||
      !value.instance ||
      !Array.isArray(value.tabs) ||
      !(
        value.front_window_id === null ||
        typeof value.front_window_id === 'string'
      )
    )
      throw Error('Invalid capture');
    scan.chrome_launch = value.instance;
    scan.front_window_id = value.front_window_id;
    scan.tabs = value.tabs;
    assertScan(scan);
  } catch (error) {
    const { stderr = '', killed } = error as {
      stderr?: string;
      killed?: boolean;
    };
    scan.tabs = [];
    scan.chrome_launch = null;
    scan.front_window_id = null;
    scan.outcome =
      !killed && stderr.includes('CHROME_CLOSED')
        ? 'closed'
        : !killed &&
            /-1743|not authorized|not permitted|privilege violation/i.test(
              stderr,
            )
          ? 'denied'
          : 'error';
    scan.message =
      scan.outcome === 'closed'
        ? 'Chrome was closed.'
        : scan.outcome === 'denied'
          ? 'Allow the Khef launcher to control Chrome in System Settings → Privacy & Security → Automation.'
          : process.platform !== 'darwin'
            ? 'Chrome capture requires macOS.'
            : killed
              ? 'Chrome capture timed out. Check for an Automation prompt.'
              : 'Unable to read Chrome tabs.';
  }
  return scan;
}
export async function captureTabs(
  jobId?: string,
  source: Scan['source'] = jobId ? 'scheduled' : 'manual',
) {
  return transaction(async (db) => {
    // Replayed completed jobs are not new attempts. Failed retries remain history.
    if (jobId) {
      await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [
        'browser.capture-job:' + jobId,
      ]);
      const {
        rows: [done],
      } = await db.query(
        `SELECT c.id,c.outcome,c.message,(SELECT count(*)::int FROM browser.capture_items WHERE capture_id=c.id) AS count
        FROM browser.captures c WHERE job_id=$1 AND outcome IN ('ok','closed') LIMIT 1`,
        [jobId],
      );
      if (done) return done;
    }
    // Serialize acquisition too, not just storage, for meaningful sample order.
    const machine = hostname();
    await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [
      'browser.capture-machine:' + machine,
    ]);
    const scan = await scanChrome(machine, source, jobId);
    const result = await persistScan(db, scan);
    return {
      id: result.id,
      outcome: scan.outcome,
      message: scan.message,
      count: result.count,
    };
  });
}
export async function readCaptures(
  start: Date,
  end: Date,
  machine = hostname(),
): Promise<Capture[]> {
  return query(
    `SELECT c.id,c.observed_at,c.machine,c.chrome_launch AS instance,c.outcome,c.message,
    coalesce((SELECT jsonb_agg(jsonb_build_object('tab_id',t.chrome_tab_id,'window_id',s.chrome_window_id,
      'window_position',s.window_position,'tab_position',s.tab_position,'title',s.title_at_capture,
      'url',p.identity_url,'exact_url',s.exact_url,'host',p.host,'page_id',p.id::text,'state_id',s.id::text)
      ORDER BY s.window_position,s.tab_position)
      FROM browser.capture_items ci JOIN browser.tab_states s ON s.id=ci.state_id JOIN browser.tabs t ON t.id=s.tab_id
      JOIN browser.pages p ON p.id=s.page_id WHERE ci.capture_id=c.id),'[]') AS tabs
    FROM browser.captures c WHERE machine=$3 AND observed_at >= $1::timestamptz-interval '90 minutes'
      AND observed_at < $2::timestamptz+interval '90 minutes' ORDER BY observed_at,c.id`,
    [start, end, machine],
  );
}
