# Tabs

Open **http://localhost:5174/tabs** or choose **Tabs** in Khef's navigation. Khef reads regular windows of the already-running Google Chrome on the API host through local Apple Events. Incognito windows are excluded. Capture never opens, navigates, or closes a tab. macOS may ask to allow the terminal/app hosting the API to control Chrome under **System Settings → Privacy & Security → Automation**.

## Pages, Sessions, and Collections

- **Pages** lists each address once for the selected Mac. Search titles and addresses, filter to open or unfiled pages, and group by site or last seen. The count beside a page measures distinct captures, even if several windows held the same address. Use the collection sidebar or select pages to place them in a folder or add them to a session. In Site view, drag hosts and pages or focus one and use Option/Alt + ↑ or ↓. Custom order is saved per Mac in this browser.
- **Sessions** saves arrangements of windows and tabs. Parking creates a session from tabs actually closed. You can also create a session from pages without touching Chrome. Each saved tab retains its own address and title. Restoring creates a separate operation with its own progress, so the saved session can be used again. Browser sessions are separate from Khef’s assistant sessions.
- **Collections** organizes references to pages in nested folders. A page can appear in multiple collections. Place, move or reorder entries by dragging or using the keyboard controls. Adding a reference leaves the page available in Pages. Removing a reference affects just that folder. A collection’s **Make a session** action starts a saved arrangement from its pages.

**Capture now** records a snapshot. The existing Kdag capture schedule uses the same capture service. A replay of a successful scheduled job returns the saved result. Failed attempts remain in the observation history. The latest successful scan or confirmed Chrome closure determines open status. After a failed scan, the UI retains the last observation and displays the failure.

Open pages must be closed in Chrome before deletion. Khef checks again at confirmation. Deleting a closed page hides it on that Mac. If the page is absent from every Mac’s library, Khef also removes its collection references. Undo can restore the page and its memberships in folders that still exist. A later capture of a reopened address adds it to Pages. Previously saved sessions retain their addresses.

## Removing open duplicates

**Remove duplicates…** takes a fresh snapshot of regular Chrome windows and previews exact duplicate addresses, including query parameters and fragments. Every selected tab stays open. Each address keeps a selected copy when available, otherwise a protected restore destination or the first copy in Chrome order. Temporary restore markers stay protected. Stable parked batches can remain saved; active previews and active or uncertain recovery block the operation.

Only explicit confirmation closes duplicates. The preview is held in API memory for five minutes; expiry, cancellation, replacement, or an API restart requires a new preview. Confirmation checks the fresh Chrome snapshot, then rechecks both the surviving copy and each candidate's launch, original window, ID, exact URL and current selection immediately before closing. A stale or uncertain result stops further closes. Replaying the same completed request returns its result without repeating closes. Captures record the actual before/after observations. Closing duplicates does not create a parked copy: unsaved edits and Back history may be lost.

## Parking and restore

**Park tabs…** takes a fresh read and shows a confirmation before closing anything. Selected tabs, unsupported destinations, and tabs outside a scoped topic/tab request stay open with saved reasons. The close operation rechecks the original launch, tab ID, exact URL, and current selection. No tabs are closed until **Park and close** is confirmed.

The preview lists automatically protected tabs first within each window, followed by selectable tabs. Chrome order is preserved within both groups, and each row shows its original tab position. Manual keep switches do not move rows. Addresses, required keep reasons, duplicate-URL and local-file badges stay visible. Switch **Keep open** on or off for each eligible tab. **Keep whole window** and its undo affect the full window even while filtered. The title/site filter changes visibility only; counts and confirmation always apply to the full preview. Collapse windows to shorten the list, or use **Reset choices** to clear manual choices while retaining required exclusions. Counts and the confirmation button update immediately. Choices survive background polling, apply to that preview's concrete tab states (including separate tabs with identical URLs), and do not change Chrome until confirmation. Automatic exclusions cannot be undone. Cancel and Escape leave Chrome untouched; clicking the backdrop leaves the preview open. If every eligible tab is kept, **Keep all tabs open** finishes the preview without closing anything or occupying the active-batch slot.

Confirmation uses `POST /api/browser-tabs/parking/park-selected` with explicit `keep_state_ids`. The API validates and commits the keep choices under its batch/item locks before any close. An older API rejects the new route; the UI never falls back to a close request that could ignore the choices. `GET /api/browser-tabs/parking/capabilities` reports support without reading or changing Chrome. Resume preserves committed exclusions.

A fresh preview also checks exact Khef restore markers. **Unused restore tab** means its saved restore is gone or terminal and no active destination depends on it. These rows are explicitly offered for removal, with a separate removal count and confirmation label; switch **Keep open** on to retain one. Internal marker URLs stay in the address tooltip rather than filling the row. Active or uncertain recovery markers, selected tabs, scoped exclusions and malformed lookalikes are protected. An older saved preview is never silently upgraded: cancel it and choose **Park tabs…** again to stage cleanup.

Cleanup confirmation uses `/parking/park-selected-cleanup` with the exact acknowledged `cleanup_state_ids` in addition to `keep_state_ids`. The backend checks ownership again before closing; Chrome rechecks launch, original window/tab identity, exact URL and current selection. Opening a preview or capturing never closes a marker. Removed temporary tabs are counted separately, never become restorable pages, and are never recreated by restore. **Continue cleanup** remains available after an interrupted cleanup even when no regular tabs remain. A cleanup-only completion frees the active-batch slot. The capabilities response includes `placeholder_cleanup` and `cleanup_action` for read-only compatibility checks.

Restoring requires Chrome in the foreground. Open Khef in Chrome to keep Chrome foreground while pressing **Continue restore**; switching to another app pauses subsequent mutations. Pause and Stop requests can be recorded while a worker is active. Remaining items stay durable across API restarts, and partial failures do not silently discard them. Restore preserves saved URLs, original windows when available, and tab order; unsaved edits and Back history cannot be recovered.

Placeholders carry stable batch/item markers so a retry can reconcile creation before its database acknowledgement. An ambiguous unmarked new window pauses for **Choose destination window** instead of guessing ownership or creating another window. A redirected or user-changed destination keeps its tab ID. **Review destination** rereads that tab and requires explicit acceptance of its current URL before marking it restored. A disappeared destination can be recreated; a changed existing destination is never overwritten automatically. Restoring a batch reuses an exact match in any regular Chrome window and resolves matching parked copies together. Different query strings and fragments stay distinct.

The shared **Park tabs…** button is available from all three areas. Choose a session name and labels or leave the name blank to use the parking date and time. Optional placement in a collection applies only to visible pages actually parked. The worker records this choice before closing tabs, including when a park stops partway through. Session restore and working-operation recovery live in **Sessions**. The old parked-view URL also opens Sessions.

## Storage and migrations

All browser tables live in PostgreSQL’s `browser` schema. Pages and collections are shared identities. Capture membership, removals, open state and Chrome operations are scoped by machine. HTTP(S) identity normalizes scheme, host and default ports while preserving paths, queries and fragments, including hash-routed app pages. Capture items reference concrete tab states; page-level counts use distinct captures.

Collections use `topics` for the folder hierarchy and `page_topics` for memberships and ordering. `library_removals` and `removed_page_topics` support undo. Saved sessions have separate window and tab rows under `saved_sessions`; restore attempts use the existing parking worker’s operation, window and item records. This separates editable arrangements from crash recovery. Each attempt binds its request ID to the session, selected window scope, and restore mode. A retried request resumes the same unfinished attempt; an interrupted restore can be continued by its existing batch ID after a reload. Pause and stop requests are honored before any further Chrome action. The “Restored” count includes finished session restores, beginning with the reusable-session migration. Earlier batch restores do not contribute. Chrome launch identity and verified destination state protect against reused window or tab IDs.

The additive `20261204150000_tabs_redesign.sql` migration intentionally drops only the preceding Tabs prototype tables and its outstanding batch, as authorized for this redesign. Preceding migration files remain for bookkeeping and fresh installations. Its down path reconstructs an empty predecessor schema; it cannot recover discarded prototype data. The migration installs `pg_trgm` if needed and adds the search indexes. It does not modify scheduler rows. Use the normal migration runner rather than deleting migration bookkeeping or rerunning the destructive migration manually.

Titles and full URLs are stored in Khef's PostgreSQL database, including query parameters and fragments that may be sensitive. Capture history currently has no automatic retention purge. This is distinct from the earlier standalone prototype's transient preview.

## Verification without touching real Chrome

```sh
cd apps/api  # from the repository root
npm run test:tabs
npm run build

cd ../ui
./node_modules/.bin/playwright test 'browser-tab.*\.spec' --workers=2
npm run build

cd ../..
node --test apps/ui/server/proxy.test.mjs
```

The dedicated backend config never invokes global test-database reset. Fixtures create and clean up isolated schemas on the configured TEST DB. They cover migration upgrade/reset/down/reapply, capture retries/concurrency, exact state history, topic constraints, scoped search, parking progress/recovery/pause, and origin checks. Apple Events are mocked or run in a synthetic JavaScript context; Playwright intercepts all Tabs requests. These checks do not operate on actual Chrome tabs or persist real browsing data. Live Automation permission and actual Chrome behavior remain explicit manual acceptance checks.

The proxy regression starts the actual UI proxy on an ephemeral port and uses a real Chromium CORS request against a fixture API. It checks the `X-Khef-Capture` preflight allow-list, header-free reads, and preservation of write Origin/header checks. It does not contact the live capture API.
