# OpenWA rollout checkpoint

This is a pilot for one administrator using the Render Free deployment branch. The release is based on `acc1ae3`. The optional email integration lives on main at `1129129`. Check the actual deployed SHA before use. Keep one active Baileys session per worker. No third-party scheduler, paid service or Redis is required. The application does not provision any infrastructure.

## Recovering from a gateway error

For the bundled Render dashboard, load the updated page once over HTTPS. In browsers with service workers enabled, later full-page visits to known dashboard routes retry temporary 502, 503 or 504 responses after 1, 4 and 10 seconds. An explicit Retry-After or persistent failure is returned to the browser. There is no response cache, scheduled traffic, API interception or replay of message submissions. A first visit or a longer outage can still show the provider error. Refresh after the service recovers. If a send was interrupted, check message history before retrying.

The Render runtime uses a 120-second HTTP keep-alive default when RENDER=true. KEEPALIVE_TIMEOUT_MS remains authoritative. The server adjusts the header timeout to exceed it. Keep the Render health path at /api/health/ready, which checks both databases and rejects traffic during shutdown. Concurrent probes share pending SQL. Investigate database readiness failures and recovery in the logs. /api/health/live only tests the process.

For recurring failures, record the exact time, path and Render request ID. Compare with Events, instance uptime, memory, deployment timestamps and database readiness. Check the WhatsApp engine separately after readiness recovers. A deployment, sleep or platform restart can interrupt a Free service. Do not delete or relink a session in response to an HTTP error alone. To back out this recovery release, deploy the previous application revision 1f41f47 and unregister the OpenWA recovery worker in browser site settings. The recovery changes require no schema or secret changes.

## Install in stages

1. Back up your private PostgreSQL database and store the existing Baileys encryption key separately. Keep the same data schema, database user and authentication keys. The new PostgreSQL migration adds one table, openwa_outbox, and two indexes. Row-level security restricts access to the table owner or authorized privileged roles. Use the same restricted owner for migration and application. Do not enable schema synchronization. The migration refuses to drop a nonempty queue. The SQLite profile keeps the outbox disabled.
2. Check the branch setting in Render. Deploy the reviewed revision of `render-free-optimization` when a short connection interruption is acceptable. Verify /api/health/ready, then log in with an unscoped admin key. Confirm the current WhatsApp session is active. Keep the single-session cap and avoid unlinking the existing number.
3. Open Dashboard → Gateway health. The panel refreshes every minute while visible and supports manual refresh. It shows container memory when available, process RSS, heap, one-core CPU utilization over the sample interval and uptime. Recovery counts are since boot. The local ready count comes from the running engines. A disagreement with stored readiness is highlighted. A ready engine does not prove delivery. They are unavailable for more than 100 records. Outgoing counts are grouped by current receipt state for messages created in the past 24 hours. Missing data displays a dash. Check the actual Render memory graph before increasing activity.
4. Leave all optional variables unset until configured. Keep the installation private to one administrator. The main authentication and audit DB still uses ephemeral SQLite. A restart can lose additional operator keys, permissions and audit history. Keep sensitive staff workflows and long-lived remote operator credentials disabled until that deployment has durable access management and revocation has been tested. On a transient pilot expect to reissue narrowly scoped operator credentials after a reset. Never use an administrator key as the remote operator credential.

## Optional reporting and multiple Render accounts

Use only deployments you own or are authorized to manage. Generate a separate long random secret privately for each worker. Keep credentials in Render environment secrets and GitHub Actions secrets. Do not paste secrets into the repository or chat.

On the worker, set OPENWA_INSTANCE_ID to a unique label such as office and OPENWA_SUMMARY_TOKEN to the worker's random token of at least 32 characters. The endpoint GET /api/operations/summary accepts that token via Bearer authentication and returns aggregate metrics. The token grants no session operations. Revoke by removing or rotating it on the worker. The master can operate as a local worker itself.

On the master, configure OPENWA_PEERS_JSON as a single-line JSON array. The sample is illustrative. Replace sample-office with the actual authorized Render service name.

```json
[{ "id": "office", "origin": "https://sample-office.onrender.com", "secretRef": "OPENWA_PEER_OFFICE_TOKEN" }]
```

Set OPENWA_PEER_OFFICE_TOKEN on the master to the matching worker summary secret. Do not place the secret itself in JSON. Click Check instances on the dashboard. Registry changes use the Render environment. The registry supports up to six exact HTTPS onrender.com origins with no path. The master checks at most two in parallel, bounds the response and refuses redirects, unexpected IDs and stale data. A cold worker may need another check after waking. Unavailable is distinct from zero ready sessions.

Optional session controls require OPENWA_PEER_OFFICE_SESSION (the authorized worker session UUID) and OPENWA_PEER_OFFICE_OPERATOR (a dedicated worker operator API key restricted to that session). Use distinct credentials for each node. The master rechecks the worker identity, forwards only Start, Stop and Show pairing QR to that fixed session, and never accepts arbitrary URLs or browser-supplied session IDs. QR display closes after 30 seconds. An unconfirmed action might have completed. Verify the worker state before repeating it. Disable controls by removing the operator key from the master and revoking it at the worker. Never pair the same identity on multiple workers. Controls are for trusted global administrators. There is no per-organization staff login or automatic failover.

For the existing GitHub report runner, set the optional OPENWA_SUMMARY_TOKEN Actions secret to the summary token for the service in OPENWA_MONITOR_URL. It adds private aggregate outgoing status and recovery counts to the email only. The public run summary does not contain this additional block. The existing monitor enable switch, three IST report schedules (09:00, 17:30 and 21:00), sender/recipient and Gmail app password still apply. A missing token preserves the original report. Verify receipt using the existing manual workflow with the authorized recipient. Reports cover the configured primary URL. Cross-worker mail rollups and durable missed-window catch-up remain open.

## Preview and schedule a message

The optional scheduler uses the existing PostgreSQL data connection. In Render set DURABLE_OUTBOX_ENABLED=true and OPENWA_LIVE_SEND=false. Configure OPENWA_ROUTES_JSON with a private array of up to 15 approved mappings. The following dummy example illustrates the format. Replace every placeholder privately before testing.

```json
[
  {
    "workspace": "office",
    "name": "sewing-test",
    "session": "REPLACE-WITH-LOCAL-SESSION-ID",
    "chatId": "0000000000@c.us",
    "version": 1,
    "template": "PPC | {text}"
  }
]
```

Supported workspaces are office, trust-sai-dharma, trust-mahaperiyava and personal. Assign a unique name per recipient/template combination and use one {text} placeholder. Approved targets are WhatsApp contact or group IDs. Change the version whenever the template changes. Removing a route or changing its approval fingerprint cancels existing jobs for it at the next eligible check. Keep approval and opt-out records privately. Workspace labels separate routing, not staff authorization. The scheduler dispatches on the worker where the job is approved. There is no master-to-worker outbox relay in this release.

Open Dashboard → Scheduled messages. Choose a route, enter a unique reference and future IST date/time within 30 days, then preview. Check the version, masked number, workspace and exact message. Preview has no sending side effect. Approve and schedule writes a real job even when dispatch is paused. Review and cancel any test jobs before enabling live mode. References are unique per route and workspace. A changed payload under a prior reference is rejected. The latest 100 jobs show current status and the available receipt. Held jobs can be retried before expiry. Review jobs may have been sent and are never automatically resent.

Only after validating the recipient and backup, use OPENWA_LIVE_SEND=true for a controlled pilot. This makes all eligible pending jobs dispatchable. For an emergency pause turn it off in Render, wait for the deployment change and verify the dashboard. A message already handed to WhatsApp cannot be recalled by cancelling a job. The timer runs only while the service is awake. One job is checked every 30 seconds, with serialization through PostgreSQL. Delayed eligibility can occur during sleep, throttling, memory pressure or session outages. Jobs expire 24 hours after their original scheduled time. An offline session is checked again after 1, 5 and 15 minutes before holding for manual retry. No retry is attempted after an ambiguous send. Pending work survives an application restart. Counts are limited to 100 new or unresolved jobs within the admission check. Terminal queue bodies are scrubbed after 7 days by the live dispatcher. Existing message history has its own retention policy. Job metadata and unresolved jobs require operator review. Outbox content is stored as text in the private DB.

## Windows Excel preview

Install openpyxl on the office PC. Use a private working folder. Close and recalculate the source first so cached formulas are current. Run from the repository root in PowerShell.

```powershell
py -m pip install openpyxl
py scripts/ppc_preview.py "D:\PPC\Overall Meeting.xlsx" --sheet "po,ct,sew,pk" --department sewing --target "SHIPMENT"
```

Select cutting, sewing, checking or packing. The first row must contain buyer, order, design, status, a department balance and the chosen target date. Header aliases are defined at the top of the script. Date defaults to the previous Monday–Saturday working day in India. Override with --date YYYY-MM-DD. The script evaluates the current sheet against that cutoff. Verify the workbook snapshot is for the intended day. It excludes non-running rows and totals, requires a positive balance and at least one day overdue, and blocks export for missing fields or repeated buyer/order/design identities. It prints flagged row numbers. Verify the buyer totals against a manually calculated sample. No workbook upload occurs. The script writes a new JSON preview beside the source and refuses to overwrite an existing file. Treat buyer summaries as confidential. Import it in Scheduled messages, select the approved office route and review the text. Only the message and scheduling details go to the gateway for preview. Check for stale files, custom holiday rules and location conflicts manually. This pilot has no unattended Excel watcher.

## Verification and follow-up

Local verification includes backend and dashboard builds, generated OpenAPI, lint and type checks, 573 focused backend tests, dashboard tests, private report formatting tests, read-only workbook tests and a PGlite integration exercise using synthetic data and fake send/peer functions. To rerun the integration exercise, build the backend, install @electric-sql/pglite outside the project and expose its node_modules directory via NODE_PATH, then run `node scripts/test-openwa-operations.cjs`. Python tests run with `python -B -m unittest discover -s scripts -p test_ppc_preview.py`. The integration harness exercises PostgreSQL syntax and simulated concurrency without real network calls. It does not establish real multi-process delivery guarantees.

The next checks require the operator's live deployment, linked session and an authorized test contact. Confirm actual quotas and backup restore. Test cold boot, persisted pairing and job recovery, one consented send and real receipt evidence, one email receipt, and two independently authorized Render workers. No live data or service changes were made by the local tests. Open items include durable main authentication and audits, durable incident history and alert deduplication, detailed user-level workspace permissions, quota imports, cross-worker scheduling, multi-worker email summaries, translation of new controls, and live pilot verification. Do not mark these complete based on local tests.

## Pilot API endpoints

- `GET /api/operations/local` — Local gateway memory, CPU, session counts, and 24-hour message status totals (admin unscoped key).
- `GET /api/operations/peers` — Aggregate summary from configured peer Render workers (admin unscoped key).
- `GET /api/operations/summary` — Worker aggregate summary authenticated with `OPENWA_SUMMARY_TOKEN`.
- `POST /api/operations/peers/:peer/:action` — Scoped `qr`, `start`, or `stop` forward to an authorized peer session (admin unscoped key).
- `GET /api/workflows` — List approved routes and latest 100 scheduled outbox jobs (admin unscoped key).
- `POST /api/workflows/preview` — Preview a scheduled message without side effects (admin unscoped key).
- `POST /api/workflows/approve` — Enqueue an approved scheduled message job (admin unscoped key).
- `POST /api/workflows/:id/cancel` — Cancel a scheduled or held outbox job (admin unscoped key).
- `POST /api/workflows/:id/retry` — Re-schedule a held outbox job before expiry (admin unscoped key).
