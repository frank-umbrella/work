// Watchtower change log, shown by the version chip in index.html.
// Newest first. Every release adds an entry here and bumps APP_VERSION in index.html and the chip in docs.html.
// Loaded with import() the first time someone opens "What's new", so
// it is not part of the page's first download.
//
// hand-curated list of notable changes per version, newest
// first. Add a new entry here when shipping anything worth surfacing
// to the operator (UI changes, new probes, behavior changes, security
// fixes). Patch-level no-op bumps don't need entries -- only stuff a
// human reader would want to know about.
export const CHANGELOG = [
  { version: "0.14.198", date: "2026-12-30", changes: [
    "The Status column spelled out \"2 critical\" on every row with a problem, and left out any warnings the endpoint also had. It now shows just the number in the alert's color: red for critical, amber for warnings, both when there are both. Click a number to see the alerts, critical first.",
    "The separate Old report label is gone from that column, because it was already one of the warnings being counted. Endpoints with no alerts still say Healthy.",
    "The failed-backup email used an emoji for its warning sign. It now uses the same icon as the dashboard (needs worker 0.7.2).",
  ] },
  { version: "0.14.197", date: "2026-12-28", changes: [
    "The other internal apps open a list of apps from the mark at the top left, but Watchtower did not, so getting from here to Loadout or the CRM meant typing an address. Right-click the Watchtower mark, or press and hold it on a phone, to open the same list. Each app opens in a new tab.",
    "Apps that are off for you are greyed out. A plain click on the mark still goes back to the dashboard, and the TV wall is unchanged.",
  ] },
  { version: "0.14.196", date: "2026-12-21", changes: [
    "AVHDX alerts now only fire for virtual machines that are running. A virtual machine that is switched off with leftover AVHDX files is still listed in the endpoint panel, but it no longer counts as a warning.",
    "That covers every place the alert shows: the endpoint's status, Needs attention, the alert chip, the TV wall, Reports and the documentation pack's Open problems, and the chat message and email (worker 0.7.1). AVHDX files that belong to no virtual machine no longer alert either.",
    "In the Hyper-V section each group of files shows its virtual machine's state, such as Virtual machine is off, State not reported or Not attached to a virtual machine, with a note that those files do not raise an alert. A virtual machine that is started again alerts at the host's next check-in.",
    "When a virtual machine with alerted files stops, Activity says the alert ended because the virtual machine is no longer running and that the files are still on the host, so it does not read as if they were merged.",
  ] },
  { version: "0.14.195", date: "2026-12-16", changes: [
    "Fixed: with the Endpoints list filtered down to a few rows, such as one client, the page scrolled far past the footer into empty space. Hidden labels in the filter panel were being placed below the page and stretching it.",
  ] },
  { version: "0.14.194", date: "2026-12-16", changes: [
    "The \"VM running from a checkpoint file\" alert now shows what it rests on: which VM, the exact file Hyper-V lists as its attached disk, and when the host last read it. The warning used to be a bare claim with only a comment box under it, so it was hard to tell a real problem from one that was already fixed.",
    "Each warning says that a fix made since the last reading shows up at the host's next check-in, and the comment box now says it is optional and changes nothing on the endpoint.",
    "The Hyper-V virtual machines list shows the Windows computer name inside each VM, linked to its own endpoint, when that VM has a Watchtower agent.",
  ] },
  { version: "0.14.193", date: "2026-12-16", changes: [
    "Knowing which dental programs a practice runs, and in which version, meant remoting into each server. Reports has a new Dental software report: Dentrix, Eaglesoft, Open Dental, the Carestream (CS) programs, DEXIS and DTX Studio, Sidexis and Schick, Romexis, Dolphin and more than 70 others, with the version, the install date and the date it was last updated, servers first.",
    "Above the list, Products by client shows what each client runs and on how many machines, and flags a product that runs different versions inside one client, such as a server on one Dentrix version and the front desk on another. A second table lists the servers where no dental software was found. The endpoint panel has a Dental software section, the Endpoints filter has a Dental software group, and the exports carry the list.",
    "Both lists also show each machine's service tag and, for Dell hardware, when its warranty ends, so an out-of-warranty server running the practice's software stands out; a Warranty filter narrows them to expired warranties or ones ending within 90 days.",
    "It works with the data agents already send. Agent 0.14.59 adds the last updated date and also finds programs that are not in Programs and Features by checking their usual install folders and services. MacPractice runs only on macOS, so the Windows agent cannot see it. Watchtower only reads this; it changes nothing on the endpoint.",
  ] },
  { version: "0.14.192", date: "2026-12-16", changes: [
    "A failing memory module, a dead power supply or an overheating Dell server only showed on the server itself, so it could go unnoticed until it took the server down. Dell servers with OpenManage now get a Dell hardware section in the endpoint panel: one status per part category (memory, power supplies, fans, temperature, voltage, processors, batteries, chassis intrusion, storage), the parts that are not OK with OpenManage's own words for them, and every healthy part folded away underneath.",
    "Hardware warnings, critical entries and back-to-normal entries from OpenManage and the iDRAC Service Module show in Activity with the part, its state, the log message and where it came from. Pick Dell hardware in the Type filter for all of them, or one kind such as Memory or Power supplies. The endpoint's own Activity tab has a Hardware button for the same entries.",
    "A server with a critical part turns critical, one with a warning turns amber, and both show on the TV wall, in the alert chip and under Needs attention: Dell hardware problem. Stats has a Dell hardware card with a count per category, and the exports have the overall status and the failing parts. Turning OMSA monitoring off for a server mutes these the same way it mutes storage.",
    "Messages are off until you turn them on. Settings has a Dell hardware alerts table with an email and a Google Chat switch for each kind of part; a message goes out once, then weekly while the part stays unhealthy, and once when it is back to normal. Disks keep their own Dell storage warning (OMSA) switches, renamed from Dell hardware warning so the two are not confused. A single server's hardware alerts can be snoozed from its Events tab.",
    "Watchtower only reads what OpenManage reports; it never changes or clears anything on the server. Needs agent 0.14.59 or newer; servers on an older agent show a note.",
  ] },
  { version: "0.14.191", date: "2026-12-16", changes: [
    "A Hyper-V VM can run for months from a checkpoint (.avhdx) file without anyone noticing, and Windows Server Backup quietly skips it. Losing that chain of files loses every change since the first one. Hyper-V hosts now have a Hyper-V section in the endpoint panel, and a VM running from a checkpoint file is the first thing in it, in red once the file is a day old: which file, how many checkpoint files the VM has, the oldest date and the total size.",
    "Every .avhdx file found beside the virtual disks is listed by VM, with its folder (copy button included), size, age and a plain-words verdict: made on purpose, left over from a backup, a Replica recovery point, orphaned, or not explained. Files under 24 hours old are marked as possibly part of a backup still running. Long lists show 10 per VM with Show all.",
    "Each VM's checkpoint setting, automatic start and stop actions, generation, attached hard drives (SCSI and IDE, with path) and checkpoints are listed too. When the VM has its own Watchtower agent, its Windows uptime sits next to Hyper-V's, and a restart inside a VM that kept running is spelled out.",
    "When the VM has its own Watchtower agent, its endpoint panel shows the same findings at the top of Overview, as seen by the host: the checkpoint warning, its settings, hard drives, uptime and any backup item skipped for it, with a button to open the host's Hyper-V section. The VM's own status turns critical too, so it is not missed when someone looks at the VM instead of the host.",
    "Windows Server Backup warnings and skipped items now show in the backup section with each error code in plain words, for example 80780175: this item was skipped, so it is not in the backup. A skipped VM that has checkpoint files is pointed out.",
    "New filters under Needs attention (Running from a checkpoint file, Checkpoint files found, Backup had warnings), a Stats card with the same counts, export columns, two Settings switches for the alerts, and a per-host switch and snooze for them in the endpoint panel. Watchtower only reports all this; it never merges, deletes or changes anything on a VM. Needs agent 0.14.58 or newer on the Hyper-V host; older agents show a note.",
  ] },
  { version: "0.14.190", date: "2026-12-16", changes: [
    "The tables in the documentation pack split words to fill equal columns: \"Healthy\" broke after the \"h\", dates lost their time to the next line and hostnames broke at a hyphen, so almost every row was two lines tall. Each column now gets the width its content needs. Status, dates, versions, hostnames and IP addresses stay on one line; only free text such as the operating system, notes or a problem's detail wraps, and only between words.",
    "Several values in one cell are listed one per line (internal and public IP, backup targets, disks) instead of running on as a sentence. The time of the last backup sits under its result.",
    "When a table is still too wide for the page, the pack tightens the spacing, then uses a slightly smaller font, then moves a less important value under the endpoint name (role, backup tool, iDRAC, service tag) or the backup disk age under Health. The Agent version heading is now just Agent.",
    "The PDF text is a little larger (about 9pt) and the PDF lays out its tables for its own page width, Letter or A4.",
  ] },
  { version: "0.14.189", date: "2026-12-15", changes: [
    "Handing a client over to a colleague, or keeping a record of what a client has, meant copying details out of several tabs. Each client now has a documentation pack: one document with its endpoints, Hyper-V hosts and their virtual machines, backups, security and remote access, hardware, network, open problems and notes. Find Documentation pack on the client's row in the Clients tab, or on the Client summary report.",
    "Preview shows the pack on screen; Print and Save as PDF put the client name and page numbers on every page. Each section says when its data was last reported, and an empty section says why.",
    "A client-safe copy leaves out IP addresses, MAC addresses, service tags, serial numbers, local administrator usernames and internal notes, so you can give it to the client. Passwords, install tokens, SentinelOne tokens and webhook addresses are never in any pack.",
    "Edit client details, in the client's expanded row, keeps a main contact, phone, email, site address, ISP, account or circuit ID and up to five links for the pack. Do not store passwords there.",
  ] },
  { version: "0.14.188", date: "2026-12-15", changes: [
    "The lists in the endpoint panel, starting with pending Windows updates, were hard to read: values ran together and wrapped unevenly. They are now proper tables with one value per column, sizes in GB where that is clearer, and the KB number on its own.",
    "Pending updates put security and critical ones first and link each KB number to Microsoft's support article. When Windows gives no severity, the panel says so once instead of repeating \"Unspecified\" on every row, and the Severity column only appears when at least one update has one.",
    "Network adapters, volumes, physical drives, installed apps, hotfixes, USB devices and local administrators use the same table. Click a column heading to sort. On a phone each row becomes a small card with a label on every value, so nothing scrolls sideways.",
    "The PDF export lists pending updates the same way.",
  ] },
  { version: "0.14.187", date: "2026-12-12", changes: [
    "One table in Settings shows every alert type with its email and chat switches side by side, so you can see and change what Watchtower sends without hunting through separate sections. Chat messages can now be turned off per alert type.",
    "Each switch saves as soon as you click it. Every chat switch that already sent messages starts on, so nothing changes until you turn one off. Agent updates still only post to chat, and uninstalls still only send email; the table marks those cells as not available.",
    "Settings now has a section list on the left: Notifications, Alert rules, Agent updates and Appearance, each in its own card.",
    "Reset all endpoints to this URL (under More, next to the webhook URL) now finds every endpoint with its own URL, not only the ones opened since the page loaded. It says how many, asks you to type reset, and lists any it could not reset.",
    "Chat switches per alert type need worker 0.5.0. Until it is deployed, the chat switches save but the worker still sends every chat message.",
  ] },
  { version: "0.14.186", date: "2026-12-12", changes: [
    "The name an endpoint goes by in LogMeIn Central is often not its Windows name, so finding the right machine to connect to meant scrolling down to the LogMeIn section. The endpoint panel now shows the LogMeIn description right under the endpoint name, with the LMI pill beside it.",
    "The pill there shows the same thing as in the table: a pulse when the LogMeIn service is running, faded when it is stopped, striped when it is disabled. Endpoints without LogMeIn, or without a description, show nothing extra.",
  ]},
  { version: "0.14.185", date: "2026-12-12", changes: [
    "The ISP locations map on the Stats tab was losing its pins, and the ISP and Public IP geo rows were going blank. Agents looked those up through Cloudflare during the weekly speed test, and Cloudflare began refusing that lookup. The worker now records the provider and approximate location itself at every check-in, so they come back after each endpoint's next check-in, on every agent version, with no agent update.",
    "They now refresh daily instead of weekly. As before, they describe the endpoint's public IP, not where the machine sits: an endpoint on a VPN shows the VPN's provider and city.",
  ] },
  { version: "0.14.184", date: "2026-12-12", changes: [
    "Agent 0.14.57 is released. It is the agent that Turn LogMeIn on and the endpoint Activity tab have been waiting for, and it makes the tray's Check now start a check-in straight away. Endpoints with Auto-install updates on pick it up at their next check-in.",
    "Updates could leave an endpoint with its agent stopped. Two Windows Server 2012 R2 endpoints had been silent since June for this reason: while clearing the way for new files, the installer closed the agent and tray along with everything they had started, and the installer itself was one of those things. The installer now closes only the agent and the tray. An endpoint already stopped this way cannot fix itself; run a current installer on it by hand.",
  ] },
  { version: "0.14.183", date: "2026-12-11", changes: [
    "When an endpoint went offline, or LogMeIn stopped working, there was no way to see what happened on it. Each endpoint panel now has an Activity tab. It lists, newest first, when Windows started, shut down or restarted and who or what asked for it, when it went down without a clean shutdown or blue-screened, when LogMeIn stopped or started, and when the endpoint could not reach Watchtower. Changes made from Watchtower, like agent updates and Turn LogMeIn on, sit in the same list.",
    "Chips narrow the list to Power, LogMeIn, Connection or Admin. Laptops connect and disconnect from networks many times a day, so those rows stay hidden until you tick Show network changes. A restart that came straight back, and a lost connection that recovered, each read as one line. The PDF, CSV and Excel exports include the rows the tab has loaded.",
    "Events arrive as they happen when the endpoint is online, and otherwise as soon as it is back. A power cut or a dropped network cannot be reported while it is happening. It needs agent 0.14.57 or newer, and the list goes back 90 days. If the database rules for it are not deployed yet, the tab says so instead of showing an empty list.",
    "Alerts are off by default. Settings has two new switches under LogMeIn down and unexpected shutdowns: a Google Chat message and an email, each sent when LogMeIn stops or an endpoint loses power, is forced off or blue-screens. Planned restarts, sleep, network blips and anything more than 6 hours old never send one.",
    "Activity, the Feed and the TV wall now show LogMeIn stopping and starting, unexpected shutdowns and blue screens across the fleet, at the time they happened.",
    "Fixed: the Defender section showed [object Object] instead of the date for Definitions updated and Last full scan. The PDF and spreadsheet exports had the same problem with those dates and with the Veeam last job time.",
  ]},
  { version: "0.14.182", date: "2026-12-11", changes: [
    "When LogMeIn is stopped or disabled, a technician cannot get in to fix it. The endpoint panel now has a Turn LogMeIn on button in its LogMeIn section. After you confirm, the endpoint sets the LogMeIn service to start automatically and starts it at its next check-in. That can take up to 24 hours, or less if someone at the endpoint chooses Check now on the Watchtower tray icon.",
    "It runs once. While it waits, the panel says who asked and when, and Cancel request withdraws it. About 5 minutes after the endpoint acts, a line says whether it worked. If it failed, you get the reason and the steps the endpoint tried. Activity, the Feed and the TV wall list the request, any cancel and the outcome.",
    "It needs agent 0.14.56 or newer. On an older agent the button is greyed out and says to update the agent first. The LogMeIn section also gains a Starts row (Automatically, Manually or Disabled) on agents that report it.",
    "Not yet tested against the switch in LogMeIn Central that turns a host off. The button changes the Windows service only.",
  ]},
  { version: "0.14.181", date: "2026-12-11", changes: [
    "The purple LMI pill used to show whenever LogMeIn was installed, even if its Windows service was off. A technician would only find out when the connection failed. The pill now shows the service as the agent saw it at the last check-in.",
    "Running keeps the purple pill with a small pulse. Stopped fades the pill and gives it a dashed edge. Disabled fades it and adds stripes, because a disabled service will not start again on its own. If the agent could not read the service, the pill turns grey. Point at the pill to read the state in words. Running means the service is up; it does not promise that LogMeIn Central can reach the endpoint.",
    "To find the endpoints you cannot reach, tick LogMeIn down under Needs attention in the filter panel. The panel's LogMeIn group narrows to running, stopped, disabled or unknown. There is also an optional LogMeIn column (Columns button) that sorts disabled and stopped first.",
    "The endpoint panel shows the LogMeIn service as a colored badge. The Stats tab's Remote access card counts LogMeIn down, and a click lists those endpoints. The TV wall adds them at the bottom of Needs attention, after Old report. The CSV and Excel exports gain a LogMeIn service column.",
  ]},
  { version: "0.14.180", date: "2026-12-11", changes: [
    "A Reports tab with ready-made answers you can print or hand to a client: which agents are behind, backup health, security gaps, hardware, disk space, and a summary per client. Out of date agents were easy to miss before; the Agent versions report lists every endpoint that is behind and can check whether each one will update on its own.",
    "Every report has the same frame: a one-line question it answers, a client picker, the time it was built, a headline with the numbers that matter, and a table you can sort. When everything is fine it says so in plain words.",
    "Print and PDF give a clean, light page with the Umbrella Automation heading and page numbers. Excel and CSV hold exactly the rows on screen, in the same order. Open in Endpoints shows the same endpoints in the filter panel.",
    "Reports use the same rules as the Endpoints tab, the Stats tab and the TV wall, so the numbers agree. Star the ones you use most; the address keeps the report and client, so a bookmark reopens it. Tokens, webhook addresses and passwords are never in a report.",
  ] },
  { version: "0.14.179", date: "2026-12-11", changes: [
    "A filter panel beside the Endpoints table so you can cut the fleet down by status, client, agent version, backup and more in a couple of clicks, and save the views you use. Tick values in a group to see those endpoints; ticks in one group add up, and ticks in different groups narrow each other. The number beside each value says how many endpoints you would see if you ticked it.",
    "The panel replaces the Client, Status and Filter by menus, and keeps everything they could do: the old Status choices are under Status, Needs attention, Agent version and Lifecycle, and the Filter by properties are groups of their own. Decommissioned endpoints stay hidden until you tick them under Lifecycle.",
    "Ready-made views (Needs attention, Out of date agents, Backup problems, Not seen in 7 days) sit at the top of the panel, and Save current filters as a view keeps your own in this browser. Filters that are on show as chips above the table, each with a cross to remove it, plus Clear all.",
    "The filters are part of the page address, so a filtered table can be bookmarked or sent to a colleague. Clients appear in it by id, never by name, and the search text is left out.",
    "The panel folds to a narrow strip when you want the room for the table, and on phones it opens from a Filters button. CSV and Excel now always hold exactly the rows in the table; before, a search that matched nothing exported every endpoint.",
  ]},
  { version: "0.14.178", date: "2026-12-11", changes: [
    "Decommissioning an endpoint is hard to undo, so it now asks you to type the hostname first. The red button stays off until the text matches, capital letters do not matter, and the window says exactly what will happen: the endpoint leaves the active list, the agent uninstalls itself at its next check-in, and its history stays. If the change cannot be saved, the window stays open and says why.",
    "The same typed check now guards Delete row (it removes an endpoint and its history for good) and revoking an install token while the client still has active endpoints that could be using it. Lighter actions keep the plain confirmation.",
    "The action buttons in the endpoint panel are lined up and each says what it does. Force update now and Resend intake email sit in an Actions block at the same width, with a short line beside each, and Decommission sits apart under Danger zone. While an update is queued, the button reads Update queued and the status shows in its line instead of squeezing in beside the button. On phones the rows stack.",
  ]},
  { version: "0.14.177", date: "2026-12-10", changes: [
    "So you can see which endpoints actually take a new agent version, especially after pressing Force update now. Every agent version change is now written to Activity as Agent updated (or Agent downgraded), with the old and new version, and marked forced when it came from Force update now. Activity's Type filter can show just these.",
    "Optional chat message for the same thing. Turn on Send a chat message when an agent updates in Settings, under the webhook URL. It is off by default, needs a saved webhook URL, and sends no email. Each endpoint posts once per version change, so a release to the whole fleet posts one message per endpoint.",
    "Force update now says honestly how long it takes: the endpoint updates at its next check-in, which can be up to 24 hours away.",
  ]},
  { version: "0.14.176", date: "2026-12-10", changes: [
    "A wall display for the office so the team can see fleet health at a glance without opening the dashboard. Open it with the TV wall button on the Stats tab, or bookmark the dashboard address with ?wall=1 on the TV. It shows how many endpoints need attention, the main counts, a worst-first list, every client's status and recent activity, all large enough to read from across the room.",
    "The wall is read only and never pretends things are fine: while data loads it says Loading, and if the connection drops it says Not live, shows Status unknown and reconnects by itself every 30 seconds.",
    "Wall options: a dark or light theme of its own, larger text, how often pages turn, and Hide client names for screens that visitors can see.",
  ]},
  { version: "0.14.175", date: "2026-12-10", changes: [
    "One name for each thing. A monitored computer or server is now always an endpoint (the screens mixed endpoint, host, machine, PC and device). Agent means only the Watchtower software on it, host only a Hyper-V host, and device only a USB or storage device. The Clients table counts Endpoints, and the endpoints table names its first column Hostname.",
    "Snoozed and muted no longer mean the same thing in different places. Anything that ends on its own is a snooze: the Settings row is now Snooze tab icon alerts (it only quiets the browser tab icon), the badge menu snoozes all alerts for one endpoint, and each alert type can be snoozed for a set time or until cleared. Turning a check off for good is Monitoring off.",
    "Stale now only means an endpoint has missed check-ins. When an endpoint checks in but its report is 3 or more days old, it shows Old report instead.",
    "Messages say what happened and what to do next, buttons name their action (Save webhook URL, Apply columns), and labels use sentence case. Long dashes are gone from the dashboard, the guide and this log, and an empty cell shows a short dash that screen readers announce as none.",
    "Spreadsheet exports use the new words in a few column headings (for example Endpoint ID instead of pcId), so a formula that looks a column up by name may need its heading updated.",
    "The Clients tab no longer scrolls sideways on phones. Sorting by Uptime now lists the shortest uptime first.",
    "After a release, What's new shows the new entry straight away instead of an older copy kept by the browser.",
  ]},
  { version: "0.14.174", date: "2026-12-10", changes: [
    "Hosts that stop checking in now turn Stale after 30 hours and Dead after 7 days on the live dashboard. The check-in time comes back from the database as a timestamp object rather than text, and the status check could not read it, so every host looked Healthy. Every age, sort, chart and export now reads both shapes.",
    "The connectivity charts, the activity feed order, alert ages and the backup-failure day count read the same timestamp objects, so they now show real values too.",
    "An aged primary backup disk now shows up in the host's Status pill and on its Events tab. The check looked for a field the age finding never had.",
    "The optional RAM and Uptime columns show the memory size and time since last boot that the agent already sends, instead of a dash.",
    "The change log you are reading now loads only when you open it, which takes about 50 KB off every page load.",
    "Removed an unused copy of the host settings panel, two unused style rules and leftover debug messages in the PDF export.",
    "The Settings snooze buttons and the Operator's Guide now describe exactly what they do.",
  ]},
  { version: "0.14.173", date: "2026-12-10", changes: [
    "Buttons, column headings and short labels such as WSB, OMSA, iDRAC and S1 now explain themselves. Point at one, tab to it with the keyboard, or press and hold it on a phone (a tap is enough for a label) to read what it does and what happens next.",
    "Questions and warnings now open in the dashboard's own window instead of the browser's grey box. Each names exactly what will change, puts Cancel first, and uses a clear button such as Delete client or Revoke token. If saving fails, the window stays open with the reason and your typing kept.",
    "A machine with no client, or a virtual machine whose host is unknown, gets an amber ring and a short note on that choice in its drawer, so it is not missed. The ring pulses three times, then stays still, and goes away once you pick.",
    "Clicking a column heading a third time puts the table back in its default order. The card view's direction button does the same.",
    "Several messages that arrive together now stack instead of replacing each other. The tab title shows the version, the page can be added to a phone's home screen, and dates no longer break across two lines.",
    "The Operator's Guide has a new left-hand contents list that scrolls on its own, with sections you can collapse.",
  ]},
  { version: "0.14.172", date: "2026-12-10", changes: [
    "One icon set everywhere. The dashboard mixed emoji, three icon styles and hand-drawn shapes, so the same screen looked different on every computer and phone, and emoji could not follow dark mode. Every icon is now a simple line icon from the same family, in the color of the text around it.",
    "The shapes picked earlier are kept, only redrawn in the new style: the shield for healthy, the triangle, cross and dash for warning, critical and off, and the activity icons. Status still never relies on color alone: each state has its own shape next to its word.",
    "Buttons that show only an icon (close, delete note, clear snooze, theme) have a spoken name and a tooltip. Row and button heights are unchanged.",
  ]},
  { version: "0.14.171", date: "2026-12-10", changes: [
    "A failed load no longer looks like an empty fleet. Before, a database error flashed a few toasts and then the Endpoints tab said nothing was reporting, which is the same thing a healthy empty list says.",
    "While data loads, each tab now says what it is loading. If it takes more than 8 seconds, it suggests checking your connection. Counts, Stats and the alert chip show a neutral word instead of zero or all clear.",
    "If a list cannot load, the tab shows a panel that says what failed, why in plain words, and a Try again button. Only one toast appears, however many lists failed.",
    "If the connection drops after data has loaded, the last data stays on screen with a bar saying when live updates stopped and a Reconnect button.",
    "Empty lists now tell apart nothing existing yet (with the next step to take) and filters hiding every row (with a Clear filters button). Drawer sections with nothing to show say so in one line.",
    "Save, create, rename, snooze and decommission buttons show that they are working and cannot be clicked twice. If one fails, what you typed is kept, and the error message stays 8 seconds and says what to do.",
    "Unticking a default column in Columns now sticks after a reload. Columns added in later versions still appear on their own.",
  ]},
  { version: "0.14.170", date: "2026-12-09", changes: [
    "The dashboard no longer scrolls sideways on phones, tablets or narrow windows. On some laptop widths the Endpoints table pushed the whole page wider than the screen.",
    "On laptops the Endpoints table stays a table. When it is too wide, it first tightens its spacing, then hides the least important columns, such as CPU, RAM and internal IP. A small note next to Columns says how many are hidden, and opening it shows which.",
    "On phones and small tablets the rows turn into cards instead, with a Sort by control in place of the column headers.",
    "Sorting by host name now keeps names in true A to Z order. Names such as BVP-NURSE-02 were being read as dates and landed in odd places.",
    "The Clients list also turns into cards on phones, with the + Token, Rename and Delete buttons in a row under each client.",
    "The header, the tab strip and the filters now wrap onto extra lines instead of hiding off the edge. The sign-in card fits small phones.",
    "On touch screens, buttons, tabs and status pills are easier to tap, and nothing sits under a phone's notch or rounded corners.",
  ]},
  { version: "0.14.169", date: "2026-12-09", changes: [
    "We could not check changes to the dashboard before they went live, because it only opens with a work sign-in. A sample-data mode now lets a developer open the whole dashboard on their own computer with made-up clients and machines. It does nothing on the live site.",
    "Sample mode only turns on for a page served from the developer's own computer with ?demo=1 in the address. A yellow strip at the top and a [Sample] tab title make it obvious. Nothing in it is real, nothing is sent anywhere, and changes disappear on reload.",
  ]},
  { version: "0.14.168", date: "2026-12-09", changes: [
    "The install token window can no longer be lost by accident. Pressing Escape used to close it, and the token can never be shown again. Now only its X and Close buttons close it, and focus starts on Copy token.",
    "Other windows no longer close when you click beside them. Close them with the X, Cancel, or by pressing Escape, which works like Cancel.",
    "The dashboard now works from the keyboard. Tab to an endpoint or client row and press Enter to open it. Sort columns, status badges and the alert chip also respond to Enter and Space. Escape closes the top popup, window or details panel, and focus goes back to where you were. A teal ring shows where keyboard focus is.",
  ]},
  { version: "0.14.167", date: "2026-12-09", changes: [
    "Easier to read in dark mode. The one-time install token was invisible, and the main buttons, toasts and the sign-in button were close to unreadable. They now use colors that hold up in both themes.",
    "Easier to read in light mode. The pale grey used for labels, column headers, tabs and ages was too faint, so it is now a little darker. Form borders and switch tracks are also easier to see.",
    "The alert chip now switches to dark colors in dark mode instead of staying light pink or yellow.",
  ]},
  { version: "0.14.166", date: "2026-11-25", changes: [
    "Per-client SentinelOne install token. New field on the client doc stores the Pax8 -> SentinelOne site token entered by an admin from the Clients tab (same editor row style as the help desk URL, with Reveal / Save / Clear buttons and a type=password input by default so a glance at a screen-share doesn't leak it). The token is stored dashboard-side only: it is NEVER included in the agent check-in payload, never sent to the worker, never reaches the host. Activity log records who set / cleared it but never the token value itself, matching the discipline we already use for install tokens.",
    "Device drawer SentinelOne section now surfaces the install token for the device's client with Copy, Reveal and 'Edit in Clients tab' buttons. One-click copy drops the token straight on the operator's clipboard so they can paste it into the SentinelOne MSI during a rollout. Mask the value by default and offer a Reveal toggle for the shoulder-surfing case. The section ALSO renders for hosts where SentinelOne is not installed yet (when the token is set). The whole point is to make the install path one click away, which previously meant bouncing to the Clients tab.",
  ]},
  { version: "0.14.165", date: "2026-11-23", changes: [
    "Endpoints table: new 'Security' column shows a rose 'S1' pill on every host where SentinelOne is installed. Tooltip carries the version + service state so the operator can see at a glance when SentinelOne is installed but its service is STOPPED (which from an EDR-coverage standpoint is identical to not-installed: a silent gap that was previously only visible by opening the drawer). The SentinelOne detection probe has shipped for a while; this is the pill + filter wiring that makes it actionable from the overview. Defender deliberately does NOT get a pill here: it's baseline on every modern Windows install, so a pill-per-row would just be noise; its own ON/OFF filter already handles that cut. Also adds a 'SentinelOne (EDR)' option to the Filter by dropdown with four buckets: Installed (running), Installed (service stopped), Installed (service state unknown), Not installed. Lets you spin up a rollout-worklist for 'everyone still on Defender only' in two clicks.",
  ]},
  { version: "0.14.164", date: "2026-10-01", changes: [
    "Agent v0.14.55: storage probe now captures drive firmware revision, manufacturer, vendor ID and product ID for every physical disk. Vendor/product IDs are parsed from the Windows PNP device path (SCSI/IDE 'VEN_'/'PROD_' strings, or USB enclosure VID_/PID_ fallbacks). Surfaces as a new 'Physical drives' sub-list in the drawer Storage section, below the volumes. Lets you spot counterfeit / relabelled drives (Model says Samsung, vendor says something else) and cross-reference against known-vulnerable firmware builds: the Samsung 870 EVO 'SVT02B6Q' firmware-death bug is now a trivial dashboard filter instead of a per-host regedit expedition.",
    "Agent v0.14.55: Veeam probe now scrapes job identifiers from C:\\ProgramData\\Veeam\\{Endpoint,Backup}\\<folder>\\*.log. For each configured job we now capture JobId, Folder, ClientId, SubclientId and BackupId, the UUIDs the B&R server-side console uses to identify a job. Collapsed under a 'Server identifiers' expander on each job row in the drawer Veeam section. Paste the ID into the B&R console search to jump straight to the right job, much faster than hunting by friendly name when the same job name repeats across hosts. Scanner is read-only (open-and-read first 500 KB of the most recent log per folder), bounded to 10 folders, and silently skips folders that don't match the known patterns. Local-disk-only jobs will only have a JobId (no Clients/Subclients path exists for them. That's expected, not a bug).",
    "Jobs that exist in the Veeam log tree but weren't enumerated by veeamconfig (CLI uninstalled, snapin broken) get added to the drawer's Backup jobs list anyway, tagged with a small 'log-only' hint. Previously these jobs were invisible to the dashboard; now at least their IDs show up so an operator can act on them.",
    "Supply-chain hygiene: bumped `requests` 2.32.3 -> 2.34.2 (closes PYSEC-2026-1872 + PYSEC-2026-2275, the CVEs Dependabot opened PR #3 to fix), `Pillow` 10.4.0 -> 12.3.0 (closes 20+ CVEs across the Pillow 10.x line that pip-audit flagged. Several Pillow bugs could be exploited through crafted tray icons, so this one matters even though we don't process user-supplied images), `pywin32` 306 -> 312 and `psutil` 6.0.0 -> 7.2.2 (no CVE in the old pins; moved to latest stable to shrink the diff next time an advisory lands). Full dep set re-audited with `pip-audit --strict` after the bumps: 0 vulnerabilities in the final closure. Dependabot PR #3 is superseded by this bump and will be closed.",
  ]},
  { version: "0.14.163", date: "2026-05-27", changes: [
    "Endpoints table CSV + Excel export: seven new WSB columns to match what the per-host export added in v0.14.162. New columns: 'WSB drive name(s)' (semicolon-joined list of every disk WSB has written to on this host), then a primary-target block: 'WSB primary drive name', 'WSB primary capacity' (friendly TB / GB), 'WSB primary capacity (bytes)' (raw int for numeric pivots), 'WSB primary free', 'WSB primary free (bytes)', 'WSB primary format date'. 'Primary' = the disk with the most recent backup, matching the drawer's purple primary chip. Lets you sort + filter a fleet-wide spreadsheet by which clients have aged backup disks, which primaries are running out of space, etc.",
  ]},
  { version: "0.14.162", date: "2026-05-27", changes: [
    "Agent v0.14.54: WSB probe also captures Capacity + FreeSpace per backup target via a read-only Win32_Volume CIM query (pre-fetched once outside the loop so a host with multiple targets stays fast). Drawer's WSB Destinations row now reads e.g. '\\\\?\\Volume{...} (Disk) HSL-HYP_DISK_01 · 1.86 TB, 412 GB free · 78% used · in rotation 4.7y'. UNC paths and offline drives stay null with no error.",
    "Per-host CSV + Excel export 'WSB destinations' sheet gains four columns: Capacity (1.86 TB), Capacity (bytes) for numeric pivots, Free, Free (bytes). The friendly capacity strings answer 'is this disk almost full?' at a glance; the raw-bytes columns let downstream spreadsheets sort + filter numerically across multiple hosts.",
  ]},
  { version: "0.14.161", date: "2026-05-27", changes: [
    "Per-host CSV + Excel export: new 'WSB backups per disk' sheet with one row per disk WSB has written to. Columns: friendly disk name (e.g. 'HSL-HYP 2026_01_21 13:35 DISK_01'), backups retained on that disk, oldest backup date, newest backup date. Mirrors the drawer's 'Backups per disk' block so the planning data is now in the exports for downstream filtering. The existing 'WSB destinations' sheet also gains a 'Format date (NTFS volume root)' column from the v0.14.160 probe addition: one stop for 'when did this physical disk go into rotation' across all targets.",
  ]},
  { version: "0.14.160", date: "2026-05-27", changes: [
    "Agent v0.14.53: WSB probe now captures the NTFS volume format date for each backup target via a strictly read-only Get-Item .CreationTime lookup. Surfaces in the drawer's Windows Server Backup section as 'in rotation Xy (formatted YYYY-MM-DD)' next to each destination. NTFS volume root CreationTime equals the format moment, so this is a more accurate 'when did this physical disk start being used' signal than the existing oldest-backup-version timestamp (which lags by weeks or months while the disk sits between format and first backup). UNC targets and offline / inaccessible local targets emit null with no error. The probe never touches anything destructive (no Format-Volume, no Initialize-Disk, no Clear-Disk, all writes excluded by design).",
    "Backup column pill: a host with only the WSB feature installed (no policy, no jobs, no past backups) no longer shows the WSB pill. The check now requires either at least one BackupTarget OR at least one past backup version OR a lastBackupTime: the 'feature is on the machine but never set up' bucket goes back to showing as not configured. Same fix in backupHealthOf() so the per-host status badge + the Backup status rollup in Stats put these into 'Not configured' instead of 'No backup on record' (which sounded like a failure).",
  ]},
  { version: "0.14.159", date: "2026-05-27", changes: [
    "Per-event snooze duration picker (in each Events-tab card) gains an 'Indefinite (mute until manually cleared)' option. Useful for cases like WSB backup or WSB Backup disk age where the underlying condition is a long-running operational decision (client refusing to swap an old drive, backups intentionally disabled for a host being retired, etc) and a 90-day cap would just produce a re-firing alert in 3 months. Stored as a year-9999 sentinel timestamp so the worker's isEventSnoozed check stays a simple `until > now` comparison. The event card's status badge reads 'indefinite' instead of an obnoxious day count when the snooze runs long. Clear-snooze button on the card still works to end the snooze immediately whenever the operator's ready.",
  ]},
  { version: "0.14.158", date: "2026-05-27", changes: [
    "VM endpoints can now manually claim their Hyper-V parent host. New 'Hyper-V parent host' dropdown in the drawer Config panel (visible only when the host is a VM) lists every other endpoint under the same client, HYP-detected boxes pinned to the top. Saving writes to the agent's config doc as physicalHostManual = { hostname, setAt, setBy }. Useful for new deployments where the guest reports in before the parent has Watchtower installed yet, or when Integration Services KVP exchange isn't working (older Integration Services, hardened VM, KVP service disabled).",
    "When the agent's next check-in reports a Hyper-V parent via Integration Services KVP that matches the manual pick, the drawer's System -> 'Hosted on' row shows a small green 'verified' chip with a check icon. If the agent reports a different parent than the manual pick, the row surfaces an amber mismatch warning showing both values so the operator can investigate. If only the manual pick is set (no auto-detected value yet), the row shows 'Awaiting agent confirmation' until KVP catches up. All three states reuse the CSS-icon vocabulary from v0.14.157.",
  ]},
  { version: "0.14.157", date: "2026-05-27", changes: [
    "Status pill icons: per operator pick from status-icon-previews.html, OK is now a Heroicons-solid shield-check SVG (option 5) and warn / bad / muted are pure-CSS shapes (option 11) drawn from borders + pseudo-elements: no SVG, no font, no Unicode. The CSS approach renders pixel-identically on every browser, OS, and font policy because nothing is being substituted. Severity color inherits from the pill's text color via currentColor so dark mode + each tone work without per-state overrides. Per-issue rows in the click-through popover got the same treatment; info + snooze stay as SVG since pure CSS doesn't draw them as cleanly at 14px.",
  ]},
  { version: "0.14.156", date: "2026-05-27", changes: [
    "Endpoints table Status pill: swapped the Unicode glyphs (the previous green check / yellow caution / red trident) for Heroicons-solid inline SVG icons. Same five-icon vocabulary (check-circle / triangle-bang / x-circle / minus-circle / info-circle / bell-slash), but now they render pixel-identically on every browser, OS, and corporate-Windows font policy. No more 'the trident looks weird on this Server 2012 box.' Per-issue rows in the click-through popover got the same SVG treatment. Per option 3 of the status-icon-previews.html comparison page.",
  ]},
  { version: "0.14.155", date: "2026-05-27", changes: [
    "Endpoints table Model column: Dell PowerEdge models are now abbreviated to 'PE <model>' to save column width ('PowerEdge R240' -> 'PE R240', 'PowerEdge T330' -> 'PE T330'). Hover the cell to see the full un-abbreviated model in a tooltip. The drawer's System section, the per-host PDF, and the CSV / Excel exports all keep the un-abbreviated 'PowerEdge ...' so anything you send to a client or print stays clearly labeled. Only the table view is compressed since it's the place where column width matters most.",
  ]},
  { version: "0.14.154", date: "2026-05-27", changes: [
    "Activity tab > Feed sub-tab: each host's card header is now click-to-collapse. Click anywhere on the header (chevron, client chip, event count, blank space) to fold the events for that host out of view; click again to re-expand. The hostname link itself still opens the drawer the way it always did: stopPropagation keeps the two interactions separate. Collapse state persists in state.feed.collapsed across re-renders (new events streaming in, search filter, agent-only toggle flips) so the operator's expand/collapse choices don't reset every few seconds on a busy day. Keyboard accessible via Enter / Space on the focused header.",
  ]},
  { version: "0.14.153", date: "2026-05-27", changes: [
    "Endpoints table Status column: replaced the multi-badge wall with a single consolidated health pill per row. Green check / yellow caution / red danger, color-coded by aggregate severity, with a count of the contributing issues (e.g. '2 warnings', '1 critical'). Click the pill to open a popover listing every contributing reason (backup failures, OMSA storage warnings, critical Windows Updates pending, C: drive low, stale data, snoozes, etc), each with severity icon + plain-language detail. Bottom of the popover has 'Open host drawer' which jumps straight to the Events tab. The retired chip + stale-data chip + monitoring-disabled chips (WSB ✕ / OMSA ✕ / C: ✕) still render alongside the pill since those are operator-set states, not health signals.",
    "Drawer: Config & kill-switches panel moved to the very top of the drawer, right after the decommissioned banner and BEFORE the Status section. Was previously tucked below the connectivity chart + local admins (operator had to scroll past 3-4 sections to reach the cog). Reflects how often the panel is actually clicked vs how rarely Status fact-table is read on its own. The collapsed-state header keeps showing the 'what's non-default' summary line so the operator still sees deviations without expanding.",
  ]},
  { version: "0.14.152", date: "2026-05-27", changes: [
    "Notification emails now deep-link straight to the event card in the dashboard. OMSA / WSB failure / C: drive low / WSB backup-disk-age emails each get a 'Comment or snooze this <event> event' secondary CTA below the existing 'Open host in dashboard' button. The link is /?pc=<pcId>&tab=events&event=<kind>; the dashboard handles those params on sign-in: auto-opens the drawer, switches to the Events tab, scrolls to the matching event card, and briefly highlights it with an accent ring so the operator's eye lands in the right place.",
    "Email callout: every per-event email now includes a plain-language note that 'Notes and snoozes you apply are shared across every signed-in Umbrella Automation admin.' Makes the team-scope explicit so nobody is surprised when their snooze silences the alert for everyone, not just their own inbox. The dashboard badges keep showing the host's actual state regardless. Only the recurring notifications are paused.",
    "URL params are stripped from the address bar after they're applied so a refresh doesn't keep re-opening the drawer, and the URL stays clean for bookmarking.",
  ]},
  { version: "0.14.151", date: "2026-05-27", changes: [
    "Drawer tabs: split the endpoint detail panel into Overview (system / network / probes / inventory / everything that was in the original wall-of-scroll) and Events (per-event timeline cards with their own comment threads + snooze controls). Default tab when opening a drawer: Events if the host has any unsnoozed active alerts, otherwise Overview. Tab choice persists across re-renders so onSnapshot updates don't reset triage mid-flow.",
    "Per-event cards in the Events tab: one card per event KIND (Dell OMSA storage / WSB backup / C: drive low / WSB backup disk age). Each card shows state (Active / Snoozed / Recovered), the first-seen timestamp, the threaded notes scoped to that event, plus an inline form to add a note + apply a snooze (1d / 3d / 7d / 14d / 30d / 60d / 90d) in one save. Active snoozes get a 'Clear snooze now' button inside the card. General (untagged) notes have their own subsection at the bottom of the Events tab.",
    "Replaces the v0.14.150 flat Notes section. Existing notes carry over: those with eventKind set show under their event card, those without show as general notes. No data migration needed.",
    "Coming next (TODO not in this build): move Configuration + kill-switches to the very top of the drawer above the tab strip, so they're always one click away regardless of which tab is active. Tracked as a follow-up so this drop stays stable.",
  ]},
  { version: "0.14.150", date: "2026-05-27", changes: [
    "New: per-endpoint Notes + per-event snooze. Each host's drawer now has a Notes section (between Configuration and System) where any signed-in MSP staff member can add a comment with optional related event (Dell OMSA storage / WSB backup / C: drive low / WSB disk age) AND optional snooze duration (1d / 3d / 7d / 14d / 30d / 60d / 90d). Saving with a duration silences just that one event's emails + webhooks for that host until expiry. The dashboard badge still shows so the underlying state stays visible. Notes are shared across all admins so when someone else picks up the host they see why the alert was muted ('Spoke to client, ordering replacement next week'). Active snoozes show as amber chips at the top of the Notes section with a one-click clear. All add / delete / clear actions are recorded in the Activity log.",
    "Worker: handleCheckin now respects per-event snoozes alongside the existing host-wide snooze. The OMSA new-warning / OMSA 7d-recurring / C: drive low / C: drive 7d-recurring / WSB disk age / WSB disk age 7d-recurring / WSB failure / WSB failure 7d-recurring branches all check isEventSnoozed(config, kind) and skip the email + webhook if a per-event snooze is active. Activity log entries still fire (audit trail is never silenced).",
    "Firestore rules: new /agents/{pcId}/notes/{noteId} subcollection with admin read + write. Edits + deletes allowed so typos can be corrected; every action is mirrored to the Activity log.",
  ]},
  { version: "0.14.149", date: "2026-05-27", changes: [
    "Docs: new staff-only 'Build pipeline security' section covering the supply-chain protections (pip-audit CVE scanner, SBOM archive, Dependabot watcher, current MFA posture, and what's still on the roadmap). Section is gated behind the same Firebase auth check the dashboard uses: only signed-in @umbrellaautomation.com users see it. Auth state is shared cross-page (same origin), so clicking 'Docs' from the dashboard reveals the gated section automatically.",
    "Supply chain: SBOMs (per-release pip freeze dumps) are now committed to watchtower/sboms/v<version>.txt in the repo on every successful build. Git history = indefinite retention, free, easy to grep when an old CVE surfaces. Replaces the previous 1-year GitHub Actions artifact retention as the authoritative archive.",
  ]},
  { version: "0.14.148", date: "2026-05-27", changes: [
    "PDF page 1 layout: removed the 'pdf-keep' wrapper + the pagebreak.avoid rule that v0.14.147 added around the header (logo + hostname). Intent was to keep the header together on page 1, but the side effect was page 1 starting ~30% blank above the header because html2pdf was mis-positioning the avoid'd block. Pages 2+ from the v0.14.147 fix were fine. The problem was specific to page 1's first element. Solution: trust the natural flow. The header is the first DOM element after the report root, so it lands at the top of page 1 on its own without any 'keep together' rule needed. Now: pagebreak mode is bare 'css' (no avoid rule), and the header is just a normal div.",
  ]},
  { version: "0.14.147", date: "2026-05-27", changes: [
    "Per-host PDF export: two fixes for the 'blank PDF' and 'content starts halfway down the page' bugs. (1) The iframe layout-wait was using the parent window's requestAnimationFrame, which doesn't wait for the iframe's own layout pipeline to finish. Switched to the iframe's own rAF (two cycles) plus a parent rAF tail tick + a height-sanity check that bails loudly if the report div somehow rendered with < 50px height. That covers the 'save() resolves but the file is empty' edge case. (2) Pagebreak mode dropped 'legacy', which treated every <tr> as un-splittable and pushed entire sections to the next page if they didn't fit in the remaining space (the 'halfway down' symptom on hosts with long tables). Now uses 'css' only, so tables flow across page boundaries naturally. The header block (logo + host identity) gets class='pdf-keep' + an explicit avoid rule so the title still stays together on page 1.",
  ]},
  { version: "0.14.146", date: "2026-05-27", changes: [
    "HOTFIX: Endpoints table layout was busted in 0.14.143-145: chips (VM/HYP/PHY) rendered flush against the hostname text with no gap ('VMserver3' / 'HYPHYPERV' / 'PHYSERVER'), columns wrapped weirdly, the whole table looked broken. Root cause: when the fleet->endpoints rename in 0.14.143 swept through, the CSS selector form 'table.fleet' got renamed to 'table.endpoints' everywhere, but the actual <table> tag's class attribute was still 'fleet sortable', so every CSS rule scoped to the table (host-row gap, column min-widths, header sticky, zebra striping, all of it) silently stopped matching. Fixed by renaming the class attribute too. Lesson: replace_all on a CSS selector doesn't catch the HTML class attribute since 'class=\"fleet\"' has no leading 'table.' prefix to match against.",
  ]},
  { version: "0.14.145", date: "2026-05-27", changes: [
    "Docs: install steps now explicitly call out right-click -> Run as administrator as the supported install method (Quick start + Deploy to a client PC sections). The plain double-click path still works on clean Windows boxes, but some AV / EDR products (SentinelOne / CrowdStrike / Sophos all share this behavior) silently swallow the UAC prompt on unsigned binaries. Visible symptom is 'I clicked the EXE and nothing happened.' Right-click bypasses that quirk on every machine, so it's now the recommended route across the board. RMM / GPO silent-install paths already run under SYSTEM and aren't affected.",
  ]},
  { version: "0.14.144", date: "2026-05-27", changes: [
    "New 'PHY' chip in front of every physical bare-metal hostname (slate / gray, same dimensions as the VM purple + HYP teal chips). Replaces the invisible spacer that used to hold the column alignment, so every row now carries an explicit signal for what kind of box it is at a glance. Hover for the tooltip 'Physical bare-metal host (not a VM, not a hypervisor parent).'",
    "Auto-install updates is now ON by default. New hosts and any host that's never been touched in the dashboard will treat 'undefined' as enabled. Only an explicit toggle to OFF disables it. The badge logic flipped accordingly: the Endpoints row now shows 'Auto-update OFF' as the anomaly (instead of 'Auto-update on' as the noise). Existing hosts where the operator deliberately disabled auto-update keep that setting.",
  ]},
  { version: "0.14.143", date: "2026-05-27", changes: [
    "Internal rename: every 'fleet' identifier in the dashboard SPA is now 'endpoints' to match what the operator-facing UI calls these things, and to keep the F-word from sneaking into user-visible copy via shared symbol names. Touched: renderFleet -> renderEndpoints, renderFleetHead -> renderEndpointsHead, computeFleetAlerts -> computeEndpointAlerts, computeFleetWorstState -> computeEndpointsWorstState, updateFaviconForFleetState -> updateFaviconForEndpointsState, buildFleetRows -> buildEndpointRows, exportFleetCsv/Xlsx -> exportEndpointsCsv/Xlsx, getSelected/setSelected/activeFleetColumns -> *EndpointsColumns, the table.fleet CSS class -> table.endpoints, all #fleet* ids (fleetWrap/Body/Head/Empty/Count/Refresh/Columns/ExportCsv/Xlsx) -> #endpoints*, the activeTab id 'fleet' -> 'endpoints', state.sort.fleet -> state.sort.endpoints, data-sort-table='fleet' -> data-sort-table='endpoints', data-fleet-conn-day -> data-endpoints-conn-day, and the per-render local vars (fleetDays/fleetDayStartMs/fleetWindowStart/fleetOutageCount/fleetTotalOfflineSec/fleetLongestSec/fleetHostsImpacted/fleetDayCells/fleetConnChart). One-time side effect: anyone with a saved sort preference on the Endpoints table will see the default order on first reload (sort state localStorage key changed). New: 'Resend intake email' button in each host's drawer Configuration section: re-fires the host-onboarded email to ALERT_TO using the most recent stored report.",
  ]},
  { version: "0.14.142", date: "2026-05-27", changes: [
    "Stats tab composition section: renamed 'Fleet composition' header to 'Endpoint composition' (one more place the F-word slipped through). Card grid in that section is now a fixed 3-column layout instead of auto-fit, so the six tiles (Operating systems / Hardware manufacturer / Physical vs Virtual / Domain membership / Installed RAM / Agent version distribution) split cleanly into two rows of three at desktop widths and each card stretches to fill its share of the row. Drops to 2 columns under 1100px and 1 column under 760px so mobile still works.",
  ]},
  { version: "0.14.141", date: "2026-05-27", changes: [
    "Stats tab layout fix: the four sections (Network / Fleet composition / Health / Tooling) were rendering as four narrow columns side-by-side instead of stacked vertically full-width. Root cause: the parent container #statsBody already carries class='stats-grid', so each <section> I rendered became a grid item in that outer grid and got crammed into a 25%-wide track, which also broke the Network 2-column 50/50 layout because the section never got the full row width it needed. Fix: forced .stats-section { grid-column: 1 / -1 } so every section spans the full row of the parent grid, then the inner per-section grids lay out cards as designed. Network now actually shows Connectivity + ISP locations as the full-width 50/50 row at the top.",
  ]},
  { version: "0.14.140", date: "2026-05-27", changes: [
    "Hotfix: v0.14.139 crashed the dashboard on load with a blank page. The new 'Backup status (latest run)' tile declared a const named backupByLabel that collided with an existing const of the same name in the older 'Backup tooling' tile (both inside the same renderStats() function), which is a JS SyntaxError at parse time and killed the entire module. Renamed the new tile's variables to backupStatusByLabel / backupStatusRows / backupStatusTotal / etc. Behavior unchanged from 0.14.139's intent.",
  ]},
  { version: "0.14.139", date: "2026-05-27", changes: [
    "Stats tab: Network section now renders Connectivity + ISP locations as a fixed 50/50 split at the top of the page (stacks vertically on mobile). The other three sections (Fleet composition / Health / Tooling) switched from auto-fill to auto-fit so partial rows expand to fill the row instead of leaving dead space on the right. ISP map height tuned to match the Connectivity card height so the side-by-side row stays visually balanced.",
    "New tile: 'Backup status (latest run)' in the Health section. Rolls up every endpoint's most recent WSB run into Healthy / Failing recently / No backup 3+ days / No backup on record / Not configured, with a clickable bar chart for drill-down. Verdict logic mirrors the per-host backup badge in the Endpoints table so the rollup and the row badges always agree.",
  ]},
  { version: "0.14.138", date: "2026-05-27", changes: [
    "Docs: new 'Antivirus / EDR exclusions' section covering why the agent looks suspicious to AV (unsigned PyInstaller binaries, service install via sc.exe, scheduled tasks, outbound HTTPS) plus the path / process / URL exclusions to add. Specific step-by-step instructions for SentinelOne (the 'suspicious file detected' case the user just hit) and Microsoft Defender; the same data covers CrowdStrike / Sophos / ESET / etc. Includes a callout recommending Authenticode code-signing as the long-term fix.",
  ]},
  { version: "0.14.137", date: "2026-05-27", changes: [
    "Stats tab reorganized into four labeled sections (Network / Fleet composition / Health / Tooling) instead of one undifferentiated wall of cards. Each section gets a small uppercase header with a subtle accent underline so related cards are visually grouped. Network section now leads with Connectivity + ISP locations map side-by-side at the top. Both are about how the fleet is reaching the internet, so they belong together.",
  ]},
  { version: "0.14.136", date: "2026-05-27", changes: [
    "Alert chip popover (top-right, click when alerts are firing) gets the same compact snooze chip treatment as the Settings tab: bell icon + duration (1h / 4h / 1d / 3d / 1w) instead of three vertically stacked 'Snooze alerts for X' rows. Two new durations (3d + 1w) added for triage flexibility without trips back to Settings.",
  ]},
  { version: "0.14.134", date: "2026-05-27", changes: [
    "Mobile UI polish: (1) OS row now left-aligned so the Windows-flag icon sits immediately next to the OS version text instead of being shoved to the middle of the card. (2) Version chip drops to its own line below 'Watchtower' in the brand title. (3) Userbar buttons get explicit ordering (download / docs / theme / A-/A+ / avatar / sign out) so the row no longer reshuffles when the theme glyph swaps. (4) Theme toggle button + glyph have locked widths so sun/moon swap doesn't ripple a layout shift.",
    "Intake email follow-up cadence shortened from 24h to ~5 min. The worker now tells brand-new agents (firstSeen=true) to come back in 5 minutes instead of waiting the full 24h before their second check-in. Result: the intake email arrives within minutes of an install instead of next-day. Existing hosts and retired hosts are unaffected.",
    "Settings 'Snooze endpoint alerts' row compressed to icon + duration chips (bell + 1h / 4h / EOD / 8AM / 3d / 5d / 1w / 2w) so all options fit on one line and read at a glance.",
  ]},
  { version: "0.14.132", date: "2026-05-25", changes: [
    "Intake email now defers to the host's SECOND check-in instead of the first. Several probes (Dell OMSA, WSB, Windows Updates, Veeam lastJob) often haven't fully populated by the first check-in, so the email was shipping incomplete inventories. One cycle later (typically 24h) those probes have settled and the email reports a complete picture. Safety cap: if the second check-in hasn't happened within 14 days, the email fires anyway. Activity-log entry for 'host first seen' still fires immediately on the first check-in so the audit trail isn't delayed.",
    "Email footer: 'Silence this host' link renamed to 'Manage alerts for this host →'. The old label implied the link itself muted alerts when actually it just opens the dashboard at that host (where you THEN use the drawer toggles or the snooze popover). Honest label now. Behavior unchanged. A real one-click silence URL would need signed links + a worker endpoint (deferred).",
  ]},
  { version: "0.14.131", date: "2026-05-25", changes: [
    "Endpoints table OS column: the literal word 'Windows' is now replaced by a small Windows-flag icon (every host is Windows anyway). 'Windows Server 2022 STD' becomes [⊞] Server 2022 STD. Saves ~50px of horizontal width per row so the OS no longer wraps to a second line just to fit three letters. The drawer + PDF + CSV/XLSX export still use the full un-abbreviated 'Windows Server 2022 Standard' caption.",
  ]},
  { version: "0.14.130", date: "2026-05-25", changes: [
    "WSB failure emails now aggregate. Worker tracks every failed attempt in a pending-failures list on the agent doc, accumulating them while the 7-day throttle blocks the email. When the digest finally fires, the email lists ALL failures from the window in a table (timestamp + result + detail), with the count in the subject. Recovery (successful backup) or send clears the list.",
    "Stats tab: new 'ISP locations' map card. Pins on an OpenStreetMap world map at each public-IP geo, clustered by approximate coords. Click a pin for the host list + ISP at that location. Agent v0.14.52 ships latitude/longitude from Cloudflare's /meta endpoint so the map can plot them; older agents just don't appear yet. Leaflet is lazy-loaded the first time the Stats tab paints.",
  ]},
  { version: "0.14.129", date: "2026-05-25", changes: [
    "Speed probe now captures ISP + ASN + Cloudflare colo + public-IP geo via the speed.cloudflare.com/meta endpoint (agent v0.14.51). Drawer Status panel gains two new rows: 'ISP' (e.g. 'Comcast · AS7922 · via CF ATL') and 'Public IP geo' (e.g. 'Austin, Texas, US'). ISP name is cleaned to strip the trailing AS-number suffix Cloudflare appends (COMCAST-7922 → Comcast).",
  ]},
  { version: "0.14.128", date: "2026-05-25", changes: [
    "Endpoints table: clicking the VM or HYP chip next to a hostname now filters the table to just virtual machines / just hypervisors. Sets the Filter-by property to Virtualization automatically and scrolls the table into view.",
    "Agent v0.14.50: tray now shows a Windows balloon notification when an auto-update completes ('Watchtower agent updated from vX.Y.Z to vA.B.C'). Detects the version change by watching state.json between polls.",
    "Installer: registers a tray-watchdog scheduled task (logon + hourly) that re-launches watchtower-tray.exe if it isn't already running. Belt-and-suspenders against tray death from failed updates, accidental kills, or transient pystray init failures. The service + check-ins are unaffected. This only protects the on-host status icon. The watchdog is removed on uninstall.",
  ]},
  { version: "0.14.127", date: "2026-05-25", changes: [
    "Lifecycle states: each endpoint now has an 'active' (default) or 'retired' lifecycle, set via the drawer's new Lifecycle dropdown. Retired hosts: check in every 14 days instead of 24 hours; intake / IP change / disk-low / WSB / backup-disk-aged alerts are suppressed (OMSA hardware alerts still fire so a dying disk doesn't go silent); row gets a grey RETIRED chip + dimmed styling; exempt from the stale-data divergence warning (being stale is expected); don't contribute to the alert chip or favicon-blink count. All host data stays visible in the dashboard. Use this for PCs you want to keep around for historical reference but no longer actively monitor.",
  ]},
  { version: "0.14.126", date: "2026-05-25", changes: [
    "Stale-data threshold bumped from 1 day to 3 days. One or two missed check-in cycles is normal noise (single failed window, agent usually recovers next try). 3+ missed cycles indicates something stuck on the host and is worth surfacing as a real concern. Both the row chip and the drawer's 'stale' marker use the same threshold for consistency.",
  ]},
  { version: "0.14.125", date: "2026-05-25", changes: [
    "Stale-data chip format changed from hours to days. Since the agent check-in cadence is 24h-on-success, the smallest meaningful 'stale' divergence is one full missed cycle, so showing '24h' or '36h' was misleading granularity. Now formats as 'stale 1d', 'stale 2d', etc. (matches the actual data refresh rate).",
  ]},
  { version: "0.14.124", date: "2026-05-25", changes: [
    "New data-freshness signal: 'Data collected' timestamp shown in the drawer's Status panel, separate from 'Last check-in'. They diverge when an agent keeps checking in but its probes stop returning fresh data (stuck WMI, hung OMSA, etc.). The worker preserves the previous-good data and you can now see at a glance that it's stale instead of trusting it as current. A new yellow 'stale data Nh' chip also appears in the Endpoints row when the divergence is >= 24 hours.",
  ]},
  { version: "0.14.123", date: "2026-05-25", changes: [
    "Agent v0.14.48: defense-in-depth against the partial-check-in data-wipe bug. The agent now validates its own collection before posting. If system / network / storage probes returned no usable data, it waits 10 seconds, retries collection ONCE, and if still thin, ABORTS the post entirely (preferring to skip a check-in over sending a half-formed payload). Companion to the worker-side merge fix in v0.14.121: now both ends of the pipe refuse to wipe existing data.",
    "Docs: new 'Verified operator commands' section in Troubleshooting with the actual commands that work for force-checkin / service-state / log-tail / state.json read, plus a 'things that DON'T work' table so we never re-suggest the broken PowerShell quoted-path invocation.",
  ]},
  { version: "0.14.122", date: "2026-05-25", changes: [
    "Stats tab: Connectivity card moved to the top of the panel grid (was below OS / hardware / virt-state / etc). It's the most time-sensitive view ('is the fleet healthy right now?'), so it belongs first.",
  ]},
  { version: "0.14.121", date: "2026-05-25", changes: [
    "FIX: data wipe on partial check-ins. A host whose probes hadn't fully re-initialized after an agent auto-update was sending a check-in with no system / network / storage data, and the worker was overwriting the existing rich data with nulls: Internal IP, OS, Service Tag, Model, C: free all blanked out. Worker now uses merge semantics: fields whose source probe didn't run on this check-in keep their previous values instead of being wiped. (Worker already deployed.)",
    "Dark mode badge contrast: the .badge.ok / .warn / .bad / .muted classes were baking dark text colors directly into the rule, which landed dark-on-dark in dark mode. Now uses the bright accent colors (var(--ok)/--warn/--danger) for text in dark mode while keeping the deep-tinted backgrounds. Product pills (Veeam / WSB / Carb / IBack / LMI / iDRAC) also got dark-mode variants with saturated backgrounds + light text instead of staying as washed-out light boxes.",
  ]},
  { version: "0.14.120", date: "2026-05-25", changes: [
    "Weekly internet speed test on each endpoint (agent v0.14.47+). HTTP-based test against speed.cloudflare.com once per 7 days per host (~15 MB total per host per week). Result surfaces in a new optional 'Speed' column in the Endpoints table (off by default, opt in via the column chooser) and in the drawer's Status panel as 'Internet speed: 87 Mbps down · 12 Mbps up · 18 ms latency'. Test runs in a background thread so check-ins are never delayed.",
  ]},
  { version: "0.14.119", date: "2026-05-25", changes: [
    "Recurring-error notifications now throttled to once per week: a host with an ongoing OMSA warning, a chronically failing nightly backup, a persistently low C: drive, or an aged primary backup disk used to either email on every occurrence (WSB failures) or never re-fire at all (OMSA / disk-low). Now: email + webhook fires on the first transition AND at most once per 7 days while the condition persists. Activity-log entries still fire per occurrence so the audit feed shows every event.",
  ]},
  { version: "0.14.118", date: "2026-05-25", changes: [
    "Dark mode readability pass: brighter ink/ink-soft/ink-faint text, more visible borders, richer 'soft' callout backgrounds for clean contrast with colored text. Form inputs (text/url/email/number/select/textarea) now flip to dark surfaces instead of staying white. Tab indicator + table hover + modal scrim also tuned for the new palette. Defines --info-ink so the alert chip text actually reads.",
  ]},
  { version: "0.14.117", date: "2026-05-25", changes: [
    "Dark mode finally feels like dark mode: a CSS attribute-selector ruleset re-themes every callout, panel, badge, and inline-hex chip that was previously baked to light-mode colors. PDF reports still export with their original light-mode palette (they render in an isolated iframe).",
    "Settings: snooze row gains 3 days / 5 days / 1 week / 2 weeks options.",
    "Endpoints table: 'Standard' in the OS column is abbreviated to 'STD' (e.g. 'Windows Server 2022 STD') to save horizontal space. Drawer + PDF + CSV/Excel export keep the un-abbreviated edition name.",
  ]},
  { version: "0.14.116", date: "2026-05-25", changes: [
    "Stop using the word 'fleet' in user-visible copy: Settings 'Snooze fleet alerts' is now 'Snooze endpoint alerts', Stats connectivity chart row label is 'All endpoints' instead of 'Fleet', and the rollback-clear confirmation says 'every endpoint' instead of 'the fleet'. (Internal variable / function / CSS names like renderEndpoints() still use 'fleet' since they're not user-visible.)",
  ]},
  { version: "0.14.115", date: "2026-05-25", changes: [
    "Dark mode + text size: header gains a sun/moon theme toggle and an A−/A+ text-size pair. Full controls also live in Settings → Appearance. Choice is persisted to your user profile so it follows you across devices and browsers.",
  ]},
  { version: "0.14.107", date: "2026-05-25", changes: [
    "Per-client help desk URL also shows in the endpoint drawer subhead (clickable Help desk ↗ link between client name and agent version) and as a small link beneath the client name in the collapsed Clients row.",
  ]},
  { version: "0.14.106", date: "2026-05-25", changes: [
    "Activity tab gains a new Feed sub-tab: per-endpoint card view of the same /activity events, grouped by host with timestamps + search.",
    "Per-client Help Desk URL: set a support URL on each client (Clients tab → expand row → Client help desk). Each endpoint's system tray menu picks up its client's URL on the next check-in.",
    "Version chip in the header is now clickable: opens this changelog.",
  ]},
  { version: "0.14.105", date: "2026-05-25", changes: [
    "diagnostic.ps1 expanded with 7 new sections (binaries on disk, tray + service process state, tray-startup log, install log tail, WinHTTP proxy config, backup-product event log inventory, Veeam install layout) so support diagnostics include everything the support team typically asks for live.",
  ]},
  { version: "0.14.103-0.14.104", date: "2026-05-25", changes: [
    "Tray-startup log + schtasks fallback for the manual Check-for-updates path (Path A): tray now reliably comes back even when runasoriginaluser misses.",
    "Endpoints table: drag-and-drop column reorder, persisted to user profile so the order syncs across browsers and devices.",
    "OMSA state filter splits 'Blind (no controller)' out from 'Unknown' as a first-class value.",
  ]},
  { version: "0.14.101", date: "2026-05-25", changes: [
    "Carbonite + IBackup event-log probes: speculative fallback that surfaces last-backup outcomes when the products write to Windows event log under their own provider names (Carbonite/DCProtect/DataCastle/Webroot for Carbonite; IBackup/IDrive/Pro Softnet for IBackup).",
    "VM hosts get a purple VM pill in the Service tag + Model columns instead of em-dashes.",
    "Built-in Administrator enabled no longer counts toward the alert chip.",
  ]},
  { version: "0.14.99", date: "2026-05-25", changes: [
    "Email notification opt-ins: 7 checkboxes in Settings let you disable individual email categories (intake, IP change, OMSA, disk low, backup disk aged, backup failure, uninstall). Defaults to all-on.",
    "Endpoints table: new Filter-by property dropdown for filtering by Defender, Backup tool, OS, Hypervisor, Domain, RAM tier, C: drive headroom, LogMeIn, iDRAC, OMSA state, agent version.",
  ]},
  { version: "0.14.95", date: "2026-05-25", changes: [
    "Installer: disabled Restart Manager integration that was causing silent install death on Server 2012 R2 (PCA Service was flagged as a file-locker, no way to suppress the prompt under /VERYSILENT).",
  ]},
  { version: "0.14.93", date: "2026-05-25", changes: [
    "Installer: PowerShell Invoke-WebRequest fallback when the in-installer WinHTTP token-revalidation fails (observed on Server 2025 with RedirectionGuard).",
    "Auto-update spawn passes /SKIPVALIDATE=1: the agent already validated the token to receive the update signal, so re-validating from inside the installer is redundant.",
  ]},
  { version: "0.14.92", date: "2026-05-25", changes: [
    "SECURITY: install token no longer leaks into install.log. Token is written to a stash file with admin-only ACL; /TOKENFILE= replaces /TOKEN= on the installer command line. Existing leaked logs are auto-scrubbed on next agent boot.",
  ]},
  { version: "0.14.91", date: "2026-05-25", changes: [
    "Veeam Agent without veeamconfig.exe: probe falls back to the 'Veeam Agent' Windows event log to extract backup outcomes (events 190/191).",
  ]},
  { version: "0.14.89", date: "2026-05-25", changes: [
    "Updater writes structured logs to watchtower.log (download, sha256 verify, installer spawn args, exit codes).",
    "Installer passes /LOG=C:\\ProgramData\\Watchtower\\install.log so Inno's verbose transcript is always captured.",
  ]},
];
