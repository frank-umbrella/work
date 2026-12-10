# Backup Audits

Internal tool for Umbrella Automation employees to submit and track **backup
audits** for client servers — the digital replacement for the
`Backup Audits.xlsx` spreadsheet.

Live: <https://frank-umbrella.github.io/work/backups/>

## What it does

- **Google sign-in, restricted to `@umbrellaautomation.com`.** It shares
  Watchtower's login — the **same Firebase project** (`watchtower-6fbe1`), so
  a signed-in employee is signed into both. Nobody else can see anything.
- **Submit / edit audits** per server or workstation. A short **Core** form
  (client, server, auditor, date, priority, backup solutions, last backup,
  drive state, recovery media, errors, notes) plus an expandable **Advanced**
  section covering everything the spreadsheet tracked: Veeam agent state,
  Carbonite, Windows Server Backup disks + rotation, iDRAC / OpenManage,
  credentials, system state, and the important backup paths.
- **Dashboard** with summary stats, search, client / auditor / priority
  filters, a "Focus only" toggle, a column chooser, and sortable columns. The
  table wraps to fit the screen — no horizontal scrolling. Click any row for
  the full detail drawer.
- **Import / export** — pull rows in from a filled `.xlsx` or `.csv`, export
  the current view to Excel or CSV, and download a **blank template** (`.xlsx`
  with a "How to fill" sheet listing the allowed values). Powered by SheetJS,
  lazy-loaded only when used.
- **Light / dark theme** toggle (remembers your choice; defaults to your OS
  preference).
- **Activity log** — every create / edit / delete / import, with a per-field
  diff. Visible only to an owner-managed allowlist (Settings tab).
- **End-of-day email digest** of all changes, sent to
  `frank@umbrellaautomation.com` by `backups-worker` (see `worker/`).

## Architecture

- `index.html` — single-file SPA. Firebase Auth (Google) + Firestore.
  No build step.
- Firestore collections (in `watchtower-6fbe1`): `/backup_audits`,
  `/backup_activity`, `/backup_settings/activity_viewers`, `/backup_users`,
  and `/backup_secrets` (owner-only credential store, see below).
- Security rules live in **`../watchtower/firestore.rules`** (a Firebase
  project has one ruleset; Backups' rules were appended there). Deploy from
  `work/watchtower` with the account that owns `watchtower-6fbe1`.
- `worker/` — `backups-worker`, a Cloudflare Worker on the Umbrella account
  that emails the daily digest. See `worker/README.md`.

## Access control

- Since v0.9.0, a verified `@umbrellaautomation.com` user can read and submit
  audits only when Backup Audits is switched on for them on the **Access
  Portal** (`/access/` on the Loadout site, key `backups`): their own switch,
  or the Onboarding default when they have none. No default saved means off.
  The owner and admins always get in; a paused account never does. The rules
  (`backupsOpen()` in `../watchtower/firestore.rules`) enforce the same test.
- The **Activity** tab is gated: `frank@umbrellaautomation.com` (owner) always
  sees it and is the only one who can add/remove other viewers via **Settings**.
- Passwords entered in the Advanced section are masked in the table and detail
  drawer (click "reveal" to show), and never displayed in the digest email.

## Deploying

The SPA is static — pushing to `frank-umbrella/work` publishes it via GitHub
Pages. Two server-side pieces are deployed separately:

1. **Firestore rules** (required before reads/writes work):
   ```sh
   cd work/watchtower
   firebase deploy --only firestore:rules --project watchtower-6fbe1
   ```
   Must be run by the Google account that owns `watchtower-6fbe1`.
2. **Digest worker**: see `worker/README.md`.

## Changelog

### v0.12.0 - 2026-12-10
The dashboard table was feeling crammed. This is a density pass — no columns
were added or removed and the table still fits without sideways scrolling.
- Taller rows with more line spacing so wrapped tag and error cells no longer
  run into the row below.
- Quieter headers: sentence case instead of ALL CAPS (which also narrows the
  columns), with a single stronger line under the header row.
- Backup-solution tags get a little more breathing room, and numbers line up
  (tabular figures) so dates and counts read cleanly down a column.

### v0.11.0 - 2026-12-10
Two dashboard tweaks for working with a growing list.
- **Retired records are hidden by default.** Audits marked retired (dead or
  past clients) no longer clutter the active list. A **Show retired** toggle in
  the toolbar brings them back when you need them, and a **Retired** stat card
  shows how many there are. The fleet counts (audited servers, clients, etc.)
  now count active audits only.
- **Tag-click ordering.** Clicking a backup-solution tag already filters to it;
  now it also pulls that solution to the front of every row's tag cell, so the
  matching tags line up neatly down the column.

### v0.10.0 - 2026-12-10
Server passwords are now visible only to the owner. Before this, the password
for each audit sat on the audit record itself, where any signed-in Umbrella
admin could reveal it. Now each password lives in a separate, owner-only store
that Firestore refuses to anyone but `frank@umbrellaautomation.com` — real
access control, not just a hidden field.
- Passwords moved out of `/backup_audits` into a new `/backup_secrets`
  collection, locked to the owner by a Firestore rule. Existing passwords were
  migrated across and removed from the audit records.
- The **Password** field only appears — in the form and in the detail
  drawer — when the owner is signed in. Everyone else no longer sees it at all.
- The owner reveals a password on demand in the detail drawer; it's fetched
  only at that moment, never loaded with the rest of the audit.

### v0.9.1 - 2026-12-09
The wall board TV's account could have opened Backup Audits if the
onboarding default was ever turned on, even though the Access Portal shows
its switch as off and locked.
- The wall board account never opens Backup Audits now, in the app and in
  the rules. Nothing changes for anyone else.

### v0.9.0 - 2026-12-09
Backup Audits now follows the **Access Portal**, like Loadout and Maps, so
the owner decides who can open it instead of everyone on the domain. It
starts **off** for everyone except the owner and admins; turn it on per
person, or for everyone at once with the Onboarding default.
- Signing in adds you to the Access Portal's list if you are not on it yet,
  so an admin can find you and switch you on.
- When it is off for you, you see a short card that says so, with a Sign out
  button. No audit data loads.
- A switch flipped by an admin opens or closes the app right away, no reload.
- A paused account sees a "paused" card. After an admin uses **Sign out
  everywhere**, you are signed out and asked to sign in again.
- If the access check cannot reach the server, the app stays closed and asks
  you to check the connection and reload.

### v0.8.1 — 2026-11-23
Added **Veeam ClientId** and **Veeam JobId** fields (new columns in the audit
sheet). They're available in the column chooser and the detail drawer, marked
with the Veeam icon; not shown by default so the dashboard stays clean. Also
re-synced the live data from the updated Google Sheet (46 servers, 23 clients).

### v0.8.0 — 2026-06-15
- **Per-server audit history.** Each audit is its own dated record and is never
  overwritten. The detail drawer shows a **History** list of every past audit
  for that client + server (click any to view it), and a **"+ New audit"**
  button creates a fresh dated record pre-filled from the current one (the old
  audit is kept). A **"Latest per server"** toolbar toggle collapses the
  dashboard to each server's most recent audit, with the full history a click away.
- **Column presets.** Save the current columns (visibility + order + widths) as
  a named preset from the Columns menu; apply or delete presets. Stored on your
  profile, so they sync across devices.

### v0.7.0 — 2026-06-15
**Drag-to-resize columns**, like a spreadsheet: grab the right edge of any
column header and drag to widen/narrow it. Widths are saved to your profile
(cross-device). Double-click the edge to reset a column to automatic sizing.
(Resize is available in normal mode; the Reorder button still handles drag
reordering separately.)

### v0.6.1 — 2026-06-15
Fixed the detail-drawer Export menu showing as an empty white box: it was
anchored right and opened off the drawer's left edge, where the drawer's
overflow clipped the text. It now anchors left and opens within the drawer.

### v0.6.0 — 2026-06-15
- **"VM - N/A" / "Workstation - N/A" cells** now show a compact **VM / WS bubble**
  instead of the repeated text.
- **"Last backup" with a Veeam icon** (dropped the "(Veeam)" suffix). Column
  headers may now wrap to two lines so date columns stay narrow.
- **Click a backup-solution tag** (Veeam / Carbonite / Windows Server Backup …)
  to filter the dashboard to that solution; a chip shows the active filter,
  click it (or the tag again) to clear.
- **"Days since local backup"** turns amber when over 30 days, matching the
  WSB date rule.

### v0.5.0 — 2026-06-15
- **Clients editor** in Settings: rename a client or set its ID; the change
  applies to every audit for that client (and is logged to Activity).
- **30-day staleness highlight**: the WSB "Last local backup", the Veeam "Last
  backup", the rotation-disk copies, and the OMSA/iDRAC "Drive health last
  checked" date cells turn amber when older than 30 days.
- **Health highlight**: drive-state / OME-state / system-state cells turn red
  when the value reads as a problem (failure, non-critical, predicted, etc.)
  and green when healthy.
- **Windows icon** marks every Windows Server Backup / local column (the sheet's
  "LOCAL" section) in the table headers and detail drawer.
- (Last WSB backup was already a default column.)

### v0.4.1 — 2026-06-15
Columns now size to their content (auto layout): short columns like Client ID,
dates, and status shrink to fit, while wide columns (backup-solution tags, long
free text) are capped so their content wraps instead of stretching the table.
Still fits the width without a horizontal scrollbar.

### v0.4.0 — 2026-06-15
- **Reorder columns by drag-and-drop.** A "Reorder" button unlocks the table
  headers so you can drag them into the order you want; click "Done" to lock.
  The order saves to your profile. While locked, headers sort as before.
- Fixed the **light theme** not recoloring the top bar / active tab (they used
  hardcoded dark values; now themed).

### v0.3.0 — 2026-06-15
- **Per-audit export** from the detail drawer: branded **PDF** (Umbrella
  Automation logo), **Excel**, **CSV**, and a **screenshot** (PNG). Passwords
  are masked in the PDF/screenshot.
- **Column layout + theme now save to your profile** (`/backup_users/{uid}`),
  so they follow your account across devices (localStorage still paints first).
- **Colour-coded backup-solution tags** (Veeam Cloud, Veeam USB, Carbonite,
  Windows Server Backup, None).
- Imported the **Client ID** column from the sheet and turned it on by default.
- Disambiguated the backup dates: **"Last backup (Veeam)"** (Veeam Cloud) vs
  **"Last local backup [Disk 1]"** (Windows Server Backup) — both shown by
  default — matching the sheet's grouped headers.

### v0.2.1 — 2026-06-15
Dropped the spreadsheet-only "Focus / needs attention" data column. In its
place, every row has a checkbox in a leading column that **highlights the row**
(amber tint + left bar) when ticked — toggled inline without opening the record.
The "Highlighted only" filter and stat still work off the same flag.

### v0.2.0 — 2026-06-15
Spreadsheet round-trip and polish. Added Excel/CSV import, Excel/CSV export,
and a downloadable blank template (with a "How to fill" sheet) so the tool can
fully replace passing the `.xlsx` around — people can still work in Excel when
they want and load it back in. Added a light/dark theme toggle. Fixed the
dashboard's horizontal scrollbar (the table now wraps to fit any width).
Added a proper favicon set, an Open Graph share image, and theme-color meta.

### v0.1.0 — 2026-06-15
Initial release. Replaces the `Backup Audits.xlsx` "Data" sheet with a
collaborative web tool so any employee can submit audits and everyone sees a
live dashboard instead of passing a spreadsheet around. Built on Watchtower's
existing Google login so there's nothing new to authorize. Adds a
viewer-restricted Activity log and an end-of-day digest email — the two things
a shared spreadsheet couldn't do.
