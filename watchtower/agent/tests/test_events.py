"""
Unit tests for the endpoint event log (agent 0.14.57): events.py
(normalization, de-dupe, bookmarks) and event_sync.py (queue, ack,
connection history, LogMeIn watch, sending). Sample event XML is built
in the shape EvtRender(EvtRenderEventXml) returns; nothing reads the
real event log, talks to the SCM or the network. state.json is pointed
at a temp folder.

Run from the agent folder:
    python -m unittest discover -s tests -v
"""

import datetime
import os
import shutil
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

AGENT_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if AGENT_DIR not in sys.path:
    sys.path.insert(0, AGENT_DIR)

import config as cfg_mod  # noqa: E402
import events  # noqa: E402
import event_sync  # noqa: E402
import client  # noqa: E402

import logger as _logger_mod  # noqa: E402

_log_patch = mock.patch.object(_logger_mod, "log", lambda *a, **k: None)


def setUpModule():
    # Keep test chatter out of %ProgramData%\\Watchtower\\watchtower.log.
    _log_patch.start()


def tearDownModule():
    _log_patch.stop()


NS = "http://schemas.microsoft.com/win/2004/08/events/event"


def utf16hex(s):
    return (s.encode("utf-16-le") + b"\x00\x00").hex().upper()


def xml(provider, event_id, rid, time, data=None, unnamed=None, binary=None,
        channel="System"):
    parts = []
    for k, v in (data or {}).items():
        parts.append(f"<Data Name='{k}'>{v}</Data>")
    for v in (unnamed or []):
        parts.append(f"<Data>{v}</Data>")
    if binary:
        parts.append(f"<Binary>{binary}</Binary>")
    return (
        f"<Event xmlns='{NS}'><System><Provider Name='{provider}'/>"
        f"<EventID Qualifiers='16384'>{event_id}</EventID><Version>0</Version>"
        f"<TimeCreated SystemTime='{time}'/><EventRecordID>{rid}</EventRecordID>"
        f"<Channel>{channel}</Channel><Computer>SAMPLE-HOST</Computer></System>"
        f"<EventData>{''.join(parts)}</EventData></Event>"
    )


def norm(x):
    return events.normalize(events.parse_event_xml(x))


SCM = "Service Control Manager"


class NormalizeTests(unittest.TestCase):
    def test_1074_restart_with_cause(self):
        e = norm(xml("User32", 1074, 100, "2026-12-10T09:00:00.1234567Z", {
            "param1": r"C:\Windows\system32\winlogon.exe (SAMPLE-HOST)",
            "param2": "SAMPLE-HOST",
            "param3": "Operating System: Upgrade (Planned)",
            "param4": "0x80020003",
            "param5": "restart",
            "param6": "",
            "param7": r"SAMPLE\tech",
        }))
        self.assertEqual(e["kind"], "restart")
        self.assertEqual(e["at"], "2026-12-10T09:00:00.123Z")
        self.assertEqual(e["id"], "sys-100-20261210090000123")
        self.assertIn(r"SAMPLE\tech", e["cause"])
        self.assertIn("winlogon.exe", e["cause"])
        self.assertEqual(e["detail"]["process"], "winlogon.exe")
        self.assertEqual(e["detail"]["reason"], "Operating System: Upgrade (Planned)")
        self.assertNotIn("comment", e["detail"], "empty strings are dropped")

    def test_1074_power_off_is_shutdown(self):
        e = norm(xml("User32", 1074, 101, "2026-12-10T09:00:00Z", {
            "param1": r"C:\Windows\System32\RuntimeBroker.exe (SAMPLE-HOST)",
            "param5": "power off", "param7": r"SAMPLE\user"}))
        self.assertEqual(e["kind"], "shutdown")
        self.assertTrue(e["cause"].startswith("Shutdown started by"))

    def test_1074_german_restart(self):
        e = norm(xml("User32", 1074, 102, "2026-12-10T09:00:00Z", {"param5": "Neustart"}))
        self.assertEqual(e["kind"], "restart")
        self.assertIn("unknown account", e["cause"])

    def test_6008_unexpected_with_down_time(self):
        # Two SYSTEMTIMEs: local 2026-10-20 08:53:21.342, then UTC 13:53:21.342
        b = "EA070A00020014000800350015005601EA070A00020014000D00350015005601"
        e = norm(xml("EventLog", 6008, 200, "2026-10-20T14:21:42.2896988Z",
                     unnamed=["8:53:21 AM", "\u200e10/\u200e20/\u200e2026", "", "", "2440"], binary=b))
        self.assertEqual(e["kind"], "unexpected_shutdown")
        self.assertEqual(e["detail"]["downAt"], "2026-10-20T13:53:21.342Z")

    def test_41_power_button(self):
        e = norm(xml("Microsoft-Windows-Kernel-Power", 41, 201, "2026-10-20T14:21:10.9111732Z", {
            "BugcheckCode": "0", "PowerButtonTimestamp": "133000000000000000"}))
        self.assertEqual(e["kind"], "unexpected_shutdown")
        self.assertEqual(e["cause"], "Forced off with the power button")
        self.assertTrue(e["detail"]["powerButton"])

    def test_1001_crash_keeps_stop_code(self):
        e = norm(xml("Microsoft-Windows-WER-SystemErrorReporting", 1001, 202, "2026-10-20T07:43:39Z", {
            "param1": "0x0000009f (0x0000000000000003, 0xffffc00000000000, 0x0, 0x0)",
            "param2": r"C:\WINDOWS\Minidump\102026-24390-01.dmp", "param3": "abc"}))
        self.assertEqual(e["kind"], "crash")
        self.assertEqual(e["detail"]["stopCode"], "0x0000009f")
        self.assertIn("0x0000009f", e["cause"])

    def test_boot_sources(self):
        self.assertEqual(norm(xml("EventLog", 6005, 203, "2026-12-11T14:18:03Z"))["kind"], "boot")
        self.assertEqual(norm(xml("Microsoft-Windows-Kernel-General", 12, 204, "2026-12-11T14:17:29Z",
                                  {"StartTime": "2026-12-11T14:17:28.5Z"}))["kind"], "boot")
        # Event 12 from another provider is not a boot.
        self.assertIsNone(norm(xml("Microsoft-Windows-UserModePowerService", 12, 205, "2026-12-11T18:16:21Z")))

    def test_sleep_and_wake(self):
        s = norm(xml("Microsoft-Windows-Kernel-Power", 42, 206, "2026-12-11T20:00:00Z",
                     {"TargetState": "4", "Reason": "7"}))
        self.assertEqual(s["kind"], "sleep")
        w = norm(xml("Microsoft-Windows-Power-Troubleshooter", 1, 207, "2026-12-12T06:00:00Z",
                     {"SleepTime": "2026-12-11T20:00:01.0000000Z", "WakeSourceText": "Power Button"}))
        self.assertEqual(w["kind"], "wake")
        self.assertEqual(w["detail"]["wakeSource"], "Power Button")

    def test_network_profile_keeps_name_out(self):
        ch = events.CHANNEL_NETPROFILE
        up = norm(xml("Microsoft-Windows-NetworkProfile", 10000, 30, "2026-12-11T14:18:12Z",
                      {"Name": "Home WiFi", "Description": "Network", "Category": "1"}, channel=ch))
        down = norm(xml("Microsoft-Windows-NetworkProfile", 10001, 31, "2026-12-11T15:00:00Z",
                        {"Name": "Home WiFi", "Category": "1"}, channel=ch))
        self.assertEqual((up["kind"], down["kind"]), ("net_up", "net_down"))
        self.assertTrue(up["id"].startswith("net-30-"))
        self.assertNotIn("Home WiFi", repr(up))
        self.assertEqual(up["detail"], {"category": "private"})

    def test_7036_logmein_non_english_uses_binary(self):
        # German display state word; binary says LogMeIn/4 (running).
        e = norm(xml(SCM, 7036, 300, "2026-12-11T10:00:00Z",
                     {"param1": "LogMeIn", "param2": "Wird ausgef\u00fchrt"},
                     binary=utf16hex("LogMeIn/4")))
        self.assertEqual(e["kind"], "lmi_up")
        e = norm(xml(SCM, 7036, 301, "2026-12-11T10:05:00Z",
                     {"param1": "LogMeIn", "param2": "Beendet"},
                     binary=utf16hex("LogMeIn/1")))
        self.assertEqual(e["kind"], "lmi_down")

    def test_7036_renamed_display_name_still_matches_key(self):
        e = norm(xml(SCM, 7036, 302, "2026-12-11T10:00:00Z",
                     {"param1": "GoTo Resolve Host", "param2": "running"},
                     binary=utf16hex("LogMeIn/4")))
        self.assertEqual(e["kind"], "lmi_up")

    def test_7036_other_service_ignored(self):
        self.assertIsNone(norm(xml(SCM, 7036, 303, "2026-12-11T10:00:00Z",
                                   {"param1": "LogMeIn", "param2": "running"},
                                   binary=utf16hex("BITS/4"))),
                          "binary key name wins over a matching display name")
        self.assertIsNone(norm(xml(SCM, 7036, 304, "2026-12-11T10:00:00Z",
                                   {"param1": "Background Intelligent Transfer Service", "param2": "running"},
                                   binary=utf16hex("BITS/4"))))
        # A non-SCM provider reusing id 7036 (seen from a Wi-Fi driver).
        self.assertIsNone(norm(xml("Netwtw10", 7036, 305, "2026-12-11T10:00:00Z",
                                   unnamed=[r"\Device\NDMP5", "LogMeIn"])))

    def test_7036_without_binary_falls_back_to_english_word(self):
        e = norm(xml(SCM, 7036, 306, "2026-12-11T10:00:00Z", {"param1": "LogMeIn", "param2": "stopped"}))
        self.assertEqual(e["kind"], "lmi_down")
        self.assertIsNone(norm(xml(SCM, 7036, 307, "2026-12-11T10:00:00Z",
                                   {"param1": "LogMeIn", "param2": "arr\u00eat\u00e9"})))

    def test_7031_7034_logmein(self):
        e = norm(xml(SCM, 7034, 308, "2026-12-11T10:00:00Z", {"param1": "LogMeIn", "param2": "1"},
                     binary=utf16hex("LogMeIn")))
        self.assertEqual((e["kind"], e["cause"]), ("lmi_down", "LogMeIn stopped unexpectedly"))
        e = norm(xml(SCM, 7031, 309, "2026-12-11T10:00:00Z", {"param1": "LogMeIn", "param2": "1"},
                     binary=utf16hex("LogMeIn")))
        self.assertEqual(e["kind"], "lmi_down")
        self.assertIsNone(norm(xml(SCM, 7034, 310, "2026-12-11T10:00:00Z",
                                   {"param1": "ManyCam Service", "param2": "1"},
                                   binary=utf16hex("ManyCam Service"))))

    def test_7040_logmein_start_type(self):
        e = norm(xml(SCM, 7040, 311, "2026-12-05T05:34:33Z", {
            "param1": "LogMeIn", "param2": "auto start", "param3": "disabled", "param4": "LogMeIn"}))
        self.assertEqual(e["kind"], "lmi_start_type")
        self.assertEqual(e["cause"], "LogMeIn start type changed: auto start -> disabled")
        self.assertEqual((e["detail"]["from"], e["detail"]["to"]), ("auto start", "disabled"))
        self.assertIsNone(norm(xml(SCM, 7040, 312, "2026-12-05T05:34:33Z", {
            "param1": "Windows Modules Installer", "param2": "demand start",
            "param3": "auto start", "param4": "TrustedInstaller"})))

    def test_junk_is_ignored(self):
        self.assertIsNone(events.parse_event_xml("<not xml"))
        self.assertIsNone(norm(xml("Some-Provider", 1, 1, "2026-12-11T10:00:00Z")))
        self.assertIsNone(norm(xml("EventLog", 6005, 1, "yesterday")))

    def test_strings_are_capped(self):
        e = norm(xml("User32", 1074, 400, "2026-12-10T09:00:00Z",
                     {"param5": "restart", "param6": "x" * 1000, "param7": "u" * 500}))
        self.assertLessEqual(len(e["detail"]["comment"]), 200)
        self.assertLessEqual(len(e["cause"]), events.STR_CAP)


class DedupeTests(unittest.TestCase):
    def test_41_and_6008_become_one(self):
        a = norm(xml("Microsoft-Windows-Kernel-Power", 41, 10, "2026-10-20T14:21:10.9Z",
                     {"BugcheckCode": "0", "PowerButtonTimestamp": "0"}))
        b = norm(xml("EventLog", 6008, 11, "2026-10-20T14:21:42.2Z", unnamed=["x", "y"],
                     binary="EA070A00020014000800350015005601EA070A00020014000D00350015005601"))
        out = events.dedupe([b, a])
        self.assertEqual(len(out), 1)
        self.assertEqual(out[0]["kind"], "unexpected_shutdown")
        self.assertEqual(out[0]["detail"]["downAt"], "2026-10-20T13:53:21.342Z")
        self.assertIn("Kernel-Power 41", out[0]["detail"]["source"])
        self.assertIn("EventLog 6008", out[0]["detail"]["source"])

    def test_outages_far_apart_stay_separate(self):
        a = norm(xml("Microsoft-Windows-Kernel-Power", 41, 10, "2026-10-20T14:21:10Z", {"BugcheckCode": "0"}))
        b = norm(xml("EventLog", 6008, 11, "2026-10-21T09:00:00Z", unnamed=["x"]))
        self.assertEqual(len(events.dedupe([a, b])), 2)

    def test_crash_absorbs_the_unexpected_shutdown(self):
        a = norm(xml("Microsoft-Windows-Kernel-Power", 41, 10, "2026-10-20T07:40:00Z", {"BugcheckCode": "159"}))
        c = norm(xml("Microsoft-Windows-WER-SystemErrorReporting", 1001, 12, "2026-10-20T07:43:39Z",
                     {"param1": "0x0000009f (0x3)"}))
        out = events.dedupe([a, c])
        self.assertEqual([e["kind"] for e in out], ["crash"])

    def test_boot_pair(self):
        a = norm(xml("Microsoft-Windows-Kernel-General", 12, 20, "2026-12-11T14:17:29Z"))
        b = norm(xml("EventLog", 6005, 21, "2026-12-11T14:18:03Z"))
        out = events.dedupe([a, b])
        self.assertEqual(len(out), 1)
        self.assertEqual(out[0]["detail"]["source"], "Kernel-General 12")


NOW = datetime.datetime(2026, 12, 11, 12, 0, 0)


def boots(start_rid, n, start=datetime.datetime(2026, 12, 6, 0, 0, 0)):
    out = []
    for i in range(n):
        t = start + datetime.timedelta(minutes=10 * i)
        out.append(xml("EventLog", 6005, start_rid + i, t.strftime("%Y-%m-%dT%H:%M:%S.0000000Z")))
    return out


class BookmarkTests(unittest.TestCase):
    def test_bookmark_advances_and_second_read_is_empty(self):
        src = boots(1, 3) + [xml(SCM, 7040, 50, "2026-12-07T00:00:00Z", {"param4": "BITS"})]
        evs, bm, more = events.read_new_events({}, now=NOW, sources={"System": src})
        self.assertEqual(len(evs), 3)
        self.assertFalse(more)
        self.assertEqual(bm["System"]["rid"], 50, "non-reported records still move the bookmark")
        again, bm2, _ = events.read_new_events(bm, now=NOW, sources={"System": src})
        self.assertEqual(again, [])
        self.assertEqual(bm2["System"]["rid"], 50)
        newer = src + boots(51, 1, start=datetime.datetime(2026, 12, 11, 11, 0, 0))
        third, bm3, _ = events.read_new_events(bm2, now=NOW, sources={"System": newer})
        self.assertEqual([e["id"] for e in third], ["sys-51-20261211110000000"])
        self.assertEqual(bm3["System"]["rid"], 51)

    def test_cap_200_oldest_first_and_carry_over(self):
        src = boots(1, 250)
        evs, bm, more = events.read_new_events({}, now=NOW, sources={"System": src})
        self.assertEqual(len(evs), 200)
        self.assertTrue(more)
        self.assertEqual(evs[0]["id"].split("-")[1], "1")
        self.assertEqual(bm["System"]["rid"], 200)
        rest, bm2, more2 = events.read_new_events(bm, now=NOW, sources={"System": src})
        self.assertEqual(len(rest), 50)
        self.assertFalse(more2)
        self.assertEqual(rest[0]["id"].split("-")[1], "201")

    def test_cap_across_channels_keeps_unsent_channel(self):
        sys_src = boots(1, 150, start=datetime.datetime(2026, 12, 6))
        net = [xml("Microsoft-Windows-NetworkProfile", 10000, 1000 + i,
                   (datetime.datetime(2026, 12, 9) + datetime.timedelta(minutes=i)).strftime("%Y-%m-%dT%H:%M:%SZ"),
                   {"Category": "1"}, channel=events.CHANNEL_NETPROFILE) for i in range(100)]
        srcs = {"System": sys_src, events.CHANNEL_NETPROFILE: net}
        evs, bm, more = events.read_new_events({}, now=NOW, sources=srcs)
        self.assertEqual(len(evs), 200)
        self.assertTrue(more)
        self.assertEqual(bm["System"]["rid"], 150)
        self.assertEqual(bm[events.CHANNEL_NETPROFILE]["rid"], 1049)
        rest, _bm, more2 = events.read_new_events(bm, now=NOW, sources=srcs)
        self.assertEqual(len(rest), 50)
        self.assertTrue(all(e["kind"] == "net_up" for e in rest))
        self.assertFalse(more2)

    def test_empty_first_read_remembers_when(self):
        evs, bm, _ = events.read_new_events({}, now=NOW, sources={"System": []})
        self.assertEqual(evs, [])
        self.assertIsNone(bm["System"]["rid"])
        self.assertEqual(bm["System"]["at"], "2026-12-11T12:00:00.000Z")

    def test_xpath_shape(self):
        x = events._xpath("(EventID=1)", {"rid": 42}, None)
        self.assertIn("EventRecordID > 42", x)
        x = events._xpath("(EventID=1)", None, "2026-12-04T12:00:00.000Z")
        self.assertIn("TimeCreated[@SystemTime>='2026-12-04T12:00:00.000Z']", x)

    def test_missing_module_returns_nothing(self):
        with mock.patch.object(events, "win32evtlog", None):
            self.assertEqual(events.read_new_events({"System": {"rid": 5}}), ([], {"System": {"rid": 5}}, False))


class StateDirMixin:
    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="wt-events-")
        self._patches = [
            mock.patch.object(cfg_mod, "DATA_DIR", Path(self.tmp)),
            mock.patch.object(cfg_mod, "STATE_PATH", Path(self.tmp) / "state.json"),
        ]
        for p in self._patches:
            p.start()
        event_sync._note_success()
        event_sync._status["more"] = False

    def tearDown(self):
        for p in self._patches:
            p.stop()
        shutil.rmtree(self.tmp, ignore_errors=True)


def ev(i, kind="boot", at=None):
    return {"id": f"sys-{i}", "at": at or f"2026-12-{(i % 28) + 1:02d}T00:00:{i % 60:02d}.000Z",
            "kind": kind, "cause": "x", "detail": {}}


class QueueTests(StateDirMixin, unittest.TestCase):
    def test_queue_bound_keeps_newest_500(self):
        q = [{"id": f"e{i:04d}", "at": f"2026-12-01T00:{i // 60:02d}:{i % 60:02d}.000Z", "kind": "boot"}
             for i in range(600)]
        out = event_sync.merge_into_queue([], q)
        self.assertEqual(len(out), 500)
        self.assertEqual(out[0]["id"], "e0100")
        self.assertEqual(out[-1]["id"], "e0599")

    def test_merge_dedupes_ids(self):
        out = event_sync.merge_into_queue([ev(1), ev(2)], [ev(2), ev(3)])
        self.assertEqual([e["id"] for e in out], ["sys-1", "sys-2", "sys-3"])

    def test_ack_removes_only_acknowledged(self):
        event_sync.queue_events([ev(1), ev(2), ev(3), ev(4)])
        sent = event_sync.pending()
        n = event_sync.apply_ack({"ok": True, "accepted": ["sys-1"], "duplicates": 1,
                                  "duplicateIds": ["sys-2"], "rejected": ["sys-3"]}, sent)
        self.assertEqual(n, 3)
        self.assertEqual([e["id"] for e in event_sync.pending()], ["sys-4"])

    def test_no_ack_keeps_queue(self):
        event_sync.queue_events([ev(1)])
        self.assertEqual(event_sync.apply_ack(None, event_sync.pending()), 0)
        self.assertEqual(event_sync.apply_ack({"ok": True}, event_sync.pending()), 0)
        self.assertEqual(len(event_sync.pending()), 1)

    def test_count_only_ack_covers_everything_sent(self):
        sent = [ev(1), ev(2)]
        self.assertEqual(event_sync.ack_ids_from_response({"ok": True, "accepted": 1, "duplicates": 1}, sent),
                         {"sys-1", "sys-2"})
        self.assertEqual(event_sync.ack_ids_from_response({"ok": True, "accepted": 1, "duplicates": 0}, sent),
                         set())

    def test_save_state_cannot_clobber_the_queue(self):
        stale = cfg_mod.load_state()          # run_checkin loads early...
        event_sync.queue_events([ev(1)])      # ...the tick queues meanwhile...
        stale["ok"] = True
        cfg_mod.save_state(stale)             # ...and run_checkin saves late
        self.assertEqual([e["id"] for e in event_sync.pending()], ["sys-1"])
        self.assertTrue(cfg_mod.load_state()["ok"])

    def test_collect_writes_bookmark_and_queue_together(self):
        src = boots(1, 2, start=datetime.datetime(2026, 12, 10))
        got = event_sync.collect(now=NOW, sources={"System": src})
        self.assertEqual(len(got), 2)
        st = cfg_mod.load_state()
        self.assertEqual(st["eventBookmarks"]["System"]["rid"], 2)
        self.assertEqual(len(st["eventQueue"]), 2)
        self.assertEqual(event_sync.collect(now=NOW, sources={"System": src}), [])
        self.assertEqual(len(cfg_mod.load_state()["eventQueue"]), 2)


class ConnectionEventTests(unittest.TestCase):
    def test_closed_period_makes_lost_and_back(self):
        out = event_sync.connection_events({
            "startedAt": "2026-12-10T08:00:00Z", "endedAt": "2026-12-10T10:05:00Z",
            "durationSec": 7500, "reason": "internet_down", "attempts": 4})
        self.assertEqual([e["kind"] for e in out], ["conn_lost", "conn_back"])
        lost, back = out
        self.assertEqual(lost["at"], "2026-12-10T08:00:00.000Z")
        self.assertEqual(back["at"], "2026-12-10T10:05:00.000Z")
        self.assertEqual(lost["id"], "conn-20261210080000000-lost")
        self.assertIn("Could not reach Watchtower", lost["cause"])
        self.assertIn("internet connection was down", lost["cause"])
        self.assertEqual(back["cause"], "Reached Watchtower again after 2 h 5 min")
        self.assertEqual(back["detail"], {"reason": "internet_down", "durationSec": 7500})

    def test_worker_down_wording_and_bad_input(self):
        out = event_sync.connection_events({"startedAt": "2026-12-10T08:00:00Z",
                                            "endedAt": "2026-12-10T08:00:40Z",
                                            "durationSec": 40, "reason": "worker_down"})
        self.assertIn("Watchtower's server did not answer", out[0]["cause"])
        self.assertEqual(out[1]["cause"], "Reached Watchtower again after 40 s")
        self.assertEqual(event_sync.connection_events({"startedAt": "2026-12-10T08:00:00Z"}), [])
        self.assertEqual(event_sync.connection_events(None), [])


class FakeClock:
    def __init__(self):
        self.t = 1000.0

    def __call__(self):
        return self.t


class WatcherTests(StateDirMixin, unittest.TestCase):
    def make(self, states):
        self.states = list(states)
        self.clock = FakeClock()
        return event_sync.LmiWatcher(query=lambda: self.states.pop(0), clock=self.clock, grace_sec=300)

    def test_first_poll_only_remembers(self):
        w = self.make([{"state": "running", "startType": "auto start"}])
        self.assertIsNone(w.poll())
        self.assertEqual(cfg_mod.load_state()["lmiWatch"]["state"], "running")

    def test_stop_after_grace_is_reported(self):
        w = self.make([{"state": "running", "startType": "auto start"},
                       {"state": "stopped", "startType": "auto start"}])
        w.poll()
        self.clock.t += 900
        ch = w.poll()
        self.assertTrue(ch["stateChanged"])
        self.assertFalse(ch["afterStart"])
        self.assertEqual(ch["to"]["state"], "stopped")

    def test_not_running_during_grace_waits_then_reports_after_start(self):
        cfg_mod.update_state(lambda s: s.__setitem__("lmiWatch", {"state": "running", "startType": "auto start"}))
        w = self.make([{"state": "stopped", "startType": "auto start"},
                       {"state": "stopped", "startType": "auto start"}])
        self.clock.t += 60
        self.assertIsNone(w.poll(), "LogMeIn may still be starting after boot")
        self.clock.t += 300
        ch = w.poll()
        self.assertTrue(ch["stateChanged"])
        self.assertTrue(ch["afterStart"])

    def test_start_type_change_is_reported_even_in_grace(self):
        cfg_mod.update_state(lambda s: s.__setitem__("lmiWatch", {"state": "stopped", "startType": "auto start"}))
        w = self.make([{"state": "stopped", "startType": "disabled"}])
        ch = w.poll()
        self.assertTrue(ch["typeChanged"])
        self.assertFalse(ch["stateChanged"])

    def test_pending_and_errors_are_ignored(self):
        w = self.make([None, {"state": "pending", "startType": "auto start"}])
        self.assertIsNone(w.poll())
        self.assertIsNone(w.poll())

    def test_watch_event_added_only_when_log_has_none(self):
        now = datetime.datetime(2026, 12, 11, 10, 0, 30)
        change = {"from": {"state": "running", "startType": "auto start"},
                  "to": {"state": "stopped", "startType": "auto start"},
                  "stateChanged": True, "typeChanged": False, "afterStart": False,
                  "sinceLastPollSec": 60}
        added = event_sync.watch_events_for_change(change, [], now)
        self.assertEqual([e["kind"] for e in added], ["lmi_down"])
        self.assertEqual(added[0]["detail"]["source"], "service watch")
        self.assertEqual(added[0]["cause"], "LogMeIn service stopped")
        from_log = [{"id": "sys-9", "at": "2026-12-11T10:00:05.000Z", "kind": "lmi_down"}]
        self.assertEqual(event_sync.watch_events_for_change(change, from_log, now), [])

    def test_handle_change_reads_log_first(self):
        src = [xml(SCM, 7036, 77, "2026-12-11T09:59:50Z", {"param1": "LogMeIn", "param2": "running"},
                   binary=utf16hex("LogMeIn/4"))]
        cfg_mod.update_state(lambda s: s.__setitem__("eventBookmarks", {"System": {"rid": 70, "at": "x"}}))
        change = {"from": {"state": "stopped"}, "to": {"state": "running"},
                  "stateChanged": True, "typeChanged": False, "sinceLastPollSec": 60}
        added = event_sync.handle_lmi_change(change, now=datetime.datetime(2026, 12, 11, 10, 0, 20),
                                             sources={"System": src})
        self.assertEqual(added, [])
        self.assertEqual([e["kind"] for e in event_sync.pending()], ["lmi_up"])


class SendTests(StateDirMixin, unittest.TestCase):
    CFG = {"pcId": "sample-pc-0001", "workerUrl": "https://worker.example", "installToken": "t"}

    def test_send_acks_and_removes(self):
        event_sync.queue_events([ev(1), ev(2)])
        seen = {}

        def fake_post(url, token, payload, timeout):
            seen["payload"] = payload
            seen["timeout"] = timeout
            return {"ok": True, "accepted": ["sys-1"], "duplicates": 1, "duplicateIds": ["sys-2"]}
        with mock.patch.object(client, "post_events", fake_post):
            r = event_sync.send_now(timeout=3, cfg=self.CFG)
        self.assertTrue(r["ok"])
        self.assertEqual(r["removed"], 2)
        self.assertEqual(event_sync.pending(), [])
        self.assertEqual(seen["timeout"], 3)
        self.assertEqual(set(seen["payload"]), {"pcId", "agentVersion", "hostname", "events"})

    def test_failure_keeps_queue_and_backs_off(self):
        event_sync.queue_events([ev(1)])

        def boom(*a, **k):
            raise client.CheckinError("network error: down", kind="network")
        with mock.patch.object(client, "post_events", boom), \
                mock.patch.object(event_sync.time, "monotonic", return_value=5000.0):
            r = event_sync.send_now(cfg=self.CFG)
            self.assertFalse(r["ok"])
            self.assertFalse(event_sync.retry_due(5030.0))
            self.assertTrue(event_sync.retry_due(5060.0))
            event_sync.send_now(cfg=self.CFG)
            self.assertFalse(event_sync.retry_due(5100.0), "second failure waits 2 minutes")
        self.assertEqual(len(event_sync.pending()), 1)

    def test_send_caps_at_200(self):
        event_sync.queue_events([{"id": f"e{i:03d}", "at": f"2026-12-01T00:{i // 60:02d}:{i % 60:02d}.000Z",
                                  "kind": "boot"} for i in range(260)])
        seen = {}

        def fake_post(url, token, payload, timeout):
            seen["n"] = len(payload["events"])
            return {"ok": True, "accepted": [e["id"] for e in payload["events"]]}
        with mock.patch.object(client, "post_events", fake_post):
            event_sync.send_now(cfg=self.CFG)
        self.assertEqual(seen["n"], 200)
        self.assertEqual(len(event_sync.pending(500)), 60)

    def test_pump_tick_sends_on_lmi_change(self):
        cfg_mod.update_state(lambda s: s.__setitem__("lmiWatch", {"state": "running", "startType": "auto start"}))
        clock = FakeClock()
        w = event_sync.LmiWatcher(query=lambda: {"state": "stopped", "startType": "auto start"},
                                  clock=clock, grace_sec=0)
        pump = event_sync.Pump(watcher=w)
        posted = []

        def fake_post(url, token, payload, timeout):
            posted.append(payload)
            return {"ok": True, "accepted": [e["id"] for e in payload["events"]]}
        with mock.patch.object(event_sync, "collect", lambda **k: []), \
                mock.patch.object(cfg_mod, "load_config", lambda: self.CFG), \
                mock.patch.object(client, "post_events", fake_post):
            pump.tick()
        self.assertEqual(len(posted), 1)
        self.assertEqual([e["kind"] for e in posted[0]["events"]], ["lmi_down"])
        self.assertEqual(event_sync.pending(), [])


if __name__ == "__main__":
    unittest.main()
