"""
Dental software inventory (agent 0.14.59): catalog matching against
realistic Add/Remove Programs names, FILETIME conversion, the bounded
program-file and service checks with a fake filesystem, the merge, the
never-raise rule, the read-only rule, and the catalog copy in
watchtower/index.html staying identical to probes/software.py.

Run from the agent folder:
    python -m unittest discover -s tests -v
"""

import ast
import json
import os
import re
import sys
import types
import unittest
from unittest import mock

AGENT_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if AGENT_DIR not in sys.path:
    sys.path.insert(0, AGENT_DIR)

from probes import software  # noqa: E402

INDEX_HTML = os.path.join(os.path.dirname(AGENT_DIR), "index.html")


def pid(name, publisher=None):
    e, _ = software.match_name(name, publisher)
    return e["id"] if e else None


class CatalogShape(unittest.TestCase):
    def test_ids_unique_and_fields(self):
        ids = [e["id"] for e in software.DENTAL_CATALOG]
        self.assertEqual(len(ids), len(set(ids)))
        for e in software.DENTAL_CATALOG:
            self.assertIn(e["category"], software.CATEGORIES, e["id"])
            self.assertIn(e["platform"], ("windows", "mac"), e["id"])
            self.assertTrue(e["names"], e["id"])
            for c in e["companionOf"]:
                self.assertIn(c, ids, e["id"])
            for p in e["names"] + e["publishers"] + e["exclude"]:
                re.compile(p, re.I)
                # JavaScript-compatible subset: no inline flags, no
                # lookbehind, no named groups, no possessive tricks.
                self.assertNotRegex(p, r"\(\?[aiLmsux]|\(\?<[=!]|\(\?P<", (e["id"], p))

    def test_macpractice_is_mac_only(self):
        mp = [e for e in software.DENTAL_CATALOG if e["id"] == "macpractice"][0]
        self.assertEqual(mp["platform"], "mac")
        self.assertFalse(mp["files"])
        self.assertFalse(mp["services"])

    def test_index_html_copy_is_identical(self):
        with open(INDEX_HTML, encoding="utf-8") as f:
            html = f.read()
        m = re.search(r"/\*\s*DENTAL_CATALOG_JSON_START\s*\*/(.*?)/\*\s*DENTAL_CATALOG_JSON_END\s*\*/", html, re.S)
        self.assertIsNotNone(m, "catalog markers missing from index.html")
        self.assertEqual(json.loads(m.group(1)), software.DENTAL_CATALOG,
                         "index.html DENTAL_CATALOG differs from probes/software.py; copy it across")


class Matching(unittest.TestCase):
    POSITIVE = [
        ("Dentrix", None, "dentrix"),
        ("Dentrix G7", "Henry Schein One", "dentrix"),
        ("Dentrix Treatment Planner", None, "dentrix"),
        ("Dentrix Enterprise 11.0.2", None, "dentrix-enterprise"),
        ("Dentrix Ascend Imaging Bridge", None, "dentrix-ascend"),
        ("Dentrix Image", None, "dentrix-image"),
        ("Dentrix Imaging Center", None, "dentrix-image"),
        ("eSync", "Henry Schein Practice Solutions", "dentrix-eservices"),
        ("Easy Dental", None, "easy-dental"),
        ("Eaglesoft", "Patterson Dental", "eaglesoft"),
        ("Patterson Eaglesoft 24.20", None, "eaglesoft"),
        ("Patterson Imaging", None, "patterson-imaging"),
        ("CS 3D Imaging Software", None, "cs-3d-imaging"),
        ("CS 3D Imaging v3.10.13", None, "cs-3d-imaging"),
        ("CS Imaging Software 8", None, "cs-imaging"),
        ("CS Imaging 8", None, "cs-imaging"),
        ("Carestream Dental Imaging Software", None, "cs-imaging"),
        ("CS OMS Imaging", None, "cs-oms-imaging"),
        ("CS OrthoTrac", None, "cs-orthotrac"),
        ("OrthoTrac", None, "cs-orthotrac"),
        ("CS SoftDent Software", None, "cs-softdent"),
        ("PracticeWorks", None, "cs-practiceworks"),
        ("CS WinOMS", None, "cs-winoms"),
        ("CS R4", None, "cs-r4"),
        ("KODAK Dental Imaging Software", None, "kodak-dental-imaging"),
        ("CS RVG 6200 Driver", None, "cs-rvg-driver"),
        ("DTX Studio Clinic", None, "dtx-studio-clinic"),
        ("DTX Studio\u2122 Clinic", None, "dtx-studio-clinic"),
        ("DTX Studio Implant", None, "dtx-studio-implant"),
        ("DTX Studio Core", None, "dtx-studio-core"),
        ("DTX Studio Go Connector", None, "dtx-studio"),
        ("DEXIS 10", None, "dexis"),
        ("DEXIS 9.0.6", None, "dexis"),
        ("DEXIS Imaging Suite", None, "dexis-imaging-suite"),
        ("DEXIS IS ScanFlow", None, "dexis-scanflow"),
        ("DEXIS Titanium Driver", None, "dexis-sensor-driver"),
        ("SIDEXIS 4", None, "sidexis"),
        ("Sidexis XG", None, "sidexis"),
        ("CDR DICOM for Windows", None, "schick-cdr"),
        ("Schick 33", None, "schick-cdr"),
        ("Schick USB Driver", None, "schick-sensor-driver"),
        ("CEREC SW 5", None, "cerec"),
        ("Planmeca Romexis", None, "planmeca-romexis"),
        ("Romexis 6.4.2", None, "planmeca-romexis"),
        ("VixWin Platinum", None, "gendex-vixwin"),
        ("Gendex GXS-700 Driver", None, "gendex-sensor-driver"),
        ("KaVo Integrated Desktop", None, "kavo-imaging"),
        ("XrayVision", None, "apteryx-xrayvision"),
        ("XDR Imaging", None, "xdr"),
        ("TigerView", None, "tigerview"),
        ("EzDent-i", None, "vatech-ezdent"),
        ("Ez3D-i", None, "vatech-ez3d"),
        ("i-CAT Vision", None, "icat-vision"),
        ("InVivoDental 6", None, "anatomage-invivo"),
        ("Dolphin Imaging 11.95", None, "dolphin-imaging"),
        ("Dolphin Management", None, "dolphin-management"),
        ("Ortho2 Edge", None, "ortho2-edge"),
        ("ViewPoint", "Ortho2", "ortho2-viewpoint"),
        ("Open Dental", None, "open-dental"),
        ("Practice-Web", None, "practice-web"),
        ("DentiMax", None, "dentimax"),
        ("ABELDent", None, "abeldent"),
        ("ClearDent", None, "cleardent"),
        ("Maxident", None, "maxident"),
        ("Tracker Dental", None, "tracker"),
        ("MOGO", None, "mogo"),
        ("3Shape Unite", None, "3shape"),
        ("3Shape TRIOS", None, "3shape"),
        ("iTero Element", None, "itero"),
        ("Medit Link", None, "medit-link"),
        ("exocad DentalCAD", None, "exocad"),
        ("Weave", "Weave Communications", "weave"),
        ("Lighthouse 360 Agent", None, "lighthouse-360"),
        ("RevenueWell Sync", None, "revenuewell"),
        ("Solutionreach Sync", None, "solutionreach"),
        ("YAPI", None, "yapi"),
        ("Dental Intelligence Sync", None, "dental-intelligence"),
        ("Vyne Trellis", None, "vyne-tesia"),
        ("Tesia", None, "vyne-tesia"),
        ("SQL Anywhere 17", "SAP", "sql-anywhere"),
    ]
    NEGATIVE = [
        ("Dental", None), ("Dental Software", None), ("Dental Lab Manager", None), ("Dental Office Suite", None),
        ("Microsoft Edge", "Microsoft Corporation"), ("Cortex XDR 8.1", "Palo Alto Networks"), ("XDR Agent", None),
        ("PDF-XChange Editor", "Tracker Software Products (Canada) Ltd."), ("Tracker Software Updater", None),
        ("Weave", "Some Other Company"), ("ViewPoint", "GE Healthcare"), ("eSync", "Unrelated Sync Co"),
        ("Kodak EasyShare", None), ("Carestream Health Vue PACS", None), ("Sirona", None), ("Schick", None),
        ("Lighthouse Studio", None), ("Meditation Timer", None), ("TRIOSoft Backup", None),
        ("Imaging Edge", "Sony"), ("Practice Fusion", None), ("Google Chrome", "Google LLC"), ("", None), (None, None),
    ]

    def test_positive(self):
        for name, pub, want in self.POSITIVE:
            self.assertEqual(pid(name, pub), want, name)

    def test_negative(self):
        for name, pub in self.NEGATIVE:
            self.assertIsNone(pid(name, pub), name)

    def test_specific_beats_general(self):
        self.assertNotEqual(pid("Dentrix Ascend Imaging Bridge"), "dentrix")
        self.assertNotEqual(pid("CS 3D Imaging Software"), "cs-imaging")


class Filetime(unittest.TestCase):
    def test_epoch(self):
        self.assertEqual(software.filetime_to_iso(116444736000000000), "1970-01-01T00:00:00Z")

    def test_known_date(self):
        # 2026-12-16 12:00:00 UTC
        ft = (1797422400 + 11644473600) * 10_000_000
        self.assertEqual(software.filetime_to_iso(ft), "2026-12-16T12:00:00Z")

    def test_bad_values(self):
        for v in (None, 0, -5, True, "abc", 10 ** 30, object()):
            self.assertIsNone(software.filetime_to_iso(v), repr(v))


class FakeStat:
    def __init__(self, mtime):
        self.st_mtime = mtime


ENV = {"ProgramFiles": r"C:\Program Files", "ProgramFiles(x86)": r"C:\Program Files (x86)", "SystemDrive": "C:"}


class FileDetection(unittest.TestCase):
    def test_finds_fixed_paths_and_reads_version(self):
        present = {r"C:\Program Files (x86)\Open Dental\OpenDental.exe", r"C:\DEXIS\Dexis.exe"}
        asked = []

        def isfile(p):
            asked.append(p)
            return p in present

        rows = software.dental_from_files(env=ENV, isfile=isfile, stat=lambda p: FakeStat(1797422400),
                                          version_of=lambda p: "24.3.1.0")
        got = {r["id"]: r for r in rows}
        self.assertEqual(set(got), {"open-dental", "dexis"})
        self.assertEqual(got["open-dental"]["source"], "file")
        self.assertEqual(got["open-dental"]["version"], "24.3.1.0")
        self.assertEqual(got["open-dental"]["modifiedAt"], "2026-12-16T12:00:00Z")
        self.assertIsNone(got["open-dental"]["installDate"])
        # Bounded: only the catalog's fixed paths are ever checked.
        fixed = sum(len(e["files"]) for e in software.DENTAL_CATALOG)
        self.assertLessEqual(len(asked), fixed)
        for p in asked:
            self.assertTrue(p.lower().endswith(".exe"), p)

    def test_no_walks_or_listing(self):
        boom = mock.Mock(side_effect=AssertionError("directory listing is not allowed"))
        with mock.patch.object(os, "walk", boom), mock.patch.object(os, "listdir", boom), mock.patch.object(os, "scandir", boom):
            software.dental_from_files(env=ENV, isfile=lambda p: False)
            software.dental_from_services(env=ENV, image_path=lambda n: None)

    def test_budget_stops_early(self):
        t = {"now": 0.0}

        def isfile(p):
            t["now"] += 1.0
            return False

        asked = []
        software.dental_from_files(env=ENV, isfile=lambda p: (asked.append(p), isfile(p))[1],
                                   clock=lambda: t["now"], deadline=2.5)
        self.assertLessEqual(len(asked), 3)

    def test_errors_never_raise(self):
        def isfile(p):
            raise PermissionError("denied")
        self.assertEqual(software.dental_from_files(env=ENV, isfile=isfile), [])
        rows = software.dental_from_files(env=ENV, isfile=lambda p: p.endswith("OpenDental.exe"),
                                          stat=mock.Mock(side_effect=OSError("gone")), version_of=lambda p: None)
        self.assertEqual(rows[0]["modifiedAt"], None)


class ServiceDetection(unittest.TestCase):
    def test_service_found(self):
        rows = software.dental_from_services(
            env=ENV, image_path=lambda n: r'"C:\Program Files (x86)\Open Dental\OpenDentalService.exe" -run' if n == "OpenDentalService" else None,
            isfile=lambda p: True, stat=lambda p: FakeStat(1797422400), version_of=lambda p: "24.3.1.0")
        self.assertEqual(len(rows), 1)
        r = rows[0]
        self.assertEqual((r["id"], r["source"], r["name"]), ("open-dental", "service", "OpenDentalService"))
        self.assertEqual(r["path"], r"C:\Program Files (x86)\Open Dental\OpenDentalService.exe")

    def test_image_path_parsing(self):
        f = software._exe_from_image_path
        self.assertEqual(f(r"%SystemDrive%\X\svc.exe /k", ENV), r"C:\X\svc.exe")
        self.assertEqual(f(r'"C:\A B\c.exe" arg', ENV), r"C:\A B\c.exe")
        self.assertIsNone(f("", ENV))


class Merge(unittest.TestCase):
    INSTALLED = [
        {"name": "Dentrix", "version": "23.4.2.0", "publisher": "Henry Schein One", "installDate": "20240611",
         "modifiedAt": "2026-11-02T14:20:00Z", "installLocation": None},
        {"name": "Dentrix Treatment Planner", "version": "1.0", "publisher": "Henry Schein One", "installDate": "20220101"},
        {"name": "SQL Anywhere 17", "version": "17.0.10", "publisher": "SAP"},
        {"name": "Google Chrome", "version": "131.0", "publisher": "Google LLC"},
        None, 5, {"publisher": "no name"},
    ]

    def test_merge_and_companion(self):
        files = lambda **k: [software._row(software.DENTAL_CATALOG[[e["id"] for e in software.DENTAL_CATALOG].index("dentrix")],
                                           "file", r"C:\Program Files (x86)\Dentrix\Dentrix.exe", "23.4.2.0", None,
                                           "2026-11-02T14:21:00Z", r"C:\Program Files (x86)\Dentrix\Dentrix.exe")]
        rows = software.detect_dental(self.INSTALLED, env=ENV, files_fn=files, services_fn=lambda **k: [])
        ids = [r["id"] for r in rows]
        self.assertEqual(ids, ["dentrix"])  # SQL Anywhere dropped: no Eaglesoft here
        d = rows[0]
        self.assertEqual(d["source"], "registry")
        self.assertEqual(d["name"], "Dentrix")  # main entry beats the component
        self.assertEqual(d["installDate"], "20240611")
        self.assertEqual(d["path"], r"C:\Program Files (x86)\Dentrix\Dentrix.exe")  # filled from the file

    def test_companion_kept_with_parent(self):
        rows = software.detect_dental(self.INSTALLED + [{"name": "Eaglesoft", "version": "24.20", "publisher": "Patterson"}],
                                      env=ENV, files_fn=lambda **k: [], services_fn=lambda **k: [])
        self.assertIn("sql-anywhere", [r["id"] for r in rows])

    def test_never_raises(self):
        bad = mock.Mock(side_effect=RuntimeError("boom"))
        self.assertEqual(software.detect_dental("not a list", env=ENV, files_fn=bad, services_fn=bad), [])
        self.assertEqual(software.detect_dental(None, env=ENV, files_fn=bad, services_fn=bad), [])

    def test_row_fields(self):
        rows = software.detect_dental([{"name": "Open Dental", "version": "24.3"}], env=ENV,
                                      files_fn=lambda **k: [], services_fn=lambda **k: [])
        self.assertEqual(set(rows[0]), {"id", "product", "vendor", "category", "source", "name", "version",
                                         "installDate", "modifiedAt", "path"})


@unittest.skipUnless(sys.platform == "win32", "Windows registry")
class LiveProbe(unittest.TestCase):
    def test_collect_on_this_pc(self):
        out = software.collect()
        self.assertNotIn("_error", out)
        self.assertIsInstance(out["dental"], list)
        if out["installed"]:
            self.assertIn("modifiedAt", out["installed"][0])
            self.assertIn("installLocation", out["installed"][0])
            withdate = [i for i in out["installed"] if i["modifiedAt"]]
            self.assertTrue(withdate)
            self.assertRegex(withdate[0]["modifiedAt"], r"^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$")


class ReadOnlyRule(unittest.TestCase):
    """The software probe only reads. Docstrings are prose and skipped;
    every other string literal and every identifier is checked."""

    BAD = re.compile(r"SetValue|CreateKey|DeleteKey|DeleteValue|SaveKey|ConnectRegistry|"
                     r"\bremove\b|\bunlink\b|rmdir|rmtree|shutil|subprocess|Popen|os\.system|"
                     r"\bwalk\b|listdir|scandir|\bglob\b|StartService|ControlService|ChangeServiceConfig|"
                     r"KEY_WRITE|KEY_SET_VALUE|KEY_ALL_ACCESS", re.I)

    def test_probe_source(self):
        path = os.path.join(AGENT_DIR, "probes", "software.py")
        with open(path, encoding="utf-8") as f:
            tree = ast.parse(f.read())
        doc_nodes = set()
        for node in ast.walk(tree):
            if isinstance(node, (ast.Module, ast.FunctionDef, ast.ClassDef)):
                body = getattr(node, "body", [])
                if body and isinstance(body[0], ast.Expr) and isinstance(getattr(body[0], "value", None), ast.Constant):
                    doc_nodes.add(id(body[0].value))
        for node in ast.walk(tree):
            s = None
            if isinstance(node, ast.Constant) and isinstance(node.value, str) and id(node) not in doc_nodes:
                s = node.value
            elif isinstance(node, ast.Name):
                s = node.id
            elif isinstance(node, ast.Attribute):
                s = node.attr
            if s is not None:
                self.assertIsNone(self.BAD.search(s), "software.py: forbidden text %r" % s)


if __name__ == "__main__":
    unittest.main()
