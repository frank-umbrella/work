"""
Windows Server Backup error-log parsing (agent 0.14.58): the per-component
issues of the last job, the plain-English code helper, log selection and
the "succeeded with warnings" flag. Pure functions only; fixtures are
inline text built from real Backup_Error log excerpts.

Run from the agent folder:
    python -m unittest discover -s tests -v
"""

import os
import shutil
import sys
import tempfile
import unittest

AGENT_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if AGENT_DIR not in sys.path:
    sys.path.insert(0, AGENT_DIR)

from probes import wsb  # noqa: E402


# Component skipped, with a wrapped detailed message (real excerpt).
SKIPPED_LOG = """Application backup
Writer Id: {66841CD4-6DED-4F4B-8F17-FD23F8DDC3DE}
   Component: 8A1B2C3D-0000-4000-8000-123456789ABC
   Caption     : Online\\SQL01
   Logical Path:
   Error           : 80780175
   Error Message   : Component was skipped from volume shadow copy.

   Detailed Error  : 800423F3
   Detailed Error Message : The writer experienced a transient error.  If the backup process is retried,
the error may not reoccur.

   Component: 8A1B2C3D-0000-4000-8000-123456789ABD
   Caption     : Backup Using Saved State\\APP02
   Logical Path:
   Error           : 80780175
   Error Message   : Component was skipped from volume shadow copy.

   Detailed Error  : 800423F4
   Detailed Error Message : The writer experienced a non-transient error.  If the backup process is retried,
the error is likely to reoccur.
"""

# Hyper-V writer failure (real excerpt fields).
WRITER_FAILURE_LOG = """Writer Failures
Writer Id: {66841CD4-6DED-4F4B-8F17-FD23F8DDC3DE}
Instance Id: {B1C2D3E4-0000-4000-8000-000000000001}
Writer Name: Microsoft Hyper-V VSS Writer
   Writer State: 5
   Failure Result: 80042336
   Application Result: 80004005
   Application Message: (null)
   Component: 7F2E3D4C-0000-4000-8000-ABCDEFABCDEF
   Logical Path:
   Component Result: 800423F4
   Component Message: Could not create backup checkpoint for virtual machine 'DC01': The operation failed. (Virtual machine ID 7F2E3D4C-0000-4000-8000-ABCDEFABCDEF)
   File Spec: D:\\Hyper-V\\Virtual Hard Disks\\DC01.vhdx Recursive: 0
"""

FILE_ERROR_LOG = (
    "Error in backup of E:\\Shares\\mail\\archive.pst during read: "
    "Error [0x80070020] The process cannot access the file because it is being used by another process.\n"
)


class CodeHelperTests(unittest.TestCase):
    def test_known_codes(self):
        self.assertIn("skipped", wsb.describe_wsb_code("80780175").lower())
        self.assertIn("non-retryable", wsb.describe_wsb_code("800423F4").lower())
        self.assertIn("checkpoint", wsb.describe_wsb_code("800423F4").lower())
        self.assertIn("transient", wsb.describe_wsb_code("800423F3").lower())
        self.assertIn("timed out", wsb.describe_wsb_code("800423F2").lower())
        self.assertIn("inconsistent", wsb.describe_wsb_code("800423F0").lower())
        self.assertIn("partial", wsb.describe_wsb_code("80042336").lower())
        self.assertIn("unspecified", wsb.describe_wsb_code("80004005").lower())

    def test_code_forms(self):
        self.assertEqual(wsb.describe_wsb_code("0x800423f4"), wsb.describe_wsb_code("800423F4"))
        self.assertEqual(wsb.normalize_hresult(-2147212300), "800423F4")
        self.assertEqual(wsb.normalize_hresult(" 0x80780175 "), "80780175")
        self.assertIsNone(wsb.describe_wsb_code("12345678"))
        self.assertIsNone(wsb.describe_wsb_code(None))
        self.assertIsNone(wsb.describe_wsb_code(""))


class ParserTests(unittest.TestCase):
    def test_component_skipped_blocks(self):
        issues = wsb.parse_wsb_error_log(SKIPPED_LOG, "C:\\log\\Backup_Error-1.log", "2026-12-15T05:00:00Z")
        self.assertEqual(len(issues), 2)
        a, b = issues
        self.assertEqual(a["component"], "SQL01")
        self.assertEqual(a["error"], "80780175")
        self.assertEqual(a["errorMessage"], "Component was skipped from volume shadow copy.")
        self.assertEqual(a["detailedError"], "800423F3")
        self.assertEqual(
            a["detailedMessage"],
            "The writer experienced a transient error.  If the backup process is retried, the error may not reoccur.",
        )
        self.assertEqual(a["logFile"], "C:\\log\\Backup_Error-1.log")
        self.assertEqual(a["at"], "2026-12-15T05:00:00Z")
        self.assertEqual(b["component"], "APP02")
        self.assertEqual(b["detailedError"], "800423F4")

    def test_writer_failure_block(self):
        issues = wsb.parse_wsb_error_log(WRITER_FAILURE_LOG, "x.log", None)
        self.assertEqual(len(issues), 1)
        i = issues[0]
        self.assertEqual(i["component"], "DC01")
        self.assertEqual(i["error"], "800423F4")
        self.assertTrue(i["errorMessage"].startswith("Could not create backup checkpoint for virtual machine 'DC01'"))
        self.assertEqual(i["detailedError"], "80042336")
        self.assertIn("partial", i["detailedMessage"].lower())
        self.assertEqual(i["writer"], "Microsoft Hyper-V VSS Writer")
        self.assertEqual(i["applicationResult"], "80004005")

    def test_writer_failure_without_component(self):
        text = "Writer Name: Microsoft Hyper-V VSS Writer\n   Writer State: 5\n   Failure Result: 80042336\n   Application Result: 80004005\n   Application Message: (null)\n"
        issues = wsb.parse_wsb_error_log(text)
        self.assertEqual(len(issues), 1)
        self.assertEqual(issues[0]["component"], "Microsoft Hyper-V VSS Writer")
        self.assertEqual(issues[0]["error"], "80042336")
        self.assertEqual(issues[0]["detailedError"], "80004005")
        self.assertIn("partial", issues[0]["errorMessage"].lower())

    def test_file_error_line(self):
        issues = wsb.parse_wsb_error_log(FILE_ERROR_LOG)
        self.assertEqual(len(issues), 1)
        self.assertEqual(issues[0]["component"], "E:\\Shares\\mail\\archive.pst")
        self.assertEqual(issues[0]["error"], "80070020")
        self.assertIn("being used", issues[0]["errorMessage"])

    def test_combined_and_crlf(self):
        text = (SKIPPED_LOG + "\n" + WRITER_FAILURE_LOG + "\n" + FILE_ERROR_LOG).replace("\n", "\r\n")
        issues = wsb.parse_wsb_error_log(text)
        self.assertEqual([i["component"] for i in issues], ["SQL01", "APP02", "DC01", "E:\\Shares\\mail\\archive.pst"])

    def test_bare_excerpt_without_headers(self):
        text = (
            "Error           : 80780175\n"
            "Error Message   : Component was skipped from volume shadow copy.\n\n"
            "Detailed Error  : 800423F3\n"
            "Detailed Error Message : The writer experienced a transient error.  If the backup process is retried,\n"
            "the error may not reoccur.\n"
        )
        issues = wsb.parse_wsb_error_log(text)
        self.assertEqual(len(issues), 1)
        self.assertEqual(issues[0]["error"], "80780175")
        self.assertEqual(issues[0]["detailedError"], "800423F3")
        self.assertIsNone(issues[0]["component"])

    def test_empty_and_junk(self):
        self.assertEqual(wsb.parse_wsb_error_log(""), [])
        self.assertEqual(wsb.parse_wsb_error_log(None), [])
        self.assertEqual(wsb.parse_wsb_error_log("hello\nworld: 1\nError: 00000000\n"), [])

    def test_utf16_decode(self):
        b = SKIPPED_LOG.encode("utf-16")  # with BOM
        self.assertEqual(len(wsb.parse_wsb_error_log(wsb.decode_log_bytes(b))), 2)
        b2 = SKIPPED_LOG.encode("utf-16-le")  # no BOM
        self.assertEqual(len(wsb.parse_wsb_error_log(wsb.decode_log_bytes(b2))), 2)
        self.assertEqual(wsb.decode_log_bytes(b"abc"), "abc")


class SelectionTests(unittest.TestCase):
    def test_select_last_job_logs(self):
        start = 1_000_000.0
        entries = [
            ("Backup-01-12-2026_23-00-00.log", start + 600),
            ("Backup_Error-01-12-2026_23-00-00.log", start + 600),
            ("Backup_Error-30-11-2026_23-00-00.log", start - 86400),
            ("Backup_Error-old.log", start - 400),
            ("Backup_Error-slack.log", start - 200),
        ]
        self.assertEqual(
            wsb.select_last_job_logs(entries, start),
            ["Backup_Error-01-12-2026_23-00-00.log", "Backup_Error-slack.log"],
        )
        self.assertEqual(wsb.select_last_job_logs(entries, None), [])

    def test_parse_iso_time(self):
        self.assertEqual(wsb.parse_iso_time("1970-01-01T00:00:10Z"), 10.0)
        self.assertAlmostEqual(wsb.parse_iso_time("1970-01-01T01:00:10.1234567+01:00"), 10.123456, places=5)
        self.assertIsNone(wsb.parse_iso_time("not a date"))
        self.assertIsNone(wsb.parse_iso_time(None))

    def test_read_last_job_issues_from_folder(self):
        d = tempfile.mkdtemp()
        try:
            p_new = os.path.join(d, "Backup_Error-15-12-2026_23-00-00.log")
            p_old = os.path.join(d, "Backup_Error-01-12-2026_23-00-00.log")
            with open(p_new, "wb") as fh:
                fh.write(SKIPPED_LOG.encode("utf-16"))
            with open(p_old, "wb") as fh:
                fh.write(WRITER_FAILURE_LOG.encode("utf-16"))
            os.utime(p_new, (2_000_000_000, 2_000_000_000))
            os.utime(p_old, (1_000_000_000, 1_000_000_000))
            issues = wsb.read_last_job_issues("2033-05-18T03:00:00Z", log_dir=d)
            self.assertEqual([i["component"] for i in issues], ["SQL01", "APP02"])
            self.assertEqual(issues[0]["logFile"], p_new)
            self.assertEqual(issues[0]["at"], "2033-05-18T03:33:20Z")
            self.assertEqual(wsb.read_last_job_issues(None, log_dir=d), [])
            self.assertEqual(wsb.read_last_job_issues("2033-05-18T03:00:00Z", log_dir=os.path.join(d, "nope")), [])
        finally:
            shutil.rmtree(d, ignore_errors=True)

    def test_issue_cap(self):
        block = "   Caption     : Online\\VM{n}\n   Error           : 80780175\n   Error Message   : skipped\n"
        text = "".join(block.format(n=n) for n in range(80))
        self.assertEqual(len(wsb.parse_wsb_error_log(text)), 80)
        d = tempfile.mkdtemp()
        try:
            p = os.path.join(d, "Backup_Error-x.log")
            with open(p, "w", encoding="utf-8") as fh:
                fh.write(text)
            os.utime(p, (2_000_000_000, 2_000_000_000))
            self.assertEqual(len(wsb.read_last_job_issues("2033-05-18T03:00:00Z", log_dir=d)), wsb.LAST_JOB_ISSUES_CAP)
        finally:
            shutil.rmtree(d, ignore_errors=True)


class WarningsFlagTests(unittest.TestCase):
    def test_flag(self):
        self.assertTrue(wsb.compute_last_job_warnings("Success", [{"error": "80780175"}]))
        self.assertTrue(wsb.compute_last_job_warnings("Success", [], "Backup completed with warnings."))
        self.assertTrue(wsb.compute_last_job_warnings("Success", [], None, "some components backed up were inconsistent"))
        self.assertFalse(wsb.compute_last_job_warnings("Success", [], None, ""))
        # A failed job is a failure, not a warning.
        self.assertFalse(wsb.compute_last_job_warnings("code: -2147024894", [{"error": "80780175"}]))
        self.assertFalse(wsb.compute_last_job_warnings(None, [{"error": "80780175"}]))


if __name__ == "__main__":
    unittest.main()
