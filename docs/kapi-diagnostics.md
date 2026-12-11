# KAPI request copies and Khef diagnostics

Right-click a request in KAPI and choose **Duplicate** to copy its saved method,
URL, query parameters, headers, body, auth override, scripts and section. The new
request is named `Original name (copy)`, appended to the folder and selected for
editing. Encrypted secret headers are copied on the server and stay redacted in
responses. The original and its run history are unchanged. Unsaved editor changes
are not included; duplication does not execute either request.

The equivalent REST operation is `POST /api/kapi/requests/:id/duplicate`.

## Diagnostic requests

Open `http://localhost:5174/kapi/khef` and expand **Khef · Diagnostics**.
The 13 seeded GET requests cover queue occupancy and worker capacity, queued,
pending, running and failed jobs, specific job details, backend availability,
task-runner status, stuck claims, schedules, API liveness, infrastructure health
and runtime configuration.

Requests use `{{host}}` from the active KAPI environment. On M2, select its local
environment and confirm the host points to M2's API. Set `job_id` before using
**Job details and runs**. These requests inspect state; they do not start, cancel
or retry jobs.

For a stuck queue, start with **Kdag queue and worker capacity**, then compare
**Queued jobs**, **Pending jobs**, **Task runner status** and **Kdag backend
availability**. Queue state reports the in-process active/max worker count and
claimable queue rows; job-list status badges alone do not establish worker health.

Normal database seeding installs these requests. To add only the diagnostics to
an existing database without running the older full-reset Khef collection seed:

```sh
npm run db:seed:kapi:diagnostics
```

This additive seed retains existing diagnostic request IDs, custom copies and
environment values. It only inserts missing named requests and missing host/job
variables. Rerunning it is safe; it does not overwrite customized requests.
