// Watchtower sample-data mode.
//
// Loaded by index.html with a dynamic import() ONLY when the page runs on
// localhost / 127.0.0.1 / [::1] with ?demo=1 (or demo=empty, demo=loading,
// demo=error, demo=flaky). On any other host this file is never requested.
//   demo=error  the first listener on each main collection, and on each
//               endpoint's event log, fails with permission-denied;
//               Try again succeeds.
//   demo=flaky  data loads, then those listeners drop after 4 seconds
//               (unavailable); Reconnect succeeds.
//   window.__wtSample.failNextWrites(n, code) makes the next n writes
//   reject, for checking busy states and failure messages.
//
// It stands in for Firebase Auth, Firestore and the Cloudflare worker so a
// developer can open the whole dashboard with made-up data. Everything lives
// in memory: writes re-fire the affected listeners and vanish on reload.
//
// Rules for fixtures (this file is in a public repo):
//   - every name, host, serial, token and address is invented;
//   - external IPs only from the documentation ranges 192.0.2.0/24,
//     198.51.100.0/24 and 203.0.113.0/24; MACs only 00:00:5E:00:53:xx;
//     emails only @example.com; ASNs only from 64496-64511;
//   - all times are relative to page load so ages always look right.
// New UI states should get a fixture here so they can be checked before
// they ship.

const H = 3600e3;
const D = 24 * H;
const MIN = 60e3;

const MAIN_COLLECTIONS = new Set(["agents", "clients", "install_tokens", "activity"]);

// ---------------------------------------------------------------------------
// Timestamp: same surface the page uses from Firestore's Timestamp
// (toDate, toMillis, seconds, nanoseconds, valueOf for comparisons).
// ---------------------------------------------------------------------------
export class SampleTimestamp {
  constructor(seconds, nanoseconds) {
    this.seconds = seconds;
    this.nanoseconds = nanoseconds;
  }
  static fromMillis(ms) {
    const seconds = Math.floor(ms / 1000);
    return new SampleTimestamp(seconds, Math.round((ms - seconds * 1000) * 1e6));
  }
  static now() { return SampleTimestamp.fromMillis(Date.now()); }
  toMillis() { return this.seconds * 1000 + Math.floor(this.nanoseconds / 1e6); }
  toDate() { return new Date(this.toMillis()); }
  isEqual(o) { return o instanceof SampleTimestamp && o.seconds === this.seconds && o.nanoseconds === this.nanoseconds; }
  // Firestore's Timestamp.valueOf returns a sortable string, not a number.
  valueOf() {
    const s = String(this.seconds + 62135596800).padStart(12, "0");
    return s + "." + String(this.nanoseconds).padStart(9, "0");
  }
  toJSON() { return { seconds: this.seconds, nanoseconds: this.nanoseconds }; }
}

const SERVER_TS = Object.freeze({ __sampleServerTimestamp: true });

function clone(v) {
  if (v === null || typeof v !== "object") return v;
  if (v instanceof SampleTimestamp) return v;
  if (v instanceof Date) return new Date(v.getTime());
  if (Array.isArray(v)) return v.map(clone);
  const out = {};
  for (const k of Object.keys(v)) out[k] = clone(v[k]);
  return out;
}

function resolveSentinels(v) {
  if (v === SERVER_TS) return SampleTimestamp.now();
  if (v === null || typeof v !== "object") return v;
  if (v instanceof SampleTimestamp || v instanceof Date) return v;
  if (Array.isArray(v)) return v.map(resolveSentinels);
  const out = {};
  for (const k of Object.keys(v)) {
    if (v[k] !== undefined) out[k] = resolveSentinels(v[k]);
  }
  return out;
}

// The worker writes through Firestore REST, and its jsToFsValue() stores
// any string shaped like an ISO time (with Z or an offset) as a
// timestampValue, nested maps and arrays included. The web SDK reads
// those back as Timestamp objects, not strings. workerShape() applies
// the same rule so sample documents the worker would have written look
// like production; documents the dashboard writes itself stay strings.
const ISO_TS_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:?\d{2})$/;
export function workerShape(v) {
  if (typeof v === "string") return ISO_TS_RE.test(v) ? SampleTimestamp.fromMillis(Date.parse(v)) : v;
  if (v === null || typeof v !== "object") return v;
  if (v instanceof SampleTimestamp || v instanceof Date) return v;
  if (Array.isArray(v)) return v.map(workerShape);
  const out = {};
  for (const k of Object.keys(v)) out[k] = workerShape(v[k]);
  return out;
}
// Activity types the worker logs for admin actions it carries out
// (the rest of the admin entries are written by the dashboard).
const WORKER_LOGGED_ADMIN_TYPES = new Set(["agent_decommissioned", "host_reassigned", "client_renamed", "force_update_requested", "logmein_enable_requested", "logmein_enable_cancelled"]);
function writtenByWorker(path, data) {
  if (/^agents\/[^/]+$/.test(path) || /^agents\/[^/]+\/history\/[^/]+$/.test(path)) return true;
  if (/^activity\/[^/]+$/.test(path)) {
    return (data && data.actor && data.actor.type === "agent") || WORKER_LOGGED_ADMIN_TYPES.has(data && data.type);
  }
  return false;
}

function isPlainObject(v) {
  return v !== null && typeof v === "object" && !Array.isArray(v)
    && !(v instanceof SampleTimestamp) && !(v instanceof Date);
}

function deepMerge(base, patch) {
  const out = isPlainObject(base) ? { ...base } : {};
  for (const k of Object.keys(patch)) {
    const pv = patch[k];
    out[k] = (isPlainObject(pv) && isPlainObject(out[k])) ? deepMerge(out[k], pv) : pv;
  }
  return out;
}

function getField(obj, fieldPath) {
  let cur = obj;
  for (const part of String(fieldPath).split(".")) {
    if (cur === null || typeof cur !== "object" || !(part in cur)) return undefined;
    cur = cur[part];
  }
  return cur;
}

function setField(obj, fieldPath, value) {
  const parts = String(fieldPath).split(".");
  let cur = obj;
  for (let i = 0; i < parts.length - 1; i++) {
    if (!isPlainObject(cur[parts[i]])) cur[parts[i]] = {};
    cur = cur[parts[i]];
  }
  cur[parts[parts.length - 1]] = value;
}

// Firestore orders values by type first, then by value.
function typeRank(v) {
  if (v === null) return 0;
  if (typeof v === "boolean") return 1;
  if (typeof v === "number") return 2;
  if (v instanceof SampleTimestamp || v instanceof Date) return 3;
  if (typeof v === "string") return 4;
  return 5;
}
function compareValues(a, b) {
  const ra = typeRank(a);
  const rb = typeRank(b);
  if (ra !== rb) return ra - rb;
  if (ra === 3) {
    const ma = a instanceof Date ? a.getTime() : a.toMillis();
    const mb = b instanceof Date ? b.getTime() : b.toMillis();
    return ma - mb;
  }
  if (ra === 1 || ra === 2) return Number(a) - Number(b);
  if (ra === 4) return a < b ? -1 : a > b ? 1 : 0;
  return 0;
}

function autoId() {
  const chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
  let s = "";
  for (let i = 0; i < 20; i++) s += chars[Math.floor(Math.random() * chars.length)];
  return s;
}

function permissionDenied() {
  const e = new Error("Missing or insufficient permissions.");
  e.name = "FirebaseError";
  e.code = "permission-denied";
  return e;
}

// ---------------------------------------------------------------------------
// Fake Firestore: in-memory store keyed by document path.
// Supports exactly the shapes index.html uses: doc / collection refs,
// query(collection, orderBy, limit, where), onSnapshot on docs and queries,
// getDoc, setDoc (with merge), updateDoc (dotted field paths), deleteDoc,
// addDoc, serverTimestamp.
// ---------------------------------------------------------------------------
class DocRef {
  constructor(path) {
    const segs = path.split("/");
    this.type = "document";
    this.path = path;
    this.id = segs[segs.length - 1];
    this.parentPath = segs.slice(0, -1).join("/");
  }
}
class ColRef {
  constructor(path) {
    const segs = path.split("/");
    this.type = "collection";
    this.path = path;
    this.id = segs[segs.length - 1];
  }
}
class SampleQuery {
  constructor(col, constraints) {
    this.type = "query";
    this.col = col;
    this.constraints = constraints;
  }
}

function joinPath(first, rest) {
  const base = (first && first.path) ? [first.path] : [];
  return base.concat(rest.map(String)).join("/");
}

function unavailable() {
  const e = new Error("Failed to get document because the client is offline.");
  e.name = "FirebaseError";
  e.code = "unavailable";
  return e;
}

function createFirestore(store, variant) {
  const listeners = new Set();
  let pending = new Set();
  let flushScheduled = false;
  // demo=error / demo=flaky fail only the FIRST listener on each target,
  // so "Try again" / "Reconnect" (which re-attaches) recovers.
  const failedOnce = new Set();
  // Test hook: failNextWrites(n, code) makes the next n writes reject.
  let writeFailures = [];
  // Test hook (v0.14.176): every setDoc / updateDoc / deleteDoc / addDoc
  // call counts here, so a read-only view (the TV wall) can be checked
  // for writes with __wtSample.writeCount().
  let writeCount = 0;
  const takeWriteFailure = () => {
    const code = writeFailures.shift();
    if (!code) return null;
    const e = new Error(`Simulated write failure (${code}).`);
    e.name = "FirebaseError";
    e.code = code;
    return e;
  };

  const db = { type: "firestore", sample: true };

  function docSnapshot(path) {
    const data = store.get(path);
    const ref = new DocRef(path);
    return {
      id: ref.id,
      ref,
      exists: () => data !== undefined,
      data: () => (data === undefined ? undefined : clone(data)),
      get: (f) => clone(getField(data, f)),
      metadata: { hasPendingWrites: false, fromCache: false },
    };
  }

  function runQuery(target) {
    const col = target.type === "query" ? target.col : target;
    const constraints = target.type === "query" ? target.constraints : [];
    let rows = [];
    for (const [path, data] of store) {
      if (new DocRef(path).parentPath === col.path) rows.push([path, data]);
    }
    for (const c of constraints) {
      if (c.kind !== "where") continue;
      rows = rows.filter(([, d]) => {
        const v = getField(d, c.field);
        switch (c.op) {
          case "==": return v !== undefined && compareValues(v, c.value) === 0;
          case "!=": return v !== undefined && compareValues(v, c.value) !== 0;
          case "<": return v !== undefined && compareValues(v, c.value) < 0;
          case "<=": return v !== undefined && compareValues(v, c.value) <= 0;
          case ">": return v !== undefined && compareValues(v, c.value) > 0;
          case ">=": return v !== undefined && compareValues(v, c.value) >= 0;
          case "in": return Array.isArray(c.value) && c.value.some(x => compareValues(v, x) === 0);
          case "array-contains": return Array.isArray(v) && v.some(x => compareValues(x, c.value) === 0);
          default: throw new Error(`sample Firestore: where op ${c.op} not supported`);
        }
      });
    }
    const orders = constraints.filter(c => c.kind === "orderBy");
    if (orders.length) {
      // Like Firestore: documents missing an orderBy field are left out.
      rows = rows.filter(([, d]) => orders.every(o => getField(d, o.field) !== undefined));
      rows.sort((a, b) => {
        for (const o of orders) {
          const cmp = compareValues(getField(a[1], o.field), getField(b[1], o.field));
          if (cmp) return o.dir === "desc" ? -cmp : cmp;
        }
        return a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0;
      });
    } else {
      rows.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
    }
    const lim = constraints.find(c => c.kind === "limit");
    if (lim) rows = rows.slice(0, lim.n);
    return rows;
  }

  function querySnapshot(target) {
    const docs = runQuery(target).map(([path]) => docSnapshot(path));
    return {
      docs,
      size: docs.length,
      empty: docs.length === 0,
      forEach: (cb) => docs.forEach(cb),
      metadata: { hasPendingWrites: false, fromCache: false },
    };
  }

  function snapshotFor(target) {
    return target.type === "document" ? docSnapshot(target.path) : querySnapshot(target);
  }

  function listenerMatches(l, path) {
    if (l.target.type === "document") return l.target.path === path;
    const col = l.target.type === "query" ? l.target.col : l.target;
    return new DocRef(path).parentPath === col.path;
  }

  function deliver(l) {
    if (!l.active) return;
    try { l.next(snapshotFor(l.target)); } catch (e) { console.error("[sample] listener threw", e); }
  }

  function flush() {
    flushScheduled = false;
    const paths = pending;
    pending = new Set();
    for (const l of listeners) {
      if (!l.active || l.silent) continue;
      for (const p of paths) {
        if (listenerMatches(l, p)) { deliver(l); break; }
      }
    }
  }

  function touched(path) {
    pending.add(path);
    if (!flushScheduled) {
      flushScheduled = true;
      setTimeout(flush, 0);
    }
  }

  function rootCollection(target) {
    const p = target.type === "query" ? target.col.path : target.path;
    return p.split("/")[0];
  }

  const api = {
    doc(first, ...rest) {
      const path = joinPath(first, rest);
      if (path.split("/").length % 2 !== 0) throw new Error(`sample Firestore: "${path}" is not a document path`);
      return new DocRef(path);
    },
    collection(first, ...rest) {
      const path = joinPath(first, rest);
      if (path.split("/").length % 2 !== 1) throw new Error(`sample Firestore: "${path}" is not a collection path`);
      return new ColRef(path);
    },
    query(col, ...constraints) {
      return new SampleQuery(col.type === "query" ? col.col : col, (col.constraints || []).concat(constraints));
    },
    where(field, op, value) { return { kind: "where", field, op, value }; },
    orderBy(field, dir = "asc") { return { kind: "orderBy", field, dir }; },
    limit(n) { return { kind: "limit", n }; },
    serverTimestamp() { return SERVER_TS; },

    onSnapshot(target, next, error) {
      if (next && typeof next === "object") { error = next.error; next = next.next; }
      const l = { target, next: next || (() => {}), error, active: true, silent: false };
      listeners.add(l);
      const key = target.type === "query" ? target.col.path : target.path;
      const firstMain = MAIN_COLLECTIONS.has(rootCollection(target)) && key.split("/").length === 1 && !failedOnce.has(key);
      // An endpoint's event log (v0.14.181): demo=error refuses the first
      // read per endpoint the way undeployed rules would; Try again works.
      const firstEvents = /^agents\/[^/]+\/events$/.test(key) && !failedOnce.has(key);
      const fail = (err) => {
        if (!l.active) return;
        l.active = false;
        listeners.delete(l);
        if (typeof l.error === "function") l.error(err);
        else console.error("[sample] Uncaught Error in snapshot listener:", err);
      };
      if (variant === "loading") {
        // Listener attaches, nothing ever arrives.
        l.silent = true;
      } else if (variant === "error" && (firstMain || firstEvents)) {
        // First attach fails like a rules rejection; Try again works.
        failedOnce.add(key);
        l.silent = true;
        setTimeout(() => fail(permissionDenied()), 0);
      } else if (variant === "flaky" && firstMain) {
        // Data arrives, then the connection drops after 4 seconds;
        // Reconnect works.
        failedOnce.add(key);
        setTimeout(() => deliver(l), 0);
        setTimeout(() => fail(unavailable()), 4000);
      } else {
        setTimeout(() => deliver(l), 0);
      }
      return () => { l.active = false; listeners.delete(l); };
    },

    getDoc(ref) {
      if (variant === "loading") return new Promise(() => {});
      return Promise.resolve(docSnapshot(ref.path));
    },

    setDoc(ref, data, opts) {
      writeCount++;
      const wf = takeWriteFailure();
      if (wf) return new Promise((_, reject) => setTimeout(() => reject(wf), 600));
      const resolved = resolveSentinels(data);
      const prev = store.get(ref.path);
      store.set(ref.path, (opts && opts.merge && prev) ? deepMerge(prev, resolved) : resolved);
      touched(ref.path);
      return Promise.resolve();
    },

    updateDoc(ref, data) {
      writeCount++;
      const wf = takeWriteFailure();
      if (wf) return new Promise((_, reject) => setTimeout(() => reject(wf), 600));
      const prev = store.get(ref.path);
      if (prev === undefined) {
        const e = new Error(`No document to update: ${ref.path}`);
        e.name = "FirebaseError";
        e.code = "not-found";
        return Promise.reject(e);
      }
      const next = clone(prev);
      const resolved = resolveSentinels(data);
      for (const k of Object.keys(resolved)) setField(next, k, resolved[k]);
      store.set(ref.path, next);
      touched(ref.path);
      return Promise.resolve();
    },

    deleteDoc(ref) {
      writeCount++;
      const wf = takeWriteFailure();
      if (wf) return new Promise((_, reject) => setTimeout(() => reject(wf), 600));
      store.delete(ref.path);
      touched(ref.path);
      return Promise.resolve();
    },

    addDoc(col, data) {
      const ref = new DocRef(`${col.path}/${autoId()}`);
      return api.setDoc(ref, data).then(() => ref);
    },
  };

  // Test hook (sample mode only): the next n Firestore writes reject
  // after a short delay with the given error code, so busy states and
  // failure messages can be checked.
  const failNextWrites = (n = 1, code = "unavailable") => {
    writeFailures = Array.from({ length: Math.max(0, n) }, () => code);
    return writeFailures.length;
  };
  return { db, api, failNextWrites, writeCount: () => writeCount, _listeners: listeners };
}

// ---------------------------------------------------------------------------
// Fake auth: a signed-in "Sample Admin". No Firebase Auth call is made.
// ---------------------------------------------------------------------------
function createAuth() {
  const user = {
    uid: "sample-admin",
    email: "sample.admin@example.com",
    displayName: "Sample Admin",
    photoURL: null,
    emailVerified: true,
    isAnonymous: false,
    providerData: [],
    getIdToken: async () => "sample-id-token-not-real",
  };
  const callbacks = new Set();
  const auth = { name: "sample-auth", currentUser: user };
  const fire = () => { for (const cb of callbacks) cb(auth.currentUser); };
  const fns = {
    onAuthStateChanged(_auth, cb) {
      callbacks.add(cb);
      setTimeout(() => { if (callbacks.has(cb)) cb(auth.currentUser); }, 0);
      return () => callbacks.delete(cb);
    },
    // Sign out shows the real sign-in screen; "Sign in with Google" then
    // signs straight back in as Sample Admin without any popup.
    signOut() {
      auth.currentUser = null;
      setTimeout(fire, 0);
      return Promise.resolve();
    },
    signInWithPopup() {
      auth.currentUser = user;
      setTimeout(fire, 0);
      return Promise.resolve({ user });
    },
  };
  return { auth, fns, user };
}

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------
const LATEST_AGENT = "0.14.57";
// First agent version that acts on Turn LogMeIn on (worker constant).
const LMI_ENABLE_MIN_AGENT = "0.14.56";

function buildFixtures(now) {
  const iso = (ago) => new Date(now - ago).toISOString();
  const ahead = (ms) => new Date(now + ms).toISOString();
  const ts = (ago) => SampleTimestamp.fromMillis(now - ago);
  const pad = (n) => String(n).padStart(2, "0");
  const cim = (ago) => {
    const d = new Date(now - ago);
    return `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}`;
  };
  const docs = new Map();
  const put = (path, data) => docs.set(path, data);
  const ADMIN = "sample.admin@example.com";
  const TECH = "alex.tech@example.com";

  // ----- clients -----
  const clients = {
    nwd: { id: "sample-client-northwind", name: "Northwind Dental (sample)", notes: "Two-chair dental office. Front desk opens at 7:30.", helpDeskUrl: "https://helpdesk.example.com/northwind", sentinelOneToken: "SAMPLE-S1-SITE-TOKEN-NORTHWIND-NOT-REAL", createdAt: iso(420 * D), createdBy: ADMIN },
    hsl: { id: "sample-client-harbor", name: "Harbor Street Law (sample)", notes: "Hyper-V host with three guests. Partners travel with laptops.", helpDeskUrl: "https://helpdesk.example.com/harbor-street", sentinelOneToken: "SAMPLE-S1-SITE-TOKEN-HARBOR-NOT-REAL", createdAt: iso(380 * D), createdBy: ADMIN,
      // Contacts and links (v0.14.189): shown in the documentation pack.
      details: { contactName: "Dana Example", phone: "555-0142", email: "office@example.com", address: "100 Example Street, Harbor Town", isp: "Sample Cable Co", circuitId: "SAMPLE-CIRCUIT-0001",
        links: [{ label: "Client portal", url: "https://portal.example.com/harbor-street" }, { label: "Case management app", url: "https://cases.example.com/hsl" }] },
      detailsUpdatedAt: iso(12 * D), detailsUpdatedBy: ADMIN },
    bvp: { id: "sample-client-bluevalley", name: "Blue Valley Pediatric Dentistry (sample)", notes: null, createdAt: iso(300 * D), createdBy: TECH },
    crf: { id: "sample-client-cedar", name: "Cedar Ridge Farm Supply (sample)", notes: "Shop floor endpoints use shared logins.", createdAt: iso(250 * D), createdBy: TECH },
    lrv: { id: "sample-client-longname", name: "The Lakeside Regional Cooperative of Independent Veterinary Clinics and Animal Hospitals (sample)", notes: "Very long client name on purpose: checks wrapping in the table, the drawer subhead and the client filter.", helpDeskUrl: "https://helpdesk.example.com/a/very/long/path/for/the/lakeside/regional/veterinary/cooperative/portal", createdAt: iso(90 * D), createdBy: ADMIN },
    qpb: { id: "sample-client-quietpines", name: "Quiet Pines Bookkeeping (sample)", notes: "Signed last week. No agents installed yet.", createdAt: iso(5 * D), createdBy: ADMIN },
  };
  for (const c of Object.values(clients)) {
    const { id, ...rest } = c;
    put(`clients/${id}`, rest);
  }

  // ----- install tokens (doc id = hash; these are fake hashes) -----
  const tokHash = (n) => `sample${String(n).padStart(2, "0")}-hash-not-real-${"0".repeat(36)}`;
  const tokens = [
    [clients.nwd, { label: "Initial", createdAt: iso(420 * D), createdBy: ADMIN, revoked: false }],
    [clients.hsl, { label: "Initial rollout", createdAt: iso(380 * D), createdBy: ADMIN, revoked: false }],
    [clients.hsl, { label: "Laptop refresh 2025", createdAt: iso(200 * D), createdBy: TECH, revoked: true, revokedAt: iso(120 * D), revokedBy: ADMIN }],
    // Legacy-shaped token doc: no label, no createdAt, no createdBy.
    [clients.hsl, { revoked: false }],
    [clients.bvp, { label: "Initial", createdAt: iso(300 * D), createdBy: TECH, revoked: false }],
    [clients.crf, { label: "Initial", createdAt: iso(250 * D), createdBy: TECH, revoked: false }],
    [clients.lrv, { label: "Initial", createdAt: iso(90 * D), createdBy: ADMIN, revoked: false }],
    [clients.qpb, { label: "Initial", createdAt: iso(5 * D), createdBy: ADMIN, revoked: false }],
  ];
  tokens.forEach(([c, t], i) => put(`install_tokens/${tokHash(i + 1)}`, { clientId: c.id, clientName: c.name, label: null, ...t }));

  // ----- settings -----
  put("settings/webhook", { url: "https://hooks.example.com/watchtower-sample", updatedAt: iso(30 * D), updatedBy: ADMIN });
  put("settings/agentVersion", {
    version: LATEST_AGENT,
    downloadUrl: `https://example.com/sample/Watchtower-Setup-${LATEST_AGENT}.exe`,
    sha256: "0123456789abcdef".repeat(4),
    notes: "Sample release notes. Not a real build.",
    skipVersions: ["0.14.50"],
    updatedAt: iso(12 * D),
    updatedBy: ADMIN,
  });
  put("settings/notifications", { intake: true, ipChange: true, omsaWarning: true, diskLow: false, backupDiskAged: true, backupFailure: true, uninstall: true, webhookIpChange: false, webhookAgentUpdated: false,
    // Dell hardware alerts: only power supply chat messages turned on.
    hardwareAlerts: { power: { webhook: true } }, updatedAt: iso(40 * D), updatedBy: ADMIN });
  // settings/backupDiskAge and settings/alertSnooze are left out on purpose
  // so the default threshold and "no fleet snooze" paths render.

  // ----- small builders -----
  let macSeq = 1;
  const mac = () => `00:00:5E:00:53:${(macSeq++ & 0xff).toString(16).toUpperCase().padStart(2, "0")}`;
  const nic = (ip, o = {}) => ({
    description: o.description || "Example Gigabit Network Connection",
    name: o.name || "Ethernet",
    mac: mac(),
    speedMbps: o.speedMbps === undefined ? 1000 : o.speedMbps,
    ipv4: ip ? [ip] : [],
    ipv6: [],
    gateways: o.gateways || [ip ? ip.replace(/\.\d+$/, ".1") : "10.0.0.1"],
    dnsServers: o.dns || ["10.0.0.10"],
    dhcpEnabled: o.dhcp !== false,
    dhcpServer: o.dhcp === false ? null : "10.0.0.10",
    interfaceIndex: 4,
  });
  let drvSeq = 1;
  const drive = (model, sizeGB, o = {}) => ({
    model, interfaceType: o.iface || "SCSI", sizeGB, serial: `SAMPLE-DRV-${String(drvSeq++).padStart(4, "0")}`,
    status: o.status || "OK", partitions: o.partitions || 3,
    firmwareRevision: o.fw || "SMPL01", manufacturer: o.mfr || "(Standard disk drives)",
    vendorId: o.vendorId || null, productId: o.productId || null, pnpDeviceId: null,
  });
  const vol = (letter, sizeGB, freeGB, o = {}) => ({ letter, label: o.label || (letter === "C:" ? "OS" : "Data"), filesystem: o.fs || "NTFS", type: o.type || "Local Disk", sizeGB, freeGB });
  const SOFTWARE_NAMES = [
    ["Sample Browser", "Sample Software Co."], ["Example Office Suite", "Example Software Inc."], ["Contoso PDF Viewer", "Contoso Ltd."],
    ["Fabrikam Imaging Bridge", "Fabrikam Inc."], ["Sample Runtime Libraries", "Sample Software Co."], ["Example Practice Manager", "Example Software Inc."],
    ["Contoso Scanner Driver", "Contoso Ltd."], ["Sample Archive Tool", "Sample Software Co."], ["Example Media Player", "Example Software Inc."],
    ["Fabrikam Label Printer Utility", "Fabrikam Inc."], ["Sample Remote Help", "Sample Software Co."], ["Example Chat", "Example Software Inc."],
  ];
  const software = (n) => {
    const installed = [];
    for (let i = 0; i < n; i++) {
      const [name, publisher] = SOFTWARE_NAMES[i % SOFTWARE_NAMES.length];
      const suffix = i >= SOFTWARE_NAMES.length ? ` (component ${Math.floor(i / SOFTWARE_NAMES.length) + 1})` : "";
      installed.push({ name: name + suffix, version: `${1 + (i % 9)}.${i % 7}.${100 + i}`, publisher, installDate: "20250314", scope: "machine" });
    }
    return { count: installed.length, installed };
  };
  // Dental software (v0.14.193). Product names are real (they are what the
  // dashboard looks for); every client, host and date is invented.
  // app(): one Uninstall entry. modAgo = when its uninstall key last
  // changed; only agent 0.14.59+ sends that (modifiedAt), so endpoints on
  // older agents get null and the dashboard says "Needs agent 0.14.59".
  // s.apps adds entries to the installed list; s.dental is the agent's own
  // dental list (agent 0.14.59+), used for programs found by file.
  const ymd = (ago) => { const d = new Date(now - ago); return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}`; };
  const app = (name, version, publisher, installedAgo, modAgo) => ({ name, version, publisher, installDate: installedAgo == null ? null : ymd(installedAgo), modifiedAt: modAgo == null ? null : iso(modAgo), installLocation: null, scope: "machine" });
  const withDental = (sw, s) => {
    const v = String(s.agentVersion || LATEST_AGENT).split(".").map(Number);
    const newAgent = v[0] > 0 || v[1] > 14 || (v[1] === 14 && v[2] >= 59);
    const installed = [...sw.installed, ...(s.apps || [])].map(i => {
      const out = { ...i };
      if (newAgent) { out.modifiedAt = i.modifiedAt === undefined ? iso(240 * D) : i.modifiedAt; if (!("installLocation" in out)) out.installLocation = null; }
      else { delete out.modifiedAt; delete out.installLocation; }
      return out;
    }).sort((x, y) => x.name.toLowerCase().localeCompare(y.name.toLowerCase()));
    return { count: installed.length, installed, ...(newAgent && s.dental ? { dental: s.dental } : {}) };
  };
  const hotfixes = (n) => {
    const recent = [];
    for (let i = 0; i < Math.min(n, 12); i++) recent.push({ id: `KB99901${String(n - i).padStart(2, "0")}`, description: i % 3 ? "Update" : "Security Update", installedOn: iso((i * 9 + 3) * D).slice(0, 10), installedBy: "NT AUTHORITY\\SYSTEM" });
    return { total: n, recent };
  };
  const updateItem = (n, severity, o = {}) => ({
    title: o.title || `2026-12 Sample Cumulative Update for Windows (KB99902${String(n).padStart(2, "0")})`,
    kb: `KB99902${String(n).padStart(2, "0")}`, severity, category: o.category || "Security Updates",
    sizeMB: o.sizeMB || 312, sizeBytes: (o.sizeMB || 312) * 1048576, releaseDate: iso((n + 2) * D).slice(0, 10),
  });
  const wuPatched = () => ({ pendingCount: 0, severityBreakdown: {}, rebootRequired: false, updates: [] });
  const wuPending = (sev, reboot = false) => {
    const updates = [];
    let n = 1;
    for (const [s, count] of Object.entries(sev)) for (let i = 0; i < count; i++) updates.push(updateItem(n++, s, s === "Unspecified" ? { category: "Definition Updates", title: `Sample Defender definition update (KB99902${String(n).padStart(2, "0")})`, sizeMB: 0 } : {}));
    return { pendingCount: updates.length, severityBreakdown: sev, rebootRequired: reboot, updates };
  };
  // Pending updates in the exact shape the agent sends (title, severity,
  // category, sizeMB, isBeta; no KB field, so the dashboard reads the KB
  // from the title). category is the FIRST of the update's categories,
  // which can be a product group rather than a type (the "Windows 11"
  // row). wuMixed: real severities, a size over 1 GB, a long title, a
  // title without a KB, and more pending than listed. wuNoSeverity:
  // Windows gave no severity for any of them.
  const wuRow = (title, severity, category, sizeMB) => ({ title, severity, category, sizeMB, isBeta: false });
  const wuMixed = () => {
    const updates = [
      wuRow("Windows Malicious Software Removal Tool x64 - v5.999 (KB9990313)", "Unspecified", "Windows 11", 86.2),
      wuRow("2026-12 Cumulative Update for Windows 11 Version 24H2 for x64-based Systems (KB9990311) (26100.9999)", "Critical", "Security Updates", 3421.7),
      wuRow("2026-12 Security Update for Example Framework 4.8.1 for Windows 11 Version 24H2 (KB9990312)", "Important", "Security Updates", 185.1),
      wuRow("2026-12 Dynamic Cumulative Update for Windows 11 Version 24H2 for x64-based Systems, with an unusually long servicing stack note for the sample (KB9990315)", "Moderate", "Update Rollups", 642),
      wuRow("Security Intelligence Update for Microsoft Defender Antivirus - KB9990314 (Version 1.999.123.0) - Current Channel (Broad)", "Unspecified", "Definition Updates", 1.3),
      wuRow("Update for Example Runtime (KB9990316)", "Unspecified", "Updates", 12.4),
      wuRow("Example Office Suite 2026 add-in compatibility update", "Unspecified", "Feature Packs", 4.2),
    ];
    return { pendingCount: 9, severityBreakdown: { Critical: 1, Important: 1, Moderate: 1, Unspecified: 6 }, categoryBreakdown: {}, rebootRequired: false, updates };
  };
  const wuNoSeverity = () => {
    const updates = [
      wuRow("Windows Malicious Software Removal Tool x64 - v5.999 (KB9990321)", "Unspecified", "Windows 10, version 1903 and later", 86.2),
      wuRow("2026-11 Cumulative Update for Windows 10 Version 22H2 for x64-based Systems (KB9990322) (19045.9999)", "Unspecified", "Security Updates", 22051.6),
      wuRow("2026-12 Example Framework Security Update for Windows 10 Version 22H2 (KB9990323)", "Unspecified", "Security Updates", 185.1),
      wuRow("Update for Example Runtime (KB9990324)", "Unspecified", "Updates", 9.4),
      wuRow("2026-12 Servicing Stack Update for Windows 10 Version 22H2 (KB9990325)", "Unspecified", "Critical Updates", 14.8),
    ];
    return { pendingCount: 5, severityBreakdown: { Unspecified: 5 }, categoryBreakdown: {}, rebootRequired: false, updates };
  };
  const defender = (mode) => {
    if (mode === "absent") return undefined;
    const base = { enabled: true, realtimeOn: true, serviceEnabled: true, definitionsVersion: "1.999.123.0", definitionsUpdated: iso(6 * H), lastQuickScan: iso(20 * H), lastFullScan: iso(9 * D), engineVersion: "1.1.99999.1", productVersion: "4.18.99999.1" };
    if (mode === "realtime-off") return { ...base, realtimeOn: false };
    if (mode === "passive") return { ...base, enabled: false, realtimeOn: false, lastFullScan: null };
    if (mode === "stale-defs") return { ...base, definitionsVersion: "1.990.001.0", definitionsUpdated: iso(19 * D) };
    return base;
  };
  const admins = (host, o = {}) => ({
    members: o.members || [
      { name: `${host}\\Administrator`, type: "user", principalSource: "Local" },
      { name: "SAMPLEDOM\\Domain Admins", type: "group", principalSource: "ActiveDirectory" },
    ],
    builtinAdministratorEnabled: !!o.builtinEnabled,
    usedAdsiFallback: !!o.adsi,
  });
  const ISPS = [
    { isp: "Example Fiber", ispRaw: "EXAMPLE-FIBER-64500", asn: "64500", geo: "Sample City, Example State, US", lat: 39.1, lng: -94.6, cfColo: "SMP1" },
    { isp: "Sample Cable Co", ispRaw: "SAMPLE-CABLE-64501", asn: "64501", geo: "Harbor Town, Example State, US", lat: 41.5, lng: -81.7, cfColo: "SMP2" },
    { isp: "Demo Wireless Broadband", ispRaw: "DEMO-WISP-64502", asn: "64502", geo: "Valley View, Example State, US", lat: 35.1, lng: -106.6, cfColo: "SMP3" },
  ];
  // o.noMeta: a speed result from after Cloudflare stopped answering the
  // agent's /meta call, so it has no ISP name, location or coordinates.
  const speed = (ispIdx, o = {}) => {
    if (o.state === "testing") return { downloadMbps: null, uploadMbps: null, latencyMs: null, tested_at: null, error: null };
    const meta = o.noMeta ? {} : ISPS[ispIdx];
    if (o.state === "failed") return { ...meta, downloadMbps: null, uploadMbps: null, latencyMs: null, tested_at: iso(2 * D), error: "speed test timed out after 30 s (sample)" };
    return { ...meta, downloadMbps: o.down || 212.4, uploadMbps: o.up || 38.9, latencyMs: o.lat || 14.2, tested_at: iso(o.testedAgo || 3 * D), error: null };
  };
  // Top-level ipGeo as the worker writes it at check-in (from Cloudflare's
  // view of the connection). Same shape as ipGeoFromCf in the worker.
  const ipGeo = (p, checkinAgo = 2 * H) => ({
    isp: p.isp, ispRaw: p.ispRaw, asn: p.asn,
    city: p.city, region: p.region, country: p.country,
    geo: [p.city, p.region, p.country].filter(Boolean).join(", "),
    lat: p.lat, lng: p.lng, colo: p.colo, at: iso(checkinAgo),
  });
  const IPGEO_EXAMPLE_FIBER = { isp: "Example Fiber", ispRaw: "EXAMPLE-FIBER-64500", asn: 64500, city: "Sample City", region: "Example State", country: "US", lat: 39.1, lng: -94.6, colo: "SMP1" };
  const IPGEO_SAMPLE_CABLE = { isp: "Sample Cable Co", ispRaw: "SAMPLE-CABLE-64501", asn: 64501, city: "Harbor Town", region: "Example State", country: "US", lat: 41.5, lng: -81.7, colo: "SMP2" };
  // A laptop that moved: its last speed test still shows the old provider
  // and town, the check-in shows where it is connecting from now.
  const IPGEO_EXAMPLE_MOBILE = { isp: "Example Mobile", ispRaw: "EXAMPLE-MOBILE-64503", asn: 64503, city: "Lakeside", region: "Example State", country: "US", lat: 44.9, lng: -93.2, colo: "SMP4" };
  const outage = (startAgo, durMs, reason = "internet_down") => ({
    startedAt: iso(startAgo), endedAt: iso(startAgo - durMs), durationSec: Math.round(durMs / 1000), reason, attempts: Math.max(1, Math.round(durMs / (5 * MIN))),
  });
  const OS = {
    w11: { name: "Microsoft Windows 11 Pro", version: "10.0.22631", build: "22631" },
    w10: { name: "Microsoft Windows 10 Pro", version: "10.0.19045", build: "19045" },
    s2022: { name: "Microsoft Windows Server 2022 Standard", version: "10.0.20348", build: "20348" },
    s2019: { name: "Microsoft Windows Server 2019 Standard", version: "10.0.17763", build: "17763" },
    s2016: { name: "Microsoft Windows Server 2016 Standard", version: "10.0.14393", build: "14393" },
    s2012: { name: "Microsoft Windows Server 2012 R2 Standard", version: "6.3.9600", build: "9600" },
  };
  const HW = {
    optiplex: { manufacturer: "Dell Inc.", model: "OptiPlex 7090" },
    latitude: { manufacturer: "Dell Inc.", model: "Latitude 5440" },
    t340: { manufacturer: "Dell Inc.", model: "PowerEdge T340" },
    t150: { manufacturer: "Dell Inc.", model: "PowerEdge T150" },
    r650: { manufacturer: "Dell Inc.", model: "PowerEdge R650" },
    t330: { manufacturer: "Dell Inc.", model: "PowerEdge T330" },
    generic: { manufacturer: "Example Computers", model: "EX-Tower 400" },
    genericLaptop: { manufacturer: "Sample Systems", model: "SampleBook 14 G3" },
    hyperv: { manufacturer: "Microsoft Corporation", model: "Virtual Machine", hypervisor: "Microsoft Hyper-V" },
    vmware: { manufacturer: "VMware, Inc.", model: "VMware7,1", hypervisor: "VMware" },
  };

  // Build one /agents doc from a compact spec. Everything not given gets a
  // healthy default so each spec only lists what makes that host special.
  const agentIds = {};
  function endpoint(s) {
    const id = `sample-${s.host.toLowerCase()}`;
    agentIds[s.host] = id;
    // client: null = a machine installed with the old shared token, so
    // it has no client yet (the drawer's client picker glows for it).
    const client = s.client === null ? { id: null, name: null } : clients[s.client];
    const hw = HW[s.hw || "optiplex"];
    const os = OS[s.os || "w11"];
    const checkinAgo = s.checkinAgo === undefined ? 2 * H : s.checkinAgo;
    const collectedAgo = s.collectedAgo === undefined ? checkinAgo : s.collectedAgo;
    const c = s.cDrive || [237, 141];
    const cPct = Math.round((c[1] / c[0]) * 100);
    const ramGB = s.ramGB || 16;
    const report = {
      collectedAt: iso(collectedAgo),
      collectionMs: s.collectionMs || 21450,
      system: {
        hostname: s.host,
        workgroup: s.domain || "WORKGROUP",
        partOfDomain: !!s.domain,
        manufacturer: hw.manufacturer,
        model: hw.model,
        isVirtual: !!hw.hypervisor,
        hypervisor: hw.hypervisor || null,
        isHypervisor: !!s.isHypervisor,
        ...(s.physicalHost ? { physicalHost: s.physicalHost } : {}),
        serviceTag: hw.hypervisor ? "SAMPLE-VM-UUID-0000" : (s.tag || ""),
        biosVersion: "1.2.3",
        biosDate: "20240115",
        os: { ...os, installDate: cim(s.osAge || 500 * D), lastBoot: cim(s.uptime || 3 * D + 4 * H), edition: 48, architecture: "64-bit" },
        cpu: { name: s.cpu || "Example Core i7-11700 @ 2.50GHz", cores: 8, logicalProcessors: 16, speedMhz: 2500, socketCount: 1 },
        memory: { totalGB: ramGB, modules: [{ slot: "DIMM1", sizeGB: ramGB, speedMhz: 3200, manufacturer: "Example Memory" }] },
        tpm: s.tpm === false ? { present: false } : { present: true, enabled: true, activated: true, specVersion: "2.0, 0, 1.59" },
      },
      network: { externalIp: s.ext, nics: s.nics || [nic(s.int)], _source: "Get-NetAdapter", _diagnostics: {} },
      storage: {
        drives: s.drives || [drive("Example NVMe SSD 256GB", 238.47, { vendorId: "SMPL", productId: "NVME256" })],
        volumes: s.volumes || [vol("C:", c[0], c[1])],
      },
      software: withDental(software(s.softwareCount || 34), s),
      hotfixes: hotfixes(s.hotfixCount || 41),
      users: { accounts: [{ name: "Administrator", fullName: "", disabled: !s.builtinEnabled, lockout: false, passwordExpires: false, passwordRequired: true, sid: "S-1-5-21-0-0-0-500", sidType: 1 }] },
      usb: { devices: s.usb || [], count: (s.usb || []).length },
      windowsUpdates: s.wu || wuPatched(),
      speed: s.speed === null ? undefined : (s.speed || speed(s.isp || 0)),
      ...(s.admins === undefined ? { localAdmins: admins(s.host) } : (s.admins === null ? {} : { localAdmins: s.admins })),
      ...(defender(s.defender || "on") ? { defender: defender(s.defender || "on") } : {}),
      ...(s.probes || {}),
    };
    if (report.speed === undefined) delete report.speed;
    const doc = {
      pcId: id,
      hostname: s.host,
      client: client.name,
      clientId: client.id,
      helpDeskUrl: client.helpDeskUrl || null,
      tokenLegacy: s.client === null,
      agentVersion: s.agentVersion || LATEST_AGENT,
      lastCheckin: iso(checkinAgo),
      installedAt: iso(s.installedAgo || 200 * D),
      externalIp: s.ext,
      externalIpChangedAt: iso(s.ipChangedAgo || 60 * D),
      internalIp: s.int,
      physicalHost: s.physicalHost ? s.physicalHost.name : null,
      omsaFirstWarnAt: null,
      cDriveSizeGB: c[0],
      cDriveFreeGB: c[1],
      cDriveFreePct: cPct,
      cDriveLowFirstWarnAt: cPct < 10 ? iso(4 * D) : null,
      backupDiskAgeFirstWarnAt: null,
      omsaLastNotifiedAt: null,
      cDriveLowLastNotifiedAt: cPct < 10 ? iso(4 * D) : null,
      wsbLastNotifiedAt: null,
      backupDiskAgeLastNotifiedAt: null,
      intakeFirstSeenAt: iso(s.installedAgo || 200 * D),
      intakeEmailSent: true,
      wsbPendingFailures: [],
      monitorWsb: true,
      monitorOmsa: true,
      monitorDisk: true,
      alertsSnoozeUntil: null,
      lifecycle: "active",
      offlinePeriods: s.outages || [],
      lastFailureKind: null,
      reportCollectedAt: iso(collectedAgo),
      report,
      ...(s.ipGeo ? { ipGeo: ipGeo(s.ipGeo, checkinAgo) } : {}),
      ...(s.top || {}),
    };
    if (s.noOfflineHistory) delete doc.offlinePeriods;
    put(`agents/${id}`, doc);
    if (s.config) {
      put(`agents/${id}/config/current`, {
        enabled: true, emailEnabled: true, webhookEnabled: null, webhookUrl: null, uninstall: false,
        autoUpdate: true, clientIdOverride: null, updatedAt: iso(20 * D), updatedBy: ADMIN, ...s.config,
      });
    }
    return id;
  }

  // ----- probe builders -----
  const idrac = (state = "running") => ({ installed: true, version: "5.3.0.0", serviceName: "dcismeng", serviceState: state });
  // o.state: "running" (default), "stopped", "disabled", or null for a
  // service the agent could not read (the dashboard shows State unknown).
  // startType (agent 0.14.56+) follows the state unless o.startType says
  // otherwise; o.startType: null leaves it out, like an older agent.
  const LMI_START = { running: "auto", stopped: "manual", disabled: "disabled" };
  const lmi = (desc, o = {}) => {
    const st = "state" in o ? o.state : "running";
    const startType = "startType" in o ? o.startType : (LMI_START[st] || null);
    return { installed: true, version: "4.1.99999", serviceState: st, ...(startType === null ? {} : { startType }), guardianServiceState: o.guardian || "running", description: desc, descriptionSource: desc ? "HKLM\\SOFTWARE\\LogMeIn\\V5\\Gui (sample)" : null };
  };
  const s1 = (state = "running", version = "24.1.2.6") => ({ installed: true, version, serviceState: state, helperServiceState: state });
  const omsaOk = () => ({
    installed: true, version: "11.0.0.0", healthRollup: "ok",
    controllers: [{ id: "0", name: "PERC H330 Adapter (sample)", firmware: "25.5.9.0001", driver: "6.604.06.00", status: "Ok" }],
    virtualDisks: [{ id: "0", name: "OS", layout: "RAID-1", size: "446.63 GB", state: "Ready", status: "Ok", controllerId: "0" }],
    physicalDisks: [
      { id: "0:1:0", name: "Physical Disk 0:1:0", controllerId: "0", product: "Example SSD 480GB", vendor: "EXAMPLE", serial: "SAMPLE-PD-0001", capacity: "446.63 GB", status: "Ok", predictiveFailure: "No" },
      { id: "0:1:1", name: "Physical Disk 0:1:1", controllerId: "0", product: "Example SSD 480GB", vendor: "EXAMPLE", serial: "SAMPLE-PD-0002", capacity: "446.63 GB", status: "Ok", predictiveFailure: "No" },
    ],
  });
  // Dell hardware (report.omsa.hardware, agent 0.14.59+). hwPart builds
  // one omreport row; hwAllOk is a healthy T150-sized server, hwFailing
  // the same layout with a pre-failure DIMM and a lost power supply
  // (which also loses power supply redundancy). Not-OK parts come first,
  // the way the agent sends them.
  const HW_AGENT = "0.14.59";
  const hwPart = (category, name, status, state, detail) => ({ category, name, status, state: state || null, detail: detail || null });
  const hwHealthyParts = (o = {}) => [
    ...["DIMM_A1", "DIMM_A2", "DIMM_B1", "DIMM_B2", ...(o.withB3 ? ["DIMM_B3"] : [])].map(n => hwPart("memory", n, "ok", "Ok", "16 GB DDR4 3200 MT/s (sample)")),
    hwPart("power", "PS 1", "ok", "Present", "495 W, AC input 230 V (sample)"),
    ...(o.withPs2 ? [hwPart("power", "PS 2", "ok", "Present", "495 W, AC input 230 V (sample)"), hwPart("power", "PSU redundancy", "ok", "Full")] : []),
    ...["System Board Fan1", "System Board Fan2", "System Board Fan3", "System Board Fan4"].map((n, i) => hwPart("fan", n, "ok", "Ok", `${5280 + i * 120} RPM (sample)`)),
    hwPart("fan", "Fan redundancy", "ok", "Full"),
    hwPart("temperature", "System Board Inlet Temp", "ok", "Ok", "22 C, warning above 42 C (sample)"),
    hwPart("temperature", "System Board Exhaust Temp", "ok", "Ok", "34 C, warning above 70 C (sample)"),
    hwPart("temperature", "CPU1 Temp", "ok", "Ok", "48 C, warning above 89 C (sample)"),
    hwPart("voltage", "System Board 3.3V PG", "ok", "Good"),
    hwPart("voltage", "PS1 Voltage 1", "ok", "Ok", "230 V (sample)"),
    hwPart("processor", "CPU1", "ok", "Present", "Example Xeon, 6 cores (sample)"),
    hwPart("battery", "System Board CMOS Battery", "ok", "Present"),
    hwPart("battery", "PERC1 ROMB Battery", "ok", "Ready"),
    hwPart("intrusion", "Main chassis intrusion", "ok", "Not breached"),
    hwPart("storage", "PERC H330 Adapter (sample)", "ok", "Ok"),
  ];
  const hwCats = (over = {}) => ({ memory: "ok", power: "ok", fan: "ok", temperature: "ok", voltage: "ok", processor: "ok", battery: "ok", intrusion: "ok", storage: "ok", ...over });
  const hwAllOk = (ago) => ({ collectedAt: iso(ago), source: "omsa", overall: "ok", categories: hwCats(), components: hwHealthyParts({ withB3: true, withPs2: true }) });
  const hwFailing = (ago) => ({
    collectedAt: iso(ago), source: "omsa", overall: "critical",
    categories: hwCats({ memory: "warning", power: "critical" }),
    components: [
      hwPart("power", "PS 2", "critical", "Lost", "Power supply detected a failure: AC input lost (sample)"),
      hwPart("power", "PSU redundancy", "critical", "Lost", "Only one power supply is running (sample)"),
      hwPart("memory", "DIMM_B3", "warning", "Non-critical", "Pre-failure: correctable error rate over the limit (sample)"),
      ...hwHealthyParts(),
    ],
  });
  const wsbJob = (ago, result, err) => ({ startTime: iso(ago), jobType: "Backup", result, jobState: "Completed", errorDescription: err || null });

  // ---------------------------------------------------------------------
  // Northwind Dental
  // ---------------------------------------------------------------------
  endpoint({
    host: "NWD-FRONT-01", client: "nwd", tag: "SAMPLE1", int: "10.20.0.21", ext: "203.0.113.10", isp: 0,
    // ISP and location come only from the check-in; the speed result has none.
    ipGeo: IPGEO_EXAMPLE_FIBER, speed: speed(0, { noMeta: true }),
    probes: { logmein: lmi("NWD-FRONT-01"), sentinelone: s1("running") },
    // Turn LogMeIn on worked two days ago (the drawer shows the result line).
    config: { enableLogmein: false, enableLogmeinRequestedAt: ts(2 * D + 2 * H), enableLogmeinRequestedBy: ADMIN, enableLogmeinDeliveredAt: ts(2 * D + 10 * MIN) },
    top: { logmeinEnableResult: {
      at: iso(2 * D + 5 * MIN), ok: true, receivedAt: iso(2 * D),
      before: { state: "stopped", startType: "disabled" }, after: { state: "running", startType: "auto" },
      steps: ["Set LogMeIn to start automatically", "Started LogMeIn", "LogMeIn is running"], error: null,
    } },
    defender: "passive",
    outages: [outage(6 * D, 12 * MIN, "internet_down")],
    usb: [{ product: "Example_USB_Flash_Drive", serial: "SAMPLE-USB-0001", friendlyName: "Example USB Flash Drive USB Device" }],
    // Older agent: no modifiedAt. Dentrix one version behind the server.
    apps: [app("Dentrix", "22.1.0.5", "Henry Schein One", 700 * D), app("Weave", "3.2.1", "Weave Communications", 320 * D)],
  });
  endpoint({
    host: "NWD-FRONT-02", client: "nwd", tag: "SAMPLE2", int: "10.20.0.22", ext: "203.0.113.10", isp: 0,
    uptime: 74 * D,
    apps: [app("Dentrix", "22.1.0.5", "Henry Schein One", 690 * D)],
    probes: { logmein: lmi("Reception PC", { state: "stopped" }), sentinelone: s1("stopped") },
    wu: wuPending({ Important: 2, Moderate: 1 }),
  });
  endpoint({
    // Not a Dell: the imaging vendor's own PC, so the Dental software report
    // shows its serial number with "Not a Dell" for warranty.
    host: "NWD-XRAY-01", client: "nwd", hw: "generic", tag: "SAMPLE3", int: "10.20.0.30", ext: "203.0.113.10", isp: 0,
    checkinAgo: 41 * H, defender: "realtime-off", os: "w10",
    outages: [outage(2 * D, 3 * H, "internet_down")],
    // The imaging workstation: DEXIS and DTX Studio next to Dentrix.
    apps: [
      app("Dentrix", "23.4.2.0", "Henry Schein One", 560 * D),
      app("DEXIS 10", "10.4.1", "Dental Imaging Technologies Corporation", 820 * D),
      app("DEXIS Titanium Driver", "1.2.0.14", "Dental Imaging Technologies Corporation", 820 * D),
      app("DTX Studio Clinic", "3.4.1.3", "Nobel Biocare Services AG", 150 * D),
    ],
  });
  endpoint({
    host: "NWD-SRV-01", client: "nwd", hw: "t340", os: "s2022", tag: "SAMPLE4", int: "10.20.0.5", ext: "203.0.113.10", isp: 0,
    domain: "nwd.sample.example", ramGB: 64, cpu: "Example Xeon E-2236 @ 3.40GHz", cDrive: [446, 302],
    volumes: [vol("C:", 446, 302), vol("D:", 1862, 1203, { label: "Shares" })],
    drives: [drive("PERC H330 Adapter Virtual Disk", 446.63), drive("Example USB Backup Drive 4TB", 3726, { iface: "USB", vendorId: "VID_1234", productId: "PID_5678", mfr: "Example Storage" })],
    // Dell hardware: a pre-failure DIMM for 3 days and a power supply lost
    // 6 hours ago (redundancy lost with it). Storage stays healthy.
    agentVersion: HW_AGENT,
    // Dental software on agent 0.14.59: modifiedAt on each entry, eSync
    // with none (a real dash), and Schick CDR found only by its program file.
    apps: [
      app("Dentrix", "23.4.2.0", "Henry Schein One", 900 * D, 41 * D),
      app("Dentrix Image", "6.3.1.12", "Henry Schein One", 900 * D, 41 * D),
      app("CS Imaging 8", "8.0.24.0", "Carestream Dental LLC", 610 * D, 118 * D),
      app("eSync", "2.6.0", "Henry Schein One", 400 * D, null),
    ],
    dental: [
      { id: "dentrix", product: "Dentrix", vendor: "Henry Schein One", category: "Practice management", source: "registry", name: "Dentrix", version: "23.4.2.0", installDate: ymd(900 * D), modifiedAt: iso(41 * D), path: "C:\\Program Files (x86)\\Dentrix" },
      { id: "dentrix-image", product: "Dentrix Imaging", vendor: "Henry Schein One", category: "Imaging", source: "registry", name: "Dentrix Image", version: "6.3.1.12", installDate: ymd(900 * D), modifiedAt: iso(41 * D), path: null },
      { id: "cs-imaging", product: "CS Imaging", vendor: "Carestream Dental", category: "Imaging", source: "registry", name: "CS Imaging 8", version: "8.0.24.0", installDate: ymd(610 * D), modifiedAt: iso(118 * D), path: null },
      { id: "dentrix-eservices", product: "Dentrix eServices (eSync, eCentral)", vendor: "Henry Schein One", category: "Patient communication and claims", source: "registry", name: "eSync", version: "2.6.0", installDate: ymd(400 * D), modifiedAt: null, path: null },
      { id: "schick-cdr", product: "Schick CDR / Schick 33 / Schick AE", vendor: "Dentsply Sirona", category: "Imaging", source: "file", name: "C:\\Program Files (x86)\\Schick Technologies\\CDR DICOM\\CDRDicom.exe", version: "5.17.1.0", installDate: null, modifiedAt: iso(530 * D), path: "C:\\Program Files (x86)\\Schick Technologies\\CDR DICOM\\CDRDicom.exe" },
    ],
    top: { hwAlertState: { baselineAt: iso(40 * D), items: [
      { key: "memory|b3", category: "memory", component: "DIMM_B3", status: "warning", since: iso(3 * D), entryAt: iso(3 * D), entryStatus: "warning", notifiedAt: iso(3 * D), notifiedStatus: "warning", fromState: true },
      { key: "power|ps2", category: "power", component: "PS 2", status: "critical", since: iso(6 * H), entryAt: iso(6 * H), entryStatus: "critical", notifiedAt: iso(6 * H), notifiedStatus: "critical", fromState: true },
      { key: "power|psuredundancy", category: "power", component: "PSU redundancy", status: "critical", since: iso(6 * H), entryAt: iso(6 * H), entryStatus: "critical", notifiedAt: iso(6 * H), notifiedStatus: "critical", fromState: true },
    ] } },
    probes: {
      omsa: { ...omsaOk(), hardware: hwFailing(2 * H) }, idrac: idrac(), sentinelone: s1("running"), logmein: lmi("NWD-SRV-01", { state: null, startType: null }),
      wsb: {
        installed: true, version: "10.0.20348", hasPolicy: true,
        lastBackupTime: iso(9 * H), lastBackupResult: "Success", lastSuccessfulBackup: iso(9 * H), nextBackupTime: ahead(15 * H),
        numberOfVersions: 41, totalBackups: 58, frequency: "Daily at 21:00",
        schedule: ["21:00"], vssMode: "VssCopyBackup", allowDeleteOldBackups: true, currentOperation: "NoOperationInProgress",
        targets: [
          { path: "\\\\?\\Volume{00000000-0000-0000-0000-000000000001}", label: "NWD-SRV-01 2025_06_02 DISK_01", type: "Disk", sizeBytes: 4000787030016, freeBytes: 1610612736000, formatDate: iso(190 * D) },
          { path: "\\\\?\\Volume{00000000-0000-0000-0000-000000000002}", label: "NWD-SRV-01 2025_06_02 DISK_02", type: "Disk", sizeBytes: 4000787030016, freeBytes: 2199023255552, formatDate: iso(190 * D) },
        ],
        sources: [
          { category: "bare-metal", label: "Bare metal recovery" },
          { category: "system-state", label: "System state" },
          { category: "volume", label: "C:", detail: "OS" },
          { category: "volume", label: "D:", detail: "Shares" },
        ],
        backupsByTarget: [
          { target: "NWD-SRV-01 2025_06_02 DISK_01", count: 31, oldestBackup: iso(185 * D), newestBackup: iso(9 * H) },
          { target: "NWD-SRV-01 2025_06_02 DISK_02", count: 27, oldestBackup: iso(184 * D), newestBackup: iso(8 * D) },
        ],
        recentJobs: [wsbJob(9 * H, "Success"), wsbJob(33 * H, "Success"), wsbJob(57 * H, "Success")],
        perBackupVss: [{ backupTime: iso(9 * H), target: "NWD-SRV-01 2025_06_02 DISK_01", vssOption: "VssCopyBackup" }, { backupTime: iso(33 * H), target: "NWD-SRV-01 2025_06_02 DISK_01", vssOption: "VssCopyBackup" }],
      },
    },
    defender: "passive",
    outages: [outage(14 * D, 2 * H + 10 * MIN, "worker_down"), outage(3 * D, 6 * MIN, "internet_down")],
    // LogMeIn state unknown, Turn LogMeIn on queued 3 hours ago (pending).
    config: { enableLogmein: true, enableLogmeinRequestedAt: ts(3 * H), enableLogmeinRequestedBy: TECH },
  });
  endpoint({
    host: "NWD-OLDPC-07", client: "nwd", tag: "SAMPLE5", int: "10.20.0.47", ext: "203.0.113.10", isp: 0, os: "w10",
    checkinAgo: 12 * D, agentVersion: "0.14.41",
    outages: [outage(12 * D, 12 * D, "internet_down")],
  });
  endpoint({
    host: "NWD-THIN-01", client: "nwd", hw: "vmware", os: "w10", int: "10.20.0.60", ext: "203.0.113.10", isp: 0,
    cpu: "Example Virtual CPU @ 2.40GHz", ramGB: 8, cDrive: [80, 31],
  });

  // ---------------------------------------------------------------------
  // Harbor Street Law
  // ---------------------------------------------------------------------
  // Hyper-V details (v0.14.191, agent 0.14.58+) for HSL-HYP-01. All names
  // and paths are fictional. Four VMs:
  //   HSL-DC-01      healthy generation 2 VM; its own agent agrees on uptime
  //   HSL-FILE-01    the bad case: running from an .avhdx for 13 days with
  //                  40 checkpoint files back to June, none listed by
  //                  Hyper-V; Windows restarted inside it while the VM
  //                  kept running (uptime mismatch); WSB skipped it
  //   HSL-PRINT-01   generation 1, boots from IDE; a checkpoint made on
  //                  purpose 6 hours ago (the "under 24 hours" case)
  //   HSL-CASEDB-01  a Replica copy, off, with replica recovery points
  //   HSL-ARCHIVE-01 switched off with two backup leftovers, one of them
  //                  its attached disk (v0.14.196: listed, no alert,
  //                  because the VM is not running)
  // Plus two .avhdx files in an old folder that no VM points at (also
  // listed without an alert since v0.14.196).
  const HV_DIR = "E:\\Hyper-V\\Virtual Hard Disks";
  const hvGuid = (n) => {
    const h = (x, len) => ((x * 2654435761) >>> 0).toString(16).padStart(8, "0").repeat(2).slice(0, len).toUpperCase();
    return `${h(n + 1, 8)}-${h(n + 7, 4)}-4${h(n + 3, 3)}-9${h(n + 5, 3)}-${h(n + 11, 12)}`;
  };
  const GB = 1073741824;
  const hvFile = (dir, name, o) => ({ path: `${dir}\\${name}`, fileName: name, dir, sizeBytes: o.size, createdAt: iso(o.ago), modifiedAt: iso(o.modAgo ?? Math.max(0, o.ago - 2 * H)), ageHours: Math.round(((o.ago - 2 * H) / H) * 10) / 10, vmId: o.vmId ?? null, vmName: o.vmName ?? null, attached: !!o.attached, verdict: o.verdict });
  const hvVm = {
    dc: { id: "5a3e1c20-0000-4000-8000-00000000dc01", name: "HSL-DC-01" },
    file: { id: "5a3e1c20-0000-4000-8000-0000000f1e01", name: "HSL-FILE-01" },
    print: { id: "5a3e1c20-0000-4000-8000-00000000b701", name: "HSL-PRINT-01" },
    casedb: { id: "5a3e1c20-0000-4000-8000-00000000cd01", name: "HSL-CASEDB-01" },
    archive: { id: "5a3e1c20-0000-4000-8000-00000000a201", name: "HSL-ARCHIVE-01" },
  };
  const fileDir = `${HV_DIR}\\HSL-FILE-01\\Client files archive`;
  const fileAvhdx = [];
  for (let i = 0; i < 40; i++) {
    // 185 days ago (June) down to 13 days ago, roughly every 4.4 days.
    const ago = Math.round((185 - i * 4.4) * D);
    const last = i === 39;
    fileAvhdx.push(hvFile(fileDir, `HSL-FILE-01_Data_${hvGuid(i)}.avhdx`, {
      ago, modAgo: last ? 20 * MIN : ago - 3 * H, size: Math.round((last ? 214 : 2 + ((i * 37) % 29)) * GB),
      vmId: hvVm.file.id, vmName: hvVm.file.name, attached: last,
      verdict: i % 4 === 3 ? "orphaned" : "backup_leftover",
    }));
  }
  const printAvhdx = hvFile(`${HV_DIR}\\HSL-PRINT-01`, `HSL-PRINT-01_${hvGuid(90)}.avhdx`, { ago: 6 * H, modAgo: 5 * MIN, size: Math.round(1.3 * GB), vmId: hvVm.print.id, vmName: hvVm.print.name, attached: true, verdict: "user_checkpoint" });
  const replicaAvhdx = [14, 7, 1].map((dAgo, i) => hvFile(`${HV_DIR}\\Replica\\HSL-CASEDB-01`, `HSL-CASEDB-01_${hvGuid(120 + i)}.avhdx`, { ago: dAgo * D, size: Math.round((4 + i) * GB), vmId: hvVm.casedb.id, vmName: hvVm.casedb.name, verdict: "replica" }));
  const looseAvhdx = [hvFile(`${HV_DIR}\\Old`, `OLD-SCAN-VM_${hvGuid(200)}.avhdx`, { ago: 400 * D, size: Math.round(11 * GB), verdict: "orphaned" }),
    hvFile(`${HV_DIR}\\Old`, `OLD-SCAN-VM_${hvGuid(201)}.avhdx`, { ago: 380 * D, size: Math.round(3 * GB), verdict: "unknown" })];
  const archiveAvhdx = [60, 31].map((dAgo, i) => hvFile(`${HV_DIR}\\HSL-ARCHIVE-01`, `HSL-ARCHIVE-01_Data_${hvGuid(140 + i)}-AutoRecovery.avhdx`, { ago: dAgo * D, size: Math.round((9 + i * 3) * GB), vmId: hvVm.archive.id, vmName: hvVm.archive.name, attached: i === 1, verdict: "backup_leftover" }));
  const allAvhdx = [...fileAvhdx, printAvhdx, ...replicaAvhdx, ...archiveAvhdx, ...looseAvhdx];
  const sumBytes = (list) => list.reduce((s, f) => s + f.sizeBytes, 0);
  const hvDisk = (type, num, loc, dir, name, sizeGB, o = {}) => ({ controllerType: type, controllerNumber: num, controllerLocation: loc, path: `${dir}\\${name}`, fileName: name, isAvhdx: /\.avhdx$/i.test(name), sizeBytes: Math.round(sizeGB * GB), exists: o.exists !== false });
  const hypervSample = {
    isHost: true, collectedAt: iso(2 * H),
    defaultVhdPath: HV_DIR, defaultVmPath: "E:\\Hyper-V",
    vms: [
      { ...hvVm.dc, state: "Running", generation: 2, configVersion: "10.0", uptimeSec: Math.round((3 * D + 2 * H + 2 * MIN) / 1000),
        checkpointsEnabled: true, checkpointType: "Production", automaticCheckpoints: false,
        autoStartAction: "StartIfRunning", autoStartDelaySec: 0, autoStopAction: "ShutDown", replicationMode: "None",
        disks: [hvDisk("SCSI", 0, 0, `${HV_DIR}\\HSL-DC-01`, "HSL-DC-01_OS.vhdx", 127)],
        checkpoints: [], runningOnAvhdx: false, avhdxCount: 0, avhdxTotalBytes: 0, oldestAvhdxAt: null },
      { ...hvVm.file, state: "Running", generation: 2, configVersion: "9.0", uptimeSec: Math.round((41 * D - 2 * H) / 1000),
        checkpointsEnabled: true, checkpointType: "Standard", automaticCheckpoints: true,
        autoStartAction: "Start", autoStartDelaySec: 120, autoStopAction: "Save", replicationMode: "None",
        disks: [
          hvDisk("SCSI", 0, 0, `${HV_DIR}\\HSL-FILE-01`, "HSL-FILE-01_OS.vhdx", 127),
          { ...hvDisk("SCSI", 0, 1, fileDir, fileAvhdx[39].fileName, 214) },
        ],
        checkpoints: [], runningOnAvhdx: true, avhdxCount: fileAvhdx.length, avhdxTotalBytes: sumBytes(fileAvhdx), oldestAvhdxAt: fileAvhdx[0].createdAt },
      { ...hvVm.print, state: "Running", generation: 1, configVersion: "8.0", uptimeSec: Math.round((12 * D) / 1000),
        checkpointsEnabled: true, checkpointType: "Standard", automaticCheckpoints: false,
        autoStartAction: "Start", autoStartDelaySec: 300, autoStopAction: "TurnOff", replicationMode: "None",
        disks: [
          hvDisk("IDE", 0, 0, `${HV_DIR}\\HSL-PRINT-01`, printAvhdx.fileName, 60),
          hvDisk("SCSI", 0, 0, `${HV_DIR}\\HSL-PRINT-01`, "HSL-PRINT-01_Spool.vhdx", 40),
        ],
        checkpoints: [{ name: "Before print driver update (sample)", type: "Standard", createdAt: printAvhdx.createdAt, parentName: null }],
        runningOnAvhdx: true, avhdxCount: 1, avhdxTotalBytes: printAvhdx.sizeBytes, oldestAvhdxAt: printAvhdx.createdAt },
      { ...hvVm.casedb, state: "Off", generation: 2, configVersion: "10.0", uptimeSec: 0,
        checkpointsEnabled: true, checkpointType: "Production", automaticCheckpoints: false,
        autoStartAction: "Nothing", autoStartDelaySec: 0, autoStopAction: "TurnOff", replicationMode: "Replica",
        disks: [hvDisk("SCSI", 0, 0, `${HV_DIR}\\Replica\\HSL-CASEDB-01`, "HSL-CASEDB-01_OS.vhdx", 200)],
        checkpoints: replicaAvhdx.map((f, i) => ({ name: `Recovery point ${i + 1} (sample)`, type: "Replica", createdAt: f.createdAt, parentName: i ? `Recovery point ${i} (sample)` : null })),
        runningOnAvhdx: false, avhdxCount: replicaAvhdx.length, avhdxTotalBytes: sumBytes(replicaAvhdx), oldestAvhdxAt: replicaAvhdx[0].createdAt },
      { ...hvVm.archive, state: "Off", generation: 2, configVersion: "9.0", uptimeSec: 0,
        checkpointsEnabled: true, checkpointType: "Production", automaticCheckpoints: false,
        autoStartAction: "Nothing", autoStartDelaySec: 0, autoStopAction: "ShutDown", replicationMode: "None",
        disks: [hvDisk("SCSI", 0, 0, `${HV_DIR}\\HSL-ARCHIVE-01`, archiveAvhdx[1].fileName, 12)],
        checkpoints: [{ name: "Backup checkpoint (sample)", type: "Recovery", createdAt: archiveAvhdx[0].createdAt, parentName: null }],
        runningOnAvhdx: true, avhdxCount: archiveAvhdx.length, avhdxTotalBytes: sumBytes(archiveAvhdx), oldestAvhdxAt: archiveAvhdx[0].createdAt },
    ],
    avhdx: allAvhdx,
    avhdxCount: allAvhdx.length, avhdxTotalBytes: sumBytes(allAvhdx),
    scannedDirs: [HV_DIR, `${HV_DIR}\\HSL-FILE-01`, fileDir, `${HV_DIR}\\HSL-PRINT-01`, `${HV_DIR}\\Replica\\HSL-CASEDB-01`, `${HV_DIR}\\HSL-ARCHIVE-01`, `${HV_DIR}\\Old`],
    truncated: false,
  };
  const hvSkip = (component, detailedError, detailedMessage) => ({
    component, error: "80780175", errorMessage: "Component was skipped from volume shadow copy.",
    detailedError, detailedMessage, logFile: "C:\\Windows\\Logs\\WindowsServerBackup\\Backup_Error-sample.log", at: iso(10 * H),
  });
  endpoint({
    host: "HSL-HYP-01", client: "hsl", hw: "r650", os: "s2022", tag: "SAMPLE6", int: "10.30.0.5", ext: "198.51.100.20", isp: 1,
    agentVersion: "0.14.58",
    ipGeo: IPGEO_SAMPLE_CABLE,
    domain: "hsl.sample.example", isHypervisor: true, ramGB: 256, cpu: "Example Xeon Silver 4310 @ 2.10GHz", cDrive: [222, 118],
    volumes: [vol("C:", 222, 118), vol("E:", 7450, 2210, { label: "VMs" })],
    probes: {
      idrac: idrac(),
      omsa: {
        ...omsaOk(), healthRollup: "warn",
        physicalDisks: [
          ...omsaOk().physicalDisks,
          { id: "0:1:2", name: "Physical Disk 0:1:2", controllerId: "0", product: "Example HDD 2TB", vendor: "EXAMPLE", serial: "SAMPLE-PD-0003", capacity: "1,862.50 GB", status: "Non-Critical", predictiveFailure: "Yes" },
        ],
      },
      wsb: {
        installed: true, version: "10.0.20348", hasPolicy: true,
        lastBackupTime: iso(10 * H), lastBackupResult: "Failed", lastSuccessfulBackup: iso(2 * D + 3 * H), nextBackupTime: ahead(14 * H),
        detail: "The backup target ran out of space during the copy. (sample)",
        numberOfVersions: 12, totalBackups: 12, frequency: "Daily at 22:00", schedule: ["22:00"], vssMode: "VssFullBackup", allowDeleteOldBackups: false,
        targets: [{ path: "\\\\SAMPLE-NAS\\backups\\hsl-hyp-01", type: "Network", sizeBytes: null, freeBytes: null, formatDate: null }],
        sources: [{ category: "system-state", label: "System state" }, { category: "files", label: "E:\\Exports", detail: "case files export" }],
        backupsByTarget: [{ target: "\\\\SAMPLE-NAS\\backups\\hsl-hyp-01", count: 12, oldestBackup: iso(40 * D), newestBackup: iso(2 * D + 3 * H) }],
        recentJobs: [
          wsbJob(10 * H, "Failed", "There is not enough disk space on the backup target. (sample)"),
          wsbJob(34 * H, "Failed", "The network path was not found. (sample)"),
          wsbJob(2 * D + 3 * H, "Success"), wsbJob(3 * D + 3 * H, "Success"),
        ],
        // Agent 0.14.58+: the last job's warnings and skipped items.
        lastJobWarnings: true,
        lastJobIssues: [
          hvSkip("HSL-FILE-01", "800423F4", "The writer experienced a non-transient error. If the backup process is retried, the error is likely to reoccur."),
          hvSkip("HSL-PRINT-01", "800423F3", "The writer experienced a transient error. If the backup process is retried, the error may not reoccur."),
        ],
      },
      hyperv: hypervSample,
    },
    defender: "on",
    top: {
      omsaFirstWarnAt: iso(4 * D), omsaLastNotifiedAt: iso(4 * D), wsbLastNotifiedAt: iso(34 * H),
      wsbPendingFailures: [{ at: iso(10 * H), result: "Failed", detail: "Not enough disk space (sample)" }],
    },
    outages: [outage(20 * D, 45 * MIN, "worker_down")],
    config: {},
  });
  // v0.14.196: a second, fictional Hyper-V host whose only AVHDX files
  // sit on a VM that is switched off. It lists them but raises no alert.
  const LAB_DIR = "D:\\Hyper-V";
  const labVm = { off: { id: "5a3e1c20-0000-4000-8000-00000000ab01", name: "HSL-TRAIN-01" }, on: { id: "5a3e1c20-0000-4000-8000-00000000ab02", name: "HSL-WEB-01" } };
  const labAvhdx = [45, 44].map((dAgo, i) => hvFile(`${LAB_DIR}\\HSL-TRAIN-01`, `HSL-TRAIN-01_OS_${hvGuid(160 + i)}.avhdx`, { ago: dAgo * D, size: Math.round((6 + i) * GB), vmId: labVm.off.id, vmName: labVm.off.name, attached: i === 1, verdict: i === 1 ? "orphaned" : "backup_leftover" }));
  endpoint({
    host: "HSL-HV-LAB", client: "hsl", hw: "t340", os: "s2022", tag: "SAMPLE13", int: "10.30.0.6", ext: "198.51.100.20", isp: 1,
    agentVersion: "0.14.58",
    domain: "hsl.sample.example", isHypervisor: true, ramGB: 64, cpu: "Example Xeon E-2224 @ 3.40GHz", cDrive: [222, 140],
    volumes: [vol("C:", 222, 140), vol("D:", 1862, 1210, { label: "VMs" })],
    probes: {
      hyperv: {
        isHost: true, collectedAt: iso(2 * H), defaultVhdPath: LAB_DIR, defaultVmPath: LAB_DIR,
        vms: [
          { ...labVm.off, state: "Off", generation: 2, configVersion: "10.0", uptimeSec: 0,
            checkpointsEnabled: true, checkpointType: "Standard", automaticCheckpoints: false,
            autoStartAction: "Nothing", autoStartDelaySec: 0, autoStopAction: "ShutDown", replicationMode: "None",
            disks: [hvDisk("SCSI", 0, 0, `${LAB_DIR}\\HSL-TRAIN-01`, labAvhdx[1].fileName, 7)],
            checkpoints: [], runningOnAvhdx: true, avhdxCount: labAvhdx.length, avhdxTotalBytes: sumBytes(labAvhdx), oldestAvhdxAt: labAvhdx[0].createdAt },
          { ...labVm.on, state: "Running", generation: 2, configVersion: "10.0", uptimeSec: Math.round((9 * D) / 1000),
            checkpointsEnabled: true, checkpointType: "Production", automaticCheckpoints: false,
            autoStartAction: "StartIfRunning", autoStartDelaySec: 0, autoStopAction: "ShutDown", replicationMode: "None",
            disks: [hvDisk("SCSI", 0, 0, `${LAB_DIR}\\HSL-WEB-01`, "HSL-WEB-01_OS.vhdx", 80)],
            checkpoints: [], runningOnAvhdx: false, avhdxCount: 0, avhdxTotalBytes: 0, oldestAvhdxAt: null },
        ],
        avhdx: labAvhdx, avhdxCount: labAvhdx.length, avhdxTotalBytes: sumBytes(labAvhdx),
        scannedDirs: [LAB_DIR, `${LAB_DIR}\\HSL-TRAIN-01`, `${LAB_DIR}\\HSL-WEB-01`], truncated: false,
      },
    },
    defender: "on",
  });
  endpoint({
    host: "HSL-DC-01", client: "hsl", hw: "hyperv", os: "s2022", int: "10.30.0.10", ext: "198.51.100.20", isp: 1,
    domain: "hsl.sample.example", ramGB: 8, cDrive: [127, 71], physicalHost: { name: "HSL-HYP-01", fqdn: "HSL-HYP-01.hsl.sample.example" },
    // A non-host on agent 0.14.58+ says so (the drawer shows no Hyper-V section).
    agentVersion: "0.14.58", probes: { hyperv: { isHost: false } },
    defender: "on",
    config: { physicalHostManual: { hostname: "HSL-HYP-01", setAt: iso(30 * D), setBy: ADMIN } },
  });
  endpoint({
    host: "HSL-FILE-01", client: "hsl", hw: "hyperv", os: "s2019", int: "10.30.0.11", ext: "198.51.100.20", isp: 1,
    // Agent 0.14.58+ guest: reports the VM id and name from Integration
    // Services, so it matches the host's VM by id (HSL-DC-01 matches by name).
    domain: "hsl.sample.example", ramGB: 16, cDrive: [127, 3.6], physicalHost: { name: "HSL-HYP-01", fqdn: "HSL-HYP-01.hsl.sample.example", vmId: hvVm.file.id, vmName: hvVm.file.name },
    agentVersion: "0.14.58",
    volumes: [vol("C:", 127, 3.6), vol("D:", 2047, 96.2, { label: "Client files" })],
    probes: { sentinelone: s1("running") },
    defender: "passive",
    config: { physicalHostManual: { hostname: "HSL-HYP-02", setAt: iso(10 * D), setBy: TECH } },
  });
  endpoint({
    host: "HSL-VBR-01", client: "hsl", hw: "hyperv", os: "s2022", int: "10.30.0.12", ext: "198.51.100.20", isp: 1,
    domain: "hsl.sample.example", ramGB: 32, cDrive: [127, 44],
    probes: {
      veeam: {
        installed: true,
        products: [
          {
            edition: "br", version: "12.1.2.172", lastJob: null,
            recentSessions: [
              { jobName: "HSL nightly VMs (sample)", result: "Success", state: "Stopped", endTime: iso(8 * H) },
              { jobName: "HSL nightly VMs (sample)", result: "Warning", state: "Stopped", endTime: iso(32 * H) },
              { jobName: "HSL file share copy (sample)", result: "Failed", state: "Stopped", endTime: iso(2 * D) },
              { jobName: "HSL nightly VMs (sample)", result: "Success", state: "Stopped", endTime: iso(56 * H) },
              { jobName: "HSL weekly offsite (sample)", result: "Running", state: "Working", endTime: null, creationTime: iso(40 * MIN) },
            ],
          },
          {
            edition: "agent", version: "6.1.2.134",
            lastJob: { result: "Success", endTime: iso(7 * H) },
            jobs: [
              { name: "Entire computer to repository (sample)", policyType: "EntireComputer", destination: "Repository", schedule: "Daily 01:00", jobId: "00000000-0000-0000-0000-00000000a001", folder: "Job_sample_entire", clientId: "00000000-0000-0000-0000-00000000c001", subclientId: "00000000-0000-0000-0000-00000000d001", backupId: "00000000-0000-0000-0000-00000000b001" },
              { name: "Config volume (sample)", policyType: "Volume", destination: "LocalDisk", schedule: "Daily 03:00", jobId: "00000000-0000-0000-0000-00000000a002" },
              { name: "Old documents copy (sample)", policyType: "File", destination: "NetworkShare", source: "logScan", jobId: "00000000-0000-0000-0000-00000000a003", folder: "Job_sample_files" },
            ],
          },
        ],
      },
    },
    config: { physicalHostManual: { hostname: "HSL-HYP-01", setAt: iso(2 * D), setBy: ADMIN } },
  });
  // Unassigned VM: installed with the legacy shared token, no client and
  // no known Hyper-V parent, so both drawer pickers are decisions to make.
  endpoint({
    host: "LEGACY-APP-07", client: null, hw: "hyperv", os: "s2019", int: "10.99.0.7", ext: "198.51.100.99", isp: 1,
    ramGB: 8, cDrive: [127, 60], defender: "on", installedAgo: 3 * D,
  });
  endpoint({
    host: "HSL-PARTNER-LT", client: "hsl", hw: "genericLaptop", int: "192.168.1.44", ext: "203.0.113.77", isp: 2,
    ipChangedAgo: 3 * H, defender: "on", cDrive: [476, 211],
    ipGeo: IPGEO_EXAMPLE_MOBILE,
    nics: [nic("192.168.1.44", { name: "Wi-Fi", description: "Example Wireless AX Adapter", speedMbps: 866 })],
    usb: [
      { product: "Example_Portable_SSD", serial: "SAMPLE-USB-0101", friendlyName: "Example Portable SSD USB Device" },
      { product: "Sample_Card_Reader", serial: "SAMPLE-USB-0102", friendlyName: "Sample Card Reader USB Device" },
    ],
    outages: [outage(1 * D, 20 * MIN, "internet_down"), outage(5 * D, 9 * H, "internet_down"), outage(9 * D, 4 * MIN, "http_error")],
  });
  endpoint({
    host: "HSL-RECEPTION", client: "hsl", hw: "generic", os: "w10", int: "10.30.0.40", ext: "198.51.100.20", isp: 1,
    config: { enabled: false },
    wu: wuNoSeverity(),
  });
  // Registered but never checked in (v0.14.189): no check-in time, no
  // install time and no report yet, so it reads "Never checked in".
  agentIds["HSL-SCAN-02"] = "sample-hsl-scan-02";
  put("agents/sample-hsl-scan-02", {
    pcId: "sample-hsl-scan-02", hostname: "HSL-SCAN-02", client: clients.hsl.name, clientId: clients.hsl.id, helpDeskUrl: clients.hsl.helpDeskUrl,
    tokenLegacy: false, agentVersion: LATEST_AGENT, lastCheckin: null, installedAt: null, externalIp: null, internalIp: null,
    monitorWsb: true, monitorOmsa: true, monitorDisk: true, alertsSnoozeUntil: null, lifecycle: "active", offlinePeriods: [], wsbPendingFailures: [],
  });

  // ---------------------------------------------------------------------
  // Blue Valley Pediatric Dentistry (Eaglesoft office)
  // ---------------------------------------------------------------------
  endpoint({
    host: "BVP-SRV-01", client: "bvp", hw: "t150", os: "s2016", tag: "SAMPLE7", int: "10.40.0.5", ext: "192.0.2.50", isp: 2,
    domain: "bvp.sample.example", isHypervisor: true, ramGB: 32, cDrive: [278, 61],
    apps: [
      app("Eaglesoft", "24.20.08", "Patterson Dental Supply, Inc.", 380 * D),
      app("SQL Anywhere 17", "17.0.10.6175", "SAP", 1100 * D),
      app("Patterson Imaging", "10.2.1.0", "Patterson Dental Supply, Inc.", 380 * D),
    ],
    volumes: [vol("C:", 278, 61), vol("D:", 931, 74, { label: "EHR data" })],
    probes: {
      idrac: idrac("stopped"),
      omsa: {
        installed: true, version: "10.3.0.0", healthRollup: "bad",
        controllers: [{ id: "0", name: "PERC H355 Front (sample)", firmware: "52.16.1-4405", driver: "7.716.03.00", status: "Non-Critical" }],
        virtualDisks: [{ id: "0", name: "Data", layout: "RAID-5", size: "1,862.00 GB", state: "Degraded", status: "Critical", controllerId: "0" }],
        physicalDisks: [
          { id: "0:0:0", name: "Physical Disk 0:0:0", controllerId: "0", product: "Example HDD 1TB", vendor: "EXAMPLE", serial: "SAMPLE-PD-0101", capacity: "931.00 GB", status: "Ok", predictiveFailure: "No" },
          { id: "0:0:1", name: "Physical Disk 0:0:1", controllerId: "0", product: "Example HDD 1TB", vendor: "EXAMPLE", serial: "SAMPLE-PD-0102", capacity: "931.00 GB", status: "Critical", predictiveFailure: "No" },
          { id: "0:0:2", name: "Physical Disk 0:0:2", controllerId: "0", product: "Example HDD 1TB", vendor: "EXAMPLE", serial: "SAMPLE-PD-0103", capacity: "931.00 GB", status: "Ok", predictiveFailure: "Yes" },
        ],
      },
      wsb: {
        installed: true, version: "10.0.14393", hasPolicy: true,
        lastBackupTime: iso(11 * H), lastBackupResult: "Failed", lastSuccessfulBackup: iso(6 * D + 2 * H), nextBackupTime: ahead(13 * H),
        detail: "The backup disk could not be found. Reconnect the disk and try again. (sample)",
        numberOfVersions: 214, totalBackups: 214, frequency: "Daily at 23:00", schedule: ["23:00"], vssMode: "VssCopyBackup", allowDeleteOldBackups: true,
        targets: [{ path: "\\\\?\\Volume{00000000-0000-0000-0000-000000000101}", label: "BVP-SRV-01 2023_10_18 DISK_01", type: "Disk", sizeBytes: 2000398934016, freeBytes: 120259084288, formatDate: iso(1160 * D) }],
        sources: [{ category: "bare-metal", label: "Bare metal recovery" }, { category: "volume", label: "D:", detail: "EHR data" }],
        backupsByTarget: [{ target: "BVP-SRV-01 2023_10_18 DISK_01", count: 214, oldestBackup: iso(1150 * D), newestBackup: iso(6 * D + 2 * H) }],
        recentJobs: [
          wsbJob(11 * H, "Failed", "The backup disk could not be found. (sample)"),
          wsbJob(35 * H, "Failed", "The backup disk could not be found. (sample)"),
          wsbJob(59 * H, "Failed", "The backup disk could not be found. (sample)"),
          wsbJob(6 * D + 2 * H, "Success"),
        ],
        perBackupVss: [{ backupTime: iso(6 * D + 2 * H), target: "BVP-SRV-01 2023_10_18 DISK_01", vssOption: "VssCopyBackup" }],
      },
    },
    defender: "on",
    top: {
      omsaFirstWarnAt: iso(9 * D), omsaLastNotifiedAt: iso(2 * D), wsbLastNotifiedAt: iso(5 * D),
      wsbPendingFailures: [{ at: iso(11 * H), result: "Failed" }, { at: iso(35 * H), result: "Failed" }],
      backupDiskAgeFirstWarnAt: iso(240 * D), backupDiskAgeLastNotifiedAt: iso(3 * D),
    },
    outages: [outage(25 * D, 3 * H, "worker_down"), outage(11 * D, 15 * MIN, "internet_down"), outage(4 * D, 50 * MIN, "internet_down")],
    config: { eventSnoozes: { omsa: { until: ahead(5 * D), by: TECH, reason: "Replacement disk ordered, arriving Friday (sample)", at: iso(2 * D) } } },
  });
  endpoint({
    host: "BVP-NURSE-01", client: "bvp", int: "10.40.0.31", ext: "192.0.2.50", isp: 2,
    wu: wuPending({ Critical: 2, Important: 1 }, true),
    apps: [
      app("Eaglesoft", "24.20.08", "Patterson Dental Supply, Inc.", 375 * D),
      app("Patterson Imaging", "10.2.1.0", "Patterson Dental Supply, Inc.", 375 * D),
      app("Schick 33", "33.4.1", "Sirona Dental, Inc.", 640 * D),
      app("Schick USB Driver", "5.6.0", "Sirona Dental, Inc.", 640 * D),
    ],
    top: { alertsSnoozeUntil: ahead(2 * D) },
    config: { alertsSnoozeUntil: ahead(2 * D), webhookUrl: "https://hooks.example.com/branch-office-sample" },
  });
  endpoint({
    host: "BVP-NURSE-02", client: "bvp", int: "10.40.0.32", ext: "192.0.2.50", isp: 2,
    wu: { pendingCount: 0, severityBreakdown: {}, rebootRequired: true, updates: [] },
    // Patterson Imaging one version behind the server and the other room.
    apps: [
      app("Eaglesoft", "24.20.08", "Patterson Dental Supply, Inc.", 372 * D),
      app("Patterson Imaging", "10.1.0.4", "Patterson Dental Supply, Inc.", 700 * D),
      app("Schick 33", "33.4.1", "Sirona Dental, Inc.", 640 * D),
    ],
  });
  endpoint({
    host: "BVP-LAB-PC", client: "bvp", hw: "generic", os: "w10", int: "10.40.0.40", ext: "192.0.2.50", isp: 2, cDrive: [237, 13],
    probes: {
      carbonite: {
        installed: true,
        products: [{ name: "Carbonite Safe Server Backup (sample entry)", publisher: "Example Publisher", version: "6.9.9" }],
        services: [{ name: "CarboniteService", state: "running" }],
        protected: true, protectedSource: "HKLM\\SOFTWARE\\Carbonite (sample)", filesProtected: 48211, filesProtectedSource: "HKU\\S-1-5-21-sample\\Carbonite",
        lastBackupResult: "Success", lastBackupAt: iso(5 * H),
        recentSessions: [
          { result: "Success", endTime: iso(5 * H), provider: "Carbonite", eventId: 1001 },
          { result: "Failed", endTime: iso(29 * H), provider: "Carbonite", eventId: 1003 },
          { result: "Warning", endTime: iso(53 * H), provider: "Carbonite", eventId: 1002 },
        ],
      },
    },
    top: { monitorDisk: false, monitorWsb: false },
    config: { monitorDisk: false, monitorWsb: false, webhookUrl: "https://hooks.example.com/lab-room-sample" },
  });
  endpoint({
    host: "BVP-NEW-01", client: "bvp", int: "10.40.0.55", ext: "192.0.2.50", isp: 2,
    checkinAgo: 8 * MIN, installedAgo: 8 * MIN, ipChangedAgo: 8 * MIN,
    speed: speed(2, { state: "testing" }),
    top: { intakeEmailSent: false },
  });

  // ---------------------------------------------------------------------
  // Cedar Ridge Farm Supply
  // ---------------------------------------------------------------------
  endpoint({
    host: "CRF-OFFICE-01", client: "crf", hw: "latitude", int: "10.50.0.21", ext: "198.51.100.88", isp: 0, tag: "SAMPLE8",
    defender: "stale-defs",
    // One release behind with auto-update on (Reports > Agent versions).
    agentVersion: "0.14.54",
    probes: {
      ibackup: {
        installed: true,
        products: [{ name: "IBackup for Windows (sample entry)", publisher: "Example Publisher", version: "5.9.9" }],
        services: [{ name: "IBackupService", state: "running" }],
        lastBackupAt: iso(14 * H), lastBackupResult: "Success", lastBackupSource: "HKLM\\SOFTWARE\\Pro Softnet Corporation\\IBackup (sample)",
        recentSessions: [{ result: "Success", endTime: iso(14 * H), provider: "IBackup", eventId: 4 }, { result: "Failed", endTime: iso(38 * H), provider: "IBackup", eventId: 5 }],
      },
    },
  });
  endpoint({
    host: "CRF-POS-01", client: "crf", hw: "generic", os: "w10", int: "10.50.0.30", ext: "198.51.100.88", isp: 0,
    probes: {
      carbonite: { installed: true, products: [], services: [{ name: "CarboniteService", state: "stopped" }], protected: null, filesProtected: null },
      ibackup: { installed: true, products: [], services: [] },
    },
  });
  endpoint({
    host: "CRF-SRV-01", client: "crf", hw: "t330", os: "s2012", tag: "SAMPLE9", int: "10.50.0.5", ext: "198.51.100.88", isp: 0,
    ramGB: 16, cDrive: [136, 20], collectedAgo: 5 * D + 2 * H, collectionMs: 184220,
    probes: {
      omsa: { installed: true, version: "9.5.0", healthRollup: "unknown", controllers: [], virtualDisks: [], physicalDisks: [] },
      wsb: {
        installed: true, version: "6.3.9600", hasPolicy: true,
        lastBackupTime: iso(5 * D + 3 * H), lastBackupResult: "Failed",
        detail: "Access is denied. (sample)",
        numberOfVersions: 0, frequency: "Daily at 20:00", schedule: ["20:00"],
        targets: [{ path: "\\\\?\\Volume{00000000-0000-0000-0000-000000000201}", label: "CRF-SRV-01 DISK_01", type: "Disk", sizeBytes: 1000204886016, freeBytes: 999653638144, formatDate: iso(30 * D) }],
        recentJobs: [wsbJob(5 * D + 3 * H, "Failed", "Access is denied. (sample)")],
      },
      probeErrors: [
        { probe: "veeam", error: "probe timed out after 60 s (sample)", timeout: true },
        { probe: "usb", error: "usb probe failed: access to the registry key is denied (sample)", timeout: false },
      ],
    },
    admins: admins("CRF-SRV-01", { adsi: true, builtinEnabled: true }),
    wu: { _error: "WUApi search did not return within 90 s (WSUS timeout, sample)", rebootRequired: true },
    defender: "absent",
    outages: [outage(28 * D, 26 * H, "internet_down"), outage(8 * D, 35 * MIN, "worker_down")],
  });
  endpoint({
    host: "CRF-SHOP-PC", client: "crf", hw: "generic", os: "w10", int: "10.50.0.44", ext: "198.51.100.88", isp: 0,
    checkinAgo: 30 * H,
    top: { decommissioned: true, decommissionedAt: iso(6 * H), decommissionedBy: "admin", decommissionedByEmail: ADMIN, decommissionedReason: "Replaced by a new shop endpoint (sample)" },
    config: { uninstall: true },
  });
  endpoint({
    host: "CRF-OLD-SRV", client: "crf", hw: "t330", os: "s2012", tag: "SAMPLE10", int: "10.50.0.6", ext: "198.51.100.88", isp: 0,
    checkinAgo: 45 * D, agentVersion: "0.14.47",
    top: { decommissioned: true, decommissionedAt: iso(45 * D), decommissionedBy: "agent-uninstall", decommissionedReason: null },
  });
  endpoint({
    host: "CRF-WAREHOUSE", client: "crf", hw: "generic", os: "w10", int: "10.50.0.60", ext: "198.51.100.88", isp: 0,
    checkinAgo: 10 * D, collectedAgo: 14 * D,
    top: { lifecycle: "retired" },
    config: { lifecycle: "retired" },
  });

  // ---------------------------------------------------------------------
  // Lakeside Regional (very long client name)
  // ---------------------------------------------------------------------
  const longHost = "LRV-EASTSIDE-RECEPTION-WORKSTATION-0001";
  const manyAdmins = [
    { name: `${longHost}\\Administrator`, type: "user", principalSource: "Local" },
    { name: "LRV\\Domain Admins", type: "group", principalSource: "ActiveDirectory" },
    { name: "LRV\\Everyone", type: "group", principalSource: "ActiveDirectory" },
    { name: "LRV\\svc_backup", type: "user", principalSource: "ActiveDirectory" },
    { name: "LRV\\svc-printers", type: "user", principalSource: "ActiveDirectory" },
    { name: "AzureAD\\sample.user.one@example.com", type: "user", principalSource: "AzureAD" },
    { name: "AzureAD\\sample.user.two@example.com", type: "user", principalSource: "AzureAD" },
    { name: `${longHost}\\frontdesk`, type: "user", principalSource: "Local" },
    { name: `${longHost}\\vendor-support`, type: "user", principalSource: "Local" },
    { name: "LRV\\Clinic Managers", type: "group", principalSource: "ActiveDirectory" },
    { name: "LRV\\IT Helpers", type: "group", principalSource: "ActiveDirectory" },
    { name: "LRV\\backup-service", type: "user", principalSource: "ActiveDirectory" },
  ];
  endpoint({
    host: longHost, client: "lrv", tag: "SAMPLE11", int: "10.60.10.101", ext: "192.0.2.140", isp: 1,
    domain: "lrv.sample.example", cDrive: [953, 512], softwareCount: 64, hotfixCount: 118,
    nics: [
      nic("10.60.10.101"),
      nic("10.60.20.101", { name: "Ethernet 2 (imaging VLAN with a very long connection name)", description: "Example Dual Port Server Adapter #2" }),
      nic("10.60.30.101", { name: "Wi-Fi", description: "Example Wireless AX Adapter", speedMbps: 1201 }),
      nic(null, { name: "Bluetooth Network Connection", description: "Example Bluetooth Device (Personal Area Network)", speedMbps: 3 }),
      nic("10.255.0.2", { name: "Sample VPN", description: "Example VPN Virtual Adapter", speedMbps: 100, dhcp: false }),
      nic("169.254.12.34", { name: "Ethernet 3", description: "Example USB 2.5GbE Adapter", speedMbps: null }),
    ],
    volumes: [
      vol("C:", 953, 512), vol("D:", 1863, 1500, { label: "Imaging archive" }), vol("E:", 465, 12, { label: "Scratch" }),
      vol("F:", 29, 28, { type: "Removable Disk", fs: "FAT32", label: "USB" }), vol("G:", 0.5, 0.1, { type: "CD-ROM Disc", fs: "CDFS", label: "Driver disc" }),
      vol("H:", 3726, 3011, { type: "Network Drive", label: "Shared records" }), vol("I:", 100, 99, { label: "Spare" }), vol("Z:", 50, 2, { type: "Network Drive", label: "Old scans" }),
    ],
    drives: [
      drive("Example NVMe SSD 1TB With An Unusually Long Model Name String", 953.87, { vendorId: "SMPL", productId: "NVME1TB" }),
      drive("Example SATA HDD 2TB", 1863.01, { iface: "IDE", fw: "SMPL02" }),
      drive("Example SATA SSD 500GB", 465.76, { iface: "IDE", status: "Pred Fail", fw: "SMPL03" }),
      drive("Example USB Flash 32GB", 28.9, { iface: "USB", vendorId: "VID_ABCD", productId: "PID_0001", mfr: "Example Storage" }),
    ],
    usb: Array.from({ length: 9 }, (_, i) => ({ product: `Example_USB_Device_${i + 1}`, serial: `SAMPLE-USB-02${String(i).padStart(2, "0")}`, friendlyName: `Example USB Device number ${i + 1} with a longer friendly name USB Device` })),
    admins: { members: manyAdmins, builtinAdministratorEnabled: true, usedAdsiFallback: false },
    probes: { logmein: lmi("", { state: "disabled", guardian: "stopped" }), sentinelone: s1("running") },
    // Turn LogMeIn on ran yesterday and failed (sample error and steps).
    config: { enableLogmein: false, enableLogmeinRequestedAt: ts(26 * H), enableLogmeinRequestedBy: ADMIN, enableLogmeinDeliveredAt: ts(20 * H + 10 * MIN) },
    top: { logmeinEnableResult: {
      at: iso(20 * H + 5 * MIN), ok: false, receivedAt: iso(20 * H),
      before: { state: "disabled", startType: "disabled" }, after: { state: "disabled", startType: "disabled" },
      steps: ["Could not set LogMeIn to automatic (sc exit 5): [SC] ChangeServiceConfig FAILED 5: Access is denied. (sample)"],
      error: "Could not set LogMeIn to start automatically",
    } },
    defender: "passive",
    wu: wuMixed(),
  });
  endpoint({
    host: "LRV-SURGERY-01", client: "lrv", int: "10.60.10.110", ext: "192.0.2.140", isp: 1, domain: "lrv.sample.example",
    probes: { sentinelone: s1("unknown", "22.1.4.10010") },
    defender: "passive",
  });
  endpoint({
    host: "LRV-KENNEL-TAB", client: "lrv", hw: "genericLaptop", int: "10.60.10.120", ext: "192.0.2.140", isp: 1,
    probes: { wsb: { installed: true, version: "10.0.22631", hasPolicy: false, numberOfVersions: 0, targets: [] } },
  });
  endpoint({
    host: "LRV-ADMIN-01", client: "lrv", hw: "t150", os: "s2019", tag: "SAMPLE12", int: "10.60.10.5", ext: "192.0.2.140", isp: 1, domain: "lrv.sample.example",
    // Dell hardware: every part OK now (an inlet temperature warning and a
    // cover opened yesterday are back to normal; see the activity rows).
    agentVersion: HW_AGENT,
    probes: {
      idrac: idrac(),
      omsa: { ...omsaOk(), hardware: hwAllOk(2 * H) },
      wsb: {
        installed: true, version: "10.0.17763", hasPolicy: true, numberOfVersions: 0, nextBackupTime: ahead(6 * H), frequency: "Daily at 21:30", schedule: ["21:30"],
        targets: [{ path: "\\\\?\\Volume{00000000-0000-0000-0000-000000000301}", label: "LRV-ADMIN-01 DISK_01", type: "Disk", sizeBytes: 4000787030016, freeBytes: 4000000000000, formatDate: iso(1 * D) }],
      },
    },
    admins: admins("LRV-ADMIN-01", { builtinEnabled: true }),
    installedAgo: 2 * D,
  });
  endpoint({
    host: "LRV-XRAY-02", client: "lrv", int: "10.60.10.130", ext: "192.0.2.140", isp: 1,
    probes: { network: { externalIp: "192.0.2.140", nics: [], _source: null, _error: "Get-NetAdapter and Win32_NetworkAdapterConfiguration both returned nothing (sample)", _diagnostics: { getNetAdapter: "timed out after 20 s", wmiFallback: "0 rows" } } },
    admins: { _error: "Get-LocalGroupMember: Failed to compare two elements in the array. ADSI fallback: access denied (sample)" },
    wu: { _error: "Windows Update service is disabled (sample)", rebootRequired: false },
    speed: speed(1, { state: "failed" }),
  });
  // Pre-0.14.27 agent: no offlinePeriods field and no localAdmins probe.
  const oldId = endpoint({
    host: "LRV-OLD-WIN10", client: "lrv", os: "w10", int: "10.60.10.140", ext: "192.0.2.140", isp: 1,
    agentVersion: "0.14.24", noOfflineHistory: true, admins: null, speed: null,
    // LogMeIn stopped on an agent too old for Turn LogMeIn on (and too
    // old to report how the service starts).
    probes: { logmein: lmi("", { state: "stopped", startType: null }) },
    config: { autoUpdate: false, forceUpdate: true, webhookEnabled: false, webhookUrl: "https://hooks.example.com/per-host-override", emailEnabled: false },
  });
  const oldDoc = docs.get(`agents/${oldId}`);
  oldDoc.report.network.nics[0].speedMbps = 100;

  // ----- notes -----
  const note = (pcHost, agoMs, body, eventKind, extra = {}) => {
    put(`agents/${agentIds[pcHost]}/notes/${autoId()}`, {
      body, eventKind: eventKind || null, snoozeApplied: null,
      createdBy: extra.by || TECH, createdByName: extra.name || "Alex Tech (sample)", createdAt: ts(agoMs), ...extra.fields,
    });
  };
  note("BVP-SRV-01", 2 * D, "Disk 0:0:1 failed. Replacement ordered, arriving Friday. Snoozing OMSA emails until then.", "omsa",
    { fields: { snoozeApplied: { until: ahead(5 * D), reason: "Replacement disk ordered (sample)" } } });
  note("BVP-SRV-01", 30 * H, "Backup disk was unplugged by the cleaning crew. Asked the office manager to reconnect it.", "wsb",
    { by: ADMIN, name: "Sample Admin" });
  note("BVP-SRV-01", 10 * D, "Server is due for replacement in Q2. Quote sent.\nKeep an eye on the RAID until then.", null);
  note("HSL-HYP-01", 3 * D, "SMART warning on 0:1:2. Disk is a hot spare, low urgency.", "omsa");
  note("HSL-HYP-01", 20 * H, "NAS share filled up. Pruned old exports, should recover tonight.", "wsb", { by: ADMIN, name: "Sample Admin" });
  note("NWD-FRONT-01", 15 * D, "Front desk endpoint. Do not reboot during office hours (7:30 to 17:00).", null);

  // ----- endpoint events (agents/{id}/events, agent 0.14.57+) -----
  // Stored the way the worker writes them: ts and receivedAt are
  // timestamps, detail strings stay strings (ISO times included).
  // Covered: every kind; a Windows Update restart with its boot; a power
  // loss; a power-button force-off; a blue screen; LogMeIn stopping and
  // starting; lost-connection pairs; a laptop's burst of network changes
  // (more than 50 events, so "Show older" has something to load).
  // HSL-DC-01 has no events and no fleet rows (empty state);
  // LRV-OLD-WIN10 and NWD-OLDPC-07 run agents too old to send events.
  let evSeq = 0;
  const compact = (ms) => new Date(ms).toISOString().replace(/[-:.TZ]/g, "");
  const ev = (h, agoMs, kind, cause, detail = {}, o = {}) => {
    const eventId = o.id || `${o.tag || "sys"}-${7000 + evSeq++}-${compact(now - agoMs)}`;
    const client = docs.get(`agents/${agentIds[h]}`).client;
    put(`agents/${agentIds[h]}/events/${eventId}`, {
      ts: ts(agoMs), kind, cause: cause === undefined ? null : cause, detail, eventId,
      receivedAt: ts(Math.max(0, agoMs - (o.lateMs === undefined ? 20e3 : o.lateMs))),
      hostname: h, client,
    });
    return eventId;
  };
  const durText = (ms) => {
    const m = Math.round(ms / MIN);
    return m < 60 ? `${m} min` : `${Math.floor(m / 60)} h${m % 60 ? ` ${m % 60} min` : ""}`;
  };
  // Same ids and wording as the agent's connection_events().
  const connPair = (h, startAgo, durMs, reason) => {
    const key = compact(now - startAgo);
    const why = reason === "worker_down" ? "Watchtower's server did not answer" : "the internet connection was down";
    const detail = { reason, durationSec: Math.round(durMs / 1000) };
    ev(h, startAgo, "conn_lost", `Could not reach Watchtower (${why})`, detail, { id: `conn-${key}-lost`, lateMs: durMs });
    ev(h, startAgo - durMs, "conn_back", `Reached Watchtower again after ${durText(durMs)}`, detail, { id: `conn-${key}-back`, lateMs: 0 });
  };
  const bootEv = (h, agoMs) => ev(h, agoMs, "boot", "Windows started", { source: "EventLog 6005" });
  const planned = (h, agoMs, restart, user, process, reason, extra = {}) => ev(h, agoMs, restart ? "restart" : "shutdown",
    `${restart ? "Restart" : "Shutdown"} started by ${user} (${process})`,
    { user, process, reason, reasonCode: "0x80020003", type: restart ? "restart" : "power off", ...extra });
  const evIds = {};

  // NWD-FRONT-01: a desktop. Windows Update restart this morning,
  // LogMeIn stopped and started again 20 minutes ago (noticed by the
  // service check), an evening shutdown, the Turn LogMeIn on result.
  evIds.frontLmiUp = ev("NWD-FRONT-01", 20 * MIN, "lmi_up", "LogMeIn service started", { source: "service watch", state: "running", startType: "auto start" }, { tag: "watch" });
  evIds.frontLmiDown = ev("NWD-FRONT-01", 26 * MIN, "lmi_down", "LogMeIn service stopped", { source: "service watch", state: "stopped", startType: "auto start" }, { tag: "watch" });
  bootEv("NWD-FRONT-01", 3 * H);
  planned("NWD-FRONT-01", 3 * H + 3 * MIN, true, "NT AUTHORITY\\SYSTEM", "TrustedInstaller.exe", "Operating System: Upgrade (Planned)");
  bootEv("NWD-FRONT-01", 1 * D + 10 * H);
  planned("NWD-FRONT-01", 1 * D + 23 * H, false, "NWD-FRONT-01\\frontdesk", "explorer.exe", "Other (Unplanned)");
  ev("NWD-FRONT-01", 2 * D + 5 * MIN, "lmi_up", "LogMeIn service started", { source: "SCM 7036" });
  ev("NWD-FRONT-01", 2 * D + 5 * MIN + 20e3, "lmi_start_type", "LogMeIn start type changed: disabled -> auto start", { from: "disabled", to: "auto start", source: "SCM 7040" });
  bootEv("NWD-FRONT-01", 2 * D + 9 * H);
  planned("NWD-FRONT-01", 2 * D + 22 * H, false, "NWD-FRONT-01\\frontdesk", "explorer.exe", "Other (Unplanned)", { comment: "Closing for the night (sample)" });
  connPair("NWD-FRONT-01", 6 * D, 12 * MIN, "internet_down");

  // NWD-SRV-01: a server. Blue screen this morning, a power cut four
  // days ago, someone holding the power button nine days ago.
  bootEv("NWD-SRV-01", 5 * H);
  evIds.srvCrash = ev("NWD-SRV-01", 5 * H + 2 * MIN, "crash", "Blue screen (stop code 0x0000009f)", { stopCode: "0x0000009f", bugcheck: "0x0000009f (0x0000000000000003, 0xffff9a0c11d2e060, 0xffffd20f2a26f750, 0xffff9a0c1f6f3a20) (sample)" });
  connPair("NWD-SRV-01", 3 * D, 6 * MIN, "internet_down");
  bootEv("NWD-SRV-01", 4 * D);
  evIds.srvPower = ev("NWD-SRV-01", 4 * D + 30e3, "unexpected_shutdown", "Windows was not shut down cleanly (power loss, forced power-off or a hang)",
    { source: "Kernel-Power 41 + EventLog 6008", downAt: iso(4 * D + 47 * MIN) });
  bootEv("NWD-SRV-01", 9 * D);
  evIds.srvButton = ev("NWD-SRV-01", 9 * D + 40e3, "unexpected_shutdown", "Forced off with the power button", { source: "Kernel-Power 41", powerButton: true });
  connPair("NWD-SRV-01", 14 * D, 2 * H + 10 * MIN, "worker_down");
  planned("NWD-SRV-01", 20 * D, true, "NWD\\it-admin", "shutdown.exe", "Application: Maintenance (Planned)", { comment: "RAM upgrade (sample)" });
  bootEv("NWD-SRV-01", 20 * D - 4 * MIN);
  // Dell hardware log entries (agent 0.14.59+, kind "hardware"): a power
  // supply lost with its redundancy, a pre-failure DIMM reported by OMSA
  // and by the iDRAC, a fan warning that went back to normal, a storage
  // entry and a hardware log entry. OMSA event IDs follow Dell's table;
  // the iDRAC message IDs and every text are sample values.
  const hwEv = (agoMs, cause, detail) => ev("NWD-SRV-01", agoMs, "hardware", cause, detail, { tag: detail.source === "idrac" ? "idrac" : "omsa" });
  evIds.hwPs2 = hwEv(6 * H, "Power supply critical: PS 2", { category: "power", severity: "critical", source: "omsa", eventId: 1354, component: "PS 2", message: "Power supply detected a failure. Sensor location: PS 2. Power supply state: Present, AC lost (sample)", cleared: false });
  evIds.hwRedundancy = hwEv(6 * H - 20e3, "Power supply critical: PSU redundancy", { category: "power", severity: "critical", source: "omsa", eventId: 1304, component: "PSU redundancy", message: "Redundancy lost. Redundancy unit: System Board PS Redundancy (sample)", cleared: false });
  evIds.hwB3 = hwEv(3 * D, "Memory warning: DIMM_B3", { category: "memory", severity: "warning", source: "omsa", eventId: 1403, component: "DIMM_B3", message: "Memory device status is non-critical. Memory device location: DIMM_B3. Possible cause: single bit warning error rate exceeded (sample)", cleared: false });
  evIds.hwB3Idrac = hwEv(3 * D + 4 * MIN, "Memory warning: DIMM B3", { category: "memory", severity: "warning", source: "idrac", eventId: "MEM0701", component: "DIMM_B3", message: "Correctable memory error rate exceeded for DIMM_B3 (sample)", cleared: false });
  evIds.hwFanBack = hwEv(5 * D, "Fan back to normal: System Board Fan3", { category: "fan", severity: "info", source: "omsa", eventId: 1102, component: "System Board Fan3", message: "Fan sensor returned to a normal value. Sensor location: System Board Fan3 RPM (sample)", cleared: true });
  evIds.hwFanWarn = hwEv(5 * D + 2 * H, "Fan warning: System Board Fan3", { category: "fan", severity: "warning", source: "omsa", eventId: 1103, component: "System Board Fan3", message: "Fan sensor detected a warning value. Sensor location: System Board Fan3 RPM, reading 1320 RPM (sample)", cleared: false });
  evIds.hwStorage = hwEv(9 * D, "Storage warning: Physical Disk 0:1:1", { category: "storage", severity: "warning", source: "omsa", eventId: 2335, component: "Physical Disk 0:1:1", message: "Patrol read found and corrected a media error on Physical Disk 0:1:1 (sample)", cleared: false });
  evIds.hwLog = hwEv(11 * D, "Hardware warning: Hardware log", { category: "other", severity: "warning", source: "omsa", eventId: 1553, component: "Hardware log", message: "Log size is near or at capacity (sample)", cleared: false });

  // HSL-PARTNER-LT: a laptop. Every working day: wake, Wi-Fi on, a
  // network swap at lunch, Wi-Fi off, sleep. Today a VPN flapped eight
  // times; yesterday LogMeIn crashed and Windows restarted it; a week
  // ago the battery ran flat.
  const lt = "HSL-PARTNER-LT";
  for (let i = 0; i < 8; i++) {
    ev(lt, 40 * MIN + i * 2 * MIN, i % 2 ? "net_down" : "net_up", i % 2 ? "Disconnected from a network" : "Connected to a network", { category: "public" }, { tag: "net" });
  }
  connPair(lt, 1 * H + 30 * MIN, 25 * MIN, "worker_down");
  evIds.ltLmiUp = ev(lt, 1 * D + 2 * H, "lmi_up", "LogMeIn service started", { source: "SCM 7036" });
  evIds.ltLmiDown = ev(lt, 1 * D + 2 * H + 1 * MIN, "lmi_down", "LogMeIn stopped unexpectedly", { source: "SCM 7031" });
  for (let day = 0; day < 7; day++) {
    const base = day * D;
    ev(lt, base + 9 * H, "net_down", "Disconnected from a network", { category: "private" }, { tag: "net" });
    ev(lt, base + 9 * H + 1 * MIN, "sleep", "Went to sleep", { targetState: "4", reason: "7" });
    ev(lt, base + 13 * H, "net_up", "Connected to a network", { category: "public" }, { tag: "net" });
    ev(lt, base + 13 * H + 2 * MIN, "net_down", "Disconnected from a network", { category: "private" }, { tag: "net" });
    ev(lt, base + 17 * H, "net_up", "Connected to a network", { category: "private" }, { tag: "net" });
    ev(lt, base + 17 * H + 1 * MIN, "wake", "Woke from sleep (Power Button)", { wakeSource: "Power Button", sleptAt: iso(base + 1 * D + 9 * H) });
  }
  bootEv(lt, 7 * D + 18 * H);
  evIds.ltBattery = ev(lt, 7 * D + 18 * H + 20e3, "unexpected_shutdown", "Windows restarted without shutting down cleanly (power loss, forced power-off or a hang)",
    { source: "Kernel-Power 41 + EventLog 6008", downAt: iso(7 * D + 21 * H) });
  bootEv(lt, 8 * D + 1 * MIN);
  planned(lt, 8 * D + 3 * MIN, true, "HSL-PARTNER-LT\\partner", "explorer.exe", "Other (Planned)");

  // ----- activity -----
  const host = (h) => ({ type: "host", id: agentIds[h], label: h });
  const agentActor = (h) => ({ type: "agent", id: agentIds[h] });
  const adminActor = (email = ADMIN) => ({ type: "admin", id: email });
  let actSeq = 0;
  const act = (agoMs, type, target, client, details, actor) => {
    const t = iso(agoMs);
    put(`activity/${t.replace(/[:.]/g, "-")}-s${String(actSeq++).padStart(3, "0")}`, { ts: t, type, actor, target, client: client ? clients[client].name : null, details: details || {} });
  };
  act(8 * MIN, "host_first_seen", host("BVP-NEW-01"), "bvp", { agentVersion: LATEST_AGENT, externalIp: "192.0.2.50" }, agentActor("BVP-NEW-01"));
  act(3 * H, "ip_change", host("HSL-PARTNER-LT"), "hsl", { previousIp: "198.51.100.20", newIp: "203.0.113.77" }, agentActor("HSL-PARTNER-LT"));
  act(6 * H, "agent_decommissioned", host("CRF-SHOP-PC"), "crf", { reason: "Replaced by a new shop endpoint (sample)" }, adminActor());
  act(10 * H, "wsb_failure", host("HSL-HYP-01"), "hsl", { result: "Failed" }, agentActor("HSL-HYP-01"));
  act(11 * H, "wsb_failure", host("BVP-SRV-01"), "bvp", { result: "Failed" }, agentActor("BVP-SRV-01"));
  act(10 * H - 5 * MIN, "wsb_warnings", host("HSL-HYP-01"), "hsl", { count: 2, components: ["HSL-FILE-01", "HSL-PRINT-01"] }, agentActor("HSL-HYP-01"));
  act(8 * D, "hyperv_avhdx_found", host("HSL-HYP-01"), "hsl", { count: 46, vmNames: ["HSL-FILE-01"], runningOnAvhdx: true, totalBytes: hypervSample.avhdxTotalBytes }, agentActor("HSL-HYP-01"));
  act(60 * D, "hyperv_avhdx_cleared", host("HSL-HYP-01"), "hsl", { count: 0, reason: "files_gone", listedCount: 0 }, agentActor("HSL-HYP-01"));
  act(5 * D, "hyperv_avhdx_cleared", host("HSL-HV-LAB"), "hsl", { previousCount: 2, reason: "not_running", stillListed: 2, listedCount: 2 }, agentActor("HSL-HV-LAB"));
  act(20 * H, "endpoint_note_added", host("HSL-HYP-01"), "hsl", { eventKind: "wsb" }, adminActor());
  act(26 * H, "alerts_snoozed", host("BVP-NURSE-01"), "bvp", { kind: "wu-critical", hours: 72 }, adminActor(TECH));
  act(30 * H, "monitoring_disabled", host("BVP-LAB-PC"), "bvp", { kind: "disk", monitorField: "monitorDisk" }, adminActor(TECH));
  act(30 * H + 5 * MIN, "marked_false_positive", host("BVP-LAB-PC"), "bvp", { kind: "wsb", monitorField: "monitorWsb", reason: "Lab endpoint uses Carbonite, not WSB (sample)" }, adminActor(TECH));
  act(2 * D, "force_update_requested", host("LRV-OLD-WIN10"), "lrv", { currentVersion: "0.14.24" }, adminActor());
  act(3 * H, "logmein_enable_requested", host("NWD-SRV-01"), "nwd", { currentVersion: LATEST_AGENT, when: iso(3 * H) }, adminActor(TECH));
  act(20 * H, "logmein_enable_failed", host(longHost), "lrv", { at: iso(20 * H + 5 * MIN), before: { state: "disabled", startType: "disabled" }, after: { state: "disabled", startType: "disabled" }, error: "Could not set LogMeIn to start automatically", steps: ["Could not set LogMeIn to automatic (sc exit 5): [SC] ChangeServiceConfig FAILED 5: Access is denied. (sample)"] }, agentActor(longHost));
  act(26 * H, "logmein_enable_requested", host(longHost), "lrv", { currentVersion: LATEST_AGENT, when: iso(26 * H) }, adminActor());
  act(2 * D, "logmein_enable_applied", host("NWD-FRONT-01"), "nwd", { at: iso(2 * D + 5 * MIN), before: { state: "stopped", startType: "disabled" }, after: { state: "running", startType: "auto" }, error: null, steps: ["Set LogMeIn to start automatically", "Started LogMeIn", "LogMeIn is running"] }, agentActor("NWD-FRONT-01"));
  act(2 * D + 2 * H, "logmein_enable_requested", host("NWD-FRONT-01"), "nwd", { currentVersion: LATEST_AGENT, when: iso(2 * D + 2 * H) }, adminActor());
  act(4 * D, "logmein_enable_cancelled", host("NWD-FRONT-02"), "nwd", { wasPending: true, when: iso(4 * D) }, adminActor(TECH));
  act(4 * D + 30 * MIN, "logmein_enable_requested", host("NWD-FRONT-02"), "nwd", { currentVersion: LATEST_AGENT, when: iso(4 * D + 30 * MIN) }, adminActor(TECH));
  act(2 * D + 1 * H, "update_applied", host("LRV-SURGERY-01"), "lrv", { from: "0.14.54", to: LATEST_AGENT, direction: "upgrade" }, agentActor("LRV-SURGERY-01"));
  act(14 * D - 1 * MIN, "update_applied", host("NWD-FRONT-02"), "nwd", { from: "0.14.50", to: LATEST_AGENT, direction: "upgrade", forced: true }, agentActor("NWD-FRONT-02"));
  act(3 * D, "backup_disk_aged", host("BVP-SRV-01"), "bvp", { target: "BVP-SRV-01 2023_10_18 DISK_01", ageDays: 1147, thresholdDays: 913, newestBackup: iso(6 * D) }, agentActor("BVP-SRV-01"));
  act(4 * D, "omsa_warning", host("HSL-HYP-01"), "hsl", { rollup: "warn", issues: ["1 disk flagged by SMART"] }, agentActor("HSL-HYP-01"));
  act(5 * D, "monitoring_enabled", host("NWD-FRONT-02"), "nwd", { kind: "omsa", monitorField: "monitorOmsa" }, adminActor());
  act(6 * D, "omsa_cleared", host("NWD-SRV-01"), "nwd", {}, agentActor("NWD-SRV-01"));
  act(7 * D, "alerts_unsnoozed", host("NWD-XRAY-01"), "nwd", { kind: "snooze" }, adminActor(TECH));
  act(9 * D, "omsa_warning", host("BVP-SRV-01"), "bvp", { rollup: "bad", issues: ["1 physical disk not healthy", "1 RAID array not healthy"] }, agentActor("BVP-SRV-01"));
  act(10 * D, "host_retired", host("CRF-WAREHOUSE"), "crf", { from: "active", to: "retired" }, adminActor());
  act(12 * D, "host_reassigned", host("HSL-RECEPTION"), "hsl", { previousClient: clients.nwd.name, newClient: clients.hsl.name }, adminActor());
  act(14 * D, "force_update_applied", host("NWD-FRONT-02"), "nwd", { version: LATEST_AGENT }, agentActor("NWD-FRONT-02"));
  act(16 * D, "agent_reactivated", host("NWD-THIN-01"), "nwd", {}, agentActor("NWD-THIN-01"));
  act(20 * D, "token_revoked", { type: "client", id: clients.hsl.id, label: clients.hsl.name }, null, { label: "Laptop refresh 2025" }, adminActor());
  act(25 * D, "client_help_desk_url_set", { type: "client", id: clients.lrv.id, label: clients.lrv.name }, null, { url: clients.lrv.helpDeskUrl }, adminActor());
  act(32 * D, "client_deleted", { type: "client", id: "sample-client-gone", label: "Old Mill Bakery (sample)" }, null, { tokenCount: 1 }, adminActor());
  act(45 * D, "agent_uninstalled", host("CRF-OLD-SRV"), "crf", { reason: "Uninstalled from Programs and Features (sample)" }, agentActor("CRF-OLD-SRV"));
  act(5 * D + 1 * H, "token_generated", { type: "client", id: clients.qpb.id, label: clients.qpb.name }, null, { label: "Initial", auto: true }, adminActor());
  act(5 * D + 2 * H, "client_added", { type: "client", id: clients.qpb.id, label: clients.qpb.name }, null, { notes: clients.qpb.notes }, adminActor());

  // Endpoint events the worker mirrors into the fleet log (same eventId
  // as the event doc; details.at is when it happened, ts when logged).
  const evDoc = (h, id) => docs.get(`agents/${agentIds[h]}/events/${id}`);
  const mirror = (h, client, type, id, loggedAgo) => {
    const e = evDoc(h, id);
    act(loggedAgo, type, host(h), client, { at: new Date(e.ts.toMillis()).toISOString(), kind: e.kind, cause: e.cause, eventId: id, source: e.detail.source || null }, agentActor(h));
  };
  mirror("NWD-FRONT-01", "nwd", "logmein_up", evIds.frontLmiUp, 19 * MIN);
  mirror("NWD-FRONT-01", "nwd", "logmein_down", evIds.frontLmiDown, 25 * MIN);
  mirror("NWD-SRV-01", "nwd", "endpoint_crash", evIds.srvCrash, 5 * H - 1 * MIN);
  mirror("NWD-SRV-01", "nwd", "endpoint_unexpected_shutdown", evIds.srvPower, 4 * D - 1 * MIN);
  mirror("NWD-SRV-01", "nwd", "endpoint_unexpected_shutdown", evIds.srvButton, 9 * D - 1 * MIN);
  mirror("HSL-PARTNER-LT", "hsl", "logmein_up", evIds.ltLmiUp, 1 * D + 2 * H - 1 * MIN);
  mirror("HSL-PARTNER-LT", "hsl", "logmein_down", evIds.ltLmiDown, 1 * D + 2 * H - 1 * MIN);
  // Older than the laptop's first 50 events: the drawer shows this fleet
  // row until Show older loads the event itself.
  mirror("HSL-PARTNER-LT", "hsl", "endpoint_unexpected_shutdown", evIds.ltBattery, 7 * D + 18 * H - 2 * MIN);

  // Dell hardware activity (worker 0.7.0, type hw_<category>). A row
  // built from a log entry carries its time in details.at; a state change
  // seen at check-in has at: null. The 3-day DIMM entries from OMSA and
  // the iDRAC make one row, as the worker merges them.
  const hwAct = (h, client, cat, loggedAgo, d) => act(loggedAgo, `hw_${cat}`, host(h), client, {
    severity: d.severity, source: d.source || null, component: d.component || null, state: d.state || null,
    message: d.message || null, eventId: d.eventId ?? null, cleared: d.cleared === true, at: d.atAgo == null ? null : iso(d.atAgo),
  }, agentActor(h));
  const hwEvDetail = (id) => evDoc("NWD-SRV-01", id).detail;
  const fromEv = (id, atAgo, extra = {}) => ({ ...hwEvDetail(id), atAgo, ...extra });
  hwAct("NWD-SRV-01", "nwd", "power", 6 * H - 1 * MIN, fromEv(evIds.hwPs2, 6 * H, { state: "Lost" }));
  hwAct("NWD-SRV-01", "nwd", "power", 6 * H - 1 * MIN, fromEv(evIds.hwRedundancy, 6 * H - 20e3, { state: "Lost" }));
  hwAct("NWD-SRV-01", "nwd", "memory", 3 * D - 1 * MIN, fromEv(evIds.hwB3, 3 * D, { state: "Non-critical" }));
  hwAct("NWD-SRV-01", "nwd", "fan", 5 * D - 1 * MIN, fromEv(evIds.hwFanBack, 5 * D));
  hwAct("NWD-SRV-01", "nwd", "fan", 5 * D + 2 * H - 1 * MIN, fromEv(evIds.hwFanWarn, 5 * D + 2 * H));
  hwAct("NWD-SRV-01", "nwd", "storage", 9 * D - 1 * MIN, fromEv(evIds.hwStorage, 9 * D));
  hwAct("NWD-SRV-01", "nwd", "other", 11 * D - 1 * MIN, fromEv(evIds.hwLog, 11 * D));
  // LRV-ADMIN-01 (all OK now): an inlet temperature warning that cleared,
  // and the cover opened and closed, reported by the iDRAC.
  hwAct("LRV-ADMIN-01", "lrv", "temperature", 20 * H, { severity: "warning", source: "omsa", eventId: 1053, component: "System Board Inlet Temp", state: "Non-critical", message: "Temperature sensor detected a warning value. Sensor location: System Board Inlet Temp, reading 43 C (sample)", atAgo: 20 * H + 1 * MIN });
  hwAct("LRV-ADMIN-01", "lrv", "temperature", 17 * H, { severity: "info", source: null, component: "System Board Inlet Temp", state: "Ok", cleared: true, atAgo: null });
  hwAct("LRV-ADMIN-01", "lrv", "intrusion", 30 * H, { severity: "critical", source: "idrac", eventId: "INT0001", component: "Main chassis intrusion", state: "Breached", message: "The chassis is open while the power is on (sample)", atAgo: 30 * H + 2 * MIN });
  hwAct("LRV-ADMIN-01", "lrv", "intrusion", 29 * H, { severity: "info", source: "idrac", eventId: "INT0002", component: "Main chassis intrusion", message: "The chassis is closed while the power is on (sample)", cleared: true, atAgo: 29 * H + 1 * MIN });

  return docs;
}

// ---------------------------------------------------------------------------
// Fake network: worker endpoints answer from the in-memory store; GitHub gets
// a canned release list; same-origin files pass through; everything else is
// refused so sample mode never reaches a real service.
// ---------------------------------------------------------------------------
function createFetch({ store, fs, workerUrl, user }) {
  const json = (body, status = 200) => Promise.resolve(new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } }));
  const notAvailable = (what) => json({ ok: false, error: `${what} is not available with sample data. Nothing was sent.` }, 503);
  const readBody = (init) => { try { return JSON.parse((init && init.body) || "{}"); } catch { return {}; } };
  const logAct = (type, target, client, details) => fs.addDoc(fs.collection(null, "activity"), workerShape({
    ts: new Date().toISOString(), type, actor: { type: "admin", id: user.email }, target, client: client || null, details: details || {},
  }));
  const ensureConfig = (pcId) => {
    const path = `agents/${pcId}/config/current`;
    if (!store.has(path)) store.set(path, { enabled: true, emailEnabled: true, webhookEnabled: null, webhookUrl: null, uninstall: false, autoUpdate: true, clientIdOverride: null });
    return fs.doc(null, "agents", pcId, "config", "current");
  };
  const originalClient = new Map();

  async function workerRoute(path, query, init) {
    const body = readBody(init);
    switch (path) {
      case "/latest-version":
        return json({ ok: true, version: LATEST_AGENT, downloadUrl: `https://example.com/sample/Watchtower-Setup-${LATEST_AGENT}.exe`, sha256: "0123456789abcdef".repeat(4), notes: "Sample release (canned answer).", source: "github" });
      case "/warranty": {
        const tag = query.get("serviceTag") || "";
        const today = new Date();
        const day = (n) => new Date(today.getTime() + n * D).toISOString();
        if (tag === "SAMPLE1" || tag === "SAMPLE4") return json({ status: "active", daysRemaining: 412, endDate: day(412), level: "Sample ProSupport, next business day", productLine: "Sample product line", machineDescription: "Sample Dell machine", shipDate: day(-683), entitlementCount: 2 });
        if (tag === "SAMPLE6") return json({ status: "active", daysRemaining: 21, endDate: day(21), level: "Sample Basic hardware", shipDate: day(-1074), entitlementCount: 1 });
        if (tag === "SAMPLE7" || tag === "SAMPLE9") return json({ status: "expired", daysRemaining: -230, endDate: day(-230), level: "Sample Basic hardware", shipDate: day(-1325), entitlementCount: 1 });
        // Dental software report: SAMPLE4 healthy, SAMPLE6 ending within 90
        // days, SAMPLE7 and SAMPLE9 expired, SAMPLE10 not found, SAMPLE12 a
        // failed lookup. A 503 here would read as "lookup not set up" for
        // the whole fleet, so the failure is a plain 502.
        if (tag === "SAMPLE12") return json({ error: "Dell did not answer" }, 502);
        return json({ error: "not found" }, 404);
      }
      case "/test-webhook":
        return json({ ok: false, error: "Webhook tests are not available with sample data. Nothing was sent." });
      case "/resend-intake":
        return notAvailable("Resending the intake email");
      case "/decommission": {
        const p = `agents/${body.pcId}`;
        if (!store.has(p)) return json({ error: "Endpoint not found" }, 404);
        await fs.updateDoc(fs.doc(null, "agents", body.pcId), {
          decommissioned: true, decommissionedAt: SampleTimestamp.now(), decommissionedBy: "admin",
          decommissionedByEmail: user.email, decommissionedReason: body.reason || null,
        });
        await fs.setDoc(ensureConfig(body.pcId), { uninstall: true }, { merge: true });
        const a = store.get(p);
        await logAct("agent_decommissioned", { type: "host", id: body.pcId, label: a.hostname }, a.client, { reason: body.reason || null });
        return json({ ok: true });
      }
      case "/force-update": {
        const a = store.get(`agents/${body.pcId}`);
        if (!a) return json({ error: "Endpoint not found" }, 404);
        await fs.setDoc(ensureConfig(body.pcId), { forceUpdate: true }, { merge: true });
        await logAct("force_update_requested", { type: "host", id: body.pcId, label: a.hostname }, a.client, { currentVersion: a.agentVersion });
        return json({ ok: true });
      }
      case "/enable-logmein": {
        // Same answers as the worker's handleEnableLogmein, kept in memory.
        const a = store.get(`agents/${body.pcId}`);
        if (!body.pcId) return json({ error: "pcId required" }, 400);
        if (!a) return json({ error: "Agent not found" }, 404);
        const nowIso = new Date().toISOString();
        const target = { type: "host", id: body.pcId, label: a.hostname };
        if (body.cancel === true) {
          const cfg = store.get(`agents/${body.pcId}/config/current`);
          const wasPending = !!(cfg && cfg.enableLogmein === true);
          await fs.setDoc(ensureConfig(body.pcId), workerShape({ enableLogmein: false, enableLogmeinCancelledAt: nowIso, enableLogmeinCancelledBy: user.email }), { merge: true });
          await logAct("logmein_enable_cancelled", target, a.client, { wasPending, when: nowIso });
          return json({ ok: true, pcId: body.pcId, cancelled: true, wasPending });
        }
        const v = a.agentVersion || "unknown";
        const p = (x) => String(x).split(".").map(n => parseInt(n, 10) || 0);
        const [x1, x2, x3] = p(v), [m1, m2, m3] = p(LMI_ENABLE_MIN_AGENT);
        const tooOld = !/^\d+\.\d+\.\d+$/.test(v) || (x1 - m1 || x2 - m2 || x3 - m3) < 0;
        if (tooOld) {
          return json({ error: `This endpoint runs agent ${v}. Turn LogMeIn on needs agent ${LMI_ENABLE_MIN_AGENT} or newer. Update the agent first.`, code: "agent_too_old", currentVersion: v, minVersion: LMI_ENABLE_MIN_AGENT }, 409);
        }
        await fs.setDoc(ensureConfig(body.pcId), workerShape({ enableLogmein: true, enableLogmeinRequestedAt: nowIso, enableLogmeinRequestedBy: user.email }), { merge: true });
        await logAct("logmein_enable_requested", target, a.client, { currentVersion: v, when: nowIso });
        return json({ ok: true, pcId: body.pcId, currentVersion: v, requestedAt: nowIso });
      }
      case "/reassign-client": {
        const a = store.get(`agents/${body.pcId}`);
        if (!a) return json({ ok: false, error: "Endpoint not found" }, 404);
        if (!originalClient.has(body.pcId)) originalClient.set(body.pcId, { client: a.client, clientId: a.clientId });
        let target = originalClient.get(body.pcId);
        if (body.clientId) {
          const c = store.get(`clients/${body.clientId}`);
          if (!c) return json({ ok: false, error: "Client not found" }, 404);
          target = { client: c.name, clientId: body.clientId };
        }
        await fs.updateDoc(fs.doc(null, "agents", body.pcId), { client: target.client, clientId: target.clientId });
        await fs.setDoc(ensureConfig(body.pcId), { clientIdOverride: body.clientId || null }, { merge: true });
        await logAct("host_reassigned", { type: "host", id: body.pcId, label: a.hostname }, target.client, { previousClient: a.client, newClient: target.client });
        return json({ ok: true, client: target.client });
      }
      case "/rename-client": {
        const c = store.get(`clients/${body.clientId}`);
        if (!c) return json({ ok: false, error: "Client not found" }, 404);
        if (c.name === body.newName) return json({ ok: true, noop: true });
        let cascadedAgents = 0;
        let cascadedTokens = 0;
        for (const [path, d] of Array.from(store)) {
          if (/^agents\/[^/]+$/.test(path) && d.clientId === body.clientId) { await fs.updateDoc(fs.doc(null, path), { client: body.newName }); cascadedAgents++; }
          if (/^install_tokens\/[^/]+$/.test(path) && d.clientId === body.clientId) { await fs.updateDoc(fs.doc(null, path), { clientName: body.newName }); cascadedTokens++; }
        }
        await fs.updateDoc(fs.doc(null, "clients", body.clientId), { name: body.newName });
        await logAct("client_renamed", { type: "client", id: body.clientId, label: body.newName }, null, { from: c.name, to: body.newName });
        return json({ ok: true, newName: body.newName, cascadedAgents, cascadedTokens });
      }
      default:
        return json({ ok: false, error: `Sample data has no answer for ${path}.` }, 501);
    }
  }

  return async function sampleFetch(input, init) {
    const raw = typeof input === "string" ? input : (input && input.url) || String(input);
    const here = typeof location !== "undefined" ? location : null;
    const url = new URL(raw, here ? here.href : "http://localhost/");
    if (workerUrl && raw.startsWith(workerUrl)) {
      console.info(`[sample] worker call answered locally: ${url.pathname}`);
      return workerRoute(url.pathname, url.searchParams, init);
    }
    if (url.hostname === "api.github.com") {
      console.info("[sample] GitHub releases call answered locally");
      return json([
        { tag_name: "watchtower-v0.14.57", draft: false, name: "Sample newer release (canned)" },
        { tag_name: `watchtower-v${LATEST_AGENT}`, draft: false, name: "Sample release (canned)" },
      ]);
    }
    if (here && url.origin === here.origin) return globalThis.fetch(input, init);
    console.warn(`[sample] blocked network call to ${url.origin}`);
    throw new TypeError(`Blocked in sample mode: ${url.origin}`);
  };
}

// ---------------------------------------------------------------------------
// Visible labelling: a strip above the app and a [Sample] title prefix.
// ---------------------------------------------------------------------------
function installChrome(variant) {
  if (typeof document === "undefined") return;
  if (!document.title.startsWith("[Sample] ")) document.title = "[Sample] " + document.title;
  if (document.getElementById("sampleModeStrip")) return;
  const strip = document.createElement("div");
  strip.id = "sampleModeStrip";
  strip.setAttribute("role", "note");
  strip.style.cssText = [
    "background:var(--warn-soft)", "color:var(--ink)", "border-bottom:1px solid var(--line-strong)",
    // Safe-area padding keeps the text clear of a phone notch (the page
    // uses viewport-fit=cover).
    "padding:max(7px, env(safe-area-inset-top, 0px)) max(16px, env(safe-area-inset-right, 0px)) 7px max(16px, env(safe-area-inset-left, 0px))",
    "font:600 13px/1.4 var(--sans)", "text-align:center",
    "overflow-wrap:anywhere", "box-sizing:border-box", "width:100%", "max-width:100%",
  ].join(";");
  const extra = variant && variant !== "1" ? ` State switch: ${variant}.` : "";
  strip.textContent = "Sample data. Nothing here is real and changes are not saved." + extra;
  document.body.insertBefore(strip, document.body.firstChild);
}

// ---------------------------------------------------------------------------
// Entry point used by index.html.
// ---------------------------------------------------------------------------
export function createSampleBackend({ variant = "1", workerUrl = "", now = Date.now() } = {}) {
  const v = ["1", "empty", "loading", "error", "flaky", "healthy"].includes(variant) ? variant : "1";
  const all = buildFixtures(now);
  const store = new Map();
  // demo=healthy (v0.14.176): only endpoints with nothing wrong, for the
  // TV wall's "All endpoints healthy" state.
  const HEALTHY_HOSTS = new Set(["NWD-FRONT-01", "NWD-FRONT-02", "HSL-DC-01", "BVP-NURSE-02", "CRF-POS-01", "LRV-SURGERY-01"]);
  const hostById = new Map();
  for (const [path, data] of all) {
    const segs = path.split("/");
    if (segs[0] === "agents" && segs.length === 2) hostById.set(segs[1], data.hostname);
  }
  for (const [path, data] of all) {
    // demo=empty: no clients, endpoints, tokens or activity. Settings stay.
    if (v === "empty" && MAIN_COLLECTIONS.has(path.split("/")[0])) continue;
    if (v === "healthy" && path.split("/")[0] === "agents" && !HEALTHY_HOSTS.has(hostById.get(path.split("/")[1]))) continue;
    store.set(path, writtenByWorker(path, data) ? workerShape(data) : data);
  }
  const fsImpl = createFirestore(store, v);
  const authImpl = createAuth();
  const fetchImpl = createFetch({ store, fs: fsImpl.api, workerUrl, user: authImpl.user });
  // Console handle for manual checks, e.g. __wtSample.failNextWrites(1).
  // writeCount() and docs(collection) (v0.14.176) let the TV wall's
  // read-only promise and its counts be checked against the fixtures.
  if (typeof window !== "undefined") window.__wtSample = {
    failNextWrites: fsImpl.failNextWrites,
    writeCount: fsImpl.writeCount,
    docs: (col) => Array.from(store).filter(([p]) => p.split("/").length === 2 && p.split("/")[0] === col).map(([p, d]) => ({ id: p.split("/")[1], ...clone(d) })),
  };
  return {
    variant: v,
    db: fsImpl.db,
    auth: authImpl.auth,
    firestore: fsImpl.api,
    authFns: authImpl.fns,
    fetch: fetchImpl,
    installChrome: () => installChrome(v),
    storageKey: (key) => `wt.sample.${key.replace(/^wt\./, "")}`,
    _store: store,
    _listeners: fsImpl._listeners,
  };
}
