// Tests for the worker 0.6.0 alerts: "Hyper-V checkpoint files found"
// (report.hyperv from agent 0.14.58) and "Windows Server Backup completed
// with warnings" (report.wsb.lastJobIssues / lastJobWarnings).
// Run with plain node from the worker folder:
//   node test/hyperv-wsb-alerts.test.mjs
//
// Same approach as decommission.test.mjs: src/index.js runs in a vm
// context with `jose` stubbed and Firestore replaced by an in-memory
// fake that encodes with the worker's own jsToFsValue, so ISO strings
// come back as timestampValue exactly as the real REST API returns them.
// That is what makes the "two check-ins in a row do not send twice"
// tests meaningful. Outgoing chat and email calls are recorded, not sent.

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import vm from 'node:vm';
import assert from 'node:assert/strict';

const here = dirname(fileURLToPath(import.meta.url));
let src = readFileSync(join(here, '..', 'src', 'index.js'), 'utf8');
src = src.replace(
  /^import\s*\{[^}]*\}\s*from\s*'jose';?\s*$/m,
  "const createRemoteJWKSet = () => null; const jwtVerify = async () => { throw new Error('stub'); };"
);
src = src.replace(/^export default \{/m, 'const __workerDefault = {');
src += '\n;globalThis.__worker = __workerDefault;\n';

// ----- Outgoing calls -----
const URL_GCHAT = 'https://chat.googleapis.com/v1/spaces/SAMPLE/messages?key=x&token=y';
let chats = [];
let emails = [];
const fakeFetch = async (url, init) => {
  const u = String(url);
  if (u.startsWith('https://chat.googleapis.com/')) {
    const body = JSON.parse(init.body);
    const cardId = body.cardsV2?.[0]?.cardId || '';
    chats.push({ event: cardId.replace(/^watchtower-/, '').replace(/-\d+$/, ''), body, raw: init.body });
    return new Response('{}', { status: 200 });
  }
  if (u.startsWith('https://api.resend.com/')) {
    emails.push(JSON.parse(init.body));
    return new Response('{}', { status: 200 });
  }
  return new Response('{}', { status: 404, headers: { 'Content-Type': 'application/json' } });
};

const sandbox = {
  console: { log() {}, warn() {}, error() {} },
  URL, Date, Math, JSON, TextEncoder, TextDecoder, crypto: globalThis.crypto,
  Response, Request, Headers, fetch: fakeFetch, setTimeout, clearTimeout,
  atob, btoa, Promise, Intl,
};
vm.createContext(sandbox);
vm.runInContext(src, sandbox, { filename: 'index.js' });

// ----- In-memory Firestore -----
let store;
function resetStore() {
  store = new Map();
  chats = [];
  emails = [];
}
function putDoc(path, obj) {
  const fields = {};
  for (const [k, v] of Object.entries(obj)) fields[k] = sandbox.jsToFsValue(v);
  store.set(path, { fields });
}
function patchDoc(path, obj) {
  const prev = store.get(path)?.fields || {};
  const fields = { ...prev };
  for (const [k, v] of Object.entries(obj)) fields[k] = sandbox.jsToFsValue(v);
  store.set(path, { fields });
}
function plain(path) {
  const d = store.get(path);
  if (!d) return null;
  const out = {};
  for (const [k, v] of Object.entries(d.fields)) out[k] = sandbox.fsDecodeField(v);
  return out;
}
function activities(type) {
  const out = [];
  for (const [path] of store) {
    if (!path.startsWith('activity/')) continue;
    const doc = plain(path);
    if (!type || doc.type === type) out.push(doc);
  }
  return out;
}

sandbox.getServiceAccountToken = async () => 'fake-access-token';
sandbox.validateToken = async () => ({ ok: true, client: 'Sample Client', clientId: null, legacy: false });
sandbox.firestoreGetDoc = async (_env, _tok, path) => {
  const d = store.get(path);
  return d ? JSON.parse(JSON.stringify(d)) : null;
};
sandbox.firestoreSetDoc = async (_env, _tok, path, obj, partial = false) => {
  const prev = partial ? (store.get(path)?.fields || {}) : {};
  const fields = { ...prev };
  for (const [k, v] of Object.entries(obj)) {
    if (v === undefined) continue;
    fields[k] = sandbox.jsToFsValue(v);
  }
  store.set(path, { fields });
  return { name: path, fields };
};
if (typeof sandbox.firestoreListDocs === 'function') sandbox.firestoreListDocs = async () => [];
if (typeof sandbox.firestoreRunQuery === 'function') sandbox.firestoreRunQuery = async () => [];

const ENV = { FIREBASE_PROJECT_ID: 'sample-project', ALLOWED_ORIGINS: 'https://dash.example', RESEND_API_KEY: 'sample-key', ALERT_EMAIL_TO: 'ops@example.com' };
const PC = 'sample-pc-0001';
const AGENT = `agents/${PC}`;
const CONFIG = `agents/${PC}/config/current`;

function makeCtx() {
  const pending = [];
  return { pending, waitUntil(p) { pending.push(Promise.resolve(p).catch(() => {})); } };
}

async function checkin(report) {
  const ctx = makeCtx();
  const req = new Request('https://worker.example/checkin', {
    method: 'POST',
    headers: { Authorization: 'Bearer install-token', 'Content-Type': 'application/json' },
    body: JSON.stringify({ pcId: PC, hostname: 'SAMPLE-HV01', client: 'Sample Client', agentVersion: '0.14.58', report }),
  });
  const resp = await sandbox.__worker.fetch(req, ENV, ctx);
  await Promise.all(ctx.pending);
  const json = await resp.json();
  assert.equal(resp.status, 200, `checkin status ${resp.status}: ${JSON.stringify(json)}`);
  return json;
}

function seed() {
  putDoc(AGENT, {
    hostname: 'SAMPLE-HV01', client: 'Sample Client', agentVersion: '0.14.58',
    externalIp: '203.0.113.10', lastCheckin: '2026-12-10T10:00:00.000Z',
    intakeEmailSent: true,
  });
  putDoc('settings/webhook', { url: URL_GCHAT });
}

const VHD = 'D:\\Hyper-V\\Virtual Hard Disks';
const G = (n) => `${String(n).padStart(8, '0')}-1111-4222-8333-444455556666`;
function file(name, extra = {}) {
  return {
    path: `${VHD}\\${name}`, fileName: name, dir: VHD, sizeBytes: 5 * 1024 ** 3,
    createdAt: '2026-06-01T00:00:00Z', modifiedAt: '2026-12-16T00:00:00Z', ageHours: 4800,
    vmId: 'vm-1', vmName: 'SQL01', attached: false, verdict: 'orphaned', ...extra,
  };
}
const VM_SQL = {
  id: 'vm-1', name: 'SQL01', state: 'Running', generation: 2, configVersion: '9.0', uptimeSec: 100,
  checkpointsEnabled: true, checkpointType: 'Production', automaticCheckpoints: false,
  autoStartAction: 'StartIfRunning', autoStartDelaySec: 0, autoStopAction: 'ShutDown', replicationMode: 'None',
  runningOnAvhdx: true, avhdxCount: 185, avhdxTotalBytes: 900 * 1024 ** 3, oldestAvhdxAt: '2026-06-01T00:00:00Z',
  disks: [], checkpoints: [],
};
function hv(avhdx, vms = [VM_SQL]) {
  return {
    isHost: true, collectedAt: '2026-12-16T10:00:00Z', defaultVhdPath: VHD, defaultVmPath: 'D:\\Hyper-V',
    vms, avhdx, avhdxCount: avhdx.length, avhdxTotalBytes: avhdx.reduce((s, f) => s + f.sizeBytes, 0),
    scannedDirs: [VHD], truncated: false,
  };
}
const BASE_REPORT = {
  collectedAt: '2026-12-16T10:00:00Z',
  system: { hostname: 'SAMPLE-HV01', isHypervisor: true },
  network: { externalIp: '203.0.113.10' },
};
const rep = (extra) => ({ ...BASE_REPORT, ...extra });
const RUNNING = file(`SQL01_C_${G(1)}.avhdx`, { attached: true });
const ORPHAN = file(`SQL01_C_${G(2)}.avhdx`);

// ----- Runner -----
let passed = 0;
let failed = 0;
async function test(name, fn) {
  resetStore();
  try {
    await fn();
    passed++;
    console.log(`ok   ${name}`);
  } catch (e) {
    failed++;
    console.log(`FAIL ${name}\n     ${e && (e.stack || e.message)}`);
  }
}
const hvChats = () => chats.filter((c) => c.event === 'hyperv_avhdx_found');
const warnChats = () => chats.filter((c) => c.event === 'wsb_backup_warnings');

// ----- Hyper-V: pure flagging rules -----
await test('flagging rules: 24 h minimum, user checkpoints after 7 days, attached always, replica never', () => {
  const f = (o) => file('x.avhdx', o);
  const flagged = (list) => sandbox.flaggedAvhdx({ avhdx: list, vms: [VM_SQL] }).map((x) => x.fileName);
  assert.deepEqual(flagged([f({ ageHours: 23.9 })]), [], 'under 24 h');
  assert.deepEqual(flagged([f({ ageHours: 24 })]), ['x.avhdx']);
  assert.deepEqual(flagged([f({ ageHours: 30, verdict: 'backup_leftover' })]), ['x.avhdx']);
  assert.deepEqual(flagged([f({ ageHours: 30, verdict: 'unknown' })]), ['x.avhdx']);
  assert.deepEqual(flagged([f({ ageHours: 72, verdict: 'user_checkpoint' })]), [], 'user checkpoint 3 days');
  assert.deepEqual(flagged([f({ ageHours: 170, verdict: 'user_checkpoint' })]), ['x.avhdx'], 'user checkpoint 7+ days');
  assert.deepEqual(flagged([f({ ageHours: 30, verdict: 'user_checkpoint', attached: true })]), ['x.avhdx'], 'attached: no 7 day wait');
  assert.deepEqual(flagged([f({ ageHours: 900, verdict: 'replica' })]), []);
  assert.deepEqual(flagged([f({ ageHours: 900, verdict: 'replica', attached: true })]), [], 'replica excluded');
  assert.deepEqual(flagged([f({ ageHours: null })]), [], 'unknown age skipped');
});

// ----- Hyper-V: end to end -----
await test('alert fires once, stores its throttle as a timestamp, second check-in does not repeat', async () => {
  seed();
  await checkin(rep({ hyperv: hv([RUNNING, ORPHAN]) }));
  assert.equal(hvChats().length, 1);
  assert.equal(activities('hyperv_avhdx_found').length, 1);
  const raw = store.get(AGENT).fields;
  assert.ok(raw.hypervAvhdxLastNotifiedAt.timestampValue, 'stored as timestampValue');
  assert.equal(raw.hypervAvhdxPaths.arrayValue.values.length, 2);
  await checkin(rep({ hyperv: hv([RUNNING, ORPHAN]) }));
  await checkin(rep({ hyperv: hv([ORPHAN, RUNNING]) }));
  assert.equal(hvChats().length, 1, 'no repeat');
  assert.equal(activities('hyperv_avhdx_found').length, 1);
  assert.equal(emails.length, 0, 'email is off by default');
});

await test('message leads with the VM running from a checkpoint file', async () => {
  seed();
  await checkin(rep({ hyperv: hv([ORPHAN, RUNNING]) }));
  const raw = hvChats()[0].raw;
  const body = hvChats()[0].body;
  assert.match(body.text, /VM running from a checkpoint file on SAMPLE-HV01/);
  const widgets = body.cardsV2[0].card.sections[0].widgets;
  const running = widgets.find((w) => w.decoratedText?.topLabel === 'Running from a checkpoint file');
  assert.ok(running, 'running widget present');
  assert.match(running.decoratedText.text, /^SQL01 is running from a checkpoint file: D:\\Hyper-V\\Virtual Hard Disks\\SQL01_C_00000001-1111-4222-8333-444455556666\.avhdx, 185 checkpoint files, oldest 2026-06-01, 900 GB total/);
  const idxRunning = widgets.indexOf(running);
  const idxFiles = widgets.findIndex((w) => w.decoratedText?.topLabel === 'Files');
  assert.ok(idxRunning < idxFiles, 'running line comes before the file list');
  assert.match(raw, /broken chain/);
  assert.equal(body.cardsV2[0].card.header.subtitle, 'Sample Client');
});

await test('re-fires on a new file; a file going away does not fire', async () => {
  seed();
  await checkin(rep({ hyperv: hv([RUNNING]) }));
  assert.equal(hvChats().length, 1);
  await checkin(rep({ hyperv: hv([RUNNING, ORPHAN]) }));
  assert.equal(hvChats().length, 2, 'new path fires');
  assert.equal(activities('hyperv_avhdx_found').length, 2);
  await checkin(rep({ hyperv: hv([RUNNING]) }));
  assert.equal(hvChats().length, 2, 'removal alone is silent');
  await checkin(rep({ hyperv: hv([RUNNING, ORPHAN]) }));
  assert.equal(hvChats().length, 3, 'back again counts as new');
});

await test('a file crossing 24 hours fires; younger ones never do', async () => {
  seed();
  await checkin(rep({ hyperv: hv([file('young.avhdx', { ageHours: 3 })]) }));
  assert.equal(hvChats().length, 0);
  await checkin(rep({ hyperv: hv([file('young.avhdx', { ageHours: 25 })]) }));
  assert.equal(hvChats().length, 1);
});

await test('weekly reminder while files remain, without a new activity entry', async () => {
  seed();
  await checkin(rep({ hyperv: hv([ORPHAN]) }));
  patchDoc(AGENT, { hypervAvhdxLastNotifiedAt: new Date(Date.now() - 6 * 86400e3).toISOString() });
  await checkin(rep({ hyperv: hv([ORPHAN]) }));
  assert.equal(hvChats().length, 1, '6 days: still quiet');
  patchDoc(AGENT, { hypervAvhdxLastNotifiedAt: new Date(Date.now() - 8 * 86400e3).toISOString() });
  await checkin(rep({ hyperv: hv([ORPHAN]) }));
  assert.equal(hvChats().length, 2, '8 days: reminder');
  assert.match(hvChats()[1].raw, /weekly reminder/);
  assert.equal(activities('hyperv_avhdx_found').length, 1);
  await checkin(rep({ hyperv: hv([ORPHAN]) }));
  assert.equal(hvChats().length, 2, 'reminder throttled again');
});

await test('cleared: empty list logs hyperv_avhdx_cleared once and re-arms', async () => {
  seed();
  await checkin(rep({ hyperv: hv([ORPHAN]) }));
  await checkin(rep({ hyperv: hv([]) }));
  assert.equal(activities('hyperv_avhdx_cleared').length, 1);
  const a = plain(AGENT);
  assert.deepEqual(Array.from(a.hypervAvhdxPaths), []);
  assert.equal(a.hypervAvhdxLastNotifiedAt, null);
  await checkin(rep({ hyperv: hv([]) }));
  assert.equal(activities('hyperv_avhdx_cleared').length, 1, 'only once');
  await checkin(rep({ hyperv: hv([ORPHAN]) }));
  assert.equal(hvChats().length, 2, 're-armed');
});

await test('missing or failed hyperv section keeps the state (no false cleared, no repeat)', async () => {
  seed();
  await checkin(rep({ hyperv: hv([ORPHAN]) }));
  await checkin(rep({}));
  await checkin(rep({ hyperv: { isHost: true, vms: [], avhdx: [], _error: 'Hyper-V PowerShell timed out' } }));
  assert.equal(activities('hyperv_avhdx_cleared').length, 0);
  assert.equal(plain(AGENT).hypervAvhdxPaths.length, 1);
  await checkin(rep({ hyperv: hv([ORPHAN]) }));
  assert.equal(hvChats().length, 1);
});

await test('switches: chat off sends nothing; email on sends email', async () => {
  seed();
  putDoc('settings/notifications', { webhookHypervAvhdx: false, emailHypervAvhdx: true });
  await checkin(rep({ hyperv: hv([RUNNING]) }));
  assert.equal(hvChats().length, 0);
  assert.equal(emails.length, 1);
  assert.match(emails[0].subject, /Hyper-V checkpoint files found/);
  assert.match(emails[0].html, /SQL01 is running from a checkpoint file/);
  assert.equal(activities('hyperv_avhdx_found').length, 1, 'activity still logged');
});

await test('per-endpoint mute and snooze silence it like the WSB alert', async () => {
  for (const cfg of [
    { monitorHyperv: false },
    { alertsSnoozeUntil: new Date(Date.now() + 86400e3).toISOString() },
    { eventSnoozes: { hyperv: { until: new Date(Date.now() + 86400e3).toISOString(), by: 'a', reason: 'b' } } },
    { lifecycle: 'retired' },
    { enabled: false },
    { webhookEnabled: false },
  ]) {
    resetStore();
    seed();
    putDoc(CONFIG, cfg);
    await checkin(rep({ hyperv: hv([RUNNING]) }));
    assert.equal(hvChats().length, 0, JSON.stringify(cfg));
  }
  // An expired snooze does not silence.
  resetStore();
  seed();
  putDoc(CONFIG, { eventSnoozes: { hyperv: { until: new Date(Date.now() - 1000).toISOString(), by: 'a', reason: 'b' } } });
  await checkin(rep({ hyperv: hv([RUNNING]) }));
  assert.equal(hvChats().length, 1);
});

await test('many files: 10 paths per VM, "and N more", counts and folder, chat body stays small', async () => {
  seed();
  const many = [RUNNING];
  for (let i = 2; i < 186; i++) many.push(file(`SQL01_C_${G(i)}.avhdx`, { ageHours: 4800 - i }));
  for (let i = 0; i < 30; i++) many.push(file(`GHOST${i}.avhdx`, { vmId: null, vmName: null }));
  await checkin(rep({ hyperv: hv(many) }));
  const c = hvChats()[0];
  assert.ok(c.raw.length < 16000, `chat body ${c.raw.length} bytes`);
  assert.match(c.raw, /SQL01: 185 files/);
  assert.match(c.raw, /and 175 more/);
  assert.doesNotMatch(c.raw, /GHOST/, 'files matched to no VM do not alert');
  assert.match(c.raw, /in D:\\\\Hyper-V\\\\Virtual Hard Disks/);
  assert.match(c.raw, /185 files/);
  const stored = plain(AGENT).report.hyperv;
  assert.equal(stored.avhdx.length, 200, 'stored list capped');
  assert.equal(stored.truncated, true);
  assert.equal(stored.avhdx[0].attached, true, 'attached kept first');
  assert.equal(stored.avhdxCount, 215, 'true total kept');
});

await test('capReportForStorage: attached first, then oldest; leaves other sections alone', () => {
  const list = [];
  for (let i = 0; i < 450; i++) list.push(file(`f${i}.avhdx`, { createdAt: new Date(Date.UTC(2026, 0, 1) + i * 3600e3).toISOString() }));
  list.push(file('att.avhdx', { attached: true, createdAt: '2026-12-01T00:00:00Z' }));
  const r = { system: { a: 1 }, hyperv: hv(list), wsb: { installed: true, lastJobIssues: new Array(80).fill({ component: 'x'.repeat(900), error: '80780175' }) } };
  const out = sandbox.capReportForStorage(r);
  assert.equal(out.hyperv.avhdx.length, 200);
  assert.equal(out.hyperv.avhdx[0].fileName, 'att.avhdx');
  assert.equal(out.hyperv.avhdx[1].fileName, 'f0.avhdx');
  assert.equal(out.wsb.lastJobIssues.length, 50);
  assert.equal(out.wsb.lastJobIssues[0].component.length, 500);
  assert.equal(r.hyperv.avhdx.length, 451, 'input not mutated');
  assert.equal(out.system, r.system);
});

await test('non-host endpoints: isHost false writes empty state and never alerts', async () => {
  seed();
  await checkin(rep({ hyperv: { isHost: false } }));
  assert.equal(hvChats().length, 0);
  assert.deepEqual(Array.from(plain(AGENT).hypervAvhdxPaths), []);
});

// ----- Hyper-V: alert only while the VM is running (worker 0.7.1) -----
const VM_OFF = { ...VM_SQL, id: 'vm-2', name: 'ARCHIVE01', state: 'Off', uptimeSec: 0, runningOnAvhdx: false, avhdxCount: 2 };
const OFF_A = file(`ARCHIVE01_D_${G(11)}.avhdx`, { vmId: 'vm-2', vmName: 'ARCHIVE01', verdict: 'backup_leftover' });
const OFF_B = file(`ARCHIVE01_D_${G(12)}.avhdx`, { vmId: 'vm-2', vmName: 'ARCHIVE01', verdict: 'orphaned' });
const withState = (vm, state) => ({ ...vm, state });

await test('state rule: running, starting, resuming, reset count; off, saved, paused, stopping, missing do not', () => {
  const yes = ['Running', 'running', 'Starting', 'Resuming', 'Reset', 'RunningCritical'];
  const no = ['Off', 'Saved', 'Paused', 'Stopping', 'Saving', 'Pausing', 'FastSaved', 'OffCritical', 'Other', '', null, undefined];
  for (const s of yes) assert.equal(sandbox.avhdxAlertable({ state: s }), true, String(s));
  for (const s of no) assert.equal(sandbox.avhdxAlertable({ state: s }), false, String(s));
  assert.equal(sandbox.avhdxAlertable(null), false, 'no VM');
});

await test('running VM with AVHDX files alerts', async () => {
  seed();
  await checkin(rep({ hyperv: hv([RUNNING, ORPHAN]) }));
  assert.equal(hvChats().length, 1);
  assert.equal(activities('hyperv_avhdx_found').length, 1);
});

await test('off VM with AVHDX files does not alert', async () => {
  seed();
  await checkin(rep({ hyperv: hv([OFF_A, OFF_B], [VM_OFF]) }));
  assert.equal(hvChats().length, 0);
  assert.equal(activities('hyperv_avhdx_found').length, 0);
  assert.deepEqual(Array.from(plain(AGENT).hypervAvhdxPaths), []);
  assert.equal(plain(AGENT).report.hyperv.avhdx.length, 2, 'files are still stored for the panel');
});

await test('missing state, or no VM at all, does not alert', async () => {
  seed();
  await checkin(rep({ hyperv: hv([OFF_A], [withState(VM_OFF, null)]) }));
  await checkin(rep({ hyperv: hv([file('LOOSE.avhdx', { vmId: null, vmName: null })], [VM_OFF]) }));
  assert.equal(hvChats().length, 0);
});

await test('mixed host: alerts only for the running VM and names only it', async () => {
  seed();
  await checkin(rep({ hyperv: hv([RUNNING, ORPHAN, OFF_A, OFF_B], [VM_SQL, VM_OFF]) }));
  assert.equal(hvChats().length, 1);
  const raw = hvChats()[0].raw;
  assert.match(raw, /SQL01/);
  assert.doesNotMatch(raw, /ARCHIVE01/);
  assert.match(raw, /2 files/);
  assert.equal(plain(AGENT).hypervAvhdxPaths.length, 2, 'only the running VM is tracked');
});

await test('off, then started: alerts at the next report', async () => {
  seed();
  await checkin(rep({ hyperv: hv([OFF_A, OFF_B], [VM_OFF]) }));
  assert.equal(hvChats().length, 0);
  await checkin(rep({ hyperv: hv([OFF_A, OFF_B], [withState(VM_OFF, 'Running')]) }));
  assert.equal(hvChats().length, 1, 'first alert after the VM starts');
  assert.match(hvChats()[0].raw, /ARCHIVE01/);
  assert.equal(activities('hyperv_avhdx_found').length, 1);
});

await test('running, then shut down: stops alerting and the entry says the files are still there', async () => {
  seed();
  await checkin(rep({ hyperv: hv([OFF_A, OFF_B], [withState(VM_OFF, 'Running')]) }));
  assert.equal(hvChats().length, 1);
  await checkin(rep({ hyperv: hv([OFF_A, OFF_B], [VM_OFF]) }));
  assert.equal(hvChats().length, 1, 'no message when the VM stops');
  const cleared = activities('hyperv_avhdx_cleared');
  assert.equal(cleared.length, 1);
  assert.equal(cleared[0].details.reason, 'not_running');
  assert.equal(cleared[0].details.stillListed, 2);
  // Started again: alerts again, not held back by the old state.
  await checkin(rep({ hyperv: hv([OFF_A, OFF_B], [withState(VM_OFF, 'Running')]) }));
  assert.equal(hvChats().length, 2);
});

await test('files merged away: the cleared entry says the files are gone', async () => {
  seed();
  await checkin(rep({ hyperv: hv([RUNNING]) }));
  await checkin(rep({ hyperv: hv([]) }));
  const cleared = activities('hyperv_avhdx_cleared');
  assert.equal(cleared.length, 1);
  assert.equal(cleared[0].details.reason, 'files_gone');
  assert.equal(cleared[0].details.listedCount, 0);
});

await test('one of two running VMs shuts down: silent, and the other stays tracked', async () => {
  seed();
  await checkin(rep({ hyperv: hv([RUNNING, OFF_A], [VM_SQL, withState(VM_OFF, 'Running')]) }));
  assert.equal(hvChats().length, 1);
  await checkin(rep({ hyperv: hv([RUNNING, OFF_A], [VM_SQL, VM_OFF]) }));
  assert.equal(hvChats().length, 1);
  assert.equal(activities('hyperv_avhdx_cleared').length, 0);
  assert.equal(plain(AGENT).hypervAvhdxPaths.length, 1);
});

// ----- WSB completed with warnings -----
const ISSUES = [
  { component: 'SQL01', error: '80780175', errorMessage: 'Component was skipped from volume shadow copy.', detailedError: '800423F3', detailedMessage: 'The writer experienced a transient error.', logFile: 'C:\\Windows\\Logs\\WindowsServerBackup\\Backup_Error-15-12-2026_23-00-00.log', at: '2026-12-16T04:10:00Z' },
  { component: 'DC01', error: '800423F4', errorMessage: "Could not create backup checkpoint for virtual machine 'DC01'", detailedError: '80042336', detailedMessage: null, logFile: 'x', at: '2026-12-16T04:10:00Z', writer: 'Microsoft Hyper-V VSS Writer', applicationResult: '80004005' },
];
function wsb(lastBackupTime, extra = {}) {
  return {
    installed: true, lastBackupTime, lastBackupResult: 'Success', lastSuccessfulBackup: lastBackupTime,
    detail: null, recentJobs: [], targets: [], backupsByTarget: [],
    lastJobIssues: ISSUES, lastJobWarnings: true, ...extra,
  };
}
const JOB1 = '2026-12-15T23:00:00.0000000-05:00';
const JOB2 = '2026-12-16T23:00:00.0000000-05:00';

await test('warnings alert once per job, with decoded reasons and component names', async () => {
  seed();
  await checkin(rep({ wsb: wsb(JOB1) }));
  assert.equal(warnChats().length, 1);
  const raw = warnChats()[0].raw;
  assert.match(raw, /SQL01: Component was skipped from the shadow copy, so it is not in this backup \(80780175\); Transient writer error; a retry may succeed \(800423F3\)/);
  assert.match(raw, /DC01: Non-retryable writer error \(for Hyper-V: could not create the backup checkpoint\) \(800423F4\); Partial writer failure/);
  assert.match(raw, /SQL01, DC01/);
  assert.ok(store.get(AGENT).fields.wsbWarningsJobAt.timestampValue, 'job key stored as timestampValue');
  await checkin(rep({ wsb: wsb(JOB1) }));
  await checkin(rep({ wsb: wsb(JOB1) }));
  assert.equal(warnChats().length, 1, 'same job: no repeat');
  assert.equal(activities('wsb_warnings').length, 1);
  await checkin(rep({ wsb: wsb(JOB2) }));
  assert.equal(warnChats().length, 2, 'next job with warnings fires');
});

await test('warnings flag without parsed issues still alerts; clean job does not', async () => {
  seed();
  await checkin(rep({ wsb: wsb(JOB1, { lastJobIssues: [], lastJobWarnings: false }) }));
  assert.equal(warnChats().length, 0, 'clean job');
  await checkin(rep({ wsb: wsb(JOB2, { lastJobIssues: [], lastJobWarnings: true, detail: 'Some components backed up were inconsistent.' }) }));
  assert.equal(warnChats().length, 1);
  assert.match(warnChats()[0].raw, /inconsistent/);
});

await test('a failed job gets the failure alert only, never the warnings alert', async () => {
  seed();
  await checkin(rep({ wsb: wsb(JOB1, { lastBackupResult: 'Generic failure (E_FAIL)' }) }));
  assert.equal(warnChats().length, 0);
  assert.equal(chats.filter((c) => c.event === 'wsb_backup_failed').length, 1);
});

await test('warnings alert mentions flagged checkpoint files on the same host', async () => {
  seed();
  await checkin(rep({ wsb: wsb(JOB1), hyperv: hv([RUNNING]) }));
  assert.equal(warnChats().length, 1);
  assert.match(warnChats()[0].raw, /This host also has 1 Hyper-V checkpoint file older than a day on running virtual machines: D:\\\\Hyper-V\\\\Virtual Hard Disks\\\\SQL01_C_00000001/);
  resetStore();
  seed();
  await checkin(rep({ wsb: wsb(JOB1) }));
  assert.doesNotMatch(warnChats()[0].raw, /checkpoint file older/);
});

await test('warnings switches and mute', async () => {
  seed();
  putDoc('settings/notifications', { webhookWsbWarnings: false, emailWsbWarnings: true });
  await checkin(rep({ wsb: wsb(JOB1) }));
  assert.equal(warnChats().length, 0);
  assert.equal(emails.length, 1);
  assert.match(emails[0].subject, /completed with warnings/);
  resetStore();
  seed();
  putDoc(CONFIG, { monitorWsb: false });
  await checkin(rep({ wsb: wsb(JOB1) }));
  assert.equal(warnChats().length, 0);
  resetStore();
  seed();
  putDoc(CONFIG, { eventSnoozes: { wsb: { until: new Date(Date.now() + 86400e3).toISOString(), by: 'a', reason: 'b' } } });
  await checkin(rep({ wsb: wsb(JOB1) }));
  assert.equal(warnChats().length, 0);
  resetStore();
  seed();
  await checkin(rep({ wsb: wsb(JOB1) }));
  assert.equal(emails.length, 0, 'warnings email off by default');
});

await test('decideWsbWarningsAlert is per job and ignores timestamp formatting', () => {
  const d = (w, prev) => sandbox.decideWsbWarningsAlert({ wsb: w, prevJobAt: prev });
  assert.equal(d(wsb(JOB1), null).fire, true);
  assert.equal(d(wsb(JOB1), '2026-12-16T04:00:00Z').fire, false, 'same instant, different format');
  assert.equal(d(wsb(JOB2), '2026-12-16T04:00:00Z').fire, true);
  assert.equal(d(wsb(JOB1, { installed: false }), null).fire, false);
  assert.equal(d(wsb(null), null).fire, false);
});

await test('code helper mirrors the agent table', () => {
  assert.match(sandbox.describeWsbCode('0x80780175'), /skipped/);
  assert.match(sandbox.describeWsbCode('800423f2'), /timed out/);
  assert.match(sandbox.describeWsbCode('800423F0'), /Inconsistent/);
  assert.match(sandbox.describeWsbCode('80004005'), /Unspecified/);
  assert.equal(sandbox.describeWsbCode('12345678'), null);
});

await test('WSB warnings line leaves out files on a VM that is off', async () => {
  seed();
  await checkin(rep({ wsb: wsb(JOB1), hyperv: hv([OFF_A], [VM_OFF]) }));
  assert.equal(warnChats().length, 1);
  assert.doesNotMatch(warnChats()[0].raw, /checkpoint file/);
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exitCode = 1;
