// Tests for ipGeoFromCf (ISP + approximate location from request.cf) and
// for handleCheckin writing it to the agent doc as `ipGeo`.
// Run with plain node from the worker folder:
//   node test/ip-geo.test.mjs
//
// Same approach as enable-logmein.test.mjs: src/index.js is evaluated in
// a vm context with `jose` stubbed, and the token and Firestore helpers
// are swapped for in-memory fakes. Nothing here touches the network.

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

const fakeFetch = async () => new Response('{}', { status: 404, headers: { 'Content-Type': 'application/json' } });

const sandbox = {
  console: { log() {}, warn() {}, error() {} },
  URL, Date, Math, JSON, TextEncoder, TextDecoder, crypto: globalThis.crypto,
  Response, Request, Headers, fetch: fakeFetch, setTimeout, clearTimeout,
  atob, btoa, Promise,
};
vm.createContext(sandbox);
vm.runInContext(src, sandbox, { filename: 'index.js' });
const ipGeoFromCf = sandbox.ipGeoFromCf;

// vm objects come from another realm; round-trip through JSON so
// deepEqual compares plain values.
const P = (v) => JSON.parse(JSON.stringify(v));

// ----- In-memory Firestore -----
let store;
let agentWrites;
function resetStore() {
  store = new Map();
  agentWrites = [];
}
function putDoc(path, obj) {
  const fields = {};
  for (const [k, v] of Object.entries(obj)) fields[k] = sandbox.jsToFsValue(v);
  store.set(path, { fields });
}
sandbox.getServiceAccountToken = async () => 'fake-access-token';
sandbox.validateToken = async () => ({ ok: true, client: 'Sample Client', clientId: null, legacy: false });
sandbox.firestoreGetDoc = async (_env, _tok, path) => {
  const d = store.get(path);
  return d ? JSON.parse(JSON.stringify(d)) : null;
};
sandbox.firestoreSetDoc = async (_env, _tok, path, obj, partial = false) => {
  if (path === `agents/${PC}`) agentWrites.push({ obj, partial });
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
const PC = 'sample-pc-0002';
const REPORT = {
  collectedAt: '2026-12-11T10:00:00Z',
  system: { os: 'Windows 11 Pro' },
  network: { externalIp: '203.0.113.20' },
  storage: {},
};

async function checkin(cf) {
  const pending = [];
  const ctx = { waitUntil(p) { pending.push(Promise.resolve(p).catch(() => {})); } };
  const req = new Request('https://worker.example/checkin', {
    method: 'POST',
    headers: { Authorization: 'Bearer install-token', 'Content-Type': 'application/json' },
    body: JSON.stringify({ pcId: PC, hostname: 'SAMPLE-HOST', client: 'Sample Client', agentVersion: '0.14.56', report: REPORT }),
  });
  // Node's Request has no cf; Cloudflare's does. Attach one when given.
  if (cf !== undefined) Object.defineProperty(req, 'cf', { value: cf });
  const resp = await sandbox.__worker.fetch(req, ENV, ctx);
  await Promise.all(pending);
  assert.equal(resp.status, 200, `check-in status ${resp.status}`);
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

function assertNoEmpty(obj) {
  for (const [k, v] of Object.entries(obj)) {
    assert.ok(v !== null && v !== undefined && v !== '', `key ${k} is empty`);
  }
}

const NOW = '2026-12-12T09:00:00.000Z';
// Fictional values; coordinates are a generic city centre.
const FULL = {
  asOrganization: 'EXAMPLENET-64500',
  asn: 64500,
  city: 'Springfield',
  region: 'Illinois',
  regionCode: 'IL',
  country: 'US',
  latitude: '39.78172',
  longitude: '-89.65024',
  colo: 'ORD',
  timezone: 'America/Chicago',
};

// ----- ipGeoFromCf -----
await test('full cf object', () => {
  const r = P(ipGeoFromCf(FULL, NOW));
  assert.deepEqual(r, {
    isp: 'Examplenet',
    ispRaw: 'EXAMPLENET-64500',
    asn: 64500,
    city: 'Springfield',
    region: 'Illinois',
    country: 'US',
    geo: 'Springfield, Illinois, US',
    lat: 39.7817,
    lng: -89.6502,
    colo: 'ORD',
    at: NOW,
  });
  assertNoEmpty(r);
});

await test('missing cf returns null', () => {
  assert.equal(ipGeoFromCf(undefined, NOW), null);
  assert.equal(ipGeoFromCf(null, NOW), null);
  assert.equal(ipGeoFromCf({}, NOW), null);
  assert.equal(ipGeoFromCf('nope', NOW), null);
});

await test('nothing useful (no org, no coords) returns null', () => {
  assert.equal(ipGeoFromCf({ city: 'Springfield', country: 'US', colo: 'ORD' }, NOW), null);
  assert.equal(ipGeoFromCf({ asOrganization: '   ', latitude: '0', longitude: '0' }, NOW), null);
});

await test('org only, no coords', () => {
  const r = P(ipGeoFromCf({ asOrganization: 'Example Fiber Co', country: 'US' }, NOW));
  assert.deepEqual(r, { isp: 'Example Fiber Co', ispRaw: 'Example Fiber Co', country: 'US', geo: 'US', at: NOW });
  assert.equal('lat' in r, false);
  assert.equal('lng' in r, false);
  assertNoEmpty(r);
});

await test('coords only, no org', () => {
  const r = P(ipGeoFromCf({ latitude: '41.8781', longitude: '-87.6298' }, NOW));
  assert.deepEqual(r, { lat: 41.8781, lng: -87.6298, at: NOW });
});

await test('coords "0"/"0" are dropped', () => {
  const r = P(ipGeoFromCf({ asOrganization: 'EXAMPLENET', latitude: '0', longitude: '0' }, NOW));
  assert.equal('lat' in r, false);
  assert.equal('lng' in r, false);
  // One zero is fine (equator or prime meridian).
  const r2 = P(ipGeoFromCf({ asOrganization: 'EXAMPLENET', latitude: '0', longitude: '12.5' }, NOW));
  assert.equal(r2.lat, 0);
  assert.equal(r2.lng, 12.5);
});

await test('non-numeric coords are dropped', () => {
  for (const [la, lo] of [['abc', '10'], ['10', ''], ['', ''], ['41.8x', '-87.6'], [null, '5'], ['NaN', '5'], ['Infinity', '5']]) {
    const r = P(ipGeoFromCf({ asOrganization: 'EXAMPLENET', latitude: la, longitude: lo }, NOW));
    assert.equal('lat' in r, false, `lat kept for ${la},${lo}`);
    assert.equal('lng' in r, false, `lng kept for ${la},${lo}`);
  }
});

await test('out-of-range coords are dropped', () => {
  for (const [la, lo] of [['91', '10'], ['-90.5', '10'], ['10', '180.1'], ['10', '-181']]) {
    const r = P(ipGeoFromCf({ asOrganization: 'EXAMPLENET', latitude: la, longitude: lo }, NOW));
    assert.equal('lat' in r, false, `lat kept for ${la},${lo}`);
  }
  const edge = P(ipGeoFromCf({ latitude: '-90', longitude: '180' }, NOW));
  assert.equal(edge.lat, -90);
  assert.equal(edge.lng, 180);
});

await test('numeric (non-string) coords are accepted', () => {
  const r = P(ipGeoFromCf({ latitude: 41.87811, longitude: -87.62979 }, NOW));
  assert.equal(r.lat, 41.8781);
  assert.equal(r.lng, -87.6298);
});

await test('isp cleanup mirrors speed.py', () => {
  const isp = (o) => P(ipGeoFromCf({ asOrganization: o }, NOW)).isp;
  assert.equal(isp('COMCAST-7922'), 'Comcast');
  assert.equal(P(ipGeoFromCf({ asOrganization: 'COMCAST-7922' }, NOW)).ispRaw, 'COMCAST-7922');
  assert.equal(isp('VERIZON-WIRELESS'), 'Verizon-wireless');
  assert.equal(isp('FRONTIER'), 'Frontier');
  assert.equal(isp('EXAMPLE   CABLE'), 'Example Cable');
  // Mixed case is left alone, suffix still stripped.
  assert.equal(isp('Example Networks-1234'), 'Example Networks');
  assert.equal(isp('ExampleNet LLC'), 'ExampleNet LLC');
  // Only a trailing -digits is stripped.
  assert.equal(isp('Example-12 Fiber'), 'Example-12 Fiber');
  // No cased letters: not "upper", left as-is.
  assert.equal(isp('12345'), '12345');
});

await test('org that is only a suffix keeps ispRaw, no empty isp', () => {
  const r = P(ipGeoFromCf({ asOrganization: '-7922' }, NOW));
  assert.equal(r.ispRaw, '-7922');
  assert.equal('isp' in r, false);
  assertNoEmpty(r);
});

await test('asn as number vs string', () => {
  const asn = (v) => P(ipGeoFromCf({ asOrganization: 'X', asn: v }, NOW)).asn;
  assert.equal(asn(64500), 64500);
  assert.equal(asn('64500'), 64500);
  assert.equal(asn(' 64500 '), 64500);
  assert.equal(asn('AS64500'), undefined);
  assert.equal(asn(''), undefined);
  assert.equal(asn(0), undefined);
  assert.equal(asn(-5), undefined);
  assert.equal(asn(null), undefined);
});

await test('region falls back to regionCode; empty parts left out of geo', () => {
  const r = P(ipGeoFromCf({ asOrganization: 'X', city: '  ', regionCode: 'IL', country: 'US', colo: '' }, NOW));
  assert.equal(r.geo, 'IL, US');
  assert.equal(r.region, 'IL');
  assert.equal('city' in r, false);
  assert.equal('colo' in r, false);
  assertNoEmpty(r);
});

await test('no key is ever null or empty across odd inputs', () => {
  const inputs = [
    FULL,
    { asOrganization: 'X', asn: null, city: null, region: '', country: undefined, latitude: null, longitude: null, colo: null },
    { asOrganization: 'X', city: 5, region: {}, country: [] },
  ];
  for (const cf of inputs) assertNoEmpty(P(ipGeoFromCf(cf, NOW)));
});

await test('Firestore encoding: doubles stay doubles, map is nested', () => {
  const v = P(sandbox.jsToFsValue(ipGeoFromCf(FULL, NOW)));
  const f = v.mapValue.fields;
  assert.deepEqual(f.lat, { doubleValue: 39.7817 });
  assert.deepEqual(f.lng, { doubleValue: -89.6502 });
  assert.deepEqual(f.asn, { integerValue: '64500' });
  assert.deepEqual(f.isp, { stringValue: 'Examplenet' });
  assert.deepEqual(f.at, { timestampValue: NOW });
});

// ----- handleCheckin -----
await test('check-in with request.cf writes ipGeo to the agent doc', async () => {
  putDoc(`agents/${PC}`, { hostname: 'SAMPLE-HOST', agentVersion: '0.14.56', lastCheckin: '2026-12-10T10:00:00.000Z' });
  await checkin(FULL);
  assert.equal(agentWrites.length >= 1, true);
  const main = agentWrites.find((w) => 'lastCheckin' in w.obj);
  assert.ok(main, 'main check-in write found');
  assert.equal(main.partial, true);
  assert.ok(main.obj.ipGeo, 'ipGeo in the write');
  assert.equal(main.obj.ipGeo.isp, 'Examplenet');
  assert.equal(main.obj.ipGeo.lat, 39.7817);
  const stored = store.get(`agents/${PC}`).fields.ipGeo;
  assert.equal(stored.mapValue.fields.lat.doubleValue, 39.7817);
  assert.ok(stored.mapValue.fields.at.timestampValue);
});

await test('check-in without request.cf leaves ipGeo out and keeps the old value', async () => {
  putDoc(`agents/${PC}`, {
    hostname: 'SAMPLE-HOST', agentVersion: '0.14.56', lastCheckin: '2026-12-10T10:00:00.000Z',
    ipGeo: { isp: 'Old Example ISP', lat: 40.1, lng: -80.2, at: '2026-12-10T10:00:00.000Z' },
  });
  await checkin(undefined);
  const main = agentWrites.find((w) => 'lastCheckin' in w.obj);
  assert.ok(main, 'main check-in write found');
  assert.equal('ipGeo' in main.obj, false, 'ipGeo must not be in the write');
  assert.equal(store.get(`agents/${PC}`).fields.ipGeo.mapValue.fields.isp.stringValue, 'Old Example ISP');
  // An empty cf behaves the same.
  agentWrites.length = 0;
  await checkin({});
  const main2 = agentWrites.find((w) => 'lastCheckin' in w.obj);
  assert.equal('ipGeo' in main2.obj, false);
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exitCode = 1;
