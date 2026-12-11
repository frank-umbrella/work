// Dependency-free tests for the agent_updated / update_applied logic.
// Run with plain node from the worker folder:
//   node test/agent-updated.test.mjs
//
// The worker is not restructured for testing. This file reads
// src/index.js as text, swaps the `jose` import for a stub and the
// `export default` for a local const, then evaluates it in a vm context
// and pulls out the pure helpers by name. Nothing here touches the
// network or Firestore.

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

const NAMES = [
  'compareAgentVersions',
  'agentVersionChange',
  'agentUpdatedPrefFromDoc',
  'decideAgentUpdate',
  'buildWebhookBody',
  'eventMeta',
  'humanSummary',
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

const URL_GCHAT = 'https://chat.googleapis.com/v1/spaces/SAMPLE/messages?key=x&token=y';
const BASE = {
  firstSeen: false,
  prevVer: '0.14.50',
  newVer: '0.14.55',
  forced: false,
  prefOn: true,
  webhookUrl: URL_GCHAT,
  config: { enabled: true, webhookEnabled: null },
  retired: false,
  snoozed: false,
};
const decide = (over) => t.decideAgentUpdate({ ...BASE, ...over });

test('first check-in does not fire', () => {
  const d = decide({ firstSeen: true, prevVer: null });
  assert.equal(d.logActivity, false);
  assert.equal(d.sendWebhook, false);
});

test('"unknown" previous version does not fire', () => {
  const d = decide({ prevVer: 'unknown' });
  assert.equal(d.logActivity, false);
  assert.equal(d.sendWebhook, false);
});

test('"unknown" new version does not fire', () => {
  const d = decide({ newVer: 'unknown' });
  assert.equal(d.logActivity, false);
  assert.equal(d.sendWebhook, false);
});

test('empty or missing versions do not fire', () => {
  assert.equal(decide({ prevVer: '' }).logActivity, false);
  assert.equal(decide({ newVer: undefined }).logActivity, false);
});

test('same version does not fire', () => {
  const d = decide({ newVer: '0.14.50' });
  assert.equal(d.logActivity, false);
  assert.equal(d.sendWebhook, false);
});

test('upgrade logs activity and sends webhook', () => {
  const d = decide({});
  assert.equal(d.logActivity, true);
  assert.equal(d.sendWebhook, true);
  assert.equal(d.change.from, '0.14.50');
  assert.equal(d.change.to, '0.14.55');
  assert.equal(d.change.direction, 'upgrade');
  assert.equal(d.change.forced, undefined);
});

test('downgrade is labelled downgrade', () => {
  const d = decide({ prevVer: '0.14.55', newVer: '0.14.50' });
  assert.equal(d.change.direction, 'downgrade');
  const meta = t.eventMeta({ event: 'agent_updated', direction: 'downgrade', from: '0.14.55', to: '0.14.50' });
  assert.equal(meta.headline, 'Agent downgraded');
});

test('0.14.9 < 0.14.50 (numeric, not string, ordering)', () => {
  assert.equal(t.compareAgentVersions('0.14.9', '0.14.50'), -1);
  assert.equal(t.compareAgentVersions('0.14.50', '0.14.9'), 1);
  assert.equal(t.compareAgentVersions('0.14.50', '0.14.50'), 0);
  assert.equal(t.compareAgentVersions('0.15', '0.15.0'), 0);
  assert.equal(decide({ prevVer: '0.14.9', newVer: '0.14.50' }).change.direction, 'upgrade');
});

test('non-numeric version falls back to "changed"', () => {
  assert.equal(t.compareAgentVersions('0.15.0-beta', '0.15.0'), null);
  assert.equal(decide({ prevVer: '0.15.0-beta', newVer: '0.15.0' }).change.direction, 'changed');
});

test('forced flag carried through', () => {
  const d = decide({ forced: true });
  assert.equal(d.change.forced, true);
});

test('switch off = activity logged, no webhook', () => {
  const d = decide({ prefOn: false });
  assert.equal(d.logActivity, true);
  assert.equal(d.sendWebhook, false);
});

test('switch missing in settings/notifications = off', () => {
  assert.equal(t.agentUpdatedPrefFromDoc(null), false);
  assert.equal(t.agentUpdatedPrefFromDoc({ fields: {} }), false);
  assert.equal(t.agentUpdatedPrefFromDoc({ fields: { intake: { booleanValue: true } } }), false);
  assert.equal(t.agentUpdatedPrefFromDoc({ fields: { webhookAgentUpdated: { stringValue: 'true' } } }), false);
  assert.equal(t.agentUpdatedPrefFromDoc({ fields: { webhookAgentUpdated: { booleanValue: false } } }), false);
  assert.equal(t.agentUpdatedPrefFromDoc({ fields: { webhookAgentUpdated: { booleanValue: true } } }), true);
  const d = decide({ prefOn: t.agentUpdatedPrefFromDoc({ fields: {} }) });
  assert.equal(d.logActivity, true);
  assert.equal(d.sendWebhook, false);
});

test('webhookEnabled false = no webhook', () => {
  const d = decide({ config: { enabled: true, webhookEnabled: false } });
  assert.equal(d.logActivity, true);
  assert.equal(d.sendWebhook, false);
});

test('no webhook URL = no webhook', () => {
  const d = decide({ webhookUrl: null });
  assert.equal(d.logActivity, true);
  assert.equal(d.sendWebhook, false);
});

test('endpoint snoozed, retired or monitoring off = no webhook, activity still logged', () => {
  for (const over of [{ snoozed: true }, { retired: true }, { config: { enabled: false } }]) {
    const d = decide(over);
    assert.equal(d.logActivity, true);
    assert.equal(d.sendWebhook, false);
  }
});

const PAYLOAD = {
  event: 'agent_updated',
  pcId: 'sample-pc-0001',
  hostname: 'NWD-FRONT-01',
  client: 'Northwind Dental (sample)',
  from: '0.14.50',
  to: '0.14.55',
  direction: 'upgrade',
  forced: true,
  when: '2026-12-10T15:04:00.000Z',
};

test('Google Chat body is valid Cards v2 JSON with hostname and both versions', () => {
  const body = JSON.parse(JSON.stringify(t.buildWebhookBody(URL_GCHAT, PAYLOAD)));
  assert.equal(typeof body.text, 'string');
  assert.ok(Array.isArray(body.cardsV2) && body.cardsV2.length === 1);
  const card = body.cardsV2[0];
  assert.equal(typeof card.cardId, 'string');
  assert.equal(card.card.header.title, 'Watchtower');
  assert.equal(card.card.header.subtitle, 'Northwind Dental (sample)');
  const widgets = card.card.sections[0].widgets;
  assert.ok(Array.isArray(widgets) && widgets.length > 0);
  for (const w of widgets) {
    assert.ok(w.decoratedText || w.buttonList, 'every widget is decoratedText or buttonList');
  }
  const s = JSON.stringify(body);
  assert.ok(s.includes('NWD-FRONT-01'));
  assert.ok(s.includes('0.14.50'));
  assert.ok(s.includes('0.14.55'));
  assert.ok(s.includes('Agent updated'));
  assert.ok(s.includes('Forced from the dashboard'));
  const labels = widgets.filter((w) => w.decoratedText).map((w) => w.decoratedText.topLabel);
  assert.ok(labels.includes('Endpoint'));
  assert.ok(labels.includes('Client'));
  assert.ok(labels.includes('Version'));
  assert.ok(!labels.includes('Host'), 'no duplicate Host row');
  const btn = widgets.find((w) => w.buttonList).buttonList.buttons[0];
  assert.ok(btn.onClick.openLink.url.includes('pc=sample-pc-0001'));
});

test('Discord, Teams, Slack and generic bodies carry hostname and versions', () => {
  const urls = {
    discord: 'https://discord.com/api/webhooks/1/sample',
    teams: 'https://sample.webhook.office.com/webhookb2/x',
    slack: 'https://hooks.slack.com/services/T/B/x',
    generic: 'https://example.invalid/hook',
  };
  for (const [name, url] of Object.entries(urls)) {
    const body = t.buildWebhookBody(url, PAYLOAD);
    const s = JSON.stringify(body);
    assert.ok(s.includes('NWD-FRONT-01'), `${name}: hostname`);
    assert.ok(s.includes('0.14.50') && s.includes('0.14.55'), `${name}: versions`);
  }
  assert.ok(Array.isArray(t.buildWebhookBody(urls.discord, PAYLOAD).embeds));
  assert.equal(t.buildWebhookBody(urls.teams, PAYLOAD)['@type'], 'MessageCard');
  assert.ok(Array.isArray(t.buildWebhookBody(urls.slack, PAYLOAD).attachments));
  assert.equal(t.buildWebhookBody(urls.generic, PAYLOAD).event, 'agent_updated');
});

test('summary line reads plainly', () => {
  assert.equal(
    t.humanSummary({ ...PAYLOAD, forced: false }),
    'Watchtower · Northwind Dental (sample) · Agent updated on NWD-FRONT-01: 0.14.50 to 0.14.55'
  );
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exitCode = 1;
