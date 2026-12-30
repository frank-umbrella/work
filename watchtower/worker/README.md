# watchtower-worker

Cloudflare Worker that receives daily check-ins from watchtower agents
running on client PCs. Validates the shared install token, writes status
+ history to Firestore via a service account, and fires Resend email +
optional webhook POST when an agent's external IP changes.

Single endpoint:

```
POST /checkin
Authorization: Bearer <WATCHTOWER_INSTALL_TOKEN>
{
  "pcId": "<stable uuid generated at install>",
  "agentVersion": "0.1.0",
  "hostname": "OPFD-SERVER",
  "client": "OPFD",
  "ts": "2026-05-22T07:33:21Z",
  "report": { ...Belarc-lite fields... }
}
```

Plus `GET /healthz` for liveness.

## Deploy

```powershell
# One-time setup
npm install
wrangler login

# Set secrets (each prompts for the value)
wrangler secret put FIREBASE_SERVICE_ACCOUNT_JSON   # paste the full service-account JSON
wrangler secret put RESEND_API_KEY                  # paste your Resend API key
wrangler secret put WATCHTOWER_INSTALL_TOKEN        # paste a 32-byte random base64 string

# Deploy
wrangler deploy
```

Worker URL: `https://watchtower-worker.umbrelladev.workers.dev`

## Tests

```powershell
npm test
```

Runs `test/agent-updated.test.mjs`, `test/decommission.test.mjs`,
`test/enable-logmein.test.mjs`, `test/endpoint-events.test.mjs`,
`test/ip-geo.test.mjs`, `test/notification-prefs.test.mjs` and
`test/hyperv-wsb-alerts.test.mjs` with plain node. No install needed.
Covers the agent version change logic, the `agent_updated` webhook
bodies, decommission and the uninstall request (delivered until the
uninstall is confirmed, then cleared so a reinstall stays), Turn LogMeIn on (the request endpoint, exactly-once delivery at
check-in, and storing the agent's result), the endpoint event log
(auth, sanitizing, no duplicates on resend, the activity mirror, the two
alert switches, retention), the ISP and location lookup, and the chat
switch per alert type (defaults, each type gated by its own switch), and
the Hyper-V checkpoint-file and WSB "completed with warnings" alerts
(fire, no repeat on the next check-in, re-fire on a new file, weekly
reminder, cleared entry, switches, mute and snooze, one alert per job), and
the stored alert times (OMSA, C: drive, WSB failure, backup disk age,
intake, offline periods: one message per condition, weekly reminder,
old string-valued documents, and what a live endpoint does on its first
check-in after an upgrade). Nothing in them calls the network; Firestore
is an in-memory fake.

## Changes

- **0.7.2** (dashboard 0.14.198): the failed-backup email's warning sign
  is the Lucide triangle-alert icon (`mail-icons/triangle-alert.png` on
  the dashboard site) instead of an emoji character. Push the dashboard
  first so the image exists when the first email goes out.
- **0.7.1**: AVHDX alerts only for virtual machines that are running.
  The owner asked to hear about leftover checkpoint files only when the
  virtual machine using them is online; a switched-off VM with old
  AVHDX files is not urgent. `avhdxAlertable(vm)` reads the Hyper-V
  state the agent already sends (`report.hyperv.vms[].state`): Running,
  Starting, Resuming and Reset (with or without the Critical suffix)
  count; Off, Saved, Paused, Stopping and any other or missing state do
  not, and neither does a file matched to no VM. Such files are still
  stored for the dashboard, they just leave the alert (chat, email,
  activity, the WSB warnings line). A VM that starts later alerts at the
  next check-in. When the last alerted VM stops, the
  `hyperv_avhdx_cleared` entry carries `details.reason: 'not_running'`
  (files still on the host) or `'files_gone'`, so it never reads as if
  the files were merged; no chat message or email is sent for either.
  On the first check-in after deploy, a host whose only alerted files
  sit on a stopped VM or on no VM logs one such cleared entry.
- **0.7.0**: Dell hardware alerts (agent 0.14.59). Until now Watchtower
  only heard about Dell storage; a failing DIMM, a dead power supply or
  fan, or an overheating server went unnoticed until someone looked at
  the box. The agent now sends the state of every part OMSA reports
  (`report.omsa.hardware`) and the hardware entries OMSA and the iDRAC
  Service Module write to the Windows System log (event kind
  `hardware`). The worker writes one activity entry, type
  `hw_<category>`, when a part gets worse, when a warning or critical log
  entry arrives, and when a part returns to normal; a log entry and a
  state change for the same part within about a day make one entry.
  Messages are off until switched on per category and channel in
  `settings/notifications.hardwareAlerts` (for example
  `{ memory: { webhook: true, email: true } }`): one message per part and
  status, then a weekly reminder while it stays bad, and one "back to
  normal" line if an alert had gone out. The first report from a server
  sets a baseline: parts already bad get one entry each (and one message
  if switched on), never one per check-in, and log entries older than a
  day are kept in the endpoint's event list without alerting, so the
  rollout does not flood. Muting follows the OMSA storage alert:
  `monitorOmsa: false`, the host snooze or `eventSnoozes.hardware`
  silence it; retired hosts still report. Storage stays with the existing
  OMSA storage alert; storage log entries only add `hw_storage` activity,
  so a failing disk is never announced twice. Tests:
  `test/hardware-alerts.test.mjs`.
- **0.6.1**: fixes repeat alerts. The worker saves times as Firestore
  timestamps but read most of them back as plain text, so it never saw
  its own "last sent" time. Every check-in from a host with a Dell
  hardware warning, a low C: drive, a failing Windows Server Backup or an
  old backup disk sent the chat message and email again and added another
  activity entry, instead of once and then a weekly reminder. All stored
  times now go through one reader (`fsTimeString`) that accepts both
  forms, and two times are compared as instants (`sameInstant`), since
  Firestore returns them in UTC. Also fixed by the same bug: the intake
  email on a new endpoint's second check-in had not been sent since
  0.14.132 and will start again for new installs; offline periods now
  keep their dates (a dateless leftover row is dropped); WSB failures
  that wait for the weekly digest are now listed in it. On deploy nothing
  floods: the old code rewrote these times on every check-in, so a host
  alerting today reads "sent a few hours ago" and stays quiet until its
  weekly reminder is due. Tests: `test/time-fields.test.mjs`.
- **0.6.0**: two new alerts for Hyper-V hosts (agent 0.14.58).
  "Hyper-V checkpoint files found" fires when a host has .avhdx files
  that are a day old or more and look stuck (orphaned, left by a backup,
  cause unknown, or a user checkpoint older than 7 days). A VM that is
  running from a checkpoint file leads the message, because that is how
  a client lost months of data unnoticed. It alerts again only when a new
  file shows up, plus a weekly reminder while any remain, and logs
  `hyperv_avhdx_found` / `hyperv_avhdx_cleared`. "Windows Server Backup
  completed with warnings" fires once per backup job that succeeded but
  skipped or could not snapshot some components, with the reasons in
  plain English; a failed job still gets only the failure alert.
  Switches in `settings/notifications`: `webhookHypervAvhdx` and
  `webhookWsbWarnings` (on unless set to false), `emailHypervAvhdx` and
  `emailWsbWarnings` (off unless set to true). Per endpoint,
  `monitorHyperv: false` and an `eventSnoozes.hyperv` snooze silence the
  Hyper-V alert. Both throttles read their stored time with
  `fsTimeString`, so they hold. Per-event snooze times stored as
  Firestore timestamps are now read too (before, only strings counted).
  The stored report is capped: 200 checkpoint files (attached ones and
  the oldest first; the true totals stay in `avhdxCount` /
  `avhdxTotalBytes`), 100 VMs, 50 WSB issues. Watchtower only reports
  checkpoint files; it never merges, deletes or changes a VM.
- **0.5.1**: a reinstalled endpoint no longer removes itself again.
  Decommission sets `uninstall: true` in the endpoint's config, and
  nothing ever cleared it, so an endpoint that came back with the same
  pcId (Watchtower installed over an install whose `config.json` was
  still there) was told to uninstall at its first check-in. Now the
  uninstaller's `POST /uninstall` clears the flag and stamps
  `uninstallClearedAt`. Until that call arrives, every check-in still
  gets `uninstall: true`, so an endpoint that is offline for weeks, or
  that failed to remove itself the first time, is still removed. While
  the request is pending the endpoint stays decommissioned and no
  `agent_reactivated` entry is written; before, each of those check-ins
  marked it active again. A flag left on an endpoint already marked
  `agent-uninstall` (from before this fix) is cleared at its next
  check-in, which then counts as a reinstall.

- **0.5.0** (dashboard 0.14.187): a chat switch per alert type. Each
  type that posts a chat message has a boolean in
  `settings/notifications` beside its email key: `webhookIntake`,
  `webhookIpChange`, `webhookOmsaWarning`, `webhookDiskLow`,
  `webhookBackupDiskAged`, `webhookBackupFailure` (missing means on, so
  nothing changes on deploy), plus the existing `webhookAgentUpdated`
  and `webhookEndpointEvents` (missing means off). Every chat send goes
  through one gate, `chatAlertAllowed()`: the type's switch, then the
  endpoint's own webhook switch and a resolved URL, as before. Email
  keys are unchanged. Uninstalls still send email only.

- **0.4.0** (agent 0.14.57): endpoint event log. Each endpoint now keeps
  a log of when it started, shut down or restarted (and who started a
  planned one), crashed, went down unexpectedly, slept, woke, joined or
  left a network, when LogMeIn stopped or started, and when it could not
  reach Watchtower. New `POST /events` (install token, like `/checkin`);
  check-ins can carry the same `events`. Stored once per event under
  `agents/{pcId}/events` and kept 90 days. LogMeIn down/up, unexpected
  shutdowns and blue screens also appear in the fleet activity log.
  Chat and email alerts for those are available but off until someone
  turns on `webhookEndpointEvents` / `emailEndpointEvents` in
  `settings/notifications`. Also: the alert snooze is now read whether
  it was saved as text or as a date.

- **0.3.0** (agent 0.14.56): Turn LogMeIn on. An admin can ask one
  endpoint to set its LogMeIn service back to automatic start and
  start it, for when someone stopped or disabled it. New
  `POST /enable-logmein` (`{ pcId }`, or `{ pcId, cancel: true }` to
  withdraw). The next check-in clears the request and then tells the
  agent, so it runs once and never repeats on its own. Agents older
  than 0.14.56 would ignore it, so the request is refused with a 409
  instead of sitting there. The agent's result is stored on the
  endpoint as `logmeinEnableResult` and logged in activity. No email or
  webhook.

- **0.2.0** (dashboard 0.14.177): on every agent version change the
  check-in writes an `update_applied` activity entry (`from`, `to`,
  `direction`, and `forced` when Force update now was pending). If
  `settings/notifications.webhookAgentUpdated` is `true` (missing means
  off), it also posts an `agent_updated` webhook, subject to the usual
  per-endpoint webhook switch, monitoring switch, retired state and
  endpoint-wide snooze. No email.

## Install tokens

Per-client tokens are generated in the dashboard's Clients tab and
stored as `/install_tokens/{sha256(rawToken)}` documents in Firestore.
The agent presents its token on every `/checkin`; the worker SHA-256s
the presented value and looks up the doc to confirm validity + binding.
See `src/index.js` `validateToken()`.

The legacy `WATCHTOWER_INSTALL_TOKEN` env var is still honored as a
single shared-secret fallback &mdash; useful as an emergency backdoor
if Firestore is unreachable, or for one-off testing. Leave it unset in
steady-state production once all installs are on per-client tokens.
