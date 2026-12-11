"""
checkin.py — the one-shot "do a check-in now" workflow, shared by the
service's daily timer and the tray's "Check now" menu item.

  load config → collect everything → POST to worker → write state.json
  → if worker says uninstall:true, hand off to the uninstaller.

This function is safe to call multiple times. Concurrent calls are
serialized via a file lock on %ProgramData%\\Watchtower\\.checkin.lock.

v0.14.27: offline-period tracking
  When a check-in fails, we open an entry in state['currentOfflinePeriod']
  with the failure timestamp + the failure reason ('internet_down' if the
  Google/Cloudflare 204 probes also fail, otherwise 'worker_down'). The
  next successful check-in closes the period (sets endedAt + durationSec)
  and appends it to state['offlinePeriods'][]. The agent then ships the
  periods up to the worker in the check-in payload so the dashboard can
  render the host's connectivity timeline. We prune anything older than
  30 days locally to keep state.json bounded.
"""

import datetime
import os
import sys
import time
import socket
import traceback

import config as cfg_mod
import collector
import client
import logger as _logger
import health as _health
import event_sync as _event_sync


# Local cap on how much offline history we keep in state.json. Worker
# stores a longer rolling window in Firestore so the dashboard can show
# multi-month timelines; the agent only needs enough to (a) close out
# in-flight periods and (b) re-send the recent window on each check-in
# in case the worker missed a previous one.
OFFLINE_HISTORY_DAYS = 30


def _read_version():
    """Reads agent/VERSION at runtime. Single source of truth — same file
    is used by build.ps1 for the installer's AppVersion. PyInstaller
    bundles it into the EXE via --add-data, so it lives next to the
    bundled __main__ at runtime under the temp _MEIPASS directory."""
    # PyInstaller frozen mode puts data files in _MEIPASS; dev mode falls
    # back to the file beside this script.
    base = getattr(sys, "_MEIPASS", os.path.dirname(os.path.abspath(__file__)))
    try:
        with open(os.path.join(base, "VERSION"), "r", encoding="utf-8") as f:
            return f.read().strip()
    except OSError:
        return "unknown"


AGENT_VERSION = _read_version()


def _now_iso():
    return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())


# Tray "Check now" drops this file (watchtower_tray.RUN_NOW_MARKER points
# at the same path). Before 0.14.57 nothing read it; the service now looks
# for it on every one-minute tick and runs a check-in right away.
RUN_NOW_MARKER = cfg_mod.DATA_DIR / ".run-now"

# mtime of a marker we acted on but could not delete. Stops a marker that
# refuses to go away (ACL glitch, AV lock) from triggering a check-in on
# every tick: the same file only counts again once it is touched again.
_run_now_seen = {"mtime": None}


def consume_run_now_marker(path=None):
    """True when the tray asked for a check-in. Deletes the marker BEFORE
    the caller runs anything; a delete failure is tolerated without
    spinning (see _run_now_seen). Never raises."""
    p = path or RUN_NOW_MARKER
    try:
        if not p.exists():
            _run_now_seen["mtime"] = None
            return False
        mtime = p.stat().st_mtime
    except OSError:
        return False
    try:
        p.unlink()
        _run_now_seen["mtime"] = None
        return True
    except OSError:
        if _run_now_seen["mtime"] == mtime:
            return False
        _run_now_seen["mtime"] = mtime
        _logger.log("run-now marker could not be deleted; acting on it once")
        return True


def sleep_until_next_checkin(next_wait_sec, wait, tick, run_now=None, clock=None, tick_sec=60):
    """The service's wait between check-ins, cut into tick_sec slices.
      wait(seconds) -> True when the service is stopping
      tick()        -> the event pump's minute tick
      run_now()     -> True when the tray asked for a check-in now
    Returns "stop", "due" (the normal schedule) or "run_now". The caller
    runs the check-in for "due" and "run_now" alike, so the next interval
    is counted from that check-in. time.monotonic keeps counting while the
    machine sleeps, so a check-in that came due during sleep runs soon
    after wake."""
    clock = clock or time.monotonic
    run_now = run_now or consume_run_now_marker
    deadline = clock() + next_wait_sec
    while True:
        remaining = deadline - clock()
        if remaining <= 0:
            return "due"
        if wait(min(tick_sec, remaining)):
            return "stop"
        try:
            tick()
        except Exception as e:
            _logger.log(f"service tick failed (non-fatal) -- {e}")
        if run_now():
            return "run_now"


def _classify_failure(exc):
    """Return one of 'internet_down' / 'worker_down' / 'http_error'.

    'http_error' is a 4xx (bad token / payload) which isn't a network
    issue at all. The other two split network failures by whether our
    own internet is reachable. The disambiguation probe runs ONLY when
    we know the worker call failed -- we don't double-tax the network
    in the happy path.
    """
    kind = getattr(exc, "kind", "network")
    if kind == "http":
        return "http_error"
    # Worker /checkin failed at the network layer. Is the rest of the
    # internet alive? If so, the worker (or Cloudflare in front of it)
    # is the problem.
    if client.check_internet_reachable():
        return "worker_down"
    return "internet_down"


def _prune_offline_periods(periods):
    """Drop periods that ended more than OFFLINE_HISTORY_DAYS ago.
    Keeps the in-flight (no endedAt) entry untouched if any."""
    cutoff = datetime.datetime.utcnow() - datetime.timedelta(days=OFFLINE_HISTORY_DAYS)
    kept = []
    for p in (periods or []):
        ended = p.get("endedAt")
        if not ended:
            kept.append(p)            # in-flight, never drop
            continue
        try:
            t = datetime.datetime.fromisoformat(ended.replace("Z", "+00:00")).replace(tzinfo=None)
        except (ValueError, AttributeError):
            kept.append(p)            # malformed -- keep it, don't lose data
            continue
        if t >= cutoff:
            kept.append(p)
    return kept


def _open_offline_period_if_new(state, reason):
    """Open state['currentOfflinePeriod'] iff one isn't already in flight.
    Don't reopen mid-outage -- preserving the original startedAt is what
    makes the dashboard's 'duration' calculation right."""
    if state.get("currentOfflinePeriod"):
        return
    state["currentOfflinePeriod"] = {
        "startedAt": _now_iso(),
        "reason": reason,
    }


def _close_offline_period_if_any(state):
    """If an offline period is in flight, close it and append to history.
    Called from the success path. Returns the closed period (or None) so
    the caller can log it."""
    cur = state.get("currentOfflinePeriod")
    if not cur:
        return None
    cur["endedAt"] = _now_iso()
    # durationSec = endedAt - startedAt, best-effort
    try:
        started = datetime.datetime.fromisoformat(cur["startedAt"].replace("Z", "+00:00")).replace(tzinfo=None)
        ended = datetime.datetime.fromisoformat(cur["endedAt"].replace("Z", "+00:00")).replace(tzinfo=None)
        cur["durationSec"] = int((ended - started).total_seconds())
    except (ValueError, AttributeError, KeyError):
        cur["durationSec"] = None
    cur["attempts"] = state.get("consecutiveFailures", 0) + 1  # this success closes the streak
    state.setdefault("offlinePeriods", []).append(cur)
    state["offlinePeriods"] = _prune_offline_periods(state["offlinePeriods"])
    state.pop("currentOfflinePeriod", None)
    return cur


def run_checkin():
    """Performs one check-in. Returns the parsed worker response (dict)
    on success, or a dict with {ok:false, error:str} on failure. Always
    writes the result into state.json so the tray reflects it."""
    # Preserve existing state across runs so offline-period tracking +
    # consecutiveFailures survive between check-in attempts.
    state = cfg_mod.load_state() or {}
    state["checkinStartedAt"] = _now_iso()
    _logger.log(f"run_checkin: starting (agent v{AGENT_VERSION})")
    try:
        config = cfg_mod.load_config()
        state["pcId"] = config["pcId"]
        state["client"] = config.get("client")
        state["agentVersion"] = AGENT_VERSION
        _logger.log(f"run_checkin: loaded config (pcId={config['pcId'][:8]}..., client={config.get('client')!r}, worker={config['workerUrl']})")

        report = collector.collect_all()

        # ─── Defense against partial-collection data wipes (agent side) ───
        # Belt-and-suspenders companion to the worker-side merge fix
        # shipped in v0.14.121. If any of the three CRITICAL probes
        # (system / network / storage) returned no usable data on this
        # collection pass, the worker would see a payload missing the
        # source data for top-level fields (Internal IP, OS, Service Tag,
        # Model, C: free) -- which historically nuked them. Now: detect
        # the thin payload, log loudly, retry collection once after a
        # short settle delay, and if the second attempt is still partial,
        # skip the worker post entirely. Skipping is safer than sending
        # a half-formed payload that requires the worker to use merge
        # semantics; the next scheduled check-in (or service restart)
        # will pick up a fresh full collection.
        def _is_thin_report(r):
            # System probe is the most critical -- it's the source of
            # hostname/model/serviceTag/OS/etc. Empty system = always thin.
            sysData = r.get("system") or {}
            if not sysData or len(sysData) == 0:
                return True
            # Network probe drives the Internal IP column. Storage probe
            # drives the C: free column + WSB target detection. Either
            # missing is also a meaningful gap.
            netData = r.get("network") or {}
            stoData = r.get("storage") or {}
            if not netData and not stoData:
                return True
            return False

        if _is_thin_report(report):
            _logger.log(
                f"run_checkin: WARN initial collection returned thin report "
                f"({len(report)} keys, system={'yes' if report.get('system') else 'no'}, "
                f"network={'yes' if report.get('network') else 'no'}, "
                f"storage={'yes' if report.get('storage') else 'no'}) -- "
                f"retrying after 10s settle delay"
            )
            time.sleep(10)
            report = collector.collect_all()
            if _is_thin_report(report):
                _logger.log(
                    f"run_checkin: ABORT second collection still thin "
                    f"({len(report)} keys) -- SKIPPING worker post to "
                    f"protect existing dashboard data. Next scheduled "
                    f"check-in will retry with a fresh collection."
                )
                # Persist what we tried + bump consecutive failures so the
                # service uses backoff for the next attempt. Mark this
                # check-in as a soft-failure (ok=False) so the tray can
                # show a yellow/warn state instead of green.
                state["consecutiveFailures"] = (state.get("consecutiveFailures", 0) or 0) + 1
                state["lastCheckinAttemptAt"] = _now_iso()
                state["ok"] = False
                state["lastError"] = "skipped: thin probe collection (system/network/storage missing)"
                cfg_mod.save_state(state)
                return {"ok": False, "error": state["lastError"], "skipped": True}
            else:
                _logger.log(f"run_checkin: retry succeeded, {len(report)} keys collected")
        # ─── End partial-collection guard ───

        state["lastReport"] = {
            "externalIp": report.get("externalIp"),
            "collectionMs": report.get("collectionMs"),
            "probeErrors": [e["probe"] for e in report.get("probeErrors", [])],
        }

        # Compute this host's worst-state for the tray icon. The full
        # report is too big to drop into state.json (Belarc-lite-style
        # inventory can hit 200KB+), but the tray needs a single-word
        # summary to pick which icon variant to display. health.py's
        # contract: pass the report via a transient state['_report']
        # field, read state['hostHealthState'] back, drop the _report
        # field before save_state writes to disk.
        state["_report"] = report
        state["hostHealthState"] = _health.compute_host_health_state(state)
        state.pop("_report", None)

        # Include offline-period history in the payload so the worker can
        # forward it into Firestore for the dashboard's connectivity chart.
        # Prune in-flight first so a stale in-flight entry doesn't ship.
        existing_periods = _prune_offline_periods(state.get("offlinePeriods", []))
        state["offlinePeriods"] = existing_periods

        payload = {
            "pcId": config["pcId"],
            "agentVersion": AGENT_VERSION,
            "hostname": socket.gethostname(),
            "client": config.get("client"),
            "ts": _now_iso(),
            "report": report,
            "offlinePeriods": existing_periods,
            "consecutiveFailures": state.get("consecutiveFailures", 0),
        }
        # Outcome of the last "Turn LogMeIn on" request. Sent on every
        # check-in; the worker stores + logs it only when `at` changes.
        if state.get("lastLogmeinEnable"):
            payload["logmeinEnable"] = state.get("lastLogmeinEnable")
        # Endpoint event log (0.14.57): read anything new from the Windows
        # event log, then send the queue along as top-level `events`. The
        # same queue also goes to /events from the service's minute tick;
        # whichever the worker acknowledges first removes it.
        queued_events = []
        try:
            _event_sync.collect()
            queued_events = _event_sync.pending(_event_sync.SEND_MAX)
        except Exception as e:
            _logger.log(f"run_checkin: event log read failed (non-fatal) -- {e}")
        if queued_events:
            payload["events"] = queued_events
        _logger.log(f"run_checkin: collected {len(report)} keys, posting to worker")
        resp = client.post_checkin(
            worker_url=config["workerUrl"],
            install_token=config["installToken"],
            payload=payload,
        )
        # Success path. Close any in-flight offline period and reset the
        # consecutive-failures counter.
        closed = _close_offline_period_if_any(state)
        if closed:
            _logger.log(f"run_checkin: closed offline period: started={closed.get('startedAt')}, duration={closed.get('durationSec')}s, reason={closed.get('reason')}")
        # Event log: drop what the worker acknowledged, then queue the
        # closed offline period as conn_lost / conn_back ("could not reach
        # Watchtower"). They go out on the next minute tick or check-in.
        try:
            if queued_events:
                n = _event_sync.apply_ack(resp.get("events"), queued_events)
                _logger.log(f"run_checkin: worker acknowledged {n} of {len(queued_events)} event(s)")
            if closed:
                _event_sync.queue_events(_event_sync.connection_events(closed))
        except Exception as e:
            _logger.log(f"run_checkin: event queue update failed (non-fatal) -- {e}")
        state["consecutiveFailures"] = 0
        state.pop("lastFailureKind", None)
        state["lastCheckinAt"] = _now_iso()
        state["lastResponse"] = resp
        state["ok"] = True
        # Promote helpDeskUrl from the response config to a top-level
        # state field so the tray can read it cheaply at menu-open time
        # without parsing the full lastResponse blob. Always assigned
        # (even when None) so a cleared URL is reflected immediately
        # rather than leaving a stale value behind.
        cfg_resp = resp.get("config") or {}
        state["helpDeskUrl"] = cfg_resp.get("helpDeskUrl") or None
        # Also retain the resolved client name so the tray menu can
        # label the link "Open <Client> help desk" rather than the
        # generic phrasing.
        if cfg_resp.get("client") or resp.get("client"):
            state["clientName"] = cfg_resp.get("client") or resp.get("client")
        # Lifecycle + cadence override. When the worker classifies this
        # host as "retired", it returns checkInIntervalSec=1209600 (14
        # days). The service loop reads state["nextCheckinIntervalSec"]
        # and uses it for the next sleep instead of the default 24h.
        # Active hosts clear the override so changes back to "active"
        # take effect on the next cycle.
        state["lifecycle"] = cfg_resp.get("lifecycle") or "active"
        next_interval = cfg_resp.get("checkInIntervalSec")
        if isinstance(next_interval, (int, float)) and next_interval > 0:
            state["nextCheckinIntervalSec"] = int(next_interval)
        else:
            state.pop("nextCheckinIntervalSec", None)
        cfg_mod.save_state(state)
        _logger.log(f"run_checkin: SUCCESS (worker ok={resp.get('ok')}, uninstall={resp.get('uninstall', False)})")

        # "Turn LogMeIn on" (admin-requested, delivered once by the
        # worker). Strict `is True`: only a JSON boolean true counts.
        # Runs AFTER the cadence block above so its 5-minute override is
        # not popped, and BEFORE the updater below so an update that
        # restarts the service cannot cut it short. The next check-in
        # (about 5 min later) carries the result to the dashboard and,
        # with no override from the worker, drops back to 24h.
        if cfg_resp.get("enableLogmein") is True:
            try:
                import actions
                _logger.log("run_checkin: worker requested Turn LogMeIn on")
                lmi_result = actions.enable_logmein()
                _logger.log(
                    f"run_checkin: Turn LogMeIn on ok={lmi_result.get('ok')} "
                    f"before={lmi_result.get('before')} after={lmi_result.get('after')} "
                    f"error={lmi_result.get('error')!r} steps={lmi_result.get('steps')}"
                )
            except Exception as e:
                lmi_result = {
                    "at": _now_iso(), "ok": False, "before": None, "after": None,
                    "steps": [], "error": f"enable_logmein could not run: {e}",
                }
                _logger.log(f"run_checkin: Turn LogMeIn on FAILED -- {e}")
            state["lastLogmeinEnable"] = lmi_result
            cur = state.get("nextCheckinIntervalSec")
            if not (isinstance(cur, (int, float)) and 0 < cur < 300):
                state["nextCheckinIntervalSec"] = 300
            cfg_mod.save_state(state)

        # Honor per-PC autoUpdate flag OR the one-shot forceUpdate flag
        # — if EITHER is set, ping the worker's /latest-version and apply
        # the update before returning. Failure here is logged but doesn't
        # fail the check-in (we already wrote state.json with ok:true).
        # forceUpdate is the "I want this host updated NOW" push the admin
        # can trigger from the dashboard; the worker self-clears it once
        # the agent reports the matching version on a subsequent check-in.
        cfg_resp = resp.get("config") or {}
        if cfg_resp.get("autoUpdate") or cfg_resp.get("forceUpdate"):
            try:
                import updater
                # One-shot cleanup of any token leaked into install.log
                # by older builds (<= v0.14.39 passed /TOKEN= inline).
                # Idempotent; cheap when there's nothing to scrub.
                try:
                    updater.scrub_legacy_token_leaks()
                except Exception:
                    pass  # never fail an update because of log scrubbing
                result = updater.apply_update_if_needed(
                    worker_url=config["workerUrl"],
                    current_version=AGENT_VERSION,
                    install_token=config.get("installToken"),
                )
                state["lastUpdateCheck"] = {
                    "at": _now_iso(),
                    **result,
                }
                cfg_mod.save_state(state)
            except Exception as e:
                # Don't let an updater failure cascade — the agent should
                # keep running on its current version regardless.
                state.setdefault("lastUpdateCheck", {})["error"] = str(e)
                cfg_mod.save_state(state)

        # Honor worker-side uninstall directive. Returning the response
        # to the service lets it call the uninstaller.
        return resp

    except client.CheckinError as e:
        # Network or HTTP failure. Open / extend the offline period and
        # bump the consecutive-failures counter. Categorize the failure
        # via a quick connectivity probe so the dashboard can split
        # internet-down vs worker-down outages.
        reason = _classify_failure(e)
        state["consecutiveFailures"] = (state.get("consecutiveFailures") or 0) + 1
        state["lastFailureKind"] = reason
        state["lastFailureAt"] = _now_iso()
        # Don't open an offline period for HTTP errors (4xx) -- those
        # mean the token is bad or the payload is wrong, not that the
        # host is offline. The dashboard already surfaces that via the
        # error field on the host doc.
        if reason != "http_error":
            _open_offline_period_if_new(state, reason)
        state["ok"] = False
        state["error"] = str(e)
        state["lastCheckinAt"] = _now_iso()
        cfg_mod.save_state(state)
        _logger.log(f"run_checkin: FAILED ({reason}, attempt #{state['consecutiveFailures']}) -- {e}")
        return {"ok": False, "error": str(e), "reason": reason}

    except Exception as e:
        # Unexpected -- log full traceback and treat like a generic
        # failure. Don't categorize via the internet probe (could be a
        # probe crash, not a network issue).
        state["consecutiveFailures"] = (state.get("consecutiveFailures") or 0) + 1
        state["lastFailureKind"] = "unknown"
        state["lastFailureAt"] = _now_iso()
        state["ok"] = False
        state["error"] = str(e)
        state["trace"] = traceback.format_exc()
        state["lastCheckinAt"] = _now_iso()
        cfg_mod.save_state(state)
        _logger.log(f"run_checkin: FAILED -- {e}")
        _logger.log(f"run_checkin: traceback:\n{traceback.format_exc()}")
        return {"ok": False, "error": str(e)}
