// Tests for worker 0.6.1: alert state stored as Firestore timestamps is
// read back correctly, so the throttles and first-warn gates hold.
// Run with plain node from the worker folder:
//   node test/time-fields.test.mjs
//
// The bug: jsToFsValue stores every ISO string as timestampValue, but
// most alert state was read back with .stringValue, which is always
// undefined for a timestamp. Every throttle therefore saw "never sent"
// and every check-in re-sent the OMSA, C: drive, WSB failure and backup
// disk alerts, with a new activity entry each time.
//
// The in-memory Firestore here behaves like the real REST API on the
// two points that matter: values are encoded with the worker's own
// jsToFsValue (ISO strings become timestampValue), and a timestamp comes
// back in UTC ("...Z"), not in the form it was written ("-05:00", seven
// fractional digits). A fake that hands back the exact string written
// would hide string comparisons that fail against the real service.
//
// Some tests also load the worker as it was at commit 9be34e5 (worker
// 0.6.0, before this fix) to reproduce the old behaviour and to build
// the documents a live endpoint will have when 0.6.1 is deployed. They
// are skipped if git cannot read that commit.

import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import vm from 'node:vm';
import assert from 'node:assert/strict';

const here = dirname(fileURLToPath(import.meta.url));
const OLD_COMMIT = '9be34e5';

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

// ----- In-memory Firestore (shared by every loaded worker) -----
let store = new Map();
function resetStore() {
  store = new Map();
  chats = [];
  emails = [];
}

// Firestore returns timestamps in UTC with "Z"; whole seconds have no
// fraction. Mirror that so string comparisons fail here as they would
// against the real service.
function asFirestoreReturns(fsValue) {
  if (!fsValue || typeof fsValue !== 'object') return fsValue;
  if ('timestampValue' in fsValue) {
    const ms = Date.parse(fsValue.timestampValue);
    const iso = new Date(ms).toISOString().replace('.000Z', 'Z');
    return { timestampValue: iso };
  }
  if (fsValue.mapValue) {
    const fields = {};
    for (const [k, v] of Object.entries(fsValue.mapValue.fields || {})) fields[k] = asFirestoreReturns(v);
    return { mapValue: { fields } };
  }
  if (fsValue.arrayValue) {
    return { arrayValue: { values: (fsValue.arrayValue.values || []).map(asFirestoreReturns) } };
  }
  return fsValue;
}

function loadWorker(src) {
  src = src.replace(
    /^import\s*\{[^}]*\}\s*from\s*'jose';?\s*$/m,
    "const createRemoteJWKSet = () => null; const jwtVerify = async () => { throw new Error('stub'); };"
  );
  src = src.replace(/^export default \{/m, 'const __workerDefault = {');
  src += '\n;globalThis.__worker = __workerDefault;\n';
  const sb = {
    console: { log() {}, warn() {}, error() {} },
    URL, Date, Math, JSON, TextEncoder, TextDecoder, crypto: globalThis.crypto,
    Response, Request, Headers, fetch: (...a) => fakeFetch(...a), setTimeout, clearTimeout,
    atob, btoa, Promise, Intl,
  };
  vm.createContext(sb);
  vm.runInContext(src, sb, { filename: 'index.js' });
  sb.getServiceAccountToken = async () => 'fake-access-token';
  sb.validateToken = async () => ({ ok: true, client: 'Sample Client', clientId: null, legacy: false });
  sb.firestoreGetDoc = async (_env, _tok, path) => {
    const d = store.get(path);
    return d ? JSON.parse(JSON.stringify(d)) : null;
  };
  sb.firestoreSetDoc = async (_env, _tok, path, obj, partial = false) => {
    const prev = partial ? (store.get(path)?.fields || {}) : {};
    const fields = { ...prev };
    for (const [k, v] of Object.entries(obj)) {
      if (v === undefined) continue;
      fields[k] = asFirestoreReturns(sb.jsToFsValue(v));
    }
    store.set(path, { fields });
    return { name: path, fields };
  };
  if (typeof sb.firestoreListDocs === 'function') sb.firestoreListDocs = async () => [];
  if (typeof sb.firestoreRunQuery === 'function') sb.firestoreRunQuery = async () => [];
  return sb;
}

const NEW = loadWorker(readFileSync(join(here, '..', 'src', 'index.js'), 'utf8'));
let OLD = null;
try {
  const oldSrc = execFileSync('git', ['show', `${OLD_COMMIT}:watchtower/worker/src/index.js`], {
    cwd: here, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'],
  });
  OLD = loadWorker(oldSrc);
} catch {
  OLD = null;
}

// Store helpers. putDoc writes through jsToFsValue like the worker does;
// putRaw writes typed fields as given (for legacy string-valued docs).
function putDoc(path, obj) {
  const fields = {};
  for (const [k, v] of Object.entries(obj)) fields[k] = asFirestoreReturns(NEW.jsToFsValue(v));
  store.set(path, { fields });
}
function patchDoc(path, obj) {
  const fields = { ...(store.get(path)?.fields || {}) };
  for (const [k, v] of Object.entries(obj)) fields[k] = asFirestoreReturns(NEW.jsToFsValue(v));
  store.set(path, { fields });
}
function patchRaw(path, rawFields) {
  const fields = { ...(store.get(path)?.fields || {}), ...rawFields };
  store.set(path, { fields });
}
function plain(path) {
  const d = store.get(path);
  if (!d) return null;
  const out = {};
  for (const [k, v] of Object.entries(d.fields)) out[k] = NEW.fsDecodeField(v);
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

const ENV = { FIREBASE_PROJECT_ID: 'sample-project', ALLOWED_ORIGINS: 'https://dash.example', RESEND_API_KEY: 'sample-key', ALERT_EMAIL_TO: 'ops@example.com' };
const PC = 'sample-pc-0002';
const AGENT = `agents/${PC}`;

async function checkin(report, extra = {}, worker = NEW) {
  const ctx = { pending: [], waitUntil(p) { this.pending.push(Promise.resolve(p).catch(() => {})); } };
  const req = new Request('https://worker.example/checkin', {
    method: 'POST',
    headers: { Authorization: 'Bearer install-token', 'Content-Type': 'application/json' },
    body: JSON.stringify({ pcId: PC, hostname: 'SAMPLE-SRV01', client: 'Sample Client', agentVersion: '0.14.58', report, ...extra }),
  });
  const resp = await worker.__worker.fetch(req, ENV, ctx);
  await Promise.all(ctx.pending);
  const json = await resp.json();
  assert.equal(resp.status, 200, `checkin status ${resp.status}: ${JSON.stringify(json)}`);
  return json;
}

function seed(extra = {}) {
  putDoc(AGENT, {
    hostname: 'SAMPLE-SRV01', client: 'Sample Client', agentVersion: '0.14.58',
    externalIp: '203.0.113.20', lastCheckin: '2026-12-10T10:00:00.000Z',
    intakeEmailSent: true, ...extra,
  });
  putDoc('settings/webhook', { url: URL_GCHAT });
}

const daysAgo = (n) => new Date(Date.now() - n * 86400e3).toISOString();
const hoursAgo = (n) => new Date(Date.now() - n * 3600e3).toISOString();

// ----- Reports -----
const BASE = {
  collectedAt: '2026-12-16T10:00:00Z',
  system: { hostname: 'SAMPLE-SRV01' },
  network: { externalIp: '203.0.113.20' },
};
const rep = (extra) => ({ ...BASE, ...extra });
const OMSA_WARN = { omsa: { installed: true, healthRollup: 'warn', version: '11.0', physicalDisks: [{ id: '0:1:2', controllerId: 0, status: 'Non-Critical', predictiveFailure: 'Yes' }] } };
const OMSA_OK = { omsa: { installed: true, healthRollup: 'ok', version: '11.0' } };
const OMSA_UNKNOWN = { omsa: { installed: true, healthRollup: 'unknown', version: '11.0' } };
const C_LOW = { storage: { volumes: [{ letter: 'C:', sizeGB: 100, freeGB: 6 }] } };
const C_OK = { storage: { volumes: [{ letter: 'C:', sizeGB: 100, freeGB: 60 }] } };
// The agent sends lastBackupTime with a local offset and 7 fractional
// digits (PowerShell ToString('o')); Firestore returns it in UTC.
const ATT1 = '2026-12-13T23:00:00.1234567-05:00';
const ATT2 = '2026-12-14T23:00:00.1234567-05:00';
const ATT3 = '2026-12-15T23:00:00.1234567-05:00';
const wsbFail = (t) => ({ wsb: { installed: true, lastBackupTime: t, lastBackupResult: 'Generic failure (0x80042336)', lastSuccessfulBackup: '2026-12-01T23:00:00.0000000-05:00', detail: 'The writer experienced a transient error.' } });
const wsbOk = (t) => ({ wsb: { installed: true, lastBackupTime: t, lastBackupResult: 'Success', lastSuccessfulBackup: t } });
// Oldest backup on the newest target ~3 years ago, over the 913-day default.
const AGED = { wsb: { installed: true, lastBackupTime: ATT1, lastBackupResult: 'Success', lastSuccessfulBackup: ATT1,
  backupsByTarget: [{ target: 'Backup disk 1', oldestBackup: '2023-11-01T00:00:00Z', newestBackup: '2026-12-15T04:00:00Z' }] } };
const FRESH_DISK = { wsb: { installed: true, lastBackupTime: ATT1, lastBackupResult: 'Success', lastSuccessfulBackup: ATT1,
  backupsByTarget: [{ target: 'Backup disk 2', oldestBackup: '2026-11-01T00:00:00Z', newestBackup: '2026-12-15T04:00:00Z' }] } };

const ofEvent = (e) => chats.filter((c) => c.event === e);
const emailsMatching = (re) => emails.filter((m) => re.test(m.subject || ''));

// ----- Runner -----
let passed = 0;
let failed = 0;
let skipped = 0;
async function test(name, fn, { needsOld = false } = {}) {
  resetStore();
  if (needsOld && !OLD) {
    skipped++;
    console.log(`skip ${name} (git cannot read ${OLD_COMMIT})`);
    return;
  }
  try {
    await fn();
    passed++;
    console.log(`ok   ${name}`);
  } catch (e) {
    failed++;
    console.log(`FAIL ${name}\n     ${e && (e.stack || e.message)}`);
  }
}

// ----- The shared reader -----
await test('fsTimeString accepts timestampValue and stringValue; sameInstant ignores format', () => {
  assert.equal(NEW.fsTimeString({ timestampValue: '2026-12-16T04:00:00Z' }), '2026-12-16T04:00:00Z');
  assert.equal(NEW.fsTimeString({ stringValue: '2026-12-16T04:00:00Z' }), '2026-12-16T04:00:00Z');
  assert.equal(NEW.fsTimeString({ nullValue: null }), null);
  assert.equal(NEW.fsTimeString(undefined), null);
  assert.equal(NEW.sameInstant('2026-12-15T23:00:00.0000000-05:00', '2026-12-16T04:00:00Z'), true);
  assert.equal(NEW.sameInstant('2026-12-15T23:00:00-05:00', null), false);
});

// ----- The bug, reproduced on 0.6.0 -----
await test('0.6.0 (before the fix) re-sends OMSA, C: drive and WSB failure on every check-in', async () => {
  seed();
  for (let i = 0; i < 3; i++) await checkin(rep({ ...OMSA_WARN, ...C_LOW, ...wsbFail(ATT1) }), {}, OLD);
  assert.equal(ofEvent('omsa_warning').length, 3);
  assert.equal(ofEvent('disk_low').length, 3);
  assert.equal(ofEvent('wsb_backup_failed').length, 3);
  assert.equal(activities('omsa_warning').length, 3);
  assert.equal(activities('disk_low').length, 3);
  assert.equal(activities('wsb_failure').length, 3);
}, { needsOld: true });

// ----- OMSA -----
await test('OMSA: three check-ins send one chat, one email, one activity; state stored as timestamps', async () => {
  seed();
  for (let i = 0; i < 3; i++) await checkin(rep(OMSA_WARN));
  assert.equal(ofEvent('omsa_warning').length, 1);
  assert.equal(emailsMatching(/OMSA/).length, 1);
  assert.equal(activities('omsa_warning').length, 1);
  const f = store.get(AGENT).fields;
  assert.ok(f.omsaFirstWarnAt.timestampValue);
  assert.ok(f.omsaLastNotifiedAt.timestampValue);
});

await test('OMSA: first-warn time is kept while warning, also through an "unknown" probe', async () => {
  seed();
  await checkin(rep(OMSA_WARN));
  const first = store.get(AGENT).fields.omsaFirstWarnAt.timestampValue;
  await checkin(rep(OMSA_UNKNOWN));
  await checkin(rep(OMSA_WARN));
  assert.equal(store.get(AGENT).fields.omsaFirstWarnAt.timestampValue, first);
  assert.equal(activities('omsa_warning').length, 1);
  assert.equal(ofEvent('omsa_warning').length, 1);
});

await test('OMSA: weekly reminder after 7 days, none at 6, no extra activity', async () => {
  seed();
  await checkin(rep(OMSA_WARN));
  patchDoc(AGENT, { omsaLastNotifiedAt: daysAgo(6) });
  await checkin(rep(OMSA_WARN));
  assert.equal(ofEvent('omsa_warning').length, 1, '6 days: quiet');
  patchDoc(AGENT, { omsaLastNotifiedAt: daysAgo(7.1) });
  await checkin(rep(OMSA_WARN));
  assert.equal(ofEvent('omsa_warning').length, 2, 'past 7 days: reminder');
  await checkin(rep(OMSA_WARN));
  assert.equal(ofEvent('omsa_warning').length, 2, 'throttled again');
  assert.equal(activities('omsa_warning').length, 1);
});

await test('OMSA: recovery clears the state and the next warning fires at once', async () => {
  seed();
  await checkin(rep(OMSA_WARN));
  await checkin(rep(OMSA_OK));
  assert.equal(plain(AGENT).omsaFirstWarnAt, null);
  assert.equal(plain(AGENT).omsaLastNotifiedAt, null);
  await checkin(rep(OMSA_WARN));
  assert.equal(ofEvent('omsa_warning').length, 2);
  assert.equal(activities('omsa_warning').length, 2);
});

// ----- C: drive -----
await test('C: drive low: three check-ins send one chat, one email, one activity', async () => {
  seed();
  for (let i = 0; i < 3; i++) await checkin(rep(C_LOW));
  assert.equal(ofEvent('disk_low').length, 1);
  assert.equal(emailsMatching(/C:/).length, 1);
  assert.equal(activities('disk_low').length, 1);
});

await test('C: drive low: reminder after 7 days; a check-in without storage data keeps the state', async () => {
  seed();
  await checkin(rep(C_LOW));
  await checkin(rep({}));
  await checkin(rep(C_LOW));
  assert.equal(ofEvent('disk_low').length, 1, 'probe gap does not re-fire');
  patchDoc(AGENT, { cDriveLowLastNotifiedAt: daysAgo(8) });
  await checkin(rep(C_LOW));
  assert.equal(ofEvent('disk_low').length, 2);
  assert.equal(activities('disk_low').length, 1);
  await checkin(rep(C_OK));
  await checkin(rep(C_LOW));
  assert.equal(ofEvent('disk_low').length, 3, 're-armed after recovery');
});

// ----- WSB failure -----
await test('WSB failure: same attempt over three check-ins sends one chat, one email, one activity', async () => {
  seed();
  for (let i = 0; i < 3; i++) await checkin(rep(wsbFail(ATT1)));
  assert.equal(ofEvent('wsb_backup_failed').length, 1);
  assert.equal(emailsMatching(/FAILED/).length, 1);
  assert.equal(activities('wsb_failure').length, 1);
  assert.deepEqual(Array.from(plain(AGENT).wsbPendingFailures), []);
});

await test('WSB failure: nightly failures log each attempt, message weekly with the full digest', async () => {
  seed();
  await checkin(rep(wsbFail(ATT1)));
  await checkin(rep(wsbFail(ATT2)));
  await checkin(rep(wsbFail(ATT2)));
  await checkin(rep(wsbFail(ATT3)));
  assert.equal(activities('wsb_failure').length, 3, 'one per attempt');
  assert.equal(ofEvent('wsb_backup_failed').length, 1, 'one message inside the week');
  const pending = plain(AGENT).wsbPendingFailures;
  assert.equal(pending.length, 2, 'attempts 2 and 3 waiting for the digest');
  patchDoc(AGENT, { wsbLastNotifiedAt: daysAgo(8) });
  const ATT4 = '2026-12-16T23:00:00.1234567-05:00';
  await checkin(rep(wsbFail(ATT4)));
  assert.equal(ofEvent('wsb_backup_failed').length, 2);
  const digest = emailsMatching(/FAILED/)[1];
  assert.match(digest.subject, /3 attempts in past week/);
  assert.deepEqual(Array.from(plain(AGENT).wsbPendingFailures), []);
  await checkin(rep(wsbOk(ATT4)));
  assert.equal(plain(AGENT).wsbLastNotifiedAt, null, 'success re-arms');
});

// ----- Backup disk age -----
await test('Backup disk aged: three check-ins send one chat, one email, one activity; reminder after 7 days', async () => {
  seed();
  for (let i = 0; i < 3; i++) await checkin(rep(AGED));
  assert.equal(ofEvent('backup_disk_aged').length, 1);
  assert.equal(activities('backup_disk_aged').length, 1);
  assert.equal(emails.length, 1);
  patchDoc(AGENT, { backupDiskAgeLastNotifiedAt: daysAgo(8) });
  await checkin(rep(AGED));
  assert.equal(ofEvent('backup_disk_aged').length, 2);
  assert.equal(activities('backup_disk_aged').length, 1);
  await checkin(rep(FRESH_DISK));
  assert.equal(plain(AGENT).backupDiskAgeFirstWarnAt, null);
});

// ----- Intake -----
await test('intake: new endpoint gets one intake message on its second check-in, never again', async () => {
  // No seed: a brand-new endpoint.
  putDoc('settings/webhook', { url: URL_GCHAT });
  await checkin(rep({}));
  assert.equal(ofEvent('host_onboarded').length, 0, 'first check-in waits');
  assert.ok(store.get(AGENT).fields.intakeFirstSeenAt.timestampValue);
  await checkin(rep({}));
  assert.equal(ofEvent('host_onboarded').length, 1);
  await checkin(rep({}));
  assert.equal(ofEvent('host_onboarded').length, 1);
  assert.equal(plain(AGENT).intakeEmailSent, true);
});

// ----- Offline periods -----
const P1 = { startedAt: '2026-12-10T08:00:00Z', endedAt: '2026-12-10T09:00:00Z', durationSec: 3600, reason: 'internet_down', attempts: 4 };
const P2 = { startedAt: '2026-12-12T08:00:00Z', endedAt: '2026-12-12T08:30:00Z', durationSec: 1800, reason: 'worker_down', attempts: 2 };
await test('offline periods: kept with their times across check-ins, no duplicates', async () => {
  seed();
  for (let i = 0; i < 3; i++) await checkin(rep({}), { offlinePeriods: [P1, P2] });
  const stored = plain(AGENT).offlinePeriods;
  assert.equal(stored.length, 2);
  assert.ok(NEW.sameInstant(stored[0].startedAt, P1.startedAt));
  assert.ok(NEW.sameInstant(stored[1].endedAt, P2.endedAt));
  // The agent lost its history (reinstall): the stored periods stay.
  await checkin(rep({}), { offlinePeriods: [] });
  assert.equal(plain(AGENT).offlinePeriods.length, 2);
  // Same period sent with a different spelling of the same instant.
  await checkin(rep({}), { offlinePeriods: [{ ...P1, startedAt: '2026-12-10T03:00:00.000-05:00' }] });
  assert.equal(plain(AGENT).offlinePeriods.length, 2, 'one period, not two');
});

// ----- Legacy documents with string values -----
await test('legacy string-valued state still holds the throttles', async () => {
  seed();
  const recent = hoursAgo(20);
  patchRaw(AGENT, {
    omsaFirstWarnAt: { stringValue: daysAgo(3) },
    omsaLastNotifiedAt: { stringValue: recent },
    cDriveLowFirstWarnAt: { stringValue: daysAgo(3) },
    cDriveLowLastNotifiedAt: { stringValue: recent },
    wsbLastNotifiedAt: { stringValue: recent },
    backupDiskAgeFirstWarnAt: { stringValue: daysAgo(3) },
    backupDiskAgeLastNotifiedAt: { stringValue: recent },
    report: { mapValue: { fields: { wsb: { mapValue: { fields: { lastBackupTime: { stringValue: ATT1 } } } } } } },
    wsbPendingFailures: { arrayValue: { values: [{ mapValue: { fields: { attemptedAt: { stringValue: ATT1 }, result: { stringValue: 'x' } } } }] } },
  });
  await checkin(rep({ ...OMSA_WARN, ...C_LOW, ...wsbFail(ATT1) }));
  await checkin(rep({ ...OMSA_WARN, ...C_LOW, ...AGED, ...wsbFail(ATT1) }));
  assert.equal(chats.length, 0, JSON.stringify(chats.map((c) => c.event)));
  assert.equal(emails.length, 0);
  assert.equal(activities().length, 0);
  assert.equal(plain(AGENT).wsbPendingFailures.length, 1, 'same attempt not added twice');
});

await test('legacy string-valued intakeFirstSeenAt still sends intake on the next check-in', async () => {
  seed({ intakeEmailSent: false });
  patchRaw(AGENT, { intakeFirstSeenAt: { stringValue: hoursAgo(1) } });
  await checkin(rep({}));
  await checkin(rep({}));
  assert.equal(ofEvent('host_onboarded').length, 1);
});

// ----- Rollout: documents written by 0.6.0, first check-ins on 0.6.1 -----
await test('rollout: an endpoint alerting on every check-in under 0.6.0 goes quiet on 0.6.1', async () => {
  seed();
  const all = rep({ ...OMSA_WARN, ...C_LOW, ...wsbFail(ATT1) });
  await checkin(all, { offlinePeriods: [P1, P2] }, OLD);
  await checkin(all, { offlinePeriods: [P1, P2] }, OLD);
  const before = { chats: chats.length, acts: activities().length };
  await checkin(all, { offlinePeriods: [P1, P2] }, NEW);
  await checkin(all, { offlinePeriods: [P1, P2] }, NEW);
  assert.equal(chats.length, before.chats, 'no chat message on the first check-ins after deploy');
  assert.equal(activities().length, before.acts, 'no new activity entries');
}, { needsOld: true });

await test('rollout: a new WSB attempt after deploy logs one activity but no message inside the week', async () => {
  seed();
  await checkin(rep(wsbFail(ATT1)), {}, OLD);
  const before = ofEvent('wsb_backup_failed').length;
  await checkin(rep(wsbFail(ATT2)), {}, NEW);
  assert.equal(ofEvent('wsb_backup_failed').length, before, 'throttled by the time 0.6.0 stored');
  assert.equal(activities('wsb_failure').length, 2);
  assert.equal(plain(AGENT).wsbPendingFailures.length, 1);
}, { needsOld: true });

await test('rollout: intake state left by 0.6.0 does not send a late burst of intake messages', async () => {
  // Under 0.6.0 the intake never fired and intakeFirstSeenAt was
  // overwritten with null on the second check-in.
  putDoc('settings/webhook', { url: URL_GCHAT });
  await checkin(rep({}), {}, OLD);
  await checkin(rep({}), {}, OLD);
  await checkin(rep({}), {}, OLD);
  assert.equal(ofEvent('host_onboarded').length, 0, '0.6.0 never sent it');
  assert.equal(plain(AGENT).intakeFirstSeenAt, null);
  assert.equal(plain(AGENT).intakeEmailSent, false);
  await checkin(rep({}), {}, NEW);
  await checkin(rep({}), {}, NEW);
  assert.equal(ofEvent('host_onboarded').length, 0);
  assert.equal(emails.length, 0);
}, { needsOld: true });

await test('rollout: dateless leftovers in offlinePeriods and wsbPendingFailures are dropped', async () => {
  seed();
  await checkin(rep({}), { offlinePeriods: [P1, P2] }, OLD);
  await checkin(rep({}), { offlinePeriods: [P1, P2] }, OLD);
  const oldStored = plain(AGENT).offlinePeriods;
  assert.ok(oldStored.some((p) => !p.startedAt), '0.6.0 leaves a dateless row');
  patchRaw(AGENT, {
    wsbPendingFailures: { arrayValue: { values: [{ mapValue: { fields: { result: { stringValue: 'x' } } } }] } },
  });
  await checkin(rep({}), { offlinePeriods: [P1, P2] }, NEW);
  const stored = plain(AGENT).offlinePeriods;
  assert.equal(stored.length, 2);
  assert.ok(stored.every((p) => p.startedAt));
  assert.deepEqual(Array.from(plain(AGENT).wsbPendingFailures), []);
}, { needsOld: true });

await test('rollout: a host offline for weeks with the problem still there gets one reminder, then quiet', async () => {
  seed();
  patchDoc(AGENT, {
    omsaFirstWarnAt: daysAgo(90), omsaLastNotifiedAt: daysAgo(90),
    cDriveLowFirstWarnAt: daysAgo(90), cDriveLowLastNotifiedAt: daysAgo(90),
  });
  for (let i = 0; i < 3; i++) await checkin(rep({ ...OMSA_WARN, ...C_LOW }));
  assert.equal(ofEvent('omsa_warning').length, 1);
  assert.equal(ofEvent('disk_low').length, 1);
  assert.equal(activities().length, 0, 'not a new warning: no activity');
  const ageDays = (Date.now() - Date.parse(plain(AGENT).omsaFirstWarnAt)) / 86400e3;
  assert.ok(ageDays > 89, 'first-warn time kept, not reset');
});

console.log(`\n${passed} passed, ${failed} failed${skipped ? `, ${skipped} skipped` : ''}`);
if (failed) process.exitCode = 1;
