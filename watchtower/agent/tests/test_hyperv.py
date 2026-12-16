"""
Hyper-V probe (agent 0.14.58): verdicts, attribution of .avhdx files to
VMs, per-VM and host totals, list capping, the bounded folder scan, the
read-only rule for the PowerShell text, and the non-host short cut.

This PC is not a Hyper-V host, so the PowerShell output is faked with
fixtures shaped like Server 2012 R2 (no CheckpointType property) and
Server 2019 (CheckpointType + AutomaticCheckpointsEnabled).

Run from the agent folder:
    python -m unittest discover -s tests -v
"""

import datetime as dt
import os
import re
import shutil
import sys
import tempfile
import unittest
from unittest import mock

AGENT_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if AGENT_DIR not in sys.path:
    sys.path.insert(0, AGENT_DIR)

from probes import hyperv  # noqa: E402

NOW = dt.datetime(2026, 12, 16, 12, 0, 0, tzinfo=dt.timezone.utc)
H = 3600.0


def ts(hours_ago):
    return NOW.timestamp() - hours_ago * H


def fake_stat(path):
    return (True, 1000)


GUID1 = "1A2B3C4D-1111-4222-8333-444455556666"
GUID2 = "9F8E7D6C-1111-4222-8333-444455556666"

RAW_2019 = {
    "ok": True,
    "error": None,
    "defaultVhdPath": "D:\\Hyper-V\\Virtual Hard Disks",
    "defaultVmPath": "D:\\Hyper-V",
    "vms": [
        {   # Running on an AVHDX with no checkpoints listed: broken chain.
            "id": "AAAAAAAA-0000-4000-8000-000000000001", "name": "SQL01", "state": "Running",
            "generation": 2, "configVersion": "9.0", "uptimeSec": 86400,
            "hasCheckpointType": True, "checkpointType": "Production", "automaticCheckpoints": False,
            "autoStartAction": "StartIfRunning", "autoStartDelaySec": 0, "autoStopAction": "ShutDown",
            "replicationMode": "None", "path": "D:\\Hyper-V", "configPath": "D:\\Hyper-V",
            "snapshotPath": "D:\\Hyper-V",
            "disks": [
                {"controllerType": "SCSI", "controllerNumber": 0, "controllerLocation": 0,
                 "path": f"D:\\Hyper-V\\Virtual Hard Disks\\SQL01_C_{GUID1}.avhdx"},
                {"controllerType": "SCSI", "controllerNumber": 0, "controllerLocation": 1,
                 "path": "D:\\Hyper-V\\Virtual Hard Disks\\SQL01_D.vhdx"},
            ],
            "checkpoints": [],
        },
        {   # User checkpoint.
            "id": "AAAAAAAA-0000-4000-8000-000000000002", "name": "APP02", "state": "Off",
            "generation": 2, "configVersion": "9.0", "uptimeSec": 0,
            "hasCheckpointType": True, "checkpointType": "Standard", "automaticCheckpoints": True,
            "autoStartAction": "Nothing", "autoStartDelaySec": 30, "autoStopAction": "Save",
            "replicationMode": "None", "path": "D:\\Hyper-V", "configPath": "D:\\Hyper-V",
            "snapshotPath": "D:\\Hyper-V",
            "disks": {"controllerType": "SCSI", "controllerNumber": 0, "controllerLocation": 0,
                      "path": f"D:\\Hyper-V\\Virtual Hard Disks\\APP02_{GUID2}.avhdx"},
            "checkpoints": [{"name": "before update", "type": "Standard", "createdAt": "2026-11-01T10:00:00Z", "parentName": None}],
        },
        {   # Replica VM.
            "id": "AAAAAAAA-0000-4000-8000-000000000003", "name": "REPL03", "state": "Off",
            "generation": 1, "configVersion": "8.0", "uptimeSec": 0,
            "hasCheckpointType": True, "checkpointType": "Disabled", "automaticCheckpoints": None,
            "autoStartAction": "Nothing", "autoStartDelaySec": 0, "autoStopAction": "TurnOff",
            "replicationMode": "Replica", "path": "E:\\Replica", "configPath": "E:\\Replica",
            "snapshotPath": "E:\\Replica",
            "disks": [{"controllerType": "IDE", "controllerNumber": 0, "controllerLocation": 0,
                       "path": "E:\\Replica\\REPL03.vhdx"}],
            "checkpoints": [{"name": "r", "type": "Replica", "createdAt": None, "parentName": None}],
        },
    ],
}

# Server 2012 R2: no CheckpointType / AutomaticCheckpointsEnabled.
RAW_2012R2_VM = {
    "id": "BBBBBBBB-0000-4000-8000-000000000001", "name": "OLD01", "state": "Running",
    "generation": 1, "configVersion": "5.0", "uptimeSec": 3600,
    "hasCheckpointType": False, "checkpointType": None, "automaticCheckpoints": None,
    "autoStartAction": "StartIfRunning", "autoStartDelaySec": 0, "autoStopAction": "Save",
    "replicationMode": "None", "path": "C:\\VMs", "configPath": "C:\\VMs", "snapshotPath": "C:\\VMs\\Snapshots",
    "disks": [{"controllerType": "IDE", "controllerNumber": 0, "controllerLocation": 0, "path": "C:\\VMs\\OLD01.vhdx"}],
    "checkpoints": [{"name": "Backup", "type": "Recovery", "createdAt": None, "parentName": None}],
}


def files_2019():
    vhd = "D:\\Hyper-V\\Virtual Hard Disks\\"
    return [
        {"path": vhd + f"SQL01_C_{GUID1}.avhdx", "sizeBytes": 5000, "createdTs": ts(4000), "modifiedTs": ts(0.1)},
        {"path": vhd + f"SQL01_C_{GUID2}.avhdx", "sizeBytes": 3000, "createdTs": ts(5000), "modifiedTs": ts(4000)},
        {"path": vhd + f"APP02_{GUID2}.avhdx", "sizeBytes": 700, "createdTs": ts(48), "modifiedTs": ts(1)},
        {"path": vhd + f"APP02_{GUID1}-AutoRecovery.avhdx", "sizeBytes": 10, "createdTs": ts(30), "modifiedTs": ts(30)},
        {"path": vhd + f"GHOST_{GUID1}.avhdx", "sizeBytes": 20, "createdTs": ts(100), "modifiedTs": ts(100)},
        {"path": "E:\\Replica\\" + f"REPL03_{GUID1}.avhdx", "sizeBytes": 30, "createdTs": ts(10), "modifiedTs": ts(10)},
    ]


class VerdictTests(unittest.TestCase):
    def vm(self, cps, repl="None"):
        return {"replicationMode": repl, "checkpoints": [{"type": t} for t in cps]}

    def test_rules(self):
        c = hyperv.classify_avhdx
        self.assertEqual(c("x.avhdx", False, self.vm(["Standard"], repl="Replica")), "replica")
        self.assertEqual(c("x.avhdx", True, self.vm(["Replica"])), "replica")
        self.assertEqual(c("x.avhdx", False, self.vm(["Recovery"])), "backup_leftover")
        self.assertEqual(c("x-AutoRecovery.avhdx", False, self.vm(["Standard"])), "backup_leftover")
        self.assertEqual(c("x.avhdx", False, self.vm(["Standard"])), "user_checkpoint")
        self.assertEqual(c("x.avhdx", True, self.vm(["Production"])), "user_checkpoint")
        self.assertEqual(c("x.avhdx", True, self.vm([])), "orphaned")      # broken chain
        self.assertEqual(c("x.avhdx", False, self.vm([])), "orphaned")
        self.assertEqual(c("x.avhdx", False, None), "orphaned")
        self.assertEqual(c("x-AutoRecovery.avhdx", False, None), "backup_leftover")
        self.assertEqual(c("x.avhdx", False, self.vm(["Missing"])), "unknown")

    def test_disk_root_name(self):
        r = hyperv.disk_root_name
        self.assertEqual(r(f"D:\\x\\SQL01_C_{GUID1}.avhdx"), "sql01_c")
        self.assertEqual(r(f"SQL01_C_{GUID1}_{GUID2}.avhdx"), "sql01_c")
        self.assertEqual(r(f"SQL01_C_{GUID1}-AutoRecovery.avhdx"), "sql01_c")
        self.assertEqual(r("SQL01_C.vhdx"), "sql01_c")
        self.assertEqual(r("old.avhd"), "old")


class NormalizeTests(unittest.TestCase):
    def test_2012r2_has_null_checkpoint_fields(self):
        vm = hyperv.normalize_vm(RAW_2012R2_VM, fake_stat)
        self.assertIsNone(vm["checkpointType"])
        self.assertIsNone(vm["checkpointsEnabled"])
        self.assertIsNone(vm["automaticCheckpoints"])
        self.assertEqual(vm["generation"], 1)
        self.assertEqual(vm["configVersion"], "5.0")
        self.assertEqual(vm["id"], "bbbbbbbb-0000-4000-8000-000000000001")
        self.assertEqual(vm["disks"][0]["controllerType"], "IDE")
        self.assertFalse(vm["runningOnAvhdx"])

    def test_2019_fields(self):
        vm = hyperv.normalize_vm(RAW_2019["vms"][0], fake_stat)
        self.assertEqual(vm["checkpointType"], "Production")
        self.assertTrue(vm["checkpointsEnabled"])
        self.assertFalse(vm["automaticCheckpoints"])
        self.assertEqual(vm["autoStartAction"], "StartIfRunning")
        self.assertEqual(vm["autoStopAction"], "ShutDown")
        self.assertEqual(vm["uptimeSec"], 86400)
        self.assertTrue(vm["runningOnAvhdx"])
        d = vm["disks"][0]
        self.assertEqual(d["fileName"], f"SQL01_C_{GUID1}.avhdx")
        self.assertTrue(d["isAvhdx"])
        self.assertEqual(d["sizeBytes"], 1000)
        self.assertTrue(d["exists"])
        disabled = hyperv.normalize_vm(RAW_2019["vms"][2], fake_stat)
        self.assertFalse(disabled["checkpointsEnabled"])

    def test_single_object_and_wrapped_arrays(self):
        vm = hyperv.normalize_vm(RAW_2019["vms"][1], fake_stat)   # disks is a bare object
        self.assertEqual(len(vm["disks"]), 1)
        wrapped = dict(RAW_2012R2_VM, disks={"value": RAW_2012R2_VM["disks"], "Count": 1})
        self.assertEqual(len(hyperv.normalize_vm(wrapped, fake_stat)["disks"]), 1)


class AssembleTests(unittest.TestCase):
    def build(self, raw=RAW_2019, files=None, truncated=False):
        files = files_2019() if files is None else files
        return hyperv.assemble(raw, (files, ["D:\\Hyper-V"], truncated), NOW, stat_fn=fake_stat)

    def by_name(self, out):
        return {e["fileName"]: e for e in out["avhdx"]}

    def test_shape(self):
        out = self.build()
        for k in ("isHost", "collectedAt", "defaultVhdPath", "defaultVmPath", "vms", "avhdx",
                  "avhdxCount", "avhdxTotalBytes", "scannedDirs", "truncated"):
            self.assertIn(k, out)
        self.assertEqual(out["collectedAt"], "2026-12-16T12:00:00Z")
        vm_keys = {"id", "name", "state", "generation", "configVersion", "uptimeSec", "checkpointsEnabled",
                   "checkpointType", "automaticCheckpoints", "autoStartAction", "autoStartDelaySec",
                   "autoStopAction", "replicationMode", "runningOnAvhdx", "avhdxCount", "avhdxTotalBytes",
                   "oldestAvhdxAt", "disks", "checkpoints"}
        self.assertEqual(set(out["vms"][0].keys()), vm_keys)
        a_keys = {"path", "fileName", "dir", "sizeBytes", "createdAt", "modifiedAt", "ageHours",
                  "vmId", "vmName", "attached", "verdict"}
        for e in out["avhdx"]:
            self.assertEqual(set(e.keys()), a_keys)

    def test_attribution_and_verdicts(self):
        f = self.by_name(self.build())
        sql_att = f[f"SQL01_C_{GUID1}.avhdx"]
        self.assertTrue(sql_att["attached"])
        self.assertEqual(sql_att["vmName"], "SQL01")
        self.assertEqual(sql_att["verdict"], "orphaned")            # running on it, no checkpoints
        sql_old = f[f"SQL01_C_{GUID2}.avhdx"]
        self.assertFalse(sql_old["attached"])
        self.assertEqual(sql_old["vmName"], "SQL01")                 # matched by base name
        self.assertEqual(f[f"APP02_{GUID2}.avhdx"]["verdict"], "user_checkpoint")
        self.assertEqual(f[f"APP02_{GUID1}-AutoRecovery.avhdx"]["verdict"], "backup_leftover")
        ghost = f[f"GHOST_{GUID1}.avhdx"]
        self.assertIsNone(ghost["vmId"])
        self.assertEqual(ghost["verdict"], "orphaned")
        self.assertEqual(f[f"REPL03_{GUID1}.avhdx"]["verdict"], "replica")
        self.assertEqual(sql_att["ageHours"], 4000.0)
        self.assertEqual(sql_att["dir"], "D:\\Hyper-V\\Virtual Hard Disks")

    def test_vm_and_host_totals(self):
        out = self.build()
        sql = out["vms"][0]
        self.assertTrue(sql["runningOnAvhdx"])
        self.assertEqual(sql["avhdxCount"], 2)
        self.assertEqual(sql["avhdxTotalBytes"], 8000)
        self.assertEqual(sql["oldestAvhdxAt"], hyperv.iso_utc(ts(5000)))
        repl = out["vms"][2]
        self.assertFalse(repl["runningOnAvhdx"])
        self.assertEqual(repl["avhdxCount"], 1)
        self.assertEqual(out["avhdxCount"], 6)
        self.assertEqual(out["avhdxTotalBytes"], 5000 + 3000 + 700 + 10 + 20 + 30)

    def test_attached_first_then_oldest(self):
        out = self.build()
        names = [e["fileName"] for e in out["avhdx"]]
        self.assertEqual(names[0], f"SQL01_C_{GUID1}.avhdx")
        self.assertEqual(names[1], f"APP02_{GUID2}.avhdx")
        self.assertEqual(names[2], f"SQL01_C_{GUID2}.avhdx")  # oldest unattached

    def test_attached_disk_missed_by_scan_is_still_listed(self):
        out = self.build(files=[])
        names = {e["fileName"] for e in out["avhdx"]}
        self.assertIn(f"SQL01_C_{GUID1}.avhdx", names)
        self.assertEqual(out["vms"][0]["avhdxCount"], 1)

    def test_two_hundred_files_and_cap(self):
        vhd = "D:\\Hyper-V\\Virtual Hard Disks\\"
        many = [{"path": vhd + f"SQL01_C_{i:08x}-1111-4222-8333-444455556666.avhdx",
                 "sizeBytes": 1, "createdTs": ts(10 + i), "modifiedTs": ts(10 + i)} for i in range(185)]
        out = self.build(files=many + files_2019())
        self.assertFalse(out["truncated"])
        self.assertEqual(out["vms"][0]["avhdxCount"], 187)
        self.assertEqual(out["avhdxCount"], 191)

        huge = [{"path": vhd + f"GHOST{i}.avhdx", "sizeBytes": 2, "createdTs": ts(i), "modifiedTs": ts(i)}
                for i in range(700)]
        out = self.build(files=huge + files_2019())
        self.assertTrue(out["truncated"])
        self.assertEqual(len(out["avhdx"]), hyperv.AVHDX_LIST_CAP)
        self.assertEqual(out["avhdxCount"], 706)                    # true total past the cap
        self.assertEqual(out["avhdxTotalBytes"], 1400 + 8760)
        self.assertTrue(out["avhdx"][0]["attached"])
        self.assertEqual(out["avhdx"][2]["fileName"], f"SQL01_C_{GUID2}.avhdx")  # then oldest
        self.assertEqual(out["avhdx"][3]["fileName"], "GHOST699.avhdx")

    def test_error_passthrough(self):
        out = hyperv.assemble({"ok": False, "error": "The term 'Get-VM' is not recognized", "vms": []},
                              ([], [], False), NOW)
        self.assertTrue(out["isHost"])
        self.assertEqual(out["vms"], [])
        self.assertIn("Get-VM", out["_error"])


class ScanTests(unittest.TestCase):
    def test_scan_roots(self):
        roots = hyperv.scan_roots(RAW_2019)
        self.assertEqual(roots[0], "D:\\Hyper-V\\Virtual Hard Disks")
        self.assertIn("D:\\Hyper-V", roots)
        self.assertIn("E:\\Replica", roots)
        self.assertEqual(len(roots), len({r.lower() for r in roots}))

    def test_volume_root_detection(self):
        self.assertTrue(hyperv._is_volume_root("D:\\"))
        self.assertTrue(hyperv._is_volume_root("D:"))
        self.assertTrue(hyperv._is_volume_root("\\\\nas\\vms"))
        self.assertFalse(hyperv._is_volume_root("D:\\Hyper-V"))
        self.assertFalse(hyperv._is_volume_root("\\\\nas\\vms\\SQL01"))

    def test_scan_finds_nested_files_with_depth_bound(self):
        d = tempfile.mkdtemp()
        try:
            deep = os.path.join(d, "a", "b")
            too_deep = os.path.join(d, "1", "2", "3", "4", "5")
            os.makedirs(deep)
            os.makedirs(too_deep)
            for p in (os.path.join(d, "x.avhdx"), os.path.join(deep, "y.AVHD"),
                      os.path.join(too_deep, "z.avhdx"), os.path.join(d, "base.vhdx")):
                with open(p, "wb") as fh:
                    fh.write(b"0123")
            files, scanned, truncated = hyperv.scan_avhdx([d, d.upper(), os.path.join(d, "missing")])
            names = sorted(os.path.basename(f["path"]) for f in files)
            self.assertEqual(names, ["x.avhdx", "y.AVHD"])
            self.assertEqual(scanned, [d, d.upper()])
            self.assertFalse(truncated)
            self.assertEqual(files[0]["sizeBytes"], 4)
        finally:
            shutil.rmtree(d, ignore_errors=True)


class ReadOnlyRuleTests(unittest.TestCase):
    """Watchtower never changes a VM: only Get-* cmdlets in the snippet."""

    ALLOWED = {"Import-Module", "New-Object", "ConvertTo-Json", "ForEach-Object", "Hyper-V"}

    def test_only_get_cmdlets(self):
        tokens = set(re.findall(r"\b([A-Z][a-z]+-[A-Z][A-Za-z]*)\b", hyperv.PS_SNIPPET))
        bad = sorted(t for t in tokens if not t.lower().startswith("get-") and t not in self.ALLOWED)
        self.assertEqual(bad, [], f"changing or unknown cmdlets in hyperv.PS_SNIPPET: {bad}")

    def test_known_changing_verbs_absent(self):
        verbs = ("Set", "Remove", "Merge", "Checkpoint", "Stop", "Start", "Restore", "Export", "Import-VM",
                 "Move", "Suspend", "Resume", "Save", "Rename", "Add", "Update", "Enable", "Disable",
                 "Mount", "Dismount", "Resize", "Convert", "Optimize", "Repair", "Invoke", "Debug")
        for v in verbs:
            pat = v if "-" in v else v + "-"
            self.assertNotRegex(hyperv.PS_SNIPPET, r"(?i)\b" + re.escape(pat), v)

    def test_ascii_only(self):
        hyperv.PS_SNIPPET.encode("ascii")

    def test_ps4_compatible_syntax(self):
        s = hyperv.PS_SNIPPET
        self.assertNotIn("::new(", s)        # PS5+
        self.assertNotIn("??", s)            # PS7
        self.assertNotIn("?.", s)            # PS7
        self.assertNotIn("-AsHashtable", s)  # PS6+
        self.assertNotRegex(s, r"(?i)\$host\b")  # $host is a read-only automatic variable
        self.assertNotRegex(s, r"(?i)\bclass\s+\w+")  # PS5+


class CollectTests(unittest.TestCase):
    def test_not_a_host(self):
        with mock.patch.object(hyperv, "_is_host", return_value=False), \
             mock.patch.object(hyperv.subprocess, "run") as run:
            self.assertEqual(hyperv.collect(), {"isHost": False})
            run.assert_not_called()

    def test_this_pc(self):
        # This dev PC has no vmms service; the real check must say so.
        out = hyperv.collect()
        if out.get("isHost"):
            self.skipTest("running on a Hyper-V host")
        self.assertEqual(out, {"isHost": False})

    def test_powershell_failure_reports_error(self):
        with mock.patch.object(hyperv, "_is_host", return_value=True), \
             mock.patch.object(hyperv, "_run_ps", side_effect=RuntimeError("boom")):
            out = hyperv.collect()
        self.assertTrue(out["isHost"])
        self.assertIn("boom", out["_error"])
        self.assertEqual(out["avhdx"], [])

    def test_host_path_with_fake_powershell(self):
        with mock.patch.object(hyperv, "_is_host", return_value=True), \
             mock.patch.object(hyperv, "_run_ps", return_value=RAW_2019), \
             mock.patch.object(hyperv, "scan_avhdx", return_value=(files_2019(), ["D:\\Hyper-V"], False)), \
             mock.patch.object(hyperv, "stat_path", side_effect=fake_stat):
            out = hyperv.collect()
        self.assertTrue(out["isHost"])
        self.assertEqual(len(out["vms"]), 3)
        self.assertEqual(out["avhdxCount"], 6)
        self.assertNotIn("_error", out)


if __name__ == "__main__":
    unittest.main()
