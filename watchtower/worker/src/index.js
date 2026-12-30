// watchtower-worker — Cloudflare Worker that receives check-ins from
// watchtower agents (Windows services running on client PCs), writes
// status + history to Firestore via service-account JWT, and fires
// Resend email + optional webhook POST when the external IP changes.
//
// Agent → Worker auth: Authorization: Bearer <install token>.
//   v0.2.0+ uses per-client tokens stored as SHA-256 hashes in
//   /install_tokens/{hash}; raw tokens are entered at install time in
//   the agent wizard (or passed via /TOKEN= for silent installs).
//   See validateToken() — the legacy env-var WATCHTOWER_INSTALL_TOKEN
//   is still honored as a single shared-secret fallback / emergency
//   backdoor.
//
// Worker → Firestore auth: service-account JSON (FIREBASE_SERVICE_ACCOUNT_JSON
//   secret) → OAuth2 access token via JWT-bearer grant → Firestore REST API.
//   Service-account writes bypass firestore.rules entirely.
//
// Worker → Resend: RESEND_API_KEY secret → POST https://api.resend.com/emails.
//
// No cron handler here — this worker is event-driven by agent POSTs.

import { createRemoteJWKSet, jwtVerify } from 'jose';

const FIRESTORE_BASE = 'https://firestore.googleapis.com/v1';
const RESEND_BASE = 'https://api.resend.com';
const DELL_API_BASE = 'https://apigtwb2c.us.dell.com';
const FIREBASE_PROJECT_ID = 'watchtower-6fbe1';

// Recurring-error notification throttle. For alerts that fire repeatedly
// while a condition persists (OMSA still warning, disk still low, WSB
// still failing nightly, backup disk still aged), we want to remind the
// operator at most once a week so a single chronic host doesn't bury
// their inbox.
//
// Per alert type we track <type>LastNotifiedAt on the agent doc. Each
// check-in:
//   - If the condition is true AND (never notified OR >= 7 days since
//     last notification), fire + update lastNotifiedAt to now.
//   - Otherwise stay silent.
//   - On recovery (condition becomes false definitively), clear
//     lastNotifiedAt so the next occurrence re-arms immediately.
//
// Activity-log entries still fire on every state transition (e.g. each
// new failed WSB attempt logs one activity row) so the audit trail
// stays complete -- only the email/webhook is throttled.
const RECURRING_ALERT_INTERVAL_MS = 7 * 24 * 60 * 60 * 1000;
function shouldSendRecurringAlert(lastNotifiedIso, nowMs) {
  if (!lastNotifiedIso) return true;
  const last = Date.parse(lastNotifiedIso);
  if (!Number.isFinite(last)) return true;
  return (nowMs - last) >= RECURRING_ALERT_INTERVAL_MS;
}

// JWKS for verifying Firebase ID tokens. createRemoteJWKSet handles
// caching + key rotation across requests automatically; this lives at
// module scope so a single worker instance reuses one JWKS across many
// requests.
const FIREBASE_JWKS = createRemoteJWKSet(
  new URL('https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com')
);

// In-memory cache for the Dell OAuth access token. Tokens live ~1h; we
// refresh 5 min early. Module scope = shared across requests on the
// same worker isolate. The Cache API isn't used here because the token
// is a single global value, not per-request, and Cache API has
// stronger consistency guarantees than we need.
let _dellTokenCache = { token: null, expiresAt: 0 };

// ═════════════════════════════════════════════════════════════════════
// HTTP entrypoint
// ═════════════════════════════════════════════════════════════════════

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    // CORS preflight — only allowed origins (set in wrangler.toml) get a 204.
    if (request.method === 'OPTIONS') {
      return handleOptions(request, env);
    }

    // Liveness probe — no auth.
    if (url.pathname === '/healthz' && request.method === 'GET') {
      return jsonResponse({ ok: true, ts: Date.now(), service: 'watchtower-worker' }, 200);
    }

    if (url.pathname === '/checkin' && request.method === 'POST') {
      return handleCheckin(request, env, ctx);
    }

    // POST /events -- endpoint event log from the agent (0.14.57+).
    // Install-token auth like /checkin; no CORS.
    if (url.pathname === '/events' && request.method === 'POST') {
      return handleEvents(request, env, ctx);
    }

    if (url.pathname === '/validate' && request.method === 'GET') {
      return handleValidate(request, env, ctx);
    }

    if (url.pathname === '/warranty' && request.method === 'GET') {
      return withCors(await handleWarranty(request, env, ctx), env, request);
    }

    if (url.pathname === '/latest-version' && request.method === 'GET') {
      return withCors(await handleLatestVersion(request, env, ctx), env, request);
    }

    if (url.pathname === '/test-webhook' && request.method === 'POST') {
      return withCors(await handleTestWebhook(request, env, ctx), env, request);
    }

    if (url.pathname === '/reassign-client' && request.method === 'POST') {
      return withCors(await handleReassignClient(request, env, ctx), env, request);
    }

    if (url.pathname === '/rename-client' && request.method === 'POST') {
      return withCors(await handleRenameClient(request, env, ctx), env, request);
    }

    // POST /uninstall — agent phones home from Inno Setup's uninstall step.
    // Auth is the install token (same as /checkin), NOT a Firebase ID token.
    // No CORS — called from native WinHttp, not the browser.
    if (url.pathname === '/uninstall' && request.method === 'POST') {
      return handleUninstall(request, env, ctx);
    }

    // POST /decommission — admin marks a host decommissioned from the
    // dashboard. Used for offline / dead hosts that can't phone home on
    // their own, or to schedule a live host's uninstall + immediately
    // hide it from the active fleet view.
    if (url.pathname === '/decommission' && request.method === 'POST') {
      return withCors(await handleAdminDecommission(request, env, ctx), env, request);
    }

    // POST /force-update — admin pushes "install latest version on next
    // check-in" to a single host without flipping the per-host autoUpdate
    // toggle on permanently. Writes a one-shot flag to the agent's config
    // doc; agent applies it next time it checks in (within 24h max) and
    // the flag self-clears once the new version is reported.
    if (url.pathname === '/force-update' && request.method === 'POST') {
      return withCors(await handleForceUpdate(request, env, ctx), env, request);
    }

    // POST /enable-logmein -- admin asks one endpoint to set its LogMeIn
    // service to automatic start and start it at the next check-in.
    // One-shot: delivered once, then cleared. { pcId, cancel: true }
    // withdraws a request that has not been delivered yet.
    if (url.pathname === '/enable-logmein' && request.method === 'POST') {
      return withCors(await handleEnableLogmein(request, env, ctx), env, request);
    }

    // POST /resend-intake -- re-fire the host-onboarded intake email for
    // a specific host on demand. Useful when the recipient was wrong /
    // missing the first time, or to forward to a client contact after
    // the initial admin-only send. Uses the host's most recent stored
    // report payload so the email matches what the dashboard shows
    // right now (not stale first-check-in data).
    if (url.pathname === '/resend-intake' && request.method === 'POST') {
      return withCors(await handleResendIntake(request, env, ctx), env, request);
    }

    return jsonResponse({ error: 'Not found', path: url.pathname }, 404);
  },
};

// ═════════════════════════════════════════════════════════════════════
// POST /reassign-client — change a host's client assignment
// ═════════════════════════════════════════════════════════════════════
//
// Operator picks a different client in the drawer's "Client" dropdown.
// The agent's check-in normally trusts the token-bound client name
// (commit acb34ac, the per-client install token model), so without this
// endpoint the only way to re-label a host would be to revoke its
// token + reinstall with a new one — overkill for a typo.
//
// Two writes, atomic from the operator's perspective:
//   1. /agents/{pcId} client + clientId fields — so the fleet table
//      reflects the change immediately without waiting for the next
//      check-in to refresh
//   2. /agents/{pcId}/config/current clientIdOverride — so subsequent
//      check-ins preserve the change instead of reverting to the
//      token's binding (handleCheckin reads this; see resolveClient)
//
// Pass clientId=null in the body to clear the override and let the
// token-bound default take effect on the next check-in.
//
// Auth: Bearer <Firebase ID token>, same as other admin endpoints.
async function handleReassignClient(request, env, ctx) {
  const authHeader = request.headers.get('Authorization') || '';
  const idToken = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : '';
  if (!idToken) return jsonResponse({ error: 'Missing sign-in token' }, 401);
  let claims;
  try {
    claims = await verifyFirebaseIdToken(idToken);
  } catch (e) {
    return jsonResponse({ error: 'Invalid or expired sign-in token' }, 401);
  }
  const email = (claims.email || '').toLowerCase();
  if (!claims.email_verified || !email.endsWith('@umbrellaautomation.com')) {
    return jsonResponse({ error: 'Not authorized — domain mismatch' }, 403);
  }

  let body;
  try {
    body = await request.json();
  } catch (e) {
    return jsonResponse({ error: 'Body must be JSON' }, 400);
  }
  const { pcId, clientId } = body || {};
  if (!pcId || typeof pcId !== 'string') {
    return jsonResponse({ error: 'pcId required' }, 400);
  }

  const accessToken = await getServiceAccountToken(env);

  // Confirm the agent exists. Avoids creating stub /agents docs by
  // mistyping pcId in the dashboard.
  const agentDoc = await firestoreGetDoc(env, accessToken, `agents/${pcId}`);
  if (!agentDoc || !agentDoc.fields) {
    return jsonResponse({ error: 'Agent not found' }, 404);
  }
  const previousClient = agentDoc.fields.client?.stringValue || null;
  const previousClientId = agentDoc.fields.clientId?.stringValue || null;
  const hostname = agentDoc.fields.hostname?.stringValue || pcId;

  // Resolve the new client name. clientId=null/empty means reset to
  // the token-bound default; in that case we fall back to whatever the
  // most recent check-in's `client` field was (best approximation —
  // we don't know which token was used at install time).
  let newClient = null;
  let newClientId = null;
  if (clientId) {
    const clientDoc = await firestoreGetDoc(env, accessToken, `clients/${clientId}`);
    if (!clientDoc || !clientDoc.fields) {
      return jsonResponse({ error: 'Client not found' }, 404);
    }
    newClient = clientDoc.fields.name?.stringValue || '(unnamed)';
    newClientId = clientId;
  } else {
    // Reset — preserve existing client name from the agent doc since
    // it's our best guess at what the token would have said. The next
    // check-in will overwrite from the actual token-bound value.
    newClient = agentDoc.fields.client?.stringValue || 'unknown';
    newClientId = agentDoc.fields.clientId?.stringValue || null;
  }

  // Write 1: agent doc fields. PARTIAL via updateMask so we touch only
  // client + clientId and leave lastCheckin / hostname / report / etc
  // intact. Without partial=true, Firestore PATCH would REPLACE the
  // entire doc with just these two fields -- the bug that made
  // reassigned hosts vanish from the Endpoints table (the dashboard's
  // orderBy('lastCheckin', 'desc') query then excludes the doc).
  await firestoreSetDoc(env, accessToken, `agents/${pcId}`, {
    client: newClient,
    clientId: newClientId,
  }, /* partial */ true);

  // Write 2: config doc. PARTIAL same reason.
  await firestoreSetDoc(env, accessToken, `agents/${pcId}/config/current`, {
    clientIdOverride: clientId || null,
    updatedAt: new Date().toISOString(),
    updatedBy: email,
  }, /* partial */ true);

  // Activity log
  ctx.waitUntil(logActivity(env, accessToken, {
    type: 'host_reassigned',
    actor: { type: 'admin', id: email },
    target: { type: 'host', id: pcId, label: hostname },
    client: newClient,
    details: {
      previousClient,
      previousClientId,
      newClient,
      newClientId,
      cleared: !clientId,
    },
  }));

  return jsonResponse({
    ok: true,
    pcId,
    client: newClient,
    clientId: newClientId,
    cleared: !clientId,
  }, 200);
}

// ═════════════════════════════════════════════════════════════════════
// Firestore field decoder -- recursively convert a Firestore REST-API
// field tree (stringValue / integerValue / mapValue / arrayValue / ...)
// back into a plain JS object. Used by /resend-intake to pull the
// stored report off the agent doc and feed it to sendIntakeEmail()
// which expects the original-shape plain-object payload.
// ═════════════════════════════════════════════════════════════════════
function fsDecodeField(field) {
  if (!field || typeof field !== 'object') return null;
  if ('stringValue'    in field) return field.stringValue;
  if ('integerValue'   in field) return parseInt(field.integerValue, 10);
  if ('doubleValue'    in field) return field.doubleValue;
  if ('booleanValue'   in field) return field.booleanValue;
  if ('nullValue'      in field) return null;
  if ('timestampValue' in field) return field.timestampValue;
  if ('arrayValue'     in field) {
    const vs = field.arrayValue?.values || [];
    return vs.map(fsDecodeField);
  }
  if ('mapValue'       in field) {
    const out = {};
    const fields = field.mapValue?.fields || {};
    for (const [k, v] of Object.entries(fields)) out[k] = fsDecodeField(v);
    return out;
  }
  return null;
}

// ═════════════════════════════════════════════════════════════════════
// POST /resend-intake -- re-fire the host-onboarded intake email for a
// specific host on demand. Recipient is the standard ALERT_TO. Uses the
// most-recent stored report from the agent doc so the email content
// matches what the dashboard renders right now (not a stale snapshot).
//
// Body: { pcId } OR { hostname }. If hostname given but pcId isn't, we
// scan /agents for the first match (hostnames aren't strictly unique
// across clients in our data model but realistically are -- if you've
// got two hosts with the same name on different clients you'll need
// to pass pcId explicitly).
//
// Auth: Bearer Firebase ID token, @umbrellaautomation.com (same gate
// as /reassign-client / /rename-client / /decommission).
// ═════════════════════════════════════════════════════════════════════
async function handleResendIntake(request, env, ctx) {
  const authHeader = request.headers.get('Authorization') || '';
  const idToken = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : '';
  if (!idToken) return jsonResponse({ error: 'Missing sign-in token' }, 401);
  let claims;
  try {
    claims = await verifyFirebaseIdToken(idToken);
  } catch (e) {
    return jsonResponse({ error: 'Invalid or expired sign-in token' }, 401);
  }
  const email = (claims.email || '').toLowerCase();
  if (!claims.email_verified || !email.endsWith('@umbrellaautomation.com')) {
    return jsonResponse({ error: 'Not authorized -- domain mismatch' }, 403);
  }

  let body;
  try {
    body = await request.json();
  } catch (e) {
    return jsonResponse({ error: 'Body must be JSON' }, 400);
  }
  let { pcId, hostname } = body || {};
  if (!pcId && !hostname) {
    return jsonResponse({ error: 'pcId or hostname required' }, 400);
  }

  const accessToken = await getServiceAccountToken(env);

  // hostname lookup fallback: use the existing structured-query helper
  // so we don't have to list/scan the whole agents collection.
  if (!pcId && hostname) {
    const ids = await firestoreQueryDocIds(env, accessToken, 'agents', 'hostname', hostname);
    if (!ids || ids.length === 0) {
      // Try case-insensitive match -- some hosts report uppercase, some
      // lowercase; the Firestore query is case-sensitive. Fall back to
      // trying both common casings.
      const tryLower = hostname.toLowerCase();
      const tryUpper = hostname.toUpperCase();
      let alt = [];
      if (tryLower !== hostname) alt = await firestoreQueryDocIds(env, accessToken, 'agents', 'hostname', tryLower);
      if ((!alt || alt.length === 0) && tryUpper !== hostname) {
        alt = await firestoreQueryDocIds(env, accessToken, 'agents', 'hostname', tryUpper);
      }
      if (!alt || alt.length === 0) {
        return jsonResponse({ error: `No host matching hostname='${hostname}'` }, 404);
      }
      ids.push(...alt);
    }
    if (ids.length > 1) return jsonResponse({ error: `Multiple hosts match hostname='${hostname}' -- pass pcId instead`, matches: ids.length }, 409);
    pcId = ids[0];
  }

  const agentDoc = await firestoreGetDoc(env, accessToken, `agents/${pcId}`);
  if (!agentDoc || !agentDoc.fields) {
    return jsonResponse({ error: 'Agent not found' }, 404);
  }
  const f = agentDoc.fields;
  const decodedReport = fsDecodeField(f.report) || {};
  const out = {
    pcId,
    hostname: f.hostname?.stringValue || pcId,
    client: f.client?.stringValue || 'unknown',
    agentVersion: f.agentVersion?.stringValue || 'unknown',
    when: new Date().toISOString(),
    externalIp: f.externalIp?.stringValue || null,
    report: decodedReport,
  };

  try {
    await sendIntakeEmail(env, out);
  } catch (e) {
    return jsonResponse({ error: 'sendIntakeEmail failed', detail: String(e?.message || e) }, 500);
  }

  ctx.waitUntil(logActivity(env, accessToken, {
    type: 'intake_email_resent',
    actor: { type: 'admin', id: email },
    target: { type: 'host', id: pcId, label: out.hostname },
    client: out.client,
    details: { triggeredBy: email },
  }));

  return jsonResponse({ ok: true, pcId, hostname: out.hostname, client: out.client, sentTo: env.ALERT_TO }, 200);
}

// ═════════════════════════════════════════════════════════════════════
// POST /rename-client — rename a client + cascade through agents / tokens
// ═════════════════════════════════════════════════════════════════════
//
// Admin-only. Auth via Firebase ID token with verified
// @umbrellaautomation.com email (same gate as /reassign-client).
//
// Why a worker endpoint rather than dashboard-direct writes:
//   * /agents/{pcId} is service-account-only per firestore.rules
//     (allow create/update/delete: if false). Admins read it directly
//     but can't mutate, so the cascade has to happen here.
//   * Atomicity matters -- if we rename /clients/{id}.name but leave
//     /agents/* and /install_tokens/* showing the stale name, the UI
//     looks inconsistent until each agent's next check-in eventually
//     overwrites it. Doing all writes in one server-side call closes
//     that window.
//
// Request body:  { clientId, newName }
// Response:      { ok, clientId, oldName, newName, cascadedAgents, cascadedTokens }
async function handleRenameClient(request, env, ctx) {
  const authHeader = request.headers.get('Authorization') || '';
  const idToken = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : '';
  if (!idToken) return jsonResponse({ error: 'Missing sign-in token' }, 401);
  let claims;
  try {
    claims = await verifyFirebaseIdToken(idToken);
  } catch (e) {
    return jsonResponse({ error: 'Invalid or expired sign-in token' }, 401);
  }
  const email = (claims.email || '').toLowerCase();
  if (!claims.email_verified || !email.endsWith('@umbrellaautomation.com')) {
    return jsonResponse({ error: 'Not authorized — domain mismatch' }, 403);
  }

  let body;
  try {
    body = await request.json();
  } catch (e) {
    return jsonResponse({ error: 'Body must be JSON' }, 400);
  }
  const { clientId, newName } = body || {};
  if (!clientId || typeof clientId !== 'string') {
    return jsonResponse({ error: 'clientId required' }, 400);
  }
  const trimmed = (newName || '').trim();
  if (!trimmed) {
    return jsonResponse({ error: 'newName required (non-empty)' }, 400);
  }
  if (trimmed.length > 80) {
    return jsonResponse({ error: 'newName too long (max 80 chars)' }, 400);
  }

  const accessToken = await getServiceAccountToken(env);

  // Confirm the client doc exists + capture the old name for the activity log.
  const clientDoc = await firestoreGetDoc(env, accessToken, `clients/${clientId}`);
  if (!clientDoc || !clientDoc.fields) {
    return jsonResponse({ error: 'Client not found' }, 404);
  }
  const oldName = clientDoc.fields.name?.stringValue || '(unnamed)';
  if (oldName === trimmed) {
    // No-op -- short-circuit so we don't pollute the activity log with
    // identity renames (fat-fingered Save after the modal opens).
    return jsonResponse({ ok: true, clientId, oldName, newName: trimmed, cascadedAgents: 0, cascadedTokens: 0, noop: true }, 200);
  }

  // Write 1: the canonical client name. PARTIAL so we don't wipe
  // createdAt / notes / etc.
  await firestoreSetDoc(env, accessToken, `clients/${clientId}`, {
    name: trimmed,
    renamedAt: new Date().toISOString(),
    renamedBy: email,
  }, /* partial */ true);

  // Write 2: cascade to every /agents doc carrying the old denorm name.
  // Match on clientId (the stable identifier), not the name, in case
  // some agent doc has a stale name we want to fix at the same time.
  const agentPcIds = await firestoreQueryDocIds(env, accessToken, 'agents', 'clientId', clientId);
  for (const pcId of agentPcIds) {
    try {
      await firestoreSetDoc(env, accessToken, `agents/${pcId}`, {
        client: trimmed,
      }, /* partial */ true);
    } catch (e) {
      // Don't abort the whole rename if one agent doc is wedged --
      // log and continue; the next check-in from that host will fix
      // its own client field from the resolved token-bound value.
      console.error(`Rename cascade: agent ${pcId} update failed (non-fatal):`, e);
    }
  }

  // Write 3: cascade to every /install_tokens doc bound to this client.
  // Same denorm: tokens carry a `client` string for UI display.
  const tokenHashes = await firestoreQueryDocIds(env, accessToken, 'install_tokens', 'clientId', clientId);
  for (const hash of tokenHashes) {
    try {
      await firestoreSetDoc(env, accessToken, `install_tokens/${hash}`, {
        client: trimmed,
      }, /* partial */ true);
    } catch (e) {
      console.error(`Rename cascade: token ${hash.slice(0, 8)} update failed (non-fatal):`, e);
    }
  }

  ctx.waitUntil(logActivity(env, accessToken, {
    type: 'client_renamed',
    actor: { type: 'admin', id: email },
    target: { type: 'client', id: clientId, label: trimmed },
    client: trimmed,
    details: {
      oldName,
      newName: trimmed,
      cascadedAgents: agentPcIds.length,
      cascadedTokens: tokenHashes.length,
    },
  }));

  return jsonResponse({
    ok: true,
    clientId,
    oldName,
    newName: trimmed,
    cascadedAgents: agentPcIds.length,
    cascadedTokens: tokenHashes.length,
  }, 200);
}

// ═════════════════════════════════════════════════════════════════════
// POST /uninstall — agent phones home as it's being uninstalled
// ═════════════════════════════════════════════════════════════════════
//
// Called by the Inno Setup uninstaller from CurUninstallStepChanged
// (best-effort, fire-and-forget) before files are removed. Same Bearer
// install-token auth as /checkin so a random script can't spoof a
// decommission; the token is read out of config.json on the host.
//
// Marks the host decommissioned with source='agent-uninstall' so the
// dashboard can show "this agent was uninstalled at the host side" vs
// "an admin clicked Decommission in the dashboard".
//
// Idempotent: re-uninstalling (or a retry) just rewrites the same fields
// and re-stamps decommissionedAt. We don't error on already-decommissioned.
//
// Request body:
//   { pcId, hostname?, reason? }   reason is an optional free-text note
//
// Response:
//   200 { ok: true }            — even if Firestore is unhappy under the
//                                  hood, we never want to block the
//                                  uninstaller. Worker logs the failure.
//   401 { error }               — invalid/missing token (do nothing)
//   400 { error }               — missing pcId
async function handleUninstall(request, env, ctx) {
  const authHeader = request.headers.get('Authorization') || '';
  const presented = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : '';
  if (!presented) {
    return jsonResponse({ error: 'Missing install token' }, 401);
  }
  const accessToken = await getServiceAccountToken(env);
  const auth = await validateToken(presented, env, accessToken);
  if (!auth.ok) {
    return jsonResponse({ error: 'Invalid install token' }, 401);
  }

  let body;
  try {
    body = await request.json();
  } catch (e) {
    return jsonResponse({ error: 'Body must be JSON' }, 400);
  }
  const { pcId, hostname, reason } = body || {};
  if (!pcId || typeof pcId !== 'string') {
    return jsonResponse({ error: 'pcId required' }, 400);
  }

  // Confirm the agent doc exists before we PATCH — avoids creating a
  // stub /agents/{pcId} from a typo'd pcId.
  const agentDoc = await firestoreGetDoc(env, accessToken, `agents/${pcId}`);
  if (!agentDoc || !agentDoc.fields) {
    // The host was never registered (or already deleted). Treat as OK so
    // the uninstaller doesn't hang on a 404.
    return jsonResponse({ ok: true, noop: true }, 200);
  }

  const nowIso = new Date().toISOString();
  const resolvedHost = hostname
    || agentDoc.fields.hostname?.stringValue
    || pcId;
  const resolvedClient = agentDoc.fields.client?.stringValue || 'unknown';

  await firestoreSetDoc(env, accessToken, `agents/${pcId}`, {
    decommissioned: true,
    decommissionedAt: nowIso,
    decommissionedBy: 'agent-uninstall',
    decommissionedByEmail: null,
    decommissionedReason: reason || null,
  }, /* partial */ true);

  // Activity log: type matches the dashboard's icon mapping.
  ctx.waitUntil(logActivity(env, accessToken, {
    type: 'agent_uninstalled',
    actor: { type: 'agent', id: pcId },
    target: { type: 'host', id: pcId, label: resolvedHost },
    client: resolvedClient,
    details: { reason: reason || null, when: nowIso },
  }));

  // The uninstall request from an admin Decommission has done its job:
  // clear it so a later reinstall with this pcId is not told to remove
  // itself again. Best effort; the check-in also treats a pending flag
  // on an 'agent-uninstall' record as already done.
  try {
    const configDoc = await firestoreGetDoc(env, accessToken, `agents/${pcId}/config/current`);
    if (readConfig(configDoc).uninstall === true) {
      await clearUninstallFlag(env, accessToken, pcId, nowIso);
    }
  } catch (e) {
    console.error('uninstall flag clear on /uninstall failed (non-fatal):', e);
  }

  // Optional email — same channel as IP-change / WSB failure alerts so
  // admins get a heads-up that an agent left the fleet on its own.
  // Gated by /settings/notifications.uninstall (defaults true).
  const uninstallNotifPrefs = await readNotificationPrefs(env, accessToken);
  if (env.RESEND_API_KEY && uninstallNotifPrefs.uninstall) {
    ctx.waitUntil(
      sendUninstallEmail(env, {
        pcId,
        hostname: resolvedHost,
        client: resolvedClient,
        source: 'agent-uninstall',
        reason: reason || null,
        when: nowIso,
      }).catch((e) => console.error('Uninstall email failed:', e))
    );
  }

  return jsonResponse({ ok: true }, 200);
}

// ═════════════════════════════════════════════════════════════════════
// POST /decommission — admin marks a host decommissioned
// ═════════════════════════════════════════════════════════════════════
//
// Used for two scenarios:
//   1. Live host: admin wants to retire it. Sets decommissioned=true AND
//      schedules config.uninstall=true so the agent self-removes on its
//      next check-in. When the uninstaller phones /uninstall, this
//      decommissioned record will be overwritten with source='agent-
//      uninstall' to reflect that the agent actually left the box.
//   2. Dead host: agent is offline / hardware is gone / Windows was
//      wiped. Admin just wants to clean up the dashboard. Sets
//      decommissioned=true; the config.uninstall flag is set anyway but
//      will never be picked up (host won't check in again).
//
// Auth: Bearer Firebase ID token, verified + @umbrellaautomation.com.
//
// Body: { pcId, reason? }
async function handleAdminDecommission(request, env, ctx) {
  const authHeader = request.headers.get('Authorization') || '';
  const idToken = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : '';
  if (!idToken) return jsonResponse({ error: 'Missing sign-in token' }, 401);
  let claims;
  try {
    claims = await verifyFirebaseIdToken(idToken);
  } catch (e) {
    return jsonResponse({ error: 'Invalid or expired sign-in token' }, 401);
  }
  const email = (claims.email || '').toLowerCase();
  if (!claims.email_verified || !email.endsWith('@umbrellaautomation.com')) {
    return jsonResponse({ error: 'Not authorized — domain mismatch' }, 403);
  }

  let body;
  try {
    body = await request.json();
  } catch (e) {
    return jsonResponse({ error: 'Body must be JSON' }, 400);
  }
  const { pcId, reason } = body || {};
  if (!pcId || typeof pcId !== 'string') {
    return jsonResponse({ error: 'pcId required' }, 400);
  }

  const accessToken = await getServiceAccountToken(env);
  const agentDoc = await firestoreGetDoc(env, accessToken, `agents/${pcId}`);
  if (!agentDoc || !agentDoc.fields) {
    return jsonResponse({ error: 'Agent not found' }, 404);
  }
  const resolvedHost = agentDoc.fields.hostname?.stringValue || pcId;
  const resolvedClient = agentDoc.fields.client?.stringValue || 'unknown';

  const nowIso = new Date().toISOString();

  // Mark decommissioned + schedule uninstall in parallel-ish (one PATCH
  // each). If the host is alive it'll pick up uninstall=true on next
  // check-in and the /uninstall ping will overwrite decommissionedBy.
  await firestoreSetDoc(env, accessToken, `agents/${pcId}`, {
    decommissioned: true,
    decommissionedAt: nowIso,
    decommissionedBy: 'admin',
    decommissionedByEmail: email,
    decommissionedReason: reason || null,
  }, /* partial */ true);
  await firestoreSetDoc(env, accessToken, `agents/${pcId}/config/current`, {
    uninstall: true,
    updatedAt: nowIso,
    updatedBy: email,
  }, /* partial */ true);

  ctx.waitUntil(logActivity(env, accessToken, {
    type: 'agent_decommissioned',
    actor: { type: 'admin', id: email },
    target: { type: 'host', id: pcId, label: resolvedHost },
    client: resolvedClient,
    details: { reason: reason || null, when: nowIso },
  }));

  return jsonResponse({ ok: true }, 200);
}

// handleCheckin step: what to do with a decommissioned endpoint and the
// one-shot config.uninstall flag. Pure, so it can be tested on its own.
//
// The flag is cleared only when the uninstall is confirmed: the Inno
// uninstaller's POST /uninstall clears it and stamps decommissionedBy
// 'agent-uninstall'. Until then every check-in from the endpoint gets
// uninstall:true again (an agent that failed to remove itself, or a
// diagnostic --checkin-once that ignores the flag, cannot swallow it),
// and the endpoint stays decommissioned instead of being reactivated.
// A pending flag on an 'agent-uninstall' record is left over from an
// uninstall that already happened (records from before worker 0.5.1, or
// a failed clear), so it is cleared and the check-in counts as a
// reinstall.
//
// input:  { decommissioned, decommissionedBy, uninstallPending }
// output: { uninstall, reactivate, clearStaleFlag }
function decideUninstallAtCheckin(i) {
  const decommissioned = i.decommissioned === true;
  const pending = i.uninstallPending === true;
  if (!decommissioned) {
    // Never decommissioned (or reactivated earlier): flag passes through.
    return { uninstall: pending, reactivate: false, clearStaleFlag: false };
  }
  if (!pending) return { uninstall: false, reactivate: true, clearStaleFlag: false };
  if (i.decommissionedBy === 'agent-uninstall') {
    return { uninstall: false, reactivate: true, clearStaleFlag: true };
  }
  return { uninstall: true, reactivate: false, clearStaleFlag: false };
}

// Clear config.uninstall once the uninstall it asked for has happened.
// Throws on a failed write; callers decide whether that matters.
async function clearUninstallFlag(env, accessToken, pcId, nowIso) {
  await firestoreSetDoc(env, accessToken, `agents/${pcId}/config/current`, {
    uninstall: false,
    uninstallClearedAt: nowIso,
  }, /* partial */ true);
}

// ═════════════════════════════════════════════════════════════════════
// POST /force-update — admin pushes "install latest now" for one host
// ═════════════════════════════════════════════════════════════════════
//
// One-shot opt-in: writes `forceUpdate: true` to /agents/{pcId}/config
// /current. The agent's checkin.py reads the config returned by
// /checkin and runs the updater whenever EITHER forceUpdate OR
// autoUpdate is true -- so flipping forceUpdate on without touching the
// permanent autoUpdate toggle works as a one-time push.
//
// Self-clearing: handleCheckin clears the flag once the agent's
// reported agentVersion matches the worker's latest available version
// (i.e. the update landed). If the operator clicks Force Update on a
// host already at latest, the flag clears on the next check-in without
// the agent doing anything -- safe no-op.
//
// Latency: the agent's check-in cadence is 24h by default. The toast
// in the dashboard tells the operator this so they don't expect
// instant. For instant, the operator can right-click the tray icon
// on the host itself and pick "Check for updates."
//
// Auth: Bearer Firebase ID token, verified + @umbrellaautomation.com.
// Body: { pcId }
async function handleForceUpdate(request, env, ctx) {
  const authHeader = request.headers.get('Authorization') || '';
  const idToken = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : '';
  if (!idToken) return jsonResponse({ error: 'Missing sign-in token' }, 401);
  let claims;
  try {
    claims = await verifyFirebaseIdToken(idToken);
  } catch (e) {
    return jsonResponse({ error: 'Invalid or expired sign-in token' }, 401);
  }
  const email = (claims.email || '').toLowerCase();
  if (!claims.email_verified || !email.endsWith('@umbrellaautomation.com')) {
    return jsonResponse({ error: 'Not authorized — domain mismatch' }, 403);
  }

  let body;
  try {
    body = await request.json();
  } catch (e) {
    return jsonResponse({ error: 'Body must be JSON' }, 400);
  }
  const { pcId } = body || {};
  if (!pcId || typeof pcId !== 'string') {
    return jsonResponse({ error: 'pcId required' }, 400);
  }

  const accessToken = await getServiceAccountToken(env);
  const agentDoc = await firestoreGetDoc(env, accessToken, `agents/${pcId}`);
  if (!agentDoc || !agentDoc.fields) {
    return jsonResponse({ error: 'Agent not found' }, 404);
  }
  const resolvedHost = agentDoc.fields.hostname?.stringValue || pcId;
  const resolvedClient = agentDoc.fields.client?.stringValue || 'unknown';
  const currentVersion = agentDoc.fields.agentVersion?.stringValue || 'unknown';

  const nowIso = new Date().toISOString();
  await firestoreSetDoc(env, accessToken, `agents/${pcId}/config/current`, {
    forceUpdate: true,
    forceUpdateRequestedAt: nowIso,
    forceUpdateRequestedBy: email,
    updatedAt: nowIso,
    updatedBy: email,
  }, /* partial */ true);

  ctx.waitUntil(logActivity(env, accessToken, {
    type: 'force_update_requested',
    actor: { type: 'admin', id: email },
    target: { type: 'host', id: pcId, label: resolvedHost },
    client: resolvedClient,
    details: { currentVersion, when: nowIso },
  }));

  return jsonResponse({ ok: true, pcId, currentVersion }, 200);
}

// ═════════════════════════════════════════════════════════════════════
// POST /enable-logmein — "Turn LogMeIn on" for one endpoint
// ═════════════════════════════════════════════════════════════════════
//
// The admin clicks Turn LogMeIn on for an endpoint whose LogMeIn service
// is stopped or disabled. This writes a one-shot boolean to
// /agents/{pcId}/config/current:
//   enableLogmein: true, enableLogmeinRequestedAt, enableLogmeinRequestedBy
// At the next check-in handleCheckin clears the flag first and only then
// sends `enableLogmein: true` in the response config, so the agent sees
// it exactly once (see claimLogmeinEnable). The agent (LocalSystem) runs
// sc.exe with fixed service names; nothing else travels with the flag.
//
// Agents older than LOGMEIN_ENABLE_MIN_AGENT_VERSION ignore the flag, so
// the request is refused with 409 rather than left pending forever.
//
// Body: { pcId }                -> queue the request
//       { pcId, cancel: true }  -> withdraw a pending request
// Auth: Bearer Firebase ID token, verified + @umbrellaautomation.com.
async function handleEnableLogmein(request, env, ctx) {
  const authHeader = request.headers.get('Authorization') || '';
  const idToken = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : '';
  if (!idToken) return jsonResponse({ error: 'Missing sign-in token' }, 401);
  let claims;
  try {
    claims = await verifyFirebaseIdToken(idToken);
  } catch (e) {
    return jsonResponse({ error: 'Invalid or expired sign-in token' }, 401);
  }
  const email = (claims.email || '').toLowerCase();
  if (!claims.email_verified || !email.endsWith('@umbrellaautomation.com')) {
    return jsonResponse({ error: 'Not authorized — domain mismatch' }, 403);
  }

  let body;
  try {
    body = await request.json();
  } catch (e) {
    return jsonResponse({ error: 'Body must be JSON' }, 400);
  }
  const { pcId } = body || {};
  const cancel = body?.cancel === true;
  if (!pcId || typeof pcId !== 'string') {
    return jsonResponse({ error: 'pcId required' }, 400);
  }

  const accessToken = await getServiceAccountToken(env);
  const agentDoc = await firestoreGetDoc(env, accessToken, `agents/${pcId}`);
  if (!agentDoc || !agentDoc.fields) {
    return jsonResponse({ error: 'Agent not found' }, 404);
  }
  const resolvedHost = agentDoc.fields.hostname?.stringValue || pcId;
  const resolvedClient = agentDoc.fields.client?.stringValue || 'unknown';
  const currentVersion = agentDoc.fields.agentVersion?.stringValue || 'unknown';
  const nowIso = new Date().toISOString();

  if (cancel) {
    const configDoc = await firestoreGetDoc(env, accessToken, `agents/${pcId}/config/current`);
    const wasPending = readConfig(configDoc).enableLogmein === true;
    await firestoreSetDoc(env, accessToken, `agents/${pcId}/config/current`, {
      enableLogmein: false,
      enableLogmeinCancelledAt: nowIso,
      enableLogmeinCancelledBy: email,
      updatedAt: nowIso,
      updatedBy: email,
    }, /* partial */ true);
    ctx.waitUntil(logActivity(env, accessToken, {
      type: 'logmein_enable_cancelled',
      actor: { type: 'admin', id: email },
      target: { type: 'host', id: pcId, label: resolvedHost },
      client: resolvedClient,
      details: { wasPending, when: nowIso },
    }));
    return jsonResponse({ ok: true, pcId, cancelled: true, wasPending }, 200);
  }

  if (!agentSupportsLogmeinEnable(currentVersion)) {
    return jsonResponse({
      error: `This endpoint runs agent ${currentVersion}. Turn LogMeIn on needs agent ${LOGMEIN_ENABLE_MIN_AGENT_VERSION} or newer. Update the agent first.`,
      code: 'agent_too_old',
      currentVersion,
      minVersion: LOGMEIN_ENABLE_MIN_AGENT_VERSION,
    }, 409);
  }

  await firestoreSetDoc(env, accessToken, `agents/${pcId}/config/current`, {
    enableLogmein: true,
    enableLogmeinRequestedAt: nowIso,
    enableLogmeinRequestedBy: email,
    updatedAt: nowIso,
    updatedBy: email,
  }, /* partial */ true);

  ctx.waitUntil(logActivity(env, accessToken, {
    type: 'logmein_enable_requested',
    actor: { type: 'admin', id: email },
    target: { type: 'host', id: pcId, label: resolvedHost },
    client: resolvedClient,
    details: { currentVersion, when: nowIso },
  }));

  return jsonResponse({ ok: true, pcId, currentVersion, requestedAt: nowIso }, 200);
}

// First agent version whose checkin.py acts on config.enableLogmein.
const LOGMEIN_ENABLE_MIN_AGENT_VERSION = '0.14.56';

// True only for a dotted-number version >= the minimum. 'unknown', empty
// and non-numeric versions (e.g. '0.15.0-beta') read as unsupported, so
// a request is never queued for an agent that might ignore it.
function agentSupportsLogmeinEnable(version) {
  const cmp = compareAgentVersions(version, LOGMEIN_ENABLE_MIN_AGENT_VERSION);
  return cmp === 0 || cmp === 1;
}

// Read a time field written by firestoreSetDoc. ISO strings are stored as
// timestampValue by jsToFsValue, so reading .stringValue alone returns
// undefined; accept either. Every read of a stored time goes through
// here: before worker 0.6.1 most alert state (omsa / cDriveLow / wsb /
// backupDiskAge first-warn and last-notified times, the previous WSB
// attempt, intakeFirstSeenAt, offline periods, pending WSB failures)
// read .stringValue only, so every throttle saw "never" and every
// check-in re-sent. Compare two times with sameInstant, not ===:
// Firestore hands timestamps back in UTC, not as written.
function fsTimeString(field) {
  if (!field || typeof field !== 'object') return null;
  return field.timestampValue || field.stringValue || null;
}

// Same instant? Firestore hands timestamps back in its own RFC 3339 form
// (fractional digits may differ from what was written), so compare the
// parsed milliseconds, falling back to plain string equality.
function sameInstant(a, b) {
  if (!a || !b) return false;
  const ma = Date.parse(a);
  const mb = Date.parse(b);
  if (Number.isFinite(ma) && Number.isFinite(mb)) return ma === mb;
  return String(a) === String(b);
}

function _capStr(v, max) {
  if (v === null || v === undefined) return null;
  const s = String(v).replace(/\s+/g, ' ').trim();
  if (!s) return null;
  return s.length > max ? s.slice(0, max) : s;
}

// Validate + trim the agent's logmeinEnable report. Returns null when it
// is missing or has no usable `at` (needed to tell one run from the next).
// Shape out: { at, ok, before, after, steps, error } where before / after
// are { state, startType } or null.
function sanitizeLogmeinEnableResult(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const atRaw = _capStr(raw.at, 40);
  if (!atRaw) return null;
  const atMs = Date.parse(atRaw);
  if (!Number.isFinite(atMs)) return null;
  const snap = (s) => {
    if (!s || typeof s !== 'object' || Array.isArray(s)) return null;
    return { state: _capStr(s.state, 24), startType: _capStr(s.startType, 16) };
  };
  const steps = Array.isArray(raw.steps)
    ? raw.steps.slice(0, 20).map((x) => _capStr(x, 200)).filter(Boolean)
    : [];
  return {
    at: new Date(atMs).toISOString(),
    ok: raw.ok === true,
    before: snap(raw.before),
    after: snap(raw.after),
    steps,
    error: _capStr(raw.error, 500),
  };
}

// handleCheckin step: deliver a pending Turn LogMeIn on request at most
// once. Clears the flag FIRST; only a successful clear lets the caller
// put enableLogmein:true in the response. Too-old agent: neither
// deliver nor clear (the flag waits for an agent that understands it).
// Returns true when the caller should deliver. Never throws.
async function claimLogmeinEnable(env, accessToken, pcId, config, agentVersion, nowIso) {
  if (!config || config.enableLogmein !== true) return false;
  if (!agentSupportsLogmeinEnable(agentVersion)) return false;
  try {
    await firestoreSetDoc(env, accessToken, `agents/${pcId}/config/current`, {
      enableLogmein: false,
      enableLogmeinDeliveredAt: nowIso,
    }, /* partial */ true);
    return true;
  } catch (e) {
    console.error('enableLogmein clear failed; not delivering this time (non-fatal):', e);
    return false;
  }
}

// handleCheckin step: store + log the agent's Turn LogMeIn on outcome
// once per run (keyed by `at`). Writes agents/{pcId}.logmeinEnableResult.
// Returns true when a new result was recorded. Never throws.
async function recordLogmeinEnableResult(env, accessToken, ctx, opts) {
  const { pcId, hostname, client, existing, raw, nowIso } = opts;
  try {
    const res = sanitizeLogmeinEnableResult(raw);
    if (!res) return false;
    const prevAt = fsTimeString(existing?.fields?.logmeinEnableResult?.mapValue?.fields?.at);
    if (sameInstant(prevAt, res.at)) return false;
    await firestoreSetDoc(env, accessToken, `agents/${pcId}`, {
      logmeinEnableResult: { ...res, receivedAt: nowIso },
    }, /* partial */ true);
    ctx.waitUntil(logActivity(env, accessToken, {
      type: res.ok ? 'logmein_enable_applied' : 'logmein_enable_failed',
      actor: { type: 'agent', id: pcId },
      target: { type: 'host', id: pcId, label: hostname },
      client,
      details: {
        at: res.at,
        before: res.before,
        after: res.after,
        error: res.error,
        steps: res.steps,
      },
    }));
    return true;
  } catch (e) {
    console.error('logmeinEnable result store failed (non-fatal):', e);
    return false;
  }
}

// ═════════════════════════════════════════════════════════════════════
// Endpoint event log (worker 0.4.0, agent 0.14.57+)
// ═════════════════════════════════════════════════════════════════════
//
// The agent reads power, network and LogMeIn service events from the
// Windows event log (plus its own "could not reach Watchtower" periods)
// and sends them to POST /events, or as top-level `events` on /checkin.
// Both go through processEndpointEvents():
//   - sanitize (kind allow-list, time window, capped strings, <= 200)
//   - store agents/{pcId}/events/{docId}, created only if absent, so a
//     resend never duplicates and never re-alerts
//   - mirror lmi_down / lmi_up / unexpected_shutdown / crash into the
//     fleet /activity log (one batched write)
//   - optional alerts (settings/notifications.webhookEndpointEvents /
//     emailEndpointEvents, both default OFF)
//   - retention: delete up to 20 of this endpoint's events older than 90 d
// The response lists which ids the agent may drop from its queue.

const ENDPOINT_EVENT_KINDS = new Set([
  'shutdown', 'restart', 'unexpected_shutdown', 'crash', 'boot',
  'sleep', 'wake', 'net_up', 'net_down',
  'lmi_up', 'lmi_down', 'lmi_start_type',
  'conn_lost', 'conn_back',
  // Agent 0.14.59: Dell OMSA / iDRAC hardware log entries. Not mirrored
  // through ENDPOINT_EVENT_ACTIVITY; processHardwareAlerts() owns them.
  'hardware',
]);
const ENDPOINT_EVENTS_MAX_PER_REQUEST = 200;
const ENDPOINT_EVENT_FUTURE_SKEW_MS = 5 * 60 * 1000;
const ENDPOINT_EVENT_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
const ENDPOINT_EVENT_ALERT_MAX_AGE_MS = 6 * 60 * 60 * 1000;
const ENDPOINT_EVENT_ALERTS_PER_REQUEST = 3;
const ENDPOINT_EVENT_LMI_SUPPRESS_MS = 2 * 60 * 1000;
const ENDPOINT_EVENT_RETENTION_DAYS = 90;
const ENDPOINT_EVENT_RETENTION_DELETES = 20;

// Fleet activity mirror: event kind -> activity type. Everything else
// stays in the endpoint's own log so routine restarts don't flood it.
const ENDPOINT_EVENT_ACTIVITY = {
  lmi_down: 'logmein_down',
  lmi_up: 'logmein_up',
  unexpected_shutdown: 'endpoint_unexpected_shutdown',
  crash: 'endpoint_crash',
};
// Alertable kinds -> webhook event name.
const ENDPOINT_EVENT_WEBHOOK = {
  lmi_down: 'logmein_down',
  unexpected_shutdown: 'endpoint_unexpected_shutdown',
  crash: 'endpoint_crash',
};
const ENDPOINT_EVENT_PLANNED_OFF = new Set(['shutdown', 'restart', 'unexpected_shutdown']);

// Event id from the agent -> Firestore doc id. Agent ids are already
// [a-z0-9-]; anything else becomes "_". Null when nothing usable is left.
function endpointEventDocId(id) {
  if (typeof id !== 'string') return null;
  let s = id.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 140);
  if (!s || /^_+$/.test(s)) return null;
  if (/^__.*__$/.test(s)) s = `e${s}`;
  return s;
}

function _eventStr(v, max) {
  const s = _capStr(v, max);
  return s === null ? null : s.replace(/[<>]/g, '');
}

// One raw event -> { ok: true, ev } or { ok: false, id, reason }.
// ev = { id, docId, at (ISO), kind, cause, detail } with detail a flat
// map of capped strings / finite numbers / booleans (<= 12 keys).
function sanitizeEndpointEvent(raw, nowMs) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, id: null, reason: 'not an object' };
  const id = typeof raw.id === 'string' ? raw.id.slice(0, 200) : null;
  const docId = endpointEventDocId(id);
  if (!docId) return { ok: false, id, reason: 'bad id' };
  const kind = typeof raw.kind === 'string' ? raw.kind : '';
  if (!ENDPOINT_EVENT_KINDS.has(kind)) return { ok: false, id, reason: 'unknown kind' };
  const atMs = typeof raw.at === 'string' ? Date.parse(raw.at) : NaN;
  if (!Number.isFinite(atMs)) return { ok: false, id, reason: 'bad time' };
  if (atMs > nowMs + ENDPOINT_EVENT_FUTURE_SKEW_MS) return { ok: false, id, reason: 'in the future' };
  if (atMs < nowMs - ENDPOINT_EVENT_MAX_AGE_MS) return { ok: false, id, reason: 'too old' };
  const detail = {};
  if (raw.detail && typeof raw.detail === 'object' && !Array.isArray(raw.detail)) {
    for (const [k0, v] of Object.entries(raw.detail)) {
      if (Object.keys(detail).length >= 12) break;
      const k = String(k0).replace(/[^A-Za-z0-9_]/g, '').slice(0, 40);
      if (!k) continue;
      if (typeof v === 'boolean') detail[k] = v;
      else if (typeof v === 'number' && Number.isFinite(v)) detail[k] = v;
      else if (typeof v === 'string') {
        const s = _eventStr(v, 200);
        if (s !== null) detail[k] = s;
      }
    }
  }
  if (kind === 'hardware') {
    // Fixed vocabulary; the log message may run to 300 characters.
    if (!HW_CATEGORIES.includes(detail.category)) detail.category = 'other';
    if (!HW_EVENT_SEVERITIES.has(detail.severity)) detail.severity = 'warning';
    if (detail.source !== 'omsa' && detail.source !== 'idrac') delete detail.source;
    detail.cleared = detail.cleared === true;
    if (detail.cleared) detail.severity = 'info';
    const msg = _eventStr(raw.detail?.message, 300);
    if (msg !== null) detail.message = msg;
    if (typeof detail.eventId !== 'number' || !Number.isInteger(detail.eventId)) delete detail.eventId;
  }
  return {
    ok: true,
    ev: {
      id,
      docId,
      at: new Date(atMs).toISOString(),
      kind,
      cause: _eventStr(raw.cause, 200),
      detail,
    },
  };
}

// Firestore fields for an event doc. Built by hand (not jsToFsValue) so
// detail strings that look like dates stay strings: the dashboard gets
// one type per field.
function endpointEventFields(ev, { hostname, client, nowIso }) {
  const detailFields = {};
  for (const [k, v] of Object.entries(ev.detail || {})) {
    if (typeof v === 'boolean') detailFields[k] = { booleanValue: v };
    else if (typeof v === 'number') detailFields[k] = Number.isInteger(v) ? { integerValue: String(v) } : { doubleValue: v };
    else detailFields[k] = { stringValue: String(v) };
  }
  const str = (v) => (v === null || v === undefined ? { nullValue: null } : { stringValue: String(v) });
  return {
    ts: { timestampValue: ev.at },
    kind: { stringValue: ev.kind },
    cause: str(ev.cause),
    detail: { mapValue: { fields: detailFields } },
    eventId: { stringValue: ev.id },
    receivedAt: { timestampValue: nowIso },
    hostname: str(hostname),
    client: str(client),
  };
}

// Pure alert decision for one request.
//   input: { created: [ev], batch: [ev], storedNearby: [{kind, at}],
//            prefs: { webhookEndpointEvents, emailEndpointEvents },
//            config, webhookUrl, retired, snoozed, emailReady, nowMs }
//   returns { alerts: [ev] (<= 3), moreCount, email, webhook }
// Kinds: lmi_down (unless a shutdown / restart / unexpected_shutdown is
// within 2 minutes of it, in this batch or already stored),
// unexpected_shutdown, crash. Never for events older than 6 hours.
function decideEndpointEventAlerts(input) {
  const i = input || {};
  const cfg = i.config || {};
  const prefs = i.prefs || {};
  const none = { alerts: [], moreCount: 0, email: false, webhook: false };
  if (cfg.enabled === false || i.retired || i.snoozed) return none;
  const email = prefs.emailEndpointEvents === true && cfg.emailEnabled !== false && i.emailReady === true;
  const webhook = chatAlertAllowed(prefs, cfg, i.webhookUrl, 'endpointEvents');
  if (!email && !webhook) return none;
  const nowMs = Number.isFinite(i.nowMs) ? i.nowMs : Date.now();
  const offTimes = [...(i.batch || []), ...(i.storedNearby || [])]
    .filter((e) => e && ENDPOINT_EVENT_PLANNED_OFF.has(e.kind))
    .map((e) => Date.parse(e.at))
    .filter(Number.isFinite);
  const wanted = (i.created || []).filter((ev) => {
    if (!ENDPOINT_EVENT_WEBHOOK[ev.kind]) return false;
    const t = Date.parse(ev.at);
    if (!Number.isFinite(t) || nowMs - t > ENDPOINT_EVENT_ALERT_MAX_AGE_MS) return false;
    if (ev.kind === 'lmi_down' && offTimes.some((o) => Math.abs(o - t) <= ENDPOINT_EVENT_LMI_SUPPRESS_MS)) return false;
    return true;
  }).sort((a, b) => a.at.localeCompare(b.at));
  const alerts = wanted.slice(0, ENDPOINT_EVENT_ALERTS_PER_REQUEST);
  return { alerts, moreCount: wanted.length - alerts.length, email, webhook };
}

function endpointEventHeadline(ev) {
  if (ev.kind === 'lmi_down') return 'LogMeIn Went Offline';
  if (ev.kind === 'unexpected_shutdown') return 'Unexpected Shutdown';
  if (ev.kind === 'crash') return ev.detail?.stopCode ? `Blue Screen (${ev.detail.stopCode})` : 'Blue Screen';
  return 'Endpoint Event';
}

async function sendEndpointEventEmail(env, { pcId, hostname, client, ev, moreCount }) {
  const headline = endpointEventHeadline(ev);
  const subject = `[Watchtower] ${hostname} · ${headline}`;
  const rows = [];
  if (ev.detail?.user) rows.push(['Account', ev.detail.user]);
  if (ev.detail?.stopCode) rows.push(['Stop code', ev.detail.stopCode]);
  if (ev.detail?.downAt) rows.push(['Last seen running', fmtWhen(ev.detail.downAt)]);
  if (ev.detail?.source) rows.push(['Source', ev.detail.source]);
  const rowsHtml = rows.map(([k, v]) => `
      <tr><td style="padding:4px 12px 4px 0;font-size:12px;color:#8892a4;white-space:nowrap;">${escapeHtml(k)}</td>
          <td style="padding:4px 0;font-size:13px;color:#1a1f2b;">${escapeHtml(v)}</td></tr>`).join('');
  const explain = ev.kind === 'lmi_down'
    ? 'LogMeIn stopped on this endpoint, so remote access may be unavailable until it is running again.'
    : ev.kind === 'crash'
      ? 'This endpoint stopped with a blue screen and restarted.'
      : 'This endpoint went down without a clean shutdown: power loss, a forced power-off or a hang.';
  const bodyHtml = `
    <p style="font-size:15px;color:#1a1f2b;line-height:1.55;margin:0 0 16px;">${escapeHtml(explain)}</p>
    <div style="background:#fafbfc;border:1px solid #e3e6ec;border-radius:10px;padding:14px 18px;margin-bottom:14px;">
      <div style="font-size:10.5px;color:#8892a4;text-transform:uppercase;letter-spacing:0.08em;font-weight:700;margin-bottom:6px;">What Windows recorded</div>
      <div style="font-size:14px;color:#1a1f2b;line-height:1.5;">${escapeHtml(ev.cause || headline)}</div>
      ${rowsHtml ? `<table cellpadding="0" cellspacing="0" border="0" style="margin-top:10px;">${rowsHtml}</table>` : ''}
    </div>
    ${moreCount > 0 ? `<p style="font-size:13px;color:#475063;margin:0 0 10px;">+${moreCount} more endpoint event${moreCount === 1 ? '' : 's'} in this report. See the endpoint's event log in the dashboard.</p>` : ''}
    <p style="font-size:11.5px;color:#8892a4;margin:0;">Happened ${escapeHtml(fmtWhen(ev.at))}</p>
  `;
  const html = renderEmailShell({
    client, hostname, pcId,
    headline,
    severity: ev.kind === 'lmi_down' ? 'warn' : 'critical',
    bandText: `Endpoint event · ${ev.kind === 'lmi_down' ? 'remote access' : 'power'}`,
    bodyHtml,
  });
  await postResendEmail(env, { subject, html });
}

// Shared fact rows for the three endpoint-event webhook cards.
function endpointEventFacts(p) {
  const facts = [];
  if (p.cause) facts.push({ label: 'What happened', value: p.cause, icon: 'DESCRIPTION' });
  if (p.user) facts.push({ label: 'Account', value: p.user, icon: 'PERSON' });
  if (p.stopCode) facts.push({ label: 'Stop code', value: p.stopCode, icon: 'BOOKMARK' });
  if (p.moreCount > 0) facts.push({ label: 'Also in this report', value: `+${p.moreCount} more endpoint event${p.moreCount === 1 ? '' : 's'}`, icon: 'STAR' });
  return facts;
}

// Create-if-absent for many docs in one request (documents:batchWrite is
// not atomic: each write has its own status). docs: [{ path, fields }].
// Returns one of 'created' | 'exists' | 'error' per doc, in order.
async function firestoreCreateDocsIfAbsent(env, accessToken, docs) {
  if (!docs.length) return [];
  const root = `projects/${env.FIREBASE_PROJECT_ID}/databases/(default)/documents`;
  const resp = await fetch(`${FIRESTORE_BASE}/${root}:batchWrite`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      writes: docs.map((d) => ({
        update: { name: `${root}/${d.path}`, fields: d.fields },
        currentDocument: { exists: false },
      })),
    }),
  });
  if (!resp.ok) {
    throw new Error(`Firestore batchWrite failed: ${resp.status} ${await resp.text()}`);
  }
  const data = await resp.json();
  const status = Array.isArray(data.status) ? data.status : [];
  return docs.map((_, i) => {
    const code = status[i]?.code || 0;
    if (code === 0) return 'created';
    // ALREADY_EXISTS (6); FAILED_PRECONDITION (9) is accepted too.
    if (code === 6 || code === 9) return 'exists';
    return 'error';
  });
}

// This endpoint's stored events with ts in [fromIso, toIso].
// Returns [{ kind, at }]. Single-field range on ts: no composite index.
async function firestoreEndpointEventsBetween(env, accessToken, pcId, fromIso, toIso, limit = 20) {
  const url = `${FIRESTORE_BASE}/projects/${env.FIREBASE_PROJECT_ID}/databases/(default)/documents/agents/${pcId}:runQuery`;
  const resp = await fetch(url, {
    method: 'POST',
    headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      structuredQuery: {
        from: [{ collectionId: 'events' }],
        where: {
          compositeFilter: {
            op: 'AND',
            filters: [
              { fieldFilter: { field: { fieldPath: 'ts' }, op: 'GREATER_THAN_OR_EQUAL', value: { timestampValue: fromIso } } },
              { fieldFilter: { field: { fieldPath: 'ts' }, op: 'LESS_THAN_OR_EQUAL', value: { timestampValue: toIso } } },
            ],
          },
        },
        limit,
      },
    }),
  });
  if (!resp.ok) throw new Error(`Firestore runQuery events failed: ${resp.status} ${await resp.text()}`);
  const rows = await resp.json();
  const out = [];
  for (const row of rows || []) {
    const f = row?.document?.fields;
    if (!f) continue;
    out.push({ kind: f.kind?.stringValue || null, at: fsTimeString(f.ts) });
  }
  return out;
}

// Paths (relative to documents/) of this endpoint's events older than
// cutoffIso, oldest first, at most `limit`.
async function firestoreOldEndpointEventPaths(env, accessToken, pcId, cutoffIso, limit) {
  const root = `projects/${env.FIREBASE_PROJECT_ID}/databases/(default)/documents`;
  const resp = await fetch(`${FIRESTORE_BASE}/${root}/agents/${pcId}:runQuery`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      structuredQuery: {
        from: [{ collectionId: 'events' }],
        where: { fieldFilter: { field: { fieldPath: 'ts' }, op: 'LESS_THAN', value: { timestampValue: cutoffIso } } },
        orderBy: [{ field: { fieldPath: 'ts' }, direction: 'ASCENDING' }],
        select: { fields: [{ fieldPath: '__name__' }] },
        limit,
      },
    }),
  });
  if (!resp.ok) throw new Error(`Firestore runQuery old events failed: ${resp.status} ${await resp.text()}`);
  const rows = await resp.json();
  const out = [];
  for (const row of rows || []) {
    const name = row?.document?.name;
    if (name && name.startsWith(`${root}/`)) out.push(name.slice(root.length + 1));
  }
  return out;
}

async function firestoreDeleteDocs(env, accessToken, paths) {
  if (!paths.length) return;
  const root = `projects/${env.FIREBASE_PROJECT_ID}/databases/(default)/documents`;
  const resp = await fetch(`${FIRESTORE_BASE}/${root}:batchWrite`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ writes: paths.map((p) => ({ delete: `${root}/${p}` })) }),
  });
  if (!resp.ok) throw new Error(`Firestore batchWrite delete failed: ${resp.status} ${await resp.text()}`);
}

// Store + mirror + alert + retention for one request's events.
//   opts: { pcId, hostname, client, rawEvents, nowMs,
//           alertContext: async () => ({ config, notifPrefs, webhookUrl, retired }) }
// alertContext is only called when something alertable was stored, so a
// routine batch costs no settings reads. Never throws: a storage failure
// returns ok:false with nothing acknowledged (the agent keeps its queue).
async function processEndpointEvents(env, accessToken, ctx, opts) {
  const { pcId, hostname, client } = opts;
  const nowMs = Number.isFinite(opts.nowMs) ? opts.nowMs : Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const result = { ok: true, accepted: [], duplicates: 0, duplicateIds: [], rejected: [] };
  const list = Array.isArray(opts.rawEvents) ? opts.rawEvents.slice(0, ENDPOINT_EVENTS_MAX_PER_REQUEST) : [];
  if (!list.length) return result;

  const batch = [];
  const seenDoc = new Set();
  for (const raw of list) {
    const s = sanitizeEndpointEvent(raw, nowMs);
    if (!s.ok) {
      if (s.id) result.rejected.push(s.id);
      continue;
    }
    if (seenDoc.has(s.ev.docId)) {
      result.duplicates++;
      result.duplicateIds.push(s.ev.id);
      continue;
    }
    seenDoc.add(s.ev.docId);
    batch.push(s.ev);
  }
  if (!batch.length) return result;

  let statuses;
  try {
    statuses = await firestoreCreateDocsIfAbsent(env, accessToken, batch.map((ev) => ({
      path: `agents/${pcId}/events/${ev.docId}`,
      fields: endpointEventFields(ev, { hostname, client, nowIso }),
    })));
  } catch (e) {
    console.error('Endpoint events store failed (agent will resend):', e);
    return { ok: false, accepted: [], duplicates: result.duplicates, duplicateIds: result.duplicateIds, rejected: result.rejected };
  }
  const created = [];
  batch.forEach((ev, i) => {
    if (statuses[i] === 'created') { created.push(ev); result.accepted.push(ev.id); }
    else if (statuses[i] === 'exists') { result.duplicates++; result.duplicateIds.push(ev.id); }
  });
  // Newly stored hardware events go back to the caller, which runs
  // processHardwareAlerts() once per request (a resend is never news).
  if (Array.isArray(opts.hardwareSink)) {
    for (const ev of created) if (ev.kind === 'hardware') opts.hardwareSink.push(ev);
  }
  if (!created.length) return result;

  // Fleet activity mirror: allow-listed kinds only, one batched write.
  // Same doc shape as logActivity(); ts = when the worker logged it, the
  // event's own time is details.at.
  const mirror = created.filter((ev) => ENDPOINT_EVENT_ACTIVITY[ev.kind]);
  if (mirror.length) {
    const prefix = nowIso.replace(/[:.]/g, '-');
    const docs = mirror.map((ev) => {
      const obj = {
        ts: nowIso,
        type: ENDPOINT_EVENT_ACTIVITY[ev.kind],
        actor: { type: 'agent', id: pcId },
        target: { type: 'host', id: pcId, label: hostname },
        client,
        details: { at: ev.at, kind: ev.kind, cause: ev.cause, eventId: ev.id, source: ev.detail?.source || null },
      };
      const fields = {};
      for (const [k, v] of Object.entries(obj)) fields[k] = jsToFsValue(v);
      return { path: `activity/${prefix}-${randomShortId()}`, fields };
    });
    ctx.waitUntil(firestoreCreateDocsIfAbsent(env, accessToken, docs)
      .catch((e) => console.error('Endpoint event activity mirror failed:', e)));
  }

  // Alerts (both switches default OFF).
  try {
    const candidates = created.filter((ev) => ENDPOINT_EVENT_WEBHOOK[ev.kind]
      && nowMs - Date.parse(ev.at) <= ENDPOINT_EVENT_ALERT_MAX_AGE_MS);
    if (candidates.length && typeof opts.alertContext === 'function') {
      const ac = await opts.alertContext();
      const config = ac.config || {};
      const prefs = ac.notifPrefs || {};
      const anySwitch = webhookTypeOn(prefs, 'endpointEvents') || prefs.emailEndpointEvents === true;
      let storedNearby = [];
      const lmi = candidates.filter((ev) => ev.kind === 'lmi_down');
      if (anySwitch && lmi.length) {
        const times = lmi.map((ev) => Date.parse(ev.at));
        const from = new Date(Math.min(...times) - ENDPOINT_EVENT_LMI_SUPPRESS_MS).toISOString();
        const to = new Date(Math.max(...times) + ENDPOINT_EVENT_LMI_SUPPRESS_MS).toISOString();
        storedNearby = await firestoreEndpointEventsBetween(env, accessToken, pcId, from, to, 20)
          .catch((e) => { console.error('Endpoint events nearby query failed:', e); return []; });
      }
      const d = decideEndpointEventAlerts({
        created: candidates,
        batch,
        storedNearby,
        prefs,
        config,
        webhookUrl: ac.webhookUrl,
        retired: ac.retired === true,
        snoozed: isAlertsSnoozed(config),
        emailReady: Boolean(env.RESEND_API_KEY),
        nowMs,
      });
      d.alerts.forEach((ev, idx) => {
        const moreCount = idx === d.alerts.length - 1 ? d.moreCount : 0;
        if (d.email) {
          ctx.waitUntil(sendEndpointEventEmail(env, { pcId, hostname, client, ev, moreCount })
            .catch((e) => console.error('Endpoint event email failed:', e)));
        }
        if (d.webhook) {
          ctx.waitUntil(postWebhook(ac.webhookUrl, {
            event: ENDPOINT_EVENT_WEBHOOK[ev.kind],
            pcId,
            hostname,
            client,
            kind: ev.kind,
            cause: ev.cause,
            at: ev.at,
            when: ev.at,
            user: ev.detail?.user || null,
            stopCode: ev.detail?.stopCode || null,
            moreCount,
          }).catch((e) => console.error('Endpoint event webhook failed:', e)));
        }
      });
    }
  } catch (e) {
    console.error('Endpoint event alerts failed (non-fatal):', e);
  }

  // Retention: best effort, bounded.
  try {
    const cutoff = new Date(nowMs - ENDPOINT_EVENT_RETENTION_DAYS * 86400000).toISOString();
    const old = await firestoreOldEndpointEventPaths(env, accessToken, pcId, cutoff, ENDPOINT_EVENT_RETENTION_DELETES);
    if (old.length) await firestoreDeleteDocs(env, accessToken, old.slice(0, ENDPOINT_EVENT_RETENTION_DELETES));
  } catch (e) {
    console.error('Endpoint event retention failed (non-fatal):', e);
  }
  return result;
}

// ═════════════════════════════════════════════════════════════════════
// POST /events — endpoint events from the agent (install-token auth)
// ═════════════════════════════════════════════════════════════════════
// Body: { pcId, agentVersion, hostname, events: [...] }. Same token check
// and 401 as /checkin; no CORS (native agent, not a browser). The pcId
// must already have checked in once (404 otherwise; the agent keeps the
// events and the next check-in carries them, which creates the doc).
// Response: { ok, accepted: [ids], duplicates: n, duplicateIds: [ids],
//             rejected: [ids] }
async function handleEvents(request, env, ctx) {
  const authHeader = request.headers.get('Authorization') || '';
  const presented = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : '';
  if (!presented) return jsonResponse({ error: 'Missing install token' }, 401);
  const accessToken = await getServiceAccountToken(env);
  const auth = await validateToken(presented, env, accessToken);
  if (!auth.ok) return jsonResponse({ error: 'Invalid install token', reason: auth.reason }, 401);

  let payload;
  try {
    payload = await request.json();
  } catch (e) {
    return jsonResponse({ error: 'Body must be JSON' }, 400);
  }
  const { pcId } = payload || {};
  if (!pcId || typeof pcId !== 'string' || pcId.length < 8 || pcId.length > 64 || !/^[A-Za-z0-9_-]+$/.test(pcId)) {
    return jsonResponse({ error: 'pcId required (8-64 chars)' }, 400);
  }
  if (!Array.isArray(payload.events)) return jsonResponse({ error: 'events must be an array' }, 400);

  const existing = await firestoreGetDoc(env, accessToken, `agents/${pcId}`);
  if (!existing) return jsonResponse({ error: 'Unknown endpoint; check in first' }, 404);
  const hostname = existing.fields?.hostname?.stringValue
    || (typeof payload.hostname === 'string' ? payload.hostname.slice(0, 100) : null) || '?';
  // The agent doc's client already reflects the token binding and any
  // clientIdOverride from the last check-in.
  const client = existing.fields?.client?.stringValue || auth.client || 'unknown';

  let ac = null;
  const alertContext = async () => {
    if (ac) return ac;
    const configDoc = await firestoreGetDoc(env, accessToken, `agents/${pcId}/config/current`);
    const config = readConfig(configDoc);
    const notifPrefs = await readNotificationPrefs(env, accessToken);
    const settingsDoc = await firestoreGetDoc(env, accessToken, 'settings/webhook');
    const webhookUrl = config.webhookUrl || settingsDoc?.fields?.url?.stringValue || null;
    ac = { config, notifPrefs, webhookUrl, retired: config.lifecycle === 'retired' };
    return ac;
  };
  const hardwareSink = [];
  const result = await processEndpointEvents(env, accessToken, ctx, {
    pcId,
    hostname,
    client,
    rawEvents: payload.events,
    alertContext,
    hardwareSink,
  });
  if (hardwareSink.length) {
    const c = await alertContext().catch(() => null);
    if (c) {
      await processHardwareAlerts(env, accessToken, ctx, {
        pcId, hostname, client, existing, hardware: null, events: hardwareSink,
        config: c.config, notifPrefs: c.notifPrefs, webhookUrl: c.webhookUrl,
      });
    }
  }
  return jsonResponse(result, result.ok ? 200 : 503);
}

// ═════════════════════════════════════════════════════════════════════
// POST /test-webhook — fire a sample payload at the master webhook URL
// ═════════════════════════════════════════════════════════════════════
//
// Operator clicks "Test webhook" in the dashboard's Settings tab. We
// resolve the URL from /settings/webhook (or the request body's `url`
// field if the operator wants to test before saving), POST a sample
// JSON event to it, and return the upstream status + a small slice of
// the response body so the operator can confirm their receiver took it.
//
// Routing the test through the worker (rather than directly from the
// browser) is deliberate: matches the real webhook code path exactly,
// and side-steps CORS — most webhook receivers don't allow arbitrary
// browser origins.
//
// Auth: Bearer <Firebase ID token>, same as /warranty + /notify-*.
//
// Optional request body: { url: "https://override-for-testing/..." }
// If omitted, reads /settings/webhook.
//
// Response:
//   200 { ok: true, status: 200, body: "first 500 chars of response" }
//   200 { ok: false, status: 502, body: "...", error: "upstream failed" }
//   400 { error: "no webhook URL configured" }
//   401 { error: "invalid sign-in token" }
async function handleTestWebhook(request, env, ctx) {
  const authHeader = request.headers.get('Authorization') || '';
  const idToken = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : '';
  if (!idToken) return jsonResponse({ error: 'Missing sign-in token' }, 401);
  let claims;
  try {
    claims = await verifyFirebaseIdToken(idToken);
  } catch (e) {
    return jsonResponse({ error: 'Invalid or expired sign-in token' }, 401);
  }
  const email = (claims.email || '').toLowerCase();
  if (!claims.email_verified || !email.endsWith('@umbrellaautomation.com')) {
    return jsonResponse({ error: 'Not authorized — domain mismatch' }, 403);
  }

  // Where to POST. Body URL wins for "test before save" workflows.
  let overrideUrl = null;
  try {
    const body = await request.json();
    overrideUrl = body && body.url;
  } catch (e) {
    // Empty body is fine — fall back to saved URL.
  }

  let targetUrl = overrideUrl;
  if (!targetUrl) {
    const accessToken = await getServiceAccountToken(env);
    const settingsDoc = await firestoreGetDoc(env, accessToken, 'settings/webhook');
    targetUrl = settingsDoc?.fields?.url?.stringValue || null;
  }
  if (!targetUrl) {
    return jsonResponse({ error: 'No webhook URL configured. Save one in Settings or pass {url} in request body.' }, 400);
  }
  if (!/^https?:\/\//i.test(targetUrl)) {
    return jsonResponse({ error: 'webhook URL must start with http(s)://' }, 400);
  }

  const samplePayload = {
    event: 'test',
    pcId: '00000000-0000-0000-0000-000000000000',
    hostname: 'Watchtower-Test',
    client: 'Test Client',
    triggeredBy: email,
    when: new Date().toISOString(),
    note: 'This is a test event from the Watchtower dashboard. No real endpoint event occurred.',
  };

  // Adapt the sample payload to the receiver's expected shape (Google Chat,
  // Teams, Slack, Discord, generic). Without this, Google Chat returns
  // HTTP 400 "Unknown name 'event'", Teams classic silently drops the
  // message, etc.
  const adaptedBody = buildWebhookBody(targetUrl, samplePayload);

  let upstreamStatus = 0;
  let upstreamBody = '';
  let networkError = null;
  try {
    const r = await fetch(targetUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'User-Agent': 'Watchtower-Webhook-Test/1.0' },
      body: JSON.stringify(adaptedBody),
    });
    upstreamStatus = r.status;
    try {
      upstreamBody = (await r.text()).slice(0, 500);
    } catch (e) {
      upstreamBody = '(could not read response body)';
    }
  } catch (e) {
    networkError = String(e).slice(0, 200);
  }

  if (networkError) {
    return jsonResponse({
      ok: false,
      url: targetUrl,
      error: `Network error: ${networkError}`,
    }, 502);
  }

  return jsonResponse({
    ok: upstreamStatus >= 200 && upstreamStatus < 300,
    url: targetUrl,
    status: upstreamStatus,
    body: upstreamBody,
    // Expose what we actually sent so the operator can debug payload-
    // shape issues without needing wrangler tail.
    sent: adaptedBody,
  }, 200);
}

// ═════════════════════════════════════════════════════════════════════
// GET /latest-version — what's the newest agent build available?
// ═════════════════════════════════════════════════════════════════════
//
// Reads /settings/agentVersion from Firestore, which the dashboard's
// Settings tab writes after the operator publishes a new build to
// GitHub Releases via `build.ps1 -Publish`. Doc shape:
//   { version: "0.9.0", downloadUrl: "https://github.com/.../...exe",
//     sha256: "abc123...", notes: "what changed", updatedAt, updatedBy }
//
// No auth — version info is public (the EXE on GitHub Releases is too).
// Agents call this on every check-in to learn whether they're behind.
//
// Cached at the edge for 60s so a busy fleet doesn't hammer Firestore.
async function handleLatestVersion(request, env, ctx) {
  // Three-tier cache for /latest-version. Each tier has a different
  // purpose; they all hold ONLY successful (ok:true) responses --
  // errors are never cached, so a transient GitHub 403 never blocks
  // the next request from retrying.
  //
  //   TIER 1 -- Cache API SHORT (5 min, per-POP)
  //     Fast path. Same POP, recent request -> served in <5 ms with
  //     no Firestore/GitHub hit. Spares GitHub on rapid-fire dashboard
  //     polls + tray clicks.
  //
  //   TIER 2 -- KV "last good" (24 h, globally replicated)
  //     Durable, cross-POP store. Refreshed on every successful
  //     GitHub fetch. When GitHub fails (rate limit, 5xx), or when
  //     the Cache API entry was evicted, we read from KV -- so even
  //     if THIS POP has never seen a good response, we can serve the
  //     answer that ANY OTHER POP captured in the last 24 h.
  //
  //   TIER 3 -- Cache API LONG (24 h, per-POP)
  //     Belt-and-suspenders fallback for the rare case where KV is
  //     itself degraded (Cloudflare KV has had multi-hour outages).
  //     Same TTL as the KV tier so if KV comes back stale-but-up,
  //     we still see a fresh local copy.
  //
  // Bump the ?v= suffix when a deploy needs to force a cache
  // invalidation; bump the KV_KEY constant for the same reason.
  // v5 (2026-05-25): forcing invalidation because a stale v4 KV value
  // held "0.14.34" while GitHub had already published 0.14.35 -- agents
  // hitting "Check for updates" got "you're up to date" because GitHub
  // API was 403-rate-limited and the worker fell back to the stale KV.
  // Bumping the suffix purges all three tiers so the next request
  // forces a fresh GitHub fetch.
  //
  // v6 (2026-05-25): bumping again -- v5 captured a payload built from
  // the release BODY text whose SHA pointed at an EXE that got
  // overwritten by a later re-upload. switched the SHA source to
  // asset.digest (server-computed, can't drift) but v5 cache still
  // serves the wrong body-derived hash. Purge.
  //
  // v7 (2026-05-25): bumping again -- the worker was serving v0.14.45
  // as latest hours after v0.14.46 had been published, because the
  // KV cache had captured 0.14.45 right at its release time and the
  // 24h TTL hadn't elapsed yet. Forced refresh.
  const cache = caches.default;
  const shortKey = new Request('https://internal-cache/latest-version?v=7', { method: 'GET' });
  const longKey  = new Request('https://internal-cache/latest-version-lastgood?v=7', { method: 'GET' });
  const KV_KEY   = 'latest-version:v7';

  // TIER 1 -- POP-local short cache fast path.
  const cachedShort = await cache.match(shortKey);
  if (cachedShort) {
    return new Response(cachedShort.body, { status: cachedShort.status, headers: cachedShort.headers });
  }

  let payload = null;

  // ----- 0. Resolve the skipVersions blocklist (used by Tier 1 + 2) -----
  // /settings/agentVersion.skipVersions: [ "0.14.30", "0.14.31", ... ]
  // Versions in this list will be skipped over by fetchLatestFromGitHub
  // so agents auto-update to the next non-blocklisted release. Use case:
  // a published build with a discovered bug -- adding it here means
  // hosts in the fleet auto-update to the next safe version instead of
  // installing the bad one. The Firestore-pinned version (settings
  // version field) bypasses the blocklist since the admin set it
  // explicitly and presumably knows what they're doing.
  let skipVersions = [];
  let accessToken = null;
  try {
    accessToken = await getServiceAccountToken(env);
    const doc = await firestoreGetDoc(env, accessToken, 'settings/agentVersion');

    // Pin path -- explicit settings/agentVersion override. Wins over
    // the GitHub fallback below.
    const v = doc?.fields?.version?.stringValue;
    const u = doc?.fields?.downloadUrl?.stringValue;
    if (v && u) {
      payload = {
        ok: true,
        version: v,
        downloadUrl: u,
        sha256: doc.fields.sha256?.stringValue || null,
        notes: doc.fields.notes?.stringValue || null,
        updatedAt: doc.fields.updatedAt?.stringValue || null,
        source: 'settings',
      };
    }

    // Blocklist -- parse skipVersions array from the same doc.
    const skipArr = doc?.fields?.skipVersions?.arrayValue?.values;
    if (Array.isArray(skipArr)) {
      skipVersions = skipArr.map(v => v?.stringValue).filter(Boolean);
    }
  } catch (e) {
    // Non-fatal — fall through to GitHub
  }

  // ----- 2. Fall back to GitHub Releases API -----
  // When /settings/agentVersion isn't set, query the public Releases API
  // for the latest watchtower-v* tag. build.ps1 -Publish puts the EXE
  // there + writes "SHA256: <hex>" into the release notes which we parse.
  // Track failure separately from payload so we can distinguish
  // "no result yet" from "tried and got a real error" -- the latter
  // triggers the long-cache fallback below.
  let githubFailed = false;
  let githubError = null;
  if (!payload) {
    try {
      payload = await fetchLatestFromGitHub(skipVersions, env);
    } catch (e) {
      githubFailed = true;
      githubError = String(e).slice(0, 200);
      payload = null;
    }
  }

  // ----- 3. Got a good payload -- write to ALL THREE caches + return -----
  // KV write is global (eventually-consistent, ~60s); Cache API writes
  // are POP-local. All three keep the same payload shape so any tier
  // can be read directly. expirationTtl on KV mirrors the 24 h Cache
  // Control max-age on the long Cache API tier.
  if (payload && payload.ok) {
    const shortCopy = jsonResponse(payload, 200);
    shortCopy.headers.set('Cache-Control', 'public, max-age=300');     // 5 min
    ctx.waitUntil(cache.put(shortKey, shortCopy));
    const longCopy = jsonResponse(payload, 200);
    longCopy.headers.set('Cache-Control', 'public, max-age=86400');    // 24 h
    ctx.waitUntil(cache.put(longKey, longCopy));
    if (env.LATEST_VERSION_CACHE) {
      ctx.waitUntil(
        env.LATEST_VERSION_CACHE.put(KV_KEY, JSON.stringify(payload), { expirationTtl: 86400 })
          .catch((e) => console.warn('KV put failed (non-fatal):', e))
      );
    }
    return jsonResponse(payload, 200);
  }

  // ----- 4. Source-of-truth failed -- fall back through the cache tiers -----
  // Try TIER 2 (KV) first since it's globally replicated; then TIER 3
  // (POP-local long cache) as a final safety net for the rare case
  // where KV is degraded too. Either way the staleFallback flag tells
  // the caller it's not a fresh source-of-truth answer.
  if (env.LATEST_VERSION_CACHE) {
    try {
      const kvPayload = await env.LATEST_VERSION_CACHE.get(KV_KEY, { type: 'json' });
      if (kvPayload && kvPayload.ok) {
        kvPayload.staleFallback = true;
        kvPayload.staleSource = 'kv';
        kvPayload.staleReason = githubFailed
          ? `GitHub API unavailable (${githubError || 'unknown'}); serving KV last-known-good`
          : 'source-of-truth lookup failed; serving KV last-known-good';
        return jsonResponse(kvPayload, 200);
      }
    } catch (e) {
      // KV itself is degraded -- fall through to Cache API tier.
      console.warn('KV get failed (falling back to Cache API):', e);
    }
  }
  const cachedLong = await cache.match(longKey);
  if (cachedLong) {
    const body = await cachedLong.json();
    body.staleFallback = true;
    body.staleSource = 'cache-api';
    body.staleReason = githubFailed
      ? `GitHub API unavailable (${githubError || 'unknown'}); serving Cache API last-known-good (KV miss/error)`
      : 'source-of-truth lookup failed; serving Cache API last-known-good (KV miss/error)';
    return jsonResponse(body, 200);
  }

  // ----- 5. Nothing cached anywhere and source failed -- honest error -----
  // First-ever request after a deploy (or 24h+ since any success) AND
  // GitHub is down AND no KV entry. Best we can do is return the error
  // so the operator sees it and knows to populate /settings/agentVersion
  // manually. Important: do NOT write this error to any cache tier.
  return jsonResponse(
    { ok: false, error: 'no version published yet', detail: githubError || 'no source-of-truth available' },
    200
  );
}

async function fetchLatestFromGitHub(skipVersions, env) {
  // skipVersions: array of version strings ("0.14.30") that should be
  // filtered out before picking the "latest" -- the operator marked
  // these as known-bad and doesn't want fleet auto-updates landing
  // on them. We pull the 10 most recent releases anyway (so the
  // next-newest non-skipped version is usually in the set) and
  // pick the highest non-skipped one.
  //
  // GITHUB_TOKEN: optional fine-grained PAT with NO scopes (just an
  // authenticated identity) bumps the GitHub API rate limit from 60
  // requests/hour/IP (unauthenticated) to 5000 requests/hour/token
  // (authenticated). With ~20 hosts polling /latest-version every
  // 15 min + dashboard polls + tray "Check for updates" clicks, the
  // unauthenticated 60/hour limit gets hit easily, sending the worker
  // into the stale-KV fallback. With a token we have 80x more headroom.
  // Set via: `wrangler secret put GITHUB_TOKEN` (paste any PAT, even
  // a no-scope one). Optional -- the worker still works without it,
  // just degrades faster under load.
  const skipSet = new Set((skipVersions || []).map(s => String(s).toLowerCase()));
  const headers = {
    'User-Agent': 'watchtower-worker',
    'Accept': 'application/vnd.github+json',
  };
  if (env && env.GITHUB_TOKEN) {
    headers['Authorization'] = `Bearer ${env.GITHUB_TOKEN}`;
  }
  const r = await fetch('https://api.github.com/repos/frank-umbrella/work/releases?per_page=10', { headers });
  if (!r.ok) {
    // Include rate-limit headers in the error so the KV-fallback path's
    // staleReason field tells the operator whether to wait or add a PAT.
    const rl = r.headers.get('x-ratelimit-remaining');
    const reset = r.headers.get('x-ratelimit-reset');
    throw new Error(`GitHub API ${r.status}${rl !== null ? ` (rate-limit remaining=${rl}, reset=${reset})` : ''}`);
  }
  const releases = await r.json();
  if (!Array.isArray(releases)) throw new Error('unexpected GitHub API response');

  // GitHub returns releases in an order that LOOKS like newest-first but
  // isn't reliable -- in practice we've seen v0.9.0 (oldest by date) come
  // back at index 0 ahead of v0.13.1 (newest). Probably ordered by some
  // internal release-id rather than created_at. So we filter to
  // watchtower-v* + non-draft + has the asset, then explicitly semver-sort
  // and take the highest. "Latest" = highest version number, which is what
  // an MSP operator means even if it happens to be older calendar-wise
  // than some weird out-of-band release.
  const candidates = releases
    .filter(rel => !rel.draft && /^watchtower-v/i.test(rel.tag_name || ''))
    .filter(rel => (rel.assets || []).some(a => /watchtower-setup\.exe$/i.test(a.name || '')))
    // Filter out blocklisted versions BEFORE the semver-sort so the
    // next "latest" is the highest NON-skipped release.
    .filter(rel => {
      const v = String(rel.tag_name || '').replace(/^watchtower-v/i, '').toLowerCase();
      return !skipSet.has(v);
    });
  if (!candidates.length) throw new Error('no watchtower-v* release with Watchtower-Setup.exe asset found (after applying skipVersions blocklist)');

  const semverParts = (tag) => {
    return String(tag).replace(/^watchtower-v/i, '').split('.').map(p => parseInt(p, 10) || 0);
  };
  candidates.sort((a, b) => {
    const pa = semverParts(a.tag_name);
    const pb = semverParts(b.tag_name);
    while (pa.length < 3) pa.push(0);
    while (pb.length < 3) pb.push(0);
    for (let i = 0; i < 3; i++) {
      if (pa[i] !== pb[i]) return pb[i] - pa[i];   // descending
    }
    return 0;
  });
  const latest = candidates[0];

  // Slim variant = Watchtower-Setup.exe (no LogMeIn, smaller download).
  // Bundled variant = Watchtower-Setup-LogMeIn.exe (includes LMI MSI).
  // The build workflow publishes both when bundles/LogMeIn.msi is
  // committed; only the slim variant when it isn't.
  const slimAsset = (latest.assets || []).find(a => /^watchtower-setup\.exe$/i.test(a.name || ''));
  const lmiAsset  = (latest.assets || []).find(a => /^watchtower-setup-logmein\.exe$/i.test(a.name || ''));

  // SHA resolution: prefer GitHub's server-computed asset.digest field
  // ("sha256:..." string GitHub computes at upload time and never lets
  // get out of sync with the file). Fall back to parsing the release
  // body text ONLY when the digest is missing -- some pre-2024 assets
  // and re-uploads don't have it.
  //
  // The body-parsing fallback was the source of a long-running class of
  // bug: build.ps1 wrote the body SHA from the EXE it had just built,
  // then a later step re-uploaded a different EXE, and the body SHA
  // pointed at the now-gone build. Agents got "sha256 mismatch:
  // expected X, got Y" toasts even though both the manifest and the
  // EXE were "valid" on their own. asset.digest can't disagree with
  // the file it describes -- it's computed FROM that file at upload.
  const body = latest.body || '';
  const parseDigest = (asset) => {
    if (!asset) return null;
    const d = asset.digest || '';
    if (typeof d === 'string' && d.toLowerCase().startsWith('sha256:')) {
      return d.slice(7).toLowerCase();
    }
    return null;
  };
  const slimDigest = parseDigest(slimAsset);
  const lmiDigest  = parseDigest(lmiAsset);

  // Body fallback (named-match preferred, then single-line legacy)
  const bodySlimMatch = body.match(/Watchtower-Setup\.exe[^]*?SHA256:\s*([a-f0-9]{64})/i)
                     || body.match(/SHA256:\s*([a-f0-9]{64})/i);
  const bodyLmiMatch  = body.match(/Watchtower-Setup-LogMeIn\.exe[^]*?SHA256:\s*([a-f0-9]{64})/i);

  const slimSha = slimDigest || (bodySlimMatch ? bodySlimMatch[1].toLowerCase() : null);
  const lmiSha  = lmiDigest  || (bodyLmiMatch  ? bodyLmiMatch[1].toLowerCase()  : null);

  return {
    ok: true,
    version: (latest.tag_name || '').replace(/^watchtower-v/i, ''),
    // Primary download = slim. Dashboard's chooser modal uses this
    // when the operator picks "Without LogMeIn". Agent auto-updater
    // also uses this URL (auto-update never wants LogMeIn -- it
    // would surprise-install something the host might have opted
    // out of originally).
    downloadUrl: slimAsset ? slimAsset.browser_download_url : null,
    sha256: slimSha,
    // Bundled variant fields. Null when the release didn't include
    // a LogMeIn-bundled asset (bundles/LogMeIn.msi not committed
    // when this version was built). Dashboard chooser hides the
    // "With LogMeIn" option in that case.
    downloadUrlWithLogmein: lmiAsset ? lmiAsset.browser_download_url : null,
    sha256WithLogmein: lmiSha,
    // Diagnostic: indicate the SHA source so the dashboard can show
    // "digest" (trustworthy) vs "body" (potentially stale) if needed.
    sha256Source: slimDigest ? 'digest' : (bodySlimMatch ? 'body' : null),
    notes: body || latest.name || null,
    updatedAt: latest.published_at || latest.created_at || null,
    source: 'github',
  };
}

// ═════════════════════════════════════════════════════════════════════
// CORS — only the dashboard origin(s) listed in ALLOWED_ORIGINS get
// cross-origin access. Agent endpoints (/checkin, /validate) are
// called from native code (no Origin header), so we don't bother with
// CORS for those — only /warranty needs it.
// ═════════════════════════════════════════════════════════════════════

function _allowedOrigins(env) {
  return (env.ALLOWED_ORIGINS || '').split(',').map(s => s.trim()).filter(Boolean);
}

function handleOptions(request, env) {
  const origin = request.headers.get('Origin') || '';
  if (!_allowedOrigins(env).includes(origin)) {
    return new Response(null, { status: 403 });
  }
  return new Response(null, {
    status: 204,
    headers: {
      'Access-Control-Allow-Origin': origin,
      // Was `GET, OPTIONS` -- which silently blocked the dashboard's
      // POST calls to /reassign-client, /decommission, /force-update,
      // /enable-logmein, /test-webhook. The browser's preflight check requires the
      // method to be in this list; POST not present -> browser aborts
      // with "Failed to fetch" before the request leaves the page.
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Authorization, Content-Type',
      'Access-Control-Max-Age': '86400',
      'Vary': 'Origin',
    },
  });
}

function withCors(response, env, request) {
  const origin = request.headers.get('Origin') || '';
  if (_allowedOrigins(env).includes(origin)) {
    response.headers.set('Access-Control-Allow-Origin', origin);
    response.headers.set('Vary', 'Origin');
  }
  return response;
}

// ═════════════════════════════════════════════════════════════════════
// GET /validate — token pre-check for the installer
// ═════════════════════════════════════════════════════════════════════
//
// The Inno Setup wizard calls this before completing install so we can
// catch typos / revoked tokens / wrong-worker-URL before writing
// config.json and registering the service. No body — auth is the
// Bearer token. Returns the resolved client name + id so the wizard
// can show "Token is valid for: <Acme Corp>" as confirmation.
//
// Response:
//   200 { ok: true, client: "Acme Corp", clientId: "uuid", legacy: false }
//   401 { error: "Invalid install token" }
//
async function handleValidate(request, env, ctx) {
  const authHeader = request.headers.get('Authorization') || '';
  const presented = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : '';
  if (!presented) {
    return jsonResponse({ error: 'Missing install token' }, 401);
  }
  const accessToken = await getServiceAccountToken(env);
  const auth = await validateToken(presented, env, accessToken);
  if (!auth.ok) {
    return jsonResponse({ error: 'Invalid install token' }, 401);
  }
  return jsonResponse({
    ok: true,
    client: auth.client || '',
    clientId: auth.clientId || '',
    legacy: auth.legacy === true,
  }, 200);
}

// ═════════════════════════════════════════════════════════════════════
// GET /warranty?serviceTag=XXX — Dell TechDirect warranty proxy
// ═════════════════════════════════════════════════════════════════════
//
// Called by the dashboard when a Dell host's drawer opens. Returns
// normalized warranty data for the given service tag.
//
// Auth: Bearer <Firebase ID token>. Same trust model as the dashboard's
//   Firestore rules — any verified @umbrellaautomation.com Google
//   account gets through.
//
// Caching: per-tag for 24h via the Cache API. Dell's own OAuth token
//   is cached at module scope and refreshed 5 min before expiry.
//
// Response shape:
//   200 { ok: true, tag, status: "active"|"expired"|"unknown",
//         endDate, daysRemaining, level, productLine, shipDate, vendor }
//   401 { error: "Invalid or expired sign-in token" }
//   503 { error: "Dell warranty integration not configured",
//         setup: "..." }  // when DELL_API_CLIENT_ID secret is missing
//   404 { error: "Service tag not found in Dell records" }
//
async function handleWarranty(request, env, ctx) {
  // ----- 1. Verify the caller is a signed-in admin -----
  const authHeader = request.headers.get('Authorization') || '';
  const idToken = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : '';
  if (!idToken) {
    return jsonResponse({ error: 'Missing sign-in token' }, 401);
  }
  let claims;
  try {
    claims = await verifyFirebaseIdToken(idToken);
  } catch (e) {
    return jsonResponse({ error: 'Invalid or expired sign-in token' }, 401);
  }
  const email = (claims.email || '').toLowerCase();
  if (!claims.email_verified || !email.endsWith('@umbrellaautomation.com')) {
    return jsonResponse({ error: 'Not authorized — domain mismatch' }, 403);
  }

  // ----- 2. Parse + validate service tag -----
  const url = new URL(request.url);
  const tag = (url.searchParams.get('serviceTag') || '').trim().toUpperCase();
  if (!/^[A-Z0-9]{5,15}$/.test(tag)) {
    return jsonResponse({ error: 'Invalid serviceTag (expected 5-15 alphanumeric chars)' }, 400);
  }

  // ----- 3. Bail clean if Dell creds aren't configured -----
  if (!env.DELL_API_CLIENT_ID || !env.DELL_API_CLIENT_SECRET) {
    return jsonResponse({
      error: 'Dell warranty integration not configured',
      setup: 'Set DELL_API_CLIENT_ID and DELL_API_CLIENT_SECRET via wrangler secret put (see worker/README.md).',
    }, 503);
  }

  // ----- 4. Cache lookup (24h per tag) -----
  const cacheKey = new Request(`https://internal-cache/warranty/${tag}`, { method: 'GET' });
  const cache = caches.default;
  const cached = await cache.match(cacheKey);
  if (cached) {
    const body = await cached.json();
    return jsonResponse(body, 200);
  }

  // ----- 5. Hit Dell -----
  let dellRecords;
  try {
    dellRecords = await fetchDellWarranty(tag, env, ctx);
  } catch (e) {
    return jsonResponse({ error: 'Dell API request failed', detail: String(e).slice(0, 200) }, 502);
  }
  if (!dellRecords || dellRecords.length === 0) {
    return jsonResponse({ error: 'Service tag not found in Dell records', tag }, 404);
  }

  // ----- 6. Normalize + cache -----
  const normalized = normalizeDellWarranty(tag, dellRecords[0]);
  const response = jsonResponse(normalized, 200);
  // Cache the body for 24h. Note: cache.put expects a Response with a
  // body that can be consumed twice — we serialize fresh here so the
  // returned response and the cached one don't fight over the stream.
  const cacheCopy = jsonResponse(normalized, 200);
  cacheCopy.headers.set('Cache-Control', 'public, max-age=86400');
  ctx.waitUntil(cache.put(cacheKey, cacheCopy));
  return response;
}

// ─────────────────────────────────────────────────────────────────────
// Firebase ID token verification — used by /warranty to gate on the
// same "verified @umbrellaautomation.com Google account" rule that
// Firestore enforces. JWKS is fetched + cached automatically by jose.
// ─────────────────────────────────────────────────────────────────────

async function verifyFirebaseIdToken(idToken) {
  const { payload } = await jwtVerify(idToken, FIREBASE_JWKS, {
    issuer: `https://securetoken.google.com/${FIREBASE_PROJECT_ID}`,
    audience: FIREBASE_PROJECT_ID,
    algorithms: ['RS256'],
  });
  return payload;
}

// ─────────────────────────────────────────────────────────────────────
// Dell TechDirect API client
// ─────────────────────────────────────────────────────────────────────
// OAuth2 client_credentials grant → bearer token → asset-entitlements.
// Docs: https://techdirect.dell.com  (Dell-published spec is behind a
// login but the endpoint shapes used here are stable and have been the
// same since v5 launched in 2018).

async function getDellApiToken(env) {
  // Use cached token if it has at least 5 minutes of life left.
  if (_dellTokenCache.token && _dellTokenCache.expiresAt > Date.now() + 5 * 60 * 1000) {
    return _dellTokenCache.token;
  }

  const body = new URLSearchParams({
    grant_type: 'client_credentials',
    client_id: env.DELL_API_CLIENT_ID,
    client_secret: env.DELL_API_CLIENT_SECRET,
  });

  const r = await fetch(`${DELL_API_BASE}/auth/oauth/v2/token`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      'Accept': 'application/json',
    },
    body: body.toString(),
  });
  if (!r.ok) {
    const text = await r.text();
    throw new Error(`Dell OAuth failed: ${r.status} ${text.slice(0, 200)}`);
  }
  const data = await r.json();
  if (!data.access_token) {
    throw new Error('Dell OAuth: no access_token in response');
  }
  const expiresInMs = (data.expires_in || 3600) * 1000;
  _dellTokenCache = {
    token: data.access_token,
    expiresAt: Date.now() + expiresInMs,
  };
  return data.access_token;
}

async function fetchDellWarranty(tag, env, ctx) {
  const token = await getDellApiToken(env);
  const url = `${DELL_API_BASE}/PROD/sbil/eapi/v5/asset-entitlements?servicetags=${encodeURIComponent(tag)}`;
  const r = await fetch(url, {
    headers: {
      'Authorization': `Bearer ${token}`,
      'Accept': 'application/json',
    },
  });
  if (r.status === 401) {
    // Token expired between cache check and use — invalidate + retry once.
    _dellTokenCache = { token: null, expiresAt: 0 };
    const fresh = await getDellApiToken(env);
    const retry = await fetch(url, {
      headers: {
        'Authorization': `Bearer ${fresh}`,
        'Accept': 'application/json',
      },
    });
    if (!retry.ok) {
      throw new Error(`Dell API ${retry.status} after token refresh`);
    }
    return retry.json();
  }
  if (!r.ok) {
    throw new Error(`Dell API ${r.status}`);
  }
  return r.json();
}

function normalizeDellWarranty(tag, record) {
  // Dell returns an "entitlements" array — one per warranty/contract
  // tier (initial, extended, etc). We pick the one with the latest
  // endDate as the headline value, since that's what determines when
  // the host actually drops off support.
  const entitlements = Array.isArray(record.entitlements) ? record.entitlements : [];
  let latest = null;
  for (const e of entitlements) {
    if (!e.endDate) continue;
    if (!latest || new Date(e.endDate) > new Date(latest.endDate)) {
      latest = e;
    }
  }

  const endDate = latest?.endDate || null;
  const now = Date.now();
  let status = 'unknown';
  let daysRemaining = null;
  if (endDate) {
    const endMs = new Date(endDate).getTime();
    daysRemaining = Math.round((endMs - now) / (1000 * 60 * 60 * 24));
    status = endMs > now ? 'active' : 'expired';
  }

  return {
    ok: true,
    tag,
    status,
    endDate,
    daysRemaining,
    level: latest?.serviceLevelDescription || latest?.serviceLevelCode || null,
    productLine: record.productLineDescription || record.productFamily || null,
    machineDescription: record.machineDescription || null,
    shipDate: record.shipDate || null,
    vendor: record.vendor || 'Dell',
    entitlementCount: entitlements.length,
    fetchedAt: new Date().toISOString(),
  };
}

// ISP name + approximate location of the caller's public IP, taken from
// request.cf (Cloudflare fills it for the connecting IP on every request).
// Replaces the agent's speed.cloudflare.com/meta lookup, which Cloudflare
// now answers with 403 and {}. Stored on the agent doc as `ipGeo` at each
// check-in, so it works for every agent version with no agent release.
//
// Pure: no I/O. Returns null when cf is missing or carries neither an
// organisation name nor usable coordinates. Otherwise returns
//   { isp, ispRaw, asn, city, region, country, geo, lat, lng, colo, at }
// with keys that have no value left out (never null or '').
//
// The isp cleanup and the lat/lng rules mirror agent/probes/speed.py so
// old (report.speed) and new (ipGeo) values read the same on the
// dashboard:
//   - strip a trailing "-<digits>" suffix ("COMCAST-7922" -> "COMCAST")
//   - if the rest is all upper case, capitalize each whitespace word
//     ("COMCAST" -> "Comcast", "VERIZON-WIRELESS" -> "Verizon-wireless")
//   - lat/lng only when both parse, and not both 0 (the "0,0 off the
//     African coast" marker); rounded to 4 decimals. This helper also
//     rejects non-finite and out-of-range values.
// This describes the public IP, not the machine: a VPN or proxy shows
// the VPN's location and provider.
function ipGeoFromCf(cf, nowIso) {
  if (!cf || typeof cf !== 'object') return null;
  const str = (v) => (typeof v === 'string' ? v.trim() : '');

  const out = {};
  const ispRaw = str(cf.asOrganization);
  if (ispRaw) {
    let isp = ispRaw.replace(/-\d+$/, '');
    // Python str.isupper(): at least one cased character and no lower case.
    if (isp === isp.toUpperCase() && isp !== isp.toLowerCase()) {
      isp = isp.split(/\s+/).filter(Boolean)
        .map((w) => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase())
        .join(' ');
    }
    if (isp) out.isp = isp;
    out.ispRaw = ispRaw;
  }

  let asn = null;
  if (typeof cf.asn === 'number') asn = cf.asn;
  else if (typeof cf.asn === 'string' && /^\d+$/.test(cf.asn.trim())) asn = Number(cf.asn.trim());
  if (asn !== null && Number.isFinite(asn) && asn > 0) out.asn = Math.trunc(asn);

  const city = str(cf.city);
  const region = str(cf.region) || str(cf.regionCode);
  const country = str(cf.country);
  if (city) out.city = city;
  if (region) out.region = region;
  if (country) out.country = country;
  const geoParts = [city, region, country].filter(Boolean);
  if (geoParts.length) out.geo = geoParts.join(', ');

  const num = (v) => {
    if (typeof v === 'number') return v;
    const s = str(v);
    if (!/^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/.test(s)) return NaN;
    return Number(s);
  };
  const lat = num(cf.latitude);
  const lng = num(cf.longitude);
  let hasCoords = false;
  if (Number.isFinite(lat) && Number.isFinite(lng)
      && (lat !== 0 || lng !== 0)
      && Math.abs(lat) <= 90 && Math.abs(lng) <= 180) {
    // Round the magnitude so negative values round the same way as
    // positive ones (Math.round alone pulls -x.5 toward zero).
    const r4 = (x) => Math.sign(x) * Math.round(Math.abs(x) * 1e4) / 1e4 || 0;
    out.lat = r4(lat);
    out.lng = r4(lng);
    hasCoords = true;
  }

  const colo = str(cf.colo);
  if (colo) out.colo = colo;

  if (!out.ispRaw && !hasCoords) return null;
  if (nowIso) out.at = nowIso;
  return out;
}

// ═════════════════════════════════════════════════════════════════════
// POST /checkin — the only meaningful endpoint
// ═════════════════════════════════════════════════════════════════════
//
// Request:
//   Authorization: Bearer <WATCHTOWER_INSTALL_TOKEN>
//   Body: {
//     pcId: "uuid",          // stable per-install, generated by agent at install
//     agentVersion: "0.1.0",
//     hostname: "OPFD-SERVER",
//     client: "OPFD",        // worker overrides with token-bound name on validation
//     ts: "2026-05-22T...",  // agent's local clock
//     report: { ...Belarc-lite fields... }
//   }
//
// Response:
//   200 {
//     ok: true,
//     config: { enabled, emailEnabled, webhookEnabled, webhookUrl },
//     uninstall: false
//   }
//
// Errors:
//   401 invalid token
//   400 malformed payload
//   500 upstream failure (Firestore, Resend)
//

async function handleCheckin(request, env, ctx) {
  // ----- 1. Validate install token (legacy env var OR per-client Firestore doc) -----
  const authHeader = request.headers.get('Authorization') || '';
  const presented = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : '';
  if (!presented) {
    return jsonResponse({ error: 'Missing install token' }, 401);
  }

  const accessToken = await getServiceAccountToken(env);
  const auth = await validateToken(presented, env, accessToken);
  if (!auth.ok) {
    return jsonResponse({ error: 'Invalid install token', reason: auth.reason }, 401);
  }

  // ----- 2. Parse + minimally validate payload -----
  let payload;
  try {
    payload = await request.json();
  } catch (e) {
    return jsonResponse({ error: 'Body must be JSON' }, 400);
  }
  const { pcId, hostname, client, agentVersion, report } = payload || {};
  if (!pcId || typeof pcId !== 'string' || pcId.length < 8 || pcId.length > 64) {
    return jsonResponse({ error: 'pcId required (8-64 chars)' }, 400);
  }
  if (!hostname || typeof hostname !== 'string') {
    return jsonResponse({ error: 'hostname required' }, 400);
  }
  if (!report || typeof report !== 'object') {
    return jsonResponse({ error: 'report required' }, 400);
  }

  // Trust the token-bound client name over the payload's claim. This way an
  // agent can't lie about which client it belongs to — the binding is set
  // at token-generation time in the dashboard. Legacy tokens (env var) fall
  // back to whatever the agent reports, since they have no binding.
  //
  // The per-PC config can override this with clientIdOverride — set via
  // POST /reassign-client when the admin needs to fix a mislabeled host.
  // The override is applied below after we've read the config doc.
  let resolvedClient = auth.client || client || 'unknown';
  let resolvedClientId = auth.clientId || null;

  // ----- 3. Fetch existing status doc to detect IP changes + backup-failure transitions -----
  const existing = await firestoreGetDoc(env, accessToken, `agents/${pcId}`);
  const previousExternalIp = existing?.fields?.externalIp?.stringValue || null;
  const newExternalIp = report?.network?.externalIp || null;
  const ipChanged = previousExternalIp !== null && newExternalIp !== null && previousExternalIp !== newExternalIp;
  const firstSeen = existing === null;
  const nowIso = new Date().toISOString();
  // ISP + approximate location of the public IP, from Cloudflare's view
  // of this connection. null when request.cf is absent or empty (for
  // example in local tests); the write below then omits ipGeo so the
  // stored value survives.
  const ipGeo = ipGeoFromCf(request.cf, nowIso);

  // ----- 3z. Reactivation: a check-in from a previously decommissioned host -----
  // Could happen for a few reasons:
  //   - the decommissioned agent checking in before it has uninstalled
  //     (it gets uninstall=true again and is NOT reactivated)
  //   - somebody reinstalled with the same pcId (config.json preserved
  //     across re-install — see ExtractExistingPcId in the .iss)
  //   - the agent was uninstalled at the endpoint and config.json
  //     survived the uninstall
  // Reactivation (clear the decommissioned fields, log agent_reactivated)
  // happens only when no admin uninstall is still waiting to be
  // confirmed; see decideUninstallAtCheckin, applied after section 4.
  const wasDecommissioned = existing?.fields?.decommissioned?.booleanValue === true;

  // ----- 3d. Pick a "primary" internal IP for the fleet table -----
  // Heuristic: first NIC with a default gateway AND a non-link-local IPv4.
  // That's almost always the one an admin would RDP to. Falls back to any
  // routable-looking IPv4 if no NIC has a gateway set (which can happen
  // on isolated subnets / point-to-point links).
  const newInternalIp = pickPrimaryInternalIp(report?.network?.nics);

  // ----- 3c. Track OMSA storage warning duration -----
  // omsaFirstWarnAt is the timestamp at which OMSA's healthRollup first
  // went non-OK. The dashboard renders "Nd warn" from it; the alert
  // pipeline uses the transition into a non-null value as the "new
  // warning" signal (omsaNewWarning below).
  //
  // Transitions:
  //   OK -> warn/bad      set to nowIso (new warning, fires email/webhook)
  //   warn/bad -> ok      clear (recovery -- next warn will re-fire)
  //   uninstalled         clear (host can't report any more, stop tracking)
  //   warn -> warn        preserve (persistent warning, silent)
  //
  // The critical case: warn -> unknown. The OMSA probe can transiently
  // return "unknown" for a single check-in (one status field empty,
  // omreport CSV parse glitch, controller momentarily not responding).
  // Earlier versions cleared the timestamp here, then re-fired the
  // email on the next check-in when the rollup went back to "warn" --
  // that's why the same host could receive the same OMSA warning email
  // multiple times for one persistent condition. Preserve the timestamp
  // through "unknown" so a transient probe miss can't trip the re-fire.
  const omsaCurrent = report?.omsa;
  const omsaPrevWarnAt = fsTimeString(existing?.fields?.omsaFirstWarnAt);
  const omsaInstalled = omsaCurrent?.installed === true;
  const omsaRollup = omsaCurrent?.healthRollup;
  const omsaIsNonOk = omsaInstalled && (omsaRollup === 'warn' || omsaRollup === 'bad');
  const omsaIsDefinitivelyOk = omsaInstalled && omsaRollup === 'ok';
  let omsaFirstWarnAt;
  if (omsaIsNonOk && !omsaPrevWarnAt) {
    omsaFirstWarnAt = nowIso;                // OK -> warn/bad (fresh warning)
  } else if (omsaIsNonOk) {
    omsaFirstWarnAt = omsaPrevWarnAt;         // warn -> warn (preserve start)
  } else if (omsaIsDefinitivelyOk || !omsaInstalled) {
    omsaFirstWarnAt = null;                   // recovery or no longer installed
  } else {
    // omsaInstalled=true but rollup is "unknown" -- preserve whatever
    // we had so a transient probe miss doesn't reset the dedupe gate.
    omsaFirstWarnAt = omsaPrevWarnAt;
  }

  // Recurring-error 7-day throttle for OMSA. Was previously "fire once
  // on OK->warn transition then silent forever", which meant operators
  // could forget about a chronic warning. Now: fire on transition AND
  // re-fire weekly while still bad as a reminder. Recovery (back to OK)
  // clears the timestamp so the next occurrence re-arms immediately.
  const omsaPrevLastNotifiedAt = fsTimeString(existing?.fields?.omsaLastNotifiedAt);
  const nowMs = Date.now();
  const omsaShouldNotify = omsaIsNonOk
    && shouldSendRecurringAlert(omsaPrevLastNotifiedAt, nowMs);
  let omsaLastNotifiedAt;
  if (omsaShouldNotify) {
    omsaLastNotifiedAt = nowIso;                  // firing this check-in
  } else if (omsaIsDefinitivelyOk || !omsaInstalled) {
    omsaLastNotifiedAt = null;                    // recovery, re-arm
  } else {
    omsaLastNotifiedAt = omsaPrevLastNotifiedAt;  // preserve (still bad, throttled)
  }

  // ----- 3e. Track low C: drive capacity -----
  // Walks report.storage.volumes looking for the system drive (C:) and
  // emits cDriveFreeGB / cDriveFreePct as top-level fields so the
  // dashboard can render them without descending into the report tree.
  // Warning thresholds: <10% free OR <10 GB free (whichever fires
  // first). Critical thresholds: <5% free OR <5 GB free. Same first-
  // warn-timestamp pattern as OMSA so we don't email/webhook the
  // operator every 24h while the warning persists -- one notification
  // per OK->low transition, no notifications for continued-low.
  let cDriveFreeGB = null;
  let cDriveFreePct = null;
  let cDriveSizeGB = null;
  const volumes = report?.storage?.volumes;
  if (Array.isArray(volumes)) {
    const cVol = volumes.find(v => (v?.letter || '').toUpperCase() === 'C:');
    if (cVol && typeof cVol.sizeGB === 'number' && typeof cVol.freeGB === 'number' && cVol.sizeGB > 0) {
      cDriveSizeGB = cVol.sizeGB;
      cDriveFreeGB = cVol.freeGB;
      cDriveFreePct = Math.round((cVol.freeGB / cVol.sizeGB) * 1000) / 10;
    }
  }
  const cDriveIsLow = (
    (cDriveFreePct !== null && cDriveFreePct < 10) ||
    (cDriveFreeGB !== null && cDriveFreeGB < 10)
  );
  const cDriveIsCritical = (
    (cDriveFreePct !== null && cDriveFreePct < 5) ||
    (cDriveFreeGB !== null && cDriveFreeGB < 5)
  );
  // Distinguish "definitively measured, not low" from "no measurement
  // available". When the storage probe transiently fails to return a
  // C: volume (rare, but possible during Hyper-V snapshot pauses or
  // VSS hangs), cDriveFreeGB/Pct are both null -- treating that as
  // "recovered" cleared the dedupe gate and caused the email to re-fire
  // on the next check-in when the volume reappeared still under
  // threshold. Preserve the timestamp through no-measurement check-ins.
  const cDriveHasMeasurement = cDriveFreeGB !== null && cDriveFreePct !== null;
  const cDriveDefinitivelyOk = cDriveHasMeasurement && !cDriveIsLow;
  const cDrivePrevWarnAt = fsTimeString(existing?.fields?.cDriveLowFirstWarnAt);
  let cDriveLowFirstWarnAt;
  if (cDriveIsLow && !cDrivePrevWarnAt) {
    cDriveLowFirstWarnAt = nowIso;          // OK -> low (fresh warning)
  } else if (cDriveIsLow) {
    cDriveLowFirstWarnAt = cDrivePrevWarnAt; // still low, preserve start
  } else if (cDriveDefinitivelyOk) {
    cDriveLowFirstWarnAt = null;             // recovered (real measurement)
  } else {
    // No measurement this check-in -- preserve existing state.
    cDriveLowFirstWarnAt = cDrivePrevWarnAt;
  }
  // "New warning" = the same OK->low transition we use for emails.
  const cDriveNewWarning = cDriveIsLow && !cDrivePrevWarnAt;

  // 7-day recurring throttle for C: drive low. Fires on OK->low transition
  // AND weekly while still low. Same recovery semantics as OMSA.
  const cDriveLowPrevLastNotifiedAt = fsTimeString(existing?.fields?.cDriveLowLastNotifiedAt);
  const cDriveLowShouldNotify = cDriveIsLow
    && shouldSendRecurringAlert(cDriveLowPrevLastNotifiedAt, nowMs);
  let cDriveLowLastNotifiedAt;
  if (cDriveLowShouldNotify) {
    cDriveLowLastNotifiedAt = nowIso;
  } else if (cDriveDefinitivelyOk) {
    cDriveLowLastNotifiedAt = null;                   // recovered, re-arm
  } else {
    cDriveLowLastNotifiedAt = cDriveLowPrevLastNotifiedAt;
  }

  // ----- 3b. Detect new WSB backup failure -----
  // Dedupe on lastBackupTime: a host with a failing daily backup will
  // produce one alert per failed attempt (since each attempt advances
  // lastBackupTime), not one per check-in. Persistent same-state
  // failures across multiple check-ins of the same attempt = silent.
  const wsbCurrent = report?.wsb;
  const wsbPrev = existing?.fields?.report?.mapValue?.fields?.wsb?.mapValue?.fields;
  const wsbInstalled = wsbCurrent?.installed === true;
  const wsbCurrentResult = wsbCurrent?.lastBackupResult;
  const wsbCurrentTime = wsbCurrent?.lastBackupTime;
  // The agent sends lastBackupTime with its UTC offset, so it is stored
  // as a timestamp and comes back in UTC: compare instants, not strings.
  const wsbPrevTime = fsTimeString(wsbPrev?.lastBackupTime);
  const wsbNewFailure = (
    wsbInstalled
    && wsbCurrentResult
    && wsbCurrentResult !== 'Success'
    && wsbCurrentTime
    && !sameInstant(wsbCurrentTime, wsbPrevTime)  // new attempt since last check-in (or never seen)
  );

  // 7-day recurring throttle for WSB failure email/webhook. Previously
  // we fired one notification per failed attempt -- a host failing
  // nightly for 14 days would email the operator 14 times. Now: fire on
  // first failure transition AND at most once per 7 days thereafter
  // while still failing. Successful backup clears the gate so the next
  // failure re-arms immediately. (Activity-log entries still fire per
  // failed attempt so the audit feed shows every event.)
  const wsbCurrentlyFailing = wsbInstalled
    && wsbCurrentResult
    && wsbCurrentResult !== 'Success'
    && wsbCurrentTime;
  const wsbRecovered = wsbInstalled && wsbCurrentResult === 'Success';
  const wsbPrevLastNotifiedAt = fsTimeString(existing?.fields?.wsbLastNotifiedAt);
  const wsbShouldNotify = wsbCurrentlyFailing
    && shouldSendRecurringAlert(wsbPrevLastNotifiedAt, nowMs);
  let wsbLastNotifiedAt;
  if (wsbShouldNotify) {
    wsbLastNotifiedAt = nowIso;
  } else if (wsbRecovered || !wsbInstalled) {
    wsbLastNotifiedAt = null;
  } else {
    wsbLastNotifiedAt = wsbPrevLastNotifiedAt;
  }

  // ── WSB pending-failures accumulator ──────────────────────────────
  // When the throttle blocks the email for an intermediate failure,
  // we still want the eventual weekly digest to list ALL the failures
  // that happened during that window -- not just the latest. Track
  // them as an array on the agent doc, append each new failed attempt,
  // and clear when either the operator gets notified (digest sent) or
  // the host recovers.
  //
  // Cap at 20 entries to avoid runaway accumulation on a host that
  // fails every 15 minutes for weeks; older ones drop off. The email
  // shows "N total" so the count stays accurate even when the array
  // is capped.
  const wsbPendingPrev = (() => {
    const arr = existing?.fields?.wsbPendingFailures?.arrayValue?.values || [];
    return arr.map(v => {
      const m = v.mapValue?.fields || {};
      const out = {};
      const attemptedAt = fsTimeString(m.attemptedAt);
      if (attemptedAt)                out.attemptedAt = attemptedAt;
      if (m.result?.stringValue)      out.result      = m.result.stringValue;
      if (m.detail?.stringValue)      out.detail      = m.detail.stringValue;
      return out;
    }).filter(p => p.attemptedAt);
    // Every real entry has an attempt time. One without it can only be a
    // leftover from the pre-0.6.1 read bug; it is dropped above rather
    // than listed as a dateless failure in the next digest.
  })();
  let wsbPendingFailures = wsbPendingPrev.slice();
  // Append the new failure (if any) -- dedup by attemptedAt so a
  // re-checkin of the same attempt doesn't double-count.
  if (wsbNewFailure) {
    const alreadyIn = wsbPendingFailures.some(p => sameInstant(p.attemptedAt, wsbCurrentTime));
    if (!alreadyIn) {
      wsbPendingFailures.push({
        attemptedAt: wsbCurrentTime,
        result: wsbCurrentResult,
        detail: (wsbCurrent && wsbCurrent.detail) || null,
      });
      // Hard cap to prevent runaway accumulation.
      if (wsbPendingFailures.length > 20) {
        wsbPendingFailures = wsbPendingFailures.slice(-20);
      }
    }
  }
  // Reset on send or recovery.
  if (wsbShouldNotify) {
    // We're about to send the digest with these failures -- snapshot
    // them into a separate variable for the email and clear the
    // accumulator so the next round starts fresh.
    // (The send code below reads wsbPendingFailures BEFORE we reset.)
  }
  // Snapshot count for the email template -- used after wsbPendingFailures
  // is potentially reset below.
  const wsbDigestFailures = wsbPendingFailures.slice();
  if (wsbShouldNotify) {
    wsbPendingFailures = [];
  } else if (wsbRecovered || !wsbInstalled) {
    wsbPendingFailures = [];
  }

  // ----- 3g. Hyper-V checkpoint files + WSB warnings (worker 0.6.0) -----
  // Both read their stored state through fsTimeString so the throttle
  // holds whether Firestore hands back timestampValue or stringValue.
  const hypervCurrent = report?.hyperv;
  const hypervPrevPaths = (existing?.fields?.hypervAvhdxPaths?.arrayValue?.values || [])
    .map((v) => v?.stringValue)
    .filter(Boolean);
  const hypervDecision = decideHypervAvhdxAlert({
    hyperv: hypervCurrent,
    prevPaths: hypervPrevPaths,
    prevLastNotifiedAt: fsTimeString(existing?.fields?.hypervAvhdxLastNotifiedAt),
    nowMs,
  });
  const wsbWarnDecision = decideWsbWarningsAlert({
    wsb: wsbCurrent,
    prevJobAt: fsTimeString(existing?.fields?.wsbWarningsJobAt),
  });

  // ----- 3f. Detect aged primary backup disk (warn-level advisory) -----
  // Picks the target whose newestBackup is the latest -- that's the disk
  // currently being written to. Computes age as (now - that target's
  // oldestBackup). Mirrors the dashboard's backupDiskAgeFinding() so the
  // server-side trigger and the UI agree on which target is "primary."
  //
  // Threshold comes from /settings/backupDiskAge.thresholdDays (admin-
  // configurable from the dashboard's Settings tab); falls back to 913
  // days (~2.5y) when the setting is absent or unparseable. Same default
  // as the dashboard's BACKUP_DISK_AGE_DEFAULT_DAYS constant.
  // Per-event notification preferences. Defaults to "all on" so the
  // worker behaves exactly as before when /settings/notifications
  // doesn't exist. Operator can disable individual email categories
  // from the dashboard Settings tab.
  const notifPrefs = await readNotificationPrefs(env, accessToken);

  const backupAgeSettingDoc = await firestoreGetDoc(env, accessToken, 'settings/backupDiskAge');
  const backupAgeThresholdRaw = backupAgeSettingDoc?.fields?.thresholdDays?.integerValue
    ?? backupAgeSettingDoc?.fields?.thresholdDays?.doubleValue
    ?? null;
  const backupAgeThresholdDays = (backupAgeThresholdRaw && Number(backupAgeThresholdRaw) > 0)
    ? Number(backupAgeThresholdRaw)
    : 913;
  // Same anti-re-fire pattern as OMSA / C: drive: distinguish a
  // definitive "not aged" finding (probe ran, found backup history,
  // disk is fresh) from a null finding (WSB missing, no completed
  // backups yet, or transient probe miss). Clearing on null was
  // causing the disk-aged email to re-fire whenever the probe briefly
  // failed to read Get-WBSummary on a check-in -- worst case 3 fires
  // a day for the same persistent condition.
  const backupAgedFinding = pickPrimaryAgedBackupDisk(wsbCurrent, backupAgeThresholdDays);
  const backupDiskAged = backupAgedFinding !== null && backupAgedFinding.exceeds;
  const backupDiskDefinitivelyOk = backupAgedFinding !== null && !backupAgedFinding.exceeds;
  // "WSB no longer relevant on this host" also clears the gate -- if
  // WSB is uninstalled or reports installed=false, no point tracking.
  const wsbNoLongerInstalled = !wsbInstalled;
  const backupDiskAgePrevWarnAt = fsTimeString(existing?.fields?.backupDiskAgeFirstWarnAt);
  let backupDiskAgeFirstWarnAt;
  if (backupDiskAged && !backupDiskAgePrevWarnAt) {
    backupDiskAgeFirstWarnAt = nowIso;            // OK -> aged (fresh warning)
  } else if (backupDiskAged) {
    backupDiskAgeFirstWarnAt = backupDiskAgePrevWarnAt;  // still aged, preserve
  } else if (backupDiskDefinitivelyOk || wsbNoLongerInstalled) {
    backupDiskAgeFirstWarnAt = null;              // recovered or uninstalled
  } else {
    // Finding is null but WSB is installed -- transient probe miss or
    // no backup history yet. Preserve existing state.
    backupDiskAgeFirstWarnAt = backupDiskAgePrevWarnAt;
  }
  const backupDiskAgedNewWarning = backupDiskAged && !backupDiskAgePrevWarnAt;

  // 7-day recurring throttle for backup-disk-aged. Fires on transition
  // AND weekly reminder while still aged. Recovery (disk swapped or
  // threshold bumped past current age) clears the gate.
  const backupDiskAgePrevLastNotifiedAt = fsTimeString(existing?.fields?.backupDiskAgeLastNotifiedAt);
  const backupDiskAgeShouldNotify = backupDiskAged
    && shouldSendRecurringAlert(backupDiskAgePrevLastNotifiedAt, nowMs);
  let backupDiskAgeLastNotifiedAt;
  if (backupDiskAgeShouldNotify) {
    backupDiskAgeLastNotifiedAt = nowIso;
  } else if (backupDiskDefinitivelyOk || wsbNoLongerInstalled) {
    backupDiskAgeLastNotifiedAt = null;
  } else {
    backupDiskAgeLastNotifiedAt = backupDiskAgePrevLastNotifiedAt;
  }

  // ----- 4. Read per-PC config (kill switches) — but treat absence as defaults -----
  const configDoc = await firestoreGetDoc(env, accessToken, `agents/${pcId}/config/current`);
  const config = readConfig(configDoc);

  // ----- 4z. Decommission + one-shot uninstall -----
  // A stale flag is cleared before the endpoint is reactivated; if that
  // write fails, stay decommissioned and send no uninstall, so the next
  // check-in retries instead of a reactivated endpoint being told to
  // remove itself.
  const uninstallDecision = decideUninstallAtCheckin({
    decommissioned: wasDecommissioned,
    decommissionedBy: existing?.fields?.decommissionedBy?.stringValue || null,
    uninstallPending: config.uninstall === true,
  });
  let reactivate = uninstallDecision.reactivate;
  if (uninstallDecision.clearStaleFlag) {
    try {
      await clearUninstallFlag(env, accessToken, pcId, nowIso);
    } catch (e) {
      console.error('stale uninstall flag clear failed; not reactivating this time (non-fatal):', e);
      reactivate = false;
    }
  }

  // Lifecycle gate. "retired" = host is kept around for historical
  // data but no longer actively monitored. Per-feature behavior:
  //   - Most alerts (intake / IP change / disk-low / WSB failure /
  //     backup-disk-aged / Windows Updates) are suppressed for
  //     retired hosts: the operator opted out of being bugged about
  //     this PC.
  //   - OMSA storage alerts STILL fire (dying disks shouldn't go
  //     silent just because the host is retired -- critical
  //     hardware only, per the v0.14.127 design pick).
  //   - Check-in cadence drops from 24h to 14 days (the agent reads
  //     this from response.config.checkInIntervalSec and uses it for
  //     its next sleep).
  //   - Dashboard freshness checks (stale-data badge) are exempt
  //     since being stale is the expected steady state.
  const isRetired = config.lifecycle === 'retired';
  const RETIRED_CHECKIN_INTERVAL_SEC = 14 * 24 * 60 * 60;  // 14 days
  // Intake follow-up cadence. On a brand-new host, the intake email is
  // deferred to the SECOND check-in so probes (OMSA, WSB, Win updates,
  // Veeam lastJob) have a settle pass and the email reports a complete
  // inventory instead of an "OMSA card missing" gap. With default 24h
  // cadence that would delay the email by a whole day -- too long for
  // an "I just installed a new host, did it work?" signal. Tell the
  // agent to come back in 5 min instead so the email lands within
  // minutes of the install rather than the next day.
  const INTAKE_FOLLOWUP_INTERVAL_SEC = 300;  // 5 minutes

  // ----- 4a. Apply clientIdOverride if the admin reassigned the host -----
  // ALSO pull the helpDeskUrl off the resolved client doc so we can ship
  // it down to the agent (state.json), letting the tray surface a
  // client-specific "Open client help desk" menu item.
  let resolvedHelpDeskUrl = null;
  // Try the override client first; fall back to the token-bound clientId
  // if no override is set.
  const helpDeskClientId = config.clientIdOverride || resolvedClientId;
  if (config.clientIdOverride) {
    const overrideDoc = await firestoreGetDoc(env, accessToken, `clients/${config.clientIdOverride}`);
    if (overrideDoc && overrideDoc.fields) {
      resolvedClientId = config.clientIdOverride;
      resolvedClient = overrideDoc.fields.name?.stringValue || resolvedClient;
      resolvedHelpDeskUrl = overrideDoc.fields.helpDeskUrl?.stringValue || null;
    }
    // If the client doc was deleted out from under the override, fall
    // back silently to the token-bound value rather than crashing the
    // check-in. Operator can clean up by clearing the override in the UI.
  } else if (helpDeskClientId) {
    // No override -- fetch the token-bound client to pick up its URL.
    const clientDoc = await firestoreGetDoc(env, accessToken, `clients/${helpDeskClientId}`);
    if (clientDoc && clientDoc.fields) {
      resolvedHelpDeskUrl = clientDoc.fields.helpDeskUrl?.stringValue || null;
    }
  }

  // ----- 4b. Read global webhook URL (single fleet-wide value) -----
  // Per-agent webhookUrl is legacy — we keep it as a fallback for hosts
  // that were configured before the global setting existed, but new
  // installs should be controlled via /settings/webhook in Firestore.
  // Resolution order: agent's own URL > global URL > none. (Agent-level
  // wins so a host can override the global for one-off testing.)
  const settingsDoc = await firestoreGetDoc(env, accessToken, 'settings/webhook');
  const globalWebhookUrl = settingsDoc?.fields?.url?.stringValue || null;
  const effectiveWebhookUrl = config.webhookUrl || globalWebhookUrl;

  // ----- 5. Write status doc (PATCH = upsert when doc id is in path) -----
  // We pass the entire report as nested fields. Firestore can take maps up
  // to 1 MB per doc — Belarc-lite reports are well under that even with
  // 200 installed apps and 90 days of hotfixes.
  // Promote the Hyper-V parent host name (if any) to a top-level field
  // so the dashboard can do a cheap match against state.agents[].hostname
  // without descending into report.system.physicalHost on every row.
  // Always null on physical hosts and on non-Hyper-V guests; set to the
  // bare NetBIOS name for matching when the guest's Integration Services
  // exposed it (see system.py _hyperv_parent_host).
  const newPhysicalHost = report?.system?.physicalHost?.name || null;

  // ──────────────────────────────────────────────────────────────────
  // Partial-collection detection -- protect against data wipes.
  // ──────────────────────────────────────────────────────────────────
  // Scenario: agent just auto-updated, post-restart first check-in
  // happens before all probes have re-initialized (or one of the
  // probe threads timed out). The agent ships a check-in with
  // `report: { collectedAt, ... }` but missing the actual system /
  // network / storage sub-keys. Without the guard below, the worker
  // would happily write those nulls back to Firestore -- wiping the
  // host's Internal IP, OS, Service Tag, Model, C: free, etc. and
  // making the row look like a brand-new install with no data.
  //
  // Fix: detect when the incoming report is "obviously partial" (no
  // system probe data) and switch the per-field writes to merge
  // semantics. Fields whose source data is missing get OMITTED from
  // the statusUpdate object entirely; Firestore's updateMask then
  // preserves the previous value for those fields. Fields with
  // explicit transitions (lastCheckin, agentVersion, omsaFirstWarnAt
  // recovery, etc.) still get written normally.
  const incomingReportLooksComplete =
    report && report.system && typeof report.system === 'object'
    && Object.keys(report.system).length > 0;
  // When the incoming network probe didn't return NICs, the computed
  // internalIp is null -- but we shouldn't wipe the previously-known
  // IP just because one probe blip. Same logic applies for the other
  // computed-from-report top-level fields.
  const hadNetworkProbe = report?.network && typeof report.network === 'object'
    && (Array.isArray(report.network.nics) || report.network.externalIp);
  const hadStorageProbe = report?.storage && Array.isArray(report.storage.volumes);
  const hadSystemProbe = report?.system && typeof report.system === 'object'
    && Object.keys(report.system).length > 0;

  // ReportCollectedAt: distinct from lastCheckin -- the timestamp at
  // which the displayed report fields (system / network / storage /
  // omsa / etc.) were actually probed. Diverges from lastCheckin when
  // partial check-ins arrive and the worker preserves the previous
  // report. Operator-visible signal: "this host has been checking in
  // fine but its data hasn't refreshed in 3 days -- something on the
  // host is stuck." Falls back to nowIso if the agent didn't ship a
  // collectedAt in the report (older agents pre-0.14.x).
  const incomingCollectedAt = report?.collectedAt || null;
  const newReportCollectedAt = incomingReportLooksComplete
    ? (incomingCollectedAt || nowIso)
    : undefined;  // preserve existing via updateMask omit

  // ----- 4d. Connectivity history (v0.14.27+ agents) -----
  // The agent now tracks offline periods locally and ships the closed
  // periods up on each successful check-in. We merge them into a
  // rolling window on the agent doc (last 30 days), deduped by
  // startedAt. consecutiveFailures is 0 when the check-in itself
  // succeeded (we wouldn't be here otherwise) but the previous
  // check-in's count is captured indirectly via the offlinePeriods
  // entries the agent just sent up.
  const reportedPeriods = Array.isArray(payload.offlinePeriods) ? payload.offlinePeriods : [];
  const previousPeriods = (() => {
    const arr = existing?.fields?.offlinePeriods?.arrayValue?.values || [];
    return arr.map((v) => {
      const m = v.mapValue?.fields || {};
      const out = {};
      const startedAt = fsTimeString(m.startedAt);
      const endedAt = fsTimeString(m.endedAt);
      if (startedAt)                   out.startedAt    = startedAt;
      if (endedAt)                     out.endedAt      = endedAt;
      if (m.reason?.stringValue)       out.reason       = m.reason.stringValue;
      if (m.durationSec?.integerValue !== undefined) out.durationSec = parseInt(m.durationSec.integerValue, 10);
      if (m.durationSec?.doubleValue !== undefined)  out.durationSec = m.durationSec.doubleValue;
      if (m.attempts?.integerValue !== undefined)    out.attempts    = parseInt(m.attempts.integerValue, 10);
      return out;
    }).filter((p) => p.startedAt);
    // A stored period with no start can only be a leftover from the
    // pre-0.6.1 read bug (all such entries collapsed into one dateless
    // row); the chart cannot place it, so it is dropped above.
  })();
  // Dedupe by the start instant. Stored starts come back from Firestore
  // in its own UTC form, so key on the parsed time, not the raw string;
  // otherwise one period would be listed twice. The agent's copy wins.
  const periodKey = (p) => {
    const t = Date.parse(p?.startedAt);
    return Number.isFinite(t) ? `t${t}` : `s${p?.startedAt}`;
  };
  const mergedMap = new Map();
  for (const p of previousPeriods) mergedMap.set(periodKey(p), p);
  for (const p of reportedPeriods) {
    if (p && typeof p === 'object' && p.startedAt) mergedMap.set(periodKey(p), p);
  }
  // Prune anything ended >30 days ago. Keep periods with no endedAt
  // (shouldn't happen on a successful check-in but defensive).
  const cutoff = Date.now() - 30 * 24 * 60 * 60 * 1000;
  const mergedPeriods = Array.from(mergedMap.values()).filter((p) => {
    if (!p.endedAt) return true;
    const t = Date.parse(p.endedAt);
    return isNaN(t) ? true : t >= cutoff;
  }).sort((a, b) => {
    // By instant: stored (UTC from Firestore) and reported starts may be
    // written differently, so a plain string sort could misorder them.
    const ta = Date.parse(a.startedAt);
    const tb = Date.parse(b.startedAt);
    if (Number.isFinite(ta) && Number.isFinite(tb)) return ta - tb;
    return String(a.startedAt || '').localeCompare(String(b.startedAt || ''));
  });

  // Intake-email tracking values are referenced inside statusUpdate below
  // (intakeFirstSeenAt + intakeEmailSent), so the calculations MUST be
  // hoisted above the object literal. Putting the `const` after the
  // literal triggers a Temporal Dead Zone ReferenceError on every
  // check-in -- and Cloudflare serves its branded HTML 500 page when
  // a worker throws an uncaught exception, so the agent sees
  // "HTTP 500: <!DOCTYPE html>..." instead of any useful diagnostic.
  // The `shouldSendIntake` branch lower in this function still uses
  // these values -- this just moves the declaration earlier.
  //
  // Field semantics:
  //   intakeFirstSeenAt -- iso of first check-in (starts the defer timer)
  //   intakeEmailSent   -- true once the intake digest has been sent
  // On every check-in we check: !intakeEmailSent && intakeFirstSeenAt
  // is set && this is not the first check-in. If all true, send + mark.
  // Safety cap: if a host's first check-in was more than 14 days ago
  // and we STILL haven't sent (host kept going offline, e.g.) just
  // send on the next check-in regardless -- better late than never.
  const intakeAlreadySent = existing?.fields?.intakeEmailSent?.booleanValue === true;
  const intakeFirstSeenAtPrev = fsTimeString(existing?.fields?.intakeFirstSeenAt);
  const intakeStaleMs = intakeFirstSeenAtPrev
    ? (nowMs - Date.parse(intakeFirstSeenAtPrev))
    : 0;
  const intakeOverdue = intakeStaleMs > 14 * 24 * 60 * 60 * 1000;
  const shouldSendIntake = !intakeAlreadySent && (
    (!firstSeen && intakeFirstSeenAtPrev) || intakeOverdue
  );
  // What to write back for the tracking fields:
  //   - firstSeen=true   -> set intakeFirstSeenAt to nowIso (start timer)
  //   - shouldSendIntake -> set intakeEmailSent=true (don't fire again)
  //   - else             -> preserve existing
  const intakeFirstSeenAt = firstSeen ? nowIso : intakeFirstSeenAtPrev;
  const intakeEmailSent = shouldSendIntake ? true : intakeAlreadySent;

  const statusUpdate = {
    pcId,
    hostname,
    client: resolvedClient,
    clientId: resolvedClientId,
    // Per-client help desk URL. Shipped to the agent in the checkin
    // response config so the tray can surface a client-branded
    // "Open client help desk" menu item. Resolved fresh each check-in
    // so dashboard edits take effect on the host's next poll cycle.
    helpDeskUrl: resolvedHelpDeskUrl,
    tokenLegacy: auth.legacy === true,
    agentVersion: agentVersion || 'unknown',
    lastCheckin: nowIso,
    // externalIp is special: even without report.network it can come
    // from the worker's cf-connecting-ip header (set by Cloudflare),
    // so it's almost always a real value. Only preserve when truly
    // unknown.
    ...(newExternalIp != null ? { externalIp: newExternalIp } : {}),
    ...(firstSeen ? { installedAt: nowIso } : {}),
    ...(ipChanged || firstSeen ? { externalIpChangedAt: nowIso } : {}),
    // ISP name + approximate location of the public IP (see
    // ipGeoFromCf). Comes from the connection, not the report, so a
    // partial report still refreshes it. Omitted when Cloudflare gave
    // us nothing, so the previous value is kept. The updateMask path is
    // the top-level "ipGeo" key, so a new value replaces the whole map
    // and no stale sub-field (old city, old coords) is left behind.
    ...(ipGeo ? { ipGeo } : {}),
    // Internal IP / physicalHost / C-drive metrics: only overwrite
    // when the corresponding probe ran successfully. If the probe
    // didn't ship data on this check-in (partial-collection scenario
    // -- common right after an agent auto-update), OMIT the field
    // entirely so Firestore preserves the previous value. Without
    // this guard, a single hiccupy check-in would wipe Internal IP,
    // Model, Service Tag, C: free, etc. from the Endpoints table.
    ...(hadNetworkProbe ? { internalIp: newInternalIp } : {}),
    ...(hadSystemProbe ? { physicalHost: newPhysicalHost } : {}),
    omsaFirstWarnAt,
    // C: drive free space promoted to top-level so the Endpoints table
    // can render a "Disk low" badge without inflating renderFleet by
    // descending into report.storage.volumes for every row. Only
    // included when the storage probe actually returned data; missing
    // probes preserve the previous values via updateMask.
    ...(hadStorageProbe ? {
      cDriveSizeGB,
      cDriveFreeGB,
      cDriveFreePct,
    } : {}),
    cDriveLowFirstWarnAt,
    // First-detection timestamp for an aged primary WSB target. Tracked
    // for the same reason as omsaFirstWarnAt -- so we email/webhook once
    // on the OK→aged transition rather than every check-in. Auto-clears
    // when the operator swaps the disk (oldestBackup drops, ageDays
    // falls under threshold) or bumps the threshold past current age.
    backupDiskAgeFirstWarnAt,
    // Per-alert lastNotifiedAt timestamps for the 7-day recurring-error
    // throttle. Email/webhook notifications fire at most once per week
    // for each of these recurring conditions; activity-log entries are
    // unaffected (still fire per state transition). null = no
    // notification currently outstanding (issue recovered or never
    // happened). See RECURRING_ALERT_INTERVAL_MS at top of file.
    omsaLastNotifiedAt,
    cDriveLowLastNotifiedAt,
    wsbLastNotifiedAt,
    backupDiskAgeLastNotifiedAt,
    // Intake-email defer tracking (see "INTAKE EMAIL TIMING" comment
    // in the notify block below). intakeFirstSeenAt is set on the
    // first check-in; intakeEmailSent flips to true once the digest
    // has gone out. Together they guarantee one-and-only-one intake
    // email per pcId, sent on the SECOND check-in so probes have had
    // a settle cycle.
    intakeFirstSeenAt,
    intakeEmailSent,
    // Pending WSB failures awaiting the next digest send. Worker
    // appends to this on every new failed attempt while the 7-day
    // throttle blocks the email; clears when a digest gets sent OR
    // the host recovers. Read above; written back here. See the
    // "WSB pending-failures accumulator" block earlier in this
    // function for the bookkeeping logic.
    wsbPendingFailures,
    // Hyper-V checkpoint-file alert state (worker 0.6.0): the flagged
    // paths last seen (lower-cased, sorted, capped) and when the last
    // email / chat message went out. Only written when this check-in
    // carried a usable report.hyperv, so a thin report keeps the state.
    ...(hypervDecision.usable ? {
      hypervAvhdxPaths: hypervDecision.nextPaths,
      hypervAvhdxLastNotifiedAt: hypervDecision.nextLastNotifiedAt,
    } : {}),
    // lastBackupTime of the last WSB job that got a "completed with
    // warnings" alert. One alert per job.
    ...(wsbWarnDecision.fire ? { wsbWarningsJobAt: wsbWarnDecision.jobAt } : {}),
    // Mirror the per-subsystem monitoring flags + snooze timestamp
    // from the agent's config doc into the status doc. The dashboard's
    // fleet listener has the agent doc but doesn't (cheaply) have the
    // config doc -- mirroring lets the table row suppress the WSB /
    // OMSA / disk badges when monitoring is off without having to
    // subscribe to a config-per-host. Source of truth stays the config
    // doc; this is just a denormalized cache that the next check-in
    // refreshes.
    monitorWsb: config.monitorWsb !== false,
    monitorOmsa: config.monitorOmsa !== false,
    monitorDisk: config.monitorDisk !== false,
    alertsSnoozeUntil: config.alertsSnoozeUntil || null,
    // Mirror lifecycle from config doc to agent doc so the dashboard
    // can read it cheaply without subscribing to a config doc per
    // host. Drives the RETIRED row chip + dimmed styling + stale-data
    // exemption. Default "active".
    lifecycle: config.lifecycle || 'active',
    // Connectivity history. Read by the dashboard drawer to render the
    // 30-day powered-vs-online chart. Each entry:
    //   { startedAt, endedAt, durationSec, reason, attempts }
    //   reason in {'internet_down','worker_down','http_error'}
    offlinePeriods: mergedPeriods,
    // Last-known failure kind from the agent. Tracks across check-ins
    // so the tray/dashboard can show "last failure was internet down
    // 12 min ago" even after the host is online again. Older agents
    // (<0.14.27) won't send this -- we still preserve any existing
    // value rather than nuking it.
    ...(payload.lastFailureKind ? { lastFailureKind: payload.lastFailureKind } : {}),
    // Clear decommissioned flags when the endpoint is reactivated (a
    // check-in with no admin uninstall still pending, see section 4z)
    // and log a reactivation activity entry below.
    ...(reactivate ? {
      decommissioned: false,
      decommissionedAt: null,
      decommissionedBy: null,
      decommissionedByEmail: null,
      decommissionedReason: null,
    } : {}),
    // Report field: only write the incoming report when it looks
    // complete (has system probe data). Otherwise preserve the
    // previous report so the drawer's Probes panel doesn't lose all
    // the rich Veeam/WSB/OMSA/etc. data because of a single hiccupy
    // check-in. The drawer rightly trusts whatever report is in the
    // doc, so a partial overwrite would blank entire panels.
    // capReportForStorage trims the Hyper-V and WSB-issue arrays so a
    // host with hundreds of checkpoint files stays well under
    // Firestore's 1 MiB document limit.
    ...(incomingReportLooksComplete ? { report: capReportForStorage(report) } : {}),
    // Promoted to top-level so the dashboard can render it without
    // descending into report.collectedAt on every row, AND can detect
    // a "data stale" condition (reportCollectedAt much older than
    // lastCheckin = host is checking in but probes aren't refreshing
    // data). Same merge semantics as the report field: only written
    // when the incoming report is complete; preserves the previous
    // value via updateMask omit when the payload is thin.
    ...(newReportCollectedAt !== undefined ? { reportCollectedAt: newReportCollectedAt } : {}),
  };
  // ALWAYS use partial-update (updateMask) semantics on the check-in
  // write. This way fields we've intentionally omitted (because their
  // probe data was missing) keep their previous values in Firestore
  // instead of being deleted. Fields we DO include get overwritten
  // normally. Recovery transitions that set fields to null (e.g.
  // omsaLastNotifiedAt = null after a recovery) still work because
  // null is a distinct value from "omitted" in the updateMask path.
  await firestoreSetDoc(env, accessToken, `agents/${pcId}`, statusUpdate, /* partial */ true);
  if (!incomingReportLooksComplete) {
    console.log(`[checkin] ${pcId}: partial report detected, preserving previous data`);
  }

  // ----- 6. Append history doc -----
  // Doc id is a sortable timestamp prefix + short random suffix to avoid
  // collisions if two check-ins land in the same millisecond.
  const histId = `${nowIso.replace(/[:.]/g, '-')}-${randomShortId()}`;
  await firestoreSetDoc(env, accessToken, `agents/${pcId}/history/${histId}`, {
    ts: nowIso,
    pcId,
    externalIp: newExternalIp,
    changed: ipChanged,
    firstSeen,
    agentVersion: agentVersion || 'unknown',
  });

  // ----- 6a. Activity log entries for significant events -----
  // first_seen + ip_change get explicit activity entries here. OMSA + WSB
  // events are logged inside their notification blocks below alongside
  // the email/webhook fires (they share the same transition detection).
  if (firstSeen) {
    ctx.waitUntil(logActivity(env, accessToken, {
      type: 'host_first_seen',
      actor: { type: 'agent', id: pcId },
      target: { type: 'host', id: pcId, label: hostname },
      client: resolvedClient,
      details: { agentVersion: agentVersion || 'unknown', externalIp: newExternalIp },
    }));
  }
  if (ipChanged) {
    ctx.waitUntil(logActivity(env, accessToken, {
      type: 'ip_change',
      actor: { type: 'agent', id: pcId },
      target: { type: 'host', id: pcId, label: hostname },
      client: resolvedClient,
      details: { previousIp: previousExternalIp, newIp: newExternalIp },
    }));
  }
  if (reactivate) {
    // Pull the original decommission metadata off the previous doc so
    // the activity entry says "reactivated after admin decommission on
    // <date>" rather than just "reactivated."
    const prevBy = existing?.fields?.decommissionedBy?.stringValue || null;
    const prevAt = existing?.fields?.decommissionedAt?.timestampValue
      || existing?.fields?.decommissionedAt?.stringValue
      || null;
    ctx.waitUntil(logActivity(env, accessToken, {
      type: 'agent_reactivated',
      actor: { type: 'agent', id: pcId },
      target: { type: 'host', id: pcId, label: hostname },
      client: resolvedClient,
      details: { previousDecommissionedBy: prevBy, previousDecommissionedAt: prevAt },
    }));
  }

  // ----- 6a1. Turn LogMeIn on: outcome reported by the agent -----
  // Agent 0.14.56+ sends top-level `logmeinEnable` on every check-in
  // after it has run the action once. Stored on the agent doc as
  // logmeinEnableResult and logged only when `at` is new. No email, no
  // webhook. Never breaks the check-in.
  if (payload && payload.logmeinEnable) {
    await recordLogmeinEnableResult(env, accessToken, ctx, {
      pcId,
      hostname,
      client: resolvedClient,
      existing,
      raw: payload.logmeinEnable,
      nowIso,
    });
  }

  // ----- 6a2. Agent version change: activity record + optional chat message -----
  // The update_applied activity entry is always written on a version
  // change (it is a record, no switch). The agent_updated webhook is
  // opt-in via settings/notifications.webhookAgentUpdated (default off)
  // and follows the same per-endpoint gates as the health alerts.
  // config.forceUpdate is still true on the check-in where a forced
  // update lands (section 8 clears it below), so it marks the change
  // as forced. Never allowed to break the check-in.
  try {
    const prevVer = existing?.fields?.agentVersion?.stringValue || null;
    const decision = decideAgentUpdate({
      firstSeen,
      prevVer,
      newVer: agentVersion,
      forced: config.forceUpdate === true,
      prefOn: webhookTypeOn(notifPrefs, 'agentUpdated'),
      webhookUrl: effectiveWebhookUrl,
      config,
      retired: isRetired,
      snoozed: isAlertsSnoozed(config),
    });
    if (decision.logActivity) {
      const ch = decision.change;
      ctx.waitUntil(logActivity(env, accessToken, {
        type: 'update_applied',
        actor: { type: 'agent', id: pcId },
        target: { type: 'host', id: pcId, label: hostname },
        client: resolvedClient,
        details: {
          from: ch.from,
          to: ch.to,
          direction: ch.direction,
          ...(ch.forced ? { forced: true } : {}),
        },
      }));
    }
    if (decision.sendWebhook) {
      const ch = decision.change;
      ctx.waitUntil(
        postWebhook(effectiveWebhookUrl, {
          event: 'agent_updated',
          pcId,
          hostname,
          client: resolvedClient,
          from: ch.from,
          to: ch.to,
          direction: ch.direction,
          forced: ch.forced === true,
          when: nowIso,
        }).catch((e) => console.error('Agent-updated webhook failed:', e))
      );
    }
  } catch (e) {
    console.error('Agent version change handling failed (non-fatal):', e);
  }

  // ----- 6b. First-time intake email + webhook -----
  // When this is the host's first check-in (no previous /agents/{pcId}
  // doc), notify the admin via whichever channels are configured. The
  // email is the comprehensive HTML report; the webhook gets a compact
  // structured payload so chat channels (Teams / Slack / Google Chat)
  // get the "new endpoint joined" ping at the same time the email lands.
  //
  // INTAKE EMAIL TIMING: deferred to the SECOND successful check-in,
  // not the first. Rationale: certain probes need a settle pass before
  // they return useful data on a freshly-installed agent --
  //   - Dell OMSA: first probe often returns empty if the controller
  //     hasn't fully responded yet
  //   - WSB: lastBackupResult might not be populated until 24h after
  //     the agent starts
  //   - Windows Updates: COM API enumeration is slow + timeout-prone
  //     on first run, fast on subsequent (cached) runs
  //   - Veeam: lastJob can lag the first probe by a cycle
  // Sending on first check-in produced "incomplete inventory" emails
  // missing the most-valuable sections. Waiting one cycle (typically
  // 24h since first check-in succeeded means next is 24h later)
  // produces a complete picture. The webhook ALSO defers so all
  // channels get the same complete payload.
  //
  // Tracking fields (top-level on agent doc):
  //   intakeFirstSeenAt -- iso of first check-in
  //   intakeEmailSent   -- true once the intake digest has been sent
  // On every check-in we check: !intakeEmailSent && intakeFirstSeenAt
  // is set && this is not the first check-in. If all true, send + mark.
  if (shouldSendIntake && config.enabled && !isRetired) {
    if (config.emailEnabled && env.RESEND_API_KEY && notifPrefs.intake) {
      ctx.waitUntil(
        sendIntakeEmail(env, {
          pcId,
          hostname,
          client: resolvedClient,
          agentVersion: agentVersion || 'unknown',
          when: nowIso,
          externalIp: newExternalIp,
          report,
        }).catch((e) => console.error('Intake email failed:', e))
      );
    }
    if (chatAlertAllowed(notifPrefs, config, effectiveWebhookUrl, 'intake')) {
      // Match the shape of the other event webhooks (event + pcId + hostname
      // + client + when + relevant extras). humanSummary() in postWebhook
      // turns event='host_onboarded' into a readable line for chat receivers.
      const sys = report?.system || {};
      const os = sys.os || {};
      ctx.waitUntil(
        postWebhook(effectiveWebhookUrl, {
          event: 'host_onboarded',
          pcId,
          hostname,
          client: resolvedClient,
          agentVersion: agentVersion || 'unknown',
          when: nowIso,
          externalIp: newExternalIp,
          manufacturer: sys.manufacturer || null,
          model: sys.model || null,
          // Omit serviceTag for VMs -- Win32_BIOS.SerialNumber on a Hyper-V
          // / VMware / etc. guest is a generated UUID-like string, not a
          // Dell-style service tag. Surfacing it in chat alerts is
          // misleading (and the dashboard already suppresses it for VMs
          // for the same reason). isVirtual === true =>  no field at all
          // in the payload, so the per-platform adapters skip the row.
          serviceTag: sys.isVirtual ? null : (sys.serviceTag || null),
          // Carry the virtual flag through too so adapters that want to
          // surface "VM" can do so explicitly.
          isVirtual: sys.isVirtual === true,
          hypervisor: sys.hypervisor || null,
          os: os.name || null,
        }).catch((e) => console.error('Intake webhook failed:', e))
      );
    }
  }

  // ----- 7. Notify on IP change (unless silenced by per-PC config) -----
  // ctx.waitUntil lets the worker return to the agent quickly while
  // notifications fire in the background. If the agent's HTTP timeout is
  // short, this matters; we still observe failures via wrangler tail.
  if (ipChanged && config.enabled && !isRetired) {
    if (config.emailEnabled && env.RESEND_API_KEY && notifPrefs.ipChange) {
      ctx.waitUntil(
        sendIpChangeEmail(env, {
          pcId,
          hostname,
          client: client || 'unknown',
          previousIp: previousExternalIp,
          newIp: newExternalIp,
          when: nowIso,
        }).catch((e) => console.error('Resend email failed:', e))
      );
    }
    // Default-on when a URL exists: null webhookEnabled (never set)
    // reads as "on" so a new master URL starts firing across the fleet
    // immediately. Silenced by webhookEnabled === false on the endpoint
    // or by this type's chat switch in Settings (chatAlertAllowed).
    if (chatAlertAllowed(notifPrefs, config, effectiveWebhookUrl, 'ipChange')) {
      ctx.waitUntil(
        postWebhook(effectiveWebhookUrl, {
          event: 'external_ip_changed',
          pcId,
          hostname,
          client: client || 'unknown',
          previousIp: previousExternalIp,
          newIp: newExternalIp,
          when: nowIso,
        }).catch((e) => console.error('Webhook POST failed:', e))
      );
    }
  }

  // ----- 7a. Notify on new OMSA storage warning -----
  // Fires once on the OK -> warn/bad transition. The omsaFirstWarnAt
  // computation above gives us transition detection for free:
  //   omsaIsNonOk && !omsaPrevWarnAt  =  fresh warning
  // Persistent warnings (omsaIsNonOk && omsaPrevWarnAt) don't re-fire.
  // Re-fires only after the warning clears (back to OK) and reappears.
  const omsaNewWarning = omsaIsNonOk && !omsaPrevWarnAt;
  const omsaCleared = !omsaIsNonOk && omsaPrevWarnAt;
  // Activity log fires only on fresh transitions (kept separate from
  // the 7-day email/webhook throttle so the audit feed doesn't get
  // cluttered with weekly-reminder entries).
  if (omsaNewWarning && config.enabled && config.monitorOmsa !== false && !isAlertsSnoozed(config) && !isEventSnoozed(config, 'omsa')) {
    const issues = extractOmsaIssues(omsaCurrent);
    ctx.waitUntil(logActivity(env, accessToken, {
      type: 'omsa_warning',
      actor: { type: 'agent', id: pcId },
      target: { type: 'host', id: pcId, label: hostname },
      client: resolvedClient,
      details: { rollup: omsaRollup, issues, omsaVersion: omsaCurrent?.version || null },
    }));
  }
  // Email/webhook fires on transition OR 7-day reminder while still bad.
  if (omsaShouldNotify && config.enabled && config.monitorOmsa !== false && !isAlertsSnoozed(config) && !isEventSnoozed(config, 'omsa')) {
    const issues = extractOmsaIssues(omsaCurrent);
    if (config.emailEnabled && env.RESEND_API_KEY && notifPrefs.omsaWarning) {
      ctx.waitUntil(
        sendOmsaWarningEmail(env, {
          pcId,
          hostname,
          client: resolvedClient,
          rollup: omsaRollup,
          version: omsaCurrent?.version || null,
          issues,
          when: nowIso,
        }).catch((e) => console.error('OMSA email failed:', e))
      );
    }
    // Default-on when a URL exists: null webhookEnabled (never set)
    // reads as "on" so a new master URL starts firing across the fleet
    // immediately. Silenced by webhookEnabled === false on the endpoint
    // or by this type's chat switch in Settings (chatAlertAllowed).
    if (chatAlertAllowed(notifPrefs, config, effectiveWebhookUrl, 'omsaWarning')) {
      ctx.waitUntil(
        postWebhook(effectiveWebhookUrl, {
          event: 'omsa_warning',
          pcId,
          hostname,
          client: resolvedClient,
          rollup: omsaRollup,
          omsaVersion: omsaCurrent?.version || null,
          issues,
          when: nowIso,
        }).catch((e) => console.error('Webhook POST failed:', e))
      );
    }
  }

  // ----- 7a2. Notify on new C: drive low capacity -----
  // Same OK->low transition pattern as OMSA: fires once when free%
  // drops below 10 (or free GB below 10), stays silent while still
  // low, can re-fire after a recovery + new drop. Critical (under 5%
  // or 5 GB) gets a different subject line + severity but uses the
  // same transition trigger -- we don't want to double-fire if a
  // host drops from 8% -> 4% in a single check-in.
  // Activity log on fresh transition only (audit feed stays clean).
  if (cDriveNewWarning && config.enabled && config.monitorDisk !== false && !isAlertsSnoozed(config) && !isEventSnoozed(config, 'disk') && !isRetired) {
    ctx.waitUntil(logActivity(env, accessToken, {
      type: 'disk_low',
      actor: { type: 'agent', id: pcId },
      target: { type: 'host', id: pcId, label: hostname },
      client: resolvedClient,
      details: {
        drive: 'C:',
        freeGB: cDriveFreeGB,
        freePct: cDriveFreePct,
        sizeGB: cDriveSizeGB,
        severity: cDriveIsCritical ? 'critical' : 'warning',
      },
    }));
  }
  // Email/webhook fires on transition OR 7-day reminder while still low.
  if (cDriveLowShouldNotify && config.enabled && config.monitorDisk !== false && !isAlertsSnoozed(config) && !isEventSnoozed(config, 'disk') && !isRetired) {
    if (config.emailEnabled && env.RESEND_API_KEY && notifPrefs.diskLow) {
      ctx.waitUntil(
        sendDiskLowEmail(env, {
          pcId,
          hostname,
          client: resolvedClient,
          drive: 'C:',
          freeGB: cDriveFreeGB,
          freePct: cDriveFreePct,
          sizeGB: cDriveSizeGB,
          severity: cDriveIsCritical ? 'critical' : 'warning',
          when: nowIso,
        }).catch((e) => console.error('Disk-low email failed:', e))
      );
    }
    if (chatAlertAllowed(notifPrefs, config, effectiveWebhookUrl, 'diskLow')) {
      ctx.waitUntil(
        postWebhook(effectiveWebhookUrl, {
          event: 'disk_low',
          pcId,
          hostname,
          client: resolvedClient,
          drive: 'C:',
          freeGB: cDriveFreeGB,
          freePct: cDriveFreePct,
          sizeGB: cDriveSizeGB,
          severity: cDriveIsCritical ? 'critical' : 'warning',
          when: nowIso,
        }).catch((e) => console.error('Webhook POST failed:', e))
      );
    }
  }

  // ----- 7a3. Notify on new aged primary backup disk -----
  // Same OK→aged transition pattern as OMSA. Fires once when the
  // primary target's first-backup age first crosses the configured
  // threshold (default 913 days / 2.5y, /settings/backupDiskAge). Stays
  // silent on subsequent check-ins while still aged. Auto-clears when
  // the operator swaps the disk (oldestBackup drops) or bumps the
  // threshold past current age, then re-arms.
  // Activity log on fresh transition only.
  if (backupDiskAgedNewWarning && config.enabled && config.monitorWsb !== false && !isAlertsSnoozed(config) && !isEventSnoozed(config, 'backupDiskAge') && !isRetired) {
    ctx.waitUntil(logActivity(env, accessToken, {
      type: 'backup_disk_aged',
      actor: { type: 'agent', id: pcId },
      target: { type: 'host', id: pcId, label: hostname },
      client: resolvedClient,
      details: {
        target: backupAgedFinding.target,
        ageDays: Math.floor(backupAgedFinding.ageDays),
        thresholdDays: backupAgedFinding.thresholdDays,
        oldestBackup: backupAgedFinding.oldestBackup,
        newestBackup: backupAgedFinding.newestBackup,
      },
    }));
  }
  // Email/webhook fires on transition OR 7-day reminder while still aged.
  if (backupDiskAgeShouldNotify && config.enabled && config.monitorWsb !== false && !isAlertsSnoozed(config) && !isEventSnoozed(config, 'backupDiskAge') && !isRetired) {
    const ageLabel = _fmtAgeDays(backupAgedFinding.ageDays);
    const thresholdLabel = _fmtAgeDays(backupAgedFinding.thresholdDays);
    if (config.emailEnabled && env.RESEND_API_KEY && notifPrefs.backupDiskAged) {
      ctx.waitUntil(
        sendBackupDiskAgedEmail(env, {
          pcId,
          hostname,
          client: resolvedClient,
          target: backupAgedFinding.target,
          ageDays: backupAgedFinding.ageDays,
          ageLabel,
          thresholdDays: backupAgedFinding.thresholdDays,
          thresholdLabel,
          oldestBackup: backupAgedFinding.oldestBackup,
          newestBackup: backupAgedFinding.newestBackup,
          when: nowIso,
        }).catch((e) => console.error('Backup-disk-aged email failed:', e))
      );
    }
    if (chatAlertAllowed(notifPrefs, config, effectiveWebhookUrl, 'backupDiskAged')) {
      ctx.waitUntil(
        postWebhook(effectiveWebhookUrl, {
          event: 'backup_disk_aged',
          pcId,
          hostname,
          client: resolvedClient,
          target: backupAgedFinding.target,
          ageDays: Math.floor(backupAgedFinding.ageDays),
          ageLabel,
          thresholdDays: backupAgedFinding.thresholdDays,
          thresholdLabel,
          oldestBackup: backupAgedFinding.oldestBackup,
          newestBackup: backupAgedFinding.newestBackup,
          when: nowIso,
        }).catch((e) => console.error('Webhook POST failed:', e))
      );
    }
  }

  // ----- 7b. Notify on new WSB backup failure -----
  // Activity log fires on every new failed attempt (audit feed shows
  // each occurrence). Email/webhook fires on first failure transition
  // AND at most once per 7 days while still failing -- so a host that
  // fails nightly doesn't flood the inbox.
  if (wsbNewFailure && config.enabled && config.monitorWsb !== false && !isAlertsSnoozed(config) && !isEventSnoozed(config, 'wsb') && !isRetired) {
    const lastSuccess = wsbCurrent?.lastSuccessfulBackup || null;
    const daysSinceSuccess = lastSuccess
      ? Math.floor((Date.now() - new Date(lastSuccess).getTime()) / 86400000)
      : null;

    ctx.waitUntil(logActivity(env, accessToken, {
      type: 'wsb_failure',
      actor: { type: 'agent', id: pcId },
      target: { type: 'host', id: pcId, label: hostname },
      client: resolvedClient,
      details: {
        result: wsbCurrentResult,
        attemptedAt: wsbCurrentTime,
        lastSuccess,
        daysSinceSuccess,
        detail: wsbCurrent?.detail || null,
      },
    }));
  }
  if (wsbShouldNotify && config.enabled && config.monitorWsb !== false && !isAlertsSnoozed(config) && !isEventSnoozed(config, 'wsb') && !isRetired) {
    const lastSuccess = wsbCurrent?.lastSuccessfulBackup || null;
    const daysSinceSuccess = lastSuccess
      ? Math.floor((Date.now() - new Date(lastSuccess).getTime()) / 86400000)
      : null;

    if (config.emailEnabled && env.RESEND_API_KEY && notifPrefs.backupFailure) {
      ctx.waitUntil(
        sendBackupFailureEmail(env, {
          pcId,
          hostname,
          client: resolvedClient,
          tool: 'Windows Server Backup',
          result: wsbCurrentResult,
          detail: wsbCurrent?.detail || null,
          attemptedAt: wsbCurrentTime,
          lastSuccess,
          daysSinceSuccess,
          when: nowIso,
          // All failed attempts that accumulated during the throttle
          // window (including the current one). Email template uses
          // this to show "N failures since <date>" with a per-attempt
          // table. Always non-empty here because wsbShouldNotify
          // implies wsbCurrentlyFailing.
          allFailures: wsbDigestFailures,
        }).catch((e) => console.error('WSB failure email failed:', e))
      );
    }
    // Default-on when a URL exists: null webhookEnabled (never set)
    // reads as "on" so a new master URL starts firing across the fleet
    // immediately. Silenced by webhookEnabled === false on the endpoint
    // or by this type's chat switch in Settings (chatAlertAllowed).
    if (chatAlertAllowed(notifPrefs, config, effectiveWebhookUrl, 'backupFailure')) {
      ctx.waitUntil(
        postWebhook(effectiveWebhookUrl, {
          event: 'wsb_backup_failed',
          pcId,
          hostname,
          client: resolvedClient,
          tool: 'Windows Server Backup',
          result: wsbCurrentResult,
          detail: wsbCurrent?.detail || null,
          attemptedAt: wsbCurrentTime,
          lastSuccess,
          daysSinceSuccess,
          when: nowIso,
        }).catch((e) => console.error('Webhook POST failed:', e))
      );
    }
  }

  // ----- 7c. Hyper-V checkpoint files found (worker 0.6.0) -----
  // Fires when a flagged .avhdx path appears that was not flagged at the
  // last check-in, then at most every 7 days while any remain. Same
  // per-endpoint gates as the WSB alert (enabled, monitor flag, host
  // snooze, per-event snooze 'hyperv', retired). Read-only: Watchtower
  // reports the files, it never merges or deletes them.
  const hypervGatesOpen = config.enabled && config.monitorHyperv !== false
    && !isAlertsSnoozed(config) && !isEventSnoozed(config, 'hyperv') && !isRetired;
  if (hypervDecision.logFound && hypervGatesOpen) {
    const msg = buildHypervAvhdxMessage(hypervCurrent, hypervDecision.flagged);
    ctx.waitUntil(logActivity(env, accessToken, {
      type: 'hyperv_avhdx_found',
      actor: { type: 'agent', id: pcId },
      target: { type: 'host', id: pcId, label: hostname },
      client: resolvedClient,
      details: {
        fileCount: msg.fileCount,
        totalBytes: msg.totalBytes,
        running: msg.running.slice(0, 10),
        newPaths: hypervDecision.newPaths.slice(0, 20),
      },
    }));
  }
  if (hypervDecision.logCleared) {
    ctx.waitUntil(logActivity(env, accessToken, {
      type: 'hyperv_avhdx_cleared',
      actor: { type: 'agent', id: pcId },
      target: { type: 'host', id: pcId, label: hostname },
      client: resolvedClient,
      // reason (worker 0.7.1): 'not_running' = the files are still on
      // the host but no VM using them is running; 'files_gone' = the
      // files from the last alert are no longer listed.
      details: {
        previousCount: hypervPrevPaths.length,
        reason: hypervDecision.clearedReason,
        stillListed: hypervDecision.stillListed,
        listedCount: hypervDecision.listedCount,
      },
    }));
  }
  if (hypervDecision.notify && hypervGatesOpen) {
    const msg = buildHypervAvhdxMessage(hypervCurrent, hypervDecision.flagged);
    const hvPayload = {
      event: 'hyperv_avhdx_found',
      pcId,
      hostname,
      client: resolvedClient,
      reminder: hypervDecision.reminder,
      fileCount: msg.fileCount,
      totalBytes: msg.totalBytes,
      running: msg.running,
      lines: msg.lines,
      when: nowIso,
    };
    if (config.emailEnabled && env.RESEND_API_KEY && notifPrefs.emailHypervAvhdx === true) {
      ctx.waitUntil(
        sendHypervAvhdxEmail(env, { ...hvPayload, groups: msg.groups })
          .catch((e) => console.error('Hyper-V checkpoint email failed:', e))
      );
    }
    if (chatAlertAllowed(notifPrefs, config, effectiveWebhookUrl, 'hypervAvhdx')) {
      ctx.waitUntil(
        postWebhook(effectiveWebhookUrl, hvPayload).catch((e) => console.error('Webhook POST failed:', e))
      );
    }
  }

  // ----- 7d. WSB completed with warnings (worker 0.6.0) -----
  // Once per job, only for a job whose result is Success (a failed job
  // already goes through 7b), so one job never gets both alerts.
  if (wsbWarnDecision.fire && config.enabled && config.monitorWsb !== false && !isAlertsSnoozed(config) && !isEventSnoozed(config, 'wsb') && !isRetired) {
    const issues = Array.isArray(wsbCurrent?.lastJobIssues) ? wsbCurrent.lastJobIssues : [];
    let reasons = wsbIssueReasons(issues);
    if (!reasons.length) {
      reasons = [wsbCurrent?.detail || 'Windows Server Backup reported skipped or inconsistent components'];
    }
    const hvFlagged = hypervDecision.usable ? hypervDecision.flagged : flaggedAvhdx(hypervCurrent);
    let avhdxLine = null;
    if (hvFlagged.length) {
      const paths = hvFlagged.map((f) => f.path);
      avhdxLine = `This host also has ${paths.length} Hyper-V checkpoint file${paths.length === 1 ? '' : 's'} older than a day on running virtual machines: ${paths.slice(0, 10).join('; ')}${paths.length > 10 ? `; and ${paths.length - 10} more` : ''}`;
    }
    const components = wsbWarningComponents(issues);
    ctx.waitUntil(logActivity(env, accessToken, {
      type: 'wsb_warnings',
      actor: { type: 'agent', id: pcId },
      target: { type: 'host', id: pcId, label: hostname },
      client: resolvedClient,
      details: { attemptedAt: wsbWarnDecision.jobAt, components, reasons, avhdxCount: hvFlagged.length },
    }));
    const warnPayload = {
      event: 'wsb_backup_warnings',
      pcId,
      hostname,
      client: resolvedClient,
      tool: 'Windows Server Backup',
      attemptedAt: wsbWarnDecision.jobAt,
      components,
      reasons,
      avhdxLine,
      when: nowIso,
    };
    if (config.emailEnabled && env.RESEND_API_KEY && notifPrefs.emailWsbWarnings === true) {
      ctx.waitUntil(
        sendWsbWarningsEmail(env, warnPayload).catch((e) => console.error('WSB warnings email failed:', e))
      );
    }
    if (chatAlertAllowed(notifPrefs, config, effectiveWebhookUrl, 'wsbWarnings')) {
      ctx.waitUntil(
        postWebhook(effectiveWebhookUrl, warnPayload).catch((e) => console.error('Webhook POST failed:', e))
      );
    }
  }

  // ----- 8. Self-clear forceUpdate once the agent has caught up -----
  // The /force-update admin endpoint writes config.forceUpdate=true.
  // Agent's checkin.py then runs the updater regardless of autoUpdate.
  // Once the agent's reported agentVersion matches the latest available
  // (i.e. the update landed), the flag is no longer needed -- clear it
  // so a subsequent toggle of autoUpdate doesn't accidentally re-trigger
  // on every check-in. Best-effort: failure here doesn't break the
  // check-in path.
  if (config.forceUpdate) {
    try {
      // Fetch latest-version quickly to compare. If we can't determine
      // latest, leave the flag (will retry next time).
      const latest = await fetchLatestFromGitHub(undefined, env).catch(() => null);
      if (latest && latest.version && (agentVersion || '').trim() === latest.version) {
        await firestoreSetDoc(env, accessToken, `agents/${pcId}/config/current`, {
          forceUpdate: false,
          forceUpdateClearedAt: nowIso,
        }, /* partial */ true);
        ctx.waitUntil(logActivity(env, accessToken, {
          type: 'force_update_applied',
          actor: { type: 'agent', id: pcId },
          target: { type: 'host', id: pcId, label: hostname },
          client: resolvedClient,
          details: { version: latest.version },
        }));
      }
    } catch (e) {
      console.error('forceUpdate self-clear failed (non-fatal):', e);
    }
  }

  // ----- 8b. Turn LogMeIn on: deliver a pending request exactly once -----
  // Clear first, deliver only if the clear stuck. A flag that never
  // cleared would re-enable LogMeIn on every check-in, even after
  // someone turned it off on purpose. Too-old agent: leave it pending.
  const deliverEnableLogmein = await claimLogmeinEnable(
    env, accessToken, pcId, config, agentVersion, nowIso
  );

  // ----- 8c. Endpoint event log (agent 0.14.57+) -----
  // Same code path as POST /events. The agent drops acknowledged ids
  // from its queue using the `events` block of this response.
  let eventsAck = null;
  const hardwareSink = [];
  if (Array.isArray(payload.events) && payload.events.length) {
    eventsAck = await processEndpointEvents(env, accessToken, ctx, {
      pcId,
      hostname,
      client: resolvedClient,
      rawEvents: payload.events,
      alertContext: async () => ({
        config,
        notifPrefs,
        webhookUrl: effectiveWebhookUrl,
        retired: isRetired,
      }),
      hardwareSink,
    });
  }

  // ----- 8d. Dell hardware health (worker 0.7.0, agent 0.14.59) -----
  // Component state from report.omsa.hardware plus the hardware log
  // events stored just above, in one pass so a log event and a state
  // change for the same part make one activity entry.
  await processHardwareAlerts(env, accessToken, ctx, {
    pcId,
    hostname,
    client: resolvedClient,
    existing,
    hardware: report?.omsa?.installed === true ? report.omsa.hardware : null,
    events: hardwareSink,
    config,
    notifPrefs,
    webhookUrl: effectiveWebhookUrl,
    nowMs,
  });

  // ----- 9. Return config + uninstall flag to the agent -----
  // Resolve webhookEnabled tristate to the effective boolean the agent
  // would see, so state.json / tray reflect runtime behavior rather
  // than the stored opt-in state. null → effective from URL presence.
  const effectiveWebhookEnabled = config.webhookEnabled === false
    ? false
    : Boolean(effectiveWebhookUrl);
  return jsonResponse({
    ok: true,
    config: {
      enabled: config.enabled,
      emailEnabled: config.emailEnabled,
      webhookEnabled: effectiveWebhookEnabled,
      webhookUrl: config.webhookUrl || null,
      autoUpdate: config.autoUpdate,
      // Forwarded to the agent. checkin.py treats this as "run the
      // updater right now even if autoUpdate is off" -- one-shot push.
      forceUpdate: config.forceUpdate,
      // One-shot "Turn LogMeIn on" (agent 0.14.56+). True on exactly one
      // response per admin request; see section 8b.
      enableLogmein: deliverEnableLogmein,
      // Per-client help desk URL resolved at section 4a. Null when
      // the client doesn't have one set. checkin.py writes this into
      // state.json; the tray reads it on menu open.
      helpDeskUrl: resolvedHelpDeskUrl,
      // Lifecycle + cadence override. Three states:
      //   - retired: sleep 14 days (slow follow-up)
      //   - intake pending (firstSeen=true, intake email queued for
      //     2nd check-in): sleep 5 min so the email fires quickly
      //   - normal: omit checkInIntervalSec, agent uses its built-in
      //     24h default
      lifecycle: isRetired ? 'retired' : 'active',
      ...(isRetired
        ? { checkInIntervalSec: RETIRED_CHECKIN_INTERVAL_SEC }
        : firstSeen
          ? { checkInIntervalSec: INTAKE_FOLLOWUP_INTERVAL_SEC }
          : {}),
    },
    uninstall: uninstallDecision.uninstall,
    ...(eventsAck ? { events: eventsAck } : {}),
  }, 200);
}

// ─────────────────────────────────────────────────────────────────────
// Install-token validation
// ─────────────────────────────────────────────────────────────────────
// Two paths:
//
//   1. Legacy: env.WATCHTOWER_INSTALL_TOKEN (one shared secret across all
//      agents). Kept for backward compat with agents that were built before
//      per-client tokens existed — and as an emergency backdoor that an
//      admin can always set if Firestore is unreachable. Should be empty in
//      steady-state production.
//
//   2. Per-client: SHA-256 the presented token, look up the resulting hash
//      as a doc id in /install_tokens. The doc carries the bound clientId
//      + clientName + a revoked flag.
//
// Returns either { ok: true, client, clientId, legacy } on success
// or       { ok: false, reason } on failure.
//
// We don't differentiate "unknown" vs "revoked" in the response to the
// agent (security: don't give attackers signal about which tokens exist).
async function validateToken(presented, env, accessToken) {
  // Legacy path — short-circuit. Only enabled if the env var is actually set.
  if (env.WATCHTOWER_INSTALL_TOKEN && presented === env.WATCHTOWER_INSTALL_TOKEN) {
    return { ok: true, legacy: true, client: null, clientId: null };
  }

  // Per-client path: hash and look up. Hash uses the raw bytes of the token
  // so different presented strings (e.g. with stray whitespace) won't match
  // — the dashboard generates clean base64 tokens and Firestore preserves
  // them exactly, so as long as the agent's installer also got a clean copy
  // (the .iss bakes it in at build time), they'll match.
  let hash;
  try {
    hash = await sha256Hex(presented);
  } catch (e) {
    return { ok: false, reason: 'token-hash-failed' };
  }

  const doc = await firestoreGetDoc(env, accessToken, `install_tokens/${hash}`);
  if (!doc || !doc.fields) {
    return { ok: false, reason: 'unknown' };
  }
  if (doc.fields.revoked?.booleanValue === true) {
    return { ok: false, reason: 'unknown' }; // intentionally vague
  }
  return {
    ok: true,
    legacy: false,
    client: doc.fields.clientName?.stringValue || null,
    clientId: doc.fields.clientId?.stringValue || null,
  };
}

function pickPrimaryInternalIp(nics) {
  if (!Array.isArray(nics)) return null;
  // "usable" = a routable IP we'd trust to show as the host's internal
  // address. Skips 0.0.0.0 (uninitialized), 127.0.0.1 (loopback), and
  // 169.254.* (link-local; DHCP failed). The last-resort 5th pass
  // below DROPS the link-local exclusion so we surface something
  // rather than showing "-" -- a 169.254 address is at least a sign
  // the NIC is up + has DHCP enabled, useful for triage.
  const usable = (ip) => ip && ip !== '0.0.0.0' && ip !== '127.0.0.1' && !ip.startsWith('169.254.');
  const anyIp = (ip) => ip && ip !== '0.0.0.0' && ip !== '127.0.0.1';
  // Hyper-V Default Switch + Internal Switches sit in 172.16.0.0/12.
  // They have IPs + DHCP but no useful default gateway, and the operator
  // doesn't RDP to them. De-prioritize so we don't surface 172.x.x.x
  // when a real LAN IP exists on another NIC.
  const isHyperVInternal = (ip) => /^172\.(1[6-9]|2\d|3[01])\./.test(ip);
  // Hyper-V vEthernet interface descriptions Windows assigns by default.
  const isVEthernetName = (n) => /vEthernet|Hyper-V Virtual/i.test(n || '');

  // Pass 1: NIC with a default gateway AND a non-Hyper-V-Internal IP.
  // This is the strongest signal -- the LAN-routed interface.
  for (const nic of nics) {
    if (!Array.isArray(nic.gateways) || !nic.gateways.length) continue;
    if (!Array.isArray(nic.ipv4)) continue;
    const ip = nic.ipv4.find(addr => usable(addr) && !isHyperVInternal(addr));
    if (ip) return ip;
  }
  // Pass 2: any NIC with a default gateway (even if 172.x.x.x).
  // A real LAN configured in the 172.16/12 range is rare but possible.
  for (const nic of nics) {
    if (!Array.isArray(nic.gateways) || !nic.gateways.length) continue;
    if (!Array.isArray(nic.ipv4)) continue;
    const ip = nic.ipv4.find(usable);
    if (ip) return ip;
  }
  // Pass 3: any non-Hyper-V-internal, non-vEthernet IPv4 on any NIC.
  for (const nic of nics) {
    if (isVEthernetName(nic.name) || isVEthernetName(nic.description)) continue;
    if (!Array.isArray(nic.ipv4)) continue;
    const ip = nic.ipv4.find(addr => usable(addr) && !isHyperVInternal(addr));
    if (ip) return ip;
  }
  // Pass 4: any usable IPv4 anywhere. Better to show a 172.x.x.x
  // management IP than a dash.
  for (const nic of nics) {
    if (!Array.isArray(nic.ipv4)) continue;
    const ip = nic.ipv4.find(usable);
    if (ip) return ip;
  }
  // Pass 5: last resort -- accept link-local (169.254.*) too.
  // A host whose DHCP failed still has an internal "address" we can
  // surface for triage, and operators looking at the table can
  // immediately tell what's wrong.
  for (const nic of nics) {
    if (!Array.isArray(nic.ipv4)) continue;
    const ip = nic.ipv4.find(anyIp);
    if (ip) return ip;
  }
  return null;
}

async function sha256Hex(s) {
  const data = new TextEncoder().encode(s);
  const buf = await crypto.subtle.digest('SHA-256', data);
  const bytes = new Uint8Array(buf);
  let hex = '';
  for (let i = 0; i < bytes.length; i++) {
    hex += bytes[i].toString(16).padStart(2, '0');
  }
  return hex;
}

// ─────────────────────────────────────────────────────────────────────
// Config doc reader — translates Firestore typed values into plain JS
// with sensible defaults when the config doc doesn't exist yet.
// ─────────────────────────────────────────────────────────────────────
function readConfig(doc) {
  // Defaults: everything on, no webhook, no uninstall.
  // webhookEnabled is *tristate* (true / false / null) -- null means
  // "never explicitly set by the admin." The firing site interprets null
  // as "on iff an effective webhook URL exists" (master or per-host),
  // so a brand-new client that gets the master URL added under Settings
  // starts firing webhooks across every existing host without anyone
  // having to flip a switch. Explicit `false` is still the way to
  // silence webhooks on a single host.
  const defaults = {
    enabled: true,
    emailEnabled: true,
    webhookEnabled: null,
    webhookUrl: null,
    uninstall: false,
    autoUpdate: true,  // default ON (v0.14.143+) -- treat undefined as enabled, only explicit `false` disables
    forceUpdate: false, // one-shot push, self-clears after success
    enableLogmein: false, // one-shot "Turn LogMeIn on", cleared when delivered
    clientIdOverride: null,
    // Per-subsystem monitoring flags. Default true so existing hosts
    // keep firing alerts as before. Admin toggles them off from the
    // dashboard ("Stop monitoring WSB on this host" etc.) when a
    // subsystem isn't applicable -- e.g. a VM that never had WSB, an
    // Optiplex desktop with no Dell PERC for OMSA to report on. When
    // false the dashboard suppresses that subsystem's badge in the
    // row AND the worker skips its email/webhook fires.
    monitorWsb: true,
    monitorOmsa: true,
    monitorDisk: true,
    // Hyper-V checkpoint-file alert (worker 0.6.0). Same meaning as the
    // flags above; the dashboard can write monitorHyperv=false.
    monitorHyperv: true,
    // Snooze-all timestamp. When set + in the future, all email +
    // webhook fires for this host are skipped regardless of which
    // subsystem triggered. Lets the operator silence a host that's
    // mid-maintenance without losing the underlying signal (the
    // dashboard still shows status). null / past = not snoozed.
    alertsSnoozeUntil: null,
    // Lifecycle state: "active" (default) | "retired".
    //   active   - daily check-ins, all alerts, all freshness checks
    //   retired  - check-in every 14 days, suppress most alerts (keep
    //              critical hardware = OMSA controller failure), keep
    //              the row fully visible with a grey RETIRED chip,
    //              exempt from the stale-data divergence warning.
    // Set via the drawer's Config dropdown. Distinct from
    // `decommissioned` (which removes the host from the active view).
    lifecycle: 'active',
    // Per-event snoozes -- like alertsSnoozeUntil but scoped to a
    // single event kind so the operator can mute only the OMSA
    // chatter while still hearing about WSB failures. Drawer's
    // Notes panel writes here when the operator picks "Snooze
    // related-event alerts for N days" alongside a comment.
    //
    // Shape:
    //   eventSnoozes: {
    //     omsa: { until, by, reason },
    //     wsb:  { until, by, reason },
    //     disk: { until, by, reason },
    //     backupDiskAge: { until, by, reason },
    //   }
    // Any key may be missing; missing or past `until` = not snoozed.
    eventSnoozes: {},
  };
  if (!doc || !doc.fields) return defaults;
  return {
    enabled: fieldBool(doc.fields.enabled, defaults.enabled),
    emailEnabled: fieldBool(doc.fields.emailEnabled, defaults.emailEnabled),
    webhookEnabled: fieldBoolTristate(doc.fields.webhookEnabled),
    webhookUrl: doc.fields.webhookUrl?.stringValue || null,
    uninstall: fieldBool(doc.fields.uninstall, defaults.uninstall),
    autoUpdate: fieldBool(doc.fields.autoUpdate, defaults.autoUpdate),
    forceUpdate: fieldBool(doc.fields.forceUpdate, defaults.forceUpdate),
    enableLogmein: fieldBool(doc.fields.enableLogmein, defaults.enableLogmein),
    clientIdOverride: doc.fields.clientIdOverride?.stringValue || null,
    monitorWsb: fieldBool(doc.fields.monitorWsb, defaults.monitorWsb),
    monitorOmsa: fieldBool(doc.fields.monitorOmsa, defaults.monitorOmsa),
    monitorDisk: fieldBool(doc.fields.monitorDisk, defaults.monitorDisk),
    monitorHyperv: fieldBool(doc.fields.monitorHyperv, defaults.monitorHyperv),
    // fsTimeString: the dashboard writes a string, but accept a timestamp too.
    alertsSnoozeUntil: fsTimeString(doc.fields.alertsSnoozeUntil),
    lifecycle: doc.fields.lifecycle?.stringValue === 'retired' ? 'retired' : 'active',
    eventSnoozes: (() => {
      // Parse the eventSnoozes map from Firestore's verbose mapValue
      // representation back into a plain JS object the notify branches
      // can index. Missing field / no snoozes = empty object.
      const m = doc.fields.eventSnoozes?.mapValue?.fields || {};
      const out = {};
      for (const [kind, v] of Object.entries(m)) {
        const inner = v?.mapValue?.fields || {};
        out[kind] = {
          // fsTimeString: the dashboard writes a string, but accept a
          // timestamp too (worker 0.6.0; before, a timestampValue here
          // read as "not snoozed").
          until:  fsTimeString(inner.until),
          by:     inner.by?.stringValue || null,
          reason: inner.reason?.stringValue || null,
        };
      }
      return out;
    })(),
  };
}

// Returns true if the host is in an active snooze window (admin
// clicked "Mute 24h" / "Mute 7d" on a badge). Past-date or unset
// alertsSnoozeUntil reads as not snoozed. Centralizes the parse +
// comparison so each firing site stays one-liner readable.
function isAlertsSnoozed(config) {
  if (!config?.alertsSnoozeUntil) return false;
  const until = Date.parse(config.alertsSnoozeUntil);
  if (!isFinite(until)) return false;
  return until > Date.now();
}

// Per-event snooze check. eventKind is one of: 'omsa' | 'wsb' | 'disk'
// | 'backupDiskAge'. Returns true when the operator added a Notes
// entry with an explicit "snooze related-event alerts" duration that
// hasn't expired yet. Stacks WITH isAlertsSnoozed (either being true
// suppresses the notification) -- a host-wide snooze covers everything,
// a per-event snooze covers just that one signal so other categories
// still alert. Missing key / past `until` = not snoozed.
function isEventSnoozed(config, eventKind) {
  const s = config?.eventSnoozes?.[eventKind];
  if (!s?.until) return false;
  const until = Date.parse(s.until);
  if (!isFinite(until)) return false;
  return until > Date.now();
}

// Like fieldBool but returns null when the field doesn't exist at all.
// Used by webhookEnabled so the firing site can distinguish "admin
// explicitly opted out" (false) from "admin never touched it" (null).
function fieldBoolTristate(field) {
  if (!field) return null;
  if ('booleanValue' in field) return field.booleanValue;
  return null;
}

function fieldBool(field, fallback) {
  if (!field) return fallback;
  if ('booleanValue' in field) return field.booleanValue;
  return fallback;
}

// ─────────────────────────────────────────────────────────────────────
// Branded email template helpers (Variant B "Hero Card" design)
// ─────────────────────────────────────────────────────────────────────
//
// All six Resend emails share the same chrome -- teal-gradient hero
// with the Watchtower mark + Umbrella Automation eyebrow + a WHITE
// pill chip with the client name, then a colored severity band, then
// the per-email body, then a CTA button linking back to the dashboard.
// Centralising the shell means a typography/color tweak lands in one
// place, not six. See watchtower/notification-previews.html for the
// reference renderings.
//
// Helpers are intentionally inline-styled and table-heavy so Outlook /
// Gmail / Apple Mail render them consistently without external CSS.

const DASHBOARD_BASE = 'https://watchtower.umbrellaautomation.com/';

// Watchtower mark used in every email hero. Inline SVG works in browser
// previews but Outlook / Gmail / Apple Mail strip or ignore it. Switched
// to a hosted PNG <img> -- the same icon-192.png served from GitHub
// Pages that the dashboard + Google Chat card already use. Width/height
// attributes are required for Outlook (which otherwise renders the img
// at natural 192x192). Alt text shows when remote images are blocked
// before the user clicks "show images".
const TOWER_ICON_PNG = 'https://frank-umbrella.github.io/work/watchtower/icon-192.png';
// Lucide triangle-alert as a PNG (mail clients strip inline SVG). Drawn at
// 14px in #b91c1c; the file is 56px for sharp screens.
const MAIL_ICON_WARN = '<img src="https://frank-umbrella.github.io/work/watchtower/mail-icons/triangle-alert.png" width="14" height="14" alt="" style="display:inline-block;vertical-align:-2px;border:0;">';
const TOWER_ICON_IMG = `<img src="${TOWER_ICON_PNG}" width="42" height="42" alt="Watchtower" style="display:block;border-radius:8px;">`;

const SEVERITY_PALETTE = {
  info:     { bg: '#e6f4f4', text: '#074a4a', border: '#d0e8e8', dot: '#0a6b6b' },
  // warn = advisory amber. Reads as "plan a response," not "outage in
  // progress." Currently used by backup_disk_aged. The dashboard's
  // alert chip + favicon also map this tier to amber.
  warn:     { bg: '#fef3c7', text: '#78350f', border: '#fcd34d', dot: '#d97706' },
  critical: { bg: '#fee2e2', text: '#7f1d1d', border: '#fca5a5', dot: '#b91c1c' },
  neutral:  { bg: '#f3f4f6', text: '#475063', border: '#e3e6ec', dot: '#6b7280' },
};

function dashboardUrl(pcId) {
  return pcId ? `${DASHBOARD_BASE}?pc=${encodeURIComponent(pcId)}` : DASHBOARD_BASE;
}

// Deep-link straight to a specific event card in the host's drawer.
// Dashboard reads ?pc + ?event from the URL on load and auto-opens the
// drawer, switches to the Events tab, and scrolls to / highlights the
// matching event card so the operator can comment or snooze with one
// click. Used by every alert email's per-event CTA.
//   eventKind: 'omsa' | 'wsb' | 'disk' | 'backupDiskAge'
function eventCardUrl(pcId, eventKind) {
  if (!pcId) return DASHBOARD_BASE;
  const base = `${DASHBOARD_BASE}?pc=${encodeURIComponent(pcId)}&tab=events`;
  return eventKind ? `${base}&event=${encodeURIComponent(eventKind)}` : base;
}

// Friendly label for the event kind that shows in emails and in the
// snooze-warning callout. Mirrors the dashboard's per-event card label
// so an operator reading the email recognizes the same name they see
// in the UI.
const EVENT_KIND_LABEL = {
  omsa:          'Dell OMSA storage',
  wsb:           'WSB backup',
  disk:          'C: drive low',
  backupDiskAge: 'WSB backup disk age',
  hyperv:        'Hyper-V checkpoint files',
  hardware:      'Dell hardware',
};

// Wrap an email's body content with the standard branded chrome.
//   client       -- client name (renders in the white pill chip)
//   hostname     -- host display name (renders in the hero subtitle)
//   headline     -- main H1, e.g. "Backup Failed"
//   subtitleHtml -- pre-rendered HTML for the subtitle line; if omitted
//                   defaults to "on <b>HOSTNAME</b>". Lets callers add
//                   severity-tinted context like "5 days since last success".
//   severity     -- "info" | "critical" | "neutral" (drives the band color)
//   bandText     -- short label in the severity band
//   bodyHtml     -- per-email body content (rendered before the CTA)
//   pcId         -- used to deep-link the "Open host in dashboard" CTA
function renderEmailShell({ client, hostname, headline, subtitleHtml, severity, bandText, bodyHtml, pcId, eventKind }) {
  const pal = SEVERITY_PALETTE[severity] || SEVERITY_PALETTE.info;
  const dashUrl = dashboardUrl(pcId);
  const evtUrl  = eventKind ? eventCardUrl(pcId, eventKind) : null;
  const evtLabel = eventKind ? (EVENT_KIND_LABEL[eventKind] || eventKind) : null;
  const clientLabel = client && client.trim() ? client : 'Unassigned';
  const subtitle = subtitleHtml || `on <b style="color:#ffffff;">${escapeHtml(hostname || '?')}</b>`;
  return `
    <div style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;max-width:640px;margin:0 auto;background:#ffffff;border-radius:14px;overflow:hidden;box-shadow:0 2px 12px rgba(20,25,40,0.06);">
      <!-- Hero -->
      <div style="background:linear-gradient(135deg,#0a6b6b 0%,#074a4a 100%);padding:24px 30px;color:#ffffff;">
        <table cellpadding="0" cellspacing="0" border="0" width="100%"><tr>
          <td width="50" style="vertical-align:middle;">${TOWER_ICON_IMG}</td>
          <td style="vertical-align:middle;padding-left:14px;">
            <div style="font-size:11px;color:#5af4e3;text-transform:uppercase;letter-spacing:0.1em;font-weight:600;">Umbrella Automation &middot; Watchtower</div>
          </td>
          <td align="right" style="vertical-align:middle;">
            <span style="display:inline-block;padding:7px 16px;background:#ffffff;color:#0a6b6b;border-radius:999px;font-size:12.5px;font-weight:700;letter-spacing:0.05em;text-transform:uppercase;white-space:nowrap;box-shadow:0 2px 8px rgba(0,0,0,0.18);">${escapeHtml(clientLabel)}</span>
          </td>
        </tr></table>
        <div style="font-size:26px;color:#ffffff;font-weight:700;line-height:1.2;margin-top:18px;letter-spacing:-0.01em;">${escapeHtml(headline)}</div>
        <div style="font-size:14px;color:rgba(255,255,255,0.78);margin-top:5px;">${subtitle}</div>
      </div>
      <!-- Severity band -->
      <div style="background:${pal.bg};color:${pal.text};padding:9px 30px;font-size:12px;font-weight:600;text-transform:uppercase;letter-spacing:0.06em;border-bottom:1px solid ${pal.border};">
        <span style="display:inline-block;width:8px;height:8px;background:${pal.dot};border-radius:50%;margin-right:8px;vertical-align:middle;"></span>${escapeHtml(bandText || '')}
      </div>
      <!-- Body -->
      <div style="padding:24px 30px;">
        ${bodyHtml}
        <a href="${dashUrl}" style="display:block;text-align:center;background:#0a6b6b;color:#ffffff;text-decoration:none;padding:14px 22px;border-radius:10px;font-weight:700;font-size:14.5px;box-shadow:0 2px 4px rgba(10,107,107,0.25);margin-top:20px;">Open host in dashboard &rarr;</a>
        ${evtUrl ? `
        <!-- Per-event CTA + snooze-scope callout. The link deep-links
             straight to the event card in the Events tab so the
             operator can comment + snooze without manually navigating.
             The callout below makes clear that any snooze applied is
             shared across every MSP admin -- this is intentional
             (one source of truth for triage decisions) but worth
             stating in plain language so nobody is surprised. -->
        <a href="${evtUrl}" style="display:block;text-align:center;background:#ffffff;color:#0a6b6b;text-decoration:none;padding:12px 20px;border:1.5px solid #0a6b6b;border-radius:10px;font-weight:600;font-size:13.5px;margin-top:10px;">Comment or snooze this ${escapeHtml(evtLabel)} event &rarr;</a>
        <div style="margin-top:14px;padding:11px 14px;background:#fef3c7;border:1px solid #fcd34d;border-radius:8px;color:#78350f;font-size:12px;line-height:1.55;">
          <b>Heads up:</b> Notes and snoozes you apply here are <b>shared across every signed-in Umbrella Automation admin</b>. A snooze you set silences this event's email + webhook fires for the whole team until the duration expires, and any note you add is visible to anyone else who opens this host. The dashboard badges keep showing the host's actual state regardless, so nothing is hidden -- only the recurring notifications are paused.
        </div>` : ''}
      </div>
      <!-- Footer -->
      <div style="background:#fafbfc;padding:16px 30px;border-top:1px solid #e3e6ec;">
        <table cellpadding="0" cellspacing="0" border="0" width="100%"><tr>
          <td style="font-size:11.5px;color:#8892a4;"><b style="color:#475063;">Watchtower</b> &middot; Umbrella Automation</td>
          <!-- "Manage alerts" deep-links to the host's drawer where the
               operator can mute the WSB/OMSA/disk subsystem badges or
               apply a snooze. Previously labeled "Silence this host"
               which implied the link itself muted alerts; actually it
               just opens the dashboard. Honest label now -- behavior
               unchanged. A true one-click silence would require a
               signed URL + worker endpoint (deferred). -->
          <td align="right" style="font-size:11.5px;"><a href="${dashUrl}" style="color:#8892a4;text-decoration:none;">Manage alerts for this host &rarr;</a></td>
        </tr></table>
      </div>
    </div>
  `;
}

// POST the rendered email to Resend. Shared across all six send*Email
// functions so the auth + endpoint + error handling lives in one place.
async function postResendEmail(env, { subject, html }) {
  const resp = await fetch(`${RESEND_BASE}/emails`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${env.RESEND_API_KEY}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      from: env.SENDER_FROM || 'Watchtower <onboarding@resend.dev>',
      to: [env.ALERT_TO],
      subject,
      html,
    }),
  });
  if (!resp.ok) {
    const txt = await resp.text();
    throw new Error(`Resend ${resp.status}: ${txt}`);
  }
}

// ─────────────────────────────────────────────────────────────────────
// Resend email — IP change alert
// ─────────────────────────────────────────────────────────────────────
async function sendIpChangeEmail(env, { pcId, hostname, client, previousIp, newIp, when }) {
  const subject = `[Watchtower] ${hostname} · External IP Changed to ${newIp}`;
  const bodyHtml = `
    <p style="font-size:15px;color:#1a1f2b;line-height:1.55;margin:0 0 22px;">
      This host is now reaching the internet from a new public address. If this isn't expected, check the WAN equipment or ISP.
    </p>
    <table cellpadding="0" cellspacing="0" border="0" width="100%" style="margin-bottom:0;"><tr>
      <td style="background:#fafbfc;border:1px solid #e3e6ec;border-radius:10px;padding:14px 18px;width:48%;vertical-align:top;">
        <div style="font-size:10.5px;color:#8892a4;text-transform:uppercase;letter-spacing:0.08em;font-weight:700;margin-bottom:4px;">Previous IP</div>
        <div style="font-family:ui-monospace,Menlo,Consolas,monospace;font-size:16px;color:#475063;">${escapeHtml(previousIp || '?')}</div>
      </td>
      <td width="4%"></td>
      <td style="background:#e6f4f4;border:1px solid #b8dbdb;border-radius:10px;padding:14px 18px;width:48%;vertical-align:top;">
        <div style="font-size:10.5px;color:#0a6b6b;text-transform:uppercase;letter-spacing:0.08em;font-weight:700;margin-bottom:4px;">New IP</div>
        <div style="font-family:ui-monospace,Menlo,Consolas,monospace;font-size:16px;color:#0a6b6b;font-weight:700;">${escapeHtml(newIp || '?')}</div>
      </td>
    </tr></table>
    <p style="font-size:11.5px;color:#8892a4;margin:14px 0 0;">Detected ${escapeHtml(fmtWhen(when))}</p>
  `;
  const html = renderEmailShell({
    client, hostname, pcId,
    headline: 'External IP Changed',
    severity: 'info',
    bandText: 'Network event · informational',
    bodyHtml,
  });
  await postResendEmail(env, { subject, html });
}

// ─────────────────────────────────────────────────────────────────────
// Resend email — first-time host intake (one per pcId, on firstSeen)
// ─────────────────────────────────────────────────────────────────────
async function sendIntakeEmail(env, { pcId, hostname, client, agentVersion, when, externalIp, report }) {
  const subject = `[Watchtower] New Host Onboarded: ${hostname} (${client})`;
  const r = report || {};
  const sys = r.system || {};
  const os = sys.os || {};
  const stor = r.storage || {};
  const sw = r.software || {};
  const hf = r.hotfixes || {};

  const isDell = /dell/i.test(sys.manufacturer || '');
  // VMs report Win32_BIOS.SerialNumber as a generated UUID-like string
  // (Hyper-V/VMware/etc.) which is NOT a Dell-style service tag and
  // doesn't help anyone reading the email. Mirror the dashboard's
  // "physical-only field" rule and replace with an italic "virtual
  // machine" note instead of pretending the BIOS UUID is a service tag.
  const tagHtml = sys.isVirtual
    ? `<span style="color:#8892a4;font-style:italic;">n/a (virtual machine)</span>`
    : sys.serviceTag
      ? (isDell
          ? `<a href="https://www.dell.com/support/home/en-us/product-support/servicetag/${encodeURIComponent(sys.serviceTag)}" style="color:#0a6b6b;text-decoration:none;font-family:ui-monospace,Menlo,Consolas,monospace;font-weight:600;">${escapeHtml(sys.serviceTag)}</a>`
          : `<span style="font-family:ui-monospace,Menlo,Consolas,monospace;">${escapeHtml(sys.serviceTag)}</span>`)
      : '<span style="color:#8892a4;">none</span>';

  // Product-detection -- collect short chip labels + a few details for the
  // body. Same data the dashboard's drawer renders, just flattened.
  const productChips = [];
  const productDetails = [];
  if (r.veeam && r.veeam.installed) {
    for (const p of (r.veeam.products || [])) {
      const label = p.edition === 'br' ? `Veeam B&R ${escapeHtml(p.version || '?')}` : `Veeam Agent ${escapeHtml(p.version || '?')}`;
      productChips.push(label);
      if (p.lastJob && p.lastJob.result) productDetails.push(`${label}: last job <b style="color:${p.lastJob.result === 'Success' ? '#16a34a' : '#b91c1c'};">${escapeHtml(p.lastJob.result)}</b>`);
    }
  }
  if (r.wsb && r.wsb.installed) {
    productChips.push('WSB');
    if (r.wsb.lastBackupResult) productDetails.push(`WSB <b style="color:${r.wsb.lastBackupResult === 'Success' ? '#16a34a' : '#b91c1c'};">${escapeHtml(r.wsb.lastBackupResult)}</b>${r.wsb.lastSuccessfulBackup ? ` &middot; last success ${escapeHtml(r.wsb.lastSuccessfulBackup)}` : ''}`);
  }
  if (r.carbonite && r.carbonite.installed) {
    for (const p of (r.carbonite.products || [])) productChips.push(`${escapeHtml(p.name)} ${escapeHtml(p.version || '')}`.trim());
  }
  if (r.ibackup && r.ibackup.installed) {
    for (const p of (r.ibackup.products || [])) productChips.push(`${escapeHtml(p.name)} ${escapeHtml(p.version || '')}`.trim());
    if (r.ibackup.lastBackupResult || r.ibackup.lastBackupAt) {
      productDetails.push(`IBackup &middot; last run <b style="color:${r.ibackup.lastBackupResult === 'Success' ? '#16a34a' : '#b91c1c'};">${escapeHtml(r.ibackup.lastBackupResult || 'unknown')}</b>${r.ibackup.lastBackupAt ? ` &middot; ${escapeHtml(String(r.ibackup.lastBackupAt).replace('T', ' ').replace('Z', ''))}` : ''}`);
    }
  }
  if (r.omsa && r.omsa.installed) {
    productChips.push(`OMSA ${escapeHtml(r.omsa.version || '?')}`);
    productDetails.push(`Dell OMSA <b>${escapeHtml(r.omsa.version || '?')}</b> &middot; rollup <b style="color:${r.omsa.healthRollup === 'ok' ? '#16a34a' : '#b91c1c'};">${escapeHtml(r.omsa.healthRollup || 'unknown')}</b> &middot; ${(r.omsa.physicalDisks || []).length} disks, ${(r.omsa.virtualDisks || []).length} arrays`);
  }
  if (r.idrac && r.idrac.installed) productChips.push(`iDRAC iSM ${escapeHtml(r.idrac.version || '?')}`);
  if (r.logmein && r.logmein.installed) productChips.push('LogMeIn');
  if (r.sentinelone && r.sentinelone.installed) productChips.push('SentinelOne');
  if (r.defender) {
    productChips.push('Defender');
    productDetails.push(`Defender realtime <b style="color:${r.defender.realtimeOn ? '#16a34a' : '#b91c1c'};">${r.defender.realtimeOn ? 'on' : 'off'}</b>${r.defender.definitionsVersion ? ` &middot; defs ${escapeHtml(r.defender.definitionsVersion)}` : ''}`);
  }

  const chipPills = productChips.map(c => `<span style="display:inline-block;padding:3px 10px;background:#e6f4f4;color:#074a4a;border-radius:999px;font-size:11.5px;font-weight:600;margin:2px 4px 2px 0;">${c}</span>`).join('');

  const volumes = (stor.volumes || []).slice(0, 6).map(v => `<li>${escapeHtml(v.letter)} (${escapeHtml(v.filesystem || '?')}): ${v.sizeGB || 0} GB total, ${v.freeGB || 0} GB free</li>`).join('');

  const subtitleHtml = `<b style="color:#ffffff;">${escapeHtml(hostname || '?')}</b> &middot; joined ${escapeHtml(fmtWhen(when))}`;

  const bodyHtml = `
    <p style="font-size:15px;color:#1a1f2b;line-height:1.55;margin:0 0 18px;">
      This is the one-time intake summary for a newly onboarded host. Future check-ins won't send this email; they flow into the dashboard quietly.
    </p>

    <!-- Identity card -->
    <div style="background:#fafbfc;border:1px solid #e3e6ec;border-radius:10px;padding:16px 18px;margin-bottom:12px;">
      <div style="font-size:10.5px;color:#0a6b6b;text-transform:uppercase;letter-spacing:0.08em;font-weight:700;margin-bottom:10px;">Identity</div>
      <table cellpadding="0" cellspacing="0" border="0" width="100%" style="font-size:13.5px;"><tr>
        <td style="padding:3px 0;width:50%;vertical-align:top;"><span style="color:#8892a4;">Host</span> <b style="color:#1a1f2b;">${escapeHtml(hostname || '?')}</b></td>
        <td style="padding:3px 0;width:50%;vertical-align:top;"><span style="color:#8892a4;">Client</span> ${escapeHtml(client || 'unassigned')}</td>
      </tr><tr>
        <td style="padding:3px 0;vertical-align:top;"><span style="color:#8892a4;">External IP</span> <span style="font-family:ui-monospace,Menlo,Consolas,monospace;">${escapeHtml(externalIp || '?')}</span></td>
        <td style="padding:3px 0;vertical-align:top;"><span style="color:#8892a4;">Agent</span> ${escapeHtml(agentVersion || '?')}</td>
      </tr></table>
    </div>

    <!-- Hardware card -->
    ${sys.manufacturer || sys.model ? `
    <div style="background:#fafbfc;border:1px solid #e3e6ec;border-radius:10px;padding:16px 18px;margin-bottom:12px;">
      <div style="font-size:10.5px;color:#0a6b6b;text-transform:uppercase;letter-spacing:0.08em;font-weight:700;margin-bottom:10px;">Hardware</div>
      <table cellpadding="0" cellspacing="0" border="0" width="100%" style="font-size:13.5px;"><tr>
        <td style="padding:3px 0;width:50%;vertical-align:top;"><span style="color:#8892a4;">Manufacturer</span> ${escapeHtml(sys.manufacturer || '?')}</td>
        <td style="padding:3px 0;width:50%;vertical-align:top;"><span style="color:#8892a4;">Model</span> ${escapeHtml(sys.model || '?')}</td>
      </tr><tr>
        <td style="padding:3px 0;vertical-align:top;"><span style="color:#8892a4;">Service tag</span> ${tagHtml}</td>
        <td style="padding:3px 0;vertical-align:top;"><span style="color:#8892a4;">RAM</span> ${sys.memory && sys.memory.totalGB ? `${sys.memory.totalGB} GB` : '?'}</td>
      </tr>${sys.cpu && sys.cpu.name ? `<tr>
        <td colspan="2" style="padding:3px 0;vertical-align:top;"><span style="color:#8892a4;">CPU</span> ${escapeHtml(sys.cpu.name)}${sys.cpu.cores ? ` (${sys.cpu.cores} cores)` : ''}</td>
      </tr>` : ''}</table>
    </div>` : ''}

    <!-- Operating system card -->
    ${os.name ? `
    <div style="background:#fafbfc;border:1px solid #e3e6ec;border-radius:10px;padding:16px 18px;margin-bottom:12px;">
      <div style="font-size:10.5px;color:#0a6b6b;text-transform:uppercase;letter-spacing:0.08em;font-weight:700;margin-bottom:10px;">Operating System</div>
      <div style="font-size:13.5px;color:#1a1f2b;">${escapeHtml(os.name)}${os.build ? ` &middot; build ${escapeHtml(os.build)}` : ''}${sys.partOfDomain ? ` &middot; domain ${escapeHtml(sys.workgroup || '?')}` : ` &middot; workgroup ${escapeHtml(sys.workgroup || 'WORKGROUP')}`}</div>
    </div>` : ''}

    <!-- Detected products card -->
    ${productChips.length ? `
    <div style="background:#fafbfc;border:1px solid #e3e6ec;border-radius:10px;padding:16px 18px;margin-bottom:12px;">
      <div style="font-size:10.5px;color:#0a6b6b;text-transform:uppercase;letter-spacing:0.08em;font-weight:700;margin-bottom:10px;">Detected Products</div>
      <div style="margin-bottom:10px;">${chipPills}</div>
      ${productDetails.length ? `<div style="font-size:12.5px;color:#475063;line-height:1.7;">${productDetails.map(d => `&middot; ${d}`).join('<br>')}</div>` : ''}
    </div>` : ''}

    <!-- Volumes (compact) -->
    ${volumes ? `
    <div style="background:#fafbfc;border:1px solid #e3e6ec;border-radius:10px;padding:16px 18px;margin-bottom:0;">
      <div style="font-size:10.5px;color:#0a6b6b;text-transform:uppercase;letter-spacing:0.08em;font-weight:700;margin-bottom:6px;">Volumes</div>
      <ul style="font-size:13px;line-height:1.7;margin:0;padding-left:20px;color:#475063;">${volumes}</ul>
    </div>` : ''}

    <!-- Inventory totals -->
    ${sw.count || hf.total ? `<p style="font-size:12.5px;color:#8892a4;margin:14px 0 0;">${sw.count ? `${sw.count} installed applications` : ''}${sw.count && hf.total ? ' &middot; ' : ''}${hf.total ? `${hf.total} hotfixes installed` : ''}</p>` : ''}
  `;

  const html = renderEmailShell({
    client, hostname, pcId,
    headline: 'New Host Onboarded',
    subtitleHtml,
    severity: 'info',
    bandText: 'First check-in · one-time intake report',
    bodyHtml,
  });
  await postResendEmail(env, { subject, html });
}

// ─────────────────────────────────────────────────────────────────────
// Activity log writer — both worker (agent events) and dashboard
// (admin actions) append to /activity. Doc id is a sortable timestamp
// prefix + short random suffix, matching the /history convention so a
// burst of events from one check-in is naturally ordered.
//
// Fire-and-forget (no await) when called from handleCheckin — activity
// logging shouldn't block the agent's response on Firestore latency.
// ─────────────────────────────────────────────────────────────────────
// ─────────────────────────────────────────────────────────────────────
// Hyper-V checkpoint files + WSB "completed with warnings" (worker 0.6.0)
// ─────────────────────────────────────────────────────────────────────
//
// Agent 0.14.58 reports report.hyperv (VMs, attached disks and every
// .avhdx / .avhd differencing disk found next to them) and, in
// report.wsb, lastJobIssues + lastJobWarnings parsed from WSB's own
// Backup_Error log. Watchtower only reports these; it never touches a VM.
//
// Throttle state lives on the agent doc and is read with fsTimeString:
// jsToFsValue stores every ISO string as timestampValue, so reading
// .stringValue alone returns undefined and the throttle never holds.

const HYPERV_AVHDX_MIN_AGE_HOURS = 24;
const HYPERV_USER_CHECKPOINT_MIN_AGE_HOURS = 7 * 24;
const HYPERV_STORED_AVHDX_CAP = 200;      // report.hyperv.avhdx kept in Firestore
const HYPERV_STORED_VMS_CAP = 100;
const HYPERV_STORED_DISKS_PER_VM = 64;
const HYPERV_STORED_CHECKPOINTS_PER_VM = 50;
const HYPERV_ALERT_PATHS_PER_VM = 10;     // paths per VM in one message
const HYPERV_ALERT_DETAIL_MAX_CHARS = 8000; // keeps Google Chat under its size limit
const HYPERV_TRACKED_PATHS_CAP = 300;     // hypervAvhdxPaths on the agent doc
const WSB_STORED_ISSUES_CAP = 50;

// Plain English for the VSS / WSB codes that show up in WSB logs. Same
// table as the agent's probes/wsb.py WSB_CODE_TEXT.
const WSB_CODE_TEXT = {
  '80780175': 'Component was skipped from the shadow copy, so it is not in this backup',
  '800423F0': 'Inconsistent shadow copy: the snapshot is missing volumes the writer needs',
  '800423F1': 'Writer ran out of memory or other resources',
  '800423F2': 'Writer timed out between freeze and thaw',
  '800423F3': 'Transient writer error; a retry may succeed',
  '800423F4': 'Non-retryable writer error (for Hyper-V: could not create the backup checkpoint)',
  '80042336': 'Partial writer failure: some components failed',
  '80042409': 'Writer status not available (too many backup sessions)',
  '80004005': 'Unspecified failure (E_FAIL)',
};

function describeWsbCode(code) {
  if (code === null || code === undefined) return null;
  const k = String(code).trim().replace(/^0x/i, '').toUpperCase();
  return WSB_CODE_TEXT[k] || null;
}

function _capStrMax(v, max) {
  if (typeof v !== 'string') return v;
  return v.length > max ? v.slice(0, max) : v;
}

// Copy of the report with the new sections capped so one host with
// hundreds of checkpoint files cannot push the agent doc toward
// Firestore's 1 MiB limit. The agent already caps avhdx at 500 sorted
// attached-first then oldest-first; we keep the first 200 of that order.
// avhdxCount / avhdxTotalBytes stay the true totals.
function capReportForStorage(report) {
  if (!report || typeof report !== 'object') return report;
  let out = report;
  const hv = report.hyperv;
  if (hv && typeof hv === 'object') {
    const h = { ...hv };
    if (Array.isArray(h.avhdx)) {
      const sorted = h.avhdx.slice().sort((a, b) => {
        const aa = a && a.attached ? 0 : 1;
        const bb = b && b.attached ? 0 : 1;
        if (aa !== bb) return aa - bb;
        const ta = Date.parse((a && a.createdAt) || '') || Infinity;
        const tb = Date.parse((b && b.createdAt) || '') || Infinity;
        return ta - tb;
      });
      if (sorted.length > HYPERV_STORED_AVHDX_CAP) {
        h.avhdx = sorted.slice(0, HYPERV_STORED_AVHDX_CAP);
        h.truncated = true;
      } else {
        h.avhdx = sorted;
      }
    }
    if (Array.isArray(h.vms)) {
      h.vms = h.vms.slice(0, HYPERV_STORED_VMS_CAP).map((vm) => {
        if (!vm || typeof vm !== 'object') return vm;
        const v = { ...vm };
        if (Array.isArray(v.disks)) v.disks = v.disks.slice(0, HYPERV_STORED_DISKS_PER_VM);
        if (Array.isArray(v.checkpoints)) v.checkpoints = v.checkpoints.slice(0, HYPERV_STORED_CHECKPOINTS_PER_VM);
        return v;
      });
    }
    if (Array.isArray(h.scannedDirs)) h.scannedDirs = h.scannedDirs.slice(0, 50);
    out = { ...out, hyperv: h };
  }
  const om = report.omsa;
  if (om && typeof om === 'object' && om.hardware && typeof om.hardware === 'object') {
    out = { ...out, omsa: { ...om, hardware: capHardwareForStorage(om.hardware) } };
  }
  const w = report.wsb;
  if (w && typeof w === 'object' && Array.isArray(w.lastJobIssues)) {
    out = {
      ...out,
      wsb: {
        ...w,
        lastJobIssues: w.lastJobIssues.slice(0, WSB_STORED_ISSUES_CAP).map((i) => {
          if (!i || typeof i !== 'object') return i;
          const c = { ...i };
          for (const k of ['component', 'errorMessage', 'detailedMessage', 'logFile']) c[k] = _capStrMax(c[k], 500);
          return c;
        }),
      },
    };
  }
  return out;
}

// Worker 0.7.1: AVHDX files alert only while the virtual machine that
// uses them is running. The agent sends each VM's Hyper-V state as text
// (Get-VM .State: Running, Off, Saved, Paused, Starting, Stopping, ...,
// some with a "Critical" suffix) and each file's vmId / vmName. Running,
// Starting, Resuming and Reset count as running. Off, Saved, Paused,
// Stopping, Saving and every other or missing state do not, and neither
// does a file matched to no VM. Same rule as avhdxAlertable in the
// dashboard (index.html).
const HYPERV_RUNNING_STATES = new Set(['running', 'starting', 'resuming', 'reset']);

function avhdxAlertable(vm) {
  if (!vm || typeof vm !== 'object') return false;
  const s = String(vm.state == null ? '' : vm.state).trim().toLowerCase().replace(/critical$/, '');
  return HYPERV_RUNNING_STATES.has(s);
}

// The VM a file belongs to: by vmId, else by vmName. null for none.
function hypervVmOfFile(hyperv, f) {
  const vms = Array.isArray(hyperv && hyperv.vms) ? hyperv.vms : [];
  const id = String((f && f.vmId) || '').trim().toLowerCase();
  const name = String((f && f.vmName) || '').trim().toLowerCase();
  if (!id && !name) return null;
  return vms.find((v) => v && id && String(v.id || '').trim().toLowerCase() === id)
    || vms.find((v) => v && name && String(v.name || '').trim().toLowerCase() === name)
    || null;
}

// Which .avhdx files deserve an alert. The file's VM must be running
// (avhdxAlertable), and the file 24 hours old or more (files appear
// normally while a backup runs). Then:
//   attached to a VM (the VM runs from it)   any verdict except replica
//   orphaned / backup_leftover / unknown     yes
//   user_checkpoint                          only after 7 days
//   replica                                  never
// Files with no known age are skipped. opts.ignoreVmState drops the
// running check; it only tells "cleared" apart from "VM stopped".
function flaggedAvhdx(hyperv, opts = {}) {
  if (!hyperv || !Array.isArray(hyperv.avhdx)) return [];
  return hyperv.avhdx.filter((f) => {
    if (!f || typeof f.path !== 'string' || !f.path) return false;
    if (!opts.ignoreVmState && !avhdxAlertable(hypervVmOfFile(hyperv, f))) return false;
    const age = typeof f.ageHours === 'number' ? f.ageHours : null;
    if (age === null || age < HYPERV_AVHDX_MIN_AGE_HOURS) return false;
    if (f.verdict === 'replica') return false;
    if (f.attached === true) return true;
    if (f.verdict === 'orphaned' || f.verdict === 'backup_leftover' || f.verdict === 'unknown') return true;
    if (f.verdict === 'user_checkpoint') return age >= HYPERV_USER_CHECKPOINT_MIN_AGE_HOURS;
    return false;
  });
}

// True when this check-in tells us something definite about the host's
// checkpoint files (so an empty list really means "none"). A missing
// section (older agent, probe timeout) or a failed probe with no data
// keeps the stored state as it is.
function hypervReportUsable(hyperv) {
  if (!hyperv || typeof hyperv !== 'object') return false;
  if (hyperv.isHost === false) return true;
  if (hyperv.isHost !== true || !Array.isArray(hyperv.avhdx)) return false;
  if (hyperv._error && hyperv.avhdx.length === 0 && !(Array.isArray(hyperv.vms) && hyperv.vms.length)) return false;
  return true;
}

function _trackedPathKey(p) {
  return String(p || '').replace(/\//g, '\\').toLowerCase();
}

// Pure decision for the "Hyper-V checkpoint files found" alert.
//   input: { hyperv, prevPaths: string[] (stored, lower-cased),
//            prevLastNotifiedAt: ISO|null, nowMs }
//   out:   { usable, flagged, newPaths, notify, reminder, logFound,
//            logCleared, nextPaths, nextLastNotifiedAt }
// Fires when a flagged path appears that was not flagged before, then at
// most every 7 days while any flagged file remains. Paths that go away
// do not fire; the list becoming empty logs hyperv_avhdx_cleared.
// clearedReason says why, so the entry never reads as a merge:
//   'not_running'  files from the last alert are still on the host, but
//                  no VM using them is running now
//   'files_gone'   none of the files from the last alert are listed now
// A VM that starts again later fires as new (its paths left the list).
function decideHypervAvhdxAlert(input) {
  const { hyperv, prevLastNotifiedAt, nowMs } = input;
  const prevPaths = Array.isArray(input.prevPaths) ? input.prevPaths : [];
  const nowIso = new Date(nowMs).toISOString();
  if (!hypervReportUsable(hyperv)) {
    return {
      usable: false, flagged: [], newPaths: [], notify: false, reminder: false,
      logFound: false, logCleared: false, nextPaths: undefined, nextLastNotifiedAt: undefined,
    };
  }
  const flagged = hyperv.isHost === true ? flaggedAvhdx(hyperv) : [];
  const cur = Array.from(new Set(flagged.map((f) => _trackedPathKey(f.path)))).sort();
  const curTracked = cur.slice(0, HYPERV_TRACKED_PATHS_CAP);
  const prevSet = new Set(prevPaths.map(_trackedPathKey));
  const newPaths = curTracked.filter((p) => !prevSet.has(p));
  if (!cur.length) {
    const listed = new Set((hyperv.isHost === true && Array.isArray(hyperv.avhdx) ? hyperv.avhdx : [])
      .filter((f) => f && f.path).map((f) => _trackedPathKey(f.path)));
    const stillListed = Array.from(prevSet).filter((p) => listed.has(p)).length;
    return {
      usable: true, flagged: [], newPaths: [], notify: false, reminder: false,
      logFound: false, logCleared: prevPaths.length > 0,
      clearedReason: prevPaths.length > 0 ? (stillListed > 0 ? 'not_running' : 'files_gone') : null,
      stillListed,
      listedCount: listed.size,
      nextPaths: [], nextLastNotifiedAt: null,
    };
  }
  const isNew = newPaths.length > 0;
  const reminder = !isNew && shouldSendRecurringAlert(prevLastNotifiedAt, nowMs);
  const notify = isNew || reminder;
  return {
    usable: true, flagged, newPaths, notify, reminder,
    logFound: isNew, logCleared: false,
    nextPaths: curTracked,
    nextLastNotifiedAt: notify ? nowIso : (prevLastNotifiedAt || null),
  };
}

function fmtBytes(n) {
  const b = Number(n);
  if (!Number.isFinite(b) || b < 0) return '?';
  if (b < 1024) return `${b} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let v = b / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
  return `${v >= 100 ? Math.round(v) : Math.round(v * 10) / 10} ${units[i]}`;
}

function fmtAgeHours(h) {
  if (typeof h !== 'number' || !Number.isFinite(h)) return 'age unknown';
  if (h < 48) return `${Math.round(h)} hours old`;
  return `${Math.floor(h / 24)} days old`;
}

function avhdxVerdictWords(f) {
  switch (f && f.verdict) {
    case 'orphaned':
      return f.attached
        ? 'the VM is running on it but Hyper-V lists no checkpoints (broken chain)'
        : 'no checkpoint uses it (orphaned)';
    case 'backup_leftover': return 'left behind by a backup checkpoint';
    case 'user_checkpoint': return f.attached ? 'checkpoint the VM is running on' : 'checkpoint someone made';
    case 'replica': return 'Hyper-V Replica';
    default: return 'cause unknown';
  }
}

function _dirOf(p) {
  const s = String(p || '').replace(/\//g, '\\');
  const i = s.lastIndexOf('\\');
  return i > 0 ? s.slice(0, i) : s;
}

// Message content for the alert, shared by email and chat.
//   running   one line per VM that runs from a flagged checkpoint file
//   groups    per VM: { vmName, count, totalBytes, folders, files:[line], more }
//   lines     flat text lines (running first), capped for chat size
function buildHypervAvhdxMessage(hyperv, flagged) {
  const vms = Array.isArray(hyperv && hyperv.vms) ? hyperv.vms : [];
  const byId = new Map(vms.filter((v) => v && v.id).map((v) => [String(v.id).toLowerCase(), v]));
  const running = [];
  const seenRunning = new Set();
  for (const f of flagged) {
    if (!f.attached) continue;
    const key = String(f.vmId || f.vmName || f.path).toLowerCase();
    if (seenRunning.has(key)) continue;
    seenRunning.add(key);
    const vm = f.vmId ? byId.get(String(f.vmId).toLowerCase()) : null;
    const count = vm && typeof vm.avhdxCount === 'number' ? vm.avhdxCount : flagged.filter((x) => x.vmId === f.vmId).length;
    const oldest = (vm && vm.oldestAvhdxAt) || f.createdAt || null;
    const total = vm && typeof vm.avhdxTotalBytes === 'number' ? vm.avhdxTotalBytes : f.sizeBytes;
    running.push(`${f.vmName || 'Unknown VM'} is running from a checkpoint file: ${f.path}, ${count} checkpoint file${count === 1 ? '' : 's'}, oldest ${oldest ? String(oldest).slice(0, 10) : 'unknown'}, ${fmtBytes(total)} total`);
  }

  const groupMap = new Map();
  for (const f of flagged) {
    const name = f.vmName || 'No VM (not attached to any VM)';
    if (!groupMap.has(name)) groupMap.set(name, []);
    groupMap.get(name).push(f);
  }
  const groups = [];
  for (const [vmName, files] of groupMap) {
    const sorted = files.slice().sort((a, b) => (b.attached === true) - (a.attached === true)
      || ((b.ageHours || 0) - (a.ageHours || 0)));
    const shown = sorted.slice(0, HYPERV_ALERT_PATHS_PER_VM);
    groups.push({
      vmName,
      count: files.length,
      totalBytes: files.reduce((s, f) => s + (Number(f.sizeBytes) || 0), 0),
      folders: Array.from(new Set(files.map((f) => f.dir || _dirOf(f.path)))).slice(0, 5),
      files: shown.map((f) => `${f.path} - ${fmtBytes(f.sizeBytes)} - ${fmtAgeHours(f.ageHours)} - ${avhdxVerdictWords(f)}`),
      more: Math.max(0, files.length - shown.length),
    });
  }

  const lines = [...running];
  for (const g of groups) {
    lines.push(`${g.vmName}: ${g.count} file${g.count === 1 ? '' : 's'}, ${fmtBytes(g.totalBytes)}, in ${g.folders.join('; ')}`);
    for (const l of g.files) lines.push(`  ${l}`);
    if (g.more) lines.push(`  and ${g.more} more`);
  }
  let used = 0;
  const capped = [];
  for (const l of lines) {
    if (used + l.length + 1 > HYPERV_ALERT_DETAIL_MAX_CHARS) {
      capped.push(`(message shortened; ${flagged.length} files in total, see the dashboard)`);
      break;
    }
    capped.push(l);
    used += l.length + 1;
  }
  return {
    running,
    groups,
    lines: capped,
    fileCount: flagged.length,
    totalBytes: flagged.reduce((s, f) => s + (Number(f.sizeBytes) || 0), 0),
  };
}

// Pure decision for the WSB "completed with warnings" alert: once per
// job (keyed on lastBackupTime), only when the job itself succeeded, so
// a failed job (which already gets the failure alert) never alerts twice.
//   input: { wsb, prevJobAt }  out: { fire, jobAt, nextJobAt }
function decideWsbWarningsAlert(input) {
  const w = input && input.wsb;
  const prevJobAt = (input && input.prevJobAt) || null;
  const none = { fire: false, jobAt: null, nextJobAt: prevJobAt };
  if (!w || w.installed !== true) return none;
  const jobAt = w.lastBackupTime || null;
  if (!jobAt) return none;
  if (w.lastBackupResult !== 'Success') return none;
  const issues = Array.isArray(w.lastJobIssues) ? w.lastJobIssues : [];
  if (w.lastJobWarnings !== true && issues.length === 0) return none;
  if (sameInstant(prevJobAt, jobAt)) return none;
  return { fire: true, jobAt, nextJobAt: jobAt };
}

// One line per distinct problem: "<component>: <plain text> (<code>)".
function wsbIssueReasons(issues, max = 10) {
  const list = Array.isArray(issues) ? issues : [];
  const seen = new Set();
  const out = [];
  for (const i of list) {
    if (!i || typeof i !== 'object') continue;
    const code = i.error ? String(i.error).toUpperCase() : null;
    const main = describeWsbCode(code) || i.errorMessage || 'Error';
    const det = i.detailedError ? String(i.detailedError).toUpperCase() : null;
    const detText = det ? (describeWsbCode(det) || i.detailedMessage || null) : null;
    const line = `${i.component || 'Backup'}: ${main}${code ? ` (${code})` : ''}${det ? `; ${detText || 'detail'} (${det})` : ''}`;
    if (seen.has(line)) continue;
    seen.add(line);
    out.push(line);
  }
  const shown = out.slice(0, max);
  if (out.length > max) shown.push(`and ${out.length - max} more`);
  return shown;
}

function wsbWarningComponents(issues) {
  return Array.from(new Set((Array.isArray(issues) ? issues : [])
    .map((i) => i && i.component).filter(Boolean))).slice(0, 20);
}

function hypervAvhdxFacts(p) {
  const facts = [];
  if (p.running && p.running.length) {
    facts.push({ label: 'Running from a checkpoint file', value: p.running.join('\n'), icon: 'STAR' });
  }
  facts.push({ label: 'Checkpoint files', value: `${p.fileCount} file${p.fileCount === 1 ? '' : 's'}, ${fmtBytes(p.totalBytes)}${p.reminder ? ' (weekly reminder)' : ''}`, icon: 'DESCRIPTION' });
  if (p.lines && p.lines.length) {
    const detail = p.lines.slice(p.running ? p.running.length : 0).join('\n');
    if (detail) facts.push({ label: 'Files', value: detail, icon: 'DESCRIPTION' });
  }
  return facts;
}

function wsbWarningsFacts(p) {
  const facts = [];
  if (p.attemptedAt) facts.push({ label: 'Backup', value: `started ${fmtWhen(p.attemptedAt)}, finished with warnings`, icon: 'CLOCK' });
  if (p.components && p.components.length) facts.push({ label: 'Affected', value: p.components.join(', '), icon: 'BOOKMARK' });
  if (p.reasons && p.reasons.length) facts.push({ label: 'Reasons', value: p.reasons.join('\n'), icon: 'DESCRIPTION' });
  if (p.avhdxLine) facts.push({ label: 'Checkpoint files on this host', value: p.avhdxLine, icon: 'STAR' });
  return facts;
}

async function sendHypervAvhdxEmail(env, p) {
  const severity = p.running && p.running.length ? 'critical' : 'warn';
  const subject = `[Watchtower] ${p.hostname} · Hyper-V checkpoint files found · ${p.fileCount} file${p.fileCount === 1 ? '' : 's'}${p.running && p.running.length ? ' · VM running from a checkpoint' : ''}`;
  const runningHtml = (p.running || []).map((l) => `<div style="background:#fef2f2;border:1px solid #fecaca;border-radius:8px;padding:10px 14px;margin-bottom:10px;color:#7f1d1d;font-size:13.5px;line-height:1.5;"><b>${escapeHtml(l)}</b></div>`).join('');
  const groupsHtml = (p.groups || []).map((g) => `
    <div style="margin:14px 0 6px;font-size:13px;color:#1a1f2b;"><b>${escapeHtml(g.vmName)}</b>: ${g.count} file${g.count === 1 ? '' : 's'}, ${escapeHtml(fmtBytes(g.totalBytes))}, in ${escapeHtml(g.folders.join('; '))}</div>
    <div style="font-family:ui-monospace,Menlo,Consolas,monospace;font-size:11.5px;color:#475063;line-height:1.6;word-break:break-all;">
      ${g.files.map((l) => `<div>${escapeHtml(l)}</div>`).join('')}
      ${g.more ? `<div>and ${g.more} more</div>` : ''}
    </div>`).join('');
  const bodyHtml = `
    <p style="font-size:15px;color:#1a1f2b;line-height:1.55;margin:0 0 16px;">
      Checkpoint (.avhdx) files older than a day were found for virtual machines that are running on this Hyper-V host (files on virtual machines that are not running are left out). They can stop backups from completing cleanly, and a VM that runs from a checkpoint file for a long time leaves its main disk out of date. Watchtower only reports this; it has not changed anything. Review in Hyper-V Manager before merging or deleting anything.
    </p>
    ${runningHtml}
    ${groupsHtml}
  `;
  const html = renderEmailShell({
    client: p.client, hostname: p.hostname, pcId: p.pcId,
    headline: 'Hyper-V checkpoint files found',
    severity,
    bandText: `Hyper-V · ${p.fileCount} checkpoint file${p.fileCount === 1 ? '' : 's'}${p.reminder ? ' · weekly reminder' : ''}`,
    bodyHtml,
    eventKind: 'hyperv',
  });
  await postResendEmail(env, { subject, html });
}

async function sendWsbWarningsEmail(env, p) {
  const subject = `[Watchtower] ${p.hostname} · Windows Server Backup completed with warnings`;
  const bodyHtml = `
    <p style="font-size:15px;color:#1a1f2b;line-height:1.55;margin:0 0 16px;">
      The last Windows Server Backup job${p.attemptedAt ? ` (started ${escapeHtml(fmtWhen(p.attemptedAt))})` : ''} finished, but some components were skipped or inconsistent, so they may not be in this backup.
    </p>
    ${(p.reasons || []).map((l) => `<div style="font-size:13px;color:#78350f;background:#fef3c7;border:1px solid #fcd34d;border-radius:8px;padding:8px 12px;margin-bottom:8px;line-height:1.5;">${escapeHtml(l)}</div>`).join('')}
    ${p.avhdxLine ? `<div style="font-size:13px;color:#7f1d1d;background:#fef2f2;border:1px solid #fecaca;border-radius:8px;padding:8px 12px;margin-top:12px;line-height:1.5;word-break:break-all;">${escapeHtml(p.avhdxLine)}</div>` : ''}
  `;
  const html = renderEmailShell({
    client: p.client, hostname: p.hostname, pcId: p.pcId,
    headline: 'Backup completed with warnings',
    severity: 'warn',
    bandText: 'Windows Server Backup · warnings',
    bodyHtml,
    eventKind: 'wsb',
  });
  await postResendEmail(env, { subject, html });
}

// ═════════════════════════════════════════════════════════════════════
// Dell hardware health (worker 0.7.0, agent 0.14.59)
// ═════════════════════════════════════════════════════════════════════
//
// Two inputs:
//   report.omsa.hardware   current component states from omreport chassis
//   events of kind "hardware" (agents/{pcId}/events) from the OMSA /
//                          iDRAC Service Module entries in the System log
// One output path: fleet activity entries `hw_<category>` and optional
// chat / email messages, switched per category and channel in
// settings/notifications.hardwareAlerts (all OFF unless set to true).
//
// State lives on the agent doc as hwAlertState = { baselineAt, items[] },
// one item per category + component:
//   { key, category, component, status, since, entryAt, entryStatus,
//     notifiedAt, notifiedStatus, fromState }
// status is the last state from the report (null for parts known only
// from log events); entry* is the last activity entry written (used to
// write one entry when a log event and a state change describe the same
// part); notified* drives "once per status, then weekly while non-ok".
//
// Storage: state changes stay solely with the older OMSA storage alert
// (omsa_warning). Storage log events get hw_storage activity entries
// only, never a message, so a failing disk is never announced twice.
//
// Read-only: Watchtower reports hardware problems; it never changes
// anything on the server.

const HW_CATEGORIES = ['memory', 'power', 'fan', 'temperature', 'voltage', 'processor', 'battery', 'intrusion', 'storage', 'other'];
const HW_COMPONENT_STATUSES = new Set(['ok', 'warning', 'critical', 'unknown']);
const HW_EVENT_SEVERITIES = new Set(['info', 'warning', 'critical']);
const HW_STORED_COMPONENTS_CAP = 300;
const HW_STORED_PER_CATEGORY = 64;
const HW_EVENT_ACTIVITY_MAX_AGE_MS = 24 * 60 * 60 * 1000;   // older log events: endpoint list only
const HW_DEDUPE_WINDOW_MS = 26 * 60 * 60 * 1000;            // one daily check-in plus slack
const HW_EVENT_ONLY_KEEP_MS = 30 * 24 * 60 * 60 * 1000;
const HW_STATE_ITEMS_CAP = 300;
const HW_ENTRIES_PER_REQUEST = 50;
const HW_MESSAGE_LINES = 20;
const HW_CATEGORY_LABEL = {
  memory: 'Memory', power: 'Power supply', fan: 'Fan', temperature: 'Temperature',
  voltage: 'Voltage', processor: 'Processor', battery: 'Battery',
  intrusion: 'Chassis intrusion', storage: 'Storage', other: 'Hardware',
};

function _hwRank(s) {
  return s === 'critical' ? 3 : s === 'warning' ? 2 : 0;
}

function hwNormComponent(s) {
  return String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '')
    .replace(/^systemboard/, '').replace(/^dimm/, '').slice(0, 80);
}

function hwKey(category, component) {
  return `${category}|${hwNormComponent(component)}`;
}

// Copy of report.omsa.hardware fit for Firestore: known categories and
// statuses only, strings capped, every non-ok component kept first, at
// most 64 per category and 300 in all (the agent caps the same way).
function capHardwareForStorage(hw) {
  if (!hw || typeof hw !== 'object' || Array.isArray(hw)) return hw;
  const out = { ...hw };
  const cats = {};
  if (hw.categories && typeof hw.categories === 'object') {
    for (const [k, v] of Object.entries(hw.categories)) {
      if (HW_CATEGORIES.includes(k) && HW_COMPONENT_STATUSES.has(v)) cats[k] = v;
    }
  }
  out.categories = cats;
  if (!HW_COMPONENT_STATUSES.has(out.overall)) out.overall = 'unknown';
  const comps = (Array.isArray(hw.components) ? hw.components : [])
    .filter((c) => c && typeof c === 'object' && HW_CATEGORIES.includes(c.category))
    .map((c, i) => ({
      i,
      c: {
        category: c.category,
        name: _capStr(c.name, 120) || c.category,
        status: HW_COMPONENT_STATUSES.has(c.status) ? c.status : 'unknown',
        state: _capStr(c.state, 200),
        detail: _capStr(c.detail, 200),
      },
    }));
  const ordered = comps.slice().sort((a, b) => (_hwRank(b.c.status) - _hwRank(a.c.status)) || (a.i - b.i));
  const per = {};
  const kept = [];
  for (const x of ordered) {
    if (kept.length >= HW_STORED_COMPONENTS_CAP) break;
    if ((per[x.c.category] || 0) >= HW_STORED_PER_CATEGORY) continue;
    per[x.c.category] = (per[x.c.category] || 0) + 1;
    kept.push(x);
  }
  kept.sort((a, b) => a.i - b.i);
  out.components = kept.map((x) => x.c);
  if (kept.length < comps.length || hw.truncated === true) out.truncated = true;
  if (out._error !== undefined) out._error = _capStr(out._error, 300);
  return out;
}

function hardwareUsable(hw) {
  if (!hw || typeof hw !== 'object' || !Array.isArray(hw.components)) return false;
  if (hw._error && hw.components.length === 0) return false;
  return true;
}

// agents/{pcId}.hwAlertState (Firestore REST field) -> plain state.
// Times go through fsTimeString and come back as toISOString() so a
// re-read compares equal to what was written.
function hwStateFromDoc(field) {
  const m = field?.mapValue?.fields;
  if (!m) return null;
  const t = (f) => {
    const ms = Date.parse(fsTimeString(f) || '');
    return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
  };
  const s = (f) => (f && typeof f.stringValue === 'string' ? f.stringValue : null);
  const items = (m.items?.arrayValue?.values || []).map((v) => {
    const f = v?.mapValue?.fields || {};
    return {
      key: s(f.key), category: s(f.category), component: s(f.component), status: s(f.status),
      since: t(f.since), entryAt: t(f.entryAt), entryStatus: s(f.entryStatus),
      notifiedAt: t(f.notifiedAt), notifiedStatus: s(f.notifiedStatus),
      fromState: f.fromState?.booleanValue === true,
    };
  }).filter((i) => i.key && HW_CATEGORIES.includes(i.category));
  return { baselineAt: t(m.baselineAt), items };
}

// settings/notifications.hardwareAlerts -> { cat: { webhook, email } },
// every category present, only an explicit true turns a channel on.
function hardwareAlertPrefsFromDoc(doc) {
  const m = doc?.fields?.hardwareAlerts?.mapValue?.fields || {};
  const out = {};
  for (const cat of HW_CATEGORIES) {
    const f = m[cat]?.mapValue?.fields || {};
    out[cat] = { webhook: f.webhook?.booleanValue === true, email: f.email?.booleanValue === true };
  }
  return out;
}

// Pure decision for one request.
//   input: { prevState, hardware (report.omsa.hardware or null),
//            events: sanitized hardware events created by this request,
//            prefs: { hardwareAlerts }, channels: { webhook, email }
//            (can this endpoint post chat / send email at all), nowMs }
//   out:   { usable, baseline, entries, notify, nextState, changed }
// entries: activity details + { key, category } (<= 50)
// notify:  [{ category, component, status, state, message, cleared,
//             reminder, webhook, email }]
function decideHardwareAlerts(input) {
  const i = input || {};
  const nowMs = Number.isFinite(i.nowMs) ? i.nowMs : Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const prev = i.prevState && Array.isArray(i.prevState.items) ? i.prevState : { baselineAt: null, items: [] };
  const items = new Map();
  for (const it of prev.items) items.set(it.key, { ...it });
  const usable = hardwareUsable(i.hardware);
  const baseline = usable && !prev.baselineAt;
  const baselineAt = prev.baselineAt || (usable ? nowIso : null);
  const ha = (i.prefs && i.prefs.hardwareAlerts) || {};
  const ch = i.channels || {};
  const route = (cat) => {
    if (cat === 'storage') return { webhook: false, email: false };
    const s = ha[cat] || {};
    return { webhook: s.webhook === true && ch.webhook === true, email: s.email === true && ch.email === true };
  };
  const recent = (iso) => Boolean(iso) && nowMs - Date.parse(iso) <= HW_DEDUPE_WINDOW_MS;
  const entries = [];
  const notify = [];
  const source = (i.hardware && i.hardware.source) || 'omsa';

  const pushNotify = (it, n) => {
    const r = route(it.category);
    if (!r.webhook && !r.email) return false;
    notify.push({ category: it.category, component: it.component, ...n, webhook: r.webhook, email: r.email });
    return true;
  };

  // ----- 1. State changes from report.omsa.hardware -----
  if (usable) {
    const seen = new Set();
    const reportedCats = new Set();
    for (const c of i.hardware.components) {
      if (!c || typeof c !== 'object' || c.category === 'storage' || !HW_CATEGORIES.includes(c.category)) continue;
      reportedCats.add(c.category);
      const key = hwKey(c.category, c.name);
      if (seen.has(key)) continue;
      seen.add(key);
      const cur = HW_COMPONENT_STATUSES.has(c.status) ? c.status : 'unknown';
      const old = items.get(key);
      const it = old ? { ...old } : {
        key, category: c.category, component: null, status: null, since: nowIso,
        entryAt: null, entryStatus: null, notifiedAt: null, notifiedStatus: null, fromState: true,
      };
      it.component = _capStr(c.name, 120) || it.component;
      it.fromState = true;
      if (cur === 'unknown') { items.set(key, it); continue; }   // a probe blip changes nothing
      const prevStatus = old && old.status ? old.status : 'ok';
      if (cur !== it.status) { it.status = cur; it.since = nowIso; }
      if (_hwRank(cur) > _hwRank(prevStatus)) {
        if (!(recent(it.entryAt) && _hwRank(it.entryStatus) >= _hwRank(cur))) {
          entries.push({
            key, category: c.category, severity: cur, source, component: it.component,
            state: _capStr(c.state, 200), message: _capStr(c.detail, 300), eventId: null, cleared: false, at: null,
          });
          it.entryAt = nowIso;
          it.entryStatus = cur;
        }
      } else if (cur === 'ok' && _hwRank(prevStatus) > 0) {
        if (!(recent(it.entryAt) && it.entryStatus === 'ok')) {
          entries.push({
            key, category: c.category, severity: 'info', source, component: it.component,
            state: _capStr(c.state, 200), message: null, eventId: null, cleared: true, at: null,
          });
          it.entryAt = nowIso;
          it.entryStatus = 'ok';
        }
      }
      if (cur === 'warning' || cur === 'critical') {
        const fresh = _hwRank(cur) > _hwRank(it.notifiedStatus);
        const reminder = !fresh && shouldSendRecurringAlert(it.notifiedAt, nowMs);
        if ((fresh || reminder) && pushNotify(it, {
          status: cur, state: _capStr(c.state, 200), message: _capStr(c.detail, 300), cleared: false, reminder,
        })) {
          it.notifiedAt = nowIso;
          if (fresh) it.notifiedStatus = cur;
        }
      } else if (cur === 'ok' && _hwRank(it.notifiedStatus) > 0) {
        pushNotify(it, { status: 'ok', state: _capStr(c.state, 200), message: null, cleared: true, reminder: false });
        it.notifiedAt = null;
        it.notifiedStatus = null;
      }
      items.set(key, it);
    }
    // A part no longer listed in a category the report did cover is gone
    // (pulled DIMM, removed PSU): forget it without an entry.
    for (const [key, it] of items) {
      if (it.fromState && reportedCats.has(it.category) && !seen.has(key)) items.delete(key);
    }
  }

  // ----- 2. Hardware log events -----
  const evs = (Array.isArray(i.events) ? i.events : [])
    .filter((e) => e && e.kind === 'hardware')
    .slice().sort((a, b) => String(a.at).localeCompare(String(b.at)));
  for (const ev of evs) {
    const d = ev.detail || {};
    const t = Date.parse(ev.at);
    if (!Number.isFinite(t) || nowMs - t > HW_EVENT_ACTIVITY_MAX_AGE_MS) continue;   // backfill: stored only
    const cat = HW_CATEGORIES.includes(d.category) ? d.category : 'other';
    const cleared = d.cleared === true;
    const sev = cleared ? 'ok' : d.severity;
    if (!cleared && sev !== 'warning' && sev !== 'critical') continue;
    const comp = _capStr(d.component, 120);
    const compKey = comp ? hwKey(cat, comp) : null;
    const covers = (status, isCleared) => (cleared ? isCleared : !isCleared && _hwRank(status) >= _hwRank(sev));
    // Same part, same request: one entry, enriched with the log text.
    const same = entries.find((e) => e.category === cat && (!compKey || e.key === compKey)
      && e.eventId === null && covers(e.severity, e.cleared));
    if (same) {
      same.message = _capStr(d.message, 300) || same.message;
      same.eventId = d.eventId ?? null;
      same.at = ev.at;
      if (d.source) same.source = d.source;
      continue;
    }
    // Same part, earlier request within the window: already reported.
    const candidates = compKey ? [items.get(compKey)].filter(Boolean)
      : Array.from(items.values()).filter((x) => x.category === cat);
    if (candidates.some((x) => recent(x.entryAt) && covers(x.entryStatus, x.entryStatus === 'ok'))) continue;
    const key = compKey || `${cat}|`;
    const it = items.get(key) ? { ...items.get(key) } : {
      key, category: cat, component: comp, status: null, since: nowIso,
      entryAt: null, entryStatus: null, notifiedAt: null, notifiedStatus: null, fromState: false,
    };
    entries.push({
      key, category: cat, severity: cleared ? 'info' : sev, source: d.source || null, component: comp,
      state: null, message: _capStr(d.message, 300), eventId: d.eventId ?? null, cleared, at: ev.at,
    });
    it.entryAt = nowIso;
    it.entryStatus = sev;
    if (!cleared) {
      // Once per part per status; a repeat a week later is news again.
      if ((_hwRank(sev) > _hwRank(it.notifiedStatus) || shouldSendRecurringAlert(it.notifiedAt, nowMs))
        && pushNotify(it, { component: comp || it.component, status: sev, state: null, message: _capStr(d.message, 300), cleared: false, reminder: false })) {
        it.notifiedAt = nowIso;
        it.notifiedStatus = _hwRank(sev) > _hwRank(it.notifiedStatus) ? sev : it.notifiedStatus;
      }
    } else if (_hwRank(it.notifiedStatus) > 0) {
      pushNotify(it, { component: comp || it.component, status: 'ok', state: null, message: _capStr(d.message, 300), cleared: true, reminder: false });
      it.notifiedAt = null;
      it.notifiedStatus = null;
    }
    items.set(key, it);
  }

  // ----- 3. Next state -----
  let list = Array.from(items.values()).filter((it) => {
    if (it.fromState) return true;
    const last = Math.max(Date.parse(it.entryAt || '') || 0, Date.parse(it.notifiedAt || '') || 0);
    return nowMs - last <= HW_EVENT_ONLY_KEEP_MS;
  });
  if (list.length > HW_STATE_ITEMS_CAP) {
    list = list.sort((a, b) => (_hwRank(b.status) - _hwRank(a.status))
      || String(b.entryAt || '').localeCompare(String(a.entryAt || ''))).slice(0, HW_STATE_ITEMS_CAP);
  }
  list.sort((a, b) => a.key.localeCompare(b.key));
  const nextState = {
    baselineAt,
    items: list.map((it) => ({
      key: it.key, category: it.category, component: it.component ?? null, status: it.status ?? null,
      since: it.since ?? null, entryAt: it.entryAt ?? null, entryStatus: it.entryStatus ?? null,
      notifiedAt: it.notifiedAt ?? null, notifiedStatus: it.notifiedStatus ?? null,
      fromState: it.fromState === true,
    })),
  };
  const prevNorm = JSON.stringify({ baselineAt: prev.baselineAt || null, items: (prev.items || []).slice().sort((a, b) => a.key.localeCompare(b.key)) });
  return {
    usable,
    baseline,
    entries: entries.slice(0, HW_ENTRIES_PER_REQUEST),
    notify,
    nextState,
    changed: JSON.stringify(nextState) !== prevNorm,
  };
}

// One line per part, e.g. "DIMM B3: pre-failure (Memory)".
function hardwareAlertLine(n) {
  const label = HW_CATEGORY_LABEL[n.category] || 'Hardware';
  const part = n.component || label;
  let what;
  if (n.cleared) what = 'back to normal';
  else if (n.state && !/^ok$/i.test(n.state)) what = String(n.state).toLowerCase();
  else what = n.status;
  let line = `${part}: ${what} (${label}${n.reminder ? ', weekly reminder' : ''})`;
  if (n.message) line += `. Log: ${String(n.message).slice(0, 200)}`;
  return line;
}

function hardwareAlertPayload({ pcId, hostname, client, list, nowIso }) {
  const shown = list.slice(0, HW_MESSAGE_LINES);
  const sev = list.reduce((w, n) => (n.cleared ? w : Math.max(w, _hwRank(n.status))), 0);
  return {
    event: 'hardware_alert',
    pcId,
    hostname,
    client,
    severity: sev === 3 ? 'critical' : sev === 2 ? 'warning' : 'ok',
    allCleared: list.every((n) => n.cleared),
    reminder: list.every((n) => n.reminder),
    lines: shown.map(hardwareAlertLine),
    moreCount: list.length - shown.length,
    items: shown.map((n) => ({
      category: n.category, component: n.component || null, status: n.status,
      state: n.state || null, message: n.message || null, cleared: n.cleared === true, reminder: n.reminder === true,
    })),
    when: nowIso,
  };
}

function hardwareAlertFacts(p) {
  const facts = [];
  if (p.lines && p.lines.length) {
    facts.push({ label: 'Parts', value: p.lines.join('\n') + (p.moreCount > 0 ? `\nand ${p.moreCount} more` : ''), icon: 'DESCRIPTION' });
  }
  return facts;
}

async function sendHardwareAlertEmail(env, p) {
  const head = p.allCleared ? 'Dell hardware back to normal' : 'Dell hardware alert';
  const subject = `[Watchtower] ${p.hostname} · ${head}${p.lines[0] ? ` · ${p.lines[0].split('. Log:')[0]}` : ''}`;
  const rows = p.lines.map((l) => `<div style="font-size:13px;color:#1a1f2b;background:#fafbfc;border:1px solid #e3e6ec;border-radius:8px;padding:8px 12px;margin-bottom:8px;line-height:1.5;word-break:break-word;">${escapeHtml(l)}</div>`).join('');
  const bodyHtml = `
    <p style="font-size:15px;color:#1a1f2b;line-height:1.55;margin:0 0 16px;">
      ${p.allCleared ? 'These parts reported back to normal.' : 'Dell OpenManage or the iDRAC reported a hardware problem on this server. Watchtower only reports this; it has not changed anything.'}
    </p>
    ${rows}
    ${p.moreCount > 0 ? `<p style="font-size:13px;color:#475063;margin:0;">and ${p.moreCount} more</p>` : ''}
  `;
  const html = renderEmailShell({
    client: p.client, hostname: p.hostname, pcId: p.pcId,
    headline: head,
    severity: p.allCleared ? 'info' : p.severity === 'critical' ? 'critical' : 'warn',
    bandText: `Dell hardware${p.reminder ? ' · weekly reminder' : ''}`,
    bodyHtml,
    eventKind: 'hardware',
  });
  await postResendEmail(env, { subject, html });
}

// Store state, write activity, send messages. Never throws.
//   opts: { pcId, hostname, client, existing (agent doc), hardware,
//           events (created this request), config, notifPrefs,
//           webhookUrl, nowMs }
async function processHardwareAlerts(env, accessToken, ctx, opts) {
  try {
    const { pcId, hostname, client, config } = opts;
    const evs = (opts.events || []).filter((e) => e && e.kind === 'hardware');
    if (!hardwareUsable(opts.hardware) && !evs.length) return null;
    const nowMs = Number.isFinite(opts.nowMs) ? opts.nowMs : Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const cfg = config || {};
    const d = decideHardwareAlerts({
      prevState: hwStateFromDoc(opts.existing?.fields?.hwAlertState),
      hardware: opts.hardware,
      events: evs,
      prefs: opts.notifPrefs || {},
      channels: {
        webhook: cfg.webhookEnabled !== false && Boolean(opts.webhookUrl),
        email: cfg.emailEnabled !== false && Boolean(env.RESEND_API_KEY),
      },
      nowMs,
    });
    if (d.changed) {
      await firestoreSetDoc(env, accessToken, `agents/${pcId}`, { hwAlertState: d.nextState }, /* partial */ true);
    }
    // Same gates as the OMSA storage alert: enabled, monitorOmsa, host
    // snooze, per-event snooze 'hardware'. Like it, a retired host still
    // reports hardware. The state above advances either way.
    const gatesOpen = cfg.enabled !== false && cfg.monitorOmsa !== false
      && !isAlertsSnoozed(cfg) && !isEventSnoozed(cfg, 'hardware');
    if (!gatesOpen) return d;
    for (const e of d.entries) {
      ctx.waitUntil(logActivity(env, accessToken, {
        type: `hw_${e.category}`,
        actor: { type: 'agent', id: pcId },
        target: { type: 'host', id: pcId, label: hostname },
        client,
        details: {
          severity: e.severity, source: e.source, component: e.component, state: e.state,
          message: e.message, eventId: e.eventId, cleared: e.cleared, at: e.at,
        },
      }));
    }
    const chat = d.notify.filter((n) => n.webhook);
    const mail = d.notify.filter((n) => n.email);
    if (chat.length) {
      ctx.waitUntil(postWebhook(opts.webhookUrl, hardwareAlertPayload({ pcId, hostname, client, list: chat, nowIso }))
        .catch((e) => console.error('Hardware webhook failed:', e)));
    }
    if (mail.length) {
      ctx.waitUntil(sendHardwareAlertEmail(env, hardwareAlertPayload({ pcId, hostname, client, list: mail, nowIso }))
        .catch((e) => console.error('Hardware email failed:', e)));
    }
    return d;
  } catch (e) {
    console.error('Hardware alerts failed (non-fatal):', e);
    return null;
  }
}

async function logActivity(env, accessToken, event) {
  const nowIso = new Date().toISOString();
  const id = `${nowIso.replace(/[:.]/g, '-')}-${randomShortId()}`;
  try {
    await firestoreSetDoc(env, accessToken, `activity/${id}`, {
      ts: nowIso,
      ...event,
    });
  } catch (e) {
    console.error('Activity log write failed:', e, event);
  }
}

// ─────────────────────────────────────────────────────────────────────
// Extract OMSA issue list — strings describing each non-OK disk / array
// for the email + webhook payloads. Same view the dashboard's red
// callout shows, but flattened for non-HTML consumers.
// ─────────────────────────────────────────────────────────────────────
// Mirror of the dashboard's backupDiskAgeFinding(). Walks the WSB
// probe's backupsByTarget list, picks the target whose newestBackup
// is the latest (= currently active disk), computes age as (now -
// that target's oldestBackup), compares to threshold. Returns null
// when WSB isn't installed / no per-target history / no dates we can
// parse. Returns { target, ageDays, thresholdDays, exceeds,
// oldestBackup, newestBackup } otherwise. The trigger only fires when
// exceeds === true.
function pickPrimaryAgedBackupDisk(wsb, thresholdDays) {
  if (!wsb || !wsb.installed) return null;
  const targets = Array.isArray(wsb.backupsByTarget) ? wsb.backupsByTarget : [];
  if (!targets.length) return null;
  let primary = null;
  let latestMs = -Infinity;
  for (const t of targets) {
    const newestIso = t && t.newestBackup;
    if (!newestIso) continue;
    const ms = Date.parse(newestIso);
    if (!isFinite(ms)) continue;
    if (ms > latestMs) {
      latestMs = ms;
      primary = t;
    }
  }
  if (!primary) return null;
  const oldestIso = primary.oldestBackup;
  if (!oldestIso) return null;
  const oldestMs = Date.parse(oldestIso);
  if (!isFinite(oldestMs)) return null;
  const ageDays = (Date.now() - oldestMs) / 86_400_000;
  return {
    target: primary.target || '?',
    ageDays,
    thresholdDays,
    exceeds: ageDays > thresholdDays,
    oldestBackup: oldestIso,
    newestBackup: primary.newestBackup || null,
  };
}

// Convert a fractional day count into the "Xd" / "Xy Yd" / "Xy" labels
// the dashboard's _fmtAgeDays produces. Used in both the email subject
// + webhook payloads so the operator sees consistent phrasing everywhere.
function _fmtAgeDays(days) {
  if (!isFinite(days) || days < 0) return '?';
  const d = Math.floor(days);
  if (d < 365) return `${d}d`;
  const y = Math.floor(d / 365);
  const remD = d - y * 365;
  if (remD === 0) return `${y}y`;
  return `${y}y ${remD}d`;
}

function extractOmsaIssues(omsa) {
  if (!omsa) return [];
  const issues = [];
  for (const vd of (omsa.virtualDisks || [])) {
    if (vd.status && vd.status.toLowerCase() !== 'ok') {
      issues.push(`Virtual disk ${vd.name || vd.id}: ${vd.status}${vd.state ? ` / ${vd.state}` : ''}${vd.layout ? ` (${vd.layout})` : ''}`);
    }
  }
  for (const pd of (omsa.physicalDisks || [])) {
    if (pd.status && pd.status.toLowerCase() !== 'ok') {
      issues.push(`Physical disk ${pd.id || pd.name} on controller ${pd.controllerId}: ${pd.status}${pd.product ? ` (${pd.product})` : ''}`);
    }
    if ((pd.predictiveFailure || '').toLowerCase() === 'yes') {
      issues.push(`Physical disk ${pd.id || pd.name}: SMART predictive failure flagged`);
    }
  }
  return issues;
}

// ─────────────────────────────────────────────────────────────────────
// Resend email — OMSA storage warning
// ─────────────────────────────────────────────────────────────────────
async function sendOmsaWarningEmail(env, { pcId, hostname, client, rollup, version, issues, when }) {
  const sevLabel = rollup === 'bad' ? 'CRITICAL' : 'WARNING';
  const subject = `[Watchtower] ${hostname} · OMSA ${sevLabel} · ${issues.length} Issue${issues.length === 1 ? '' : 's'}`;
  const subtitleHtml = `on <b style="color:#ffffff;">${escapeHtml(hostname || '?')}</b> &middot; <span style="color:#fca5a5;">rollup ${escapeHtml((rollup || '?').toUpperCase())}${issues.length ? ` &middot; ${issues.length} issue${issues.length === 1 ? '' : 's'}` : ''}</span>`;
  const issuesListHtml = issues.length
    ? `<ul style="margin:0;padding-left:18px;font-size:13.5px;color:#7f1d1d;line-height:1.7;">${issues.map(i => `<li>${escapeHtml(i)}</li>`).join('')}</ul>`
    : `<div style="font-size:13.5px;color:#7f1d1d;font-style:italic;">No per-disk detail in this check-in.</div>`;
  const bodyHtml = `
    <p style="font-size:15px;color:#1a1f2b;line-height:1.55;margin:0 0 22px;">
      This host's Dell OpenManage Server Administrator is reporting a non-OK storage rollup. The issues flagged in the latest check-in:
    </p>
    <div style="background:#fef2f2;border:1px solid #fecaca;border-radius:10px;padding:14px 18px;margin-bottom:18px;">
      <div style="font-size:10.5px;color:#b91c1c;font-weight:700;text-transform:uppercase;letter-spacing:0.06em;margin-bottom:8px;">What needs attention</div>
      ${issuesListHtml}
    </div>
    <p style="font-size:12px;color:#8892a4;margin:0;">OMSA ${escapeHtml(version || '?')} &middot; detected ${escapeHtml(fmtWhen(when))}</p>
  `;
  const html = renderEmailShell({
    client, hostname, pcId,
    headline: `Storage Health: ${sevLabel}`,
    subtitleHtml,
    severity: 'critical',
    bandText: `Dell OMSA · ${sevLabel.toLowerCase()}`,
    bodyHtml,
    eventKind: 'omsa',
  });
  await postResendEmail(env, { subject, html });
}

// ─────────────────────────────────────────────────────────────────────
// Resend email — C: drive low capacity alert
// ─────────────────────────────────────────────────────────────────────
async function sendDiskLowEmail(env, { pcId, hostname, client, drive, freeGB, freePct, sizeGB, severity, when }) {
  const sevLabel = severity === 'critical' ? 'CRITICAL' : 'WARNING';
  const subject = `[Watchtower] ${hostname} · ${drive} ${sevLabel} (${freePct}% / ${freeGB} GB Free)`;
  const subtitleHtml = `on <b style="color:#ffffff;">${escapeHtml(hostname || '?')}</b> &middot; <span style="color:#fca5a5;">${freeGB} GB / ${freePct}% free</span>`;
  const usedPct = Math.max(0, Math.min(100, 100 - (freePct || 0)));
  const bodyHtml = `
    <div style="margin-bottom:22px;">
      <div style="display:block;font-size:11.5px;color:#475063;margin-bottom:6px;">
        <b style="color:#b91c1c;">${freeGB} GB free</b> &middot; of ${sizeGB} GB total
      </div>
      <div style="height:10px;background:#fee2e2;border-radius:5px;overflow:hidden;">
        <div style="height:10px;width:${usedPct}%;background:#b91c1c;"></div>
      </div>
    </div>
    <p style="font-size:14px;color:#475063;line-height:1.55;margin:0 0 18px;">
      This host is below the 5% / 5 GB threshold on <b>${escapeHtml(drive)}</b>. Common culprits:
    </p>
    <div style="background:#fef2f2;border:1px solid #fecaca;border-radius:10px;padding:14px 18px;margin-bottom:0;">
      <ul style="margin:0;padding-left:18px;font-size:13.5px;color:#7f1d1d;line-height:1.7;">
        <li>Storage Sense / Disk Cleanup for temp + Windows Update cache</li>
        <li><code style="font-family:ui-monospace,Menlo,Consolas,monospace;background:#fff5f5;padding:1px 5px;border-radius:3px;">SoftwareDistribution\\Download</code> + CBS logs</li>
        <li>Veeam / WSB destination accidentally landing on C: (common on Hyper-V)</li>
        <li>Page-file growth on heavy-load servers</li>
      </ul>
    </div>
  `;
  const html = renderEmailShell({
    client, hostname, pcId,
    headline: `${drive} Drive Critically Low`,
    subtitleHtml,
    severity: 'critical',
    bandText: `Disk capacity · ${sevLabel.toLowerCase()}`,
    bodyHtml,
    eventKind: 'disk',
  });
  await postResendEmail(env, { subject, html });
}

// ─────────────────────────────────────────────────────────────────────
// Resend email — backup failure alert
// ─────────────────────────────────────────────────────────────────────
// Currently only fires for Windows Server Backup (the only tool whose
// failure transition the worker detects today). The `tool` parameter
// is named so when Veeam / Carbonite / IBackup failure detection is
// added later, those callers can pass their own tool label and the
// subject / headline / band / body all update consistently. Default
// "Windows Server Backup" mirrors today's behavior.
async function sendBackupFailureEmail(env, { pcId, hostname, client, result, detail, attemptedAt, lastSuccess, daysSinceSuccess, when, tool, allFailures }) {
  const toolLabel = tool || 'Windows Server Backup';
  const daysLabel = daysSinceSuccess != null ? `${daysSinceSuccess} day${daysSinceSuccess === 1 ? '' : 's'} since last success` : 'no successful backup on record';
  // Digest count: when more than one failure happened during the
  // throttle window, surface that prominently. allFailures is the
  // accumulated list (worker passes it from wsbPendingFailures); the
  // current attempt is already included.
  const failureList = Array.isArray(allFailures) ? allFailures.slice() : [];
  const failureCount = failureList.length;
  const isDigest = failureCount > 1;
  // Subject: prepend the tool name so the operator's inbox makes the
  // failing system unambiguous from the row preview alone -- previously
  // "Backup FAILED" left them wondering whether WSB, Veeam, or some
  // other tool died. Digest subject mentions the count so a glance at
  // the inbox conveys "this is one host failing repeatedly" vs "this
  // is a one-off."
  const subject = isDigest
    ? `[Watchtower] ${hostname} · ${toolLabel} FAILED · ${failureCount} attempts in past week`
    : `[Watchtower] ${hostname} · ${toolLabel} FAILED · ${daysLabel}`;
  const subtitleHtml = `on <b style="color:#ffffff;">${escapeHtml(hostname || '?')}</b> &middot; <span style="color:#fca5a5;">${escapeHtml(daysLabel)}</span>${isDigest ? ` &middot; <span style="color:#fca5a5;">${failureCount} attempts since last alert</span>` : ''}`;
  // Per-attempt rows for the digest table. Sorted oldest-first so the
  // operator can scan the timeline of how the host degraded.
  const sortedFailures = failureList.slice().sort((a, b) => {
    const aT = Date.parse(a?.attemptedAt || '') || 0;
    const bT = Date.parse(b?.attemptedAt || '') || 0;
    return aT - bT;
  });
  const failureRowsHtml = isDigest ? `
    <div style="background:#fef2f2;border:1px solid #fecaca;border-radius:10px;padding:14px 18px;margin-bottom:18px;">
      <div style="font-size:10.5px;color:#b91c1c;font-weight:700;text-transform:uppercase;letter-spacing:0.06em;margin-bottom:8px;">All ${failureCount} failed attempts since last alert</div>
      <table cellpadding="0" cellspacing="0" border="0" width="100%" style="font-size:13px;">
        <thead>
          <tr>
            <th style="text-align:left;padding:4px 10px 6px 0;color:#8892a4;font-weight:700;border-bottom:1px solid #fecaca;font-size:10.5px;text-transform:uppercase;letter-spacing:0.06em;">Attempted</th>
            <th style="text-align:left;padding:4px 10px 6px 0;color:#8892a4;font-weight:700;border-bottom:1px solid #fecaca;font-size:10.5px;text-transform:uppercase;letter-spacing:0.06em;">Result</th>
            <th style="text-align:left;padding:4px 0 6px 0;color:#8892a4;font-weight:700;border-bottom:1px solid #fecaca;font-size:10.5px;text-transform:uppercase;letter-spacing:0.06em;">Detail</th>
          </tr>
        </thead>
        <tbody>
          ${sortedFailures.map(f => `
            <tr>
              <td style="padding:6px 10px 6px 0;vertical-align:top;color:#475063;border-bottom:1px solid #fee2e2;font-family:ui-monospace,Menlo,Consolas,monospace;font-size:11.5px;white-space:nowrap;">${escapeHtml(fmtWhen(f.attemptedAt) || '?')}</td>
              <td style="padding:6px 10px 6px 0;vertical-align:top;color:#b91c1c;border-bottom:1px solid #fee2e2;font-family:ui-monospace,Menlo,Consolas,monospace;font-size:11.5px;font-weight:700;">${escapeHtml(f.result || '?')}</td>
              <td style="padding:6px 0 6px 0;vertical-align:top;color:#7f1d1d;border-bottom:1px solid #fee2e2;font-size:12px;">${f.detail ? escapeHtml(f.detail) : '<span style="color:#8892a4;">-</span>'}</td>
            </tr>
          `).join('')}
        </tbody>
      </table>
    </div>` : '';
  const bodyHtml = `
    <p style="font-size:15px;color:#1a1f2b;line-height:1.55;margin:0 0 18px;">
      ${isDigest
        ? `The <b>${escapeHtml(toolLabel)}</b> backup on this host has failed <b>${failureCount} times</b> in the past week. Each attempt is listed below; the most recent failure detail is shown in the highlighted block.`
        : `The last scheduled <b>${escapeHtml(toolLabel)}</b> run did not complete. ${detail ? 'See the failure detail below.' : 'See the dashboard for the full job history.'}`}
    </p>
    ${failureRowsHtml}
    <!-- Backup-tool badge surfaces WHICH product failed front-and-center
         since "Backup FAILED" alone is ambiguous on hosts running
         multiple backup tools side-by-side. -->
    <div style="display:inline-block;background:#fef2f2;border:1px solid #fca5a5;border-radius:999px;padding:5px 14px 5px 12px;font-size:12px;color:#7f1d1d;font-weight:700;letter-spacing:0.02em;margin-bottom:18px;">
      ${MAIL_ICON_WARN} Backup tool: ${escapeHtml(toolLabel)}
    </div>
    <table cellpadding="0" cellspacing="0" border="0" width="100%" style="margin-bottom:18px;"><tr>
      <td style="background:#fef2f2;border:1px solid #fecaca;border-radius:10px;padding:14px 18px;width:32%;vertical-align:top;text-align:center;">
        <div style="font-size:10.5px;color:#8892a4;text-transform:uppercase;letter-spacing:0.08em;font-weight:700;margin-bottom:4px;">${daysSinceSuccess != null ? 'Days w/o' : 'Last success'}</div>
        <div style="font-size:${daysSinceSuccess != null ? '28px' : '14px'};color:#b91c1c;font-weight:${daysSinceSuccess != null ? '800' : '700'};line-height:1;">${daysSinceSuccess != null ? daysSinceSuccess : 'never'}</div>
      </td>
      <td width="4%"></td>
      <td style="background:#fafbfc;border:1px solid #e3e6ec;border-radius:10px;padding:14px 18px;vertical-align:top;">
        <div style="font-size:10.5px;color:#8892a4;text-transform:uppercase;letter-spacing:0.08em;font-weight:700;margin-bottom:4px;">Failure result</div>
        <div style="font-family:ui-monospace,Menlo,Consolas,monospace;font-size:14px;color:#b91c1c;font-weight:700;line-height:1.3;word-break:break-all;">${escapeHtml(result || 'unknown')}</div>
        <div style="font-size:11.5px;color:#475063;margin-top:6px;">attempted ${escapeHtml(fmtWhen(attemptedAt || when))}${lastSuccess ? ` &middot; last success ${escapeHtml(fmtWhen(lastSuccess))}` : ''}</div>
      </td>
    </tr></table>
    ${detail ? `
    <div style="background:#fef2f2;border:1px solid #fecaca;border-radius:8px;padding:14px 16px;margin-bottom:0;">
      <div style="font-size:10.5px;color:#b91c1c;font-weight:700;text-transform:uppercase;letter-spacing:0.06em;margin-bottom:6px;">${escapeHtml(toolLabel)} detail</div>
      <div style="font-size:13.5px;color:#7f1d1d;line-height:1.55;">${escapeHtml(detail)}</div>
    </div>` : ''}
  `;
  const html = renderEmailShell({
    client, hostname, pcId,
    headline: `${toolLabel} Backup Failed`,
    subtitleHtml,
    severity: 'critical',
    bandText: `${toolLabel} · critical`,
    bodyHtml,
    eventKind: 'wsb',
  });
  await postResendEmail(env, { subject, html });
}

// ─────────────────────────────────────────────────────────────────────
// Resend email — primary backup disk aged out alert
// ─────────────────────────────────────────────────────────────────────
//
// Fires once per OK -> aged transition. Warn-level (amber), not
// critical -- the host's backups still ran successfully on this disk,
// it's just been in continuous rotation longer than the admin's
// configured threshold (default 913 days / 2.5y). Body emphasizes
// "plan a swap" rather than "outage now."
async function sendBackupDiskAgedEmail(env, { pcId, hostname, client, target, ageDays, ageLabel, thresholdDays, thresholdLabel, oldestBackup, newestBackup, when }) {
  const subject = `[Watchtower] ${hostname} · Backup disk aged · ${ageLabel} in rotation`;
  const subtitleHtml = `on <b style="color:#ffffff;">${escapeHtml(hostname || '?')}</b> &middot; <span style="color:#fcd34d;">${escapeHtml(ageLabel || '?')} in rotation${thresholdLabel ? ` (threshold ${escapeHtml(thresholdLabel)})` : ''}</span>`;
  const targetShort = target ? escapeHtml(String(target).slice(0, 64)) : '?';
  const oldestShort = oldestBackup ? escapeHtml(String(oldestBackup).slice(0, 10)) : '?';
  const newestShort = newestBackup ? escapeHtml(String(newestBackup).slice(0, 10)) : '?';
  const bodyHtml = `
    <p style="font-size:15px;color:#1a1f2b;line-height:1.55;margin:0 0 22px;">
      The primary backup target on this host has been in continuous rotation for longer than the configured threshold. Backup disks are a wear item. Rotating to a fresh unit now keeps you ahead of the failure curve rather than scrambling after one.
    </p>
    <table cellpadding="0" cellspacing="0" border="0" width="100%" style="margin-bottom:18px;"><tr>
      <td style="background:#fef3c7;border:1px solid #fcd34d;border-radius:10px;padding:14px 18px;width:32%;vertical-align:top;text-align:center;">
        <div style="font-size:10.5px;color:#8892a4;text-transform:uppercase;letter-spacing:0.08em;font-weight:700;margin-bottom:4px;">In rotation</div>
        <div style="font-size:28px;color:#78350f;font-weight:800;line-height:1;">${escapeHtml(ageLabel || '?')}</div>
        <div style="font-size:11px;color:#a16207;margin-top:4px;">since first backup</div>
      </td>
      <td width="4%"></td>
      <td style="background:#fafbfc;border:1px solid #e3e6ec;border-radius:10px;padding:14px 18px;vertical-align:top;">
        <div style="font-size:10.5px;color:#8892a4;text-transform:uppercase;letter-spacing:0.08em;font-weight:700;margin-bottom:4px;">Backup target</div>
        <div style="font-family:ui-monospace,Menlo,Consolas,monospace;font-size:14px;color:#475063;font-weight:700;line-height:1.3;word-break:break-all;margin-bottom:10px;">${targetShort}</div>
        <table cellpadding="0" cellspacing="0" border="0" width="100%" style="font-size:11.5px;color:#475063;"><tr>
          <td style="padding-right:14px;border-right:1px solid #e3e6ec;">
            <div style="font-size:9.5px;color:#8892a4;text-transform:uppercase;letter-spacing:0.08em;font-weight:700;margin-bottom:2px;">First backup</div>
            <div style="color:#1a1f2b;font-weight:600;">${oldestShort}</div>
          </td>
          <td style="padding-left:14px;">
            <div style="font-size:9.5px;color:#8892a4;text-transform:uppercase;letter-spacing:0.08em;font-weight:700;margin-bottom:2px;">Latest backup</div>
            <div style="color:#1a1f2b;font-weight:600;">${newestShort}</div>
          </td>
        </tr></table>
      </td>
    </tr></table>
    <div style="background:#fffbeb;border:1px solid #fcd34d;border-radius:10px;padding:14px 18px;margin-bottom:0;">
      <div style="font-size:10.5px;color:#92400e;font-weight:700;text-transform:uppercase;letter-spacing:0.06em;margin-bottom:8px;">Suggested next steps</div>
      <ul style="margin:0;padding-left:18px;font-size:13.5px;color:#78350f;line-height:1.7;">
        <li>Pull SMART data. If reallocated sectors or pending sectors are non-zero, swap immediately.</li>
        <li>Order a replacement disk in the same capacity tier and confirm WSB picks it up via <code style="font-family:ui-monospace,Menlo,Consolas,monospace;background:#fffbeb;padding:1px 5px;border-radius:3px;">wbadmin enable backup -addtarget</code>.</li>
        <li>Adjust the threshold under <b>Settings &middot; Backup disk age alert</b> if ${escapeHtml(thresholdLabel || 'the default')} is too aggressive for this customer.</li>
      </ul>
    </div>
  `;
  const html = renderEmailShell({
    client, hostname, pcId,
    headline: 'Backup Disk Aging Out',
    subtitleHtml,
    severity: 'warn',
    bandText: 'Windows Server Backup · advisory',
    bodyHtml,
    eventKind: 'backupDiskAge',
  });
  await postResendEmail(env, { subject, html });
}

// ─────────────────────────────────────────────────────────────────────
// Resend email — agent uninstalled at the host side
// ─────────────────────────────────────────────────────────────────────
// Fires once from the /uninstall endpoint. Distinct from the admin's
// own click of "Decommission" in the dashboard, which doesn't email
// (the admin's already aware they did it). This email is the heads-up
// that someone (or something) removed the agent on the box itself.
async function sendUninstallEmail(env, { pcId, hostname, client, source, reason, when }) {
  const subject = `[Watchtower] ${hostname} · Agent Decommissioned`;
  const sourceShort = source === 'agent-uninstall' ? 'uninstalled at host'
    : source === 'admin' ? 'decommissioned by admin'
    : (source || 'unknown source');
  const sourceLong = source === 'agent-uninstall'
    ? 'The uninstaller ran on the host (Control Panel or operator-initiated).'
    : source === 'admin'
      ? 'An admin marked this host decommissioned from the dashboard.'
      : `Source: ${escapeHtml(source || 'unknown')}.`;
  const subtitleHtml = `on <b style="color:#ffffff;">${escapeHtml(hostname || '?')}</b> &middot; ${escapeHtml(sourceShort)}`;
  const bodyHtml = `
    <p style="font-size:15px;color:#1a1f2b;line-height:1.55;margin:0 0 22px;">
      This host has been removed from Watchtower. ${sourceLong} The row stays in the dashboard with a Decommissioned badge until you delete it. If the agent is reinstalled with the same pcId, it'll automatically reactivate on next check-in.
    </p>
    <table cellpadding="0" cellspacing="0" border="0" width="100%" style="margin-bottom:0;"><tr>
      <td style="background:#f4f6f9;border-radius:10px;padding:14px 18px;width:48%;vertical-align:top;">
        <div style="font-size:10.5px;color:#8892a4;text-transform:uppercase;letter-spacing:0.08em;font-weight:700;margin-bottom:4px;">Source</div>
        <div style="font-family:ui-monospace,Menlo,Consolas,monospace;font-size:14px;color:#475063;">${escapeHtml(source || 'unknown')}</div>
      </td>
      <td width="4%"></td>
      <td style="background:#f4f6f9;border-radius:10px;padding:14px 18px;width:48%;vertical-align:top;">
        <div style="font-size:10.5px;color:#8892a4;text-transform:uppercase;letter-spacing:0.08em;font-weight:700;margin-bottom:4px;">When</div>
        <div style="font-size:14px;color:#1a1f2b;">${escapeHtml(fmtWhen(when))}</div>
      </td>
    </tr></table>
    ${reason ? `<p style="font-size:13px;color:#475063;margin:16px 0 0;"><b style="color:#1a1f2b;">Reason:</b> ${escapeHtml(reason)}</p>` : ''}
  `;
  const html = renderEmailShell({
    client, hostname, pcId,
    headline: 'Agent Decommissioned',
    subtitleHtml,
    severity: 'neutral',
    bandText: 'Agent lifecycle',
    bodyHtml,
  });
  await postResendEmail(env, { subject, html });
}

// ─────────────────────────────────────────────────────────────────────
// Agent version change detection (agent_updated / update_applied)
// ─────────────────────────────────────────────────────────────────────
//
// Pure helpers so worker/test/agent-updated.test.mjs can exercise them
// without Firestore or a network. handleCheckin calls
// decideAgentUpdate() once per check-in.

// Compare two dotted numeric versions ("0.14.9" vs "0.14.50") part by
// part as integers. A leading "v" is ignored. Returns -1, 0 or 1, or
// null when either side has a non-numeric part (e.g. "0.15.0-beta"), so
// the caller can fall back to a plain "changed" label.
function compareAgentVersions(a, b) {
  const parse = (v) => {
    const s = String(v == null ? '' : v).trim().replace(/^v/i, '');
    if (!s) return null;
    const parts = s.split('.');
    const out = [];
    for (const p of parts) {
      if (!/^\d+$/.test(p)) return null;
      out.push(parseInt(p, 10));
    }
    return out;
  };
  const pa = parse(a);
  const pb = parse(b);
  if (!pa || !pb) return null;
  const n = Math.max(pa.length, pb.length);
  for (let i = 0; i < n; i++) {
    const x = pa[i] || 0;
    const y = pb[i] || 0;
    if (x < y) return -1;
    if (x > y) return 1;
  }
  return 0;
}

// A usable reported version: non-empty string that is not the
// placeholder "unknown" the check-in writes when the agent sends none.
function _isKnownAgentVersion(v) {
  if (typeof v !== 'string') return false;
  const s = v.trim();
  return s !== '' && s.toLowerCase() !== 'unknown';
}

// Returns null when there is no version change worth recording, else
// { from, to, direction } with direction "upgrade" | "downgrade" |
// "changed" (the last when the versions are not plain dotted numbers).
// First check-in never counts: there is no previous version to compare.
function agentVersionChange(firstSeen, prevVer, newVer) {
  if (firstSeen) return null;
  if (!_isKnownAgentVersion(prevVer) || !_isKnownAgentVersion(newVer)) return null;
  const from = prevVer.trim();
  const to = newVer.trim();
  if (from === to) return null;
  const cmp = compareAgentVersions(from, to);
  const direction = cmp === -1 ? 'upgrade' : cmp === 1 ? 'downgrade' : 'changed';
  return { from, to, direction };
}

// settings/notifications.webhookAgentUpdated. Unlike the email keys in
// NOTIF_KEYS (default true), this one defaults to FALSE: only an
// explicit boolean true turns the chat message on.
function agentUpdatedPrefFromDoc(doc) {
  return doc?.fields?.webhookAgentUpdated?.booleanValue === true;
}

// One decision per check-in. The activity record is unconditional on a
// version change; the webhook needs the switch on, a resolved URL, the
// per-endpoint webhook gate, and the same monitoring/snooze/lifecycle
// gates the health alerts use (config.enabled, not retired, no
// endpoint-wide snooze).
//   input: { firstSeen, prevVer, newVer, forced, prefOn, webhookUrl,
//            config, retired, snoozed }
//   returns { change, logActivity, sendWebhook }
function decideAgentUpdate(input) {
  const i = input || {};
  const change = agentVersionChange(i.firstSeen, i.prevVer, i.newVer);
  if (!change) return { change: null, logActivity: false, sendWebhook: false };
  if (i.forced) change.forced = true;
  const cfg = i.config || {};
  const sendWebhook = i.prefOn === true
    && Boolean(i.webhookUrl)
    && cfg.webhookEnabled !== false
    && cfg.enabled !== false
    && !i.retired
    && !i.snoozed;
  return { change, logActivity: true, sendWebhook };
}

// Shared fact list for the agent_updated webhook card. Every format
// branch (Google Chat, Discord, Teams, Slack, generic text) renders
// these rows instead of keeping its own copy of the field list.
function agentUpdatedFacts(p) {
  const facts = [];
  facts.push({ label: 'Endpoint', value: p.hostname || '?', icon: 'DESCRIPTION' });
  facts.push({ label: 'Client', value: p.client || 'Unassigned', icon: 'PERSON' });
  facts.push({ label: 'Version', value: `${p.from || '?'} to ${p.to || '?'}`, icon: 'BOOKMARK' });
  if (p.forced) facts.push({ label: 'Triggered', value: 'Forced from the dashboard', icon: 'STAR' });
  return facts;
}

// ─────────────────────────────────────────────────────────────────────
// Webhook POST — optional per-PC custom endpoint for IP changes
// ─────────────────────────────────────────────────────────────────────
//
// Routes through buildWebhookBody so the JSON shape matches the receiver
// the operator pointed us at. Google Chat / Discord / Teams / Slack each
// want different shapes; without adaptation a Google Chat URL returns
// HTTP 400 "Unknown name 'event'", a Teams classic connector silently
// drops the message, etc.
async function postWebhook(url, payload) {
  const body = buildWebhookBody(url, payload);
  const resp = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'User-Agent': 'Watchtower-Worker/1.0' },
    body: JSON.stringify(body),
  });
  if (!resp.ok) {
    const txt = await resp.text();
    throw new Error(`Webhook ${url} returned ${resp.status}: ${txt.slice(0, 200)}`);
  }
}

// ─────────────────────────────────────────────────────────────────────
// Webhook payload adapter — match the receiver's required shape
// ─────────────────────────────────────────────────────────────────────
//
// Detection by URL host. Every receiver-specific shape carries the
// client name prominently (matching the email Hero Card design) plus
// a severity indicator wired into whatever the platform supports for
// color (Slack attachment color, Teams themeColor, Discord embed
// color). Generic / unknown receivers get the full structured
// payload so n8n / Zapier / custom HTTP endpoints can do anything.
//
//   Google Chat (chat.googleapis.com)       → Cards v2, client in subtitle
//   Discord (discord.com|discordapp.com)    → rich embed w/ color bar
//   Teams classic (outlook.office.com,
//                  webhook.office.com)      → MessageCard w/ activityTitle
//   Slack (hooks.slack.com)                 → blocks + attachment color bar
//   Generic / unknown                       → { text, ...payload }

// Map event type to display attributes shared across webhook surfaces.
// Headline + severity match the email templates so an alert reads the
// same whether it lands in Gmail or a chat room. `context` is the
// short urgency string (e.g. "5 days since success") that follows the
// headline -- not all events have one.
function eventMeta(p) {
  switch (p.event) {
    case 'test':
      return { headline: 'Test Event', severity: 'info', context: 'webhook test from dashboard' };
    case 'host_onboarded':
      return { headline: 'New Host Onboarded', severity: 'info', context: 'first check-in' };
    case 'external_ip_changed':
      return { headline: 'External IP Changed', severity: 'info', context: p.newIp ? `now ${p.newIp}` : null };
    case 'omsa_warning': {
      const rollup = String(p.rollup || 'warning').toUpperCase();
      const ctx = (p.issues && p.issues.length) ? `${p.issues.length} issue${p.issues.length === 1 ? '' : 's'}` : `rollup ${rollup}`;
      return { headline: `Storage Health: ${rollup}`, severity: 'critical', context: ctx };
    }
    case 'wsb_backup_failed': {
      // Prefix the headline with the tool name so chat surfaces match
      // the email -- "Windows Server Backup Failed" instead of the
      // bare "Backup Failed" which left readers wondering which tool
      // died on a multi-tool host.
      const tool = p.tool || 'Windows Server Backup';
      return { headline: `${tool} Failed`, severity: 'critical', context: p.daysSinceSuccess != null ? `${p.daysSinceSuccess} day${p.daysSinceSuccess === 1 ? '' : 's'} since last success` : 'no successful backup on record' };
    }
    case 'backup_disk_aged':
      // ageDays is float; we already humanize it (e.g. "2y 285d") on
      // the agent side as p.ageLabel. Fall back to "?" if a downstream
      // payload omitted it.
      return { headline: 'Backup Disk Aging Out', severity: 'warn', context: p.ageLabel ? `${p.ageLabel} in rotation${p.thresholdLabel ? ` (threshold ${p.thresholdLabel})` : ''}` : 'past configured threshold' };
    case 'disk_low': {
      const sev = p.severity === 'critical' ? 'critical' : 'critical';   // any disk_low is critical-flavored
      return { headline: `${p.drive || 'C:'} Drive Critically Low`, severity: sev, context: p.freeGB != null ? `${p.freeGB} GB / ${p.freePct}% free` : null };
    }
    case 'agent_uninstalled':
    case 'agent_decommissioned':
      return { headline: 'Agent Decommissioned', severity: 'neutral', context: p.source === 'agent-uninstall' ? 'uninstalled at host' : (p.source ? `source: ${p.source}` : null) };
    case 'agent_updated':
      return {
        headline: p.direction === 'downgrade' ? 'Agent downgraded' : 'Agent updated',
        severity: 'info',
        context: `${p.from || '?'} to ${p.to || '?'}${p.forced ? ' (forced)' : ''}`,
      };
    case 'hyperv_avhdx_found': {
      const n = p.fileCount || 0;
      const running = p.running && p.running.length;
      return {
        headline: 'Hyper-V checkpoint files found',
        severity: running ? 'critical' : 'warn',
        context: `${running ? `${p.running.length} VM${p.running.length === 1 ? '' : 's'} running from a checkpoint, ` : ''}${n} file${n === 1 ? '' : 's'}, ${fmtBytes(p.totalBytes)}${p.reminder ? ' (reminder)' : ''}`,
      };
    }
    case 'hardware_alert':
      return {
        headline: p.allCleared ? 'Dell hardware back to normal' : 'Dell hardware alert',
        severity: p.allCleared ? 'info' : p.severity === 'critical' ? 'critical' : 'warn',
        context: p.lines && p.lines.length ? `${String(p.lines[0]).split('. Log:')[0]}${p.lines.length + (p.moreCount || 0) > 1 ? ` and ${p.lines.length - 1 + (p.moreCount || 0)} more` : ''}` : null,
      };
    case 'wsb_backup_warnings':
      return { headline: 'Windows Server Backup completed with warnings', severity: 'warn', context: p.components && p.components.length ? `${p.components.length} component${p.components.length === 1 ? '' : 's'} affected` : null };
    case 'logmein_down':
      return { headline: 'LogMeIn Went Offline', severity: 'warn', context: p.cause || null };
    case 'endpoint_unexpected_shutdown':
      return { headline: 'Unexpected Shutdown', severity: 'critical', context: p.cause || null };
    case 'endpoint_crash':
      return { headline: 'Blue Screen', severity: 'critical', context: p.stopCode ? `stop code ${p.stopCode}` : null };
    default:
      return { headline: p.event || 'Event', severity: 'info', context: null };
  }
}

// Per-platform color encodings of {info, critical, neutral}. Same
// brand teal / red / gray as the emails; just the format the
// platform expects.
const _WH_HEX_HASH    = { info: '#0a6b6b', warn: '#d97706', critical: '#b91c1c', neutral: '#6b7280' };  // Slack attachment
const _WH_HEX_NOHASH  = { info: '0a6b6b',  warn: 'd97706',  critical: 'b91c1c',  neutral: '6b7280'  };  // Teams MessageCard
const _WH_DECIMAL_RGB = { info: 0x0a6b6b,  warn: 0xd97706,  critical: 0xb91c1c,  neutral: 0x6b7280  };  // Discord embed

function buildWebhookBody(url, payload) {
  const summary = humanSummary(payload);
  const u = (url || '').toLowerCase();
  const meta = eventMeta(payload);

  if (u.includes('chat.googleapis.com')) {
    return buildGoogleChatCard(payload, summary, meta);
  }
  if (u.includes('discord.com/api/webhooks') || u.includes('discordapp.com/api/webhooks')) {
    return buildDiscordEmbed(payload, summary, meta);
  }
  if (u.includes('outlook.office.com') || u.includes('webhook.office.com') || u.includes('.office.com/webhook')) {
    return buildTeamsMessageCard(payload, summary, meta);
  }
  if (u.includes('hooks.slack.com')) {
    return buildSlackMessage(payload, summary, meta);
  }
  // Generic / unknown receivers (n8n, Zapier, Make, custom HTTP endpoints).
  // Send everything so receivers that want structured data can pull it.
  return { text: summary, ...payload };
}

// Slack — Block Kit blocks inside an attachment so the left border
// gets a severity color. Header block carries Watchtower + client
// chip (rendered as a context line with bold client name). Section
// block carries the headline + hostname. Facts come next when the
// event has them. Final actions block has a button to the host.
function buildSlackMessage(p, summary, meta) {
  const client = p.client || 'Unassigned';
  const hostname = p.hostname || '?';
  const cardUrl = dashboardUrl(p.pcId);
  const sevLabel = meta.severity === 'critical' ? 'CRITICAL' : meta.severity === 'warn' ? 'ADVISORY' : meta.severity === 'neutral' ? 'INFO' : 'INFO';

  // Lead context: bold client + severity label so the FIRST line of
  // the message in the Slack channel screams "WHO + HOW URGENT".
  const blocks = [
    {
      type: 'context',
      elements: [
        { type: 'mrkdwn', text: `:satellite_antenna: *Watchtower*  ·  \`${client}\`  ·  ${sevLabel}` },
      ],
    },
    {
      type: 'section',
      text: {
        type: 'mrkdwn',
        text: `*${meta.headline}*\non \`${hostname}\`${meta.context ? `  ·  ${meta.context}` : ''}`,
      },
    },
  ];

  // Event-specific fact rows (2-column grid via Block Kit `fields`).
  const facts = _slackFacts(p);
  if (facts.length) {
    blocks.push({ type: 'section', fields: facts });
  }

  blocks.push({
    type: 'actions',
    elements: [
      {
        type: 'button',
        text: { type: 'plain_text', text: 'Open host in dashboard' },
        url: cardUrl,
      },
    ],
  });

  return {
    text: summary,    // notification fallback (push, channel list)
    attachments: [
      {
        color: _WH_HEX_HASH[meta.severity],
        blocks,
      },
    ],
  };
}

// Slack block-kit fields come in pairs (label + value, 2-column).
function _slackFacts(p) {
  const facts = [];
  const add = (label, val) => {
    if (val == null || val === '') return;
    facts.push({ type: 'mrkdwn', text: `*${label}*\n${val}` });
  };
  switch (p.event) {
    case 'external_ip_changed':
      add('Previous IP', `\`${p.previousIp || '?'}\``);
      add('New IP',      `\`${p.newIp || '?'}\``);
      break;
    case 'wsb_backup_failed':
      if (p.tool) add('Tool', `\`${p.tool}\``);
      add('Result',      `\`${p.result || '?'}\``);
      if (p.daysSinceSuccess != null) add('Days w/o success', String(p.daysSinceSuccess));
      break;
    case 'omsa_warning':
      add('Rollup', String(p.rollup || '?').toUpperCase());
      if (p.omsaVersion) add('OMSA version', p.omsaVersion);
      break;
    case 'disk_low':
      add('Drive', p.drive || 'C:');
      add('Free',  `${p.freeGB} GB (${p.freePct}%)`);
      break;
    case 'backup_disk_aged':
      if (p.ageLabel) add('In rotation', p.ageLabel);
      if (p.thresholdLabel) add('Threshold', p.thresholdLabel);
      if (p.oldestBackup) add('First backup', p.oldestBackup.slice(0, 10));
      if (p.newestBackup) add('Latest backup', p.newestBackup.slice(0, 10));
      if (p.target) add('Target', `\`${String(p.target).slice(0, 60)}\``);
      break;
    case 'agent_uninstalled':
    case 'agent_decommissioned':
      if (p.source) add('Source', `\`${p.source}\``);
      if (p.reason) add('Reason', p.reason);
      break;
    case 'host_onboarded':
      if (p.externalIp) add('External IP', `\`${p.externalIp}\``);
      if (p.isVirtual) {
        add('Virtualization', p.hypervisor || 'virtual machine');
      } else if (p.serviceTag) {
        add('Service tag', `\`${p.serviceTag}\``);
      }
      break;
    case 'agent_updated':
      for (const f of agentUpdatedFacts(p)) add(f.label, f.value);
      break;
    case 'logmein_down':
    case 'endpoint_unexpected_shutdown':
    case 'endpoint_crash':
      for (const f of endpointEventFacts(p)) add(f.label, f.value);
      break;
    case 'hyperv_avhdx_found':
      for (const f of hypervAvhdxFacts(p)) add(f.label, String(f.value).slice(0, 1900));
      break;
    case 'wsb_backup_warnings':
      for (const f of wsbWarningsFacts(p)) add(f.label, String(f.value).slice(0, 1900));
      break;
    case 'hardware_alert':
      for (const f of hardwareAlertFacts(p)) add(f.label, String(f.value).slice(0, 1900));
      break;
  }
  if (p.when) add('When', fmtWhen(p.when));
  // Slack caps `fields` at 10; truncate if we got carried away.
  return facts.slice(0, 10);
}

// Teams classic MessageCard. activityTitle/activitySubtitle/activityImage
// get rendered prominently at the top of the card -- using them to
// put the client name and headline front-and-center (instead of
// burying them in the `facts` list like the old version did).
function buildTeamsMessageCard(p, summary, meta) {
  const client = p.client || 'Unassigned';
  const hostname = p.hostname || '?';
  const cardUrl = dashboardUrl(p.pcId);
  const sevLabel = meta.severity === 'critical' ? 'CRITICAL' : meta.severity === 'warn' ? 'ADVISORY' : meta.severity === 'neutral' ? 'INFO' : 'INFO';

  // Watchtower icon as activityImage. Teams expects an HTTPS URL.
  const iconUrl = 'https://frank-umbrella.github.io/work/watchtower/icon-192.png';

  // Per-event fact list -- runs after the activity title/subtitle.
  const facts = [];
  // agent_updated carries its own Endpoint row in agentUpdatedFacts().
  if (hostname && p.event !== 'agent_updated') facts.push({ name: 'Host', value: hostname });
  if (p.when) facts.push({ name: 'When', value: fmtWhen(p.when) });
  switch (p.event) {
    case 'external_ip_changed':
      if (p.previousIp) facts.push({ name: 'Previous IP', value: p.previousIp });
      if (p.newIp) facts.push({ name: 'New IP', value: p.newIp });
      break;
    case 'wsb_backup_failed':
      if (p.tool) facts.push({ name: 'Tool', value: p.tool });
      if (p.result) facts.push({ name: 'Result', value: p.result });
      if (p.daysSinceSuccess != null) facts.push({ name: 'Days since success', value: String(p.daysSinceSuccess) });
      break;
    case 'omsa_warning':
      if (p.rollup) facts.push({ name: 'OMSA rollup', value: String(p.rollup).toUpperCase() });
      if (p.omsaVersion) facts.push({ name: 'OMSA version', value: p.omsaVersion });
      break;
    case 'disk_low':
      if (p.drive) facts.push({ name: 'Drive', value: p.drive });
      if (p.freeGB != null) facts.push({ name: 'Free', value: `${p.freeGB} GB (${p.freePct}%)` });
      break;
    case 'backup_disk_aged':
      if (p.ageLabel) facts.push({ name: 'In rotation', value: p.ageLabel });
      if (p.thresholdLabel) facts.push({ name: 'Threshold', value: p.thresholdLabel });
      if (p.oldestBackup) facts.push({ name: 'First backup', value: p.oldestBackup.slice(0, 10) });
      if (p.newestBackup) facts.push({ name: 'Latest backup', value: p.newestBackup.slice(0, 10) });
      if (p.target) facts.push({ name: 'Target', value: String(p.target).slice(0, 80) });
      break;
    case 'agent_uninstalled':
    case 'agent_decommissioned':
      if (p.source) facts.push({ name: 'Source', value: p.source });
      if (p.reason) facts.push({ name: 'Reason', value: p.reason });
      break;
    case 'host_onboarded':
      if (p.externalIp) facts.push({ name: 'External IP', value: p.externalIp });
      if (p.isVirtual) {
        facts.push({ name: 'Virtualization', value: p.hypervisor || 'virtual machine' });
      } else if (p.serviceTag) {
        facts.push({ name: 'Service tag', value: p.serviceTag });
      }
      break;
    case 'agent_updated':
      for (const f of agentUpdatedFacts(p)) facts.push({ name: f.label, value: f.value });
      break;
    case 'logmein_down':
    case 'endpoint_unexpected_shutdown':
    case 'endpoint_crash':
      for (const f of endpointEventFacts(p)) facts.push({ name: f.label, value: f.value });
      break;
    case 'hyperv_avhdx_found':
      for (const f of hypervAvhdxFacts(p)) facts.push({ name: f.label, value: escapeHtml(f.value).replace(/\n/g, '<br>') });
      break;
    case 'wsb_backup_warnings':
      for (const f of wsbWarningsFacts(p)) facts.push({ name: f.label, value: escapeHtml(f.value).replace(/\n/g, '<br>') });
      break;
    case 'hardware_alert':
      for (const f of hardwareAlertFacts(p)) facts.push({ name: f.label, value: escapeHtml(f.value).replace(/\n/g, '<br>') });
      break;
  }

  return {
    '@type': 'MessageCard',
    '@context': 'https://schema.org/extensions',
    summary: summary.slice(0, 250),
    themeColor: _WH_HEX_NOHASH[meta.severity],
    title: `Watchtower · ${client}`,                                // top line carries the client
    text: `**${meta.headline}**${meta.context ? ` &middot; ${meta.context}` : ''}`,
    sections: [
      {
        activityTitle: `**${meta.headline}**`,
        activitySubtitle: `${client}  ·  ${sevLabel}  ·  on \`${hostname}\``,
        activityImage: iconUrl,
        facts,
      },
    ],
    potentialAction: [
      {
        '@type': 'OpenUri',
        name: 'Open host in dashboard',
        targets: [{ os: 'default', uri: cardUrl }],
      },
    ],
  };
}

// Discord rich embed. Embeds get a colored vertical left bar (severity),
// support a title + description + structured fields, plus an author row
// for the Watchtower branding. `content` (the older plain-text format)
// drops to a single-line fallback for notification previews.
function buildDiscordEmbed(p, summary, meta) {
  const client = p.client || 'Unassigned';
  const hostname = p.hostname || '?';
  const cardUrl = dashboardUrl(p.pcId);

  const fields = [];
  switch (p.event) {
    case 'external_ip_changed':
      if (p.previousIp) fields.push({ name: 'Previous IP', value: `\`${p.previousIp}\``, inline: true });
      if (p.newIp) fields.push({ name: 'New IP', value: `\`${p.newIp}\``, inline: true });
      break;
    case 'wsb_backup_failed':
      if (p.tool) fields.push({ name: 'Tool', value: p.tool, inline: true });
      if (p.result) fields.push({ name: 'Result', value: `\`${p.result}\``, inline: true });
      if (p.daysSinceSuccess != null) fields.push({ name: 'Days w/o success', value: String(p.daysSinceSuccess), inline: true });
      if (p.detail) fields.push({ name: 'Detail', value: String(p.detail).slice(0, 1024), inline: false });
      break;
    case 'omsa_warning':
      if (p.rollup) fields.push({ name: 'Rollup', value: String(p.rollup).toUpperCase(), inline: true });
      if (p.omsaVersion) fields.push({ name: 'OMSA version', value: p.omsaVersion, inline: true });
      if (p.issues && p.issues.length) fields.push({ name: `Issues (${p.issues.length})`, value: p.issues.slice(0, 5).map(i => `· ${i}`).join('\n').slice(0, 1024), inline: false });
      break;
    case 'disk_low':
      if (p.drive) fields.push({ name: 'Drive', value: p.drive, inline: true });
      if (p.freeGB != null) fields.push({ name: 'Free', value: `${p.freeGB} GB (${p.freePct}%)`, inline: true });
      break;
    case 'backup_disk_aged':
      if (p.ageLabel) fields.push({ name: 'In rotation', value: p.ageLabel, inline: true });
      if (p.thresholdLabel) fields.push({ name: 'Threshold', value: p.thresholdLabel, inline: true });
      if (p.oldestBackup) fields.push({ name: 'First backup', value: p.oldestBackup.slice(0, 10), inline: true });
      if (p.newestBackup) fields.push({ name: 'Latest backup', value: p.newestBackup.slice(0, 10), inline: true });
      if (p.target) fields.push({ name: 'Target', value: `\`${String(p.target).slice(0, 80)}\``, inline: false });
      break;
    case 'agent_uninstalled':
    case 'agent_decommissioned':
      if (p.source) fields.push({ name: 'Source', value: `\`${p.source}\``, inline: true });
      if (p.reason) fields.push({ name: 'Reason', value: p.reason, inline: false });
      break;
    case 'host_onboarded':
      if (p.externalIp) fields.push({ name: 'External IP', value: `\`${p.externalIp}\``, inline: true });
      if (p.isVirtual) {
        fields.push({ name: 'Virtualization', value: p.hypervisor || 'virtual machine', inline: true });
      } else if (p.serviceTag) {
        fields.push({ name: 'Service tag', value: `\`${p.serviceTag}\``, inline: true });
      }
      break;
    case 'agent_updated':
      for (const f of agentUpdatedFacts(p)) fields.push({ name: f.label, value: f.value, inline: true });
      break;
    case 'logmein_down':
    case 'endpoint_unexpected_shutdown':
    case 'endpoint_crash':
      for (const f of endpointEventFacts(p)) fields.push({ name: f.label, value: f.value, inline: false });
      break;
    case 'hyperv_avhdx_found':
      for (const f of hypervAvhdxFacts(p)) fields.push({ name: f.label, value: String(f.value).slice(0, 1024), inline: false });
      break;
    case 'wsb_backup_warnings':
      for (const f of wsbWarningsFacts(p)) fields.push({ name: f.label, value: String(f.value).slice(0, 1024), inline: false });
      break;
    case 'hardware_alert':
      for (const f of hardwareAlertFacts(p)) fields.push({ name: f.label, value: String(f.value).slice(0, 1024), inline: false });
      break;
  }
  if (p.when) fields.push({ name: 'When', value: fmtWhen(p.when), inline: true });

  return {
    embeds: [
      {
        author: { name: `Watchtower · ${client}` },
        title: meta.headline,
        description: `on \`${hostname}\`${meta.context ? `  ·  ${meta.context}` : ''}\n[Open host in dashboard](${cardUrl})`,
        color: _WH_DECIMAL_RGB[meta.severity],
        fields,
        footer: { text: 'Umbrella Automation' },
      },
    ],
  };
}

// Google Chat Cards v2 builder. Returns the {text, cardsV2:[...]} envelope.
//
// Design notes:
//   * `text` is the notification preview (room list + mobile push). Cards
//     don't generate notifications on their own -- text does.
//   * Card header has an `imageUrl` -- Google Chat needs a public HTTPS
//     image. Pointing at the dashboard's icon-192.png (rasterized from
//     favicon.svg, served by GitHub Pages).
//   * Header subtitle now leads with the CLIENT NAME so the most useful
//     identifier reads from the room list / mobile push without expanding
//     the card. The event label still appears in a leading decoratedText
//     widget at the top of the card body.
//   * Sections use decoratedText widgets so each fact pair (Host: x,
//     Client: y) gets a label + value rather than running text.
//   * Footer button opens the dashboard to the relevant host.
function buildGoogleChatCard(p, summary, meta) {
  const host = p.hostname || '?';
  const client = p.client || 'Unassigned';
  meta = meta || eventMeta(p);
  const headerIcon = 'https://frank-umbrella.github.io/work/watchtower/icon-192.png';
  // Reuse the same dashboard URL helper the email templates use so deep
  // links stay consistent across surfaces.
  const cardUrl = dashboardUrl(p.pcId);
  const sevLabel = meta.severity === 'critical' ? 'CRITICAL' : meta.severity === 'warn' ? 'ADVISORY' : meta.severity === 'neutral' ? 'INFO' : 'INFO';

  const widgets = [];

  // Leading banner widget: event headline + severity label + context.
  // This is the first thing rendered inside the card body, sitting under
  // the header (which already shows the client). Bold + uppercase severity
  // makes the urgency unmissable on a small phone screen. wrapText:true
  // ensures the context string (e.g. "5 days since last success") flows
  // to a second line on mobile instead of getting truncated.
  widgets.push({
    decoratedText: {
      topLabel: sevLabel,
      text: `<b>${meta.headline}</b>${meta.context ? ` &middot; ${meta.context}` : ''}`,
      wrapText: true,
      startIcon: { knownIcon: 'STAR' },
    },
  });

  // Identity row: hostname (client is already in the card header subtitle).
  // agent_updated carries its own Endpoint row in agentUpdatedFacts().
  if (p.event !== 'agent_updated') widgets.push(_gchatFact('Host', host, 'DESCRIPTION'));

  // Event-specific facts.
  switch (p.event) {
    case 'test':
      widgets.push(_gchatFact('Triggered by', p.triggeredBy || 'dashboard', 'PERSON'));
      break;
    case 'host_onboarded':
      if (p.manufacturer || p.model) {
        widgets.push(_gchatFact('Hardware', [p.manufacturer, p.model].filter(Boolean).join(' '), 'TICKET'));
      }
      if (p.os) widgets.push(_gchatFact('OS', p.os, 'STAR'));
      if (p.isVirtual) {
        widgets.push(_gchatFact('Virtualization', p.hypervisor || 'virtual machine', 'BOOKMARK'));
      } else if (p.serviceTag) {
        widgets.push(_gchatFact('Service tag', p.serviceTag, 'BOOKMARK'));
      }
      if (p.externalIp) widgets.push(_gchatFact('External IP', p.externalIp, 'MAP_PIN'));
      break;
    case 'external_ip_changed':
      widgets.push(_gchatFact('Previous IP', p.previousIp || '?', 'MAP_PIN'));
      widgets.push(_gchatFact('New IP', p.newIp || '?', 'MAP_PIN'));
      break;
    case 'omsa_warning':
      widgets.push(_gchatFact('Rollup', String(p.rollup || 'warn').toUpperCase(), 'STAR'));
      if (p.omsaVersion) widgets.push(_gchatFact('OMSA version', p.omsaVersion, 'BOOKMARK'));
      if (p.issues && p.issues.length) {
        // Issues can be multi-line; render as a single decoratedText with
        // wrapText so long lists don't get truncated.
        widgets.push({
          decoratedText: {
            topLabel: `Issues (${p.issues.length})`,
            text: p.issues.slice(0, 5).join('\n'),
            wrapText: true,
            startIcon: { knownIcon: 'DESCRIPTION' },
          },
        });
      }
      break;
    case 'disk_low':
      widgets.push(_gchatFact('Drive', p.drive || 'C:', 'DESCRIPTION'));
      widgets.push(_gchatFact('Severity', String(p.severity || 'warning').toUpperCase(), 'STAR'));
      widgets.push(_gchatFact('Free', `${p.freeGB} GB (${p.freePct}%)`, 'STAR'));
      if (p.sizeGB) widgets.push(_gchatFact('Total', `${p.sizeGB} GB`, 'BOOKMARK'));
      break;
    case 'backup_disk_aged':
      if (p.ageLabel) widgets.push(_gchatFact('In rotation', p.ageLabel, 'CLOCK'));
      if (p.thresholdLabel) widgets.push(_gchatFact('Threshold', p.thresholdLabel, 'BOOKMARK'));
      if (p.oldestBackup) widgets.push(_gchatFact('First backup', p.oldestBackup.slice(0, 10), 'CLOCK'));
      if (p.newestBackup) widgets.push(_gchatFact('Latest backup', p.newestBackup.slice(0, 10), 'CLOCK'));
      if (p.target) widgets.push(_gchatFact('Target', String(p.target).slice(0, 80), 'DESCRIPTION'));
      break;
    case 'wsb_backup_failed':
      if (p.tool) widgets.push(_gchatFact('Tool', p.tool, 'BOOKMARK'));
      widgets.push(_gchatFact('Result', p.result || '?', 'STAR'));
      if (p.daysSinceSuccess != null) {
        widgets.push(_gchatFact('Days since last success', String(p.daysSinceSuccess), 'CLOCK'));
      }
      if (p.lastSuccess) widgets.push(_gchatFact('Last success', p.lastSuccess, 'CLOCK'));
      if (p.detail) {
        widgets.push({
          decoratedText: {
            topLabel: 'Detail',
            text: String(p.detail),
            wrapText: true,
            startIcon: { knownIcon: 'DESCRIPTION' },
          },
        });
      }
      break;
    case 'agent_uninstalled':
    case 'agent_decommissioned':
      if (p.reason) widgets.push(_gchatFact('Reason', p.reason, 'DESCRIPTION'));
      if (p.by) widgets.push(_gchatFact('By', p.by, 'PERSON'));
      break;
    case 'agent_updated':
      for (const f of agentUpdatedFacts(p)) widgets.push(_gchatFact(f.label, f.value, f.icon));
      break;
    case 'logmein_down':
    case 'endpoint_unexpected_shutdown':
    case 'endpoint_crash':
      for (const f of endpointEventFacts(p)) widgets.push(_gchatFact(f.label, escapeHtml(f.value), f.icon));
      break;
    case 'hyperv_avhdx_found':
      for (const f of hypervAvhdxFacts(p)) widgets.push(_gchatFact(f.label, escapeHtml(f.value), f.icon));
      break;
    case 'wsb_backup_warnings':
      for (const f of wsbWarningsFacts(p)) widgets.push(_gchatFact(f.label, escapeHtml(f.value), f.icon));
      break;
    case 'hardware_alert':
      for (const f of hardwareAlertFacts(p)) widgets.push(_gchatFact(f.label, escapeHtml(f.value), f.icon));
      break;
  }

  if (p.when) widgets.push(_gchatFact('When', fmtWhen(p.when), 'CLOCK'));

  // Footer: link button to the dashboard. Doesn't render on mobile push
  // notifications but works in the in-room card. Per-host deep-link via
  // ?pc=<pcId> opens the host's drawer directly.
  widgets.push({
    buttonList: {
      buttons: [
        {
          text: p.pcId ? 'Open host in dashboard' : 'Open Watchtower',
          onClick: { openLink: { url: cardUrl } },
        },
      ],
    },
  });

  return {
    text: summary,
    cardsV2: [
      {
        cardId: `watchtower-${p.event || 'event'}-${Date.now()}`,
        card: {
          header: {
            title: 'Watchtower',
            // Client name in the subtitle = visible in room/push without
            // expanding the card. Falls back to "Unassigned" so the
            // subtitle is never blank.
            subtitle: client,
            imageUrl: headerIcon,
            imageType: 'SQUARE',
          },
          sections: [{ widgets }],
        },
      },
    ],
  };
}

// Helper: emit a decoratedText fact widget for the Google Chat card.
// knownIcon is one of Google Chat's built-in icons -- the COMPUTER /
// PERSON / MAP_PIN / CLOCK set is small but covers the relevant cases.
// wrapText:true is critical -- without it Google Chat truncates the
// value with ellipsis on mobile (e.g. "Triggered by: frank@umbrellaa..."
// gets clipped on phone-sized screens). With wrapText the cell flows
// onto a second line and stays readable.
function _gchatFact(label, value, iconName) {
  return {
    decoratedText: {
      topLabel: label,
      text: String(value),
      wrapText: true,
      startIcon: { knownIcon: iconName || 'DESCRIPTION' },
    },
  };
}

// Short notification-preview text shown above the card in chat clients
// (Google Chat room list, mobile push notifications) and used as the
// Slack/Discord text fallback. Kept under ~80 chars per line so it
// wraps cleanly on phone-sized screens. Format: "Watchtower · CLIENT ·
// HEADLINE on HOST" -- three space-padded segments so the chat client
// can wrap at the middle dots.
function humanSummary(p) {
  if (!p || typeof p !== 'object') return 'Watchtower event';
  const host = p.hostname || '?';
  const client = p.client || 'Unassigned';
  const prefix = `Watchtower · ${client}`;
  switch (p.event) {
    case 'test':
      return `${prefix} · Test event from ${p.triggeredBy || 'dashboard'}`;
    case 'host_onboarded':
      return `${prefix} · New host onboarded: ${host}`;
    case 'external_ip_changed':
      return `${prefix} · External IP changed on ${host} (now ${p.newIp || '?'})`;
    case 'omsa_warning':
      return `${prefix} · OMSA ${String(p.rollup || 'WARN').toUpperCase()} on ${host}`;
    case 'wsb_backup_failed':
      return `${prefix} · ${p.tool || 'Windows Server Backup'} FAILED on ${host}${p.daysSinceSuccess != null ? ` (${p.daysSinceSuccess}d w/o success)` : ''}`;
    case 'backup_disk_aged':
      return `${prefix} · Backup disk aged on ${host}${p.ageLabel ? ` (${p.ageLabel} in rotation)` : ''}`;
    case 'disk_low':
      return `${prefix} · ${p.drive || 'C:'} ${(p.severity || 'warning').toUpperCase()} on ${host} (${p.freePct}% free)`;
    case 'agent_uninstalled':
      return `${prefix} · Agent uninstalled on ${host}`;
    case 'agent_decommissioned':
      return `${prefix} · ${host} decommissioned by admin`;
    case 'agent_updated':
      return `${prefix} · ${p.direction === 'downgrade' ? 'Agent downgraded' : 'Agent updated'} on ${host}: ${p.from || '?'} to ${p.to || '?'}${p.forced ? ' (forced from the dashboard)' : ''}`;
    case 'hyperv_avhdx_found':
      return `${prefix} · ${p.running && p.running.length ? `VM running from a checkpoint file on ${host}` : `Hyper-V checkpoint files found on ${host}`} (${p.fileCount || 0} file${p.fileCount === 1 ? '' : 's'})`;
    case 'wsb_backup_warnings':
      return `${prefix} · Windows Server Backup completed with warnings on ${host}`;
    case 'hardware_alert':
      return `${prefix} · ${p.allCleared ? 'Dell hardware back to normal' : 'Dell hardware alert'} on ${host}: ${p.lines && p.lines[0] ? String(p.lines[0]).split('. Log:')[0] : 'see dashboard'}${(p.lines ? p.lines.length - 1 : 0) + (p.moreCount || 0) > 0 ? ` (+${(p.lines.length - 1) + (p.moreCount || 0)} more)` : ''}`;
    case 'logmein_down':
      return `${prefix} · LogMeIn went offline on endpoint ${host}`;
    case 'endpoint_unexpected_shutdown':
      return `${prefix} · Unexpected shutdown on endpoint ${host}`;
    case 'endpoint_crash':
      return `${prefix} · Blue screen on endpoint ${host}${p.stopCode ? ` (${p.stopCode})` : ''}`;
    default:
      return `${prefix} · ${p.event || 'event'} on ${host}`;
  }
}

// ═════════════════════════════════════════════════════════════════════
// FIRESTORE — service-account auth + REST helpers
// (lifted from stocks-worker / usage-worker)
// ═════════════════════════════════════════════════════════════════════

let _accessTokenCache = null;

async function getServiceAccountToken(env) {
  if (_accessTokenCache && _accessTokenCache.expiresAt > Date.now() + 60_000) {
    return _accessTokenCache.token;
  }

  const sa = JSON.parse(env.FIREBASE_SERVICE_ACCOUNT_JSON);
  const now = Math.floor(Date.now() / 1000);
  const claim = {
    iss: sa.client_email,
    scope: 'https://www.googleapis.com/auth/datastore',
    aud: 'https://oauth2.googleapis.com/token',
    exp: now + 3600,
    iat: now,
  };

  const headerB64 = b64url(btoa(JSON.stringify({ alg: 'RS256', typ: 'JWT' })));
  const claimB64 = b64url(btoa(JSON.stringify(claim)));
  const unsigned = `${headerB64}.${claimB64}`;

  const privateKey = await pemToCryptoKey(sa.private_key);
  const enc = new TextEncoder();
  const sigBuf = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', privateKey, enc.encode(unsigned));
  const sigB64 = b64url(arrayBufferToBase64(sigBuf));
  const jwt = `${unsigned}.${sigB64}`;

  const resp = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: `grant_type=urn:ietf:params:oauth:grant-type:jwt-bearer&assertion=${jwt}`,
  });
  if (!resp.ok) {
    const errTxt = await resp.text();
    throw new Error(`Service account token exchange failed: ${resp.status} ${errTxt}`);
  }
  const data = await resp.json();
  _accessTokenCache = {
    token: data.access_token,
    expiresAt: Date.now() + (data.expires_in - 120) * 1000,
  };
  return data.access_token;
}

// ─────────────────────────────────────────────────────────────────────
// Notification preferences. Operator-controlled opt-in/out for each
// email type, stored at /settings/notifications. ALL DEFAULT TO TRUE
// so the worker behavior is identical to pre-v0.14.99 when the doc
// doesn't exist yet (fresh installs, doc never written).
//
// Keys mirror the email send function names without the "send"/"Email"
// affixes -- intake, ipChange, omsaWarning, diskLow, backupDiskAged,
// backupFailure, uninstall. Each is a boolean.
//
// Called once per check-in (and once in handleUninstall). One Firestore
// read per call. At the volume Watchtower runs at this is well below
// any quota concern; we don't bother caching across requests.
// ─────────────────────────────────────────────────────────────────────
const NOTIF_KEYS = ['intake', 'ipChange', 'omsaWarning', 'diskLow', 'backupDiskAged', 'backupFailure', 'uninstall'];

// Chat (webhook) switch per alert type (worker 0.5.0, dashboard
// 0.14.186), stored in the same document beside the email keys:
//   alert type -> [field in settings/notifications, value when missing]
// Every type that already posted a chat message defaults ON, so a
// deploy changes nothing until someone turns one off. Agent updates and
// endpoint events keep their existing OFF default. Uninstalls have no
// chat message, so they have no entry (and webhookTypeOn says false).
const WEBHOOK_PREF_KEYS = {
  intake: ['webhookIntake', true],
  ipChange: ['webhookIpChange', true],
  omsaWarning: ['webhookOmsaWarning', true],
  diskLow: ['webhookDiskLow', true],
  backupDiskAged: ['webhookBackupDiskAged', true],
  backupFailure: ['webhookBackupFailure', true],
  agentUpdated: ['webhookAgentUpdated', false],
  endpointEvents: ['webhookEndpointEvents', false],
  // Worker 0.6.0: new alert types, chat on by default.
  wsbWarnings: ['webhookWsbWarnings', true],
  hypervAvhdx: ['webhookHypervAvhdx', true],
};

// Email switches for alert types added after the NOTIF_KEYS set. These
// default OFF: only an explicit true sends email.
const EMAIL_OPT_IN_KEYS = ['emailEndpointEvents', 'emailWsbWarnings', 'emailHypervAvhdx'];

// Pure: settings/notifications document (Firestore REST shape, or null)
// -> plain prefs object with every default filled in. Only a real
// boolean overrides a default.
function notificationPrefsFromDoc(doc) {
  const out = {};
  // Email keys default ON -- preserves pre-feature behavior when the
  // settings doc has never been written.
  for (const k of NOTIF_KEYS) out[k] = true;
  for (const [field, dflt] of Object.values(WEBHOOK_PREF_KEYS)) out[field] = dflt;
  // Endpoint event email (worker 0.4.0) and the 0.6.0 WSB-warnings and
  // Hyper-V checkpoint emails: default OFF, only an explicit true.
  for (const k of EMAIL_OPT_IN_KEYS) out[k] = false;
  // Worker 0.7.0: Dell hardware alerts, a map per category and channel,
  // { memory: { webhook, email }, power: {...}, ... }. All OFF by default.
  out.hardwareAlerts = hardwareAlertPrefsFromDoc(doc);
  const f = doc && doc.fields;
  if (!f) return out;
  for (const k of NOTIF_KEYS) {
    const v = f[k]?.booleanValue;
    if (typeof v === 'boolean') out[k] = v;
  }
  for (const [field] of Object.values(WEBHOOK_PREF_KEYS)) {
    const v = f[field]?.booleanValue;
    if (typeof v === 'boolean') out[field] = v;
  }
  out.webhookAgentUpdated = agentUpdatedPrefFromDoc(doc);
  for (const k of EMAIL_OPT_IN_KEYS) out[k] = f[k]?.booleanValue === true;
  return out;
}

// The one place that reads a chat switch. prefs is the object from
// readNotificationPrefs / notificationPrefsFromDoc; a missing or
// non-boolean field falls back to the type's default.
function webhookTypeOn(prefs, type) {
  const entry = WEBHOOK_PREF_KEYS[type];
  if (!entry) return false;
  const v = prefs ? prefs[entry[0]] : undefined;
  return typeof v === 'boolean' ? v : entry[1];
}

// Every chat message goes through this gate: the alert type's switch
// in Settings, the endpoint's own webhook switch (only an explicit
// false turns it off), and a resolved URL (endpoint URL, else master).
function chatAlertAllowed(prefs, config, webhookUrl, type) {
  return webhookTypeOn(prefs, type)
    && (config || {}).webhookEnabled !== false
    && Boolean(webhookUrl);
}

async function readNotificationPrefs(env, accessToken) {
  // Defaults first, so a read failure below still has every key.
  let out = notificationPrefsFromDoc(null);
  try {
    const doc = await firestoreGetDoc(env, accessToken, 'settings/notifications');
    out = notificationPrefsFromDoc(doc);
  } catch (e) {
    // Read failure is non-fatal -- fall back to defaults rather than
    // suppressing notifications because Firestore had a hiccup.
    console.warn('readNotificationPrefs failed (using defaults):', e);
  }
  return out;
}

async function firestoreGetDoc(env, accessToken, path) {
  const url = `${FIRESTORE_BASE}/projects/${env.FIREBASE_PROJECT_ID}/databases/(default)/documents/${path}`;
  const resp = await fetch(url, { headers: { Authorization: `Bearer ${accessToken}` } });
  if (resp.status === 404) return null;
  if (!resp.ok) {
    throw new Error(`Firestore GET ${path} failed: ${resp.status} ${await resp.text()}`);
  }
  return resp.json();
}

// Structured query helper: returns the document IDs (last path segment)
// of every doc in `collection` where `field == value`. Used by the
// rename-client cascade -- "give me every agent whose clientId is X".
// Reads in pages of 300 (well under the 10MB response cap). Caller
// can do per-id PATCHes from the result.
async function firestoreQueryDocIds(env, accessToken, collection, field, value) {
  const url = `${FIRESTORE_BASE}/projects/${env.FIREBASE_PROJECT_ID}/databases/(default)/documents:runQuery`;
  const body = {
    structuredQuery: {
      from: [{ collectionId: collection }],
      where: {
        fieldFilter: {
          field: { fieldPath: field },
          op: 'EQUAL',
          value: { stringValue: value },
        },
      },
      // Return only the doc name (path) -- we don't need any field data
      // here, just IDs to issue PATCHes against.
      select: { fields: [{ fieldPath: '__name__' }] },
      limit: 300,
    },
  };
  const resp = await fetch(url, {
    method: 'POST',
    headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!resp.ok) {
    throw new Error(`Firestore runQuery ${collection} failed: ${resp.status} ${await resp.text()}`);
  }
  const arr = await resp.json();
  // runQuery returns an array of { document?: {name: 'projects/.../documents/agents/PCID'} }
  // entries, plus possibly a leading entry with just readTime when zero matches.
  const ids = [];
  for (const row of arr) {
    if (!row || !row.document || !row.document.name) continue;
    const name = row.document.name;
    const lastSlash = name.lastIndexOf('/');
    if (lastSlash > -1) ids.push(name.slice(lastSlash + 1));
  }
  return ids;
}

// Firestore PATCH. CRITICAL: Firestore's REST API PATCH with no
// updateMask REPLACES the entire document with just the fields in the
// request body -- it does NOT merge. So a caller writing only
// { client, clientId } would wipe hostname, lastCheckin, externalIp,
// report, and everything else. That bug bit handleReassignClient and
// silently broke decommission / uninstall too: the next agent check-in
// repopulated everything, masking the issue, but a host that hadn't
// checked in yet became invisible to the dashboard (which queries
// orderBy('lastCheckin', 'desc'), and orderBy excludes docs missing
// the ordered field).
//
// Signature now takes an OPTIONAL `partial` flag (default false ->
// full-replace behavior, matching the original handleCheckin call
// site which DOES write the entire doc shape on every check-in).
// Partial-update callers pass `partial: true` -- we build an
// updateMask from the field keys so only those fields change.
//
// Usage:
//   firestoreSetDoc(env, t, path, obj)             // full replace (default)
//   firestoreSetDoc(env, t, path, obj, true)       // partial update via mask
async function firestoreSetDoc(env, accessToken, path, jsObject, partial = false) {
  const fields = {};
  const fieldKeys = [];
  for (const [k, v] of Object.entries(jsObject)) {
    if (v === undefined) continue;
    fields[k] = jsToFsValue(v);
    fieldKeys.push(k);
  }
  let url = `${FIRESTORE_BASE}/projects/${env.FIREBASE_PROJECT_ID}/databases/(default)/documents/${path}`;
  if (partial && fieldKeys.length) {
    // updateMask.fieldPaths must be repeated per field. URL-encode each.
    const maskParams = fieldKeys.map(k => `updateMask.fieldPaths=${encodeURIComponent(k)}`).join('&');
    url += `?${maskParams}`;
  }
  const resp = await fetch(url, {
    method: 'PATCH',
    headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ fields }),
  });
  if (!resp.ok) {
    throw new Error(`Firestore PATCH ${path} failed: ${resp.status} ${await resp.text()}`);
  }
  return resp.json();
}

// JS-value → Firestore typed-value JSON. Handles null, bool, integer,
// double, string, array, object, ISO-string timestamps (heuristic).
function jsToFsValue(v) {
  if (v === null || v === undefined) return { nullValue: null };
  if (typeof v === 'boolean') return { booleanValue: v };
  if (typeof v === 'number') {
    if (Number.isInteger(v) && Math.abs(v) < 2 ** 53) return { integerValue: String(v) };
    return { doubleValue: v };
  }
  if (typeof v === 'string') {
    // Heuristic: ISO-8601 timestamps become Firestore timestampValue so
    // they sort properly in the console and from query order-by. The
    // regex is strict enough that ordinary strings won't trigger.
    if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:?\d{2})$/.test(v)) {
      return { timestampValue: v };
    }
    return { stringValue: v };
  }
  if (Array.isArray(v)) {
    return { arrayValue: { values: v.map(jsToFsValue) } };
  }
  if (typeof v === 'object') {
    const fields = {};
    for (const [k, val] of Object.entries(v)) {
      if (val === undefined) continue;
      fields[k] = jsToFsValue(val);
    }
    return { mapValue: { fields } };
  }
  // Fallback — string-coerce anything weird so we don't drop data on the floor.
  return { stringValue: String(v) };
}

// ═════════════════════════════════════════════════════════════════════
// SMALL HELPERS
// ═════════════════════════════════════════════════════════════════════

function jsonResponse(body, status) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function b64url(b64) {
  return b64.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function arrayBufferToBase64(buf) {
  const bytes = new Uint8Array(buf);
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin);
}

async function pemToCryptoKey(pem) {
  const stripped = pem
    .replace('-----BEGIN PRIVATE KEY-----', '')
    .replace('-----END PRIVATE KEY-----', '')
    .replace(/\s/g, '');
  const der = Uint8Array.from(atob(stripped), (c) => c.charCodeAt(0));
  return crypto.subtle.importKey(
    'pkcs8',
    der.buffer,
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
    false,
    ['sign']
  );
}

function randomShortId() {
  // 6 chars of base32-ish, good enough for in-millisecond uniqueness.
  const alphabet = 'abcdefghjkmnpqrstuvwxyz23456789';
  let s = '';
  for (let i = 0; i < 6; i++) s += alphabet[Math.floor(Math.random() * alphabet.length)];
  return s;
}

function escapeHtml(s) {
  if (s === null || s === undefined) return '';
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

// Turn an ISO 8601 timestamp into a human-readable string for use in
// emails / webhook fact rows. Workers run UTC -- Intl.DateTimeFormat
// honors the timeZone option and the locale's wall-clock formatting.
// Falls back to the raw string if parsing fails so we never render
// "undefined" or "Invalid Date" to the recipient.
//
// Output shape: "May 25, 2026 at 9:14 AM UTC"
//   - en-US locale for predictable phrasing across runtimes
//   - long month name reads better than 5/25/2026 at a glance
//   - hour:minute (no seconds) -- the seconds aren't useful in an alert
//   - timeZoneName: short tacks UTC on the end so readers can mentally
//     shift to their local zone without needing to know we're UTC
function fmtWhen(iso) {
  if (!iso) return '';
  const ms = Date.parse(iso);
  if (!isFinite(ms)) return String(iso);
  try {
    const fmt = new Intl.DateTimeFormat('en-US', {
      year: 'numeric', month: 'long', day: 'numeric',
      hour: 'numeric', minute: '2-digit',
      hour12: true, timeZone: 'UTC', timeZoneName: 'short',
    });
    // en-US format puts the date and time on either side of a comma;
    // we want " at " between them for sentence-like phrasing
    // ("May 25, 2026 at 9:14 AM UTC").
    return fmt.format(new Date(ms)).replace(/,\s*(\d{1,2}:\d{2})/, ' at $1');
  } catch (e) {
    return String(iso);
  }
}
