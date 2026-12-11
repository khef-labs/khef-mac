# Local Apps

Khef can start and stop trusted local commands and open their loopback web pages from **Apps**. On a normal API shutdown, a running app stops and starts again when the API restarts. An app you stop remains stopped. Closing or refreshing the browser does not stop it. An unclean supervisor exit may leave apps running and blocks restoration until you complete the recovery steps below.

## Try the sample

Install Khef's API dependencies and run Khef normally, then from the repository root:

```sh
node examples/local-apps/register-sample.cjs
```

Open **Apps**, start **Sample app**, and use its open button. It listens on `http://127.0.0.1:4310`. The registration script adds an entry to the machine-local registry; it does not install dependencies. It uses the installed API `tsx` and the Node executable running the registration script. It refuses to replace an existing `sample-app` entry. If the script is interrupted, inspect `~/.khef/local-apps/apps.edit.lock` before removing the stale lock. Do not run another editor against the registry while the script is running; the lock only coordinates tools that honor it.

To run the sample without Khef's launcher, from the repository root:

```sh
node examples/local-apps/run-sample.cjs
```

Stop it with Ctrl-C. The sample works without Khef; its **Check Khef** button reports whether the optional API is available. `KHEF_API_URL` changes the API address, and `PORT` changes the manually run sample's port. If changing `PORT` for a registered app, also update the registered URL. The launcher forwards only the environment names listed in the registry plus basic process variables; add `PORT` to `env` to forward it.

## Register an app

For a second, unrelated example, run `node examples/local-apps/register-sample.cjs --notes` from the repository root. It registers the complete standalone Node app at `examples/local-apps/notes/server.cjs`. Start **Notes board** in Apps and open `http://127.0.0.1:4311`; use Stop to stop it. Run `node examples/local-apps/notes/server.cjs` and Ctrl-C to try it independently. It has no package dependencies.

The registry is `~/.khef/local-apps/apps.json` (or `apps.json` under `KHEF_LOCAL_APPS_DIR` if set on the API). It is a JSON array. Changes are read when the page refreshes and before each operation. Each ID must be unique, lower-case letters and digits separated by hyphens. For example, replace the example paths with real paths on this machine:

```json
[
  {
    "id": "notes-board",
    "name": "Notes board",
    "description": "My local notes",
    "executable": "/absolute/path/to/node",
    "args": ["/absolute/path/to/notes/server.js"],
    "cwd": "/absolute/path/to/notes",
    "url": "http://127.0.0.1:4311",
    "env": ["NOTES_DATA_DIR"]
  }
]
```

`executable`, `args`, and `cwd` are passed directly to a child process without a shell. Use an absolute executable path or a program on the API's `PATH`; do not combine a command and arguments into one string. Relative `cwd` values are resolved from the registry directory. `args`, `description`, `url`, `health`, `env`, `capture_logs`, and `inherit_theme` are optional. `health` is an optional HTTP endpoint checked while the process runs; an unavailable health check does not mean the process exited. Only loopback HTTP(S) URLs are accepted. Put environment **names**, not secret values, in `env`; they are inherited from the API process. Apps run with your account's privileges and must be trusted. Set `"capture_logs": false` to disable log capture for an app. Otherwise stdout and stderr are saved unredacted under the local apps directory's `logs` folder; avoid printing credentials or other secrets.

The dashboard shows the last 100 lines. **Full log** opens all retained segments as plain text in a browser tab. Each app keeps an active file and up to three rotated files, each at most 1 MiB. Files older than seven days are removed when the supervisor starts and during its hourly cleanup; if Khef is stopped, cleanup resumes the next time it starts. Log output is available to configured trusted browser origins and is not redacted.

The registry is a file, so back it up before editing. Avoid simultaneous edits. If the registry is invalid when the API starts, correct it and restart the API to retry restoration. Edits to a running or desired-running app take effect when it is restarted or stopped and started again; on API restart, the current registry definition is used. If an app with restart intent is removed from the registry, it appears as a missing app so that intent can be cleared. Start with a command that runs in the foreground and keeps its children in the same process group; daemonizing or creating a new session escapes supervision and is unsupported. Use the card's logs to diagnose launch failures and port conflicts. An app that exits unexpectedly is marked failed; Khef does not repeatedly retry it, but will try once at the next API startup if its desired state is still running. Choose Stop to clear that state.

The Apps card also has **Restart**, which stops and starts the process while preserving its running intent. Agents can use `list_local_apps`, `control_local_app` (start, stop, restart), `register_local_app`, and `update_local_app`. Registration and updates validate the complete definition and use the same `apps.edit.lock` as the sample registration script; updates replace the complete definition, including its ID. The API creates a private `agent-token` in the local apps directory; the MCP server must run on the same machine with access to that directory. Keep this token private. Browser requests still use the origin checks, and API control stays disabled for non-loopback binds. Reload the assistant session after rebuilding the MCP server to see new tools.

If an app cannot start because its port is already in use, stop the process using that port or configure a free port in both the app and its registered URL. If a command or dependency is missing, install it in that app's project, check the executable and argument paths in `apps.json`, then retry. The sample's `tsx` dependency comes from Khef's API installation; run `npm --prefix apps/api install` if it has not been installed.

## Khef integration and styles

An app can call Khef's API or start Kdag jobs using existing API contracts; no integration is required. The sample checks API health and lets you submit a prompt to Kdag's built-in `custom` (Single Prompt) definition using `codex-cli`. Its server creates the job with `POST /api/kdag/job`, starts it with `POST /api/kdag/job/:id/run`, and polls `GET /api/kdag/job/:id` for status and output. Each submission creates a job and makes one assistant call. The UI displays the job ID if creation succeeds but starting fails, so it can be inspected in Kdag. These calls require a running Khef API and an available Codex backend; the rest of the sample still works independently. The sample accepts job submissions only from its own loopback browser origin. Keep credentials on the server side and use your own app's authentication and access checks as needed.

The API serves shared CSS variables at `http://localhost:3201/api/local-apps/tokens.css` (adjust the API port for your installation). The API build packages the stylesheet; its token names track the installed Khef version. Set `"inherit_theme": true` in an app's registration to add `khef_theme=light` or `khef_theme=dark` when Khef opens it. Existing apps without this option retain their original URLs. Apps can read that query parameter and set `document.documentElement.dataset.theme` to follow the Khef page; this is a launch-time value, not a live theme subscription. Khef currently follows the system theme unless an explicit `data-theme` is set; there is no separate saved app-wide theme setting. The sample demonstrates the integration, with its source-checkout stylesheet as a fallback when the API is unavailable. App dependencies are resolved explicitly by the app or its start command; Khef does not inject the UI's JavaScript packages into other apps.

Each managed process receives `KHEF_APP_ID` and an ephemeral `KHEF_APP_TOKEN`. To send a live message attributed to that app, its server may POST JSON `{ "to_session_id": "<session UUID or name>", "content": "..." }` to `http://localhost:3201/api/local-apps/<app-id>/message` with `Authorization: Bearer <KHEF_APP_TOKEN>` and `Content-Type: application/json`. The token is scoped to that app's current run and expires when it stops or the supervisor exits. Keep it server-side; never expose it to browser code or logs. The app's sender appears as `app:<app-id>`. This endpoint accepts no browser Origin and resolves the recipient using the normal live-message delivery path. The credentials distinguish callers but do not sandbox programs running as the same OS user; register only trusted apps. Use messaging only when the app has been instructed to send a message.

## Recovery

The supervisor holds a machine-local lock and records an unclean marker. If it is killed or cannot verify that its process groups stopped, Khef blocks restoration rather than risk starting duplicates. Inspect and stop any remaining app processes using tools appropriate to your system, then make sure no Khef local-app supervisor is running. Only after verifying this, remove `supervisor.unclean` from the local apps directory and restart the API. Never use a PID from an old marker as proof of process identity. Apps intentionally running outside their process group require separate manual cleanup.

The control endpoints accept requests from configured Khef browser origins or local agents presenting the private agent token, on a loopback-bound API. App message delivery requires its separate per-run token. The registry and launcher are machine-local. Python 3 and a POSIX system with `fcntl` and `ps` are required.

## Development checks

From the repository root, run `npm --prefix apps/api run test:local-apps` to build the API and run the isolated lifecycle and supervisor tests. Run `npx playwright test tests/local-apps.spec.ts tests/local-apps-real.spec.ts` from `apps/ui` after building the API. The real-browser test uses an isolated registry, API fixture, and Vite server. The fixture exercises the built local-app service and routes, but does not start or test the full production API entry point in `apps/api/src/index.ts`; it does not restart the development API.
