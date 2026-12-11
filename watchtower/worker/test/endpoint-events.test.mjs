// Tests for the endpoint event log (worker 0.4.0): POST /events, events
// on /checkin, sanitizing, create-if-absent storage, the fleet activity
// mirror, the two default-off alert switches and retention.
// Run with plain node from the worker folder:
//   node test/endpoint-events.test.mjs
//
// Same approach as enable-logmein.test.mjs: src/index.js runs in a vm
// context with `jose` stubbed; auth, token and Firestore helpers are
// swapped for in-memory fakes. fetch is faked too and only ever sees the
// email (Resend) and webhook calls, which are counted. No network.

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

const URL_GCHAT = 'https://chat.googleapis.com/v1/spaces/SAMPLE/messages?key=k&token=t';
const fetchCalls = [];
const fakeFetch = async (url, init) => {
  const u = String(url);
  fetchCalls.push({ url: u, body: init && init.body ? JSON.parse(init.body) : null });
  return new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } });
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
let failNextBatch = false;
function resetStore() {
  store = new Map();
  fetchCalls.length = 0;
  failNextBatch = false;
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
function eventDocs(pc = PC) {
  return [...store.keys()].filter((p) => p.startsWith(`agents/${pc}/events/`));
}
function activities() {
  return [...store.keys()].filter((p) => p.startsWith('activity/')).map(plain);
}
const webhookCalls = () => fetchCalls.filter((c) => c.url.startsWith('https://chat.googleapis.com'));
const emailCalls = () => fetchCalls.filter((c) => c.url.startsWith('https://api.resend.com'));

sandbox.getServiceAccountToken = async () => 'fake-access-token';
sandbox.validateToken = async (tok) => (tok === 'install-token'
  ? { ok: true, client: 'Sample Client', clientId: 'c1', legacy: false }
  : { ok: false, reason: 'unknown' });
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
sandbox.firestoreCreateDocsIfAbsent = async (_env, _tok, docs) => {
  if (failNextBatch) { failNextBatch = false; throw new Error('Firestore batchWrite failed: 503 simulated'); }
  return docs.map((d) => {
    if (store.has(d.path)) return 'exists';
    store.set(d.path, { fields: JSON.parse(JSON.stringify(d.fields)) });
    return 'created';
  });
};
sandbox.firestoreEndpointEventsBetween = async (_env, _tok, pcId, fromIso, toIso) => {
  const a = Date.parse(fromIso); const b = Date.parse(toIso);
  return eventDocs(pcId).map(plain).filter((d) => {
    const t = Date.parse(d.ts); return t >= a && t <= b;
  }).map((d) => ({ kind: d.kind, at: d.ts }));
};
let retentionQueries = 0;
sandbox.firestoreOldEndpointEventPaths = async (_env, _tok, pcId, cutoffIso, limit) => {
  retentionQueries++;
  const c = Date.parse(cutoffIso);
  return eventDocs(pcId)
    .map((p) => ({ p, t: Date.parse(plain(p).ts) }))
    .filter((x) => x.t < c)
    .sort((x, y) => x.t - y.t)
    .slice(0, limit)
    .map((x) => x.p);
};
let lastDeleteCount = 0;
sandbox.firestoreDeleteDocs = async (_env, _tok, paths) => {
  lastDeleteCount = paths.length;
  for (const p of paths) store.delete(p);
};
if (typeof sandbox.firestoreRunQuery === 'function') sandbox.firestoreRunQuery = async () => [];

const ENV = { FIREBASE_PROJECT_ID: 'sample-project', ALLOWED_ORIGINS: 'https://dash.example' };
const ENV_MAIL = { ...ENV, RESEND_API_KEY: 'test-resend-key', ALERT_TO: 'alerts@example.com' };
const PC = 'sample-pc-0001';

function makeCtx() {
  const pending = [];
  return { pending, waitUntil(p) { pending.push(Promise.resolve(p).catch(() => {})); } };
}
const iso = (minAgo) => new Date(Date.now() - minAgo * 60000).toISOString();
let seq = 0;
function ev(kind, minAgo = 1, extra = {}) {
  seq++;
  return { id: `sys-${seq}-x`, at: iso(minAgo), kind, cause: `${kind} cause`, detail: { source: 'test' }, ...extra };
}

async function postEvents(events, { token = 'install-token', env = ENV, body } = {}) {
  const ctx = makeCtx();
  const req = new Request('https://worker.example/events', {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: body !== undefined ? body : JSON.stringify({ pcId: PC, agentVersion: '0.14.57', hostname: 'SAMPLE-HOST', events }),
  });
  const resp = await sandbox.__worker.fetch(req, env, ctx);
  await Promise.all(ctx.pending);
  let json = null;
  try { json = await resp.json(); } catch (e) { json = null; }
  return { status: resp.status, json, headers: resp.headers };
}

function seedAgent({ config, prefs, webhook = URL_GCHAT } = {}) {
  putDoc(`agents/${PC}`, { hostname: 'SAMPLE-HOST', client: 'Sample Client', agentVersion: '0.14.57' });
  if (config) putDoc(`agents/${PC}/config/current`, config);
  if (prefs) putDoc('settings/notifications', prefs);
  if (webhook) putDoc('settings/webhook', { url: webhook });
}

// ----- Runner -----
let passed = 0;
let failed = 0;
async function test(name, fn) {
  resetStore();
  retentionQueries = 0;
  lastDeleteCount = 0;
  try {
    await fn();
    passed++;
    console.log(`ok   ${name}`);
  } catch (e) {
    failed++;
    console.log(`FAIL ${name}\n     ${e && (e.stack || e.message)}`);
  }
}

// ----- Auth and request shape -----
await test('auth: missing token, bad token, unknown pcId, bad body', async () => {
  seedAgent();
  const ctx = makeCtx();
  const noAuth = await sandbox.__worker.fetch(new Request('https://worker.example/events', {
    method: 'POST', body: JSON.stringify({ pcId: PC, events: [] }),
  }), ENV, ctx);
  assert.equal(noAuth.status, 401);
  const bad = await postEvents([ev('boot')], { token: 'revoked' });
  assert.equal(bad.status, 401);
  assert.equal(bad.json.error, 'Invalid install token');
  assert.equal(bad.headers.get('Access-Control-Allow-Origin'), null, 'no CORS on an agent endpoint');
  assert.equal((await postEvents(null, { body: 'not json' })).status, 400);
  assert.equal((await postEvents(null, { body: JSON.stringify({ pcId: PC, events: 'x' }) })).status, 400);
  assert.equal((await postEvents(null, { body: JSON.stringify({ pcId: 'short', events: [] }) })).status, 400);
  const unknown = await postEvents(null, { body: JSON.stringify({ pcId: 'never-seen-0001', events: [ev('boot')] }) });
  assert.equal(unknown.status, 404);
  assert.equal(eventDocs('never-seen-0001').length, 0);
});

await test('stores events with the documented fields', async () => {
  seedAgent();
  const e = ev('restart', 3, { detail: { user: 'SAMPLE\\tech', downAt: '2026-12-10T13:53:21.342Z', durationSec: 40, powerButton: true } });
  const r = await postEvents([e]);
  assert.equal(r.status, 200);
  assert.deepEqual(JSON.parse(JSON.stringify(r.json.accepted)), [e.id]);
  assert.equal(r.json.duplicates, 0);
  const path = `agents/${PC}/events/sys-${seq}-x`;
  const raw = store.get(path).fields;
  assert.ok(raw.ts.timestampValue, 'ts is a Firestore timestamp');
  assert.ok(raw.receivedAt.timestampValue);
  assert.equal(raw.detail.mapValue.fields.downAt.stringValue, '2026-12-10T13:53:21.342Z', 'detail dates stay strings');
  assert.equal(raw.detail.mapValue.fields.durationSec.integerValue, '40');
  assert.equal(raw.detail.mapValue.fields.powerButton.booleanValue, true);
  const doc = plain(path);
  assert.equal(doc.kind, 'restart');
  assert.equal(doc.cause, 'restart cause');
  assert.equal(doc.eventId, e.id);
  assert.equal(doc.hostname, 'SAMPLE-HOST');
  assert.equal(doc.client, 'Sample Client');
});

await test('sanitize: kinds, time window, caps, html, per-request max', async () => {
  seedAgent();
  const good = ev('boot');
  const future = ev('boot', -30);
  const old = ev('boot', 31 * 24 * 60);
  const badKind = ev('format_c_drive');
  const noTime = { ...ev('boot'), at: 'yesterday' };
  const noId = { at: iso(1), kind: 'boot' };
  const long = ev('shutdown', 1, {
    cause: '<b>' + 'x'.repeat(500),
    detail: Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`k${i}`, 'v'.repeat(300)])),
  });
  const r = await postEvents([good, future, old, badKind, noTime, noId, long]);
  assert.equal(r.status, 200);
  assert.deepEqual([...r.json.accepted].sort(), [good.id, long.id].sort());
  assert.deepEqual([...r.json.rejected].sort(), [future.id, old.id, badKind.id, noTime.id].sort());
  const stored = plain(`agents/${PC}/events/${long.id}`);
  assert.ok(stored.cause.length <= 200);
  assert.ok(!stored.cause.includes('<'));
  assert.ok(Object.keys(stored.detail).length <= 12);
  assert.ok(Object.values(stored.detail).every((v) => v.length <= 200));

  const many = Array.from({ length: 250 }, () => ev('net_up'));
  const r2 = await postEvents(many);
  assert.equal(r2.json.accepted.length, 200);
  assert.equal(r2.json.rejected.length, 0, 'the extra 50 are neither stored nor rejected: the agent resends them');
});

await test('doc id is derived safely from the event id', async () => {
  assert.equal(sandbox.endpointEventDocId('sys-12-20261211'), 'sys-12-20261211');
  assert.equal(sandbox.endpointEventDocId('a/b c'), 'a_b_c');
  assert.equal(sandbox.endpointEventDocId('__x__'), 'e__x__');
  assert.equal(sandbox.endpointEventDocId('///'), null);
  assert.equal(sandbox.endpointEventDocId(42), null);
});

await test('resend is idempotent: no duplicate doc, activity or alert', async () => {
  seedAgent({ prefs: { webhookEndpointEvents: true } });
  const batch = [ev('crash', 2, { detail: { stopCode: '0x0000009f' } }), ev('boot', 1)];
  const first = await postEvents(batch);
  assert.equal(first.json.accepted.length, 2);
  assert.equal(webhookCalls().length, 1);
  assert.equal(activities().length, 1);
  const second = await postEvents(batch);
  assert.equal(second.json.accepted.length, 0);
  assert.equal(second.json.duplicates, 2);
  assert.deepEqual([...second.json.duplicateIds].sort(), batch.map((e) => e.id).sort());
  assert.equal(eventDocs().length, 2);
  assert.equal(webhookCalls().length, 1, 'no re-alert');
  assert.equal(activities().length, 1, 'no second activity row');
});

await test('fleet activity mirrors only the four allow-listed kinds', async () => {
  seedAgent();
  const kinds = ['boot', 'restart', 'shutdown', 'net_up', 'lmi_start_type', 'conn_lost', 'lmi_up', 'lmi_down', 'unexpected_shutdown', 'crash'];
  await postEvents(kinds.map((k, i) => ev(k, 60 + i)));
  const acts = activities();
  assert.deepEqual(acts.map((a) => a.type).sort(),
    ['endpoint_crash', 'endpoint_unexpected_shutdown', 'logmein_down', 'logmein_up']);
  const down = acts.find((a) => a.type === 'logmein_down');
  assert.equal(down.target.id, PC);
  assert.equal(down.actor.type, 'agent');
  assert.equal(down.client, 'Sample Client');
  assert.equal(down.details.kind, 'lmi_down');
  assert.ok(down.details.at && down.ts, 'event time in details.at, log time in ts');
  assert.notEqual(down.details.at, down.ts);
});

await test('alerts are off by default (webhook URL and mail key present)', async () => {
  seedAgent();
  await postEvents([ev('lmi_down'), ev('crash'), ev('unexpected_shutdown')], { env: ENV_MAIL });
  assert.equal(webhookCalls().length, 0);
  assert.equal(emailCalls().length, 0);
  const prefs = await sandbox.readNotificationPrefs(ENV, 't');
  assert.equal(prefs.webhookEndpointEvents, false);
  assert.equal(prefs.emailEndpointEvents, false);
});

await test('webhook switch on: one chat message per alertable event', async () => {
  seedAgent({ prefs: { webhookEndpointEvents: true } });
  await postEvents([ev('lmi_down', 3), ev('boot', 2), ev('crash', 1, { detail: { stopCode: '0x0000009f' } })], { env: ENV_MAIL });
  const calls = webhookCalls();
  assert.equal(calls.length, 2);
  assert.equal(emailCalls().length, 0, 'email switch still off');
  assert.match(calls[0].body.text, /LogMeIn went offline on endpoint SAMPLE-HOST/);
  assert.match(calls[1].body.text, /Blue screen on endpoint SAMPLE-HOST \(0x0000009f\)/);
  assert.ok(calls[0].body.cardsV2, 'Google Chat card format');
});

await test('email switch on: one email per alertable event, word "endpoint"', async () => {
  seedAgent({ prefs: { emailEndpointEvents: true } });
  await postEvents([ev('unexpected_shutdown', 2)], { env: ENV_MAIL });
  const mails = emailCalls();
  assert.equal(mails.length, 1);
  assert.equal(webhookCalls().length, 0);
  assert.match(mails[0].body.subject, /^\[Watchtower\] SAMPLE-HOST · Unexpected Shutdown$/);
  assert.match(mails[0].body.html, /endpoint/);
  // No mail key configured: no email even with the switch on.
  resetStore();
  seedAgent({ prefs: { emailEndpointEvents: true } });
  await postEvents([ev('unexpected_shutdown', 2)], { env: ENV });
  assert.equal(emailCalls().length, 0);
});

await test('6-hour rule: old events are stored but never alert', async () => {
  seedAgent({ prefs: { webhookEndpointEvents: true, emailEndpointEvents: true } });
  const r = await postEvents([ev('crash', 7 * 60), ev('lmi_down', 3 * 24 * 60)], { env: ENV_MAIL });
  assert.equal(r.json.accepted.length, 2);
  assert.equal(webhookCalls().length, 0);
  assert.equal(emailCalls().length, 0);
  await postEvents([ev('crash', 5 * 60)], { env: ENV_MAIL });
  assert.equal(webhookCalls().length, 1, 'just inside 6 hours alerts');
});

await test('lmi_down next to a planned shutdown/restart does not alert', async () => {
  seedAgent({ prefs: { webhookEndpointEvents: true } });
  // Same batch: restart at -2 min, LogMeIn stops 30 s later.
  const restart = { ...ev('restart'), at: new Date(Date.now() - 120000).toISOString() };
  const down = { ...ev('lmi_down'), at: new Date(Date.now() - 90000).toISOString() };
  await postEvents([restart, down]);
  assert.equal(webhookCalls().length, 0);
  // Already stored: shutdown in an earlier request, lmi_down arrives later.
  const shut = { ...ev('shutdown'), at: new Date(Date.now() - 60000).toISOString() };
  await postEvents([shut]);
  const down2 = { ...ev('lmi_down'), at: new Date(Date.now() - 30000).toISOString() };
  await postEvents([down2]);
  assert.equal(webhookCalls().length, 0);
  // A LogMeIn stop with no shutdown nearby does alert.
  const lone = { ...ev('lmi_down'), at: new Date(Date.now() - 20 * 60000).toISOString() };
  await postEvents([lone]);
  assert.equal(webhookCalls().length, 1);
});

await test('kill switch, per-endpoint channel switches, snooze, retired', async () => {
  const prefs = { webhookEndpointEvents: true, emailEndpointEvents: true };
  const cases = [
    { config: { enabled: false } },
    { config: { alertsSnoozeUntil: new Date(Date.now() + 3600000).toISOString().replace(/\.\d+Z$/, 'Z') } },
    { config: { lifecycle: 'retired' } },
  ];
  for (const c of cases) {
    resetStore();
    seedAgent({ prefs, config: c.config });
    const r = await postEvents([ev('crash')], { env: ENV_MAIL });
    assert.equal(r.json.accepted.length, 1, 'still stored');
    assert.equal(webhookCalls().length + emailCalls().length, 0, JSON.stringify(c.config));
  }
  // The snooze field is written by the dashboard SDK as a plain string.
  resetStore();
  seedAgent({ prefs });
  store.get(`agents/${PC}`); // no config doc
  store.set(`agents/${PC}/config/current`, { fields: { alertsSnoozeUntil: { stringValue: new Date(Date.now() + 3600000).toISOString() } } });
  await postEvents([ev('crash')], { env: ENV_MAIL });
  assert.equal(webhookCalls().length + emailCalls().length, 0, 'string snooze honored');
  // Past snooze = not snoozed.
  resetStore();
  seedAgent({ prefs });
  store.set(`agents/${PC}/config/current`, { fields: { alertsSnoozeUntil: { stringValue: new Date(Date.now() - 3600000).toISOString() } } });
  await postEvents([ev('crash')], { env: ENV_MAIL });
  assert.equal(webhookCalls().length, 1);
  assert.equal(emailCalls().length, 1);
  // Per-endpoint channel switches.
  resetStore();
  seedAgent({ prefs, config: { webhookEnabled: false } });
  await postEvents([ev('crash')], { env: ENV_MAIL });
  assert.equal(webhookCalls().length, 0);
  assert.equal(emailCalls().length, 1);
  resetStore();
  seedAgent({ prefs, config: { emailEnabled: false } });
  await postEvents([ev('crash')], { env: ENV_MAIL });
  assert.equal(webhookCalls().length, 1);
  assert.equal(emailCalls().length, 0);
});

await test('at most 3 alerts per request, the last says +N more', async () => {
  seedAgent({ prefs: { webhookEndpointEvents: true } });
  await postEvents([1, 2, 3, 4, 5].map((m) => ev('crash', 10 - m)));
  const calls = webhookCalls();
  assert.equal(calls.length, 3);
  const facts = JSON.stringify(calls[2].body);
  assert.match(facts, /\+2 more endpoint events/);
  assert.doesNotMatch(JSON.stringify(calls[0].body), /more endpoint event/);
});

await test('decideEndpointEventAlerts is pure and gated', async () => {
  const d = sandbox.decideEndpointEventAlerts;
  const now = Date.now();
  const crash = { kind: 'crash', at: new Date(now - 60000).toISOString() };
  const base = { created: [crash], batch: [crash], prefs: { webhookEndpointEvents: true }, config: {}, webhookUrl: URL_GCHAT, nowMs: now };
  assert.equal(d(base).webhook, true);
  assert.equal(d(base).alerts.length, 1);
  assert.equal(d({ ...base, prefs: {} }).alerts.length, 0);
  assert.equal(d({ ...base, webhookUrl: null }).alerts.length, 0);
  assert.equal(d({ ...base, retired: true }).alerts.length, 0);
  assert.equal(d({ ...base, snoozed: true }).alerts.length, 0);
  assert.equal(d({ ...base, created: [{ kind: 'boot', at: crash.at }] }).alerts.length, 0);
});

await test('retention deletes at most 20 old events per request', async () => {
  seedAgent();
  for (let i = 0; i < 30; i++) {
    store.set(`agents/${PC}/events/old-${i}`, { fields: {
      ts: { timestampValue: new Date(Date.now() - (100 + i) * 86400000).toISOString() },
      kind: { stringValue: 'boot' },
    } });
  }
  store.set(`agents/${PC}/events/recent`, { fields: { ts: { timestampValue: iso(60) }, kind: { stringValue: 'boot' } } });
  await postEvents([ev('boot')]);
  assert.equal(lastDeleteCount, 20);
  assert.equal(eventDocs().filter((p) => p.includes('/old-')).length, 10);
  assert.ok(store.has(`agents/${PC}/events/recent`));
  await postEvents([ev('boot')]);
  assert.equal(eventDocs().filter((p) => p.includes('/old-')).length, 0);
  // Nothing new stored (pure resend): no retention query at all.
  retentionQueries = 0;
  const again = [ev('boot')];
  await postEvents(again);
  retentionQueries = 0;
  await postEvents(again);
  assert.equal(retentionQueries, 0);
});

await test('storage failure: 503 and nothing acknowledged', async () => {
  seedAgent();
  failNextBatch = true;
  const r = await postEvents([ev('boot')]);
  assert.equal(r.status, 503);
  assert.equal(r.json.ok, false);
  assert.equal(r.json.accepted.length, 0);
});

// ----- Events arriving on /checkin -----
await test('events on /checkin go through the same path and are acknowledged', async () => {
  seedAgent({ prefs: { webhookEndpointEvents: true } });
  const batch = [ev('boot', 5), ev('crash', 4, { detail: { stopCode: '0x0000009f' } }), ev('bogus_kind', 3)];
  const ctx = makeCtx();
  const req = new Request('https://worker.example/checkin', {
    method: 'POST',
    headers: { Authorization: 'Bearer install-token', 'Content-Type': 'application/json' },
    body: JSON.stringify({
      pcId: PC, hostname: 'SAMPLE-HOST', client: 'Sample Client', agentVersion: '0.14.57',
      report: { collectedAt: iso(0), system: { os: 'Windows 11' }, network: {}, storage: {} },
      events: batch,
    }),
  });
  const resp = await sandbox.__worker.fetch(req, ENV, ctx);
  await Promise.all(ctx.pending);
  const json = await resp.json();
  assert.equal(resp.status, 200);
  assert.equal(json.ok, true);
  assert.deepEqual([...json.events.accepted].sort(), [batch[0].id, batch[1].id].sort());
  assert.deepEqual([...json.events.rejected], [batch[2].id]);
  assert.equal(eventDocs().length, 2);
  assert.equal(webhookCalls().length, 1);
  assert.equal(activities().filter((a) => a.type === 'endpoint_crash').length, 1);
  // A check-in without events has no events block.
  const ctx2 = makeCtx();
  const resp2 = await sandbox.__worker.fetch(new Request('https://worker.example/checkin', {
    method: 'POST',
    headers: { Authorization: 'Bearer install-token', 'Content-Type': 'application/json' },
    body: JSON.stringify({ pcId: PC, hostname: 'SAMPLE-HOST', agentVersion: '0.14.57', report: { system: { os: 'x' } } }),
  }), ENV, ctx2);
  await Promise.all(ctx2.pending);
  assert.equal((await resp2.json()).events, undefined);
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exitCode = 1;
