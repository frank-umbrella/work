"""
Dell hardware health (agent 0.14.59): omreport chassis parsing in
probes/omsa.py, the hardware event kind in events.py, the time budget
and the read-only rule.

This PC has no OMSA, so omreport output is faked with fixture text in
the -fmt ssv layouts OMSA prints (reconstructed; see the comments on
each fixture). Run from the agent folder:
    python -m unittest discover -s tests -v
"""

import ast
import datetime
import os
import re
import sys
import unittest
from unittest import mock

AGENT_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if AGENT_DIR not in sys.path:
    sys.path.insert(0, AGENT_DIR)

import events  # noqa: E402
from probes import omsa  # noqa: E402

import logger as _logger_mod  # noqa: E402

_log_patch = mock.patch.object(_logger_mod, "log", lambda *a, **k: None)


def setUpModule():
    _log_patch.start()


def tearDownModule():
    _log_patch.stop()


# ---------------------------------------------------------------------------
# Fixtures: omreport chassis ... -fmt ssv
# ---------------------------------------------------------------------------

CHASSIS = """Health

Main System Chassis

SEVERITY;COMPONENT
Critical;Fans
Ok;Intrusion
Non-Critical;Memory
Critical;Power Supplies
Ok;Power Management
Ok;Processors
Non-Critical;Temperatures
Ok;Voltages
Ok;Hardware Log
Ok;Batteries

For further help, type the command followed by -?
"""

# "Attributes of Memory Array(s)" key;value blocks, then the DIMM table.
MEMORY = """Memory Information

Health;Non-Critical

Attributes of Memory Array(s)
Attributes;Memory Array 1
Location;System Board or Motherboard
Use;System memory
Installed Capacity;65536  MB
Maximum Capacity;786432  MB
Slots Available;24
Slots Used;4
Error Correction;Multibit ECC

Total of Memory Array(s)
Attributes;Value
Total Installed Capacity;65536  MB
Total Installed Capacity Available to the OS;64385  MB
Total Maximum Capacity;786432  MB

Details of Memory Array 1
Index;Status;Connector Name;Type;Size
0;Ok;A1;DDR4 - Synchronous Registered (Buffered);16384  MB
1;Ok;A2;DDR4 - Synchronous Registered (Buffered);16384  MB
2;Ok;B1;DDR4 - Synchronous Registered (Buffered);16384  MB
3;Non-Critical;B3;DDR4 - Synchronous Registered (Buffered);16384  MB
4;Unknown;B4;[Not Occupied];
"""

# Older layout with a Failures column and DIMM_ names.
MEMORY_OLD = """Memory Information

Index;Status;Connector Name;Type;Size;Failures
0;Ok;DIMM_A1;DDR3-Registered;8192  MB;
1;Non-Critical;DIMM_B3;DDR3-Registered;8192  MB;Single bit warning error rate exceeded
"""

PWR = """Power Supplies Information

Power Supply Redundancy
Redundancy Status;Lost

Individual Power Supply Elements
Index;Status;Location;Type;Rated Input Wattage;Maximum Output Wattage;Online Status;Power Monitoring Capable
0;Ok;PS1 Status;AC;900 W;750 W;Presence Detected;Yes
1;Critical;PS2 Status;AC;[N/A];750 W;Presence Detected, Failure Detected, AC Lost;Yes
"""

FANS = """Fan Probes Information

Fan Redundancy
Redundancy Status;Full

Probe List
Index;Status;Probe Name;Reading;Minimum Warning Threshold;Maximum Warning Threshold;Minimum Failure Threshold;Maximum Failure Threshold
0;Ok;System Board Fan1A;5880 RPM;[N/A];[N/A];600 RPM;[N/A]
1;Critical;System Board Fan2A;0 RPM;[N/A];[N/A];600 RPM;[N/A]
2;Ok;System Board Fan3A;6000 RPM;[N/A];[N/A];600 RPM;[N/A]
"""

TEMPS = """Temperature Probes Information

Main System Chassis Temperatures;Non-Critical

Index;Status;Probe Name;Reading;Minimum Warning Threshold;Maximum Warning Threshold;Minimum Failure Threshold;Maximum Failure Threshold
0;Non-Critical;System Board Inlet Temp;43.0 C;3.0 C;42.0 C;-7.0 C;47.0 C
1;Ok;System Board Exhaust Temp;38.0 C;8.0 C;70.0 C;3.0 C;75.0 C
2;Ok;CPU1 Temp;55.0 C;[N/A];[N/A];3.0 C;98.0 C
"""

VOLTS = """Voltage Probes Information

Index;Status;Probe Name;Reading;Minimum Warning Threshold;Maximum Warning Threshold;Minimum Failure Threshold;Maximum Failure Threshold
0;Ok;CPU1 VCORE PG;Good;[N/A];[N/A];[N/A];[N/A]
1;Ok;System Board 3.3V PG;Good;[N/A];[N/A];[N/A];[N/A]
"""

PROCS = """Processors Information

Health;Ok

Index;Status;Connector Name;Processor Brand;Processor Version;Current Speed;State;Core Count
0;Ok;CPU1;Intel(R) Xeon(R) CPU E5-2620 v4 @ 2.10GHz;Model 79 Stepping 1;2100  MHz;Present;8
"""

BATTS = """Batteries

Health;Ok

Index;Status;Probe Name;Reading
0;Ok;System Board CMOS Battery;Good
"""

INTRUSION = """Intrusion Information

Health;Ok

Index;Status;Type;State
0;Ok;Chassis Intrusion;Chassis is closed
"""

SUBS = {
    "memory": MEMORY, "power": PWR, "fan": FANS, "temperature": TEMPS,
    "voltage": VOLTS, "processor": PROCS, "battery": BATTS, "intrusion": INTRUSION,
}


def by_name(comps, name):
    return next(c for c in comps if c["name"] == name)


class ParseTests(unittest.TestCase):
    def test_severity_map(self):
        self.assertEqual(omsa.map_severity("Ok"), "ok")
        self.assertEqual(omsa.map_severity("Non-Critical"), "warning")
        self.assertEqual(omsa.map_severity("Critical"), "critical")
        self.assertEqual(omsa.map_severity("Non-Recoverable"), "critical")
        self.assertEqual(omsa.map_severity("Unknown"), "unknown")
        self.assertEqual(omsa.map_severity(None), "unknown")

    def test_rollup(self):
        r = omsa.parse_chassis_rollup(CHASSIS)
        self.assertEqual(r, {"fan": "critical", "intrusion": "ok", "memory": "warning",
                             "power": "critical", "processor": "ok", "temperature": "warning",
                             "voltage": "ok", "battery": "ok"})
        # Column order flipped (older builds) reads the same.
        self.assertEqual(omsa.parse_chassis_rollup("COMPONENT;SEVERITY\nMemory;Critical\n"),
                         {"memory": "critical"})

    def test_memory_prefailure_dimm(self):
        comps = omsa.parse_memory(MEMORY)
        self.assertEqual([c["name"] for c in comps], ["A1", "A2", "B1", "B3"], "empty slot skipped")
        b3 = by_name(comps, "B3")
        self.assertEqual(b3["status"], "warning")
        self.assertEqual(b3["state"], "Pre-failure")
        self.assertIn("16384 MB", b3["detail"])
        self.assertEqual(by_name(comps, "A1")["state"], "Ok")

    def test_memory_old_layout_failures_column(self):
        comps = omsa.parse_memory(MEMORY_OLD)
        b3 = by_name(comps, "DIMM_B3")
        self.assertEqual(b3["status"], "warning")
        self.assertEqual(b3["state"], "Single bit warning error rate exceeded")
        self.assertEqual(by_name(comps, "DIMM_A1")["state"], "Ok")

    def test_power_lost_supply_and_redundancy(self):
        comps = omsa.parse_power(PWR)
        ps2 = by_name(comps, "PS2")
        self.assertEqual(ps2["status"], "critical")
        self.assertEqual(ps2["state"], "Presence Detected, Failure Detected, AC Lost")
        self.assertIn("redundancy Lost", ps2["detail"])
        red = by_name(comps, "PSU redundancy")
        self.assertEqual(red["status"], "critical")
        self.assertEqual(red["state"], "Lost")
        self.assertEqual(by_name(comps, "PS1")["status"], "ok")

    def test_failed_fan(self):
        comps = omsa.parse_fans(FANS)
        f = by_name(comps, "System Board Fan2A")
        self.assertEqual((f["status"], f["state"]), ("critical", "0 RPM"))
        self.assertIn("fail 600 RPM", f["detail"])
        self.assertEqual(by_name(comps, "Fan redundancy")["status"], "ok")

    def test_temperature_warning(self):
        comps = omsa.parse_temps(TEMPS)
        t = by_name(comps, "System Board Inlet Temp")
        self.assertEqual((t["status"], t["state"]), ("warning", "43.0 C"))
        self.assertEqual(t["detail"], "warn 3.0 C to 42.0 C, fail -7.0 C to 47.0 C")
        self.assertEqual(len(comps), 3)

    def test_other_categories(self):
        self.assertEqual(omsa.parse_volts(VOLTS)[0]["state"], "Good")
        p = omsa.parse_processors(PROCS)[0]
        self.assertEqual((p["name"], p["status"], p["state"]), ("CPU1", "ok", "Present"))
        self.assertEqual(omsa.parse_batteries(BATTS)[0]["name"], "System Board CMOS Battery")
        i = omsa.parse_intrusion(INTRUSION)[0]
        self.assertEqual((i["name"], i["state"]), ("Chassis Intrusion", "Chassis is closed"))

    def test_build_hardware(self):
        storage = omsa.storage_components(
            [{"id": "0", "name": "PERC H730P Mini", "status": "Ok"}],
            [{"id": "0:1:0", "name": "Physical Disk 0:1:0", "status": "Non-Critical", "state": "Online",
              "predictiveFailure": "Yes", "capacity": "1,117.25 GB", "mediaType": "HDD"}],
            [{"id": "0", "name": "Virtual Disk 0", "status": "Ok", "state": "Ready", "layout": "RAID-5", "size": "3,350 GB"}],
        )
        hw = omsa.build_hardware(omsa.parse_chassis_rollup(CHASSIS), SUBS, storage, "2026-12-16T12:00:00Z")
        self.assertEqual(hw["overall"], "critical")
        self.assertEqual(hw["source"], "omsa")
        self.assertEqual(hw["categories"]["memory"], "warning")
        self.assertEqual(hw["categories"]["storage"], "warning")
        self.assertEqual(hw["categories"]["power"], "critical")
        self.assertNotIn("truncated", hw)
        self.assertNotIn("_error", hw)
        pd = by_name(hw["components"], "Physical Disk 0:1:0")
        self.assertEqual(pd["state"], "Online, failure predicted")
        cats = [c["category"] for c in hw["components"]]
        self.assertEqual(cats, sorted(cats, key=omsa.HW_CATEGORIES.index), "grouped by category")
        for c in hw["components"]:
            self.assertEqual(set(c), {"category", "name", "status", "state", "detail"})

    def test_rollup_missing_uses_components(self):
        hw = omsa.build_hardware({}, {"fan": FANS}, [], "x")
        self.assertEqual(hw["categories"], {"fan": "critical"})
        self.assertEqual(hw["overall"], "critical")

    def test_caps_keep_every_problem(self):
        comps = []
        for i in range(100):
            comps.append({"category": "memory", "name": "D%d" % i, "status": "ok", "state": None, "detail": None})
        comps.append({"category": "memory", "name": "BAD", "status": "critical", "state": None, "detail": None})
        for cat in ("fan", "temperature", "voltage", "power", "processor"):
            for i in range(70):
                comps.append({"category": cat, "name": "%s%d" % (cat, i), "status": "ok", "state": None, "detail": None})
        kept, cut = omsa.cap_components(comps)
        self.assertTrue(cut)
        self.assertEqual(len(kept), 300)
        mem = [c for c in kept if c["category"] == "memory"]
        self.assertEqual(len(mem), 64)
        self.assertIn("BAD", [c["name"] for c in mem])
        for cat in ("fan", "temperature", "voltage", "power", "processor"):
            self.assertLessEqual(len([c for c in kept if c["category"] == cat]), 64)

    def test_budget_skips_and_reports(self):
        calls = []

        def fake_run(_omr, args, timeout=20):
            calls.append(args)
            return {"chassis": CHASSIS}.get(" ".join(args), SUBS.get({
                "pwrsupplies": "power", "fans": "fan", "temps": "temperature", "volts": "voltage",
                "processors": "processor", "batteries": "battery", "intrusion": "intrusion",
                "memory": "memory"}.get(args[-1], ""), ""))

        clock = {"t": 0.0}

        def tick():
            return clock["t"]

        budget = omsa._Budget(total_sec=10, clock=tick)
        with mock.patch.object(omsa, "_run", side_effect=lambda o, a, timeout=20: (clock.__setitem__("t", clock["t"] + 4), fake_run(o, a, timeout))[1]):
            with mock.patch.object(omsa, "_BUDGET", budget):
                hw = omsa._hardware("omreport.exe", [], [], [])
        self.assertIn("time budget ran out; skipped:", hw["_error"])
        self.assertIn("intrusion", hw["_error"])
        self.assertLess(len(calls), 9)

    def test_budget_timeout_for(self):
        clock = {"t": 0.0}
        b = omsa._Budget(total_sec=20, clock=lambda: clock["t"])
        self.assertEqual(b.timeout_for(30), 20)
        clock["t"] = 18.5
        self.assertIsNone(b.timeout_for(30))
        self.assertTrue(b.exhausted)


class ReadOnlyRule(unittest.TestCase):
    """Fail if a probe could ever change the server: omconfig, clearing a
    log, or a racadm set / config verb. Docstrings are prose and skipped;
    every other string literal and every identifier is checked."""

    BAD = (
        re.compile(r"omconfig", re.I),
        re.compile(r"\bclear", re.I),
        re.compile(r"racadm\s+(set|config|clrsel|clearpending|jobqueue|racreset|serveraction)", re.I),
        re.compile(r"\b(set|config)\b.*racadm", re.I),
        re.compile(r"wevtutil|ClearEventLog|EvtClearLog", re.I),
    )

    def _code_strings(self, path):
        with open(path, encoding="utf-8") as f:
            tree = ast.parse(f.read())
        doc_nodes = set()
        for node in ast.walk(tree):
            if isinstance(node, (ast.Module, ast.FunctionDef, ast.ClassDef, ast.AsyncFunctionDef)):
                body = getattr(node, "body", [])
                if body and isinstance(body[0], ast.Expr) and isinstance(getattr(body[0], "value", None), ast.Constant):
                    doc_nodes.add(id(body[0].value))
        out = []
        for node in ast.walk(tree):
            if isinstance(node, ast.Constant) and isinstance(node.value, str) and id(node) not in doc_nodes:
                out.append(node.value)
            elif isinstance(node, ast.Name):
                out.append(node.id)
            elif isinstance(node, ast.Attribute):
                out.append(node.attr)
        return out

    def test_probe_sources(self):
        for rel in ("probes/omsa.py", "probes/idrac.py"):
            for s in self._code_strings(os.path.join(AGENT_DIR, rel)):
                for pat in self.BAD:
                    self.assertIsNone(pat.search(s), "%s: forbidden text %r" % (rel, s))

    def test_events_never_clears_a_log(self):
        for s in self._code_strings(os.path.join(AGENT_DIR, "events.py")):
            self.assertIsNone(self.BAD[-1].search(s), "events.py: %r" % s)
            self.assertNotIn("omconfig", s.lower())

    def test_only_omreport_is_run(self):
        with open(os.path.join(AGENT_DIR, "probes", "omsa.py"), encoding="utf-8") as f:
            src = f.read()
        self.assertEqual(src.count("subprocess.run("), 1)
        self.assertIn("[omreport] + args", src)


# ---------------------------------------------------------------------------
# Hardware events
# ---------------------------------------------------------------------------

NS = "http://schemas.microsoft.com/win/2004/08/events/event"
NOW = datetime.datetime(2026, 12, 16, 12, 0, 0)


def hxml(provider, event_id, rid, time, level=3, data=()):
    parts = "".join("<Data>%s</Data>" % d for d in data)
    return (
        "<Event xmlns='%s'><System><Provider Name='%s'/>"
        "<EventID Qualifiers='0'>%d</EventID><Version>0</Version><Level>%d</Level>"
        "<TimeCreated SystemTime='%s'/><EventRecordID>%d</EventRecordID>"
        "<Channel>System</Channel><Computer>SAMPLE-HOST</Computer></System>"
        "<EventData>%s</EventData></Event>" % (NS, provider, event_id, level, time, rid, parts)
    )


SA = "Server Administrator"
MEM_1403 = ("Memory device status is non-critical Memory device location: DIMM_B3 "
            "Possible memory module event cause: Single bit warning error rate exceeded "
            "Single bit error logging disabled")
PS_1354 = ("Power supply detected a failure Sensor location: PS 2 Status "
           "Chassis location: Main System Chassis Previous state was: OK (Normal) "
           "Power Supply type: AC Power supply input voltage: 0 Configuration error type: None")


def hnorm(x, message=None):
    raw = events.parse_event_xml(x)
    if message:
        raw["message"] = message
    return events.normalize(raw)


class HardwareEventTests(unittest.TestCase):
    def test_memory_prefailure(self):
        ev = hnorm(hxml(SA, 1403, 10, "2026-12-16T10:00:00.000Z", level=3, data=[MEM_1403]))
        self.assertEqual(ev["kind"], "hardware")
        self.assertEqual(ev["id"], "hw-10-20261216100000000")
        d = ev["detail"]
        self.assertEqual((d["category"], d["severity"], d["source"], d["eventId"], d["component"], d["cleared"]),
                         ("memory", "warning", "omsa", 1403, "DIMM_B3", False))
        self.assertTrue(d["message"].startswith("Memory device status is non-critical"))
        self.assertEqual(ev["cause"], "Memory warning: DIMM_B3")

    def test_power_supply_failure_uses_id_not_level(self):
        ev = hnorm(hxml(SA, 1354, 11, "2026-12-16T10:00:00.000Z", level=4, data=[PS_1354]))
        d = ev["detail"]
        self.assertEqual((d["category"], d["severity"], d["component"]), ("power", "critical", "PS 2"))

    def test_id_groups(self):
        cases = {
            1053: ("temperature", "warning"), 1054: ("temperature", "critical"),
            1104: ("fan", "critical"), 1153: ("voltage", "warning"), 1254: ("intrusion", "critical"),
            1404: ("memory", "critical"), 1604: ("processor", "critical"), 1703: ("battery", "warning"),
            1504: ("power", "critical"), 1454: ("fan", "critical"), 1553: ("other", "warning"),
        }
        for eid, (cat, sev) in cases.items():
            ev = hnorm(hxml(SA, eid, eid, "2026-12-16T10:00:00.000Z", level=4, data=["x"]))
            self.assertEqual((ev["detail"]["category"], ev["detail"]["severity"]), (cat, sev), eid)

    def test_returned_to_normal_is_cleared(self):
        ev = hnorm(hxml(SA, 1352, 12, "2026-12-16T10:00:00.000Z", level=4,
                        data=["Power supply returned to normal Sensor location: PS 2 Status Chassis location: Main System Chassis"]))
        d = ev["detail"]
        self.assertEqual((d["severity"], d["cleared"], d["component"]), ("info", True, "PS 2"))
        self.assertEqual(ev["cause"], "Power back to normal: PS 2")

    def test_info_and_sensor_unknown_are_dropped(self):
        self.assertIsNone(hnorm(hxml(SA, 1351, 1, "2026-12-16T10:00:00.000Z", level=4, data=["x"])))
        self.assertIsNone(hnorm(hxml(SA, 1000, 2, "2026-12-16T10:00:00.000Z", level=4, data=["start"])))
        self.assertIsNone(hnorm(hxml(SA, 2049, 3, "2026-12-16T10:00:00.000Z", level=4, data=["Physical disk inserted"])))

    def test_redundancy(self):
        lost = hnorm(hxml(SA, 1306, 5, "2026-12-16T10:00:00.000Z", level=2,
                          data=["Redundancy lost Redundancy unit: PS Redundancy Chassis location: Main System Chassis"]))
        self.assertEqual((lost["detail"]["category"], lost["detail"]["severity"]), ("power", "critical"))
        back = hnorm(hxml(SA, 1304, 6, "2026-12-16T10:00:00.000Z", level=4,
                          data=["Redundancy regained Redundancy unit: Fan Redundancy"]))
        self.assertEqual((back["detail"]["category"], back["detail"]["cleared"]), ("fan", True))

    def test_storage_by_level(self):
        ev = hnorm(hxml(SA, 2048, 7, "2026-12-16T10:00:00.000Z", level=2,
                        data=["Device failed: Physical Disk 0:1:2 Controller 0, Connector 0"]))
        d = ev["detail"]
        self.assertEqual((d["category"], d["severity"], d["component"]), ("storage", "critical", "Physical Disk 0:1:2"))

    def test_idrac_message_id_and_keywords(self):
        ev = hnorm(hxml("Lifecycle Controller Log", 2, 8, "2026-12-16T10:00:00.000Z", level=2,
                        data=["PSU0003: The power input for power supply 2 is lost."]))
        self.assertEqual((ev["detail"]["source"], ev["detail"]["category"], ev["detail"]["severity"]),
                         ("idrac", "power", "critical"))
        ev = hnorm(hxml("iDRAC Service Module", 2, 9, "2026-12-16T10:00:00.000Z", level=3,
                        data=["Correctable memory error rate exceeded for DIMM_A1."]))
        self.assertEqual((ev["detail"]["category"], ev["detail"]["component"]), ("memory", "DIMM_A1"))
        self.assertIsNone(hnorm(hxml("iDRAC Service Module", 2, 10, "2026-12-16T10:00:00.000Z", level=4,
                                     data=["Log in from 10.0.0.5"])))

    def test_formatted_message_wins_and_is_capped(self):
        long = ("Memory device status is critical Memory device location: DIMM_A1 "
                "Possible memory module event cause: Multi bit error encountered " + "x" * 600)
        ev = hnorm(hxml(SA, 1404, 13, "2026-12-16T10:00:00.000Z", data=["junk"]), message=long)
        self.assertEqual(len(ev["detail"]["message"]), 300)
        self.assertEqual(ev["detail"]["component"], "DIMM_A1")

    def test_first_read_backfill_cap_and_bookmark(self):
        src = []
        for i in range(150):
            t = (NOW - datetime.timedelta(hours=150 - i)).strftime("%Y-%m-%dT%H:%M:%S.000Z")
            src.append(hxml(SA, 1403, 1000 + i, t, data=[MEM_1403]))
        evs, bm, more = events.read_new_events({}, now=NOW, sources={events.KEY_HARDWARE: src})
        self.assertEqual(len(evs), 100)
        self.assertEqual(evs[-1]["id"].split("-")[1], "1149", "newest kept")
        self.assertEqual(bm[events.KEY_HARDWARE]["rid"], 1149)
        self.assertFalse(more)
        newer = src + [hxml(SA, 1404, 1150, "2026-12-16T11:59:00.000Z", data=[MEM_1403])]
        again, _bm, _ = events.read_new_events(bm, now=NOW, sources={events.KEY_HARDWARE: newer})
        self.assertEqual([e["id"].split("-")[1] for e in again], ["1150"])

    def test_system_key_ignores_hardware_and_vice_versa(self):
        x = hxml(SA, 1404, 1, "2026-12-16T10:00:00.000Z", data=[MEM_1403])
        evs, _bm, _ = events.read_new_events({}, now=NOW, sources={"System": [x]})
        self.assertEqual(evs, [])
        boot = ("<Event xmlns='%s'><System><Provider Name='EventLog'/><EventID>6005</EventID>"
                "<TimeCreated SystemTime='2026-12-16T10:00:00.000Z'/><EventRecordID>2</EventRecordID>"
                "<Channel>System</Channel></System><EventData></EventData></Event>" % NS)
        evs, _bm, _ = events.read_new_events({}, now=NOW, sources={events.KEY_HARDWARE: [boot, x]})
        self.assertEqual([e["kind"] for e in evs], ["hardware"])

    def test_skipped_without_omsa_or_ism(self):
        with mock.patch.object(events, "win32evtlog", object()), \
             mock.patch.object(events, "hardware_present", return_value=False), \
             mock.patch.object(events, "read_channel", return_value=([], None, True)) as rc:
            events.read_new_events({})
        keys = [c.kwargs.get("key") for c in rc.call_args_list]
        self.assertNotIn(events.KEY_HARDWARE, keys)
        self.assertIn("System", keys)

    def test_hardware_present_checks(self):
        with mock.patch.object(omsa, "_find_omreport", return_value=None):
            from probes import idrac
            with mock.patch.object(idrac, "_detect_install", return_value=False):
                self.assertFalse(events.hardware_present())
            with mock.patch.object(idrac, "_detect_install", return_value=True):
                self.assertTrue(events.hardware_present())
        with mock.patch.object(omsa, "_find_omreport", return_value="C:\\omreport.exe"):
            self.assertTrue(events.hardware_present())


if __name__ == "__main__":
    unittest.main()
