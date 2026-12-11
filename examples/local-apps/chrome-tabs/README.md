# Chrome tabs import prototype

A standalone Khef local app for macOS. Uses Node's built-in modules and `/usr/bin/osascript` (JXA / Apple Events), with no extension, Chrome debugging port, or new Chrome instance. Requires Node 20+ and the regular Google Chrome app. Captures titles and full URLs in window/tab order, then saves only checked tabs to a standalone Khef `user-note` memory. Original tabs remain open. Window numbers describe capture order, not stable Chrome window IDs.

## Try live

1. Keep Google Chrome running with the tabs you want to capture. This prototype does not launch it for you.
2. From the repository root, run:

   ```sh
   node examples/local-apps/chrome-tabs/server.cjs
   ```

3. Open **http://127.0.0.1:4312** in your browser. Click **Capture open tabs**. If macOS prompts, allow the hosting terminal/app to control Google Chrome. On denial, check **System Settings → Privacy & Security → Automation** for the terminal/app that launched Node. A managed device can prevent this permission.
4. Inspect the grouped titles and full URLs. Nothing is selected initially. Check the tabs you want, or use **Select all** / **Clear selection**.
5. Enter an existing Khef project handle (default `khef`) and a unique memory title. Click **Save selected tabs**, then open the full Khef memory URL shown. Saving requires the existing Khef API at http://127.0.0.1:3201. No API restart is needed. For a different API, set `KHEF_API_URL` to its base origin without `/api`; set `PORT` to change the app port.
6. Stop the prototype with Ctrl+C. Preview data is held only in this process. Snapshots become unusable after 15 minutes and are removed on the next capture/save request, rather than by a timed RAM purge; up to five snapshots are retained. The displayed preview stays in the browser until recapture or page close. It is not written to local files, browser storage, or logs. Explicitly saving creates a normal Khef memory that follows Khef's usual storage/indexing behavior. Titles and full URLs can contain sensitive information, including query parameters. Review before saving.

## Synthetic demo and verification

```sh
node examples/local-apps/chrome-tabs/server.cjs --fixture
node --test examples/local-apps/chrome-tabs/prototype.test.cjs
node examples/local-apps/chrome-tabs/browser-test.cjs
```

`--fixture` uses only example.com/org/net data and does not contact Chrome. Its Save button still creates a real Khef memory if clicked. The automated tests stub the Khef API, so they never persist browsing data or require a database. The browser check uses the repository's installed Playwright Chromium.

The listener binds only to IPv4 loopback. Capture and save require the app's exact Origin, an in-page random token, a permitted Host, and JSON. Tab strings are rendered as text, not HTML, and saving uses server-held snapshots rather than client-supplied URLs. No CORS access is enabled. Snapshots are not live: tab changes after capture require a new capture. A timed-out save has an uncertain result; check Khef before retrying. The stable snapshot-based memory handle prevents a repeated request from creating a second memory under that handle. This is a prototype, not a registered/autostarted Apps entry.

Tests verify the Apple Events command and error handling with fixtures; they do not establish that live Chrome Automation permission is granted on this Mac. Live acceptance is the explicit capture flow above. No live browser contents were captured during automated verification.
