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

## Open questions (deferred)

- Should the agent also report Hyper-V VM list? (Belarc does — easy add)
- Network LAN map (ARP table) — useful but feels intrusive on client LAN
- Should the dashboard show a side-by-side diff between check-ins so we
  can see software-installed/removed deltas?
- Long-term: graduate from `onboarding@resend.dev` to verified
  `alerts.<umbrella-domain>` Resend sender for proper branding even
  though it only emails us.
