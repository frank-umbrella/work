// Tests for Dell hardware health (worker 0.7.0, agent 0.14.59):
// report.omsa.hardware state changes, hardware log events (kind
// "hardware"), hw_<category> activity, per-category per-channel
// switches, throttle, baseline and old-event suppression.
// Run with plain node from the worker folder:
//   node test/hardware-alerts.test.mjs
//
// Same harness as hyperv-wsb-alerts.test.mjs: src/index.js in a vm
// context, jose stubbed, Firestore an in-memory map that encodes with the
// worker's own jsToFsValue so ISO strings come back as timestampValue.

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
function plain(path) {
  const d = store.get(path);
  if (!d) return null;
  const out = {};
  for (const [k, v] of Object.entries(d.fields)) out[k] = sandbox.fsDecodeField(v);
  return out;
}
function activities(prefix = 'hw_') {
  const out = [];
  for (const [path] of store) {
    if (!path.startsWith('activity/')) continue;
    const doc = plain(path);
    if (String(doc.type).startsWith(prefix)) out.push(doc);
  }
  return out;
}
function eventDocs() {
  return [...store.keys()].filter((p) => p.startsWith(`agents/${PC}/events/`));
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
sandbox.firestoreCreateDocsIfAbsent = async (_env, _tok, docs) => docs.map((d) => {
  if (store.has(d.path)) return 'exists';
  store.set(d.path, { fields: JSON.parse(JSON.stringify(d.fields)) });
  return 'created';
});
sandbox.firestoreEndpointEventsBetween = async () => [];
sandbox.firestoreOldEndpointEventPaths = async () => [];
sandbox.firestoreDeleteDocs = async () => {};
if (typeof sandbox.firestoreRunQuery === 'function') sandbox.firestoreRunQuery = async () => [];

const ENV = { FIREBASE_PROJECT_ID: 'sample-project', ALLOWED_ORIGINS: 'https://dash.example', RESEND_API_KEY: 'sample-key', ALERT_EMAIL_TO: 'ops@example.com' };
const PC = 'sample-pc-0001';
const AGENT = `agents/${PC}`;
const CONFIG = `agents/${PC}/config/current`;

function makeCtx() {
  const pending = [];
  return { pending, waitUntil(p) { pending.push(Promise.resolve(p).catch(() => {})); } };
}

async function post(path, body) {
  const ctx = makeCtx();
  const req = new Request(`https://worker.example${path}`, {
    method: 'POST',
    headers: { Authorization: 'Bearer install-token', 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const resp = await sandbox.__worker.fetch(req, ENV, ctx);
  await Promise.all(ctx.pending);
  const json = await resp.json();
  assert.equal(resp.status, 200, `${path} status ${resp.status}: ${JSON.stringify(json)}`);
  return json;
}

const checkin = (report, events) => post('/checkin', {
  pcId: PC, hostname: 'SAMPLE-SRV01', client: 'Sample Client', agentVersion: '0.14.59', report,
  ...(events ? { events } : {}),
});
const sendEvents = (events) => post('/events', { pcId: PC, hostname: 'SAMPLE-SRV01', agentVersion: '0.14.59', events });

function seed() {
  putDoc(AGENT, {
    hostname: 'SAMPLE-SRV01', client: 'Sample Client', agentVersion: '0.14.59',
    externalIp: '203.0.113.10', lastCheckin: '2026-12-10T10:00:00.000Z', intakeEmailSent: true,
  });
  putDoc('settings/webhook', { url: URL_GCHAT });
}
function switches(map) {
  putDoc('settings/notifications', { hardwareAlerts: map });
}

// ----- Report builders -----
const C = (category, name, status, state = null, detail = null) => ({ category, name, status, state, detail });
const HEALTHY = [
  C('memory', 'A1', 'ok', 'Ok', '16384 MB'),
  C('memory', 'B3', 'ok', 'Ok', '16384 MB'),
  C('power', 'PS1', 'ok', 'Presence Detected'),
  C('power', 'PS2', 'ok', 'Presence Detected'),
  C('fan', 'System Board Fan1A', 'ok', '5880 RPM'),
  C('temperature', 'System Board Inlet Temp', 'ok', '22.0 C'),
];
function withStatus(list, name, status, state) {
  return list.map((c) => (c.name === name ? { ...c, status, state: state ?? c.state } : c));
}
function hw(components) {
  const categories = {};
  for (const c of components) {
    const r = { ok: 0, unknown: 1, warning: 2, critical: 3 };
    if (categories[c.category] === undefined || r[c.status] > r[categories[c.category]]) categories[c.category] = c.status;
  }
  return { collectedAt: '2026-12-16T10:00:00Z', source: 'omsa', overall: 'ok', categories, components };
}
const BASE_REPORT = {
  collectedAt: '2026-12-16T10:00:00Z',
  system: { hostname: 'SAMPLE-SRV01' },
  network: { externalIp: '203.0.113.10' },
};
const rep = (components, omsaExtra = {}) => ({
  ...BASE_REPORT,
  omsa: { installed: true, version: '11.0.1', healthRollup: 'ok', controllers: [], physicalDisks: [], virtualDisks: [], hardware: hw(components), ...omsaExtra },
});

let seq = 0;
const minsAgo = (m) => new Date(Date.now() - m * 60000).toISOString();
function hwEvent(category, severity, component, minAgo = 5, extra = {}) {
  seq++;
  return {
    id: `hw-${1000 + seq}-${Date.now()}${seq}`,
    at: minsAgo(minAgo),
    kind: 'hardware',
    cause: `${category} ${severity}`,
    detail: {
      category, severity, source: 'omsa', eventId: 1403, component,
      message: `Memory device status is non-critical Memory device location: ${component}`,
      cleared: false, ...extra,
    },
  };
}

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
const hwChats = () => chats.filter((c) => c.event === 'hardware_alert');

// ----- Defaults -----
await test('switches are all off by default, per category and channel', () => {
  const p = sandbox.notificationPrefsFromDoc(null);
  for (const cat of ['memory', 'power', 'fan', 'temperature', 'voltage', 'processor', 'battery', 'intrusion', 'storage', 'other']) {
    assert.deepEqual({ ...p.hardwareAlerts[cat] }, { webhook: false, email: false }, cat);
  }
  const doc = { fields: { hardwareAlerts: sandbox.jsToFsValue({ memory: { webhook: true }, fan: { email: 'yes' } }) } };
  const q = sandbox.notificationPrefsFromDoc(doc);
  assert.deepEqual({ ...q.hardwareAlerts.memory }, { webhook: true, email: false });
  assert.deepEqual({ ...q.hardwareAlerts.fan }, { webhook: false, email: false }, 'only a real true');
});

// ----- Baseline -----
await test('baseline: non-ok parts get one entry each, nothing sent with switches off, never repeated', async () => {
  seed();
  let list = withStatus(HEALTHY, 'B3', 'warning', 'Pre-failure');
  list = withStatus(list, 'PS2', 'critical', 'Presence Detected, Failure Detected, AC Lost');
  await checkin(rep(list));
  const a = activities();
  assert.equal(a.length, 2);
  const mem = a.find((x) => x.type === 'hw_memory');
  assert.deepEqual({ ...mem.details }, {
    severity: 'warning', source: 'omsa', component: 'B3', state: 'Pre-failure',
    message: '16384 MB', eventId: null, cleared: false, at: null,
  });
  assert.equal(a.find((x) => x.type === 'hw_power').details.severity, 'critical');
  assert.equal(hwChats().length + emails.length, 0, 'all switches off');
  const raw = store.get(AGENT).fields.hwAlertState.mapValue.fields;
  assert.ok(raw.baselineAt.timestampValue, 'baselineAt stored as a timestamp');
  for (let i = 0; i < 3; i++) await checkin(rep(list));
  assert.equal(activities().length, 2, 'no entry per check-in');
});

await test('baseline with the switch on sends one message, once', async () => {
  seed();
  switches({ memory: { webhook: true } });
  const list = withStatus(withStatus(HEALTHY, 'B3', 'warning', 'Pre-failure'), 'PS2', 'critical', 'Lost');
  await checkin(rep(list));
  await checkin(rep(list));
  await checkin(rep(list));
  assert.equal(hwChats().length, 1);
  const raw = hwChats()[0].raw;
  assert.match(raw, /B3: pre-failure \(Memory\)/);
  assert.doesNotMatch(raw, /PS2/, 'power switch is off');
  assert.equal(hwChats()[0].body.cardsV2[0].card.header.subtitle, 'Sample Client');
  assert.match(hwChats()[0].body.text, /Dell hardware alert on SAMPLE-SRV01: B3: pre-failure/);
});

// ----- Transitions -----
await test('ok -> warning -> critical -> ok: entries for each, cleared on recovery, one message per status', async () => {
  seed();
  switches({ memory: { webhook: true } });
  await checkin(rep(HEALTHY));
  assert.equal(activities().length, 0, 'healthy baseline is silent');
  await checkin(rep(withStatus(HEALTHY, 'B3', 'warning', 'Pre-failure')));
  await checkin(rep(withStatus(HEALTHY, 'B3', 'warning', 'Pre-failure')));
  await checkin(rep(withStatus(HEALTHY, 'B3', 'critical', 'Failed')));
  await checkin(rep(withStatus(HEALTHY, 'B3', 'critical', 'Failed')));
  await checkin(rep(HEALTHY));
  await checkin(rep(HEALTHY));
  const a = activities().map((x) => [x.details.severity, x.details.cleared]);
  assert.deepEqual(a.sort(), [['critical', false], ['info', true], ['warning', false]].sort());
  assert.equal(hwChats().length, 3, 'warning, critical, back to normal');
  assert.match(hwChats()[2].raw, /B3: back to normal/);
  assert.match(hwChats()[2].body.text, /Dell hardware back to normal/);
});

await test('critical -> warning is quiet; an unknown reading changes nothing', async () => {
  seed();
  switches({ memory: { webhook: true } });
  await checkin(rep(HEALTHY));
  await checkin(rep(withStatus(HEALTHY, 'B3', 'critical', 'Failed')));
  await checkin(rep(withStatus(HEALTHY, 'B3', 'warning', 'Pre-failure')));
  await checkin(rep(withStatus(HEALTHY, 'B3', 'unknown', null)));
  assert.equal(activities().length, 1);
  assert.equal(hwChats().length, 1);
  await checkin(rep(withStatus(HEALTHY, 'B3', 'critical', 'Failed')));
  assert.equal(activities().length, 1, 'back up to critical within a day: already in the feed');
  assert.equal(hwChats().length, 1, 'already told about critical');
});

await test('weekly reminder while still non-ok, without a new activity entry (pure)', () => {
  const now = Date.UTC(2026, 11, 16, 12);
  const prefs = { hardwareAlerts: { power: { webhook: true, email: false } } };
  const channels = { webhook: true, email: true };
  const hwBad = hw(withStatus(HEALTHY, 'PS2', 'critical', 'Lost'));
  const d1 = sandbox.decideHardwareAlerts({ prevState: null, hardware: hwBad, events: [], prefs, channels, nowMs: now });
  assert.equal(d1.notify.length, 1);
  assert.equal(d1.entries.length, 1);
  const rt = (s) => JSON.parse(JSON.stringify(s));
  const d2 = sandbox.decideHardwareAlerts({ prevState: rt(d1.nextState), hardware: hwBad, events: [], prefs, channels, nowMs: now + 6 * 86400e3 });
  assert.equal(d2.notify.length, 0, '6 days: quiet');
  assert.equal(d2.changed, false, 'nothing to write');
  const d3 = sandbox.decideHardwareAlerts({ prevState: rt(d2.nextState), hardware: hwBad, events: [], prefs, channels, nowMs: now + 8 * 86400e3 });
  assert.equal(d3.notify.length, 1, '8 days: reminder');
  assert.equal(d3.notify[0].reminder, true);
  assert.equal(d3.entries.length, 0);
  const p = sandbox.hardwareAlertPayload({ pcId: 'x', hostname: 'h', client: 'c', list: d3.notify, nowIso: 'n' });
  assert.match(p.lines[0], /PS2: lost \(Power supply, weekly reminder\)/);
  const d4 = sandbox.decideHardwareAlerts({ prevState: rt(d3.nextState), hardware: hwBad, events: [], prefs, channels, nowMs: now + 9 * 86400e3 });
  assert.equal(d4.notify.length, 0, 'throttled again');
});

await test('reminder after 7 days end to end (stored state read back as timestamps)', async () => {
  seed();
  switches({ power: { webhook: true } });
  const bad = withStatus(HEALTHY, 'PS2', 'critical', 'Lost');
  await checkin(rep(bad));
  assert.equal(hwChats().length, 1);
  // Age the stored notifiedAt by 8 days.
  const st = sandbox.hwStateFromDoc(store.get(AGENT).fields.hwAlertState);
  for (const it of st.items) if (it.notifiedAt) it.notifiedAt = new Date(Date.now() - 8 * 86400e3).toISOString();
  putDoc(AGENT, { ...plain(AGENT), hwAlertState: st });
  await checkin(rep(bad));
  assert.equal(hwChats().length, 2);
  assert.match(hwChats()[1].raw, /weekly reminder/);
  await checkin(rep(bad));
  assert.equal(hwChats().length, 2);
  assert.equal(activities().length, 1);
});

// ----- Log events -----
await test('log event and state change in the same check-in make one entry with the log text', async () => {
  seed();
  await checkin(rep(HEALTHY));
  await checkin(rep(withStatus(HEALTHY, 'B3', 'warning', 'Pre-failure')), [hwEvent('memory', 'warning', 'DIMM_B3')]);
  const a = activities();
  assert.equal(a.length, 1);
  assert.equal(a[0].type, 'hw_memory');
  assert.equal(a[0].details.eventId, 1403);
  assert.match(a[0].details.message, /Memory device location: DIMM_B3/);
  assert.equal(a[0].details.state, 'Pre-failure');
  assert.equal(eventDocs().length, 1, 'event stored for the endpoint list');
});

await test('log event first via /events, state change at the next check-in: still one entry and one message', async () => {
  seed();
  switches({ memory: { webhook: true, email: true } });
  await checkin(rep(HEALTHY));
  await sendEvents([hwEvent('memory', 'warning', 'DIMM_B3')]);
  assert.equal(activities().length, 1);
  assert.equal(hwChats().length, 1);
  assert.equal(emails.length, 1);
  assert.match(emails[0].subject, /Dell hardware alert/);
  await checkin(rep(withStatus(HEALTHY, 'B3', 'warning', 'Pre-failure')));
  assert.equal(activities().length, 1, 'state change already reported');
  assert.equal(hwChats().length, 1);
  assert.equal(emails.length, 1);
});

await test('log events alone (iDRAC host without OMSA state): entry, message, dedupe, cleared', async () => {
  seed();
  switches({ power: { webhook: true } });
  const ev = hwEvent('power', 'critical', 'PS 2', 5, { source: 'idrac', eventId: 2, message: 'PSU0003: The power input for power supply 2 is lost.' });
  await sendEvents([ev]);
  assert.equal(activities().length, 1);
  assert.equal(activities()[0].details.source, 'idrac');
  assert.equal(hwChats().length, 1);
  await sendEvents([ev]);
  assert.equal(activities().length, 1, 'a resend is a duplicate');
  await sendEvents([hwEvent('power', 'critical', 'PS 2', 3)]);
  assert.equal(activities().length, 1, 'same part, same status, within the window');
  assert.equal(hwChats().length, 1);
  await sendEvents([hwEvent('power', 'info', 'PS 2', 1, { cleared: true, message: 'Power supply returned to normal' })]);
  assert.equal(activities().length, 2);
  assert.equal(activities().find((x) => x.details.cleared).details.severity, 'info');
  assert.equal(hwChats().length, 2, 'one back-to-normal line after a sent alert');
  assert.match(hwChats()[1].raw, /PS 2: back to normal/);
});

await test('backfilled events older than 24 hours are stored but make no activity or message', async () => {
  seed();
  switches({ memory: { webhook: true } });
  await checkin(rep(HEALTHY), [hwEvent('memory', 'critical', 'DIMM_A1', 30 * 60), hwEvent('memory', 'warning', 'DIMM_B3', 6 * 24 * 60)]);
  assert.equal(eventDocs().length, 2);
  assert.equal(activities().length, 0);
  assert.equal(hwChats().length, 0);
  const stored = plain(store.has(eventDocs()[0]) ? eventDocs()[0] : null);
  assert.equal(stored.kind, 'hardware');
  assert.equal(stored.detail.category, 'memory');
});

await test('event sanitizing: 300-char message, unknown category -> other, cleared forces info', () => {
  const now = Date.now();
  const s = sandbox.sanitizeEndpointEvent({
    id: 'hw-1-2', at: new Date(now - 60000).toISOString(), kind: 'hardware', cause: 'x',
    detail: { category: 'gpu', severity: 'critical', source: 'other', eventId: 1404, message: 'm'.repeat(400), cleared: true },
  }, now);
  assert.equal(s.ok, true);
  assert.equal(s.ev.detail.category, 'other');
  assert.equal(s.ev.detail.severity, 'info');
  assert.equal(s.ev.detail.message.length, 300);
  assert.equal(s.ev.detail.source, undefined);
  assert.equal(s.ev.detail.eventId, 1404);
});

// ----- Switches, mute, snooze -----
await test('per-channel switches: email only, other categories stay silent', async () => {
  seed();
  switches({ memory: { email: true }, fan: { webhook: true } });
  await checkin(rep(HEALTHY));
  await checkin(rep(withStatus(HEALTHY, 'B3', 'critical', 'Failed')));
  assert.equal(hwChats().length, 0);
  assert.equal(emails.length, 1);
  assert.match(emails[0].html, /B3: failed/);
  await checkin(rep(withStatus(withStatus(HEALTHY, 'B3', 'critical', 'Failed'), 'System Board Fan1A', 'critical', '0 RPM')));
  assert.equal(hwChats().length, 1);
  assert.match(hwChats()[0].raw, /System Board Fan1A: 0 rpm/);
  assert.equal(emails.length, 1);
});

await test('endpoint webhook switch off and no email key: nothing sent, activity still logged', async () => {
  seed();
  switches({ memory: { webhook: true } });
  putDoc(CONFIG, { webhookEnabled: false });
  await checkin(rep(withStatus(HEALTHY, 'B3', 'critical', 'Failed')));
  assert.equal(hwChats().length, 0);
  assert.equal(activities().length, 1);
});

await test('mute and snooze silence activity and messages like the OMSA storage alert; retired still reports', async () => {
  const future = new Date(Date.now() + 86400e3).toISOString();
  for (const cfg of [
    { monitorOmsa: false },
    { alertsSnoozeUntil: future },
    { eventSnoozes: { hardware: { until: future, by: 'a', reason: 'b' } } },
    { enabled: false },
  ]) {
    resetStore();
    seed();
    switches({ memory: { webhook: true } });
    putDoc(CONFIG, cfg);
    await checkin(rep(withStatus(HEALTHY, 'B3', 'critical', 'Failed')), [hwEvent('memory', 'critical', 'DIMM_A1')]);
    assert.equal(hwChats().length, 0, JSON.stringify(cfg));
    assert.equal(activities().length, 0, JSON.stringify(cfg));
  }
  resetStore();
  seed();
  switches({ memory: { webhook: true } });
  putDoc(CONFIG, { eventSnoozes: { hardware: { until: new Date(Date.now() - 1000).toISOString(), by: 'a', reason: 'b' } } });
  await checkin(rep(withStatus(HEALTHY, 'B3', 'critical', 'Failed')));
  assert.equal(hwChats().length, 1, 'expired snooze');
  resetStore();
  seed();
  switches({ memory: { webhook: true } });
  putDoc(CONFIG, { lifecycle: 'retired' });
  await checkin(rep(withStatus(HEALTHY, 'B3', 'critical', 'Failed')));
  assert.equal(hwChats().length, 1, 'retired hosts still report hardware, like OMSA storage');
});

// ----- Storage -----
await test('storage: state stays with the OMSA storage alert; log events are activity-only', async () => {
  seed();
  switches({ storage: { webhook: true, email: true } });
  const list = [...HEALTHY, C('storage', 'Physical Disk 0:1:2', 'critical', 'Failed')];
  await checkin(rep(list, { healthRollup: 'bad', physicalDisks: [{ id: '0:1:2', status: 'Critical', state: 'Failed' }] }));
  assert.equal(activities('hw_storage').length, 0, 'no hw_storage from state');
  assert.equal(activities('omsa_warning').length, 1, 'old alert unchanged');
  const chatsBefore = hwChats().length;
  await checkin(rep(list, { healthRollup: 'bad' }), [hwEvent('storage', 'critical', 'Physical Disk 0:1:2', 5, { eventId: 2048 })]);
  assert.equal(activities('hw_storage').length, 1);
  assert.equal(hwChats().length, chatsBefore, 'no hardware message for storage');
  assert.equal(emails.filter((e) => /Dell hardware/.test(e.subject)).length, 0);
});

// ----- Caps and storage of the report -----
await test('caps: stored hardware keeps every problem, 64 per category, 300 in all', async () => {
  const comps = [];
  for (let i = 0; i < 100; i++) comps.push(C('memory', `D${i}`, 'ok', 'Ok', 'x'.repeat(500)));
  comps.push(C('memory', 'BAD', 'critical', 'Failed'));
  for (const cat of ['fan', 'temperature', 'voltage', 'power', 'processor']) {
    for (let i = 0; i < 70; i++) comps.push(C(cat, `${cat}${i}`, 'ok', 'Ok'));
  }
  comps.push(C('gpu', 'nope', 'critical'));
  const out = sandbox.capHardwareForStorage({ ...hw(comps), categories: { memory: 'critical', gpu: 'critical' } });
  assert.equal(out.components.length, 300);
  assert.equal(out.truncated, true);
  assert.deepEqual({ ...out.categories }, { memory: 'critical' });
  const mem = out.components.filter((c) => c.category === 'memory');
  assert.equal(mem.length, 64);
  assert.ok(mem.some((c) => c.name === 'BAD'));
  assert.equal(mem[0].detail.length, 200);
  seed();
  await checkin(rep(comps));
  const stored = plain(AGENT).report.omsa.hardware;
  assert.equal(stored.components.length, 300);
  assert.equal(stored.truncated, true);
});

await test('caps: one check-in writes at most 50 activity entries; state items capped at 300', () => {
  const comps = [];
  for (let i = 0; i < 400; i++) comps.push(C(i % 2 ? 'fan' : 'temperature', `p${i}`, 'warning', 'Bad'));
  const d = sandbox.decideHardwareAlerts({ prevState: null, hardware: hw(comps), events: [], prefs: {}, channels: {}, nowMs: Date.now() });
  assert.equal(d.entries.length, 50);
  assert.equal(d.nextState.items.length, 300);
  assert.equal(d.notify.length, 0);
});

await test('older agents (no hardware) and thin reports leave the state alone', async () => {
  seed();
  await checkin(rep(withStatus(HEALTHY, 'B3', 'warning', 'Pre-failure')));
  const before = JSON.stringify(store.get(AGENT).fields.hwAlertState);
  await checkin({ ...BASE_REPORT, omsa: { installed: true, healthRollup: 'ok' } });
  await checkin({ ...BASE_REPORT, omsa: { installed: true, healthRollup: 'ok', hardware: { components: [], _error: 'omreport chassis returned nothing' } } });
  assert.equal(JSON.stringify(store.get(AGENT).fields.hwAlertState), before);
  await checkin(rep(withStatus(HEALTHY, 'B3', 'warning', 'Pre-failure')));
  assert.equal(activities().length, 1);
});

await test('a part that disappears from its category is forgotten without an entry', async () => {
  seed();
  await checkin(rep(withStatus(HEALTHY, 'PS2', 'critical', 'Lost')));
  await checkin(rep(HEALTHY.filter((c) => c.name !== 'PS2')));
  assert.equal(activities().length, 1);
  const st = sandbox.hwStateFromDoc(store.get(AGENT).fields.hwAlertState);
  assert.ok(!st.items.some((i) => i.component === 'PS2'));
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exitCode = 1;
