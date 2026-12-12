// Tests for "Turn LogMeIn on": POST /enable-logmein, exactly-once delivery
// in handleCheckin, and storing the agent's reported outcome.
// Run with plain node from the worker folder:
//   node test/enable-logmein.test.mjs
//
// Same approach as agent-updated.test.mjs: src/index.js is evaluated in a
// vm context with `jose` stubbed. Top-level function declarations become
// properties of the vm global, so the test swaps the auth, token and
// Firestore helpers for in-memory fakes. The fake Firestore encodes with
// the worker's own jsToFsValue, so ISO strings come back as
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
src += '\n;globalThis.__worker = __workerDefault; globalThis.__MIN = LOGMEIN_ENABLE_MIN_AGENT_VERSION;\n';

// fetch is only reached by code paths this test does not care about
// (email, GitHub latest-version). Answer 404 and count the calls.
const fetchCalls = [];
const fakeFetch = async (url) => {
  fetchCalls.push(String(url));
  return new Response('{}', { status: 404, headers: { 'Content-Type': 'application/json' } });
};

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
let failNextConfigClear = false;
function resetStore() {
  store = new Map();
  failNextConfigClear = false;
  fetchCalls.length = 0;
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
  for (const [path, d] of store) {
    if (!path.startsWith('activity/')) continue;
    const doc = plain(path);
    if (!type || doc.type === type) out.push(doc);
  }
  return out;
}

sandbox.getServiceAccountToken = async () => 'fake-access-token';
sandbox.verifyFirebaseIdToken = async (tok) => {
  if (tok === 'good') return { email: 'Admin@UmbrellaAutomation.com', email_verified: true };
  if (tok === 'outsider') return { email: 'x@example.com', email_verified: true };
  throw new Error('bad token');
};
sandbox.validateToken = async () => ({ ok: true, client: 'Sample Client', clientId: null, legacy: false });
sandbox.firestoreGetDoc = async (_env, _tok, path) => {
  const d = store.get(path);
  return d ? JSON.parse(JSON.stringify(d)) : null;
};
sandbox.firestoreSetDoc = async (_env, _tok, path, obj, partial = false) => {
  if (failNextConfigClear && path.endsWith('/config/current') && obj.enableLogmein === false) {
    failNextConfigClear = false;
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
// Collections this test does not seed read as empty.
if (typeof sandbox.firestoreListDocs === 'function') sandbox.firestoreListDocs = async () => [];
if (typeof sandbox.firestoreRunQuery === 'function') sandbox.firestoreRunQuery = async () => [];

const ENV = { FIREBASE_PROJECT_ID: 'sample-project', ALLOWED_ORIGINS: 'https://dash.example' };
const PC = 'sample-pc-0001';

function makeCtx() {
  const pending = [];
  return { pending, waitUntil(p) { pending.push(Promise.resolve(p).catch(() => {})); } };
}

async function callEnable(body, token = 'good') {
  const ctx = makeCtx();
  const req = new Request('https://worker.example/enable-logmein', {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', Origin: 'https://dash.example' },
    body: JSON.stringify(body),
  });
  const resp = await sandbox.__worker.fetch(req, ENV, ctx);
  await Promise.all(ctx.pending);
  return { status: resp.status, json: await resp.json(), headers: resp.headers };
}

const REPORT = {
  collectedAt: '2026-12-11T10:00:00Z',
  system: { os: 'Windows Server 2012 R2' },
  network: { externalIp: '203.0.113.10' },
  storage: {},
  logmein: { installed: true, serviceState: 'disabled', startType: 'disabled' },
};

async function checkin({ agentVersion = '0.14.56', logmeinEnable } = {}) {
  const ctx = makeCtx();
  const payload = { pcId: PC, hostname: 'SAMPLE-HOST', client: 'Sample Client', agentVersion, report: REPORT };
  if (logmeinEnable !== undefined) payload.logmeinEnable = logmeinEnable;
  const req = new Request('https://worker.example/checkin', {
    method: 'POST',
    headers: { Authorization: 'Bearer install-token', 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const resp = await sandbox.__worker.fetch(req, ENV, ctx);
  await Promise.all(ctx.pending);
  const json = await resp.json();
  assert.equal(resp.status, 200, `check-in status ${resp.status}: ${JSON.stringify(json)}`);
  return json;
}

function seedAgent(agentVersion = '0.14.56') {
  putDoc(`agents/${PC}`, {
    hostname: 'SAMPLE-HOST',
    client: 'Sample Client',
    agentVersion,
    externalIp: '203.0.113.10',
    lastCheckin: '2026-12-10T10:00:00.000Z',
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

// ----- Pure helpers -----
await test('minimum version constant is 0.14.56', () => {
  assert.equal(sandbox.__MIN, '0.14.56');
});

await test('agentSupportsLogmeinEnable compares numerically', () => {
  const s = sandbox.agentSupportsLogmeinEnable;
  assert.equal(s('0.14.56'), true);
  assert.equal(s('0.14.57'), true);
  assert.equal(s('0.14.100'), true);
  assert.equal(s('0.15'), true);
  assert.equal(s('1.0.0'), true);
  assert.equal(s('v0.14.56'), true);
  assert.equal(s('0.14.55'), false);
  assert.equal(s('0.14.9'), false);
  assert.equal(s('0.13.99'), false);
  assert.equal(s('unknown'), false);
  assert.equal(s(''), false);
  assert.equal(s(null), false);
  assert.equal(s('0.15.0-beta'), false);
});

await test('sanitizeLogmeinEnableResult trims and coerces', () => {
  const r = sandbox.sanitizeLogmeinEnableResult({
    at: '2026-12-11T10:05:00+00:00',
    ok: 'yes',
    before: { state: 'disabled', startType: 'disabled', extra: 'x' },
    after: 'running',
    steps: ['a'.repeat(500), 42, '', null, ...Array(30).fill('s')],
    error: 'e'.repeat(900),
    injected: '<script>',
  });
  assert.equal(r.at, '2026-12-11T10:05:00.000Z');
  assert.equal(r.ok, false, 'only boolean true is ok');
  assert.deepEqual(JSON.parse(JSON.stringify(r.before)), { state: 'disabled', startType: 'disabled' });
  assert.equal(r.after, null);
  assert.ok(r.steps.length <= 20);
  assert.equal(r.steps[0].length, 200);
  assert.equal(r.steps[1], '42');
  assert.equal(r.error.length, 500);
  assert.equal('injected' in r, false);
  assert.equal(sandbox.sanitizeLogmeinEnableResult(null), null);
  assert.equal(sandbox.sanitizeLogmeinEnableResult({ ok: true }), null, 'no at = ignored');
  assert.equal(sandbox.sanitizeLogmeinEnableResult({ at: 'not a date', ok: true }), null);
  assert.equal(sandbox.sanitizeLogmeinEnableResult([1]), null);
});

// ----- POST /enable-logmein -----
await test('request sets the flag and logs logmein_enable_requested', async () => {
  seedAgent('0.14.56');
  const r = await callEnable({ pcId: PC });
  assert.equal(r.status, 200);
  assert.equal(r.json.ok, true);
  assert.equal(r.json.currentVersion, '0.14.56');
  assert.equal(r.headers.get('Access-Control-Allow-Origin'), 'https://dash.example');
  const raw = store.get(`agents/${PC}/config/current`).fields;
  assert.equal(raw.enableLogmein.booleanValue, true);
  assert.ok(raw.enableLogmeinRequestedAt.timestampValue, 'requestedAt stored as timestampValue like forceUpdateRequestedAt');
  assert.equal(raw.enableLogmeinRequestedBy.stringValue, 'admin@umbrellaautomation.com');
  assert.ok(raw.updatedAt && raw.updatedBy);
  const acts = activities('logmein_enable_requested');
  assert.equal(acts.length, 1);
  assert.equal(acts[0].target.id, PC);
});

await test('too-old agent gets 409 and nothing is written', async () => {
  seedAgent('0.14.55');
  const r = await callEnable({ pcId: PC });
  assert.equal(r.status, 409);
  assert.equal(r.json.code, 'agent_too_old');
  assert.equal(r.json.minVersion, '0.14.56');
  assert.equal(r.json.currentVersion, '0.14.55');
  assert.match(r.json.error, /0\.14\.56/);
  assert.equal(store.has(`agents/${PC}/config/current`), false);
  assert.equal(activities().length, 0);
});

await test('unknown agent version gets 409', async () => {
  putDoc(`agents/${PC}`, { hostname: 'SAMPLE-HOST' });
  const r = await callEnable({ pcId: PC });
  assert.equal(r.status, 409);
  assert.equal(r.json.currentVersion, 'unknown');
});

await test('auth, body and missing agent errors', async () => {
  seedAgent();
  assert.equal((await callEnable({ pcId: PC }, 'bad')).status, 401);
  assert.equal((await callEnable({ pcId: PC }, 'outsider')).status, 403);
  assert.equal((await callEnable({})).status, 400);
  assert.equal((await callEnable({ pcId: 'nope-0000' })).status, 404);
});

await test('cancel clears a pending request and logs logmein_enable_cancelled', async () => {
  seedAgent();
  await callEnable({ pcId: PC });
  const r = await callEnable({ pcId: PC, cancel: true });
  assert.equal(r.status, 200);
  assert.equal(r.json.cancelled, true);
  assert.equal(r.json.wasPending, true);
  const cfg = store.get(`agents/${PC}/config/current`).fields;
  assert.equal(cfg.enableLogmein.booleanValue, false);
  assert.ok(cfg.enableLogmeinCancelledAt.timestampValue);
  assert.equal(activities('logmein_enable_cancelled').length, 1);
  const resp = await checkin();
  assert.equal(resp.config.enableLogmein, false, 'cancelled request is not delivered');
});

await test('cancel works for an old agent too (no version gate)', async () => {
  seedAgent('0.14.40');
  const r = await callEnable({ pcId: PC, cancel: true });
  assert.equal(r.status, 200);
  assert.equal(r.json.wasPending, false);
});

// ----- handleCheckin delivery -----
await test('check-in delivers once, then not again', async () => {
  seedAgent();
  await callEnable({ pcId: PC });
  const first = await checkin();
  assert.equal(first.config.enableLogmein, true);
  const cfg = store.get(`agents/${PC}/config/current`).fields;
  assert.equal(cfg.enableLogmein.booleanValue, false);
  assert.ok(cfg.enableLogmeinDeliveredAt.timestampValue);
  const second = await checkin();
  assert.equal(second.config.enableLogmein, false);
  const third = await checkin();
  assert.equal(third.config.enableLogmein, false);
});

await test('no request = enableLogmein false in config', async () => {
  seedAgent();
  const resp = await checkin();
  assert.equal(resp.config.enableLogmein, false);
});

await test('too-old agent at check-in: not delivered and the flag stays', async () => {
  seedAgent('0.14.56');
  await callEnable({ pcId: PC });
  // The endpoint was rolled back to an older agent after the request.
  const resp = await checkin({ agentVersion: '0.14.55' });
  assert.equal(resp.config.enableLogmein, false);
  const cfg = store.get(`agents/${PC}/config/current`).fields;
  assert.equal(cfg.enableLogmein.booleanValue, true);
  assert.equal(cfg.enableLogmeinDeliveredAt, undefined);
  // Once it is on a supporting version again it is delivered.
  const later = await checkin({ agentVersion: '0.14.56' });
  assert.equal(later.config.enableLogmein, true);
});

await test('clear failure: no delivery, check-in still succeeds, next one delivers', async () => {
  seedAgent();
  await callEnable({ pcId: PC });
  failNextConfigClear = true;
  const resp = await checkin();
  assert.equal(resp.ok, true);
  assert.equal(resp.config.enableLogmein, false);
  const cfg = store.get(`agents/${PC}/config/current`).fields;
  assert.equal(cfg.enableLogmein.booleanValue, true);
  const retry = await checkin();
  assert.equal(retry.config.enableLogmein, true);
});

// ----- Result payload -----
const RESULT = {
  at: '2026-12-11T10:05:00Z',
  ok: true,
  before: { state: 'disabled', startType: 'disabled' },
  after: { state: 'running', startType: 'auto' },
  steps: ['Set LogMeIn to start automatically', 'Started LogMeIn', 'LogMeIn is running'],
  error: null,
};

await test('result is stored on the agent doc and logged once per at', async () => {
  seedAgent();
  await checkin({ logmeinEnable: RESULT });
  const raw = store.get(`agents/${PC}`).fields.logmeinEnableResult;
  assert.ok(raw && raw.mapValue, 'stored as a map');
  assert.ok(raw.mapValue.fields.at.timestampValue, 'at stored as timestampValue');
  const doc = plain(`agents/${PC}`).logmeinEnableResult;
  assert.equal(doc.ok, true);
  assert.equal(doc.after.state, 'running');
  assert.equal(doc.steps.length, 3);
  assert.ok(doc.receivedAt);
  let acts = activities('logmein_enable_applied');
  assert.equal(acts.length, 1);
  assert.equal(acts[0].details.before.startType, 'disabled');
  assert.equal(acts[0].details.after.startType, 'auto');

  // Same `at` again (the agent resends it on every check-in): no new log.
  await checkin({ logmeinEnable: RESULT });
  // Same instant written differently: still the same run.
  await checkin({ logmeinEnable: { ...RESULT, at: '2026-12-11T10:05:00.000+00:00' } });
  acts = activities('logmein_enable_applied');
  assert.equal(acts.length, 1);
  assert.equal(activities('logmein_enable_failed').length, 0);
});

await test('a failed run with a new at logs logmein_enable_failed', async () => {
  seedAgent();
  await checkin({ logmeinEnable: RESULT });
  await checkin({
    logmeinEnable: {
      at: '2026-12-12T09:00:00Z', ok: false,
      before: { state: 'disabled', startType: 'disabled' },
      after: { state: 'disabled', startType: 'disabled' },
      steps: ['Could not set LogMeIn to automatic (sc exit 5): Access is denied.'],
      error: 'Could not set LogMeIn to start automatically',
    },
  });
  assert.equal(activities('logmein_enable_applied').length, 1);
  const failedActs = activities('logmein_enable_failed');
  assert.equal(failedActs.length, 1);
  assert.match(failedActs[0].details.error, /automatically/);
  assert.equal(plain(`agents/${PC}`).logmeinEnableResult.ok, false);
});

await test('junk result payload is ignored without breaking the check-in', async () => {
  seedAgent();
  const resp = await checkin({ logmeinEnable: { ok: true, steps: 'nope' } });
  assert.equal(resp.ok, true);
  assert.equal(plain(`agents/${PC}`).logmeinEnableResult, undefined);
  assert.equal(activities('logmein_enable_applied').length, 0);
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exitCode = 1;
