// Watchtower Reports tab (v0.14.180).
//
// Lazily imported by index.html the first time the Reports tab opens:
// import(`./reports.js?v=${APP_VERSION}`). Everything a report reads
// comes from the dashboard through init(api): the same live state,
// status and health functions (statusOf, computeEndpointHealth,
// backupHealthOf, wallModel ...), the Endpoints filter engine and the
// export helpers. Nothing here recomputes a status its own way, so a
// report always agrees with the Endpoints tab, the Stats tab and the
// TV wall.
//
// ADDING A REPORT: push one object onto REPORTS.
//   id       short, stable; used in the URL hash (#rp=<id>) and file names
//   group    heading it is listed under in the report list
//   title    sentence case
//   desc     one plain sentence: the question the report answers
//   sources  the data sources it needs (srcViewState names); the report
//            shows the shared loading / error panel until they are ready
//   retired  true = show the "Include retired" toggle
//   wide     true = print and PDF in landscape
//   build(ctx) -> {
//     summary,     headline sentence (2 to 4 numbers)
//     sections,    [{ id, title, columns, rows, empty, note, kind, tools, equiv }]
//                  kind "bars" draws the one bar breakdown (rows: label, n)
//     equiv,       Endpoints filter selection ({ group: [keys] }) that lists
//                  the same endpoints, or null; client and lifecycle are added
//     equivNote,   set when the Endpoints view is close but not identical
//   }
//   ctx = { agents (in scope), scope, now, clientName }
// Column: { key, label, type "text" | "num" | "time", tip, role
//   "host" | "client" | "status" (card layout), sortKey, html(row), text(row) }
// Rows are plain objects; the exports read text(row) (or the raw value),
// time columns become real dates in Excel.
//
// Never put install tokens, SentinelOne site tokens, webhook URLs or
// passwords in a column: everything on screen goes into the exports.

let A = null;
// dsrv / dprod / dcat / dq: the Dental software report's servers only
// switch (on by default), product id, category and search text; dwarr
// its warranty filter ("" any, "exp" expired, "soon" ends within 90 days).
const S = { id: "", client: "", retired: false, range: "7d", type: "", from: "", to: "", dsrv: true, dprod: "", dcat: "", dq: "", dwarr: "" };
let _dqTimer = null;
let _out = null;            // the report on screen (exports read it)
let _observed = [];
const _cfg = new Map();     // endpoint id -> { autoUpdate, forceUpdate } | { error: true }
const _warr = new Map();    // service tag -> warranty answer from the worker
let _warrOff = false;       // the worker said the Dell lookup is not set up
const _warrAuto = new Set(); // tags the dental report already asked for on its own
let _job = null;            // { kind, done, total, cancelled }
let _announce = "";
const DAY = 86400000;
const LS_FAV = "wt.reports.favorites";
const LS_LAST = "wt.reports.last";

// ---------- small helpers ----------
const esc = (s) => A.esc(s);
const hostOf = (a) => a.hostname || a.id;
const clientOf = (a) => a.client || "No client yet";
const plural = (n, one, many) => `${n} ${n === 1 ? one : (many || one + "s")}`;
const pad = (n) => String(n).padStart(2, "0");
function stamp(ms) {
  if (ms == null || !Number.isFinite(ms)) return "";
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}
function day(ms) { return ms == null ? "" : stamp(ms).slice(0, 10); }
function of(group, a) {
  try { return A.FILTER_GROUP[group].of(a); } catch { return []; }
}
function valueLabel(group, key) {
  const g = A.FILTER_GROUP[group];
  const hit = g && g.values && g.values.find(([k]) => k === key);
  return hit ? hit[1] : key;
}
function pill(kind, label) {
  const ico = { ok: "shield-check", warn: "triangle-alert", bad: "x", muted: "minus" }[kind] || "minus";
  return `<span class="badge ${kind}">${A.icon(ico, { size: 14 })}${esc(label)}</span>`;
}
function lsJson(key, fallback) {
  try { const v = JSON.parse(A.lsGet(A.lsKey(key))); return v == null ? fallback : v; } catch { return fallback; }
}
function favs() { const f = lsJson(LS_FAV, []); return Array.isArray(f) ? f.filter(id => REPORTS.some(r => r.id === id)) : []; }
function osName(a) { return ((a.report && a.report.system && a.report.system.os && a.report.system.os.name) || "").replace(/^Microsoft\s+/i, ""); }
function typeLabel(a) { return valueLabel("ty", of("ty", a)[0]); }
function lastMs(a) { return A.toMs(a.lastCheckin); }

// Endpoints in scope: decommissioned never; retired only when asked; one
// client or all. The client key is the client id (never the name).
function scoped(scope) {
  return (A.state.agents || []).filter(a => a.decommissioned !== true
    && (scope.retired || a.lifecycle !== "retired")
    && (!scope.client || A.clientKey(a) === scope.client));
}
function clientChoices() {
  const out = new Map();
  for (const c of A.state.clients || []) out.set(c.id, c.name || "Unnamed client");
  for (const a of A.state.agents || []) {
    if (a.decommissioned === true) continue;
    const k = A.clientKey(a);
    if (!out.has(k)) out.set(k, a.client || "No client yet");
  }
  return Array.from(out.entries()).sort((x, y) => (x[0] === "none") - (y[0] === "none") || x[1].localeCompare(y[1]));
}
function clientNameFor(key) {
  if (!key) return "All clients";
  const hit = clientChoices().find(([k]) => k === key);
  return hit ? hit[1] : "A client with no endpoints";
}

// ---------- common columns ----------
const C_HOST = { key: "host", label: "Endpoint", role: "host", tip: "Select the name to open the endpoint's details.",
  html: r => r._id ? `<button type="button" class="rp-host" data-rp-pc="${esc(r._id)}">${esc(r.host)}</button>` : esc(r.host) };
const C_CLIENT = { key: "client", label: "Client", role: "client" };
const C_LAST = { key: "last", label: "Last check-in", type: "time", tip: "When the agent last checked in." };
const C_STATUS = { key: "status", label: "Status", role: "status", sortKey: "statusRank",
  html: r => pill(r.statusKind, r.status), tip: "Healthy, Stale, Dead, Never checked in or Monitoring off: the same status as the Endpoints tab." };
const STATUS_RANK = { bad: 0, warn: 1, muted: 2, disabled: 3, ok: 4 };
function statusFields(a) {
  const st = A.statusOf(a);
  return { status: st.label, statusKind: st.kind === "disabled" ? "muted" : st.kind, statusRank: STATUS_RANK[st.kind] ?? 5 };
}
function base(a) { return { _id: a.id, host: hostOf(a), client: clientOf(a), last: lastMs(a) }; }

// ---------- the reports ----------
function wsbMutedHealth(a) { return a.monitorWsb === false ? null : A.backupHealthOf(a); }
function backupStatus(a) {
  const r = a.report || {};
  const wsb = r.wsb;
  if (wsb && wsb.installed) {
    if (a.monitorWsb === false) return { label: "Not monitored", kind: "muted", rank: 4 };
    const f = A.backupHealthOf(a);
    if (!f) return { label: "Not set up", kind: "muted", rank: 3 };
    if (f.kind === "ok") return { label: "Healthy", kind: "ok", rank: 5 };
    if (f.kind === "warn") return { label: "Failing recently", kind: "warn", rank: 1 };
    if (/no backup on record/i.test(f.label)) return { label: "No backup on record", kind: "bad", rank: 0 };
    return { label: "No backup 3+ days", kind: "bad", rank: 0 };
  }
  return { label: "Not checked by Watchtower", kind: "muted", rank: 6 };
}
function backupTools(a) {
  const r = a.report || {};
  const t = [];
  if (r.wsb && r.wsb.installed) t.push("Windows Server Backup");
  if (r.veeam && r.veeam.installed) t.push("Veeam");
  if (r.carbonite && r.carbonite.installed) t.push("Carbonite");
  if (r.ibackup && r.ibackup.installed) t.push("IBackup");
  return t;
}
// Last result and last success from whichever tool reports one: WSB
// first, then Veeam sessions, Carbonite, IBackup.
function backupLast(a) {
  const r = a.report || {};
  if (r.wsb && r.wsb.installed && (r.wsb.lastBackupResult || r.wsb.lastSuccessfulBackup)) {
    return { result: r.wsb.lastBackupResult || "", ok: A.toMs(r.wsb.lastSuccessfulBackup) };
  }
  if (r.veeam && r.veeam.installed) {
    const sess = [];
    for (const p of r.veeam.products || []) {
      for (const s of p.recentSessions || []) sess.push(s);
      if (p.lastJob && p.lastJob.endTime) sess.push(p.lastJob);
    }
    const done = sess.filter(s => s.endTime).sort((x, y) => (A.toMs(y.endTime) || 0) - (A.toMs(x.endTime) || 0));
    const good = done.find(s => s.result === "Success");
    if (done.length) return { result: done[0].result || "", ok: good ? A.toMs(good.endTime) : null };
  }
  for (const k of ["carbonite", "ibackup"]) {
    const p = r[k];
    if (p && p.installed && (p.lastBackupResult || p.lastBackupAt)) {
      return { result: p.lastBackupResult || "", ok: p.lastBackupResult === "Success" ? A.toMs(p.lastBackupAt) : null };
    }
  }
  return { result: "", ok: null };
}
function backupRows(ctx) {
  return ctx.agents.filter(a => !of("bt", a).includes("none")).map(a => {
    const st = backupStatus(a);
    const last = backupLast(a);
    const f = a.monitorWsb === false ? null : A.backupDiskAgeFinding(a);
    return {
      ...base(a), tools: backupTools(a).join(", "), bstatus: st.label, bkind: st.kind, brank: st.rank,
      result: last.result, ok: last.ok,
      disk: f && f.exceeds ? `Past replacement age (${(Math.round(f.ageDays / 365.25 * 10) / 10)} years)` : "",
    };
  }).sort((x, y) => x.brank - y.brank || (x.ok ?? Infinity) - (y.ok ?? Infinity) || x.host.localeCompare(y.host));
}
const BACKUP_COLS = [C_HOST, C_CLIENT,
  { key: "tools", label: "Backup tools" },
  { key: "bstatus", label: "Status", role: "status", sortKey: "brank", html: r => pill(r.bkind, r.bstatus),
    tip: "Windows Server Backup health, the same as the Backup badge on the Endpoints tab. Other tools are listed but Watchtower does not judge their health." },
  { key: "result", label: "Last result" },
  { key: "ok", label: "Last success", type: "time", tip: "The newest backup that finished successfully. A long time ago means no good backup since then." },
  { key: "disk", label: "Backup disk", tip: "Flags a Windows Server Backup disk past the replacement age set in Settings." },
];

function securityRow(a) {
  const df = of("df", a)[0], s1 = of("s1", a)[0];
  const gaps = [];
  const s1Running = s1 === "run";
  if (s1 === "miss") gaps.push("No SentinelOne");
  if (s1 === "stop") gaps.push("SentinelOne service stopped");
  if (s1 === "unk") gaps.push("SentinelOne state unknown");
  // Defender steps back to passive mode when SentinelOne runs: not a gap.
  if (df === "off" && !s1Running) gaps.push("Defender real-time protection off");
  if (df === "na" && !s1Running) gaps.push("Defender not reported");
  const unprotected = !s1Running && df !== "on";
  const admins = a.report && a.report.localAdmins;
  const findings = admins && !admins._error && Array.isArray(admins.members) ? A.computeAdminVulnerabilities(admins).length : null;
  return {
    ...base(a), defender: valueLabel("df", df), s1: valueLabel("s1", s1),
    gaps: gaps.join("; "), rank: unprotected ? 0 : gaps.length ? 1 : 2, admins: findings,
    _gapS1: s1 !== "run", _gapDf: df === "off" && !s1Running, _unprot: unprotected,
  };
}
const SECURITY_COLS = [C_HOST, C_CLIENT,
  { key: "gaps", label: "Gaps", sortKey: "rank", html: r => r.gaps ? esc(r.gaps) : `<span class="rp-okword">${A.icon("circle-check", { size: 14 })}None</span>`, text: r => r.gaps || "None",
    tip: "Sorted with endpoints that have no active protection at all first." },
  { key: "defender", label: "Defender" },
  { key: "s1", label: "SentinelOne" },
  { key: "admins", label: "Admin findings", type: "num", tip: "Findings in the local Administrators group, as in the endpoint's drawer. Blank when the agent does not report the group." },
];

function wuRow(a) {
  const wu = (a.report && a.report.windowsUpdates) || {};
  const crit = (wu.severityBreakdown && wu.severityBreakdown.Critical) || 0;
  const critUpd = (wu.updates || []).filter(u => u.severity === "Critical").map(u => A.toMs(u.releaseDate)).filter(v => v != null);
  const boot = a.report && a.report.system && a.report.system.os && A.parseCimDate(a.report.system.os.lastBoot);
  return { ...base(a), crit, pending: typeof wu.pendingCount === "number" ? wu.pendingCount : null,
    oldest: critUpd.length ? Math.min(...critUpd) : null, reboot: wu.rebootRequired === true ? "Yes" : "No",
    boot: boot ? boot.getTime() : null };
}

function diskRows(ctx) {
  const rows = [];
  let muted = 0;
  for (const a of ctx.agents) {
    if (a.monitorDisk === false) { muted++; continue; }
    const vols = (a.report && a.report.storage && Array.isArray(a.report.storage.volumes)) ? a.report.storage.volumes : [];
    const list = vols.filter(v => (!v.type || v.type === "Local Disk") && v.letter && Number(v.sizeGB) > 0)
      .map(v => ({ letter: v.letter, label: v.label || "", size: Number(v.sizeGB), free: Number(v.freeGB) }));
    // C: uses the same numbers as the Endpoints tab and the alerts.
    if (typeof a.cDriveFreePct === "number" || typeof a.cDriveFreeGB === "number") {
      const c = list.find(v => /^c:?$/i.test(v.letter));
      const entry = { letter: "C:", label: c ? c.label : "", size: a.cDriveSizeGB ?? (c ? c.size : null), free: a.cDriveFreeGB ?? (c ? c.free : null), pct: a.cDriveFreePct };
      if (c) Object.assign(c, entry); else list.unshift(entry);
    }
    for (const v of list) {
      const pct = v.pct != null ? v.pct : (v.size ? Math.round((v.free / v.size) * 1000) / 10 : null);
      const crit = (pct != null && pct < 5) || (v.free != null && v.free < 5);
      const low = (pct != null && pct < 10) || (v.free != null && v.free < 10);
      if (!low) continue;
      rows.push({ ...base(a), vol: v.label ? `${v.letter} (${v.label})` : v.letter, size: v.size, free: v.free, pct,
        level: crit ? "Critical" : "Low", levelKind: crit ? "bad" : "warn", levelRank: crit ? 0 : 1 });
    }
  }
  rows.sort((x, y) => (x.pct ?? 999) - (y.pct ?? 999) || x.host.localeCompare(y.host));
  return { rows, muted };
}

// Patch versions between an endpoint's agent and the target, counted from
// the version numbers (a skipped version still counts). null when the
// major or minor number differs.
function versionsBehind(v, target) {
  const p = String(v).split(".").map(n => parseInt(n, 10) || 0);
  const q = String(target).split(".").map(n => parseInt(n, 10) || 0);
  if (p[0] !== q[0] || p[1] !== q[1]) return null;
  return Math.max(0, (q[2] || 0) - (p[2] || 0));
}
function cfgText(id, field) {
  const c = _cfg.get(id);
  if (!c) return "Not loaded";
  if (c.error) return "Could not load";
  if (field === "autoUpdate") return c.autoUpdate === false ? "Off" : "On";
  return c.forceUpdate === true ? "Queued" : "No";
}

function warrantyText(r) {
  if (!r.tag || !r.dell || r.vm) return "";
  const w = _warr.get(r.tag);
  if (!w) return "Not loaded";
  if (w.error) return "Could not load";
  if (w.unavailable) return "Lookup not available";
  if (w.notFound) return "Not found at Dell";
  const end = w.endDate ? String(w.endDate).slice(0, 10) : "";
  if (w.status === "active") return `Active until ${end}`;
  if (w.status === "expired") return `Expired ${end}`;
  return end ? `Ends ${end}` : "Unknown";
}
function warrantyKey(tag) { return `${A.SAMPLE_MODE ? "sample:" : ""}warranty:${tag}`; }
function readWarrantyCache(tag) {
  if (_warr.has(tag)) return;
  try { const v = sessionStorage.getItem(warrantyKey(tag)); if (v) _warr.set(tag, JSON.parse(v)); } catch {}
}

// Warranty columns of the Dental software report. The answers come from
// the same _warr map, session cache and loadWarranty() pool as the
// Hardware inventory report; the dental report starts the pool on its
// own for the service tags in view (see autoWarranty), once per tag.
const WARR_SOON = 90;
function hwOf(a) {
  const s = (a.report && a.report.system) || {};
  const vm = !!s.isVirtual;
  const dell = !vm && A.isDellHost(s.manufacturer);
  const tag = vm ? "" : String(s.serviceTag || "").trim();
  if (tag && dell) readWarrantyCache(tag);
  return { tag, vm, dell };
}
// kind: expired | soon | ok (a date), wait | error | off | notfound |
// nodate (a Dell answer without a date), vm | other | notag.
function warrState(hw, now) {
  if (hw.vm) return { kind: "vm", text: "Virtual machine" };
  if (!hw.dell) return { kind: "other", text: "Not a Dell" };
  if (!hw.tag) return { kind: "notag", text: "No service tag reported" };
  const w = _warr.get(hw.tag);
  if (!w) {
    if (_warrOff) return { kind: "off", text: "Lookup not set up" };
    return { kind: "wait", text: _job && _job.kind === "warranty" ? "Loading" : "Not loaded" };
  }
  if (w.unavailable) return { kind: "off", text: "Lookup not set up" };
  if (w.error) return { kind: "error", text: "Could not load" };
  if (w.notFound) return { kind: "notfound", text: "Not found at Dell" };
  const end = w.endDate ? String(w.endDate).slice(0, 10) : "";
  const endMs = end ? Date.parse(`${end}T00:00:00`) : NaN;
  if (!Number.isFinite(endMs)) return { kind: "nodate", text: "End date not reported" };
  const today = new Date(now); today.setHours(0, 0, 0, 0);
  const days = Math.round((endMs - today.getTime()) / DAY);
  if (days < 0) return { kind: "expired", text: `Expired ${end}`, days };
  const left = days === 0 ? "ends today" : `${plural(days, "day")} left`;
  return { kind: days <= WARR_SOON ? "soon" : "ok", text: `${end}, ${left}`, days };
}
const WARR_RANK = { expired: 0, soon: 1, ok: 2, error: 3, wait: 4, off: 5, notfound: 6, nodate: 7, notag: 8, other: 9, vm: 10 };
function warrFields(a, now) {
  const hw = hwOf(a);
  const w = warrState(hw, now);
  const dated = w.kind === "expired" || w.kind === "soon" || w.kind === "ok";
  return { tag: hw.tag, vm: hw.vm, dell: hw.dell, wKind: w.kind, wText: w.text,
    // Dated rows sort by days left (expired first); the rest after them.
    wSort: dated ? w.days : 100000 + WARR_RANK[w.kind],
    // Exports: the date line, or the plain reason when there can be no
    // date; blank while unknown or still loading.
    wExport: dated || w.kind === "vm" || w.kind === "other" ? w.text : "" };
}
const C_TAG = { key: "tag", label: "Service tag",
  tip: "The Dell service tag. Other makes show the serial number the BIOS reports. Virtual machines have none.",
  html: r => r.tag ? esc(r.tag) : A.NO_VALUE, text: r => r.tag || "" };
const C_WARR = { key: "warr", label: "Warranty ends", sortKey: "wSort",
  tip: "From Dell's own warranty lookup by service tag, for Dell hardware only. Expired and ending within 90 days are flagged.",
  html: r => r.wKind === "expired" ? pill("bad", r.wText)
    : r.wKind === "soon" ? pill("warn", r.wText)
    : r.wKind === "ok" ? `<span class="rp-date">${esc(r.wText)}</span>`
    : r.wKind === "error" || r.wKind === "notfound" || r.wKind === "nodate" ? esc(r.wText)
    : `<span class="rp-dim">${esc(r.wText)}</span>`,
  text: r => r.wExport };
function warrMatch(r, f) {
  return !f || (f === "exp" ? r.wKind === "expired" : f === "soon" ? r.wKind === "soon" : true);
}
const WARR_FILTERS = [["", "Any"], ["exp", "Expired"], ["soon", "Ends within 90 days"]];

const CLIENT_SECTIONS = [
  // A client's one-page overview is built from these, in order. Each
  // takes the built client context and returns a section (or null).
  // The documentation pack (below) reuses the first two for its cover
  // counts and its Hyper-V map.
  (ctx) => {
    const types = [["phy", "Physical"], ["hyp", "Hyper-V host"], ["vm", "Virtual machine"], ["unk", "Type not reported"]];
    const sts = [["ok", "Healthy"], ["warn", "Stale"], ["bad", "Dead"], ["muted", "Never checked in"], ["disabled", "Monitoring off"]];
    const rows = types.map(([k, label]) => {
      const list = ctx.agents.filter(a => of("ty", a)[0] === k);
      const row = { type: label, total: list.length };
      for (const [sk] of sts) row[sk] = list.filter(a => A.statusOf(a).kind === sk).length;
      return row;
    }).filter(r => r.total > 0);
    return { id: "types", title: "Endpoints by type and status", unit: "type",
      columns: [{ key: "type", label: "Type" }, ...sts.map(([k, l]) => ({ key: k, label: l, type: "num" })), { key: "total", label: "Total", type: "num" }],
      rows, empty: { text: "This client has no endpoints yet." } };
  },
  (ctx) => {
    const rows = [];
    const hosts = ctx.agents.filter(a => of("ty", a)[0] === "hyp");
    const seen = new Set();
    for (const h of hosts) {
      const vms = A.findGuestVms(h).filter(v => v.decommissioned !== true);
      if (!vms.length) rows.push({ _hid: h.id, hostName: hostOf(h), vm: "", vmStatus: "", note: "No virtual machines report this host" });
      for (const v of vms) { seen.add(v.id); rows.push({ hostName: hostOf(h), _id: v.id, vm: hostOf(v), vmStatus: A.statusOf(v).label, note: "" }); }
    }
    for (const v of ctx.agents.filter(a => of("ty", a)[0] === "vm" && !seen.has(a.id))) {
      const ph = v.physicalHost || (v.report && v.report.system && v.report.system.physicalHost && v.report.system.physicalHost.name) || "";
      rows.push({ hostName: ph || "Host not reported", _id: v.id, vm: hostOf(v), vmStatus: A.statusOf(v).label, note: ph ? "Host is not monitored by Watchtower" : "" });
    }
    return { id: "hyperv", title: "Hyper-V hosts and their virtual machines", unit: "row",
      columns: [{ key: "hostName", label: "Host" },
        { key: "vm", label: "Virtual machine", html: r => r._id ? `<button type="button" class="rp-host" data-rp-pc="${esc(r._id)}">${esc(r.vm)}</button>` : A.NO_VALUE },
        { key: "vmStatus", label: "Status" }, { key: "note", label: "Note" }],
      rows, empty: { text: "No Hyper-V hosts or virtual machines at this client." } };
  },
  (ctx) => {
    const rows = backupRows(ctx);
    const noTool = ctx.agents.filter(a => of("bt", a).includes("none") && of("rl", a)[0] === "srv");
    return { id: "backup", title: "Backup", columns: BACKUP_COLS.filter(c => c.key !== "client"), rows,
      note: noTool.length ? `${plural(noTool.length, "server")} with no backup tool: ${noTool.map(hostOf).join(", ")}.` : "",
      empty: { text: "No endpoint at this client reports a backup tool." } };
  },
  (ctx) => {
    const rows = ctx.agents.map(securityRow).sort((x, y) => x.rank - y.rank || x.host.localeCompare(y.host));
    const gaps = rows.filter(r => r.rank < 2).length;
    return { id: "security", title: "Security", columns: SECURITY_COLS.filter(c => c.key !== "client"), rows,
      note: gaps ? `${plural(gaps, "endpoint")} with a security gap.` : "Every endpoint has SentinelOne running and Defender reporting.",
      empty: { text: "This client has no endpoints yet." } };
  },
  (ctx) => {
    const att = byId("attention").build(ctx).sections[0];
    return { ...att, id: "attention", title: "Needs attention", columns: att.columns.filter(c => c.key !== "client") };
  },
  (ctx) => {
    const c = (A.state.clients || []).find(x => x.id === ctx.scope.client);
    const notes = c && c.notes ? String(c.notes) : "";
    return { id: "notes", title: "Client notes", kind: "text", text: notes, empty: { text: "No notes for this client. Add them on the Clients tab." } };
  },
];

// ---------- dental software (v0.14.193) ----------
// Rows come from A.dentalOf(a) in index.html (the catalog match over the
// installed-program list, plus report.software.dental from agent
// 0.14.59+). One row per endpoint and product.
function dentalRole(a) {
  const k = of("rl", a)[0];
  return k === "srv" ? "Server" : k === "ws" ? "Workstation" : "Not reported";
}
function dentalRowsFor(agents, now = Date.now()) {
  const rows = [];
  for (const a of agents) {
    const isNew = A.dentalAgentNew(a);
    const list = A.dentalOf(a);
    // One warranty answer per endpoint, shared by all its product rows.
    const wf = list.length ? warrFields(a, now) : null;
    for (const d of list) {
      rows.push({ ...base(a), ...wf, _ck: A.clientKey(a), role: dentalRole(a), roleRank: dentalRole(a) === "Server" ? 0 : 1,
        pid: d.id, product: d.product, vendor: d.vendor, category: d.category, catRank: A.DENTAL_CATEGORIES.indexOf(d.category),
        version: d.version || "", vkey: A.dentalVersionKey(d.version), installMs: d.installMs, modMs: d.modMs,
        needAgent: d.modMs == null && !isNew, found: A.DENTAL_SOURCE_WORDS[d.source] || "Installed program",
        foundAs: d.source === "registry" ? (d.name || "") : (d.path || d.name || "") });
    }
  }
  return rows;
}
function dentalDateCol(key, label, msKey, tip) {
  return { key, label, sortKey: msKey, tip,
    html: r => r[msKey] != null ? `<span class="rp-date">${esc(A.dentalDay(r[msKey]))}</span>` : A.NO_VALUE,
    text: r => A.dentalIsoDay(r[msKey]) };
}
// "23.4.2 on NWD-SRV-01 (server); 22.1.0 on NWD-FRONT-01, NWD-FRONT-02"
function dentalVersionsText(list) {
  const byV = new Map();
  for (const r of list.slice().sort((x, y) => x.roleRank - y.roleRank || x.host.localeCompare(y.host))) {
    const k = r.vkey || "";
    if (!byV.has(k)) byV.set(k, { label: r.version || "Version not reported", hosts: [] });
    byV.get(k).hosts.push(r.role === "Server" ? `${r.host} (server)` : r.host);
  }
  return Array.from(byV.values())
    .sort((x, y) => A.cmpVer(y.label, x.label))
    .map(v => `${v.label} on ${v.hosts.length > 4 ? `${v.hosts.slice(0, 3).join(", ")} and ${v.hosts.length - 3} more` : v.hosts.join(", ")}`)
    .join("; ");
}
function dentalSearchHit(r, q) {
  if (!q) return true;
  return [r.host, r.client, r.product, r.vendor, r.category, r.version, r.foundAs].some(v => String(v || "").toLowerCase().includes(q));
}
function buildDental(ctx) {
  const sc = ctx.scope;
  const all = dentalRowsFor(ctx.agents, ctx.now);
  // Product and category narrow everything; servers only, the search and
  // the warranty filter narrow the endpoint lists only, so the by-client
  // summary still compares servers with workstations.
  const narrowed = all.filter(r => (!sc.dprod || r.pid === sc.dprod) && (!sc.dcat || r.category === sc.dcat));
  const q = String(sc.dq || "").trim().toLowerCase();
  const inView = narrowed.filter(r => (!sc.dsrv || r.role === "Server") && dentalSearchHit(r, q));
  const listRows = inView.filter(r => warrMatch(r, sc.dwarr))
    .sort((x, y) => x.client.localeCompare(y.client) || x.roleRank - y.roleRank || x.host.localeCompare(y.host) || x.catRank - y.catRank || x.product.localeCompare(y.product));

  // By client: one row per client and product.
  const groups = new Map();
  for (const r of narrowed) {
    const k = `${r._ck}|${r.pid}`;
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(r);
  }
  const mismatchKeys = new Set();
  const sumRows = Array.from(groups.entries()).map(([k, list]) => {
    const reported = new Set(list.map(r => r.vkey).filter(Boolean));
    const differ = reported.size > 1;
    if (differ) mismatchKeys.add(k);
    const first = list[0];
    const hosts = new Set(list.map(r => r._id));
    return { client: first.client, product: first.product, category: first.category, catRank: first.catRank,
      machines: hosts.size, servers: list.filter(r => r.role === "Server").length, ws: list.filter(r => r.role === "Workstation").length,
      versions: dentalVersionsText(list),
      flag: differ ? "Different versions" : reported.size ? "Same version" : "Version not reported",
      flagKind: differ ? "warn" : reported.size ? "ok" : "muted", flagRank: differ ? 0 : reported.size ? 2 : 1 };
  }).sort((x, y) => x.flagRank - y.flagRank || x.client.localeCompare(y.client) || x.catRank - y.catRank || x.product.localeCompare(y.product));
  for (const r of listRows) r.differs = mismatchKeys.has(`${r._ck}|${r.pid}`);

  // Servers where nothing was found. Clients that run dental software on
  // another machine come first: that is where a gap is most likely real.
  const clientsWithDental = new Set(all.map(r => r._ck));
  const gapsAll = ctx.agents.filter(a => of("rl", a)[0] === "srv" && !A.dentalOf(a).length).map(a => {
    const has = clientsWithDental.has(A.clientKey(a));
    return { ...base(a), ...warrFields(a, ctx.now), os: osName(a), agent: a.agentVersion || "", elsewhere: has ? "Yes" : "No", elseRank: has ? 0 : 1 };
  }).sort((x, y) => x.elseRank - y.elseRank || x.client.localeCompare(y.client) || x.host.localeCompare(y.host));
  const gaps = gapsAll.filter(r => warrMatch(r, sc.dwarr));

  // Warranty: one lookup per distinct Dell service tag among the rows in
  // view (before the warranty filter, so the filter has answers to use).
  const warrTags = Array.from(new Set([...inView, ...gapsAll].filter(r => r.dell && r.tag).map(r => r.tag)));
  const warrJob = _job && _job.kind === "warranty" ? _job : null;
  const warrAny = warrTags.some(t => _warr.has(t) && !_warr.get(t).unavailable);
  const warrTools = !warrTags.length ? "" : warrJob
    ? `<span class="rp-job" role="status">Loading warranty dates: ${warrJob.done} of ${warrJob.total}</span><button type="button" class="btn btn-sm" data-rp-act="cancel">Cancel</button>`
    : `<button type="button" class="btn btn-sm" data-rp-act="load-warranty" data-tip="Asks Dell for the warranty of each Dell endpoint with a service tag in these lists, 3 at a time.">${warrAny ? "Reload warranty dates" : "Load warranty dates"}</button>`;
  // Not set up and still loading are said once, under the button; failed
  // lookups are counted in the list where they show.
  const warrNoteFor = (rows, withTools) => {
    if (withTools && _warrOff) return "Dell warranty lookup is not set up, so warranty dates are not shown.";
    if (withTools && warrJob) return "Warranty dates are still loading. An export made now leaves the dates not loaded yet blank.";
    const failed = new Set(rows.filter(r => r.wKind === "error").map(r => r.tag)).size;
    return failed ? `Could not load the warranty of ${plural(failed, "Dell endpoint")}. Select Reload warranty dates to try again.` : "";
  };
  const warrWaiting = sc.dwarr && warrTags.some(t => !_warr.has(t)) && !_warrOff;
  const warrEmpty = _warrOff ? "Dell warranty lookup is not set up, so the warranty filter has nothing to match. Set Warranty to Any."
    : warrWaiting ? "Warranty dates are still loading. Rows appear here as each answer comes back."
    : sc.dwarr === "exp" ? "No Dell endpoint in view has an expired warranty."
    : "No Dell endpoint in view has a warranty ending within 90 days.";
  // The tools go on the first list that has a Dell endpoint to look up.
  const toolsOn = inView.some(r => r.dell && r.tag) ? "list" : "gaps";

  const products = new Set(narrowed.map(r => r.pid)).size;
  const endpoints = new Set(narrowed.map(r => r._id)).size;
  const clients = new Set(narrowed.map(r => r._ck)).size;
  const filtered = !!(sc.dprod || sc.dcat);
  const oldAgents = new Set(listRows.filter(r => r.needAgent).map(r => r._id)).size;
  const summary = (narrowed.length
    ? `${plural(products, filtered ? "matching product" : "dental product")} on ${plural(endpoints, "endpoint")} at ${plural(clients, "client")}. `
      + (mismatchKeys.size ? `${plural(mismatchKeys.size, "product")} ${mismatchKeys.size === 1 ? "runs" : "run"} different versions inside one client.` : "No version differences inside a client.")
    : (filtered ? "No endpoint in this scope runs the selected product or category." : "No dental software found on any endpoint in this scope."))
    + ` ${gapsAll.length ? `${plural(gapsAll.length, "server")} with no dental software found.` : "Every server has dental software."}`;

  const workstationsHidden = sc.dsrv && narrowed.some(r => r.role !== "Server");
  const emptyText = sc.dwarr && inView.length ? warrEmpty
    : q || filtered ? "Nothing matches these filters. Clear the search or pick All products and All categories."
    : workstationsHidden ? "No server in this scope has dental software. Turn off Servers only to list workstations."
    : "No dental software found in this scope.";
  const notes = [A.DENTAL_MAC_NOTE];
  const listWarrNote = warrNoteFor(inView, toolsOn === "list");
  if (listWarrNote) notes.unshift(listWarrNote);
  if (oldAgents) notes.unshift(`${plural(oldAgents, "endpoint")} ${oldAgents === 1 ? "runs" : "run"} an agent older than ${A.DENTAL_AGENT}, so ${oldAgents === 1 ? "its" : "their"} last updated dates are missing.`);

  const ids = Array.from(new Set(listRows.map(r => r.pid)));
  const equiv = ids.length ? { ds: sc.dprod ? [sc.dprod] : ids, ...(sc.dsrv ? { rl: ["srv"] } : {}) } : null;
  return {
    summary,
    sections: [
      { id: "byclient", title: "Products by client", unit: "row", rows: sumRows,
        note: "Counts servers and workstations, so a server on one version and workstations on another show up here.",
        columns: [{ key: "client", label: "Client", role: "host" }, { key: "product", label: "Product" },
          { key: "category", label: "Category", sortKey: "catRank" },
          { key: "machines", label: "Endpoints", type: "num" }, { key: "servers", label: "Servers", type: "num" }, { key: "ws", label: "Workstations", type: "num" },
          { key: "flag", label: "Versions match", role: "status", sortKey: "flagRank", html: r => pill(r.flagKind, r.flag),
            tip: "Different versions: the same product runs more than one version at this client. Usually the server and the workstations need the same version." },
          { key: "versions", label: "Versions in use", tip: "Each version and the endpoints running it." }],
        empty: { text: filtered ? "No client runs the selected product or category." : "No dental software found at any client in this scope." } },
      { id: "gaps", title: "Servers with no dental software found", rows: gaps,
        tools: toolsOn === "gaps" ? warrTools : "",
        note: [warrNoteFor(gapsAll, toolsOn === "gaps"), "Watchtower finds programs that Windows lists or that sit in their usual folder. A server here may still run dental software installed somewhere unusual."].filter(Boolean).join(" "),
        columns: [C_HOST, C_CLIENT, { key: "os", label: "Operating system" }, { key: "agent", label: "Agent version" },
          { key: "elsewhere", label: "Dental software at this client", sortKey: "elseRank",
            tip: "Yes: another endpoint at the same client runs dental software, so this server may be missing it." }, C_TAG, C_WARR, C_LAST],
        empty: sc.dwarr && gapsAll.length ? { text: warrEmpty } : { good: true, text: "Every server in this scope has dental software." },
        equiv: { ds: ["none"], rl: ["srv"] } },
      { id: "list", title: sc.dsrv ? "Dental software on servers" : "Dental software on every endpoint", unit: "program", rows: listRows,
        tools: toolsOn === "list" ? warrTools : "",
        note: notes.join(" "),
        columns: [C_HOST, C_CLIENT, { key: "role", label: "Server or workstation", sortKey: "roleRank" }, C_TAG, C_WARR,
          { key: "product", label: "Product" }, { key: "vendor", label: "Vendor" }, { key: "category", label: "Category", sortKey: "catRank" },
          { key: "version", label: "Version", sortKey: "vkey",
            html: r => `${r.version ? esc(r.version) : A.NO_VALUE}${r.differs ? ` ${pill("warn", "Differs at this client")}` : ""}`,
            text: r => `${r.version}${r.differs ? " (differs at this client)" : ""}`,
            tip: "Differs at this client: another endpoint at the same client runs a different version of this product." },
          dentalDateCol("installed", "Installed", "installMs", "The install date Windows recorded. Some installers leave it blank."),
          { key: "updated", label: "Last updated", sortKey: "modMs", tip: A.DENTAL_UPDATED_TIP,
            html: r => r.modMs != null ? `<span class="rp-date">${esc(A.dentalDay(r.modMs))}</span>` : r.needAgent ? `<span class="rp-dim">Needs agent ${esc(A.DENTAL_AGENT)}</span>` : A.NO_VALUE,
            text: r => r.modMs != null ? A.dentalIsoDay(r.modMs) : r.needAgent ? `Needs agent ${A.DENTAL_AGENT}` : "" },
          { key: "found", label: "How found", tip: A.DENTAL_FOUND_TIP },
          { key: "foundAs", label: "Program name or path", html: r => r.foundAs ? `<span class="rp-path">${esc(r.foundAs)}</span>` : A.NO_VALUE }],
        empty: { text: emptyText } },
    ],
    equiv,
    equivNote: "The Endpoints view lists each endpoint once, with every product it runs."
      + (sc.dwarr ? " It has no warranty filter, so it can list more." : ""),
    warrTags,
  };
}
// The dental report asks Dell on its own for the tags in view, each tag
// once per session; Load or Reload warranty dates asks again. Nothing
// starts while another loader runs or after the worker said the lookup
// is not set up.
function autoWarranty(out) {
  if (!out || out.report.id !== "dental" || _job || _warrOff) return;
  const tags = (out.warrTags || []).filter(t => !_warr.has(t) && !_warrAuto.has(t));
  if (!tags.length) return;
  for (const t of tags) _warrAuto.add(t);
  setTimeout(() => { if (!_job) loadWarranty(tags); }, 0);
}
function dentalProductChoices(agents) {
  const m = new Map();
  for (const a of agents) for (const d of A.dentalOf(a)) m.set(d.id, d.product);
  return Array.from(m.entries()).sort((x, y) => x[1].localeCompare(y[1]));
}

const REPORTS = [
  { id: "attention", group: "Fleet health", title: "Needs attention", sources: ["agents"], retired: false,
    desc: "Which endpoints have a problem right now, worst first? The same list the TV wall shows.",
    build(ctx) {
      const m = A.wallModel();
      const byIdMap = new Map(ctx.agents.map(a => [a.id, a]));
      const rows = m.rows.filter(r => byIdMap.has(r.id)).map((r, i) => {
        const a = byIdMap.get(r.id);
        const list = A.computeEndpointHealth(a).issues
          .filter(x => x.kind === "bad" || x.kind === "warn")
          .map(x => (x.label === "Dead" || x.label === "Stale") ? "No check-in" : x.label);
        const ah = A.adminHealthOf(a);
        if (ah === "bad") list.push("Risky admin group member");
        else if (ah === "warn") list.push("Admin group warning");
        const problems = list.length ? Array.from(new Set(list)) : [r.problem];
        return { ...base(a), order: i, sev: r.word, sevKind: r.kind === "bad" ? "bad" : "warn", problems: problems.join("; "),
          since: r.since, sinceText: r.since != null ? A.wallSpan(ctx.now - r.since) : "" };
      });
      const crit = rows.filter(r => r.sevKind === "bad").length;
      const snoozed = ctx.agents.filter(a => a.alertsSnoozeUntil && A.toMs(a.alertsSnoozeUntil) > ctx.now && A.statusOf(a).kind !== "disabled").length;
      return {
        summary: rows.length
          ? `${plural(rows.length, "endpoint")} ${rows.length === 1 ? "needs" : "need"} attention: ${crit} critical, ${plural(rows.length - crit, "warning")}.${snoozed ? ` ${plural(snoozed, "snoozed endpoint")} left out.` : ""}`
          : `Nothing needs attention.${snoozed ? ` ${plural(snoozed, "snoozed endpoint")} left out.` : ""}`,
        sections: [{ id: "list", title: "Endpoints with a problem", rows,
          columns: [C_HOST, C_CLIENT,
            { key: "sev", label: "Severity", role: "status", sortKey: "order", html: r => pill(r.sevKind, r.sev), tip: "Dead, Critical, Warning, Stale or Old report, in the TV wall's order." },
            { key: "problems", label: "Problems" },
            { key: "since", label: "For", type: "time", html: r => r.sinceText ? esc(r.sinceText) : A.NO_VALUE, text: r => r.since != null ? r.sinceText : "",
              tip: "How long the main problem has lasted, where Watchtower knows when it started." },
            C_LAST],
          empty: { good: true, text: "Every endpoint is checking in and its checks are clean." } }],
        equiv: { na: ["crit", "warn"] },
        equivNote: "The Endpoints view also lists snoozed endpoints and pending reboots, so it can show more.",
      };
    } },

  { id: "silent", group: "Fleet health", title: "Not checking in", sources: ["agents"], retired: true,
    desc: "Which endpoints have gone quiet: Stale, Dead or never checked in?",
    build(ctx) {
      const rows = ctx.agents.filter(a => ["warn", "bad", "muted"].includes(A.statusOf(a).kind)).map(a => {
        const lm = A.toMs(a.lastCheckin || a.installedAt);
        return { ...base(a), ...statusFields(a), last: A.toMs(a.lastCheckin),
          days: lm != null && a.lastCheckin ? Math.floor((ctx.now - lm) / DAY) : null,
          ext: a.externalIp || "", int: a.internalIp || "" };
      }).sort((x, y) => x.statusRank - y.statusRank || (x.last ?? 0) - (y.last ?? 0));
      const n = k => rows.filter(r => r.statusKind === k).length;
      return {
        summary: rows.length
          ? `${plural(rows.length, "endpoint")} ${rows.length === 1 ? "is" : "are"} not checking in: ${n("bad")} dead, ${n("warn")} stale, ${n("muted")} never checked in.`
          : "Every endpoint checked in within the last 30 hours.",
        sections: [{ id: "list", title: "Endpoints not checking in", rows,
          columns: [C_HOST, C_CLIENT, C_STATUS,
            { ...C_LAST, html: r => r.last != null ? null : "Never", text: r => r.last != null ? stamp(r.last) : "Never" },
            { key: "days", label: "Days silent", type: "num" },
            { key: "ext", label: "Last external IP" }, { key: "int", label: "Last internal IP" }],
          empty: { good: true, text: "Every endpoint checked in within the last 30 hours." } }],
        equiv: { st: ["stale", "dead", "never"] },
      };
    } },

  { id: "agents", group: "Agent", title: "Agent versions", sources: ["agents"], retired: true,
    desc: "Which endpoints are behind the current agent version, and will they update on their own?",
    build(ctx) {
      const target = A.state.latestAgent && A.state.latestAgent.version;
      const counts = new Map();
      for (const a of ctx.agents) { const v = a.agentVersion || "Not reported"; counts.set(v, (counts.get(v) || 0) + 1); }
      const bars = Array.from(counts.entries()).map(([label, n]) => ({ label, n, share: Math.round((n / Math.max(1, ctx.agents.length)) * 100) }))
        .sort((x, y) => (x.label === "Not reported") - (y.label === "Not reported") || A.cmpVer(y.label, x.label));
      const barSec = { id: "versions", title: "Versions in use", kind: "bars", rows: bars, total: ctx.agents.length,
        columns: [{ key: "label", label: "Agent version" }, { key: "n", label: "Endpoints", type: "num" }, { key: "share", label: "Share (%)", type: "num" }],
        empty: { text: "No endpoints in this scope." } };
      if (!target) {
        return { summary: "The current agent version is not known yet, so no endpoint can be marked as behind.",
          sections: [barSec, { id: "behind", title: "Behind the current version", kind: "text", text: "",
            empty: { text: "Watchtower could not find the current agent version: no version is pinned in Settings and GitHub did not answer. Pin a version in Settings, then come back." } }],
          equiv: null };
      }
      const behind = ctx.agents.filter(a => A.updateAvailableFor(a)).map(a => ({
        ...base(a), ...statusFields(a), ver: a.agentVersion, verSort: a.agentVersion, by: versionsBehind(a.agentVersion, target),
        auto: cfgText(a.id, "autoUpdate"), force: cfgText(a.id, "forceUpdate"),
      })).sort((x, y) => A.cmpVer(x.ver, y.ver) || x.host.localeCompare(y.host));
      const loaded = behind.filter(r => _cfg.has(r._id) && !_cfg.get(r._id).error).length;
      const off = behind.filter(r => r.auto === "Off").length;
      const unknown = ctx.agents.filter(a => !a.agentVersion).length;
      let tail = "";
      if (behind.length) {
        tail = loaded === behind.length ? ` ${off} of them ${off === 1 ? "has" : "have"} auto-update off.`
          : loaded ? ` ${off} of the ${loaded} loaded so far ${off === 1 ? "has" : "have"} auto-update off.`
          : " Auto-update settings are not loaded yet: use Load update settings.";
      }
      const job = _job && _job.kind === "cfg" ? _job : null;
      const tools = behind.length ? (job
        ? `<span class="rp-job" role="status">Loading update settings: ${job.done} of ${job.total}</span><button type="button" class="btn btn-sm" data-rp-act="cancel">Cancel</button>`
        : `<button type="button" class="btn btn-sm" data-rp-act="load-cfg" data-tip="Reads the auto-update and force update settings of each endpoint below, ${Math.min(4, behind.length)} at a time. Read only: nothing is changed.">${loaded === behind.length ? "Reload update settings" : "Load update settings"}</button>`) : "";
      return {
        summary: behind.length
          ? `${behind.length} of ${plural(ctx.agents.length, "endpoint")} ${behind.length === 1 ? "is" : "are"} behind the current agent version ${target}.${tail}`
          : `Every endpoint is on the current agent version ${target}.`,
        sections: [barSec, { id: "behind", title: `Behind ${target}`, rows: behind, tools,
          note: unknown ? `${plural(unknown, "endpoint")} did not report a version and ${unknown === 1 ? "is" : "are"} not counted as behind.` : "",
          columns: [C_HOST, C_CLIENT,
            { key: "ver", label: "Version", sortKey: "verSort" },
            { key: "by", label: "Behind by", type: "num", text: r => r.by == null ? "Older minor version" : String(r.by),
              html: r => r.by == null ? "Older minor version" : esc(plural(r.by, "version")),
              tip: "Counted from the version numbers. A version that was skipped still counts." },
            { key: "auto", label: "Auto-update", tip: "The endpoint's Auto-install updates switch. Off means it stays on its version until you force an update." },
            { key: "force", label: "Force update", tip: "Queued means a forced update waits for the next check-in." },
            C_LAST, C_STATUS],
          empty: { good: true, text: "Every endpoint is on the current agent version." } }],
        equiv: { av: ["upd"] },
      };
    } },

  { id: "backup", group: "Backup", title: "Backup health", sources: ["agents"], retired: true,
    desc: "Is every endpoint with a backup tool backing up, and which servers have no backup at all?",
    build(ctx) {
      const rows = backupRows(ctx);
      // Same count as the Stats tab and the TV wall: failing or no recent
      // Windows Server Backup, unless WSB monitoring is off.
      const problems = ctx.agents.filter(a => { const f = wsbMutedHealth(a); return f && (f.kind === "warn" || f.kind === "bad"); }).length;
      const none = ctx.agents.filter(a => of("bt", a).includes("none"));
      const servers = none.filter(a => of("rl", a)[0] === "srv").map(a => ({ ...base(a), os: osName(a), type: typeLabel(a) }))
        .sort((x, y) => x.client.localeCompare(y.client) || x.host.localeCompare(y.host));
      const ws = none.filter(a => of("rl", a)[0] !== "srv").length;
      return {
        summary: `${problems ? `${plural(problems, "endpoint")} with a backup problem` : "No backup problems"} among ${plural(rows.length, "endpoint")} with a backup tool. ${servers.length ? `${plural(servers.length, "server")} ${servers.length === 1 ? "has" : "have"} no backup tool.` : "Every server has a backup tool."}`,
        sections: [
          { id: "tools", title: "Endpoints with a backup tool", rows, columns: BACKUP_COLS,
            empty: { text: "No endpoint in this scope reports a backup tool." } },
          { id: "none", title: "No backup detected (servers)", rows: servers,
            columns: [C_HOST, C_CLIENT, { key: "os", label: "Operating system" }, { key: "type", label: "Type" }, C_LAST],
            note: ws ? `${plural(ws, "workstation")} also ${ws === 1 ? "has" : "have"} no backup tool detected (not listed).` : "",
            empty: { good: true, text: "Every server has a backup tool." }, equiv: { bt: ["none"], rl: ["srv"] } },
        ],
        equiv: { bt: ["veeam", "wsb", "other"] },
      };
    } },

  { id: "security", group: "Security", title: "Security coverage", sources: ["agents"], retired: true,
    desc: "Does every endpoint have SentinelOne running and Defender protecting it?",
    build(ctx) {
      const rows = ctx.agents.map(securityRow).sort((x, y) => x.rank - y.rank || x.client.localeCompare(y.client) || x.host.localeCompare(y.host));
      const gaps = rows.filter(r => r.rank < 2).length;
      const s1 = rows.filter(r => r._gapS1).length, df = rows.filter(r => r._gapDf).length, un = rows.filter(r => r._unprot).length;
      return {
        summary: gaps
          ? `${gaps} of ${plural(rows.length, "endpoint")} ${gaps === 1 ? "has" : "have"} a security gap: ${s1} without SentinelOne running, ${df} of them with Defender real-time protection off too${un ? `, ${un} with no active protection reported` : ""}.`
          : rows.length ? "Every endpoint has SentinelOne running and Defender reporting." : "No endpoints in this scope.",
        sections: [{ id: "list", title: "Endpoints, gaps first", rows, columns: SECURITY_COLS,
          empty: { text: "No endpoints in this scope." } }],
        equiv: {},
      };
    } },

  { id: "updates", group: "Security", title: "Windows updates", sources: ["agents"], retired: true,
    desc: "Which endpoints have critical Windows updates waiting to install?",
    build(ctx) {
      const all = ctx.agents.map(a => ({ a, r: wuRow(a) }));
      const rows = all.filter(x => x.r.crit > 0).map(x => x.r).sort((x, y) => y.crit - x.crit || (x.oldest ?? Infinity) - (y.oldest ?? Infinity));
      const rebootOnly = all.filter(x => x.r.crit === 0 && x.r.reboot === "Yes").length;
      const failed = ctx.agents.filter(a => a.report && a.report.windowsUpdates && a.report.windowsUpdates._error).length;
      const total = rows.reduce((s, r) => s + r.crit, 0);
      return {
        summary: (rows.length
          ? `${plural(rows.length, "endpoint")} ${rows.length === 1 ? "has" : "have"} critical updates waiting (${plural(total, "update")} in all).`
          : "No endpoint has critical updates waiting.")
          + (rebootOnly ? ` ${plural(rebootOnly, "other endpoint")} ${rebootOnly === 1 ? "is" : "are"} waiting on a reboot.` : "")
          + (failed ? ` ${plural(failed, "endpoint")} could not check for updates.` : ""),
        sections: [{ id: "list", title: "Endpoints with critical updates", rows,
          columns: [C_HOST, C_CLIENT,
            { key: "crit", label: "Critical", type: "num" },
            { key: "pending", label: "All pending", type: "num" },
            { key: "oldest", label: "Oldest critical", type: "time", html: r => r.oldest != null ? esc(day(r.oldest)) : A.NO_VALUE, text: r => day(r.oldest),
              tip: "Release date of the oldest critical update still waiting." },
            { key: "reboot", label: "Reboot pending" },
            { key: "boot", label: "Last boot", type: "time" }],
          empty: { good: true, text: "No endpoint has critical updates waiting." } }],
        equiv: { na: ["wu"] },
      };
    } },

  { id: "hardware", group: "Hardware", title: "Hardware inventory", sources: ["agents"], retired: true, wide: true,
    desc: "What hardware does each endpoint run on? A list to file or hand to a client.",
    build(ctx) {
      const rows = ctx.agents.map(a => {
        const s = (a.report && a.report.system) || {};
        const inst = s.os && A.parseCimDate(s.os.installDate);
        const vm = !!s.isVirtual;
        const tag = vm ? "" : (s.serviceTag || "");
        const r = { ...base(a), type: typeLabel(a), mfr: s.manufacturer || "", model: s.model || "", tag, vm,
          dell: A.isDellHost(s.manufacturer), os: osName(a), ram: (s.memory && s.memory.totalGB) || null, inst: inst ? inst.getTime() : null };
        if (r.tag && r.dell) readWarrantyCache(r.tag);
        r.warranty = warrantyText(r);
        return r;
      }).sort((x, y) => x.client.localeCompare(y.client) || x.host.localeCompare(y.host));
      const eligible = rows.filter(r => r.tag && r.dell && !r.vm);
      const anyLoaded = eligible.some(r => _warr.has(r.tag));
      const cnt = k => rows.filter(r => r.type === valueLabel("ty", k)).length;
      const job = _job && _job.kind === "warranty" ? _job : null;
      const tools = eligible.length ? (job
        ? `<span class="rp-job" role="status">Loading warranty dates: ${job.done} of ${job.total}</span><button type="button" class="btn btn-sm" data-rp-act="cancel">Cancel</button>`
        : `<button type="button" class="btn btn-sm" data-rp-act="load-warranty" data-tip="Asks Dell for the warranty of each Dell endpoint below with a service tag, 3 at a time. Nothing loads until you select this.">${anyLoaded ? "Reload warranty dates" : "Load warranty dates"}</button>`) : "";
      const cols = [C_HOST, C_CLIENT, { key: "type", label: "Type" }, { key: "mfr", label: "Manufacturer" }, { key: "model", label: "Model" },
        { key: "tag", label: "Service tag" }, { key: "os", label: "Operating system" },
        { key: "ram", label: "RAM (GB)", type: "num" },
        { key: "inst", label: "Windows installed", type: "time", html: r => r.inst != null ? esc(day(r.inst)) : A.NO_VALUE, text: r => day(r.inst) }];
      if (anyLoaded || job) cols.push({ key: "warranty", label: "Warranty", tip: "Dell warranty end date, loaded on request. Blank for other makes and virtual machines." });
      return {
        summary: `${plural(rows.length, "endpoint")}: ${cnt("phy")} physical, ${plural(cnt("hyp"), "Hyper-V host")}, ${plural(cnt("vm"), "virtual machine")}.`,
        sections: [{ id: "list", title: "Endpoints", rows, columns: cols, tools,
          note: eligible.length ? "" : "Warranty dates are only available for Dell endpoints with a service tag.",
          empty: { text: "No endpoints in this scope." } }],
        equiv: {},
      };
    } },

  { id: "disk", group: "Hardware", title: "Disk space", sources: ["agents"], retired: true,
    desc: "Which drives are running out of space? Same limits as the C: drive alerts: under 10% or 10 GB free is low, under 5% or 5 GB is critical.",
    build(ctx) {
      const { rows, muted } = diskRows(ctx);
      const crit = rows.filter(r => r.levelKind === "bad").length;
      const hosts = new Set(rows.map(r => r._id)).size;
      return {
        summary: (rows.length
          ? `${plural(rows.length, "drive")} on ${plural(hosts, "endpoint")} ${rows.length === 1 ? "is" : "are"} low on space, ${crit} critical.`
          : "No drive is low on space.") + (muted ? ` ${plural(muted, "endpoint")} with disk alerts turned off ${muted === 1 ? "is" : "are"} left out.` : ""),
        sections: [{ id: "list", title: "Drives low on space, lowest first", rows, unit: "drive",
          columns: [C_HOST, C_CLIENT, { key: "vol", label: "Drive" },
            { key: "size", label: "Size (GB)", type: "num" }, { key: "free", label: "Free (GB)", type: "num" },
            { key: "pct", label: "Free (%)", type: "num" },
            { key: "level", label: "Level", role: "status", sortKey: "levelRank", html: r => pill(r.levelKind, r.level) }],
          empty: { good: true, text: "No drive is low on space." } }],
        equiv: null,
      };
    } },

  { id: "dental", group: "Software", title: "Dental software", sources: ["agents"], retired: true, wide: true,
    desc: "Which dental programs does each client run, on which machines and in which versions? Servers first, with version differences inside a client flagged.",
    build: buildDental },

  { id: "client", group: "Clients", title: "Client summary", sources: ["agents", "clients"], retired: true,
    desc: "A one-page overview of a client: endpoints, Hyper-V hosts, backup, security and what needs attention. Pick a client in the scope bar.",
    build(ctx) {
      if (ctx.scope.client) {
        const sections = CLIENT_SECTIONS.map(fn => fn(ctx)).filter(Boolean);
        const att = sections.find(s => s.id === "attention");
        const bk = ctx.agents.filter(a => { const f = wsbMutedHealth(a); return f && f.kind !== "ok"; }).length;
        return {
          summary: `${clientNameFor(ctx.scope.client)}: ${plural(ctx.agents.length, "endpoint")}, ${att ? att.rows.length : 0} ${att && att.rows.length === 1 ? "needs" : "need"} attention, ${plural(bk, "backup problem")}.`,
          sections, equiv: {},
        };
      }
      const wall = A.wallModel();
      const worst = new Map(wall.rows.map(r => [r.id, r.kind]));
      const rows = clientChoices().map(([key, name]) => {
        const list = ctx.agents.filter(a => A.clientKey(a) === key);
        const att = list.filter(a => worst.has(a.id));
        const kind = att.some(a => worst.get(a.id) === "bad") ? "bad" : att.length ? "warn" : list.length ? "ok" : "muted";
        return { client: name, total: list.length,
          srv: list.filter(a => of("rl", a)[0] === "srv").length, ws: list.filter(a => of("rl", a)[0] === "ws").length,
          healthy: list.filter(a => A.statusOf(a).kind === "ok").length, att: att.length,
          worst: { bad: "Critical", warn: "Warning", ok: "Healthy", muted: "No endpoints" }[kind], worstKind: kind,
          worstRank: { bad: 0, warn: 1, ok: 2, muted: 3 }[kind] };
      }).sort((x, y) => x.worstRank - y.worstRank || x.client.localeCompare(y.client));
      const bad = rows.filter(r => r.worstKind === "bad").length, warn = rows.filter(r => r.worstKind === "warn").length;
      return {
        summary: rows.length ? `${plural(rows.length, "client")}: ${bad} with a critical problem, ${warn} with a warning. Pick a client above for its one-page summary.` : "No clients yet.",
        sections: [{ id: "clients", title: "Clients, worst first", rows, unit: "client",
          columns: [{ key: "client", label: "Client", role: "host" },
            { key: "total", label: "Endpoints", type: "num" }, { key: "srv", label: "Servers", type: "num" }, { key: "ws", label: "Workstations", type: "num" },
            { key: "healthy", label: "Healthy", type: "num", tip: "Endpoints checking in on time." },
            { key: "att", label: "Need attention", type: "num", tip: "Endpoints on the Needs attention list (the TV wall's list)." },
            { key: "worst", label: "Worst status", role: "status", sortKey: "worstRank", html: r => pill(r.worstKind, r.worst) }],
          empty: { text: "No clients yet. Add one on the Clients tab." } }],
        equiv: null,
      };
    } },

  { id: "activity", group: "Activity", title: "Activity log", sources: ["activity"], retired: false,
    desc: "What happened, and when? Events from agents and admin actions, filtered by date, type and client.",
    build(ctx) {
      const list = A.state.activity || [];
      const now = ctx.now;
      let from = 0, to = Infinity;
      const r = ctx.scope.range;
      if (r === "24h") from = now - DAY;
      else if (r === "7d") from = now - 7 * DAY;
      else if (r === "30d") from = now - 30 * DAY;
      else if (r === "custom") {
        if (ctx.scope.from) from = new Date(`${ctx.scope.from}T00:00:00`).getTime() || 0;
        if (ctx.scope.to) to = (new Date(`${ctx.scope.to}T00:00:00`).getTime() || 0) + DAY;
      }
      const ckey = ctx.scope.client;
      const cname = ckey ? clientNameFor(ckey) : "";
      const agentsById = new Map((A.state.agents || []).map(a => [a.id, a]));
      const inClient = (e) => {
        if (!ckey) return true;
        const t = e.target || {};
        if (t.type === "client") return t.id === ckey;
        if (t.type === "host" && agentsById.has(t.id)) return A.clientKey(agentsById.get(t.id)) === ckey;
        return !!e.client && e.client === cname;
      };
      const rows = list.filter(e => {
        const t = A.toMs(e.ts);
        return t != null && t >= from && t < to && (!ctx.scope.type || e.type === ctx.scope.type) && inClient(e);
      }).map(e => {
        const t = e.target || {};
        const actor = e.actor || {};
        return { when: A.toMs(e.ts), event: A.activityWords(e),
          target: t.label || "", _id: t.type === "host" && agentsById.has(t.id) ? t.id : null,
          client: e.client || (t.type === "client" ? t.label || "" : ""),
          by: actor.type === "admin" ? `Admin: ${actor.id || ""}` : actor.type === "agent" ? "Agent" : (actor.type || "") };
      });
      const agentN = rows.filter(x => x.by === "Agent").length;
      const oldest = list.length ? A.toMs(list[list.length - 1].ts) : null;
      const limitNote = list.length >= A.ACTIVITY_LIMIT
        ? `Watchtower loads the most recent ${A.ACTIVITY_LIMIT} events. The oldest loaded event is from ${stamp(oldest)}, so anything earlier is not in this report.`
        : `All ${plural(list.length, "event")} in the log ${list.length === 1 ? "is" : "are"} loaded.`;
      return {
        summary: rows.length ? `${plural(rows.length, "event")} in this range: ${agentN} from agents, ${rows.length - agentN} from admins.` : "No events in this range.",
        sections: [{ id: "list", title: "Events, newest first", rows, note: limitNote, unit: "event",
          columns: [{ key: "when", label: "When", type: "time" }, { key: "event", label: "Event" },
            { key: "target", label: "Endpoint or client", role: "host", html: r => r._id ? `<button type="button" class="rp-host" data-rp-pc="${esc(r._id)}">${esc(r.target)}</button>` : (r.target ? esc(r.target) : A.NO_VALUE) },
            { key: "client", label: "Client" }, { key: "by", label: "By" }],
          empty: { text: "No events in this range. Pick a longer range or another type." } }],
        equiv: null,
      };
    } },
];
function byId(id) { return REPORTS.find(r => r.id === id) || REPORTS[0]; }
const GROUP_ORDER = ["Fleet health", "Agent", "Backup", "Security", "Hardware", "Software", "Clients", "Activity"];

// ---------- hash (ids only, never names) ----------
// #rp=<report>&rc=<client key>&rr=1&ra=<range>&rt=<type>&rf=<date>&ru=<date>
// The keys never clash with the Endpoints filter keys (st, na, cl ...).
function readHash() {
  const p = new URLSearchParams(String(location.hash || "").replace(/^#/, ""));
  if (!p.get("rp")) return false;
  S.id = REPORTS.some(r => r.id === p.get("rp")) ? p.get("rp") : REPORTS[0].id;
  S.client = p.get("rc") || "";
  S.retired = p.get("rr") === "1";
  S.range = ["24h", "7d", "30d", "custom"].includes(p.get("ra")) ? p.get("ra") : "7d";
  S.type = p.get("rt") || "";
  S.from = /^\d{4}-\d{2}-\d{2}$/.test(p.get("rf") || "") ? p.get("rf") : "";
  S.to = /^\d{4}-\d{2}-\d{2}$/.test(p.get("ru") || "") ? p.get("ru") : "";
  S.dsrv = p.get("rs") !== "0";
  S.dprod = /^[a-z0-9-]{1,40}$/.test(p.get("rd") || "") ? p.get("rd") : "";
  return true;
}
function hashFor() {
  const parts = [`rp=${encodeURIComponent(S.id)}`];
  if (S.client) parts.push(`rc=${encodeURIComponent(S.client)}`);
  if (S.retired) parts.push("rr=1");
  if (S.id === "activity") {
    if (S.range !== "7d") parts.push(`ra=${S.range}`);
    if (S.type) parts.push(`rt=${encodeURIComponent(S.type)}`);
    if (S.range === "custom" && S.from) parts.push(`rf=${S.from}`);
    if (S.range === "custom" && S.to) parts.push(`ru=${S.to}`);
  }
  if (S.id === "dental") {
    if (!S.dsrv) parts.push("rs=0");
    if (S.dprod) parts.push(`rd=${encodeURIComponent(S.dprod)}`);
  }
  return parts.join("&");
}
function writeHash() {
  if (A.wallOn()) return;
  const u = new URL(location.href);
  u.hash = hashFor();
  if (u.href !== location.href) { try { history.replaceState(history.state, "", u.href); } catch {} }
}

// ---------- building ----------
export function build(id = S.id, scope = S) {
  const rep = byId(id);
  const sc = { ...scope, client: scope.client || "", retired: rep.retired ? !!scope.retired : false };
  const ctx = { agents: scoped(sc), scope: sc, now: Date.now(), clientName: clientNameFor };
  // No endpoints at all in scope: say so plainly instead of good news.
  const none = rep.sources.includes("agents") && !ctx.agents.length && !(rep.id === "client" && !sc.client);
  const out = none ? {
    summary: sc.client ? "This client has no endpoints in this scope." : "No endpoints are reporting yet.",
    sections: [{ id: "none", title: "Endpoints", kind: "text", text: "",
      empty: { text: sc.client ? "Install the agent with this client's install token, or include retired endpoints." : "Create a client on the Clients tab and run the installer on an endpoint. Reports fill in after the first check-in." } }],
    equiv: null,
  } : rep.build(ctx);
  out.report = rep;
  out.scope = sc;
  out.now = ctx.now;
  out.agentsInScope = ctx.agents;
  for (const sec of out.sections) sec._sorted = sortRows(rep, sec);
  return out;
}
function sortKeyFor(rep, sec) { return `rp-${rep.id}-${sec.id}`; }
function colValue(col, row, key) {
  const c = col && col.key === key ? col : null;
  if (c && c.sortKey) return row[c.sortKey];
  return row[key];
}
function sortRows(rep, sec) {
  if (!sec.rows || sec.kind === "bars" || sec.kind === "text") return sec.rows || [];
  const key = sortKeyFor(rep, sec);
  const st = A.state.sort[key] || (A.state.sort[key] = { key: null, dir: "asc" });
  return A.applySort(sec.rows, st, (r, k) => colValue(sec.columns.find(c => c.key === k), r, k));
}
function cellText(col, row) {
  if (col.text) return col.text(row);
  const v = row[col.key];
  if (v == null || v === "") return "";
  if (col.type === "time") return stamp(v);
  return String(v);
}
function scopeText(out) {
  const parts = [`Client: ${clientNameFor(out.scope.client)}`];
  if (out.report.retired) parts.push(out.scope.retired ? "Retired endpoints included" : "Retired endpoints left out");
  if (out.report.id === "activity") {
    const r = { "24h": "Last 24 hours", "7d": "Last 7 days", "30d": "Last 30 days" }[out.scope.range]
      || `From ${out.scope.from || "the start"} to ${out.scope.to || "today"}`;
    parts.push(r);
    if (out.scope.type) parts.push(`Type: ${A.activityWords({ type: out.scope.type })}`);
  }
  if (out.report.id === "dental") {
    parts.push(out.scope.dsrv ? "Endpoint list: servers only" : "Endpoint list: servers and workstations");
    if (out.scope.dprod) parts.push(`Product: ${(A.DENTAL_BY_ID.get(out.scope.dprod) || {}).product || out.scope.dprod}`);
    if (out.scope.dcat) parts.push(`Category: ${out.scope.dcat}`);
    if (out.scope.dwarr) parts.push(`Warranty: ${(WARR_FILTERS.find(([v]) => v === out.scope.dwarr) || [, ""])[1]}`);
    if (String(out.scope.dq || "").trim()) parts.push(`Search: ${String(out.scope.dq).trim()}`);
  }
  return parts.join(". ") + ".";
}
function asOfText(out) {
  if (out.report.id === "activity") {
    const t = (A.state.activity || []).map(e => A.toMs(e.ts)).filter(v => v != null);
    return `As of ${stamp(out.now)}. Newest event ${t.length ? A.fmtAge(Math.max(...t)) : "none loaded"}.`;
  }
  const t = out.agentsInScope.map(lastMs).filter(v => v != null);
  return `As of ${stamp(out.now)}. Newest check-in ${t.length ? A.fmtAge(Math.max(...t)) : "none yet"}; each endpoint's data is from its own last check-in.`;
}

// ---------- exports ----------
function exportTables(out) {
  const blocks = [];
  for (const sec of out.sections) {
    if (sec.kind === "text") { blocks.push({ title: sec.title, header: null, rows: [[sec.text || sec.empty.text]] }); continue; }
    const rows = sec._sorted || [];
    const cols = sec.columns;
    blocks.push({ title: sec.title, cols, header: cols.map(c => c.label), raw: rows,
      rows: rows.length ? rows.map(r => cols.map(c => cellText(c, r))) : [[sec.empty.text]], note: sec.note || "" });
  }
  return blocks;
}
function fileName(out, ext) {
  const client = out.scope.client ? A.slugKey(clientNameFor(out.scope.client)) : "all";
  return `watchtower-${out.report.id}-${client}-${day(out.now)}.${ext}`;
}
export function buildCsv(out = _out) {
  const lines = [["Report", out.report.title], ["Scope", scopeText(out)], ["As of", stamp(out.now)], ["Summary", out.summary], []];
  for (const b of exportTables(out)) {
    lines.push([b.title]);
    if (b.header) lines.push(b.header);
    for (const r of b.rows) lines.push(r);
    if (b.note) lines.push([b.note]);
    lines.push([]);
  }
  return A.rowsToCsv(lines);
}
export function buildAoa(out = _out) {
  const aoa = [["Report", out.report.title], ["Scope", scopeText(out)], ["As of", new Date(out.now)], ["Summary", out.summary], []];
  for (const b of exportTables(out)) {
    aoa.push([b.title]);
    if (b.header) {
      aoa.push(b.header);
      if (b.raw && b.raw.length) {
        for (const r of b.raw) aoa.push(b.cols.map(c => {
          if (c.type === "time" && !c.text) { const v = r[c.key]; return v != null ? new Date(v) : ""; }
          if (c.type === "num" && !c.text) { const v = r[c.key]; return v == null || v === "" ? "" : Number(v); }
          return cellText(c, r);
        }));
      } else aoa.push([b.rows[0][0]]);
    } else aoa.push(b.rows[0]);
    if (b.note) aoa.push([b.note]);
    aoa.push([]);
  }
  return aoa;
}
async function doCsv() {
  A.downloadBlob("﻿" + buildCsv(_out), fileName(_out, "csv"), "text/csv;charset=utf-8");
  A.toast(`Saved ${fileName(_out, "csv")}`);
}
async function doXlsx(btn) {
  await A.withBusy(btn, "Building", async () => {
    try {
      await A.loadXlsx();
      const XLSX = window.XLSX;
      const ws = XLSX.utils.aoa_to_sheet(buildAoa(_out), { cellDates: true, dateNF: "yyyy-mm-dd hh:mm" });
      ws["!cols"] = Array.from({ length: 10 }, (_, i) => ({ wch: i === 0 ? 30 : 20 }));
      const wb = XLSX.utils.book_new();
      XLSX.utils.book_append_sheet(wb, ws, _out.report.title.slice(0, 31));
      XLSX.writeFile(wb, fileName(_out, "xlsx"));
      A.toast(`Saved ${fileName(_out, "xlsx")}`);
    } catch (e) {
      A.toast(`Could not build the Excel file. Check your connection and try again, or use CSV. (${e.message || e})`, true);
    }
  });
}

// The document behind PDF: light colours whatever the theme, the
// Umbrella Automation / Watchtower lockup, title, scope, as-of time,
// summary and the tables in the on-screen order. Self-contained so the
// PDF library sees only these styles.
export function buildPrintHtml(out = _out) {
  const wide = !!out.report.wide;
  const blocks = exportTables(out).map(b => {
    const note = b.note ? `<p class="note">${esc(b.note)}</p>` : "";
    if (!b.header) return `<h2>${esc(b.title)}</h2><p>${esc(b.rows[0][0])}</p>`;
    if (!b.raw || !b.raw.length) return `<h2>${esc(b.title)}</h2><p class="empty">${esc(b.rows[0][0])}</p>${note}`;
    return `<h2>${esc(b.title)}</h2><table><thead><tr>${b.header.map(h => `<th>${esc(h)}</th>`).join("")}</tr></thead>
      <tbody>${b.rows.map(r => `<tr>${r.map(c => `<td>${esc(c)}</td>`).join("")}</tr>`).join("")}</tbody></table>${note}`;
  }).join("");
  return `<!DOCTYPE html><html><head><meta charset="utf-8"><title>${esc(out.report.title)}</title><style>
  html, body { margin: 0; background: #ffffff; color: #1a1f2b; }
  body { font-family: system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; font-size: ${wide ? 10 : 11}px; line-height: 1.45; }
  .doc { width: ${wide ? 1000 : 720}px; padding: 24px 28px; box-sizing: border-box; }
  .lockup { font-size: 13px; font-weight: 700; color: #0a6b6b; text-align: left; margin: 0 0 14px; }
  .lockup span { color: #475063; font-weight: 600; }
  h1 { font-size: 20px; margin: 0 0 4px; }
  .meta { color: #475063; margin: 0 0 2px; }
  .summary { font-size: 13px; font-weight: 600; margin: 12px 0 6px; }
  h2 { font-size: 13px; margin: 18px 0 6px; }
  table { width: 100%; border-collapse: collapse; table-layout: auto; }
  th { text-align: left; background: #f1f3f7; color: #475063; font-size: ${wide ? 9 : 10}px; text-transform: uppercase; letter-spacing: 0.04em; padding: 5px 6px; border-bottom: 1px solid #c9cfdb; }
  td { padding: 5px 6px; border-bottom: 1px solid #e3e6ec; vertical-align: top; overflow-wrap: anywhere; }
  tr { page-break-inside: avoid; break-inside: avoid; }
  .note, .empty { color: #475063; }
  </style></head><body><div class="doc">
  <p class="lockup">Umbrella Automation <span>/ Watchtower</span></p>
  <h1>${esc(out.report.title)}</h1>
  <p class="meta">${esc(scopeText(out))}</p>
  <p class="meta">${esc(asOfText(out))}</p>
  <p class="summary">${esc(out.summary)}</p>
  ${blocks}
  </div></body></html>`;
}
async function doPdf(btn) {
  await A.withBusy(btn, "Building PDF", async () => {
    try { await A.loadHtml2Pdf(); } catch { }
    if (!window.html2pdf) {
      btn.dataset.tip = "The PDF tool could not be downloaded. Use Print and choose Save as PDF instead.";
      A.toast("The PDF tool did not load. Check your connection, or use Print and choose Save as PDF.", true);
      return;
    }
    const wide = !!_out.report.wide;
    const frame = document.createElement("iframe");
    frame.setAttribute("aria-hidden", "true");
    frame.style.cssText = `position:fixed;left:-12000px;top:0;width:${wide ? 1000 : 720}px;height:2000px;border:0;background:#fff;`;
    frame.srcdoc = buildPrintHtml(_out);
    document.body.appendChild(frame);
    try {
      await new Promise(res => { frame.addEventListener("load", res, { once: true }); setTimeout(res, 1500); });
      const el = frame.contentDocument && frame.contentDocument.querySelector(".doc");
      if (!el) throw new Error("the report did not render");
      const name = fileName(_out, "pdf");
      await window.html2pdf().set({
        margin: [28, 24, 36, 24], filename: name, image: { type: "jpeg", quality: 0.95 },
        html2canvas: { scale: 2, backgroundColor: "#ffffff", logging: false },
        jsPDF: { unit: "pt", format: "letter", orientation: wide ? "landscape" : "portrait" },
        pagebreak: { mode: ["css"], avoid: "tr" },
      }).from(el).toPdf().get("pdf").then(pdf => {
        const n = pdf.internal.getNumberOfPages();
        const w = pdf.internal.pageSize.getWidth(), h = pdf.internal.pageSize.getHeight();
        for (let i = 1; i <= n; i++) {
          pdf.setPage(i);
          pdf.setFontSize(8);
          pdf.setTextColor(71, 80, 99);
          pdf.text("Confidential. Prepared by Umbrella Automation.", 24, h - 16);
          pdf.text(`Page ${i} of ${n}`, w - 24, h - 16, { align: "right" });
        }
      }).save();
      A.toast(`Saved ${name}`);
    } catch (e) {
      A.toast(`Could not build the PDF. Try again, or use Print and choose Save as PDF. (${e.message || e})`, true);
    } finally {
      frame.remove();
    }
  });
}
function doPrint() {
  const wide = !!_out.report.wide;
  let st = document.getElementById("rpPageStyle");
  if (!st) { st = document.createElement("style"); st.id = "rpPageStyle"; document.head.appendChild(st); }
  st.textContent = `@media print { @page { size: letter ${wide ? "landscape" : "portrait"}; margin: 12mm 12mm 16mm;
    @bottom-left { content: "Confidential. Prepared by Umbrella Automation."; font: 8pt sans-serif; color: #475063; }
    @bottom-right { content: "Page " counter(page) " of " counter(pages); font: 8pt sans-serif; color: #475063; } } }`;
  const done = () => { st.textContent = ""; window.removeEventListener("afterprint", done); };
  window.addEventListener("afterprint", done);
  window.print();
}

// ---------- on-demand loaders (read only) ----------
async function runPool(kind, items, limit, work) {
  const job = _job = { kind, done: 0, total: items.length, cancelled: false };
  render({});
  let i = 0;
  const next = async () => {
    while (!job.cancelled && i < items.length) {
      const it = items[i++];
      try { await work(it); } catch (e) { if (e && e.stop) { job.cancelled = true; throw e; } }
      job.done++;
      scheduleRender();
    }
  };
  try { await Promise.all(Array.from({ length: Math.min(limit, items.length) }, next)); }
  finally {
    const cancelled = job.cancelled;
    if (_job === job) _job = null;
    render({});
    if (cancelled) A.toast(`Stopped after ${job.done} of ${job.total}.`);
  }
}
async function loadCfg() {
  const behind = (_out.sections.find(s => s.id === "behind") || {}).rows || [];
  await runPool("cfg", behind.map(r => r._id), 4, async (id) => {
    try {
      const snap = await A.getDoc(A.doc(A.db, "agents", id, "config", "current"));
      const c = snap.exists() ? snap.data() : {};
      _cfg.set(id, { autoUpdate: c.autoUpdate !== false, forceUpdate: c.forceUpdate === true });
    } catch { _cfg.set(id, { error: true }); }
  }).catch(() => {});
  const errs = behind.filter(r => (_cfg.get(r._id) || {}).error).length;
  if (errs) A.toast(`Could not read the update settings of ${plural(errs, "endpoint")}. Check your connection, then select Reload update settings.`, true);
}
// tags: the Dental software report passes its own list; otherwise the
// Hardware inventory report's endpoint list.
async function loadWarranty(tags) {
  if (!tags) {
    if (_out.warrTags) tags = _out.warrTags;
    else {
      const sec = _out.sections[0];
      tags = Array.from(new Set(sec.rows.filter(r => r.tag && r.dell && !r.vm).map(r => r.tag)));
    }
  }
  if (!tags.length) return;
  _warrOff = false;
  let notConfigured = false;
  await runPool("warranty", tags, 3, async (tag) => {
    try {
      const data = await A.fetchWarranty(tag);
      if (data.notConfigured) { notConfigured = true; _warrOff = true; _warr.set(tag, { unavailable: true }); const e = new Error("not configured"); e.stop = true; throw e; }
      _warr.set(tag, data);
      if (!data.notFound) { try { sessionStorage.setItem(warrantyKey(tag), JSON.stringify(data)); } catch {} }
    } catch (e) { if (e.stop) throw e; _warr.set(tag, { error: true }); }
  }).catch(() => {});
  if (notConfigured) A.toast("The Dell warranty lookup is not set up on the Watchtower worker, so warranty dates are not available.", true);
}

// ---------- painting ----------
let _renderQueued = false;
function scheduleRender() {
  if (_renderQueued) return;
  _renderQueued = true;
  setTimeout(() => { _renderQueued = false; render({}); }, 150);
}
function navHtml() {
  const f = favs();
  const cur = S.id;
  const item = (r) => `<li><button type="button" class="rp-item" data-rp-id="${r.id}"${r.id === cur ? ' aria-current="page"' : ""}>
    <span>${esc(r.title)}</span>${f.includes(r.id) ? `<span class="rp-fav">${A.icon("star", { size: 14 })}<span class="sr-only">, starred</span></span>` : ""}</button></li>`;
  let html = "";
  if (f.length) html += `<h3 class="rp-grp" id="rpGrpFav">Starred</h3><ul aria-labelledby="rpGrpFav">${f.map(id => item(byId(id))).join("")}</ul>`;
  for (const g of GROUP_ORDER) {
    const list = REPORTS.filter(r => r.group === g && !f.includes(r.id));
    if (!list.length) continue;
    const gid = "rpGrp" + g.replace(/\W+/g, "");
    html += `<h3 class="rp-grp" id="${gid}">${esc(g)}</h3><ul aria-labelledby="${gid}">${list.map(item).join("")}</ul>`;
  }
  return html;
}
function pickHtml() {
  const f = favs();
  let html = f.length ? `<optgroup label="Starred">${f.map(id => `<option value="${id}">${esc(byId(id).title)}</option>`).join("")}</optgroup>` : "";
  for (const g of GROUP_ORDER) {
    const list = REPORTS.filter(r => r.group === g && !f.includes(r.id));
    if (list.length) html += `<optgroup label="${esc(g)}">${list.map(r => `<option value="${r.id}">${esc(r.title)}</option>`).join("")}</optgroup>`;
  }
  return html;
}
function scopeHtml(rep) {
  const opts = clientChoices().map(([k, n]) => `<option value="${esc(k)}"${k === S.client ? " selected" : ""}>${esc(n)}</option>`).join("");
  let html = `<label class="rp-field"><span>Client</span><select id="rpClient"><option value="">All clients</option>${opts}</select></label>`;
  if (rep.retired) html += `<label class="rp-check"><input type="checkbox" id="rpRetired"${S.retired ? " checked" : ""}> Include retired</label>`;
  if (rep.id === "activity") {
    const types = Array.from(new Set((A.state.activity || []).map(e => e.type).filter(Boolean)))
      .map(t => [t, A.activityWords({ type: t })]).sort((x, y) => x[1].localeCompare(y[1]));
    if (S.type && !types.some(([t]) => t === S.type)) types.unshift([S.type, A.activityWords({ type: S.type })]);
    html += `<label class="rp-field"><span>Date range</span><select id="rpRange">
      ${[["24h", "Last 24 hours"], ["7d", "Last 7 days"], ["30d", "Last 30 days"], ["custom", "Custom dates"]].map(([v, l]) => `<option value="${v}"${S.range === v ? " selected" : ""}>${l}</option>`).join("")}</select></label>`;
    if (S.range === "custom") {
      html += `<label class="rp-field"><span>From</span><input type="date" id="rpFrom" value="${esc(S.from)}"></label>
        <label class="rp-field"><span>To</span><input type="date" id="rpTo" value="${esc(S.to)}"></label>`;
    }
    html += `<label class="rp-field"><span>Type</span><select id="rpType"><option value="">All types</option>${types.map(([t, l]) => `<option value="${esc(t)}"${S.type === t ? " selected" : ""}>${esc(l)}</option>`).join("")}</select></label>`;
  }
  if (rep.id === "dental") {
    const prods = dentalProductChoices(scoped({ ...S, retired: !!S.retired }));
    if (S.dprod && !prods.some(([k]) => k === S.dprod)) prods.unshift([S.dprod, (A.DENTAL_BY_ID.get(S.dprod) || {}).product || S.dprod]);
    html += `<label class="rp-check" data-tip="Lists servers only. The Products by client table always counts servers and workstations."><input type="checkbox" id="rpDsrv"${S.dsrv ? " checked" : ""}> Servers only</label>
      <label class="rp-field"><span>Product</span><select id="rpDprod"><option value="">All products</option>${prods.map(([k, n]) => `<option value="${esc(k)}"${k === S.dprod ? " selected" : ""}>${esc(n)}</option>`).join("")}</select></label>
      <label class="rp-field"><span>Category</span><select id="rpDcat"><option value="">All categories</option>${A.DENTAL_CATEGORIES.map(c => `<option value="${esc(c)}"${c === S.dcat ? " selected" : ""}>${esc(c)}</option>`).join("")}</select></label>
      <label class="rp-field" data-tip="Dell hardware only, from Dell's warranty lookup. While dates are loading, endpoints without an answer yet are left out."><span>Warranty</span><select id="rpDwarr">${WARR_FILTERS.map(([v, l]) => `<option value="${v}"${S.dwarr === v ? " selected" : ""}>${esc(l)}</option>`).join("")}</select></label>
      <label class="rp-field rp-search"><span>Search</span><input type="search" id="rpDq" value="${esc(S.dq)}" placeholder="Endpoint, product or version" autocomplete="off"></label>`;
  }
  return html;
}
function tableHtml(rep, sec) {
  const key = sortKeyFor(rep, sec);
  const rows = sec._sorted;
  const head = sec.columns.map(c => `<th scope="col" data-sort="${esc(c.key)}"${c.tip ? ` data-col-tip="${esc(c.tip)}"` : ""}${c.type === "num" ? ' class="num"' : ""}>${esc(c.label)}</th>`).join("");
  const body = rows.map(r => `<tr>${sec.columns.map(c => {
    let inner = c.html ? c.html(r) : null;
    if (inner == null) {
      const v = r[c.key];
      if (v == null || v === "") inner = A.NO_VALUE;
      else if (c.type === "time") inner = `<span class="rp-rel" title="${esc(stamp(v))}">${esc(A.fmtAge(v))}</span><span class="rp-abs">${esc(stamp(v))}</span>`;
      else inner = esc(v);
    }
    return `<td data-label="${esc(c.label)}"${c.role ? ` data-card="${c.role}"` : ""}${c.type === "num" ? ' class="num"' : ""}>${inner}</td>`;
  }).join("")}</tr>`).join("");
  return `<div class="rp-wrap" id="${key}Wrap">
    <div class="card-sort"><label for="${key}CardSortKey">Sort by</label><select id="${key}CardSortKey"><option value="">Default order</option></select>
      <button type="button" class="btn btn-sm" id="${key}CardSortDir" disabled>Ascending ${A.icon("arrow-up", { size: 14 })}</button></div>
    <table class="rp-table sortable" data-sort-table="${key}">
      <caption class="sr-only">${esc(sec.title)}: ${plural(rows.length, "row")}</caption>
      <thead><tr>${head}</tr></thead><tbody>${body}</tbody></table></div>`;
}
function sectionHtml(rep, sec, out) {
  const hid = `rpSec-${rep.id}-${sec.id}`;
  let inner;
  if (sec.kind === "text") {
    inner = sec.text ? `<p class="rp-text">${esc(sec.text)}</p>` : `<p class="rp-empty">${esc(sec.empty.text)}</p>`;
  } else if (!sec.rows.length) {
    inner = sec.empty.good
      ? `<p class="rp-empty rp-good">${A.icon("circle-check", { size: 18 })}<span>${esc(sec.empty.text)}</span></p>`
      : `<p class="rp-empty">${esc(sec.empty.text)}</p>`;
  } else if (sec.kind === "bars") {
    const said = sec.rows.map(r => `${r.label} on ${plural(r.n, "endpoint")}`).join(", ");
    inner = `<div class="rp-bars" aria-hidden="true">${A.statBars(sec.rows.map(r => ({ label: r.label, count: r.n })), sec.total, 50)}</div>
      <p class="sr-only">Versions in use: ${esc(said)}.</p>`;
  } else inner = tableHtml(rep, sec);
  const count = sec.kind === "bars" || sec.kind === "text" || !sec.rows.length ? "" : `<span class="rp-count">${plural(sec.rows.length, sec.unit || "endpoint")}</span>`;
  const link = sec.equiv && sec.rows.length ? `<button type="button" class="btn btn-sm rp-tools" data-rp-act="open-sec" data-rp-sec="${esc(sec.id)}">${A.icon("external-link", { size: 14 })} Open in Endpoints</button>` : "";
  return `<section class="rp-sec" aria-labelledby="${hid}">
    <div class="rp-sec-head"><h3 id="${hid}">${esc(sec.title)}</h3>${count}<span class="rp-tools">${sec.tools || ""}</span>${link}</div>
    ${inner}${sec.note ? `<p class="rp-note">${esc(sec.note)}</p>` : ""}</section>`;
}
function equivPlain(sel, out) {
  const plain = { ...sel };
  if (out.scope.client) plain.cl = [out.scope.client];
  if (!out.scope.retired) plain.lc = ["active"];
  return plain;
}

export function render(opts = {}) {
  const body = document.getElementById("rpBody");
  if (!body || !A) return;
  if (opts.open) {
    if (!readHash()) {
      const last = A.lsGet(A.lsKey(LS_LAST));
      if (last && REPORTS.some(r => r.id === last) && last !== S.id) S.id = last;
      if (!S.id) S.id = (favs()[0]) || REPORTS[0].id;
    }
    A.lsSet(A.lsKey(LS_LAST), S.id);
    writeHash();
  }
  const rep = byId(S.id);
  const nav = document.getElementById("rpNavList");
  if (nav) { const h = navHtml(); if (nav._html !== h) { nav._html = h; const keep = A.keepFocusAcross(nav); nav.innerHTML = h; keep(); } }
  const pick = document.getElementById("rpPick");
  if (pick) { const h = pickHtml(); if (pick._html !== h) { pick._html = h; pick.innerHTML = h; } pick.value = rep.id; }

  const vs = A.srcViewState(rep.sources);
  const ready = vs.kind === "ready" || vs.kind === "stale";
  let out = null;
  if (ready) {
    try { out = build(rep.id, S); } catch (e) { console.error("[reports]", rep.id, e); out = null; }
  }
  _out = out;
  const isFav = favs().includes(rep.id);
  const dis = out ? "" : " disabled";
  const equiv = out && out.equiv ? out.equiv : null;
  const stateHtml = vs.kind === "loading" ? A.srcLoadingHtml("the report data", vs.slow)
    : vs.kind === "error" ? A.srcErrorHtml(vs, vs.src.label || "the report data")
    : vs.kind === "stale" ? A.srcStaleHtml(vs)
    : (ready && !out ? `<div class="src-state src-error" role="alert"><h3>Could not build this report</h3><p>Something in the data did not fit. Reload the page; if it keeps happening, tell the Watchtower maintainer which report and client.</p></div>` : "");
  const html = `<div id="rpDoc" class="rp-doc">
    <p class="rp-print-only rp-lockup">Umbrella Automation <span>/ Watchtower</span></p>
    <div class="rp-head">
      <div class="rp-titles">
        <h2 id="rpTitle" tabindex="-1">${esc(rep.title)}</h2>
        <button type="button" class="rp-star" id="rpStar" aria-pressed="${isFav}" aria-label="Star this report" data-tip="${isFav ? "Starred: listed at the top. Select to unstar." : "Star this report to list it at the top."}">${A.icon("star", { size: 18 })}</button>
      </div>
      <div class="rp-actions" role="group" aria-label="Print and export">
        ${rep.id === "client" && S.client && (A.state.clients || []).some(c => c.id === S.client) ? `<button type="button" class="btn btn-sm" id="rpDocPack" data-tip="Makes this client's documentation pack: endpoints, Hyper-V, backups, security, hardware, network, open problems and notes, with a client-safe option.">${A.icon("file-text", { size: 14 })} Documentation pack</button>` : ""}
        <button type="button" class="btn btn-sm" id="rpPrint"${dis} data-tip="Prints the report in light colours with the Umbrella Automation header.">${A.icon("printer", { size: 14 })} Print</button>
        <button type="button" class="btn btn-sm" id="rpPdf"${dis} data-tip="Saves the report as a PDF file.">PDF</button>
        <button type="button" class="btn btn-sm" id="rpXlsx"${dis} data-tip="Saves the rows on screen, in this order, as an Excel workbook.">Excel</button>
        <button type="button" class="btn btn-sm" id="rpCsv"${dis} data-tip="Saves the rows on screen, in this order, as a CSV file.">CSV</button>
        <button type="button" class="btn btn-sm" id="rpOpen"${out && equiv ? "" : " disabled"} data-tip="${!out ? "Available when the report has loaded." : !equiv ? "The Endpoints tab has no filter for this report." : esc(out.equivNote || "Opens the Endpoints tab with the same endpoints filtered.")}">${A.icon("external-link", { size: 14 })} Open in Endpoints</button>
      </div>
    </div>
    <p class="rp-desc">${esc(rep.desc)}</p>
    <div class="rp-scope" role="group" aria-label="Scope">${scopeHtml(rep)}</div>
    ${out ? `<p class="rp-print-only rp-meta">${esc(scopeText(out))}</p><p class="rp-asof">${esc(asOfText(out))}</p>` : ""}
    <div class="src-slot" ${stateHtml ? "" : "hidden"}>${stateHtml}</div>
    ${out ? `<p class="rp-summary">${esc(out.summary)}</p>
      ${out.sections.map(s => sectionHtml(rep, s, out)).join("")}
      <p class="rp-print-only rp-foot">Confidential. Prepared by Umbrella Automation.</p>` : ""}
  </div>`;
  if (body._html !== html) {
    const keep = A.keepFocusAcross(body);
    for (const el of _observed) A.unobserve(el);
    _observed = [];
    body._html = html;
    body.innerHTML = html;
    keep();
    // The search box is rebuilt with the report: put the caret back at
    // the end so typing carries on.
    const ae = document.activeElement;
    if (ae && ae.id === "rpDq") { const n = ae.value.length; try { ae.setSelectionRange(n, n); } catch {} }
    if (out) {
      for (const sec of out.sections) {
        const key = sortKeyFor(rep, sec);
        const sel = `table[data-sort-table="${key}"]`;
        if (!document.querySelector(sel)) continue;
        A.wireSortableHeaders(sel, key, () => render({}));
        A.wireCardSort(key, () => render({}));
        const wrap = document.getElementById(`${key}Wrap`);
        if (wrap) { A.observe(wrap); _observed.push(wrap); A.fitOrStack(wrap); }
      }
    }
  }
  // Sort cues every time: a sort that keeps the same row order leaves
  // the markup unchanged, but the header still has to show it.
  if (out) {
    for (const sec of out.sections) {
      const key = sortKeyFor(rep, sec);
      const sel = `table[data-sort-table="${key}"]`;
      if (!document.querySelector(sel)) continue;
      A.paintSortHeaders(sel, A.state.sort[key]);
      A.paintCardSort(key, sec.columns.map(c => [c.key, c.label]));
    }
  }
  // Polite read-out of the summary when the report or scope changes, not
  // on every live data update.
  const live = document.getElementById("rpLive");
  const say = out ? `${rep.title}. ${out.summary}` : "";
  const sig = `${hashFor()}|${say}`;
  if (live && opts.announce && sig !== _announce) { _announce = sig; live.textContent = say; }
  if (opts.focus) { const h = document.getElementById("rpTitle"); if (h) h.focus({ preventScroll: false }); }
  autoWarranty(out);
}

function select(id, focus) {
  if (!REPORTS.some(r => r.id === id)) return;
  S.id = id;
  A.lsSet(A.lsKey(LS_LAST), id);
  writeHash();
  render({ focus, announce: true });
}
function setScope(patch) {
  Object.assign(S, patch);
  writeHash();
  render({ announce: true });
}

export function init(api) {
  A = api;
  const nav = document.getElementById("rpNavList");
  nav.addEventListener("click", e => { const b = e.target.closest("[data-rp-id]"); if (b) select(b.dataset.rpId, true); });
  document.getElementById("rpPick").addEventListener("change", e => select(e.target.value, true));
  const body = document.getElementById("rpBody");
  body.addEventListener("change", e => {
    const t = e.target;
    if (t.id === "rpClient") setScope({ client: t.value });
    else if (t.id === "rpRetired") setScope({ retired: t.checked });
    else if (t.id === "rpRange") setScope({ range: t.value });
    else if (t.id === "rpType") setScope({ type: t.value });
    else if (t.id === "rpFrom") setScope({ from: t.value });
    else if (t.id === "rpTo") setScope({ to: t.value });
    else if (t.id === "rpDsrv") setScope({ dsrv: t.checked });
    else if (t.id === "rpDprod") setScope({ dprod: t.value });
    else if (t.id === "rpDcat") setScope({ dcat: t.value });
    else if (t.id === "rpDwarr") setScope({ dwarr: WARR_FILTERS.some(([v]) => v === t.value) ? t.value : "" });
  });
  // Dental software search: filter as the user types, a moment after the
  // last key, without announcing every keystroke.
  body.addEventListener("input", e => {
    if (e.target.id !== "rpDq") return;
    const v = e.target.value;
    clearTimeout(_dqTimer);
    _dqTimer = setTimeout(() => { S.dq = v; render({}); }, 200);
  });
  body.addEventListener("click", e => {
    const t = e.target.closest("button");
    if (!t || t.disabled) return;
    if (t.dataset.rpPc) { A.openDrawer(t.dataset.rpPc); return; }
    if (t.id === "rpDocPack") { openDocPack(S.client); return; }
    if (t.id === "rpStar") {
      const f = favs();
      const next = f.includes(S.id) ? f.filter(x => x !== S.id) : [...f, S.id];
      A.lsSet(A.lsKey(LS_FAV), JSON.stringify(next));
      render({});
      A.toast(next.includes(S.id) ? "Starred. The report is listed at the top." : "Unstarred.");
      return;
    }
    if (!_out) return;
    if (t.id === "rpPrint") doPrint();
    else if (t.id === "rpPdf") doPdf(t);
    else if (t.id === "rpXlsx") doXlsx(t);
    else if (t.id === "rpCsv") doCsv();
    else if (t.id === "rpOpen" && _out.equiv) A.openEndpointsWith(equivPlain(_out.equiv, _out));
    else if (t.dataset.rpAct === "open-sec") {
      const sec = _out.sections.find(s => s.id === t.dataset.rpSec);
      if (sec && sec.equiv) A.openEndpointsWith(equivPlain(sec.equiv, _out));
    }
    else if (t.dataset.rpAct === "load-cfg" && !_job) loadCfg();
    else if (t.dataset.rpAct === "load-warranty" && !_job) loadWarranty();
    else if (t.dataset.rpAct === "cancel" && _job) _job.cancelled = true;
  });
}

// ======================================================================
// Client documentation pack (v0.14.189)
// ======================================================================
// One document per client that a technician can hand to a colleague or
// keep on file: what the client has, where it is and how it is
// protected. Opened from the Clients tab (Documentation pack on a
// client's row) and from the Client summary report. One options dialog,
// then Preview (an in-app print-styled page), Print or Save as PDF.
//
// Data: everything comes from what the dashboard already holds (the
// endpoint list, the client document, the session's warranty cache),
// except notes. Notes live per endpoint (config/current.notes and the
// notes subcollection), so a full copy with the Notes section reads them
// when the pack is generated: per endpoint one config read and one notes
// query (newest 50), four endpoints at a time, with a progress line and
// a plain message for each endpoint that fails. A client-safe copy, or
// a pack without Notes, reads nothing.
//
// Secrets: sections only read named fields (an allow-list per section),
// and every value that reaches the document passes through packClean():
// install tokens, SentinelOne site tokens and webhook addresses known to
// the dashboard are replaced by "[removed]", as is anything shaped like
// a webhook URL, a credential in a query string or a long opaque token.
// A client-safe copy also drops the columns marked `sensitive` and
// strips IPv4 and MAC addresses, service tags, serial numbers and local
// administrator names from any text.
const PACK_SECTIONS = [
  ["contacts", "Contacts and links"],
  ["endpoints", "Endpoint list"],
  ["hyperv", "Hyper-V map"],
  ["backups", "Backups"],
  ["security", "Security and remote access"],
  ["hardware", "Hardware and warranty"],
  ["network", "Network"],
  ["problems", "Open problems"],
  ["notes", "Notes"],
];
const PACK_SAFE_TEXT = "Leaves out IP addresses, MAC addresses, service tags, serial numbers, usernames of local administrators and internal notes.";
const PACK_NEVER_TEXT = "Never included: passwords, install tokens, SentinelOne tokens and webhook addresses.";
const DP = { client: "", safe: false, paper: "letter", off: new Set() };
const REMOVED = "[removed]";
const RE_HOOK_URL = /\bhttps?:\/\/[^\s"'<>]*hook[^\s"'<>]*/gi;
const RE_CRED_PARAM = /([?&#](?:token|key|apikey|api_key|access_token|secret|sig|signature|password|pwd|auth|code)=)[^&\s"'<>]+/gi;
const RE_OPAQUE = /\b(?=[A-Za-z0-9+/=_]*\d)(?=[A-Za-z0-9+/=_]*[A-Za-z])[A-Za-z0-9+/=_]{32,}/g;
const RE_IPV4 = /\b(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\b/g;
const RE_MAC = /\b[0-9A-F]{2}(?:[:-][0-9A-F]{2}){5}\b/gi;

// Known secret values, read from the dashboard's own state, so they can
// be removed wherever they turn up (a note that quotes a token, say).
function packSecrets(cfgs) {
  const out = new Set();
  const add = (v) => { if (typeof v === "string" && v.trim().length >= 8) out.add(v.trim()); };
  for (const c of A.state.clients || []) add(c.sentinelOneToken);
  for (const t of A.state.tokens || []) { add(t.hash); if (t.hash) add(String(t.hash).slice(0, 12)); }
  add(A.state.globalWebhookUrl);
  for (const c of cfgs.values()) {
    if (!c || typeof c !== "object") continue;
    for (const [k, v] of Object.entries(c)) if (/token|secret|key|password|webhook/i.test(k)) add(v);
  }
  return out;
}
// Values a client-safe copy must not show, for this client's endpoints.
function packSafeSecrets(agents) {
  const out = new Set();
  const add = (v, min = 4) => { if (typeof v === "string" && v.trim().length >= min) out.add(v.trim()); };
  for (const a of agents) {
    add(a.internalIp, 7); add(a.externalIp, 7);
    const r = a.report || {};
    const s = r.system || {};
    add(s.serviceTag);
    for (const n of (r.network && r.network.nics) || []) { add(n.mac); for (const ip of n.ipv4 || []) add(ip, 7); }
    for (const d of (r.storage && r.storage.drives) || []) add(d.serial);
    for (const d of (r.omsa && r.omsa.physicalDisks) || []) add(d.serial);
    for (const d of (r.usb && r.usb.devices) || []) add(d.serial);
    for (const m of (r.localAdmins && r.localAdmins.members) || []) if (m && /[\\@]/.test(m.name || "")) add(m.name);
  }
  return out;
}
// The one gate every pack value passes through.
function packClean(P, v) {
  if (v == null) return "";
  let s = String(v);
  for (const x of P.secrets) if (s.includes(x)) s = s.split(x).join(REMOVED);
  s = s.replace(RE_HOOK_URL, REMOVED).replace(RE_CRED_PARAM, `$1${REMOVED}`).replace(RE_OPAQUE, REMOVED);
  if (P.safe) {
    for (const x of P.safeSecrets) if (s.includes(x)) s = s.split(x).join(REMOVED);
    s = s.replace(RE_IPV4, REMOVED).replace(RE_MAC, REMOVED);
  }
  return s;
}

function packAgents(clientId) {
  return (A.state.agents || []).filter(a => a.decommissioned !== true && A.clientKey(a) === clientId)
    .sort((x, y) => hostOf(x).localeCompare(hostOf(y), undefined, { numeric: true, sensitivity: "base" }));
}
function packClient(clientId) {
  return (A.state.clients || []).find(c => c.id === clientId) || null;
}
function reportedLine(agents) {
  const t = agents.map(lastMs).filter(v => v != null);
  if (!agents.length) return "";
  if (!t.length) return "No endpoint at this client has reported yet.";
  const lo = Math.min(...t), hi = Math.max(...t);
  const never = agents.length - t.length;
  return (lo === hi ? `From each endpoint's last report: ${stamp(hi)}.` : `From each endpoint's last report: newest ${stamp(hi)}, oldest ${stamp(lo)}.`)
    + (never ? ` ${plural(never, "endpoint")} never checked in.` : "");
}
function roleText(a) {
  const ty = of("ty", a)[0], rl = of("rl", a)[0];
  const t = { hyp: "Hyper-V host", vm: "Virtual machine", phy: "Physical" }[ty] || "Type not reported";
  return t + (rl === "srv" ? ", server" : rl === "ws" ? ", workstation" : "");
}
function yearsText(days) {
  if (days == null || !Number.isFinite(days)) return "";
  return days >= 365.25 ? `${Math.round(days / 365.25 * 10) / 10} years` : `${Math.round(days)} days`;
}
// Newest backup run from whichever tool reports one: { result, at }.
function backupRun(a) {
  const r = a.report || {};
  if (r.wsb && r.wsb.installed && (r.wsb.lastBackupTime || r.wsb.lastBackupResult)) {
    return { result: r.wsb.lastBackupResult || "", at: A.toMs(r.wsb.lastBackupTime) };
  }
  if (r.veeam && r.veeam.installed) {
    const sess = [];
    for (const p of r.veeam.products || []) {
      for (const s of p.recentSessions || []) sess.push(s);
      if (p.lastJob && p.lastJob.endTime) sess.push(p.lastJob);
    }
    const done = sess.filter(s => s.endTime).sort((x, y) => (A.toMs(y.endTime) || 0) - (A.toMs(x.endTime) || 0));
    if (done.length) return { result: done[0].result || "", at: A.toMs(done[0].endTime) };
  }
  for (const k of ["carbonite", "ibackup"]) {
    const p = r[k];
    if (p && p.installed && (p.lastBackupResult || p.lastBackupAt)) return { result: p.lastBackupResult || "", at: A.toMs(p.lastBackupAt) };
  }
  return { result: "", at: null };
}
function backupTargets(a) {
  const r = a.report || {};
  const out = [];
  if (r.wsb && r.wsb.installed) for (const t of r.wsb.targets || []) out.push(t.label || t.path || "");
  if (r.veeam && r.veeam.installed) {
    for (const p of r.veeam.products || []) {
      for (const j of p.jobs || []) if (j.name) out.push(`${j.name}${j.destination ? ` (${j.destination})` : ""}`);
      const names = Array.from(new Set((p.recentSessions || []).map(s => s.jobName).filter(Boolean)));
      for (const n of names) out.push(n);
    }
  }
  return Array.from(new Set(out.filter(Boolean))).join("\n");
}
function disksText(a) {
  const r = a.report || {};
  const out = [];
  for (const v of (r.omsa && r.omsa.installed && r.omsa.virtualDisks) || []) {
    out.push(`${v.layout || "Virtual disk"} ${v.size || ""}${v.state ? ` (${v.state})` : ""}`.replace(/\s+/g, " ").trim());
  }
  for (const d of (r.storage && r.storage.drives) || []) {
    const size = A.fmtSize(Number(d.sizeGB) * 1024);
    out.push(`${d.model || "Drive"}${size ? `, ${size}` : ""}${d.interfaceType === "USB" ? " (USB)" : ""}`);
  }
  return out.join("\n");
}
function warrantyEnd(a) {
  const s = (a.report && a.report.system) || {};
  if (s.isVirtual) return "Not applicable";
  const tag = s.serviceTag || "";
  if (!tag || !A.isDellHost(s.manufacturer)) return "Not recorded";
  readWarrantyCache(tag);
  const w = _warr.get(tag);
  if (!w || w.error || w.unavailable || w.notFound || !w.endDate) return "Not recorded";
  const end = String(w.endDate).slice(0, 10);
  return w.status === "expired" ? `${end} (expired)` : end;
}
function wuText(a) {
  const wu = a.report && a.report.windowsUpdates;
  if (!wu) return "Not reported";
  if (wu._error && typeof wu.pendingCount !== "number") return "Could not check";
  const n = typeof wu.pendingCount === "number" ? wu.pendingCount : null;
  const crit = (wu.severityBreakdown && wu.severityBreakdown.Critical) || 0;
  const parts = [n == null ? "Count not reported" : `${n} pending`];
  if (crit) parts.push(`${crit} critical`);
  if (wu.rebootRequired === true) parts.push("reboot pending");
  return parts.join(", ");
}
function idracText(a) {
  const d = a.report && a.report.idrac;
  if (!d || !d.installed) return "Not installed";
  return `Installed, service ${d.serviceState || "state unknown"}`;
}
function adminNames(a) {
  const la = a.report && a.report.localAdmins;
  if (!la || la._error || !Array.isArray(la.members)) return "Not reported";
  return la.members.map(m => m && m.name).filter(Boolean).join("\n") || "None listed";
}

// One-shot read through a listener (the dashboard reads Firestore with
// onSnapshot everywhere): resolves with the first snapshot, then detaches.
function readOnce(q, ms = 20000) {
  return new Promise((resolve, reject) => {
    let un = null, done = false;
    const t = setTimeout(() => { if (!done) { done = true; if (un) un(); reject(new Error(`no answer after ${ms / 1000} seconds`)); } }, ms);
    un = A.onSnapshot(q, snap => {
      if (done) return;
      done = true; clearTimeout(t);
      setTimeout(() => { if (un) un(); }, 0);
      resolve(snap);
    }, err => { if (done) return; done = true; clearTimeout(t); reject(err); });
  });
}
function withTimeout(p, ms = 20000) {
  return Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error(`no answer after ${ms / 1000} seconds`)), ms))]);
}
// Reads the per-endpoint notes for a full copy. Returns
// { cfg: Map, notes: Map, fails: [{ host, reason }], reads }.
async function loadPackNotes(agents, onProgress) {
  const cfg = new Map(), notes = new Map(), fails = [];
  let i = 0, done = 0, reads = 0;
  const next = async () => {
    while (i < agents.length) {
      const a = agents[i++];
      const why = [];
      try {
        const s = await withTimeout(A.getDoc(A.doc(A.db, "agents", a.id, "config", "current")));
        reads++;
        cfg.set(a.id, s.exists() ? s.data() : {});
      } catch (e) { why.push(`internal note: ${A.failReason(e)}`); }
      try {
        const snap = await readOnce(A.query(A.collection(A.db, "agents", a.id, "notes"), A.orderBy("createdAt", "desc"), A.limit(50)));
        reads += Math.max(1, snap.docs.length);
        notes.set(a.id, snap.docs.map(d => d.data()));
      } catch (e) { why.push(`notes: ${A.failReason(e)}`); }
      if (why.length) fails.push({ host: hostOf(a), reason: why.join("; ") });
      done++;
      if (onProgress) onProgress(done, agents.length);
    }
  };
  await Promise.all(Array.from({ length: Math.min(4, agents.length) }, next));
  return { cfg, notes, fails, reads };
}

// Builds the pack model: { client, safe, paper, now, by, sections }.
// Every string in it has been through packClean().
async function buildPack(clientId, opts, onProgress) {
  const client = packClient(clientId) || { id: clientId, name: clientNameFor(clientId) };
  const agents = packAgents(clientId);
  const safe = !!opts.safe;
  const off = opts.off || new Set();
  const want = (id) => !off.has(id);
  const needNotes = want("notes") && !safe && agents.length > 0;
  const loaded = needNotes ? await loadPackNotes(agents, onProgress) : { cfg: new Map(), notes: new Map(), fails: [], reads: 0 };
  const P = { safe, secrets: packSecrets(loaded.cfg), safeSecrets: safe ? packSafeSecrets(agents) : new Set() };
  const now = Date.now();
  const ctx = { agents, scope: { client: clientId, retired: true }, now, clientName: clientNameFor };
  const rep = reportedLine(agents);
  const noEndpoints = "This client has no endpoints yet, so there is nothing to list.";
  const user = A.state.user || {};
  const sections = [];

  // Cover counts reuse the Client summary's type and status table.
  const types = CLIENT_SECTIONS[0](ctx);
  const usedCols = types.columns.filter(c => c.key === "type" || c.key === "total" || types.rows.some(r => r[c.key] > 0));
  const cover = {
    id: "cover", kind: "cover",
    kv: [["Generated", stamp(now)], ["Generated by", user.displayName ? `${user.displayName} (${user.email || ""})` : (user.email || "Not known")],
      ["Endpoints", agents.length ? plural(agents.length, "endpoint") : "None yet"]],
    columns: usedCols.map(c => ({ key: c.key, label: c.label, num: c.type === "num", fit: true })), rows: types.rows,
    empty: "This client has no endpoints yet.",
  };

  if (want("contacts")) {
    const d = (client.details && typeof client.details === "object") ? client.details : {};
    const kv = [["Main contact", d.contactName], ["Phone", d.phone], ["Email", d.email], ["Site address", d.address],
      ["ISP", d.isp], ["ISP account or circuit ID", d.circuitId], ["Help desk", client.helpDeskUrl]].filter(([, v]) => v);
    const links = (Array.isArray(d.links) ? d.links : []).filter(l => l && l.url).slice(0, 5).map(l => ({ label: l.label || l.url, url: l.url }));
    const upd = A.toMs(client.detailsUpdatedAt);
    sections.push({ id: "contacts", title: "Contacts and links", kind: "kv", kv, links,
      asOf: upd != null ? `Last edited ${stamp(upd)}${client.detailsUpdatedBy ? ` by ${client.detailsUpdatedBy}` : ""}.` : "",
      empty: kv.length || links.length ? "" : "No contact details recorded. Add them with Edit client details on the Clients tab." });
  }
  if (want("endpoints")) {
    sections.push({ id: "endpoints", title: "Endpoint list", asOf: rep, empty: noEndpoints,
      columns: [{ key: "host", label: "Hostname", fit: true, brk: true }, { key: "role", label: "Role", fit: true, under: "host" }, { key: "os", label: "Operating system" },
        { key: "ip", label: "IP addresses", sensitive: true, fit: true, lines: true }, { key: "ver", label: "Agent", fit: true },
        { key: "last", label: "Last check-in", fit: true }, { key: "status", label: "Status", fit: true }],
      rows: agents.map(a => {
        const lm = lastMs(a);
        return { host: hostOf(a), role: roleText(a), os: osName(a) || "Not reported",
          ip: [a.internalIp ? `Internal ${a.internalIp}` : "", a.externalIp ? `Public ${a.externalIp}` : ""].filter(Boolean).join("\n") || "Not reported",
          ver: a.agentVersion || "Not reported", last: lm != null ? stamp(lm) : "Never",
          status: A.statusOf(a).label + (a.lifecycle === "retired" ? " (retired)" : "") };
      }) });
  }
  if (want("hyperv")) {
    const hv = CLIENT_SECTIONS[1](ctx);
    sections.push({ id: "hyperv", title: "Hyper-V map", asOf: rep,
      empty: agents.length ? "No Hyper-V hosts or virtual machines at this client." : noEndpoints,
      columns: [{ key: "hostName", label: "Hyper-V host", fit: true, brk: true }, { key: "vm", label: "Virtual machine", fit: true, brk: true }, { key: "vmStatus", label: "Status", fit: true }, { key: "note", label: "Note" }],
      rows: hv.rows.map(r => ({ hostName: r.hostName, vm: r.vm || "None", vmStatus: r.vmStatus, note: r.note })) });
  }
  if (want("backups")) {
    const rows = agents.map(a => {
      const tools = backupTools(a);
      const srv = of("rl", a)[0] === "srv";
      if (!tools.length) return { host: hostOf(a), tool: "No backup detected", target: "", result: "", ok: "", age: "", health: srv ? "Server with no backup" : "", _r: srv ? 0 : 3 };
      const st = backupStatus(a);
      const run = backupRun(a);
      const last = backupLast(a);
      const f = A.backupDiskAgeFinding(a);
      return { host: hostOf(a), tool: tools.join(", "), target: backupTargets(a) || "Not reported",
        result: run.result || run.at != null ? `${run.result || "Result not reported"}${run.at != null ? `\n${stamp(run.at)}` : ""}` : "Not reported",
        ok: last.ok != null ? stamp(last.ok) : "Not reported",
        age: f ? `${yearsText(f.ageDays)}${f.exceeds ? ", past replacement age" : ""}` : "Not known",
        health: st.label, _r: st.kind === "bad" ? 1 : st.kind === "warn" ? 2 : 4 };
    }).sort((x, y) => x._r - y._r || x.host.localeCompare(y.host));
    const none = rows.filter(r => r.tool === "No backup detected").length;
    sections.push({ id: "backups", title: "Backups", asOf: rep, empty: noEndpoints,
      note: rows.length ? (none ? `${plural(none, "endpoint")} with no backup detected.` : "Every endpoint reports a backup tool.")
        + " Watchtower judges Windows Server Backup only; other tools show their last result." : "",
      columns: [{ key: "host", label: "Endpoint", fit: true, brk: true }, { key: "tool", label: "Backup tool", under: "host" }, { key: "target", label: "Target", lines: true },
        { key: "result", label: "Last result", lines: true }, { key: "ok", label: "Last success", fit: true }, { key: "age", label: "Backup disk age", under: "health", subLabel: "Disk age:" }, { key: "health", label: "Health", fit: true }],
      rows });
  }
  if (want("security")) {
    sections.push({ id: "security", title: "Security and remote access", asOf: rep, empty: noEndpoints,
      columns: [{ key: "host", label: "Endpoint", fit: true, brk: true }, { key: "defender", label: "Defender", fit: true }, { key: "s1", label: "SentinelOne", fit: true },
        { key: "lmi", label: "LogMeIn", fit: true }, { key: "idrac", label: "iDRAC", fit: true, under: "host", subLabel: "iDRAC:" }, { key: "wu", label: "Windows updates" },
        { key: "admins", label: "Local administrators", sensitive: true, list: "; " }],
      rows: agents.map(a => ({ host: hostOf(a), defender: valueLabel("df", of("df", a)[0]), s1: valueLabel("s1", of("s1", a)[0]),
        lmi: A.lmiHealthOf(a).word, idrac: idracText(a), wu: wuText(a), admins: adminNames(a) })) });
  }
  if (want("hardware")) {
    sections.push({ id: "hardware", title: "Hardware and warranty", asOf: rep, empty: noEndpoints,
      note: agents.length ? "Warranty end dates come from a Dell lookup already made on the Hardware inventory report in this browser session. This pack does not ask Dell." : "",
      columns: [{ key: "host", label: "Endpoint", fit: true, brk: true }, { key: "make", label: "Make and model" }, { key: "tag", label: "Service tag", sensitive: true, fit: true, under: "host", subLabel: "Service tag:" },
        { key: "cpu", label: "CPU" }, { key: "ram", label: "RAM", fit: true, num: true }, { key: "disks", label: "Disks and RAID", lines: true }, { key: "warranty", label: "Warranty end", fit: true }],
      rows: agents.map(a => {
        const s = (a.report && a.report.system) || {};
        const cpu = s.cpu && s.cpu.name ? `${s.cpu.name}${s.cpu.cores ? `, ${s.cpu.cores} cores` : ""}` : "Not reported";
        return { host: hostOf(a), make: [s.manufacturer, s.model].filter(Boolean).join(" ") || "Not reported",
          tag: s.isVirtual ? "Virtual machine" : (s.serviceTag || "Not recorded"), cpu,
          ram: s.memory && s.memory.totalGB ? `${s.memory.totalGB} GB` : "Not reported",
          disks: disksText(a) || "Not reported", warranty: warrantyEnd(a) };
      }) });
  }
  if (want("network")) {
    const sites = new Map();
    for (const a of agents) {
      const k = a.externalIp || "";
      if (!sites.has(k)) sites.set(k, { ext: k, isps: new Set(), geo: new Set(), hosts: [] });
      const s = sites.get(k);
      const ni = A.netInfoOf(a);
      if (ni.isp) s.isps.add(ni.isp);
      if (ni.geo) s.geo.add(ni.geo);
      s.hosts.push(hostOf(a));
    }
    const d = (client.details && typeof client.details === "object") ? client.details : {};
    const rec = [d.isp ? `Recorded ISP: ${d.isp}.` : "", d.circuitId ? `Account or circuit ID: ${d.circuitId}.` : ""].filter(Boolean).join(" ");
    sections.push({ id: "network", title: "Network", asOf: rep, empty: noEndpoints,
      note: agents.length ? `${rec ? rec + " " : ""}Grouped by public IP address. The ISP and location are looked up from that address at each check-in, so an endpoint on a VPN shows the VPN's provider.` : rec,
      columns: [{ key: "ext", label: "Public IP", sensitive: true, fit: true }, { key: "isp", label: "ISP" }, { key: "geo", label: "Approximate location" },
        { key: "n", label: "Endpoints", num: true, fit: true }, { key: "hosts", label: "Endpoint names", list: ", " }],
      rows: Array.from(sites.values()).sort((x, y) => y.hosts.length - x.hosts.length).map(s => ({
        ext: s.ext || "Not reported", isp: Array.from(s.isps).join(", ") || "Not reported", geo: Array.from(s.geo).join("; ") || "Not reported",
        n: s.hosts.length, hosts: s.hosts.join("\n") })) });
  }
  if (want("problems")) {
    const rows = [];
    for (const a of agents) {
      for (const i of A.computeEndpointHealth(a).issues || []) {
        if (i.kind !== "bad" && i.kind !== "warn") continue;
        rows.push({ host: hostOf(a), sev: i.kind === "bad" ? "Critical" : "Warning", problem: i.label || "", detail: i.detail || "", _r: i.kind === "bad" ? 0 : 1 });
      }
    }
    rows.sort((x, y) => x._r - y._r || x.host.localeCompare(y.host));
    const snoozed = agents.filter(a => a.alertsSnoozeUntil && A.toMs(a.alertsSnoozeUntil) > now).length;
    sections.push({ id: "problems", title: "Open problems", asOf: rep,
      empty: agents.length ? "No open problems: every endpoint is checking in and its checks are clean." : noEndpoints,
      note: snoozed ? `${plural(snoozed, "endpoint")} ${snoozed === 1 ? "has" : "have"} alerts snoozed; ${snoozed === 1 ? "its" : "their"} problems are still listed.` : "",
      columns: [{ key: "host", label: "Endpoint", fit: true, brk: true }, { key: "sev", label: "Severity", fit: true }, { key: "problem", label: "Problem" }, { key: "detail", label: "Detail" }],
      rows });
  }
  if (want("notes")) {
    if (safe) {
      sections.push({ id: "notes", title: "Notes", asOf: "", rows: [], columns: [], empty: "Left out of this client-safe copy." });
    } else {
      const rows = [];
      if (client.notes) rows.push({ about: "Client", body: client.notes, by: "", when: "" });
      for (const a of agents) {
        const c = loaded.cfg.get(a.id);
        if (c && c.notes) rows.push({ about: hostOf(a), body: c.notes, by: c.updatedBy || "", when: A.toMs(c.updatedAt) != null ? stamp(A.toMs(c.updatedAt)) : "" });
        for (const n of loaded.notes.get(a.id) || []) {
          if (!n || !n.body) continue;
          const t = A.toMs(n.createdAt);
          rows.push({ about: hostOf(a), body: n.body, by: n.createdByName || n.createdBy || "", when: t != null ? stamp(t) : "" });
        }
      }
      const failNote = loaded.fails.length
        ? `Could not load notes for ${loaded.fails.map(f => `${f.host} (${f.reason})`).join("; ")}. Open ${loaded.fails.length === 1 ? "that endpoint's" : "each endpoint's"} panel to read them.` : "";
      sections.push({ id: "notes", title: "Notes", asOf: needNotes ? `Loaded ${stamp(now)}.` : "", empty: "No notes for this client or its endpoints.",
        note: failNote, columns: [{ key: "about", label: "About", fit: true, brk: true }, { key: "body", label: "Note", pre: true }, { key: "by", label: "By", fit: true }, { key: "when", label: "When", fit: true }],
        rows });
    }
  }

  // Finalize: drop sensitive columns from a client-safe copy, then send
  // every value through packClean().
  const C = (v) => packClean(P, v);
  const fin = (sec) => {
    const cols = (sec.columns || []).filter(c => !(safe && c.sensitive));
    return { ...sec, title: C(sec.title), asOf: C(sec.asOf), note: C(sec.note), empty: C(sec.empty),
      columns: cols,
      rows: (sec.rows || []).map(r => Object.fromEntries(cols.map(c => [c.key, C(r[c.key])]))),
      kv: (sec.kv || []).map(([k, v]) => [C(k), C(v)]),
      links: (sec.links || []).map(l => ({ label: C(l.label), url: C(l.url), live: C(l.url) === l.url && /^https:\/\//i.test(l.url) })) };
  };
  return { clientId, client: C(client.name || "Unnamed client"), safe, paper: opts.paper === "a4" ? "a4" : "letter", now,
    cover: fin(cover), sections: sections.map(fin), fails: loaded.fails, reads: loaded.reads, endpoints: agents.length };
}

const PACK_CSS = `
.dp-doc { box-sizing: border-box; width: 100%; max-width: 760px; margin: 0 auto; padding: 28px 32px; background: #ffffff; color: #1a1f2b;
  font-family: system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; font-size: 11px; line-height: 1.45; text-align: left; }
.dp-doc *, .dp-doc *::before, .dp-doc *::after { box-sizing: border-box; }
.dp-doc .dp-lockup { font-size: 13px; font-weight: 700; color: #0a6b6b; margin: 0 0 20px; }
.dp-doc .dp-lockup span { color: #475063; font-weight: 600; }
.dp-doc .dp-kicker { font-size: 11px; font-weight: 700; letter-spacing: 0.06em; text-transform: uppercase; color: #0a6b6b; margin: 0 0 4px; }
.dp-doc h1 { font-size: 22px; line-height: 1.2; margin: 0 0 10px; overflow-wrap: anywhere; }
.dp-doc .dp-safe { border: 1.5px solid #0a6b6b; color: #074a4a; padding: 6px 10px; border-radius: 4px; margin: 0 0 12px; }
.dp-doc .dp-safe b { display: block; }
.dp-doc .dp-kv { display: grid; grid-template-columns: max-content minmax(0, 1fr); gap: 3px 16px; margin: 6px 0 12px; }
.dp-doc .dp-kv dt { color: #475063; }
.dp-doc .dp-kv dd { margin: 0; overflow-wrap: anywhere; }
.dp-doc h2 { font-size: 14px; margin: 24px 0 0; padding-bottom: 4px; border-bottom: 1.5px solid #0a6b6b; break-after: avoid; page-break-after: avoid; }
.dp-doc .dp-asof { color: #475063; font-size: 10.5px; margin: 4px 0 8px; }
.dp-doc table { width: 100%; border-collapse: collapse; table-layout: auto; font-variant-numeric: tabular-nums; }
.dp-doc thead { display: table-header-group; }
.dp-doc th { text-align: left; vertical-align: bottom; background: #f1f3f7; color: #475063; font-size: 9.5px; text-transform: uppercase; letter-spacing: 0.04em; padding: 5px 6px; border-bottom: 1px solid #c9cfdb; white-space: nowrap; }
.dp-doc td { padding: 5px 6px; border-bottom: 1px solid #e3e6ec; vertical-align: top; overflow-wrap: normal; word-break: normal; hyphens: manual; }
.dp-doc td.dp-fit, .dp-doc .dp-nw, .dp-doc .dp-i { white-space: nowrap; }
.dp-doc .dp-v, .dp-doc .dp-sub { display: block; }
.dp-doc .dp-sub { color: #475063; font-size: 0.92em; white-space: normal; }
.dp-doc th.num, .dp-doc td.num { text-align: right; font-variant-numeric: tabular-nums; }
.dp-doc tr { break-inside: avoid; page-break-inside: avoid; }
.dp-doc .dp-pre { white-space: pre-wrap; }
.dp-doc table.dp-t1 th, .dp-doc table.dp-t1 td { padding-left: 4px; padding-right: 4px; }
.dp-doc table.dp-t2 td { font-size: 0.9em; }
.dp-doc table.dp-wrap td.dp-brk, .dp-doc table.dp-wrap td.dp-brk .dp-nw, .dp-doc table.dp-wrap td:not(.dp-fit) .dp-nw, .dp-doc table.dp-wrap td:not(.dp-fit) .dp-i,
.dp-doc table.dp-all td.dp-fit, .dp-doc table.dp-all .dp-nw, .dp-doc table.dp-all .dp-i { white-space: normal; }
.dp-doc table.dp-any td:not(.dp-fit), .dp-doc table.dp-all td { overflow-wrap: anywhere; }
.dp-doc .dp-empty, .dp-doc .dp-note { color: #475063; margin: 6px 0 0; }
.dp-doc ul.dp-links { margin: 8px 0 0; padding-left: 18px; }
.dp-doc ul.dp-links li { margin: 2px 0; overflow-wrap: anywhere; }
.dp-doc a { color: #0a6b6b; }
.dp-doc .dp-url { color: #475063; }
.dp-doc .dp-endnote { margin: 26px 0 0; padding-top: 8px; border-top: 1px solid #c9cfdb; color: #475063; font-size: 10px; }
@media screen and (max-width: 639.98px) {
  .dp-doc { padding: 18px 14px; }
  .dp-doc .dp-kv { grid-template-columns: minmax(0, 1fr); gap: 0; }
  .dp-doc .dp-kv dd { margin-bottom: 6px; }
}
@media screen and (max-width: 899.98px) {
  .dp-stage .dp-doc table, .dp-stage .dp-doc tbody, .dp-stage .dp-doc tr, .dp-stage .dp-doc td { display: block; width: 100%; }
  .dp-stage .dp-doc thead { display: none; }
  .dp-stage .dp-doc tr { border: 1px solid #e3e6ec; border-radius: 6px; padding: 8px 10px; margin: 0 0 8px; }
  .dp-stage .dp-doc table td { border: 0; padding: 2px 0; overflow-wrap: anywhere; font-size: 1em; }
  .dp-stage .dp-doc td.dp-fit, .dp-stage .dp-doc .dp-nw, .dp-stage .dp-doc .dp-i { white-space: normal; }
  .dp-stage .dp-doc td.num { text-align: left; }
  .dp-stage .dp-doc td::before { content: attr(data-label); display: block; font-size: 10px; font-weight: 600; color: #475063; text-transform: uppercase; letter-spacing: 0.04em; }
}`;
function packFooterText(m) { return `Generated by Watchtower on ${stamp(m.now)}. Reflects the last report from each endpoint.`; }
// Table layout. Columns marked fit (status, dates, versions, hostnames,
// IP addresses) never wrap; the others take the rest of the width and
// wrap between words. Dates, hostnames, IPs and other identifiers inside
// that free text are kept whole, as are a number and its unit, a clock
// speed after "@", and a short first or last word with its neighbour.
// Values joined with "\n" in the model are several values: lines puts one
// per line, list keeps each one whole (up to 40 characters).
const RE_KEEP = /\d{4}-\d{2}-\d{2}(?: \d{1,2}:\d{2}(?::\d{2})?)?|\d+(?:\.\d+)? (?:[KMGT]B|GHz|MHz|cores|years?|days?)\b|\S+ @ \S+|^\S{1,3} \S+|\S+ \S{1,3}$|[^\s,;()]*[-.:\\/@_][^\s,;()]*/g;
function packKeep(s) {
  let out = "", i = 0;
  for (const mt of s.matchAll(RE_KEEP)) {
    const t = mt[0];
    if (t.length < 2 || t.length > 40 || !/[A-Za-z0-9]/.test(t)) continue;
    out += esc(s.slice(i, mt.index)) + `<span class="dp-nw">${esc(t)}</span>`;
    i = mt.index + t.length;
  }
  return out + esc(s.slice(i));
}
function packCellHtml(c, v) {
  const s = v === "" || v == null ? "-" : String(v);
  if (c.lines) return s.split("\n").map(x => `<span class="dp-v">${packKeep(x)}</span>`).join("");
  if (c.list) return s.split("\n").map(x => x.length <= 40 ? `<span class="dp-i">${esc(x)}</span>` : packKeep(x)).join(esc(c.list));
  return packKeep(s);
}
// lv holds the fallback steps packFit() chose for this table: t1 narrower
// side padding, t2 one font step down, stack moves an "under" column
// below its primary column. wrap, any and all are last resorts: wrap lets
// a long hostname (brk) and the kept-whole tokens in free text break at
// hyphens, any lets free text break anywhere, all does that everywhere.
function packTableHtml(sec, lv = {}) {
  if (!sec.rows.length) return `<p class="dp-empty">${esc(sec.empty)}</p>`;
  const subs = lv.stack ? sec.columns.filter(c => c.under && sec.columns.some(p => p.key === c.under)) : [];
  const cols = sec.columns.filter(c => !subs.includes(c));
  // Only a long hostname (over 20 characters) may break at its hyphens.
  const cls = (c, v) => [c.num ? "num" : "", c.fit ? "dp-fit" : "", c.brk && String(v).length > 20 ? "dp-brk" : "", c.pre ? "dp-pre" : ""].filter(Boolean).join(" ");
  const head = cols.map(c => `<th scope="col"${c.num ? ' class="num"' : ""}>${esc(c.label)}</th>`).join("");
  const body = sec.rows.map(r => `<tr>${cols.map(c => {
    const sub = subs.filter(u => u.under === c.key && r[u.key] !== "")
      .map(u => `<span class="dp-sub">${u.subLabel ? `${esc(u.subLabel)} ` : ""}${packCellHtml(u, r[u.key])}</span>`).join("");
    const k = cls(c, r[c.key]);
    return `<td data-label="${esc(c.label)}"${k ? ` class="${k}"` : ""}>${sub ? `<span class="dp-m">${packCellHtml(c, r[c.key])}</span>${sub}` : packCellHtml(c, r[c.key])}</td>`;
  }).join("")}</tr>`).join("");
  const tcls = [lv.t1 && "dp-t1", lv.t2 && "dp-t2", lv.wrap && "dp-wrap", lv.any && "dp-any", lv.all && "dp-all"].filter(Boolean).join(" ");
  return `<table${tcls ? ` class="${tcls}"` : ""}><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table>`;
}
// The page geometry each output lays the pack out at: print uses the
// @page margins (12 mm a side) at 10pt; the PDF draws a frame that its
// library scales onto the page (fs 12px comes out near 8.9pt).
function packPrintGeo(paper) { return { w: Math.floor((paper === "a4" ? 186 : 191.9) / 25.4 * 96), fs: "10pt" }; }
const PACK_PDF_W = { letter: 760, a4: 737 };
function packPdfGeo(paper) { return { w: PACK_PDF_W[paper === "a4" ? "a4" : "letter"] - 64, fs: "12px" }; }
// Picks, per table, the first step at which the table fits the page width
// with every fit column on one line. Returns { [section id]: steps }.
export function packFit(m, geo) {
  const host = document.createElement("div");
  host.setAttribute("aria-hidden", "true");
  host.style.cssText = `position:absolute;left:-40000px;top:0;width:${geo.w}px;visibility:hidden;pointer-events:none;`;
  host.innerHTML = `<style>${PACK_CSS}</style><div class="dp-doc" style="max-width:none;padding:0;font-size:${geo.fs};"></div>`;
  document.body.appendChild(host);
  const doc = host.querySelector(".dp-doc");
  const fit = {};
  try {
    for (const sec of [m.cover, ...m.sections]) {
      if (!sec || !sec.rows || !sec.rows.length || !(sec.columns || []).length) continue;
      const under = sec.columns.some(c => c.under && sec.columns.some(p => p.key === c.under));
      const steps = [{}, { t1: 1 }, { t1: 1, t2: 1 }];
      if (under) steps.push({ t1: 1, t2: 1, stack: 1 });
      const st = under ? 1 : 0;
      steps.push({ t1: 1, t2: 1, stack: st, wrap: 1 }, { t1: 1, t2: 1, stack: st, wrap: 1, any: 1 }, { t1: 1, t2: 1, stack: st, wrap: 1, any: 1, all: 1 });
      let pick = steps[steps.length - 1];
      for (const lv of steps) {
        doc.innerHTML = packTableHtml(sec, lv);
        const t = doc.querySelector("table");
        if (t && t.getBoundingClientRect().width <= doc.getBoundingClientRect().width + 0.5) { pick = lv; break; }
      }
      fit[sec.id] = pick;
    }
  } finally { host.remove(); }
  return fit;
}
function packSectionHtml(sec, fit = {}) {
  let inner;
  if (sec.kind === "kv") {
    inner = (sec.kv.length ? `<dl class="dp-kv">${sec.kv.map(([k, v]) => `<dt>${esc(k)}</dt><dd>${esc(v)}</dd>`).join("")}</dl>` : "")
      + (sec.links.length ? `<p class="dp-note">Links</p><ul class="dp-links">${sec.links.map(l => l.live
        ? `<li><a href="${esc(l.url)}" target="_blank" rel="noopener noreferrer">${esc(l.label)}</a> <span class="dp-url">${esc(l.url)}</span></li>`
        : `<li>${esc(l.label)} <span class="dp-url">${esc(l.url)}</span></li>`).join("")}</ul>` : "")
      + (sec.empty ? `<p class="dp-empty">${esc(sec.empty)}</p>` : "");
  } else inner = packTableHtml(sec, fit[sec.id]);
  return `<section class="dp-sec" data-dp-sec="${esc(sec.id)}"><h2>${esc(sec.title)}</h2>${sec.asOf ? `<p class="dp-asof">${esc(sec.asOf)}</p>` : ""}${inner}${sec.note ? `<p class="dp-note">${esc(sec.note)}</p>` : ""}</section>`;
}
export function packHtml(m, fit = m.fit || {}) {
  const c = m.cover;
  return `<div class="dp-doc" data-paper="${m.paper}">
  <p class="dp-lockup">Umbrella Automation <span>/ Watchtower</span></p>
  <p class="dp-kicker">Client documentation pack</p>
  <h1>${esc(m.client)}</h1>
  ${m.safe ? `<div class="dp-safe"><b>Client-safe copy</b>${esc(PACK_SAFE_TEXT)}</div>` : ""}
  <dl class="dp-kv">${c.kv.map(([k, v]) => `<dt>${esc(k)}</dt><dd>${esc(v)}</dd>`).join("")}</dl>
  <section class="dp-sec" data-dp-sec="cover"><h2>Endpoints by type and status</h2>${packTableHtml(c, fit.cover)}</section>
  ${m.sections.map(s => packSectionHtml(s, fit)).join("")}
  <p class="dp-endnote">${esc(packFooterText(m))} ${esc(PACK_NEVER_TEXT)}</p>
</div>`;
}
function packFileName(m) {
  return `watchtower-docpack-${A.slugKey(m.client)}-${day(m.now)}${m.safe ? "-client-safe" : ""}.pdf`;
}
function cssString(s) { return `"${String(s).replace(/[\\"]/g, "\\$&").replace(/[\r\n]+/g, " ")}"`; }

// Save as PDF: the same document in a clean iframe, handed to the PDF
// library the Reports tab and the endpoint PDF use. Rows never split
// across pages; each page gets the client name, page numbers and the
// footer line.
export async function packPdf(m) {
  try { await A.loadHtml2Pdf(); } catch { }
  if (!window.html2pdf) {
    A.toast("The PDF tool did not load. Check your connection, or use Print and choose Save as PDF.", true);
    return false;
  }
  const fw = PACK_PDF_W[m.paper === "a4" ? "a4" : "letter"];
  const fit = packFit(m, packPdfGeo(m.paper));
  const frame = document.createElement("iframe");
  frame.setAttribute("aria-hidden", "true");
  frame.style.cssText = `position:fixed;left:-12000px;top:0;width:${fw}px;height:2000px;border:0;background:#fff;`;
  frame.srcdoc = `<!DOCTYPE html><html><head><meta charset="utf-8"><title>${esc(m.client)}</title><style>html,body{margin:0;background:#fff;}${PACK_CSS}.dp-doc{max-width:none;width:${fw}px;font-size:12px;}</style></head><body>${packHtml(m, fit)}</body></html>`;
  document.body.appendChild(frame);
  const name = packFileName(m);
  try {
    await new Promise(res => { frame.addEventListener("load", res, { once: true }); setTimeout(res, 1500); });
    const el = frame.contentDocument && frame.contentDocument.querySelector(".dp-doc");
    if (!el) throw new Error("the document did not render");
    const foot = packFooterText(m);
    await window.html2pdf().set({
      margin: [40, 24, 40, 24], filename: name, image: { type: "jpeg", quality: 0.95 },
      html2canvas: { scale: 2, backgroundColor: "#ffffff", logging: false },
      jsPDF: { unit: "pt", format: m.paper === "a4" ? "a4" : "letter", orientation: "portrait" },
      pagebreak: { mode: ["css"], avoid: ["tr", ".dp-kv", "h2"] },
    }).from(el).toPdf().get("pdf").then(pdf => {
      const n = pdf.internal.getNumberOfPages();
      const w = pdf.internal.pageSize.getWidth(), h = pdf.internal.pageSize.getHeight();
      for (let i = 1; i <= n; i++) {
        pdf.setPage(i);
        pdf.setFontSize(8);
        pdf.setTextColor(71, 80, 99);
        pdf.text(`${m.client}${m.safe ? " (client-safe copy)" : ""}`, 24, 22);
        pdf.text(`Page ${i} of ${n}`, w - 24, 22, { align: "right" });
        pdf.text(foot, 24, h - 18);
      }
    }).save();
    A.toast(`Saved ${name}`);
    return true;
  } catch (e) {
    A.toast(`Could not build the PDF. Try again, or use Print and choose Save as PDF. (${e.message || e})`, true);
    return false;
  } finally {
    frame.remove();
  }
}

// ---------- preview (an in-app print-styled page) ----------
let _dpModel = null;
function closePackView(reopen) {
  const v = document.getElementById("dpView");
  if (v) v.remove();
  document.body.classList.remove("dp-open", "dp-printing");
  _dpModel = null;
  if (reopen) openDocPack(DP.client);
}
function packPrint() {
  if (!_dpModel) return;
  const m = _dpModel;
  let st = document.getElementById("dpPageStyle");
  if (!st) { st = document.createElement("style"); st.id = "dpPageStyle"; document.head.appendChild(st); }
  st.textContent = `@media print { @page { size: ${m.paper === "a4" ? "A4" : "letter"} portrait; margin: 16mm 12mm 18mm;
    @top-left { content: ${cssString(m.client + (m.safe ? " (client-safe copy)" : ""))}; font: 8pt sans-serif; color: #475063; }
    @top-right { content: "Page " counter(page) " of " counter(pages); font: 8pt sans-serif; color: #475063; }
    @bottom-left { content: ${cssString(packFooterText(m))}; font: 8pt sans-serif; color: #475063; } } }`;
  document.body.classList.add("dp-printing");
  const done = () => { st.textContent = ""; document.body.classList.remove("dp-printing"); window.removeEventListener("afterprint", done); };
  window.addEventListener("afterprint", done);
  window.print();
}
function showPackView(m) {
  closePackView(false);
  // The preview is laid out for print (the narrowest of the outputs), so
  // what fits on screen also fits the printed page.
  m.fit = packFit(m, packPrintGeo(m.paper));
  _dpModel = m;
  const v = document.createElement("div");
  v.id = "dpView";
  v.className = "dp-view";
  v.setAttribute("role", "dialog");
  v.setAttribute("aria-modal", "true");
  v.setAttribute("aria-labelledby", "dpViewTitle");
  v.innerHTML = `<div class="dp-bar">
      <button type="button" class="btn btn-sm" id="dpViewBack" data-tip="Closes the preview and goes back to the pack options. Escape does the same.">${A.icon("x", { size: 16 })} Close preview</button>
      <h2 id="dpViewTitle">${esc(m.client)}${m.safe ? " <span class=\"dp-bar-safe\">Client-safe copy</span>" : ""}</h2>
      <div class="dp-bar-act">
        <button type="button" class="btn btn-sm" id="dpViewPrint" data-tip="Prints this page with your browser: client name and page numbers on every page.">${A.icon("printer", { size: 16 })} Print</button>
        <button type="button" class="btn btn-sm btn-primary" id="dpViewPdf" data-tip="Saves this document as a PDF file.">${A.icon("download", { size: 16 })} Save as PDF</button>
      </div>
    </div>
    <div class="dp-stage"><style>${PACK_CSS}</style><div class="dp-paper dp-paper-${m.paper}">${packHtml(m)}</div></div>`;
  document.body.appendChild(v);
  document.body.classList.add("dp-open");
  v.querySelector("#dpViewBack").addEventListener("click", () => closePackView(true));
  v.querySelector("#dpViewPrint").addEventListener("click", packPrint);
  const pdfBtn = v.querySelector("#dpViewPdf");
  pdfBtn.addEventListener("click", () => A.withBusy(pdfBtn, "Building PDF", () => packPdf(m)));
  v.addEventListener("keydown", e => {
    if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); closePackView(true); return; }
    if (e.key === "Tab") {
      const f = Array.from(v.querySelectorAll("button:not([disabled]), a[href]")).filter(x => x.offsetParent !== null);
      if (!f.length) return;
      if (e.shiftKey && document.activeElement === f[0]) { e.preventDefault(); f[f.length - 1].focus(); }
      else if (!e.shiftKey && document.activeElement === f[f.length - 1]) { e.preventDefault(); f[0].focus(); }
    }
  });
  v.querySelector("#dpViewBack").focus({ preventScroll: true });
}

// ---------- the options dialog ----------
function packClientOptions(sel) {
  return (A.state.clients || []).slice().sort((x, y) => (x.name || "").localeCompare(y.name || ""))
    .map(c => `<option value="${esc(c.id)}"${c.id === sel ? " selected" : ""}>${esc(c.name || "Unnamed client")}</option>`).join("");
}
function readPackOpts() {
  const g = (id) => document.getElementById(id);
  DP.client = g("dpClient") ? g("dpClient").value : DP.client;
  DP.safe = !!(g("dpSafe") && g("dpSafe").checked);
  DP.paper = g("dpPaper") && g("dpPaper").value === "a4" ? "a4" : "letter";
  DP.off = new Set(PACK_SECTIONS.map(([id]) => id).filter(id => { const cb = g(`dpSec-${id}`); return cb && !cb.checked && !(id === "notes" && cb.disabled); }));
  return { safe: DP.safe, paper: DP.paper, off: new Set(DP.off) };
}
function syncSafeUi() {
  const safe = document.getElementById("dpSafe");
  const notes = document.getElementById("dpSec-notes");
  const hint = document.getElementById("dpNotesHint");
  if (!safe || !notes) return;
  notes.disabled = safe.checked;
  if (hint) hint.hidden = !safe.checked;
}
export function openDocPack(clientId) {
  const clients = A.state.clients || [];
  if (clientId && clients.some(c => c.id === clientId)) DP.client = clientId;
  if (!clients.some(c => c.id === DP.client)) DP.client = clients[0] ? clients[0].id : "";
  if (!DP.client) { A.toast("Add a client on the Clients tab first.", true); return; }
  const secBoxes = PACK_SECTIONS.map(([id, label]) => `<label class="dp-check"><input type="checkbox" id="dpSec-${id}"${DP.off.has(id) ? "" : " checked"}> ${esc(label)}</label>`).join("");
  A.openModal({
    title: "Documentation pack",
    sub: "One document with what this client has, where it is and how it is protected.",
    body: `<div class="dp-opts">
      <label for="dpClient">Client</label>
      <select id="dpClient">${packClientOptions(DP.client)}</select>
      <div class="dp-switch-row">
        <label class="switch"><input type="checkbox" id="dpSafe" role="switch" aria-describedby="dpSafeHint"${DP.safe ? " checked" : ""}><span class="slider"></span></label>
        <label for="dpSafe" class="dp-switch-label">Client-safe copy</label>
      </div>
      <p class="ask-hint dp-hint" id="dpSafeHint">${esc(PACK_SAFE_TEXT)}</p>
      <fieldset class="dp-secs"><legend>Sections</legend>
        <p class="dp-hint">The cover (name, date, endpoint counts) is always included.</p>
        <div class="dp-sec-grid">${secBoxes}</div>
        <p class="dp-hint" id="dpNotesHint" hidden>Notes are left out of a client-safe copy.</p>
      </fieldset>
      <label for="dpPaper">Paper size</label>
      <select id="dpPaper"><option value="letter"${DP.paper === "letter" ? " selected" : ""}>Letter</option><option value="a4"${DP.paper === "a4" ? " selected" : ""}>A4</option></select>
      <p class="dp-hint dp-never">${esc(PACK_NEVER_TEXT)}</p>
      <p class="dp-progress" id="dpProgress" role="status" aria-live="polite"></p>
      <div class="ask-err" id="dpErr" role="alert" hidden></div>
      ${A.SAMPLE_MODE ? `<div class="dp-selfcheck"><button type="button" class="btn btn-sm" id="dpSelfCheck" data-tip="Sample mode only. Builds a full and a client-safe pack for every sample client and counts the sample tokens, webhook addresses, IP and MAC addresses, serial numbers and service tags found in them.">Check sample packs for secrets</button><div id="dpSelfOut"></div></div>` : ""}
    </div>`,
    foot: `<div class="dp-foot">
      <button type="button" class="btn" data-modal-close>Cancel</button>
      <button type="button" class="btn" id="dpPrintBtn" data-tip="Opens the preview and the browser's print dialog.">${A.icon("printer", { size: 16 })} Print</button>
      <button type="button" class="btn" id="dpPdfBtn" data-tip="Saves the pack as a PDF file without opening the preview.">${A.icon("download", { size: 16 })} Save as PDF</button>
      <button type="button" class="btn btn-primary" id="dpPreviewBtn" data-tip="Shows the pack as a page you can read on screen, then print or save.">Preview</button>
    </div>`,
  });
  syncSafeUi();
  document.getElementById("dpSafe").addEventListener("change", syncSafeUi);
  const go = (mode) => (e) => {
    const btn = e.currentTarget;
    const err = document.getElementById("dpErr");
    const prog = document.getElementById("dpProgress");
    A.withBusy(btn, mode === "pdf" ? "Building PDF" : "Building", async () => {
      err.hidden = true;
      const opts = readPackOpts();
      try {
        const m = await buildPack(DP.client, opts, (d, n) => { if (prog.isConnected) prog.textContent = `Loading notes: ${d} of ${plural(n, "endpoint")}`; });
        prog.textContent = m.fails.length
          ? `Notes could not be loaded for ${plural(m.fails.length, "endpoint")}: ${m.fails.map(f => f.host).join(", ")}. The pack says so in its Notes section.`
          : "";
        if (mode === "pdf") { await packPdf(m); return; }
        A.closeModal();
        showPackView(m);
        if (mode === "print") setTimeout(packPrint, 60);
      } catch (ex) {
        err.textContent = `Could not build the pack. ${A.failReason(ex)}`;
        err.hidden = false;
      }
    });
  };
  document.getElementById("dpPreviewBtn").addEventListener("click", go("preview"));
  document.getElementById("dpPrintBtn").addEventListener("click", go("print"));
  document.getElementById("dpPdfBtn").addEventListener("click", go("pdf"));
  const sc = document.getElementById("dpSelfCheck");
  if (sc) sc.addEventListener("click", () => A.withBusy(sc, "Checking", async () => {
    const r = await docPackSelfCheck();
    const out = document.getElementById("dpSelfOut");
    if (!out) return;
    const cats = Object.keys(r.full);
    out.innerHTML = `<table class="dp-selftable"><caption>Found in the packs of ${plural(r.clients, "sample client")}</caption><thead><tr><th scope="col">Value</th><th scope="col" class="num">Full copy</th><th scope="col" class="num">Client-safe</th></tr></thead><tbody>${cats.map(k => `<tr><th scope="row">${esc(k)}</th><td class="num">${r.full[k]}</td><td class="num">${r.safe[k]}</td></tr>`).join("")}</tbody></table>
      <p class="dp-hint">${r.pass ? "Pass: no tokens or webhook addresses in either copy, and nothing from the list in the client-safe copy." : "Fail: see the counts above."}</p>`;
  }));
}

// Sample mode only: builds both variants for every sample client and
// counts the sample's secret and identifying values found in the output.
export async function docPackSelfCheck() {
  if (!A.SAMPLE_MODE) throw new Error("The self-check only runs in sample mode.");
  const needles = { "Tokens": new Set(), "Webhook URLs": new Set(), "IP addresses": new Set(), "MAC addresses": new Set(), "Serial numbers": new Set(), "Service tags": new Set(), "Admin usernames": new Set() };
  const add = (k, v) => { if (typeof v === "string" && v.trim()) needles[k].add(v.trim()); };
  for (const c of A.state.clients || []) add("Tokens", c.sentinelOneToken);
  for (const t of A.state.tokens || []) { add("Tokens", t.hash); if (t.hash) add("Tokens", String(t.hash).slice(0, 12)); }
  add("Webhook URLs", A.state.globalWebhookUrl);
  for (const a of A.state.agents || []) {
    try { const s = await A.getDoc(A.doc(A.db, "agents", a.id, "config", "current")); if (s.exists()) add("Webhook URLs", s.data().webhookUrl); } catch {}
    add("IP addresses", a.internalIp); add("IP addresses", a.externalIp);
    const r = a.report || {};
    for (const n of (r.network && r.network.nics) || []) { add("MAC addresses", n.mac); for (const ip of n.ipv4 || []) add("IP addresses", ip); }
    for (const d of (r.storage && r.storage.drives) || []) add("Serial numbers", d.serial);
    for (const d of (r.omsa && r.omsa.physicalDisks) || []) add("Serial numbers", d.serial);
    for (const d of (r.usb && r.usb.devices) || []) add("Serial numbers", d.serial);
    add("Service tags", r.system && r.system.serviceTag);
    for (const m of (r.localAdmins && r.localAdmins.members) || []) if (m && /[\\@]/.test(m.name || "")) add("Admin usernames", m.name);
  }
  const count = (markup) => {
    // Tags out first, so a value split across the layout spans still counts.
    const html = markup.replace(/<[^>]*>/g, "");
    const out = {};
    for (const [k, set] of Object.entries(needles)) {
      let n = 0;
      for (const v of set) { let i = html.indexOf(v); while (i >= 0) { n++; i = html.indexOf(v, i + v.length); } }
      out[k] = n;
    }
    return out;
  };
  const sum = (a, b) => { for (const k of Object.keys(b)) a[k] = (a[k] || 0) + b[k]; return a; };
  const full = {}, safe = {};
  const clients = A.state.clients || [];
  for (const c of clients) {
    sum(full, count(packHtml(await buildPack(c.id, { safe: false, off: new Set() }))));
    sum(safe, count(packHtml(await buildPack(c.id, { safe: true, off: new Set() }))));
  }
  const pass = full["Tokens"] === 0 && full["Webhook URLs"] === 0 && Object.values(safe).every(n => n === 0);
  return { clients: clients.length, full, safe, pass, needles: Object.fromEntries(Object.entries(needles).map(([k, s]) => [k, s.size])) };
}

// For checks in the browser console and the release verification.
export const _test = { S, REPORTS, get out() { return _out; }, equivPlain, scopeText, fileName,
  buildPack, packHtml, packClean, packPdf, docPackSelfCheck, packFit, packPrintGeo, packPdfGeo, PACK_CSS, DP, get packModel() { return _dpModel; } };
