"""
event_sync.py -- queue, send and live-watch for the endpoint event log
(agent 0.14.57+). events.py reads and normalizes; this module decides
when to read, keeps the unsent events in state.json and posts them.

Queue (state.json "eventQueue")
  Newest 500 events, oldest first, de-duplicated by id. An event leaves
  the queue only when the worker acknowledges it: listed in `accepted`,
  `duplicateIds` (already stored) or `rejected` (invalid, never storable).
  The same queue rides along on every check-in as top-level `events`, so
  nothing is lost if /events is unreachable.

Bookmarks (state.json "eventBookmarks")
  {channel: {rid, at}}, advanced in the same write that queues the events
  read past them, so a crash between the two can neither lose nor repeat.

LogMeIn watch (state.json "lmiWatch")
  The last LogMeIn service state seen ({state, startType, at}). About once
  a minute the service asks the Service Control Manager for the current
  state (win32service, no process spawn). A change triggers an immediate
  event-log read and send. Windows 10/11 no longer write SCM 7036 for
  service start/stop, so when the read finds no matching LogMeIn event
  the watcher adds its own (detail.source = "service watch", time = when
  the change was noticed, so within about a minute).

All three keys are written only through config.update_state(); see
config.EVENT_STATE_KEYS. Every public function here swallows its own
errors: nothing in the event log may break a check-in or the service.
"""

import datetime
import socket
import threading
import time

import client
import config as cfg_mod
import events as _events

try:
    import logger as _logger
except Exception:  # pragma: no cover
    _logger = None


QUEUE_MAX = 500
SEND_MAX = 200
RETRY_MIN_SEC = 60
RETRY_MAX_SEC = 60 * 60
STARTUP_GRACE_SEC = 5 * 60    # LogMeIn may start a minute or two after boot
TICK_SEC = 60

LMI_SERVICE = "LogMeIn"       # fixed constant; never from a server response

_collect_lock = threading.Lock()
_retry = {"fails": 0, "next": 0.0}
_status = {"more": False}


def _log(msg):
    if _logger is not None:
        try:
            _logger.log(msg)
        except Exception:
            pass


def _utcnow():
    return datetime.datetime.utcnow()


def _agent_version():
    try:
        import checkin
        return checkin.AGENT_VERSION
    except Exception:
        return "unknown"


# ---------------------------------------------------------------------------
# Queue
# ---------------------------------------------------------------------------

def merge_into_queue(queue, new_events, cap=QUEUE_MAX):
    """Pure: queue + new events, de-duplicated by id, oldest first, only
    the newest `cap` kept."""
    out = []
    seen = set()
    for e in list(queue or []) + list(new_events or []):
        if not isinstance(e, dict):
            continue
        eid = e.get("id")
        if not eid or eid in seen:
            continue
        seen.add(eid)
        out.append(e)
    out.sort(key=lambda e: (e.get("at") or "", e.get("id") or ""))
    if len(out) > cap:
        out = out[-cap:]
    return out


def queue_events(new_events):
    """Add events to the persistent queue. Returns the queue length."""
    if not new_events:
        return len(pending(QUEUE_MAX))

    def mut(s):
        s["eventQueue"] = merge_into_queue(s.get("eventQueue"), new_events)
        return len(s["eventQueue"])
    try:
        return cfg_mod.update_state(mut)
    except Exception as e:
        _log(f"event_sync: queue write failed -- {e}")
        return 0


def pending(limit=SEND_MAX):
    """Oldest `limit` queued events (a copy)."""
    try:
        q = cfg_mod.load_state().get("eventQueue") or []
    except Exception:
        return []
    return [e for e in q if isinstance(e, dict)][:limit]


def ack_ids_from_response(resp, sent):
    """Ids the worker has dealt with for good. Accepts lists of ids
    (`accepted`, `duplicateIds`, `rejected`); as a fallback, when the
    response only has counts that cover everything sent, all of `sent`."""
    if not isinstance(resp, dict):
        return set()
    ids = set()
    for key in ("accepted", "duplicateIds", "rejected"):
        v = resp.get(key)
        if isinstance(v, list):
            ids.update(x for x in v if isinstance(x, str))
    if not ids and resp.get("ok") is True and isinstance(resp.get("accepted"), int):
        dup = resp.get("duplicates") if isinstance(resp.get("duplicates"), int) else 0
        if sent and resp["accepted"] + dup >= len(sent):
            ids = {e.get("id") for e in sent if e.get("id")}
    return ids


def remove_acked(ids):
    """Drop acknowledged ids from the queue. Returns how many left it."""
    if not ids:
        return 0

    def mut(s):
        q = s.get("eventQueue") or []
        kept = [e for e in q if not (isinstance(e, dict) and e.get("id") in ids)]
        s["eventQueue"] = kept
        return len(q) - len(kept)
    try:
        return cfg_mod.update_state(mut)
    except Exception as e:
        _log(f"event_sync: ack write failed -- {e}")
        return 0


def apply_ack(resp, sent):
    """Check-in path: the worker's `events` block in the /checkin
    response. Returns how many events left the queue."""
    try:
        return remove_acked(ack_ids_from_response(resp, sent or []))
    except Exception as e:
        _log(f"event_sync: apply_ack failed -- {e}")
        return 0


# ---------------------------------------------------------------------------
# Reading
# ---------------------------------------------------------------------------

def collect(now=None, sources=None):
    """Read new event-log records past the bookmarks and queue them, in
    one state write. Returns the list of new events. Never raises."""
    try:
        with _collect_lock:
            st = cfg_mod.load_state()
            evs, new_bm, more = _events.read_new_events(
                st.get("eventBookmarks") or {}, now=now, sources=sources)

            def mut(s):
                s["eventBookmarks"] = new_bm
                s["eventQueue"] = merge_into_queue(s.get("eventQueue"), evs)
            cfg_mod.update_state(mut)
            _status["more"] = bool(more)
            if evs:
                _log(f"event_sync: read {len(evs)} new event(s){' (more waiting)' if more else ''}")
            return evs
    except Exception as e:
        _log(f"event_sync: collect failed -- {e}")
        return []


# ---------------------------------------------------------------------------
# Connection history (the endpoint could not reach Watchtower)
# ---------------------------------------------------------------------------

_REASON_TEXT = {
    "internet_down": "the internet connection was down",
    "worker_down": "the internet worked but Watchtower's server did not answer",
}


def _fmt_duration(sec):
    try:
        sec = int(sec)
    except (TypeError, ValueError):
        return None
    if sec < 0:
        return None
    if sec < 60:
        return f"{sec} s"
    m = sec // 60
    if m < 60:
        return f"{m} min"
    h, m = divmod(m, 60)
    if h < 48:
        return f"{h} h {m} min" if m else f"{h} h"
    d, h = divmod(h, 24)
    return f"{d} d {h} h" if h else f"{d} d"


def connection_events(period):
    """A closed offline period -> [conn_lost, conn_back]. These record
    that the endpoint could not reach Watchtower, not that it was off."""
    if not isinstance(period, dict):
        return []
    started = _events.normalize_ts(period.get("startedAt"))
    ended = _events.normalize_ts(period.get("endedAt"))
    if not started or not ended:
        return []
    reason = period.get("reason") or "unknown"
    why = _REASON_TEXT.get(reason, "reason unknown")
    dur = period.get("durationSec")
    dur_text = _fmt_duration(dur)
    key = _events._compact(started)
    detail = {"reason": reason}
    if isinstance(dur, int):
        detail["durationSec"] = dur
    return [
        {
            "id": f"conn-{key}-lost",
            "at": started,
            "kind": "conn_lost",
            "cause": f"Could not reach Watchtower ({why})",
            "detail": dict(detail),
        },
        {
            "id": f"conn-{key}-back",
            "at": ended,
            "kind": "conn_back",
            "cause": "Reached Watchtower again" + (f" after {dur_text}" if dur_text else ""),
            "detail": dict(detail),
        },
    ]


# ---------------------------------------------------------------------------
# Sending
# ---------------------------------------------------------------------------

def _note_failure(now=None):
    now = time.monotonic() if now is None else now
    _retry["fails"] += 1
    wait = min(RETRY_MAX_SEC, RETRY_MIN_SEC * (2 ** (_retry["fails"] - 1)))
    _retry["next"] = now + wait


def _note_success():
    _retry["fails"] = 0
    _retry["next"] = 0.0


def retry_due(now=None):
    now = time.monotonic() if now is None else now
    return now >= _retry["next"]


def send_now(timeout=10, cfg=None):
    """POST the oldest queued events to /events once. Returns
    {ok, sent, removed} or {ok: False, error}. Never raises."""
    batch = pending(SEND_MAX)
    if not batch:
        return {"ok": True, "sent": 0, "removed": 0}
    try:
        cfg = cfg or cfg_mod.load_config()
        payload = {
            "pcId": cfg["pcId"],
            "agentVersion": _agent_version(),
            "hostname": socket.gethostname(),
            "events": batch,
        }
        resp = client.post_events(cfg["workerUrl"], cfg["installToken"], payload, timeout=timeout)
    except Exception as e:
        _note_failure()
        _log(f"event_sync: send of {len(batch)} event(s) failed (try #{_retry['fails']}) -- {e}")
        return {"ok": False, "error": str(e)}
    ids = ack_ids_from_response(resp, batch)
    if not ids:
        _note_failure()
        _log("event_sync: worker answered but acknowledged nothing; keeping the queue")
        return {"ok": False, "error": "nothing acknowledged"}
    removed = remove_acked(ids)
    _note_success()
    _log(f"event_sync: sent {len(batch)} event(s), {removed} acknowledged")
    return {"ok": True, "sent": len(batch), "removed": removed}


# ---------------------------------------------------------------------------
# LogMeIn service watch
# ---------------------------------------------------------------------------

_SCM_STATES = {1: "stopped", 2: "pending", 3: "pending", 4: "running",
               5: "pending", 6: "pending", 7: "stopped"}
_START_TYPES = {0: "boot start", 1: "system start", 2: "auto start",
                3: "demand start", 4: "disabled"}


def query_lmi():
    """Current LogMeIn service state from the SCM, without spawning a
    process: {"state": running|stopped|pending|missing, "startType": ...}
    or None when the SCM cannot be asked."""
    try:
        import win32service
    except Exception:
        return None
    scm = None
    svc = None
    try:
        scm = win32service.OpenSCManager(None, None, win32service.SC_MANAGER_CONNECT)
        try:
            svc = win32service.OpenService(
                scm, LMI_SERVICE,
                win32service.SERVICE_QUERY_STATUS | win32service.SERVICE_QUERY_CONFIG)
        except Exception as e:
            if getattr(e, "winerror", None) == 1060:   # ERROR_SERVICE_DOES_NOT_EXIST
                return {"state": "missing", "startType": None}
            return None
        status = win32service.QueryServiceStatus(svc)
        conf = win32service.QueryServiceConfig(svc)
        return {
            "state": _SCM_STATES.get(status[1], "pending"),
            "startType": _START_TYPES.get(conf[1]),
        }
    except Exception:
        return None
    finally:
        for h in (svc, scm):
            if h is not None:
                try:
                    win32service.CloseServiceHandle(h)
                except Exception:
                    pass


class LmiWatcher:
    """Remembers the last LogMeIn state and reports changes.

    poll() returns None or a change dict:
      {from, to, stateChanged, typeChanged, afterStart, sinceLastPollSec}
    During the first STARTUP_GRACE_SEC after the agent starts, "not
    running" is not reported yet (LogMeIn is often still starting after a
    boot); if it is still not running after that, it is reported with
    afterStart=True."""

    def __init__(self, query=None, clock=None, grace_sec=STARTUP_GRACE_SEC):
        self.query = query or query_lmi
        self.clock = clock or time.monotonic
        self.grace = grace_sec
        self.started = self.clock()
        self.last = None
        self._loaded = False
        self._last_poll = None

    def _load(self):
        try:
            w = cfg_mod.load_state().get("lmiWatch")
        except Exception:
            w = None
        if isinstance(w, dict) and w.get("state") in ("running", "stopped", "missing"):
            self.last = {"state": w.get("state"), "startType": w.get("startType")}

    def _remember(self, st):
        self.last = {"state": st.get("state"), "startType": st.get("startType")}
        rec = dict(self.last)
        rec["at"] = _events.iso_utc(_utcnow())
        try:
            cfg_mod.update_state(lambda s: s.__setitem__("lmiWatch", rec))
        except Exception as e:
            _log(f"event_sync: lmiWatch write failed -- {e}")

    def poll(self):
        now = self.clock()
        since_last = None if self._last_poll is None else now - self._last_poll
        self._last_poll = now
        cur = self.query()
        if not cur or cur.get("state") not in ("running", "stopped", "missing"):
            return None
        if not self._loaded:
            self._load()
            self._loaded = True
        prev = self.last
        if prev is None:
            self._remember(cur)
            return None
        age = now - self.started
        state_changed = cur["state"] != prev.get("state")
        type_changed = (cur.get("startType") != prev.get("startType")
                        and "missing" not in (cur["state"], prev.get("state")))
        if state_changed and cur["state"] != "running" and age < self.grace:
            state_changed = False   # wait out the startup grace period
        if not state_changed and not type_changed:
            return None
        remembered = dict(cur) if state_changed else {
            "state": prev.get("state"), "startType": cur.get("startType")}
        change = {
            "from": dict(prev),
            "to": dict(cur),
            "stateChanged": state_changed,
            "typeChanged": type_changed,
            "afterStart": state_changed and cur["state"] != "running"
                          and age < self.grace + 3 * TICK_SEC,
            "sinceLastPollSec": since_last,
        }
        self._remember(remembered)
        return change


def _has_recent(evs, kind, now_dt, window_sec):
    for e in evs or []:
        if e.get("kind") != kind:
            continue
        t = _events.parse_iso(e.get("at"))
        if t and (now_dt - t).total_seconds() <= window_sec:
            return True
    return False


def watch_events_for_change(change, found, now_dt):
    """Pure: the events the watcher adds for a change when the event log
    (`found` = events just read plus the queue) has none of its own."""
    out = []
    window = 120 + (change.get("sinceLastPollSec") or TICK_SEC)
    at = _events.iso_utc(now_dt)
    key = _events._compact(at)
    frm = change.get("from") or {}
    to = change.get("to") or {}
    if change.get("stateChanged"):
        kind = cause = None
        if to.get("state") == "running":
            kind, cause = "lmi_up", "LogMeIn service is running"
        elif frm.get("state") == "running":
            kind = "lmi_down"
            if to.get("state") == "missing":
                cause = "LogMeIn service was removed"
            elif change.get("afterStart"):
                cause = "LogMeIn was not running when Watchtower started"
            else:
                cause = "LogMeIn service stopped"
        if kind and not _has_recent(found, kind, now_dt, window):
            out.append({
                "id": f"watch-{key}-{kind}",
                "at": at,
                "kind": kind,
                "cause": cause,
                "detail": {"source": "service watch", "state": to.get("state"),
                           "startType": to.get("startType")},
            })
    if change.get("typeChanged") and not _has_recent(found, "lmi_start_type", now_dt, window):
        old = frm.get("startType") or "?"
        new = to.get("startType") or "?"
        out.append({
            "id": f"watch-{key}-lmi_start_type",
            "at": at,
            "kind": "lmi_start_type",
            "cause": f"LogMeIn start type changed: {old} -> {new}",
            "detail": {"source": "service watch", "from": old, "to": new},
        })
    for e in out:
        e["detail"] = {k: v for k, v in e["detail"].items() if v is not None}
    return out


def handle_lmi_change(change, now=None, sources=None):
    """Read the log right away, add watcher events where the log has
    none, queue everything. Returns the watcher events added."""
    try:
        now_dt = now or _utcnow()
        found = collect(now=now_dt, sources=sources) + pending(QUEUE_MAX)
        extra = watch_events_for_change(change, found, now_dt)
        if extra:
            queue_events(extra)
        _log(f"event_sync: LogMeIn change {change.get('from')} -> {change.get('to')}; "
             f"added {len(extra)} watcher event(s)")
        return extra
    except Exception as e:
        _log(f"event_sync: handle_lmi_change failed -- {e}")
        return []


# ---------------------------------------------------------------------------
# Service glue
# ---------------------------------------------------------------------------

class Pump:
    """What the service calls: startup(), tick() about once a minute and
    final_flush() on stop / shutdown. Every method swallows errors."""

    def __init__(self, watcher=None):
        try:
            self.watcher = watcher if watcher is not None else LmiWatcher()
        except Exception:
            self.watcher = None

    def startup(self, stop_wait, attempts=3, gap_sec=10):
        """Report the previous shutdown's cause and this boot. stop_wait
        (seconds) -> True when the service is being stopped."""
        try:
            collect()
            for i in range(attempts):
                if send_now(timeout=10).get("ok"):
                    return True
                if i + 1 < attempts and stop_wait(gap_sec):
                    return False
        except Exception as e:
            _log(f"event_sync: startup send failed -- {e}")
        return False

    def tick(self):
        try:
            change = self.watcher.poll() if self.watcher is not None else None
            if change:
                handle_lmi_change(change)
                send_now(timeout=10)
                return
            if _status.get("more"):
                collect()
            if retry_due() and pending(1):
                send_now(timeout=10)
        except Exception as e:
            _log(f"event_sync: tick failed -- {e}")

    def final_flush(self, timeout=3.0):
        try:
            collect()
            return send_now(timeout=timeout)
        except Exception as e:
            _log(f"event_sync: final flush failed -- {e}")
            return {"ok": False, "error": str(e)}
