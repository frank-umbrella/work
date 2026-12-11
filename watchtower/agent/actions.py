"""
actions.py -- one-shot remote actions the dashboard can request.

Currently one action: enable_logmein() ("Turn LogMeIn on"). The worker
sends a plain boolean `enableLogmein: true` in the check-in response
config, at most once per admin request. checkin.py calls
enable_logmein() when it sees that flag.

Security stance: nothing from the server response reaches a command
line. Service names and sc.exe arguments are fixed constants below.
sc.exe only (no PowerShell), so it works on Windows Server 2012 R2.
"""

import re
import subprocess
import time

from probes import logmein as _lmi


LMI_SERVICE = "LogMeIn"
GUARDIAN_SERVICE = "LMIGuardianSvc"

CREATE_NO_WINDOW = 0x08000000
SC_TIMEOUT_SEC = 20

# Poll for RUNNING after `sc start`: up to POLL_TRIES * POLL_INTERVAL_SEC.
POLL_TRIES = 15
POLL_INTERVAL_SEC = 2

# sc.exe exit codes we treat specially.
ERROR_SERVICE_ALREADY_RUNNING = 1056

_STATE_RE = re.compile(r"STATE\s*:\s*(\d+)")
_STEP_MAX = 200

# Indirection so the unit test can skip real waiting.
_sleep = time.sleep


def _now_iso():
    return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())


def _short(text, limit=_STEP_MAX):
    s = " ".join(str(text or "").split())
    return s if len(s) <= limit else s[: limit - 3] + "..."


def _sc(args):
    """Run sc.exe with fixed args. Returns (returncode, combined output).
    returncode is None when sc.exe could not run or timed out."""
    try:
        r = subprocess.run(
            ["sc.exe"] + list(args),
            capture_output=True,
            text=True,
            timeout=SC_TIMEOUT_SEC,
            creationflags=CREATE_NO_WINDOW,
        )
        return r.returncode, (r.stdout or "") + (r.stderr or "")
    except subprocess.TimeoutExpired:
        return None, "sc.exe timed out"
    except OSError as e:
        return None, "sc.exe could not run: %s" % e


def _is_running(name):
    rc, out = _sc(["query", name])
    m = _STATE_RE.search(out or "")
    return bool(m and m.group(1) == "4")


def _snapshot(name):
    return {
        "state": _lmi._service_state(name),
        "startType": _lmi._service_start_type(name),
    }


def _set_auto(name, steps):
    rc, out = _sc(["config", name, "start=", "auto"])
    if rc == 0:
        steps.append("Set %s to start automatically" % name)
        return True
    steps.append(_short("Could not set %s to automatic (sc exit %s): %s" % (name, rc, out)))
    return False


def _start_and_wait(name, steps):
    """Start the service and poll until RUNNING. Returns True if running."""
    rc, out = _sc(["start", name])
    if rc == 0:
        steps.append("Started %s" % name)
    elif rc == ERROR_SERVICE_ALREADY_RUNNING:
        steps.append("%s was already running" % name)
        return True
    else:
        steps.append(_short("Could not start %s (sc exit %s): %s" % (name, rc, out)))
        return False
    for _ in range(POLL_TRIES):
        if _is_running(name):
            steps.append("%s is running" % name)
            return True
        _sleep(POLL_INTERVAL_SEC)
    if _is_running(name):
        steps.append("%s is running" % name)
        return True
    steps.append("%s did not reach RUNNING within %d seconds" % (name, POLL_TRIES * POLL_INTERVAL_SEC))
    return False


def enable_logmein():
    """Set the LogMeIn service to automatic start and start it. If the
    LogMeIn Guardian service is registered and disabled, do the same for
    it. Never raises. Returns:

      { at, ok, before, after, steps: [str], error }

    before / after: { state, startType } for the LogMeIn service, using
    the probe's vocabulary (state: running | stopped | disabled |
    unknown | None; startType: auto | manual | disabled | None).
    ok is True when LogMeIn ends up running with automatic start.
    """
    result = {
        "at": _now_iso(),
        "ok": False,
        "before": None,
        "after": None,
        "steps": [],
        "error": None,
    }
    steps = result["steps"]
    try:
        if not _lmi._detect_install():
            result["error"] = "LogMeIn is not installed"
            return result
        before = _snapshot(LMI_SERVICE)
        result["before"] = before
        if before["state"] is None:
            result["error"] = "The LogMeIn service is not registered"
            return result

        if before["startType"] == "auto":
            steps.append("%s already starts automatically" % LMI_SERVICE)
            auto_ok = True
        else:
            auto_ok = _set_auto(LMI_SERVICE, steps)

        if before["state"] == "running":
            steps.append("%s was already running" % LMI_SERVICE)
            running_ok = True
        elif auto_ok:
            running_ok = _start_and_wait(LMI_SERVICE, steps)
        else:
            # A disabled service cannot be started; do not try.
            running_ok = False

        # Guardian: only touched when registered AND disabled.
        g_state = _lmi._service_state(GUARDIAN_SERVICE)
        if g_state is not None:
            g_start = _lmi._service_start_type(GUARDIAN_SERVICE)
            if g_start == "disabled":
                if _set_auto(GUARDIAN_SERVICE, steps):
                    _start_and_wait(GUARDIAN_SERVICE, steps)

        after = _snapshot(LMI_SERVICE)
        result["after"] = after
        result["ok"] = bool(after["state"] == "running" and after["startType"] == "auto")
        if not result["ok"]:
            if not auto_ok:
                result["error"] = "Could not set LogMeIn to start automatically"
            elif not running_ok or after["state"] != "running":
                result["error"] = "LogMeIn did not start"
            else:
                result["error"] = "LogMeIn is not set to start automatically"
        return result
    except Exception as e:  # never raise into the check-in
        result["ok"] = False
        result["error"] = _short("enable_logmein failed: %s" % e, 500)
        return result
