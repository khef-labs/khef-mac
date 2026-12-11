import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { logger } from '../lib/logger';

const runProcess = promisify(execFile);

export class RestorePaused extends Error {}

// Keep all Apple Events in this script. JSON arguments are data and are never
// interpolated into executable source. Resolve tab identities again at close.
export const parkingScript = `
function run(argv) {
  let step = 'connect';
  try {
    ObjC.import('AppKit');
    const app = Application('com.google.Chrome');
    const procs = $.NSRunningApplication.runningApplicationsWithBundleIdentifier('com.google.Chrome');
    if (!procs.count || !app.running()) throw Error('CHROME_CLOSED');
    const proc = procs.objectAtIndex(0);
    const chromeIsFrontmost = () => $.NSWorkspace.sharedWorkspace.frontmostApplication.processIdentifier === proc.processIdentifier;
    const requireForeground = () => { if (!chromeIsFrontmost()) throw Error('RESTORE_PAUSED'); };
    const helper = Application.currentApplication();
    helper.includeStandardAdditions = true;
    const instance = String(proc.launchDate.timeIntervalSince1970 ||
      (proc.processIdentifier + ':' + helper.doShellScript('LC_ALL=C /bin/ps -p '+Number(proc.processIdentifier)+' -o lstart=')));
    const windows = app.windows().filter(w => w.mode() === 'normal');
    const [action, raw] = argv;
    const input = JSON.parse(raw);
    const sameLaunch = instance === input.instance;
    const findWindow = id => windows.find(w => String(w.id()) === id);
      if (action === 'windows') return JSON.stringify({instance,windows:windows.map((w,index)=>({id:String(w.id()),position:index+1}))});
    if (action === 'preview') {
      const items = [];
      let kept = 0;
      for (const w of windows) {
        const selected = String(w.activeTab.id());
        w.tabs().forEach((tab, index) => {
          const id = String(tab.id()), url = tab.url();
          if (id === selected || !/^(https?:|file:|chrome:\\/\\/newtab\\/|about:blank$)/i.test(url)) { kept++; return; }
          items.push({ id, url, window: String(w.id()), position: index, status: 'ready' });
        });
      }
      return JSON.stringify({instance, kept, items});
    }
    const item = input.item;
    const w = sameLaunch && findWindow(item.window);
    step = 'resolve-tab';
      const nativeOriginalId = w && w.tabs.id().find(id => String(id) === item.id);
      const original = nativeOriginalId !== undefined && nativeOriginalId !== false && w.tabs.byId(nativeOriginalId);
      if (action === 'focus') {
        if (!sameLaunch) return JSON.stringify({missing:true});
        for (const win of windows) {
          const tabs = win.tabs(); const index = tabs.findIndex(t => String(t.id()) === item.id && t.url() === item.url);
          if (index < 0) continue;
          win.activeTabIndex = index+1; win.index = 1; app.activate();
          return JSON.stringify({focused:true});
        }
        return JSON.stringify({missing:true});
      }
    if (action === 'dedup-close') {
      const survivor = input.survivor;
      const survivorWindow = sameLaunch && survivor && findWindow(survivor.window);
      const candidateRef = w && w.tabs().find(tab => String(tab.id()) === item.id);
      const survivorRef = survivorWindow && survivorWindow.tabs().find(tab => String(tab.id()) === survivor.id);
      const candidateTab = candidateRef && w.tabs.byId(candidateRef.id());
      const survivorTab = survivorRef && survivorWindow.tabs.byId(survivorRef.id());
      const valid = () => candidateTab && survivorTab && item.id !== survivor.id &&
        candidateTab.url() === item.url && survivor.url === item.url && survivorTab.url() === item.url &&
        w.tabs.id().some(id => String(id) === item.id) && survivorWindow.tabs.id().some(id => String(id) === survivor.id) && String(w.activeTab.id()) !== item.id;
      if (!valid()) return JSON.stringify({closed:false});
      // Recheck both concrete tabs immediately before the close Apple Event.
      if (!valid()) return JSON.stringify({closed:false});
      step = 'close-duplicate';
      candidateTab.close();
      for (let attempt = 0; attempt < 12; attempt++) {
        const exists = app.windows().filter(win => win.mode() === 'normal').some(win => win.tabs.id().some(id => String(id) === item.id));
        if (!exists) return JSON.stringify({closed:true});
        delay(0.15);
      }
      throw Error('CLOSE_PENDING');
    }
    if (action === 'park' || action === 'cleanup') {
      const marker = /^about:blank#khef-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})-([1-9][0-9]{0,18})$/.exec(item.url);
      const disposable = !!marker && (marker[2].length < 19 || marker[2] <= '9223372036854775807');
      if ((action === 'cleanup') !== disposable) return JSON.stringify({closed:false});
      if (!original || original.url() !== item.url || String(w.activeTab.id()) === item.id)
        return JSON.stringify({closed:false});
      // An ID specifier continues to point to this exact tab if indices shift.
      const target = original;
      if (target.url() !== item.url || String(w.activeTab.id()) === item.id) return JSON.stringify({closed:false});
      step = 'close-tab';
      target.close();
      step = 'confirm-close';
      for (let attempt = 0; attempt < 12; attempt++) {
          if (!w.tabs.id().some(id => String(id) === item.id)) return JSON.stringify({closed:true});
        delay(0.15);
      }
      throw Error('CLOSE_PENDING');
    }
      if (action === 'exists') return JSON.stringify({exists:!!sameLaunch && windows.some(win => win.tabs().some(tab => String(tab.id()) === item.id))});
    const hasOpenCopy = () => windows.some(win => win.tabs.url().includes(item.url));
    if (action === 'allocate') {
      const appleEvent = source => {
        const err = Ref();
        const result = $.NSAppleScript.alloc.initWithSource(source).executeAndReturnError(err);
        if (ObjC.unwrap(err[0])) throw Error('Chrome could not create the requested tab or window.');
        return result;
      };
      // A durable marker bridges a crash between creating the tab and recording
      // its new Chrome ID. Recover an owned marker before checking other tabs.
      step = 'find-marker';
      for (const window of windows) {
        const marker = window.tabs().find(t => t.url() === input.marker);
        if (marker) return JSON.stringify({instance, window:String(window.id()), id:String(marker.id())});
      }
      if (hasOpenCopy()) return JSON.stringify({alreadyOpen:true});
      let dest = w || (input.destination?.instance === instance && findWindow(input.destination.window));
      let tab;
      step = 'allocate-tab';
      if (!dest) {
          // Creation and marker assignment are separate Apple Events. If a new
          // window appeared after the durable baseline and has no marker, do not
          // guess its ownership or create another. Ask for an explicit destination.
          if (input.allocationWindows && windows.some(w => !input.allocationWindows.includes(String(w.id()))))
            throw Error('ALLOCATION_UNCERTAIN');
        requireForeground();
        const created = appleEvent('tell application id "com.google.Chrome" to get id of (make new window)');
        dest = app.windows().find(w => String(w.id()) === String(ObjC.unwrap(created.stringValue)));
        tab = dest.activeTab(); tab.url = input.marker;
      } else {
        const selected = String(dest.activeTab.id());
        const index = Math.min(item.position,dest.tabs().length);
        tab = app.Tab({url:input.marker});
        requireForeground();
        if (index === dest.tabs().length) dest.tabs.push(tab);
        else {
          const winId = JSON.stringify(String(dest.id()));
          const source = 'tell application id "com.google.Chrome" to make new tab at before tab '+
            (index+1)+' of (first window whose id is '+winId+') with properties {URL:'+JSON.stringify(input.marker)+'}';
          appleEvent(source);
        }
        // Restore selection only if Chrome still has focus and our placeholder
        // is still selected. A tab the user selected meanwhile takes priority.
        const active = dest.activeTab();
        if (active.url() === input.marker) {
          tab = dest.tabs.byId(active.id());
            const oldIndex = dest.tabs.id().findIndex(id => String(id) === selected);
          if (oldIndex >= 0 && chromeIsFrontmost() && dest.activeTab.id() === tab.id())
            dest.activeTabIndex = oldIndex+1;
        } else {
          tab = dest.tabs().find(t => t.url() === input.marker);
        }
      }
      return JSON.stringify({instance,window:String(dest.id()),id:String(tab.id())});
    }
      if (action === 'navigate' || action === 'inspect') {
      step = 'verify-destination';
      const ref = item.restored;
      if (ref.instance !== instance) return JSON.stringify({missing:true});
      // Chrome tab IDs survive window moves. Always re-resolve by ID.
      for (const win of windows) {
        const found = win.tabs().find(t => String(t.id()) === ref.id);
        if (!found) continue;
        const tab = win.tabs.byId(found.id());
        const current = tab.url();
          if (action === 'inspect') return JSON.stringify({current,instance,window:String(win.id()),id:String(tab.id())});
        if (current === item.url) return JSON.stringify({verified:true});
        if (current !== input.marker) return JSON.stringify({occupied:true});
        if (hasOpenCopy()) {
          // Another copy appeared after allocation. Only remove our own inactive marker.
          if (chromeIsFrontmost() && String(win.activeTab.id()) !== ref.id && tab.url() === input.marker)
            tab.close();
          return JSON.stringify({verified:true, alreadyOpen:true});
        }
        requireForeground();
        step = 'navigate-tab';
        tab.url = item.url;
        for (let attempt = 0; attempt < 20; attempt++) {
          if (tab.url() === item.url) return JSON.stringify({verified:true});
          delay(0.15);
        }
        return JSON.stringify({verified:false});
      }
      return JSON.stringify({missing:true});
    }
    throw Error('Unknown parking action');
  } catch (error) {
    throw Error('KHEF_STEP='+step+' '+error.message+' KHEF_OS_CODE='+Number(error.errorNumber));
  }
}`;

export async function chromeParking(
  action: string,
  input: {
    batchId?: string;
    instance?: string;
    marker?: string;
    destination?: unknown;
    allocationWindows?: string[];
    survivor?: { id: string; window: string; url: string };
    item?: { id: string; window: string; url?: string };
  },
) {
  try {
    const { stdout } = await runProcess(
      '/usr/bin/osascript',
      ['-l', 'JavaScript', '-e', parkingScript, action, JSON.stringify(input)],
      { timeout: 30000, maxBuffer: 16 * 1024 * 1024 },
    );
    return JSON.parse(stdout);
  } catch (error) {
    // execFile errors can contain the tab URL in argv. Return only actionable diagnostics.
    const stderr = (error as { stderr?: string }).stderr || '';
    if (stderr.includes('RESTORE_PAUSED')) throw new RestorePaused();
    if (stderr.includes('ALLOCATION_UNCERTAIN'))
      throw Object.assign(
        Error(
          'Choose a destination window before retrying: a previous window creation could not be confirmed.',
        ),
        { code: 'allocation-uncertain' },
      );
    const processError = error as { code?: number | string; killed?: boolean };
    const step = stderr.match(/KHEF_STEP=([a-z-]+)/)?.[1] || 'run-script';
    const appleCode =
      stderr.match(/KHEF_OS_CODE=(-?\d+)/)?.[1] ||
      stderr.match(/\((-?\d+)\)/)?.[1];
    const reason = stderr.includes('CLOSE_PENDING')
      ? 'close-pending'
      : stderr.includes('CHROME_CLOSED')
        ? 'chrome-closed'
        : /-1743|not authorized|not permitted/i.test(stderr)
          ? 'permission-denied'
          : processError.killed
            ? 'timeout'
            : 'automation-error';
    logger.warn(
      {
        component: 'browser-tab-parking',
        action,
        step,
        reason,
        appleCode,
        exitCode: processError.code,
        batchId: input.batchId,
        tabId: input.item?.id,
        windowId: input.item?.window,
      },
      'Chrome parking operation failed',
    );
    if (stderr.includes('CLOSE_PENDING'))
      throw Error(
        'Chrome has not confirmed the close. Resolve any Chrome prompt, then continue parking or restore the saved tabs.',
      );
    if (stderr.includes('CHROME_CLOSED'))
      throw Error('Open Chrome and try again.');
    if (/-1743|not authorized|not permitted/i.test(stderr))
      throw Error('Allow Khef to control Chrome in macOS Automation settings.');
    throw Error(
      'Chrome could not finish ' +
        step +
        (appleCode ? ' (Apple Events ' + appleCode + ')' : '') +
        '.',
    );
  }
}
