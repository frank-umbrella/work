"""
Unit tests for actions.enable_logmein() and the LogMeIn start-type
parsing. subprocess.run is replaced by a fake sc.exe that keeps a tiny
in-memory service table, so nothing touches real services.

Run from the agent folder:
    python -m unittest discover -s tests -v
"""

import os
import re
import subprocess
import sys
import types
import unittest
from unittest import mock

AGENT_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if AGENT_DIR not in sys.path:
    sys.path.insert(0, AGENT_DIR)

# probes/logmein.py imports winreg at module level. Off Windows, give it
# a stand-in so the module imports; the tests patch _detect_install.
try:
    import winreg  # noqa: F401
except ImportError:
    fake = types.ModuleType("winreg")
    fake.KEY_WOW64_64KEY = 0x0100
    fake.KEY_READ = 0x20019
    fake.HKEY_LOCAL_MACHINE = object()

    def _missing(*a, **k):
        raise FileNotFoundError()

    fake.OpenKey = _missing
    sys.modules["winreg"] = fake

from probes import logmein as lmi  # noqa: E402
import actions  # noqa: E402


QC_TEMPLATE = """[SC] QueryServiceConfig SUCCESS

SERVICE_NAME: {name}
        TYPE               : 10  WIN32_OWN_PROCESS
        START_TYPE         : {code}   {label}
        ERROR_CONTROL      : 1   NORMAL
        BINARY_PATH_NAME   : "C:\\Program Files (x86)\\LogMeIn\\x64\\LogMeIn.exe"
"""

QUERY_TEMPLATE = """
SERVICE_NAME: {name}
        TYPE               : 10  WIN32_OWN_PROCESS
        STATE              : {code}  {label}
        WIN32_EXIT_CODE    : 0  (0x0)
"""

NOT_FOUND = "[SC] EnumQueryServicesStatus:OpenService FAILED 1060:\n\nThe specified service does not exist as an installed service.\n"

START_LABELS = {"auto": ("2", "AUTO_START"), "manual": ("3", "DEMAND_START"), "disabled": ("4", "DISABLED")}
STATE_LABELS = {"stopped": ("1", "STOPPED"), "pending": ("2", "START_PENDING"), "running": ("4", "RUNNING")}


class FakeSC:
    """Simulates sc.exe query / qc / config / start for a few services."""

    def __init__(self, services, start_fails=(), config_fails=(), pending_polls=1):
        # services: {name: {"state": "stopped"|"running", "start": "auto"|...}}
        self.services = {k: dict(v) for k, v in services.items()}
        self.start_fails = set(start_fails)
        self.config_fails = set(config_fails)
        self.pending_polls = pending_polls
        self._pending = {}
        self.calls = []

    def _result(self, rc, out):
        return subprocess.CompletedProcess(args=[], returncode=rc, stdout=out, stderr="")

    def __call__(self, cmd, **kwargs):
        assert isinstance(cmd, list), "commands must be argument lists, never shell strings"
        assert cmd[0] == "sc.exe", cmd
        assert kwargs.get("creationflags") == 0x08000000, "CREATE_NO_WINDOW required"
        assert kwargs.get("timeout"), "timeout required"
        self.calls.append(list(cmd[1:]))
        verb, name = cmd[1], cmd[2]
        svc = self.services.get(name)
        if svc is None:
            return self._result(1060, NOT_FOUND)
        if verb == "qc":
            code, label = START_LABELS[svc["start"]]
            return self._result(0, QC_TEMPLATE.format(name=name, code=code, label=label))
        if verb == "query":
            if self._pending.get(name, 0) > 0:
                self._pending[name] -= 1
                if self._pending[name] == 0:
                    svc["state"] = "running"
                code, label = STATE_LABELS["pending"]
            else:
                code, label = STATE_LABELS[svc["state"]]
            return self._result(0, QUERY_TEMPLATE.format(name=name, code=code, label=label))
        if verb == "config":
            assert cmd[3:] == ["start=", "auto"], cmd
            if name in self.config_fails:
                return self._result(5, "[SC] ChangeServiceConfig FAILED 5:\n\nAccess is denied.\n")
            svc["start"] = "auto"
            return self._result(0, "[SC] ChangeServiceConfig SUCCESS\n")
        if verb == "start":
            if svc["state"] == "running":
                return self._result(1056, "[SC] StartService FAILED 1056:\n\nAn instance of the service is already running.\n")
            if svc["start"] == "disabled":
                return self._result(1058, "[SC] StartService FAILED 1058:\n\nThe service cannot be started.\n")
            if name in self.start_fails:
                return self._result(1053, "[SC] StartService FAILED 1053:\n\nThe service did not respond.\n")
            self._pending[name] = self.pending_polls
            return self._result(0, QUERY_TEMPLATE.format(name=name, code="2", label="START_PENDING"))
        raise AssertionError("unexpected sc verb %r" % verb)


class StartTypeParsing(unittest.TestCase):
    def test_codes(self):
        for want, (code, label) in START_LABELS.items():
            out = QC_TEMPLATE.format(name="LogMeIn", code=code, label=label)
            self.assertEqual(lmi.parse_start_type(out), want)

    def test_delayed_auto(self):
        out = QC_TEMPLATE.format(name="LogMeIn", code="2", label="AUTO_START  (DELAYED)")
        self.assertEqual(lmi.parse_start_type(out), "auto")

    def test_unknown_and_empty(self):
        self.assertIsNone(lmi.parse_start_type(""))
        self.assertIsNone(lmi.parse_start_type(None))
        self.assertIsNone(lmi.parse_start_type(NOT_FOUND))
        out = QC_TEMPLATE.format(name="x", code="1", label="SYSTEM_START")
        self.assertIsNone(lmi.parse_start_type(out))

    def test_service_start_type_via_sc(self):
        fake = FakeSC({"LogMeIn": {"state": "stopped", "start": "disabled"}})
        with mock.patch.object(subprocess, "run", fake):
            self.assertEqual(lmi._service_start_type("LogMeIn"), "disabled")
            self.assertIsNone(lmi._service_start_type("Nope"))

    def test_service_start_type_timeout(self):
        def boom(*a, **k):
            raise subprocess.TimeoutExpired(cmd="sc.exe", timeout=10)
        with mock.patch.object(subprocess, "run", boom):
            self.assertIsNone(lmi._service_start_type("LogMeIn"))


class EnableLogmein(unittest.TestCase):
    def run_with(self, fake, installed=True):
        with mock.patch.object(subprocess, "run", fake), \
                mock.patch.object(lmi, "_detect_install", return_value=installed), \
                mock.patch.object(actions, "_sleep", lambda s: None):
            return actions.enable_logmein()

    def assertShape(self, r):
        self.assertEqual(set(r), {"at", "ok", "before", "after", "steps", "error"})
        self.assertTrue(re.match(r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$", r["at"]))
        self.assertIsInstance(r["steps"], list)
        for s in r["steps"]:
            self.assertIsInstance(s, str)
            self.assertLessEqual(len(s), 200)

    def test_disabled_and_stopped_gets_fixed(self):
        fake = FakeSC({"LogMeIn": {"state": "stopped", "start": "disabled"}}, pending_polls=2)
        r = self.run_with(fake)
        self.assertShape(r)
        self.assertTrue(r["ok"], r)
        self.assertIsNone(r["error"])
        self.assertEqual(r["before"], {"state": "disabled", "startType": "disabled"})
        self.assertEqual(r["after"], {"state": "running", "startType": "auto"})
        self.assertIn(["config", "LogMeIn", "start=", "auto"], fake.calls)
        self.assertIn(["start", "LogMeIn"], fake.calls)
        self.assertTrue(any("Set LogMeIn to start automatically" in s for s in r["steps"]))
        self.assertTrue(any("LogMeIn is running" in s for s in r["steps"]))

    def test_manual_and_stopped(self):
        fake = FakeSC({"LogMeIn": {"state": "stopped", "start": "manual"}})
        r = self.run_with(fake)
        self.assertTrue(r["ok"], r)
        self.assertEqual(r["before"], {"state": "stopped", "startType": "manual"})

    def test_already_running_is_ok(self):
        fake = FakeSC({"LogMeIn": {"state": "running", "start": "auto"}})
        r = self.run_with(fake)
        self.assertShape(r)
        self.assertTrue(r["ok"])
        self.assertTrue(any("already running" in s for s in r["steps"]))
        self.assertNotIn(["start", "LogMeIn"], fake.calls)
        self.assertFalse(any(c[0] == "config" for c in fake.calls))

    def test_not_installed(self):
        fake = FakeSC({})
        r = self.run_with(fake, installed=False)
        self.assertShape(r)
        self.assertFalse(r["ok"])
        self.assertEqual(r["error"], "LogMeIn is not installed")
        self.assertEqual(fake.calls, [])

    def test_service_not_registered(self):
        fake = FakeSC({})
        r = self.run_with(fake)
        self.assertFalse(r["ok"])
        self.assertIn("not registered", r["error"])
        self.assertFalse(any(c[0] in ("config", "start") for c in fake.calls))

    def test_config_access_denied(self):
        fake = FakeSC({"LogMeIn": {"state": "stopped", "start": "disabled"}}, config_fails={"LogMeIn"})
        r = self.run_with(fake)
        self.assertFalse(r["ok"])
        self.assertIn("automatically", r["error"])
        self.assertNotIn(["start", "LogMeIn"], fake.calls)
        self.assertTrue(any("sc exit 5" in s for s in r["steps"]))

    def test_start_fails(self):
        fake = FakeSC({"LogMeIn": {"state": "stopped", "start": "manual"}}, start_fails={"LogMeIn"})
        r = self.run_with(fake)
        self.assertFalse(r["ok"])
        self.assertEqual(r["error"], "LogMeIn did not start")
        self.assertEqual(r["after"]["startType"], "auto")

    def test_never_reaches_running(self):
        fake = FakeSC({"LogMeIn": {"state": "stopped", "start": "auto"}}, pending_polls=10_000)
        r = self.run_with(fake)
        self.assertFalse(r["ok"])
        self.assertTrue(any("did not reach RUNNING" in s for s in r["steps"]))
        queries = [c for c in fake.calls if c == ["query", "LogMeIn"]]
        self.assertLessEqual(len(queries), actions.POLL_TRIES + 5)

    def test_guardian_disabled_is_enabled_too(self):
        fake = FakeSC({
            "LogMeIn": {"state": "stopped", "start": "disabled"},
            "LMIGuardianSvc": {"state": "stopped", "start": "disabled"},
        })
        r = self.run_with(fake)
        self.assertTrue(r["ok"], r)
        self.assertIn(["config", "LMIGuardianSvc", "start=", "auto"], fake.calls)
        self.assertIn(["start", "LMIGuardianSvc"], fake.calls)
        self.assertEqual(fake.services["LMIGuardianSvc"]["state"], "running")

    def test_guardian_manual_left_alone(self):
        fake = FakeSC({
            "LogMeIn": {"state": "stopped", "start": "disabled"},
            "LMIGuardianSvc": {"state": "stopped", "start": "manual"},
        })
        r = self.run_with(fake)
        self.assertTrue(r["ok"])
        self.assertFalse(any(c[1] == "LMIGuardianSvc" and c[0] in ("config", "start") for c in fake.calls))

    def test_only_fixed_service_names_reach_sc(self):
        fake = FakeSC({
            "LogMeIn": {"state": "stopped", "start": "disabled"},
            "LMIGuardianSvc": {"state": "stopped", "start": "disabled"},
        })
        self.run_with(fake)
        for c in fake.calls:
            self.assertIn(c[1], ("LogMeIn", "LMIGuardianSvc"))

    def test_never_raises(self):
        def boom(*a, **k):
            raise RuntimeError("kaboom")
        with mock.patch.object(lmi, "_detect_install", boom):
            r = actions.enable_logmein()
        self.assertFalse(r["ok"])
        self.assertIn("kaboom", r["error"])

    def test_sc_missing_is_handled(self):
        def nosc(*a, **k):
            raise FileNotFoundError("sc.exe")
        r = self.run_with(nosc)
        self.assertFalse(r["ok"])
        self.assertIsNotNone(r["error"])


if __name__ == "__main__":
    unittest.main()
