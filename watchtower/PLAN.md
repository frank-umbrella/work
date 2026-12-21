# Watchtower — design doc

Umbrella Automation's lightweight Windows monitoring agent + dashboard.

## Goal

Drop a small agent on every client PC/server we manage. Once a day it
phones home with:

- Current external IP (alert by email + webhook if it changed)
- Veeam Agent install state + version + last backup result/timestamp
- LogMeIn install state + service running/stopped + computer description
- SentinelOne / Defender state
- Belarc-lite asset inventory (hostname, OS, model, service tag, CPU, RAM,
  TPM, drives, volumes, NICs, local users, installed software, hotfixes,
  USB device history)

A Google-auth-gated dashboard at `frank-umbrella.github.io/work/watchtower/`
shows the fleet, lets us drill into any PC, and lets us flip kill-switches
(Disable notifications / Decommission) per host.

## Architecture

```
[ Client PC ]                          [ Cloudflare ]                 [ Firebase ]
                                                                          
 watchtower-svc.exe  ── HTTPS POST ──>  watchtower-worker  ── JWT ──>  Firestore
   (Windows service,                    /checkin                       /agents/{pcId}
    LocalSystem,                                                       /agents/{pcId}/config
    runs probes                         Resend ──>  email alert         /agents/{pcId}/history
    once daily)                                                        /msp_admins/{uid}
                                        webhook POST ──>  (optional)
 watchtower-tray.exe
   (user session, shows
    last check, "Check now")                                          [ GitHub Pages ]
                                                                          
                                                                       dashboard SPA
                                                                       (Google auth,
                                                                        reads Firestore)
```

### Components

1. **`agent/`** — Python source for two PyInstaller --onefile builds:
   - `watchtower-svc.exe` — Windows service, LocalSystem, does the actual
     data collection + check-in. Runs once daily via internal timer, with
     a "first run on service start" fast path.
   - `watchtower-tray.exe` — tray icon in the user session. Shows last
     check time, current external IP, service status, "Check now" button,
     and version. Does NOT collect data itself (the service does).

2. **`installer/`** — Inno Setup `.iss` + `build.ps1`. Bundles both EXEs,
   registers the service (LocalSystem, auto-start), drops a Run-key entry
   for the tray, embeds per-install token at build time, handles upgrade
   in place, clean uninstall.

3. **`worker/`** — Cloudflare Worker (`watchtower-worker.umbrelladev.workers.dev`).
   - `POST /checkin` — validates token, writes status doc, returns config.
   - `GET /healthz` — liveness probe.
   - Writes to Firestore via service-account JWT (jose pattern reused
     from usage-worker + stocks-worker).
   - Sends Resend email on IP change.
   - POSTs to per-PC webhook if configured.

4. **`firestore.rules` / `firestore.indexes.json` / `firebase.json`** —
   new Firebase project `watchtower-6fbe1` (Spark plan to start;
   upgrade only if we hit quota).

5. **`index.html`** — dashboard SPA. Single file. Firebase Auth (Google
   provider, restricted to Umbrella workspace domain via `hd` param + an
   allowlist check against `/msp_admins/{uid}`).
   Two companion files load on demand with `import()`: `changelog.js`
   (`export const CHANGELOG`, newest first) when someone clicks the
   version chip, and `sample-data.js` only in sample-data mode.

## Firestore data model

```
/msp_admins/{uid}
  email: string
  addedAt: timestamp
  addedBy: string (uid)

/agents/{pcId}                       # pcId = stable per-install UUID, NOT hostname
  hostname: string
  workgroup: string
  client: string                     # which client this PC belongs to (e.g. "NWD")
  installedAt: timestamp
  lastCheckin: timestamp
  agentVersion: string
  externalIp: string
  externalIpChangedAt: timestamp
  os: { name, version, build, installDate, edition }
  hardware: { manufacturer, model, serviceTag, cpu, ramGB, tpm }
  network: { nics[], dnsServers[], gateway }
  storage: { drives[], volumes[] }
  users: { local[] }                 # name, disabled, lastLogon, privilege
  software: { installed[] }          # name, version, publisher
  veeam: {
    installed: bool
    edition: "agent-free" | "agent-paid" | "br" | null
    version: string
    lastJob: { name, result, timestamp }
  }
  logmein: {
    installed: bool
    serviceState: "running" | "stopped" | "disabled" | null
    version: string
    description: string              # The Central computer description
  }
  sentinelone: { installed, version }
  defender: { enabled, definitionsVersion, lastScan, realtimeOn }
  hotfixes: { installed[], lastCheck }
  usbHistory: { devices[] }          # past 30 days

/agents/{pcId}/config/current        # MSP-admin-writable, agent reads each check-in
  enabled: bool                      # master kill: agent stops everything but check-in
  emailEnabled: bool
  webhookEnabled: bool
  webhookUrl: string
  notes: string                      # MSP-admin notes about this host
  uninstall: bool                    # one-shot: agent self-removes on next check-in

/agents/{pcId}/history/{checkinId}   # rolling, retain last 90 days
  ts: timestamp
  externalIp: string
  changed: bool
  fields: { ...delta from previous... }

/agents/{pcId}/events/{eventId}     # endpoint event log, worker deletes > 90 days
  ts: timestamp                      # when it happened (the event's own time)
  kind: string                       # see "Endpoint event log" below
  cause: string                      # plain-English phrase
  detail: map                        # small, capped strings / numbers / bools
  eventId, hostname, client: string
  receivedAt: timestamp
```

## Security model

- **Agent → Worker**: per-install shared-secret token (32 random bytes,
  base64). Embedded into the installer at build time via build.ps1
  parameter. Token is bound to `pcId` in Firestore on first check-in;
  subsequent check-ins from a *different* pcId with the same token are
  rejected.
- **Worker → Firestore**: service-account JWT, secret stored in CF
  encrypted env (`FIREBASE_SERVICE_ACCOUNT_JSON`).
- **Dashboard → Firestore**: Firebase Auth Google provider, `hd` param
  set to Umbrella workspace domain, rules enforce membership in
  `/msp_admins/{uid}`. Direct Firestore reads; the dashboard never talks
  to the Worker.
- **Resend**: `onboarding@resend.dev` sender for now (sandbox sender
  allowed because recipient is always the MSP admin = Resend account
  owner). Verify a real Umbrella subdomain later for branding.

## Kill-switch behavior

Each daily check-in reads `/agents/{pcId}/config/current` *before*
deciding whether to send email/webhook. So:

| `config.enabled` | `config.emailEnabled` | `config.uninstall` | Behavior |
|---|---|---|---|
| true | true  | false | Full data collection + email on IP change |
| true | false | false | Data collection continues, no email |
| false | —    | false | Check-in still reports liveness, no probes, no alerts |
| —    | —    | true  | Self-removes service + tray + state, exits |

Effective latency for any flip: up to 24h (one check cycle). If we ever
need faster, add a separate `/check-config` call on a 1h timer.

## Belarc-lite probe sources

| Field | Source |
|---|---|
| Hostname / workgroup | `Win32_ComputerSystem` |
| OS version + build | `Win32_OperatingSystem` |
| Install date | `Win32_OperatingSystem.InstallDate` |
| Make / model / service tag | `Win32_ComputerSystem` + `Win32_BIOS.SerialNumber` |
| CPU | `Win32_Processor` |
| RAM | `Win32_PhysicalMemory` + `Win32_PhysicalMemoryArray` |
| TPM | `Win32_Tpm` namespace `root\CIMV2\Security\MicrosoftTpm` |
| Drives + volumes | `Get-PhysicalDisk`, `Get-Volume` (run via subprocess) |
| NICs + IPs + MACs | `Win32_NetworkAdapter` + `Win32_NetworkAdapterConfiguration` |
| External IP | `https://api.ipify.org` |
| Local users | `net user` parse + `Win32_UserAccount` |
| Installed software | registry walk: `HKLM\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall` + `WOW6432Node\...\Uninstall` |
| Hotfixes | `Win32_QuickFixEngineering` |
| USB history | registry `HKLM\SYSTEM\CurrentControlSet\Enum\USBSTOR` |
| Defender | `Get-MpComputerStatus` via subprocess |
| Veeam — Agent | registry `HKLM\SOFTWARE\Veeam\Veeam Endpoint Backup` + `veeamconfig.exe session list` |
| Veeam — B&R    | registry `HKLM\SOFTWARE\Veeam\Veeam Backup and Replication` + `Get-VBRComputerBackupJobSession` |
| LogMeIn install | registry `HKLM\SOFTWARE\LogMeIn` |
| LogMeIn service | `Get-Service LogMeIn` |
| LogMeIn description | registry `HKLM\SOFTWARE\LogMeIn\V5\Description` (verify on live install) |
| SentinelOne | registry walk for `Sentinel Agent` + version from install dir |
| Hyper-V VMs + .avhdx (hosts only) | `Get-VMHost`, `Get-VM`, `Get-VMHardDiskDrive`, `Get-VMSnapshot` (Get-* only) + bounded file listing |
| WSB last-job issues | `C:\Windows\Logs\WindowsServerBackup\Backup_Error-*.log` (read-only) |
| Guest VM id / name | registry `HKLM\SOFTWARE\Microsoft\Virtual Machine\Guest\Parameters` (`VirtualMachineId`, `VirtualMachineName`) |

Each probe is its own module under `agent/probes/` and returns `None` if
the product isn't installed. Probes that throw never crash the check-in —
errors are collected into the status doc as `probeErrors[]` so we can see
in the dashboard which probes failed and why.

## Build & deploy

- **Agent**: `installer/build.ps1 -ClientName "NWD" -Token <generated>`
  produces `installer/dist/Watchtower-Setup-NWD.exe`. Token + client
  name are baked into the installer; the installer drops them into
  `%ProgramData%\Watchtower\config.json` on first run.
- **Worker**: `cd worker && wrangler deploy`.
- **Dashboard**: pushed to `frank-umbrella/work` → GitHub Pages auto-
  publishes at `frank-umbrella.github.io/work/watchtower/`.
- **Dashboard release steps**: bump `APP_VERSION` and the `<title>` in
  `index.html`; add the release's entry at the top of `CHANGELOG` in
  `changelog.js` (plain words, with the why); bump the version chip and
  the `<title>` in `docs.html`.

## Sample-data mode

The dashboard normally needs a work Google sign-in and live client data,
so UI changes could not be checked before they shipped. Sample-data mode
opens the whole dashboard with made-up clients and machines.

- **How to open it**: serve `T:/ClaudeCodeRepo/work` with any static
  server on your own machine (not ports 8000 or 8188), then open
  `http://localhost:8742/watchtower/index.html?demo=1`. It only turns on
  for `localhost`, `127.0.0.1` or `[::1]` AND a `demo` value in the
  address; on any other host the flag is ignored.
- **What it does**: `index.html` loads `sample-data.js` with a dynamic
  `import()` only in that case. The module stands in for Firebase Auth
  (a signed-in "Sample Admin"), Firestore (an in-memory store; writes
  re-fire listeners and vanish on reload) and the Cloudflare worker
  (canned answers). Other network hosts are refused. A yellow strip and a
  `[Sample]` title prefix mark the page.
- **State switches**: `?demo=empty` (no clients, endpoints, tokens or
  activity), `?demo=loading` (listeners attach, nothing ever arrives),
  `?demo=error` (the agents / clients / install_tokens / activity
  listeners fail with a permission-denied error; since v0.14.171 only the
  first attach fails, so "Try again" succeeds), `?demo=flaky` (v0.14.171:
  data loads, then those listeners drop after 4 seconds, so "Reconnect"
  can be tested), `?demo=healthy` (v0.14.176: only six endpoints with
  nothing wrong, for the TV wall's "All endpoints healthy" state). Add
  `&wall=1` to any of them to open the TV wall.
- **Write failures**: in the browser console,
  `window.__wtSample.failNextWrites(n, code)` (v0.14.171) makes the next
  `n` writes fail with the given Firestore error code (default
  `unavailable`).
- **Test handles** (v0.14.176): `__wtSample.writeCount()` counts every
  write attempt (the TV wall must leave it at 0);
  `__wtSample.docs("agents")` returns the fixture documents for counting
  by hand; `__wtWall.nextPage()`, `.retryNow()`, `.shiftNow()` and
  `.model()` step the wall's timers instead of waiting for them.
- **Storage**: theme and text size are shared with the real dashboard;
  column choices are stored under `wt.sample.endpointColumns`, wall
  options under `wt.sample.wall.*`.
- **Timestamp shape**: documents the worker writes (`agents/{id}`, their
  `history`, and worker-logged `activity`) go through `workerShape()`,
  which turns ISO-time strings into Timestamp objects, the way the
  worker's Firestore REST writes come back in production. Documents the
  dashboard writes keep ISO strings. Date code in `index.html` reads both
  through `toMs()`.
- **Fixtures stay fictional**: invented names marked "(sample)",
  documentation IP ranges only (192.0.2.x, 198.51.100.x, 203.0.113.x),
  MACs from 00:00:5E:00:53:xx, @example.com emails, fake serials and
  tokens. The repo is public.
- **New UI states get a fixture**: when a change adds a badge, banner or
  empty state, add an endpoint spec (or edit one) in `sample-data.js` so
  it can be checked in both themes and at phone width before it ships.

## TV wall (v0.14.176)

A read-only wall board for the office TV, read from 3 to 5 metres.
Opened from the Stats tab or with `?wall=1` (which survives sign-in and
works with `?demo=`). Design decisions:

- **Same numbers as the rest of the dashboard.** The wall calls
  `statusOf()`, `backupHealthOf()`, `computeEndpointAlerts()` and
  `computeEndpointHealth()`; it has no status rules of its own. Endpoints
  = not decommissioned (Stats tab); Backup problems = the Stats tab's
  backup status card; Critical alerts and Warnings = the alert chip. The
  Needs attention list is the alert chip's endpoints plus Old report,
  minus snoozed endpoints and those with monitoring off (counted on a
  line underneath); the big number is that list's length.
- **Never healthy when blind.** Loading shows "Loading"; a failed or
  dropped listener, or the browser going offline, shows the "Not live"
  bar and "Status unknown". Failed wall listeners (agents, activity) are
  re-attached every 30 seconds with the existing retry functions.
- **Fits any 16:9 screen without scrolling.** Every size is in em of one
  unit, `clamp(10px, min(1vw, 1.7778vh), 64px)` (about 19px at 1080p,
  the smallest text); portrait screens get one column. Lists measure
  how many rows fit and page through the rest every 10/15/30 seconds.
- **Unattended.** Screen Wake Lock while shown, a reload at about
  4:00 AM local time, a few pixels of layout shift every 10 minutes for
  burn-in, and every timer and listener cleared on exit.
- **Calm look.** Dark by default (a white page glares on a TV), its own
  theme setting separate from the dashboard's, no gradients, glow or
  decorative motion; colour only on problem counts and always with an
  icon and a word. Options live in localStorage under `wt.wall.*`.
- **Signed out**: the wall steps aside for the normal sign-in card,
  which then says "Signed out. Sign in again to resume." Signing in
  brings the wall back.

## Agent update record and message (v0.14.177, worker 0.2.0)

So the owner can press Force update now and see which endpoints take it.

- **Record, always.** On a check-in where the stored `agentVersion`
  differs from the reported one (not the first check-in, neither side
  empty or `unknown`), the worker writes an `update_applied` activity
  entry: `details { from, to, direction, forced? }`. `direction` is
  `upgrade` / `downgrade` by dotted-number comparison (0.14.9 < 0.14.50),
  `changed` when a part is not numeric. `forced` = the endpoint's
  `config.forceUpdate` was still set on that check-in.
- **Message, opt-in.** `settings/notifications.webhookAgentUpdated`
  (boolean, missing = OFF, handled apart from the default-true email
  keys) sends an `agent_updated` webhook through the usual
  `postWebhook` adapters. Same gates as the health alerts: resolved
  webhook URL, `webhookEnabled !== false`, monitoring on, not retired,
  no endpoint-wide snooze. No per-event snooze kind, no email.
- **Pure helpers** (`compareAgentVersions`, `agentVersionChange`,
  `agentUpdatedPrefFromDoc`, `decideAgentUpdate`, `agentUpdatedFacts`)
  are tested by `worker/test/agent-updated.test.mjs` (plain node, no
  install; it evaluates `src/index.js` in a vm with `jose` stubbed).
- **Dashboard.** Settings switch under the master webhook URL, disabled
  until a URL is saved; the email form now saves with `merge` so it no
  longer wipes this key. Force update now copy says up to 24 hours.
- **Not done on purpose:** batching or digest of fleet-wide releases,
  per-client webhook URLs, bulk force update.

## Drawer actions and typed confirm (v0.14.178)

Owner asked for tidier drawer buttons and a typed check on Decommission.

- **Layout.** The config panel ends in `#dActions`: rows of button
  (10.5rem, nowrap) + one muted line (`.act-desc`); `.act-danger` below
  a divider holds Decommission. Under 640px rows stack. Ids kept
  (`dForceUpdate`, `dResendIntake`, `dDecommission`, `dDeleteRow` stays
  in the banner).
- **Force update.** One `forceUpdate` flag in config, so queuing again
  changes nothing: when set, the button reads Update queued with
  `aria-disabled` (keeps focus and tooltip) and the line becomes the
  status (`dForceUpdateDescHtml`).
- **`askTypedConfirm`** next to askConfirm: confirm off until the typed
  text matches (trim, case-insensitive), focus in the field, Enter only
  when matched, optional reason box, inline error on failure. Used by
  Decommission and Delete row (hostname) and Revoke token when the
  client has non-decommissioned endpoints (label, else client name).
- **Found, not fixed (worker is read-only here):** nothing ever clears
  `config.uninstall` after an admin decommission, so a same-pcId
  check-in reactivates the doc and then uninstalls anyway. The dashboard
  has no "cancel decommission". Worth a worker change if an undo is
  wanted.

## Turn LogMeIn on (agent 0.14.56, worker 0.3.0)

For an endpoint whose LogMeIn service someone stopped or disabled, so
we can get remote access back without a site visit.

- **Request.** `POST /enable-logmein` `{ pcId }` (admin Firebase token,
  same as `/force-update`) writes `enableLogmein: true`,
  `enableLogmeinRequestedAt`, `enableLogmeinRequestedBy` to
  `agents/{pcId}/config/current` and logs `logmein_enable_requested`.
  `{ pcId, cancel: true }` sets it back to false and logs
  `logmein_enable_cancelled`.
- **Minimum agent version.** `LOGMEIN_ENABLE_MIN_AGENT_VERSION` =
  0.14.56. Older (or `unknown`, or non-numeric) stored `agentVersion`
  gets a 409 `agent_too_old`, so a request never sits ignored.
- **Exactly once.** At check-in, when the flag is true and the agent is
  new enough, the worker first clears it (`enableLogmein: false`,
  `enableLogmeinDeliveredAt`) and only if that write succeeds returns
  `config.enableLogmein: true`. Clear fails: no delivery, retried next
  check-in. Agent too old: neither delivered nor cleared. A flag that
  never cleared would turn LogMeIn back on every day, even after
  someone switched it off on purpose.
- **Agent.** On `enableLogmein is True` the service (LocalSystem) runs
  `actions.enable_logmein()`: `sc.exe config LogMeIn start= auto`,
  `sc.exe start LogMeIn`, polls up to 30 s for RUNNING; if
  `LMIGuardianSvc` is registered and disabled it gets the same. It
  saves the outcome as `lastLogmeinEnable` in state and sets the next
  check-in to 5 minutes so the result shows quickly. The LogMeIn probe
  also reports `startType` (auto / manual / disabled).
- **Result.** Every later check-in carries `logmeinEnable { at, ok,
  before, after, steps, error }`. The worker trims it, stores it on
  `agents/{pcId}.logmeinEnableResult` (plus `receivedAt`) and logs
  `logmein_enable_applied` or `logmein_enable_failed` only when `at` is
  new. No email, no webhook.
- **Security stance.** The server sends one boolean, nothing else. The
  agent uses fixed service names and fixed sc.exe arguments; nothing
  from the response reaches a command line. sc.exe only, so it works
  on Server 2012 R2 without PowerShell 5.
- **Not verified:** no test against a real LogMeIn install; tests mock
  sc.exe (agent) and Firestore (worker).

## Endpoint event log (agent 0.14.57, worker 0.4.0)

Owner's ask: each endpoint's activity log shows when LogMeIn went
offline and online, and when the endpoint went offline or online and
why (connection, shutdown, restart, crash...). Log only by default;
chat and email alerts are opt-in.

- **Sources (agent `events.py`).** Windows event log via `EvtQuery`
  (works for Operational channels; Server 2012 R2 through Windows 11).
  Fixed providers and IDs, filtered in the XPath query:
  System / User32 1074 -> `shutdown` or `restart` (process, reason,
  comment and the Windows account that started it); EventLog 6008 and
  Kernel-Power 41 -> `unexpected_shutdown` (6008's binary gives the
  last-alive time, 41 says when the power button was held);
  BugCheck 1001 -> `crash` with the stop code; EventLog 6005 /
  Kernel-General 12 -> `boot`; Kernel-Power 42 -> `sleep`;
  Power-Troubleshooter 1 -> `wake`; NetworkProfile/Operational
  10000 / 10001 -> `net_up` / `net_down` (network name left out);
  Service Control Manager 7036 / 7031 / 7034 / 7040 for the LogMeIn
  service only -> `lmi_up` / `lmi_down` / `lmi_start_type`. LogMeIn is
  matched by the service key name in the event's binary data, not by
  the localized text. Pairs are merged: 41 + 6008 for one outage, an
  unexpected shutdown next to a blue screen, 6005 + 12 for one boot.
- **Windows 10/11 gap.** On the Windows 10 22H2 build machine SCM writes
  no 7036 at all (7040 / 7031 / 7034 still appear), so the agent also
  watches the LogMeIn service itself: once a minute it asks the SCM
  (`win32service`, no process spawn) and on a change reads the log right
  away; when the log has no matching LogMeIn event it adds its own
  (`detail.source = "service watch"`, time = when it noticed, within
  about a minute). "Not running" is not reported in the first 5 minutes
  after the agent starts (LogMeIn is often still starting after a boot);
  after that it is reported as "LogMeIn was not running when Watchtower
  started".
- **Connection history.** When a check-in closes an offline period the
  agent queues `conn_lost` (at its start) and `conn_back` (at its end)
  with the reason (`internet_down` / `worker_down`) and duration. These
  mean the endpoint could not reach Watchtower, nothing more.
- **Event shape.** `{ id, at, kind, cause, detail }`. `id` = channel tag
  + EventRecordID + the event's own UTC time (stable, unique per
  endpoint even after a log is cleared); `at` = the event's own time.
- **Agent queue.** `state.json` keys `eventQueue` (newest 500),
  `eventBookmarks` (per channel: last record id and time; first run
  looks back 7 days) and `lmiWatch` (last LogMeIn state). Up to 200
  events per batch, oldest first, the rest carried over. These keys are
  written only through `config.update_state()`; `save_state()` always
  keeps their on-disk values, so the check-in saving an older copy of
  state cannot undo what the minute tick queued.
- **When the agent sends.** At service start (after the 30 s settle, up
  to 3 tries 10 s apart: reports the last shutdown's cause and the
  boot), on a LogMeIn change, on stop and on Windows shutdown (one try,
  3 s timeout; preshutdown is not used because it would make Windows
  wait on us), on the minute tick when queued events are due a retry
  (backoff 1, 2, 4 ... 60 min), and with every check-in as top-level
  `events`. An event leaves the queue only when the worker lists it as
  accepted, duplicate or rejected.
- **Worker.** `POST /events` `{ pcId, agentVersion, hostname, events }`,
  install-token auth exactly like `/checkin`, no CORS, 404 for a pcId
  that never checked in. `/checkin` runs `events` through the same
  code. Each event is sanitized (kind allow-list, time no more than
  5 min ahead or 30 days old, strings 200 chars, detail 12 keys, 200
  per request) and created only if absent at
  `agents/{pcId}/events/{docId}` (one Firestore `batchWrite` with an
  exists=false precondition per doc), so a resend never duplicates or
  re-alerts. Response `{ ok, accepted, duplicates, duplicateIds,
  rejected }`; the check-in response carries the same object as
  `events`.
- **Fleet activity.** Only `lmi_down`, `lmi_up`, `unexpected_shutdown`
  and `crash` are mirrored, as `logmein_down`, `logmein_up`,
  `endpoint_unexpected_shutdown`, `endpoint_crash` (same doc shape as
  `logActivity`; `ts` = when logged, `details.at` = when it happened).
  Written in one batch per request to stay inside the 50-subrequest
  limit.
- **Alerts.** `settings/notifications.webhookEndpointEvents` and
  `emailEndpointEvents`, both off unless explicitly `true`. Alert kinds:
  `lmi_down` (not within 2 minutes of a shutdown / restart / unexpected
  shutdown in the same batch or already stored), `unexpected_shutdown`,
  `crash`. Never for an event more than 6 hours old (covers the 7-day
  first-run backfill). Per-endpoint `enabled`, `emailEnabled`,
  `webhookEnabled`, the alert snooze and retired lifecycle apply. One
  message per event, at most 3 per endpoint per request; the third says
  "+N more". Webhook events `logmein_down`,
  `endpoint_unexpected_shutdown`, `endpoint_crash`.
- **Retention.** Each request that stores events deletes up to 20 of
  that endpoint's events older than 90 days.
- **Rules / indexes.** `agents/{pcId}/events/{id}`: admins read, no
  browser writes. The dashboard query (one endpoint, `orderBy ts desc`,
  `limit`) and the worker's range queries use the automatic single-field
  index: no `firestore.indexes.json` change.
- **Volume, ~200 endpoints.** Requests: 1 check-in + about 2-4 event
  sends per endpoint per day (start, stop, the odd LogMeIn change) is
  roughly 600-1,000 a day, well under the Workers free tier of 100,000.
  A `/events` request makes at most about 16 subrequests. Firestore: one
  write per event. Most endpoints log a few boots, shutdowns and network
  changes a day; laptops on VPNs or Wi-Fi log more (the build machine
  logged 26 network events in 7 days). Estimate 1,000-3,000 event writes
  a day plus the same in retention deletes once 90 days have passed,
  against Spark's 20,000 writes and 20,000 deletes a day. The first run
  backfills 7 days (46 events on the build machine), so updating all
  200 endpoints on one day could add about 10,000 writes that day:
  stagger the rollout if the project is on the free plan. Reads: one
  retention query per storing request plus three settings reads when a
  fresh alertable event arrives.
- **Tray "Check now" works again.** The tray has always dropped
  `%ProgramData%\Watchtower\.run-now`, but the service never read it, so
  Check now did nothing until the next daily check-in. The service's
  new one-minute tick looks for it, deletes it first, and runs the same
  check-in path as the schedule (failure backoff included); the next
  interval counts from that check-in. A marker that cannot be deleted
  triggers once, not on every tick.
- **Not verified:** no test against real event logs on Server 2012 R2,
  2016, 2019, 2022 or Windows 11, a real LogMeIn install, or a deployed
  worker. Event layouts for 1074, 6005, 6008, 41, 1001, 12, 7034, 7040
  and NetworkProfile 10000 were checked against one Windows 10 22H2
  machine; 7036's binary format ("KeyName/StateCode"), 7031, 42,
  Power-Troubleshooter 1, the 6008 layout on older builds and Firestore
  `batchWrite` status codes come from documentation and memory.
## Endpoints filter panel (v0.14.179)

Owner ask: a collapsible left panel like Darkroom's to drill the table
down. Interaction taken from Darkroom (fold to a rail, collapsible
groups with counts, removable chips, sheet under 900px); colours are
Watchtower's own tokens.

- **One system.** The Client / Status / Filter by selects are gone; the
  panel is the only filter UI besides the search box. State is
  `state.filter = { search, sel: { group: Set }, viewId }`. Every old
  Status option maps to a group value (Needs attention, Agent version,
  Lifecycle); every FLEET_PROP_FILTERS property is a group
  (`_propGroup`). No filter state was persisted before, so there was
  nothing to migrate.
- **Groups** are `FILTER_GROUPS` (short key, `of(agent)` -> value keys).
  OR within a group, AND across groups. `_applyEndpointFilters` makes
  one pass: rows, faceted counts (an endpoint failing exactly one group
  counts toward that group's values) and the value lists. The panel DOM
  is rebuilt only when its shape changes; otherwise counts and ticks
  update in place. Search is debounced 150 ms.
- **Lifecycle default** is Active + Retired (the old "All active"). It
  is not shown as a chip and not written to the URL unless changed.
- **URL**: `#st=stale,dead&cl=<clientId>&av=upd`. Clients by id (a
  name without an id becomes a short hash); search text never in the
  URL. The ?pc= deep-link cleanup keeps the hash; the TV wall ignores it.
- **Storage**: `wt.filters.collapsed` (unset = folded under 1280px),
  `wt.filters.open`, `wt.filters.views` (`[{id, name, sel}]`, filters
  only). Built-in views live in `FILTER_VIEWS_BUILTIN`.
- **Exports** read `_endpointsVisible` (filtered, sorted). Before, they
  read the table DOM and an empty result exported every endpoint.
- **Fit ladder**: unchanged; it measures `#endpointsWrap`, so the
  ResizeObserver re-fits when the panel opens or folds (also called
  directly on toggle).
- **Skipped facets**: Dell warranty (fetched per endpoint in the drawer,
  not in the fleet list). Veeam last result (only WSB has a health
  rollup; Backup result is WSB only). Monitoring off only counts
  endpoints whose drawer loaded `config` this session, same as before.

## Reports tab (v0.14.180)

Owner ask: "a reports tab", after finding many agents out of date, plus
a per-client "runbook" to hand over. A report shelf: list left, the
chosen report right as a calm document. Code in `reports.js`, imported
on first open (`import("./reports.js?v=" + APP_VERSION)`, like
changelog.js), so index.html only carries the markup, CSS, the
`_reportsApi()` hand-over and the hooks.

- **No second set of rules.** Reports call the dashboard's own
  functions through `_reportsApi()`: `statusOf`, `computeEndpointHealth`,
  `backupHealthOf`, `wallModel` (Needs attention = the wall's list),
  `updateAvailableFor`, and the filter engine's `FILTER_GROUPS[...].of()`
  for every bucket the filter panel also has (type, server or
  workstation, backup tool, Defender, SentinelOne). Backup problems use
  the Stats / wall rule (WSB failing or no recent backup, WSB monitoring
  not off).
- **Registry.** `REPORTS` in reports.js, one object per report: `id,
  group, title, desc, sources, retired, wide, build(ctx)`. `build`
  returns `{ summary, sections, equiv, equivNote }`; a section is
  `{ id, title, columns, rows, empty: { text, good }, note, kind, tools,
  equiv, unit }`. The header comment in reports.js is the reference.
- **Adding a report**: write one object and push it onto `REPORTS`
  (pick a `group` from `GROUP_ORDER`). Columns with `type: "time"` hold
  epoch ms (sorted as times, real dates in Excel); `type: "num"` right
  aligns. Give `equiv` (filter panel selection) when the Endpoints tab
  can list the same endpoints; client and lifecycle are added for you.
  Exports, print, PDF, sort, cards, loading and error states come free.
- **Client summary** is built from `CLIENT_SECTIONS` (functions of the
  client context). The per-client documentation pack grows by adding
  functions there.
- **Scope**: client (by id) and Include retired; decommissioned never.
  Activity adds range, type and custom dates. Hash:
  `#rp=<id>&rc=<clientKey>&rr=1&ra=&rt=&rf=&ru=`; keys do not clash
  with the filter keys. The report owns the hash while its tab shows;
  leaving the tab writes the filter hash back. A pasted `#rp=` link
  opens the tab.
- **Storage**: `wt.reports.favorites` (ids), `wt.reports.last`, through
  `_lsKey` so sample mode never touches real choices.
- **Data not in the fleet list**, loaded only on request, read only,
  with progress and Cancel: auto-update / force update (each behind
  endpoint's `config/current`, 4 at a time) and Dell warranty (worker
  `/warranty`, 3 at a time, shares the drawer's sessionStorage cache).
- **Print** is `@media print` on `body.rp-active` (chrome hidden, light
  tokens, lockup, repeating headers, rows kept whole); `doPrint()` adds
  the landscape `@page` and page-number margin boxes. **PDF** renders
  `buildPrintHtml()` in an iframe through the existing html2pdf loader
  and stamps page numbers and the confidentiality line with jsPDF.
  **Excel/CSV** are built from the sorted rows on screen.
- **Left out on purpose**: tokens, webhook URLs, passwords (no column
  reads them); scheduled or emailed reports; a custom builder; charts
  other than the agent version bars (the existing `_statBars`).
- **Reduced**: Backup health judges WSB only (other tools show their last
  result). Disk space has no Endpoints equivalent (the filter knows C:
  only). Activity covers the newest `ACTIVITY_LIMIT` (200) events.

## Settings layout and alert types table (v0.14.187, worker 0.5.0)

- **Layout.** Option 1 from `anti-slop/settings-options.html` (the
  owner's pick `#l=1&t=C`): a sticky section list (Notifications, Alert
  rules, Agent updates, Appearance) and one card per section; under
  800px the list wraps into chips. The links move focus to the card
  heading and never touch the hash (it holds the Endpoints filters).
- **Alert types table.** Option C, minus its Snoozed state: one row per
  alert type, an Off / On radio pair per channel (Email, Google Chat),
  saved on click with one merged field per write. Rows: New endpoint,
  External IP change, Dell OMSA, C: drive low, Backup failed, Backup
  disk too old, LogMeIn down / unexpected shutdown / crash, Agent
  updated (email not available), Agent uninstalled (chat not
  available). With no master URL saved the chat cells read "No URL set".
  Under ~600px of table width each row becomes a card.
- **Chat switch per type.** `settings/notifications.webhookIntake`,
  `webhookIpChange`, `webhookOmsaWarning`, `webhookDiskLow`,
  `webhookBackupDiskAged`, `webhookBackupFailure`: missing = on (the
  behaviour before 0.5.0). `webhookAgentUpdated` and
  `webhookEndpointEvents` keep missing = off. The worker reads them
  through `notificationPrefsFromDoc()` and gates every chat send with
  `chatAlertAllowed()` (type switch, then the endpoint's own
  `webhookEnabled !== false`, then a resolved URL). Email keys unchanged.
- **Not built.** A fleet-wide snooze per alert type and channel (the
  mock-up's Snoozed button): no data or worker support yet. Per-endpoint
  snoozes in the drawer are unchanged.
- **Reset all endpoints to this URL** now reads every endpoint's config
  doc (four at a time) to count the ones with their own URL; before, it
  only saw endpoints whose drawer had been opened in the session. Asks
  with a typed "reset", writes in batches of 10, reports partial failure.

## Drawer detail tables (v0.14.188)

- **One component.** `detailTableHtml(id, spec)` builds every list-like
  drawer section as a real `<table class="dtab">`: aria-label, `<th
  scope="col">` headings in sentence case, `<colgroup>` widths with
  `table-layout: fixed`, `.num` right-aligned tabular figures, `.mono`
  identifiers, long text wrapping inside its cell. Under 640px the
  wrapper becomes the `dtstack` container and each row is a card whose
  cells show their heading via `data-label`. Used by pending updates,
  network adapters, volumes, physical drives, installed apps, hotfixes,
  USB history and local administrators.
- **Sort and Show all.** Headings reuse `applySort` / `paintSortHeaders`
  (asc, desc, default); only the tbody is re-rendered. `preview` rows
  show first, the rest behind "Show all N ..." / "Hide". Sort is kept
  per table for the session, Show all per endpoint.
- **Pending updates.** `wuParse()` reads the KB from the title (the agent
  sends no KB field), drops the KB and trailing build number from the
  title, keeps only real MSRC severities ("Unspecified" means Windows
  gave none) and orders critical/security first, then by size.
  `fmtSize()` is the shared MB/GB/TB formatter. The PDF section uses the
  same helpers. Exports (CSV, Excel) are unchanged.
- **Agent gap, not fixed here.** The probe sends `Categories.Item(0)`,
  which is sometimes a product (e.g. a Windows version name) rather than
  the classification. A later agent could send the category whose
  `Type` is `UpdateClassification` plus `KBArticleIDs`; the dashboard
  shows non-classification names muted with a tooltip until then.

## Client documentation pack (v0.14.189)

- **Where.** All in `reports.js` (after `REPORTS`): `openDocPack(clientId)`
  (options dialog), `buildPack()` (model), `packHtml()` (one HTML string
  for preview, print and PDF), `packPdf()` (html2pdf in a clean iframe,
  `pagebreak.avoid: tr`, client name, page numbers and footer drawn on
  each page), `showPackView()` (full-window preview `#dpView`).
  index.html has the Clients button (`openDocPackFor`), the Reports API
  additions, the `.dp-*` / `.cd-*` styles and `editClientDetails()`.
- **Data.** Everything from loaded state, reusing `CLIENT_SECTIONS[0..1]`
  (type/status counts, Hyper-V map), `backupTools` / `backupLast` /
  `backupStatus`, `computeEndpointHealth`, `lmiHealthOf`, `netInfoOf`.
  Notes are the only on-demand read: per endpoint one `config/current`
  get and one notes query (newest 50, one-shot onSnapshot), four
  endpoints at a time. Cost for N endpoints: N + sum(max(1, notes))
  reads, about 2N. Client-safe copy or Notes off: 0 reads.
- **Secrets.** Allow-list per section plus `packClean()` on every value:
  known SentinelOne tokens, install-token hashes, master and per-endpoint
  webhook URLs, plus webhook-shaped URLs, credential query params and
  32+ character opaque strings. Client-safe drops `sensitive` columns
  and strips IPv4, MAC, service tags, serials and admin names. Sample
  mode: "Check sample packs for secrets" in the dialog
  (`docPackSelfCheck`).
- **Contact fields.** `clients/{id}.details` { contactName, phone, email,
  address, isp, circuitId, links (up to 5) } plus `detailsUpdatedAt/By`;
  the rules already let admins write any client field. Links must be
  https, with no user:password and no token/key/sig style query values.
- **Not done.** Warranty only from the session's Hardware report cache
  (no Dell call). IPv6 is not pattern-stripped (no section prints it).
- **Table layout (v0.14.190).** Columns carry `fit` (never wraps: status,
  dates, versions, hostnames, IPs, counts), `lines` (values joined with
  "\n", one per line: IPs, backup targets, last result and its time,
  disks), `list` (values joined with "\n", shown inline with a separator,
  each kept whole up to 40 characters: admins, endpoint names), `under`
  (+ `subLabel`) for the column that may move below another as a muted
  line, and `brk` on hostname columns. Free-text cells go through
  `packKeep()`, which keeps date-times, hostnames, IPs, number + unit and
  short first/last words whole. `packFit(m, geo)` lays each table out off
  screen and picks the first step that fits: `t1` side padding 6 to 4px,
  `t2` cell font 0.9em, `stack` (under columns), then last resorts `wrap`
  (long hostnames over 20 characters break at hyphens), `any` (free text
  breaks anywhere), `all`. Preview and print use the print geometry
  (`packPrintGeo`: page width less 12 mm a side, 10pt); the PDF has its
  own (`packPdfGeo`: frame 760px Letter / 737px A4 at 12px, about 8.9pt
  on the page, 8.0pt after `t2`). The preview stacks tables into cards
  below 900px (scoped to `.dp-stage`, so the PDF iframe never stacks).
  `docPackSelfCheck` strips tags before counting.
- **Known limits.** html2pdf rasterises the page, so the header row does
  not repeat on PDF page 2+ (browser Print repeats it) and there is no
  per-section landscape. The Reports tab's PDF and print
  (`buildPrintHtml`, `.rp-table`) still use `overflow-wrap: anywhere` and
  break dates, hostnames and headers mid-token: follow-up.

## Hyper-V checkpoint files and WSB warnings (agent 0.14.58, worker 0.6.0)

Owner's ask: on Hyper-V hosts, list every .avhdx file with its path and
alert when they pile up or when Windows Server Backup "completed with
warnings". A client VM ran from an .avhdx unnoticed (185 files) and lost
data back to June, so a VM running from a checkpoint file is the top
thing to surface.

- **Hard rule: read-only toward virtual machines.** `probes/hyperv.py`
  uses only Get-* cmdlets (`Get-VMHost`, `Get-VM`, `Get-VMHardDiskDrive`,
  `Get-VMSnapshot`) plus Python file listing and stat. Never Set-,
  Remove-, Merge-, Checkpoint-, Stop-, Start- or any other changing
  cmdlet; `tests/test_hyperv.py` fails if one appears in `PS_SNIPPET`.
  Watchtower reports stuck checkpoints; a person merges them.
- **Probe (`report.hyperv`).** Runs only when `vmms` is registered;
  everywhere else `{ isHost: false }` without starting PowerShell.
  Fields: `isHost, collectedAt, defaultVhdPath, defaultVmPath, vms[],
  avhdx[], avhdxCount, avhdxTotalBytes, scannedDirs, truncated`. Per VM:
  `id` (lower-case GUID), `name, state, generation, configVersion,
  uptimeSec` (Hyper-V's, 0 when off), `checkpointsEnabled,
  checkpointType` (null on 2012 R2), `automaticCheckpoints` (null before
  2019), `autoStartAction, autoStartDelaySec, autoStopAction,
  replicationMode, runningOnAvhdx, avhdxCount, avhdxTotalBytes,
  oldestAvhdxAt, disks[]` (`controllerType, controllerNumber,
  controllerLocation, path, fileName, isAvhdx, sizeBytes, exists`),
  `checkpoints[]` (`name, type, createdAt, parentName`). Per file:
  `path, fileName, dir, sizeBytes, createdAt, modifiedAt, ageHours, vmId,
  vmName, attached, verdict`. A VM that failed to read carries `_error`.
- **Scan.** Folder of each attached disk, each VM's checkpoint,
  configuration and VM folder, and the host's default VHD folder; up to
  4 levels deep, one level for a drive or share root, 5000 folders, 15 s.
  List capped at 500, attached first then oldest; `avhdxCount` /
  `avhdxTotalBytes` stay the true totals (counted up to 20000).
- **Verdicts** (pure `classify_avhdx`, first match): `replica` (Replica
  VM or Replica checkpoints), `backup_leftover` (Recovery checkpoint or
  AutoRecovery in the name), `user_checkpoint` (Standard / Production
  checkpoints listed), `orphaned` (no VM owns it, or the VM lists no
  checkpoints at all: an attached .avhdx with none is the broken chain),
  else `unknown`. Ownership: attached, else same base disk name
  (`<disk>_<GUID>.avhdx`), same folder preferred.
- **Guest side.** `report.system.physicalHost` gains `vmId` (lower-case,
  no braces) and `vmName` from the guest's KVP registry key, so the
  dashboard can match a guest endpoint to `hyperv.vms[].id` on its host
  and compare Hyper-V uptime with the guest's own boot time.
- **WSB.** `report.wsb.lastJobIssues[]` (max 50: `component, error,
  errorMessage, detailedError, detailedMessage, logFile, at`, plus
  `writer` and `applicationResult` when the log has them) parsed from the
  last job's `Backup_Error-*.log` (UTF-16; modified at or after the job
  start), and `lastJobWarnings` (job succeeded but had skipped or
  inconsistent components). `describe_wsb_code` / `describeWsbCode` turn
  80780175, 800423F0-F4, 80042336, 80042409 and 80004005 into plain
  English.
- **Alert "Hyper-V checkpoint files found".** Flags files 24 h or older:
  attached ones whatever the verdict (except replica), `orphaned`,
  `backup_leftover`, `unknown`, and `user_checkpoint` after 7 days. A VM
  running from a checkpoint leads the message (path, file count, oldest
  date, total size); then per VM at most 10 paths and "and N more",
  with counts and folders; text capped at 8000 characters for Google
  Chat. Fires when a new flagged path appears, then a weekly reminder;
  state `hypervAvhdxPaths` + `hypervAvhdxLastNotifiedAt` on the agent
  doc. Activity `hyperv_avhdx_found` / `hyperv_avhdx_cleared`. Switches
  `webhookHypervAvhdx` (default on), `emailHypervAvhdx` (default off).
  Per endpoint: `monitorHyperv: false`, host snooze, `eventSnoozes.hyperv`,
  retired.
- **Running VMs only (dashboard 0.14.196, worker 0.7.1).** Owner's ask:
  "We should only be alerted of virtual machines online running avhdx
  files, not if they are offline." One predicate per side,
  `avhdxAlertable(vm)` in index.html and worker/src/index.js: the file's
  VM (by vmId, else vmName) must have state Running, Starting, Resuming
  or Reset (a Critical suffix is ignored). Off, Saved, Paused, Stopping,
  other and missing states, and files matched to no VM, do not alert but
  stay listed in the panel with a muted label. Paused does not count:
  the guest is not executing and the existing code already shows Paused
  as not running. The agent already sends `vms[].state`; no agent change.
  The cleared activity carries `reason: not_running | files_gone`.
- **Alert "WSB completed with warnings".** Once per job
  (`wsbWarningsJobAt`), only when the job's result is Success, so a
  failed job keeps its single failure alert. Lists component names and
  decoded reasons, plus one line with the flagged .avhdx paths when the
  host has any. Activity `wsb_warnings`. Switches `webhookWsbWarnings`
  (on), `emailWsbWarnings` (off). Same endpoint gates as the WSB alert.
- **Storage caps (worker).** `capReportForStorage`: 200 files (attached,
  then oldest), 100 VMs, 64 disks and 50 checkpoints per VM, 50 WSB
  issues, strings 500 characters.
- **Known bug found here, fixed in worker 0.6.1.** The OMSA, C: drive
  low, WSB failure and backup-disk-aged throttles (`*FirstWarnAt`,
  `*LastNotifiedAt`), `wsbPrevTime`, `intakeFirstSeenAt`,
  `offlinePeriods` and `wsbPendingFailures` read `.stringValue`, but
  those ISO values are stored as `timestampValue`, so those alerts fired
  on every check-in. See the next section.

## Stored alert times read back correctly (worker 0.6.1)

Why: the worker never saw its own "last sent" times, so a host with a
standing problem re-sent the same chat message, email and activity entry
on every check-in. The bug was there from the first throttle (0.14.119)
and also stopped the intake email (0.14.132 onward).

- **One reader.** Every stored time is read with `fsTimeString`
  (timestampValue or stringValue, so documents written as strings by
  older code or by the dashboard still work) and compared with
  `sameInstant` (Firestore returns UTC, not the agent's `-05:00` form).
  Applies to `omsa*`, `cDriveLow*`, `wsbLastNotifiedAt`, `backupDiskAge*`,
  the previous `report.wsb.lastBackupTime`, `wsbPendingFailures[].attemptedAt`,
  `intakeFirstSeenAt` and `offlinePeriods[].startedAt/endedAt`.
- **Alert rules unchanged.** Same 7-day reminder, same first-warn
  transitions, activity per new WSB attempt, weekly digest.
- **Rollout, first check-in after deploy.** The old code rewrote each
  last-sent time to "now" on every check-in while the problem lasted, so
  a host alerting today reads "sent hours ago" and goes quiet until its
  weekly reminder; first-warn times restart from the last check-in, so
  "N days in warning" counts from about deploy day. A host that was
  offline for weeks with the problem still there gets one reminder. The
  old code nulled `intakeFirstSeenAt` on the second check-in, so existing
  endpoints get no late intake email; new installs get it again on their
  second check-in. `wsbPendingFailures` was emptied on every check-in, so
  no backlog digest. `offlinePeriods` drops the one dateless row the old
  code left and dedupes by start instant, so no period is listed twice.
- **Tests.** `test/time-fields.test.mjs`: its fake Firestore returns
  timestamps in UTC like the real API, and it loads the 0.6.0 code from
  git (commit 9be34e5) to reproduce the repeats and to build the
  documents a live endpoint has at deploy time.
- **Not verified:** no real Hyper-V host or real WSB log was available.
  The PowerShell was checked by hand for PowerShell 4.0 and parsed with
  the PowerShell parser; everything else runs on fixtures.

## Dell hardware health (agent 0.14.59, worker 0.7.0)

Why: Watchtower only watched Dell storage. Memory pre-failures, failed
power supplies and fans, temperature warnings and chassis intrusion were
visible only on the server itself. The owner wants all OMSA and iDRAC
hardware alerts in activity, with messages switchable per type and
channel. Read-only throughout: only `omreport`, never `omconfig`, no
racadm, no log is ever cleared (a unit test fails on those words).

- **Current state: `report.omsa.hardware`.** `probes/omsa.py` runs
  `omreport chassis` (rollup) and then, for the categories the server
  lists, `omreport chassis memory|pwrsupplies|fans|temps|volts|
  processors|batteries|intrusion -fmt ssv`. Shape: `{ collectedAt, source:
  "omsa", overall, categories: {cat: ok|warning|critical|unknown},
  components: [{category, name, status, state, detail}], truncated?,
  _error? }`. Storage components come from the controller and disk rows
  already read. Every non-ok part is kept, at most 64 per category and
  300 in all. The whole probe has a 50 s budget (under the collector's
  60 s); subcommands that do not fit are skipped and named in `_error`.
  The parsers are pure functions over the ssv text; the fixtures are
  reconstructed layouts, not captured from a real server.
- **Log entries: event kind `hardware`.** Same pipeline as the endpoint
  event log, own bookmark key `System/hardware`. OMSA writes to the
  System log as source `Server Administrator`; IDs 1050-1799 map by
  sensor group (temperature 1050, fan 1100, voltage 1150, current 1200,
  intrusion 1250, redundancy 1300, power supply 1350, memory 1400, fan
  enclosure 1450, AC cord 1500, hardware log 1550, processor 1600,
  battery 1700; offset 2 = back to normal, 3 = warning, 4-5 = critical),
  2000-2999 is storage with severity from the event level. iDRAC Service
  Module entries are matched by a list of likely provider names (not
  confirmed) and classified by message ID prefix (MEM, PSU, FAN, TMP...)
  or keywords. Only warning, critical and "back to normal" entries are
  sent. `detail = { category, severity, source: omsa|idrac, eventId,
  component, message (300), cleared }`. First read: newest 100 entries
  from the last 7 days. Skipped without touching the log when neither
  omreport.exe nor the iDRAC Service Module is installed.
- **Worker.** One pass per request (check-in or `/events`) over state
  changes and newly stored hardware events, state on the agent doc as
  `hwAlertState`. Activity type `hw_<category>`, details `{ severity,
  source, component, state, message, eventId, cleared, at }`. A log entry
  and a state change for the same part within 26 hours make one entry.
  Messages per category and channel in
  `settings/notifications.hardwareAlerts`, all off by default; once per
  part per status, weekly reminder while non-ok, one back-to-normal line
  if an alert went out. Gates as the OMSA storage alert: `monitorOmsa`,
  host snooze, `eventSnoozes.hardware`; retired hosts still report.
- **Storage is not doubled.** Storage state stays with `omsa_warning`;
  storage log entries add `hw_storage` activity only and never a
  message (`hardwareAlerts.storage` is read but not used).
- **Rollout.** The first report sets a baseline: parts already bad get
  one entry each and one message if switched on. Log entries older than
  24 hours are stored for the endpoint's list but make no activity or
  message.
- **Not verified:** no Dell server was available. The omreport ssv
  layouts and the iDRAC Service Module provider names are from memory;
  the OMSA event ID table is from Dell's Messages Reference Guide. Whether
  Lifecycle log replication is on is an iDRAC setting the agent cannot
  read from Windows, so `idrac.lcLogReplication` is not reported.

## Dental software inventory (agent 0.14.59, dashboard 0.14.193)

Why: most clients are dental practices and the owner wants every server
checked for dental programs (Dentrix, Carestream / CS, Eaglesoft, DEXIS,
DTX Studio, MacPractice and the rest) with versions, install dates and
last updated dates. Read-only throughout (a unit test fails on registry
writes, process launches, deletes or directory listing).

- **One catalog, two copies.** `DENTAL_CATALOG` in
  `agent/probes/software.py` and the block between
  `DENTAL_CATALOG_JSON_START` / `_END` in `index.html`. Entry: `{ id,
  product, vendor, category, platform, names[], publishers[], exclude[],
  companionOf[], files[], services[] }`. Regexes are a JS-compatible
  subset matched case-insensitively against the display name; first
  match wins, so specific products sit above general ones.
  `tests/test_dental.py` fails when the two copies differ. Change the
  Python first, then paste its JSON.
- **Agent.** Each `software.installed[]` entry gains `modifiedAt` (the
  Uninstall key's last-write time, ISO UTC, via `QueryInfoKey`) and
  `installLocation`. `software.dental[] = { id, product, vendor,
  category, source: registry|file|service, name, version, installDate,
  modifiedAt, path }`, one row per product: Uninstall match first, then a
  fixed list of program files (file version via `GetFileVersionInfo`,
  mtime), then fixed service names (registry `ImagePath`). No folder
  walks, 3 s budget. `companionOf` products (SQL Anywhere, FairCom) are
  kept only next to their parent. Never raises; worker stores the whole
  report, so no worker change.
- **Dashboard.** `dentalOf(a)` = the agent's `dental` rows plus the same
  catalog matched in the browser over `installed`, so endpoints on older
  agents show their products today. "Last updated" is `modifiedAt`;
  older agents show "Needs agent 0.14.59", a new agent with no date
  shows a dash. Drawer section, Reports > Software > Dental software
  (Products by client with the different-versions flag, servers with
  none found, the endpoint list with servers only on by default), filter
  group `ds`, a fleet export column and an endpoint export sheet.
- **Not verified:** no dental install was available. Display names for
  the big products (Dentrix, Eaglesoft, Open Dental, CS Imaging, DEXIS,
  Sidexis, Romexis, VixWin) are well known; vendor folder paths, service
  names and most companion and communication tool names are best
  guesses. MacPractice is macOS only and cannot be seen.

## Open questions (deferred)

- ~~Should the agent also report Hyper-V VM list?~~ Done in agent 0.14.58.
- Network LAN map (ARP table) — useful but feels intrusive on client LAN
- Should the dashboard show a side-by-side diff between check-ins so we
  can see software-installed/removed deltas?
- Long-term: graduate from `onboarding@resend.dev` to verified
  `alerts.<umbrella-domain>` Resend sender for proper branding even
  though it only emails us.
