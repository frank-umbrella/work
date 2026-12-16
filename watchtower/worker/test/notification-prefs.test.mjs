// Dependency-free tests for the per-alert-type chat switches in
// settings/notifications (worker 0.5.0). Run with plain node from the
// worker folder:
//   node test/notification-prefs.test.mjs
//
// Same approach as agent-updated.test.mjs: read src/index.js as text,
// stub the jose import, evaluate it in a vm context and pull out the
// pure helpers by name. Nothing here touches the network or Firestore.

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import vm from 'node:vm';
import assert from 'node:assert/strict';

const here = dirname(fileURLToPath(import.meta.url));
const raw = readFileSync(join(here, '..', 'src', 'index.js'), 'utf8');
let src = raw.replace(
  /^import\s*\{[^}]*\}\s*from\s*'jose';?\s*$/m,
  "const createRemoteJWKSet = () => null; const jwtVerify = async () => { throw new Error('stub'); };"
);
src = src.replace(/^export default \{/m, 'const __workerDefault = {');

const NAMES = [
  'NOTIF_KEYS',
  'WEBHOOK_PREF_KEYS',
  'notificationPrefsFromDoc',
  'webhookTypeOn',
  'chatAlertAllowed',
  'decideAgentUpdate',
  'decideEndpointEventAlerts',
];
src += `\n;globalThis.__t = { ${NAMES.join(', ')} };\n`;

const sandbox = { console, URL, Date, Math, JSON, TextEncoder, crypto: globalThis.crypto };
vm.createContext(sandbox);
vm.runInContext(src, sandbox, { filename: 'index.js' });
const t = sandbox.__t;

let passed = 0;
let failed = 0;
function test(name, fn) {
  try {
    fn();
    passed++;
    console.log(`ok   ${name}`);
  } catch (e) {
    failed++;
    console.log(`FAIL ${name}\n     ${e && e.message}`);
  }
}

// Firestore REST shape for settings/notifications.
const fsDoc = (obj) => ({ fields: Object.fromEntries(Object.entries(obj).map(([k, v]) => [k, typeof v === 'boolean' ? { booleanValue: v } : { stringValue: String(v) }])) });

// Types that already posted a chat message before 0.5.0: default ON.
const CHAT_ON_TYPES = ['intake', 'ipChange', 'omsaWarning', 'diskLow', 'backupDiskAged', 'backupFailure', 'wsbWarnings', 'hypervAvhdx'];
const CHAT_FIELD = {
  intake: 'webhookIntake', ipChange: 'webhookIpChange', omsaWarning: 'webhookOmsaWarning',
  diskLow: 'webhookDiskLow', backupDiskAged: 'webhookBackupDiskAged', backupFailure: 'webhookBackupFailure',
  agentUpdated: 'webhookAgentUpdated', endpointEvents: 'webhookEndpointEvents',
  wsbWarnings: 'webhookWsbWarnings', hypervAvhdx: 'webhookHypervAvhdx',
};
const URL_GCHAT = 'https://chat.googleapis.com/v1/spaces/SAMPLE/messages?key=x&token=y';
const CFG = { enabled: true, webhookEnabled: null };

test('field names follow webhook<Type> beside the email keys', () => {
  for (const [type, field] of Object.entries(CHAT_FIELD)) {
    assert.equal(t.WEBHOOK_PREF_KEYS[type][0], field, type);
  }
  assert.equal(t.WEBHOOK_PREF_KEYS.uninstall, undefined, 'uninstall has no chat message');
});

test('no document: chat switches for existing chat types default on', () => {
  const p = t.notificationPrefsFromDoc(null);
  for (const type of CHAT_ON_TYPES) {
    assert.equal(p[CHAT_FIELD[type]], true, type);
    assert.equal(t.webhookTypeOn(p, type), true, type);
  }
});

test('field missing from an existing document = default', () => {
  const p = t.notificationPrefsFromDoc(fsDoc({ intake: false, updatedBy: 'admin@example.com' }));
  for (const type of CHAT_ON_TYPES) assert.equal(t.webhookTypeOn(p, type), true, type);
  assert.equal(t.webhookTypeOn(p, 'agentUpdated'), false);
  assert.equal(t.webhookTypeOn(p, 'endpointEvents'), false);
});

test('agent updated stays default off', () => {
  assert.equal(t.webhookTypeOn(t.notificationPrefsFromDoc(null), 'agentUpdated'), false);
  assert.equal(t.webhookTypeOn({}, 'agentUpdated'), false);
  assert.equal(t.webhookTypeOn(t.notificationPrefsFromDoc(fsDoc({ webhookAgentUpdated: true })), 'agentUpdated'), true);
});

test('endpoint events chat stays default off', () => {
  assert.equal(t.webhookTypeOn(t.notificationPrefsFromDoc(null), 'endpointEvents'), false);
  assert.equal(t.webhookTypeOn(t.notificationPrefsFromDoc(fsDoc({ webhookEndpointEvents: true })), 'endpointEvents'), true);
});

test('a non-boolean value is ignored (default kept)', () => {
  const p = t.notificationPrefsFromDoc(fsDoc({ webhookDiskLow: 'false', webhookAgentUpdated: 'true' }));
  assert.equal(t.webhookTypeOn(p, 'diskLow'), true);
  assert.equal(t.webhookTypeOn(p, 'agentUpdated'), false);
  assert.equal(t.webhookTypeOn({ webhookDiskLow: 'false' }, 'diskLow'), true);
});

test('each type is gated by its own switch only', () => {
  for (const off of CHAT_ON_TYPES) {
    const p = t.notificationPrefsFromDoc(fsDoc({ [CHAT_FIELD[off]]: false }));
    for (const type of CHAT_ON_TYPES) {
      assert.equal(t.chatAlertAllowed(p, CFG, URL_GCHAT, type), type !== off, `${off} off -> ${type}`);
    }
    assert.equal(t.webhookTypeOn(p, 'agentUpdated'), false, `${off} off -> agentUpdated`);
    assert.equal(t.webhookTypeOn(p, 'endpointEvents'), false, `${off} off -> endpointEvents`);
  }
});

test('turning a chat switch off leaves the email switches as they were', () => {
  const allChatOff = Object.fromEntries(Object.values(CHAT_FIELD).map((f) => [f, false]));
  const p = t.notificationPrefsFromDoc(fsDoc(allChatOff));
  for (const k of t.NOTIF_KEYS) assert.equal(p[k], true, k);
  assert.equal(p.emailEndpointEvents, false);
  const p2 = t.notificationPrefsFromDoc(fsDoc({ ...allChatOff, diskLow: false, emailEndpointEvents: true }));
  assert.equal(p2.diskLow, false);
  assert.equal(p2.intake, true);
  assert.equal(p2.emailEndpointEvents, true);
});

test('turning an email switch off leaves the chat switch on', () => {
  const p = t.notificationPrefsFromDoc(fsDoc({ backupFailure: false }));
  assert.equal(p.backupFailure, false);
  assert.equal(t.chatAlertAllowed(p, CFG, URL_GCHAT, 'backupFailure'), true);
});

test('per-endpoint gates still apply on top of the switch', () => {
  const p = t.notificationPrefsFromDoc(null);
  assert.equal(t.chatAlertAllowed(p, { webhookEnabled: false }, URL_GCHAT, 'ipChange'), false, 'endpoint webhook off');
  assert.equal(t.chatAlertAllowed(p, { webhookEnabled: true }, URL_GCHAT, 'ipChange'), true, 'endpoint webhook on');
  assert.equal(t.chatAlertAllowed(p, CFG, null, 'ipChange'), false, 'no URL');
  assert.equal(t.chatAlertAllowed(p, CFG, '', 'ipChange'), false, 'empty URL');
  assert.equal(t.chatAlertAllowed(p, null, URL_GCHAT, 'ipChange'), true, 'no config doc');
});

test('unknown type and uninstall never send chat', () => {
  const p = t.notificationPrefsFromDoc(null);
  assert.equal(t.webhookTypeOn(p, 'uninstall'), false);
  assert.equal(t.chatAlertAllowed(p, CFG, URL_GCHAT, 'uninstall'), false);
  assert.equal(t.webhookTypeOn(p, 'nope'), false);
});

test('endpoint event chat decision reads the shared switch', () => {
  const ev = { id: 'e1', kind: 'crash', at: new Date(Date.now() - 60e3).toISOString(), detail: {} };
  const base = { created: [ev], batch: [ev], storedNearby: [], config: CFG, webhookUrl: URL_GCHAT, emailReady: true };
  const off = t.decideEndpointEventAlerts({ ...base, prefs: t.notificationPrefsFromDoc(null) });
  assert.equal(off.webhook, false);
  const on = t.decideEndpointEventAlerts({ ...base, prefs: t.notificationPrefsFromDoc(fsDoc({ webhookEndpointEvents: true })) });
  assert.equal(on.webhook, true);
  assert.equal(on.email, false, 'email switch untouched');
  const otherOff = t.decideEndpointEventAlerts({ ...base, prefs: t.notificationPrefsFromDoc(fsDoc({ webhookEndpointEvents: true, webhookDiskLow: false })) });
  assert.equal(otherOff.webhook, true, 'another type off does not affect it');
});

// Call-site check: every chat send in the check-in path goes through
// chatAlertAllowed with its own type, once each, and no bare
// "webhookEnabled !== false && effectiveWebhookUrl" gate is left.
test('every check-in chat send is gated by its own type', () => {
  assert.equal(/config\.webhookEnabled !== false && effectiveWebhookUrl/.test(raw), false, 'bare gate left');
  for (const type of CHAT_ON_TYPES) {
    const n = raw.split(`chatAlertAllowed(notifPrefs, config, effectiveWebhookUrl, '${type}')`).length - 1;
    assert.equal(n, 1, `${type} gate count`);
  }
  assert.ok(raw.includes("prefOn: webhookTypeOn(notifPrefs, 'agentUpdated')"), 'agent updated reads the shared switch');
  const sends = raw.match(/postWebhook\((effectiveWebhookUrl|ac\.webhookUrl),/g) || [];
  assert.equal(sends.length, 10, 'eight check-in types + agent updated + endpoint events');
});

test('agent updated decision unchanged when the switch is read through the helper', () => {
  const base = { firstSeen: false, prevVer: '0.14.50', newVer: '0.14.55', webhookUrl: URL_GCHAT, config: CFG, retired: false, snoozed: false };
  assert.equal(t.decideAgentUpdate({ ...base, prefOn: t.webhookTypeOn(t.notificationPrefsFromDoc(null), 'agentUpdated') }).sendWebhook, false);
  assert.equal(t.decideAgentUpdate({ ...base, prefOn: t.webhookTypeOn(t.notificationPrefsFromDoc(fsDoc({ webhookAgentUpdated: true })), 'agentUpdated') }).sendWebhook, true);
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exitCode = 1;
