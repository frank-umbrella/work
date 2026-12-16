// Tests for decommission and the one-shot config.uninstall flag:
// POST /decommission, check-ins before and after the agent uninstalls,
// POST /uninstall clearing the flag, and a reinstall with the same pcId.
// Run with plain node from the worker folder:
//   node test/decommission.test.mjs
//
// Same approach as enable-logmein.test.mjs: src/index.js is evaluated in
// a vm context with `jose` stubbed, and the auth, token and Firestore
// helpers are swapped for in-memory fakes. The fake Firestore encodes
// with the worker's own jsToFsValue, so ISO strings come back as
// timestampValue exactly as the real REST API returns them. Nothing here
// touches the network.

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

const fakeFetch = async () =>
  new Response('{}', { status: 404, headers: { 'Content-Type': 'application/json' } });

const sandbox = {
  console: { log() {}, warn() {}, error() {} },
  URL, Date, Math, JSON, TextEncoder, TextDecoder, crypto: globalThis.crypto,
  Response, Request, Headers, fetch: fakeFetch, setTimeout, clearTimeout,
  atob, btoa, Promise,
};
vm.createContext(sandbox);
vm.runInContext(src, sandbox, { filename: 'index.js' });

// ----- In-memory Firestore -----
let store;
let failUninstallClear = 0;
function resetStore() {
  store = new Map();
  failUninstallClear = 0;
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
sandbox.verifyFirebaseIdToken = async (tok) => {
  if (tok === 'good') return { email: 'admin@umbrellaautomation.com', email_verified: true };
  throw new Error('bad token');
};
sandbox.validateToken = async () => ({ ok: true, client: 'Sample Client', clientId: null, legacy: false });
sandbox.firestoreGetDoc = async (_env, _tok, path) => {
  const d = store.get(path);
  return d ? JSON.parse(JSON.stringify(d)) : null;
};
sandbox.firestoreSetDoc = async (_env, _tok, path, obj, partial = false) => {
  if (failUninstallClear > 0 && path.endsWith('/config/current') && obj.uninstall === false) {
    failUninstallClear--;
    throw new Error('Firestore PATCH failed: 503 simulated');
  }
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

const ENV = { FIREBASE_PROJECT_ID: 'sample-project', ALLOWED_ORIGINS: 'https://dash.example' };
const PC = 'sample-pc-0001';
const CONFIG = `agents/${PC}/config/current`;

function makeCtx() {
  const pending = [];
  return { pending, waitUntil(p) { pending.push(Promise.resolve(p).catch(() => {})); } };
}

async function post(path, body, auth) {
  const ctx = makeCtx();
  const req = new Request(`https://worker.example${path}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${auth}`, 'Content-Type': 'application/json', Origin: 'https://dash.example' },
    body: JSON.stringify(body),
  });
  const resp = await sandbox.__worker.fetch(req, ENV, ctx);
  await Promise.all(ctx.pending);
  const json = await resp.json();
  assert.equal(resp.status, 200, `${path} status ${resp.status}: ${JSON.stringify(json)}`);
  return json;
}

const REPORT = {
  collectedAt: '2026-12-11T10:00:00Z',
  system: { os: 'Windows Server 2019' },
  network: { externalIp: '203.0.113.10' },
  storage: {},
};

const decommission = () => post('/decommission', { pcId: PC, reason: 'retired' }, 'good');
const uninstallPhoneHome = () => post('/uninstall', { pcId: PC, hostname: 'SAMPLE-HOST', reason: 'Control Panel uninstall' }, 'install-token');
const checkin = () => post('/checkin', {
  pcId: PC, hostname: 'SAMPLE-HOST', client: 'Sample Client', agentVersion: '0.14.60', report: REPORT,
}, 'install-token');

function seedAgent(extra = {}) {
  putDoc(`agents/${PC}`, {
    hostname: 'SAMPLE-HOST',
    client: 'Sample Client',
    agentVersion: '0.14.60',
    externalIp: '203.0.113.10',
    lastCheckin: '2026-12-10T10:00:00.000Z',
    ...extra,
  });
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

// ----- Pure decision -----
await test('decideUninstallAtCheckin covers every case', () => {
  const d = (decommissioned, decommissionedBy, uninstallPending) =>
    JSON.parse(JSON.stringify(sandbox.decideUninstallAtCheckin({ decommissioned, decommissionedBy, uninstallPending })));
  assert.deepEqual(d(false, null, false), { uninstall: false, reactivate: false, clearStaleFlag: false });
  assert.deepEqual(d(false, null, true), { uninstall: true, reactivate: false, clearStaleFlag: false });
  assert.deepEqual(d(true, 'admin', true), { uninstall: true, reactivate: false, clearStaleFlag: false });
  assert.deepEqual(d(true, 'admin', false), { uninstall: false, reactivate: true, clearStaleFlag: false });
  assert.deepEqual(d(true, 'agent-uninstall', false), { uninstall: false, reactivate: true, clearStaleFlag: false });
  assert.deepEqual(d(true, 'agent-uninstall', true), { uninstall: false, reactivate: true, clearStaleFlag: true });
});

// ----- Never decommissioned -----
await test('never-decommissioned endpoint: no uninstall, no reactivation, config untouched', async () => {
  seedAgent();
  const r = await checkin();
  assert.equal(r.uninstall, false);
  assert.equal(store.has(CONFIG), false, 'no config doc is created');
  assert.equal(activities('agent_reactivated').length, 0);
  assert.equal('decommissioned' in plain(`agents/${PC}`), false, 'decommissioned not written');
});

// ----- Decommission, old install checks in, uninstalls -----
await test('first check-in after decommission delivers uninstall and does not reactivate', async () => {
  seedAgent();
  await decommission();
  assert.equal(plain(CONFIG).uninstall, true);
  assert.equal(activities('agent_decommissioned').length, 1);
  const r = await checkin();
  assert.equal(r.uninstall, true);
  const a = plain(`agents/${PC}`);
  assert.equal(a.decommissioned, true, 'stays decommissioned while the uninstall is pending');
  assert.equal(a.decommissionedBy, 'admin');
  assert.equal(activities('agent_reactivated').length, 0);
  assert.equal(plain(CONFIG).uninstall, true, 'not cleared on delivery');
});

await test('repeated check-ins from the old install keep getting the instruction', async () => {
  seedAgent();
  await decommission();
  for (let i = 0; i < 3; i++) {
    const r = await checkin();
    assert.equal(r.uninstall, true, `check-in ${i + 1}`);
  }
  assert.equal(plain(CONFIG).uninstall, true);
  assert.equal(plain(`agents/${PC}`).decommissioned, true);
  assert.equal(activities('agent_reactivated').length, 0);
});

await test('/uninstall after an admin decommission clears the flag and stamps the time', async () => {
  seedAgent();
  await decommission();
  await checkin();
  await uninstallPhoneHome();
  const raw = store.get(CONFIG).fields;
  assert.equal(raw.uninstall.booleanValue, false);
  assert.ok(raw.uninstallClearedAt.timestampValue, 'uninstallClearedAt stored as timestampValue');
  assert.ok(sandbox.fsTimeString(raw.uninstallClearedAt), 'read back through fsTimeString');
  const a = plain(`agents/${PC}`);
  assert.equal(a.decommissioned, true);
  assert.equal(a.decommissionedBy, 'agent-uninstall');
  assert.equal(activities('agent_uninstalled').length, 1);
});

await test('/uninstall without a pending flag does not create a config doc', async () => {
  seedAgent();
  await uninstallPhoneHome();
  assert.equal(store.has(CONFIG), false);
  assert.equal(plain(`agents/${PC}`).decommissionedBy, 'agent-uninstall');
});

// ----- Reinstall with the same pcId -----
await test('reinstall after a confirmed uninstall is reactivated and gets no uninstall', async () => {
  seedAgent();
  await decommission();
  await checkin();
  await uninstallPhoneHome();
  const r1 = await checkin();
  assert.equal(r1.uninstall, false);
  const a = plain(`agents/${PC}`);
  assert.equal(a.decommissioned, false);
  assert.equal(a.decommissionedBy, null);
  const acts = activities('agent_reactivated');
  assert.equal(acts.length, 1);
  assert.equal(acts[0].details.previousDecommissionedBy, 'agent-uninstall');
  assert.ok(acts[0].details.previousDecommissionedAt, 'decommissionedAt read from timestampValue');
  const r2 = await checkin();
  assert.equal(r2.uninstall, false, 'stays monitored');
  assert.equal(activities('agent_reactivated').length, 1, 'reactivated once');
});

await test('stale flag from before the fix (agent-uninstall + uninstall:true) is cleared at check-in', async () => {
  seedAgent({ decommissioned: true, decommissionedBy: 'agent-uninstall', decommissionedAt: '2026-11-01T09:00:00.000Z' });
  putDoc(CONFIG, { uninstall: true, updatedAt: '2026-10-31T09:00:00.000Z' });
  const r = await checkin();
  assert.equal(r.uninstall, false);
  assert.equal(plain(CONFIG).uninstall, false);
  assert.ok(store.get(CONFIG).fields.uninstallClearedAt.timestampValue);
  assert.equal(plain(`agents/${PC}`).decommissioned, false);
  const acts = activities('agent_reactivated');
  assert.equal(acts.length, 1);
  assert.equal(acts[0].details.previousDecommissionedAt, '2026-11-01T09:00:00.000Z');
});

await test('stale flag clear fails: no uninstall, not reactivated, retried next check-in', async () => {
  seedAgent({ decommissioned: true, decommissionedBy: 'agent-uninstall', decommissionedAt: '2026-11-01T09:00:00.000Z' });
  putDoc(CONFIG, { uninstall: true });
  failUninstallClear = 1;
  const r1 = await checkin();
  assert.equal(r1.uninstall, false);
  assert.equal(plain(`agents/${PC}`).decommissioned, true);
  assert.equal(activities('agent_reactivated').length, 0);
  const r2 = await checkin();
  assert.equal(r2.uninstall, false);
  assert.equal(plain(CONFIG).uninstall, false);
  assert.equal(plain(`agents/${PC}`).decommissioned, false);
  assert.equal(activities('agent_reactivated').length, 1);
});

await test('/uninstall clear fails: the next check-in still treats it as done', async () => {
  seedAgent();
  await decommission();
  failUninstallClear = 1;
  await uninstallPhoneHome();
  assert.equal(plain(CONFIG).uninstall, true, 'clear failed');
  const r = await checkin();
  assert.equal(r.uninstall, false);
  assert.equal(plain(CONFIG).uninstall, false);
  assert.equal(plain(`agents/${PC}`).decommissioned, false);
});

// ----- Second round -----
await test('decommission, reinstall, decommission again works the same way', async () => {
  seedAgent();
  await decommission();
  assert.equal((await checkin()).uninstall, true);
  await uninstallPhoneHome();
  assert.equal((await checkin()).uninstall, false);
  assert.equal(plain(`agents/${PC}`).decommissioned, false);

  await decommission();
  assert.equal(plain(CONFIG).uninstall, true);
  assert.equal(plain(`agents/${PC}`).decommissionedBy, 'admin');
  assert.equal((await checkin()).uninstall, true);
  assert.equal((await checkin()).uninstall, true);
  assert.equal(plain(`agents/${PC}`).decommissioned, true);
  await uninstallPhoneHome();
  assert.equal(plain(CONFIG).uninstall, false);
  assert.equal((await checkin()).uninstall, false);
  assert.equal(plain(`agents/${PC}`).decommissioned, false);
  assert.equal(activities('agent_decommissioned').length, 2);
  assert.equal(activities('agent_uninstalled').length, 2);
  assert.equal(activities('agent_reactivated').length, 2);
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
