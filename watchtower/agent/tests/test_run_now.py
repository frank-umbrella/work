"""
Tray "Check now" (agent 0.14.57): the service's one-minute wait loop
(checkin.sleep_until_next_checkin) and the marker file handling
(checkin.consume_run_now_marker). No service, no network: the waits and
the clock are fakes and the marker lives in a temp folder.

Run from the agent folder:
    python -m unittest discover -s tests -v
"""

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

import checkin  # noqa: E402


import logger as _logger_mod  # noqa: E402

_log_patch = mock.patch.object(_logger_mod, "log", lambda *a, **k: None)


def setUpModule():
    # Keep test chatter out of %ProgramData%\\Watchtower\\watchtower.log.
    _log_patch.start()


def tearDownModule():
    _log_patch.stop()


class FakeTime:
    """wait(seconds) advances the clock; stop_after = number of waits
    before reporting a stop."""

    def __init__(self, stop_after=None):
        self.t = 0.0
        self.waits = []
        self.stop_after = stop_after

    def clock(self):
        return self.t

    def wait(self, seconds):
        self.waits.append(seconds)
        self.t += seconds
        return self.stop_after is not None and len(self.waits) >= self.stop_after


class SleepLoopTests(unittest.TestCase):
    def test_runs_to_schedule_with_a_tick_each_minute(self):
        ft = FakeTime()
        ticks = []
        out = checkin.sleep_until_next_checkin(
            150, ft.wait, lambda: ticks.append(ft.t), run_now=lambda: False, clock=ft.clock, tick_sec=60)
        self.assertEqual(out, "due")
        self.assertEqual(ft.waits, [60, 60, 30])
        self.assertEqual(len(ticks), 3)

    def test_stop_returns_immediately(self):
        ft = FakeTime(stop_after=1)
        ticks = []
        out = checkin.sleep_until_next_checkin(
            86400, ft.wait, lambda: ticks.append(1), run_now=lambda: True, clock=ft.clock)
        self.assertEqual(out, "stop")
        self.assertEqual(ticks, [], "no tick and no check-in after a stop")

    def test_check_now_cuts_the_daily_wait_short(self):
        ft = FakeTime()
        asks = iter([False, False, True])
        out = checkin.sleep_until_next_checkin(
            86400, ft.wait, lambda: None, run_now=lambda: next(asks), clock=ft.clock, tick_sec=60)
        self.assertEqual(out, "run_now")
        self.assertEqual(ft.t, 180, "picked up on the third one-minute tick")

    def test_tick_error_does_not_break_the_wait(self):
        ft = FakeTime()

        def bad_tick():
            raise RuntimeError("boom")
        out = checkin.sleep_until_next_checkin(
            120, ft.wait, bad_tick, run_now=lambda: False, clock=ft.clock)
        self.assertEqual(out, "due")


class MarkerTests(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp(prefix="wt-runnow-"))
        self.marker = self.tmp / ".run-now"
        checkin._run_now_seen["mtime"] = None

    def tearDown(self):
        shutil.rmtree(self.tmp, ignore_errors=True)

    def test_no_marker(self):
        self.assertFalse(checkin.consume_run_now_marker(self.marker))

    def test_marker_is_deleted_before_acting(self):
        self.marker.touch()
        self.assertTrue(checkin.consume_run_now_marker(self.marker))
        self.assertFalse(self.marker.exists())
        self.assertFalse(checkin.consume_run_now_marker(self.marker), "one click, one check-in")

    def test_undeletable_marker_acts_once_not_every_tick(self):
        self.marker.touch()
        with mock.patch.object(Path, "unlink", side_effect=PermissionError("locked")):
            self.assertTrue(checkin.consume_run_now_marker(self.marker))
            self.assertFalse(checkin.consume_run_now_marker(self.marker))
            self.assertFalse(checkin.consume_run_now_marker(self.marker))
            # Clicked again: the file is touched, so it counts once more.
            st = self.marker.stat()
            os.utime(self.marker, (st.st_atime + 5, st.st_mtime + 5))
            self.assertTrue(checkin.consume_run_now_marker(self.marker))
            self.assertFalse(checkin.consume_run_now_marker(self.marker))

    def test_default_path_matches_the_tray(self):
        self.assertEqual(checkin.RUN_NOW_MARKER.name, ".run-now")
        self.assertEqual(checkin.RUN_NOW_MARKER.parent, checkin.cfg_mod.DATA_DIR)


if __name__ == "__main__":
    unittest.main()
