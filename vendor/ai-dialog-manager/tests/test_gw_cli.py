"""Fixture tests for gw_cli.py (manual trim CLI). Throwaway sqlite only; never the real ZCode DB.

Run:  python -X utf8 -m unittest discover -s tests -v   (from vendor/ai-dialog-manager)
"""
import json
import os
import subprocess
import sys
import unittest
from pathlib import Path

from test_gw_bridge import Fx, SID

CLI = Path(__file__).resolve().parent.parent / "gw_cli.py"


class CliTests(unittest.TestCase):
    def setUp(self):
        self.fx = Fx()
        self.addCleanup(self.fx.close)

    def cli(self, *args):
        env = dict(os.environ, GW_ZCODE_DB=self.fx.db, GW_SIDECAR_DIR=self.fx.side, APPDATA=self.fx.dir,
                   PYTHONUTF8="1", PYTHONIOENCODING="utf-8", PYTHONDONTWRITEBYTECODE="1")
        p = subprocess.run([sys.executable, "-X", "utf8", str(CLI), *args], capture_output=True, env=env,
                           cwd=str(CLI.parent), timeout=60)
        out = p.stdout.decode("utf-8")
        return p.returncode, (json.loads(out) if out.strip() else None), p.stderr.decode("utf-8", "replace")

    def seqs(self):
        ins = self.fx.run({"cmd": "inspect", "session_id": SID})
        return [m["seq"] for m in ins["messages"]]

    def test_inspect_accepts_id_without_prefix(self):
        rc, out, err = self.cli("inspect", "unit1")
        self.assertEqual(rc, 0, err)
        self.assertEqual([m["seq"] for m in out["messages"]], [0, 1, 2, 3])

    def test_trim_is_dry_run_by_default(self):
        rc, out, err = self.cli("trim", SID, "--seq", "3")
        self.assertEqual(rc, 0, err)
        self.assertTrue(out["dry_run"])
        self.assertFalse(out["changed"])
        self.assertEqual(self.seqs(), [0, 1, 2, 3])
        self.assertEqual(self.fx.sidecars(), [])

    def test_trim_apply_then_restore_roundtrip(self):
        rc, out, err = self.cli("trim", SID, "--seq", "3", "--apply")
        self.assertEqual(rc, 0, err)
        self.assertEqual(out["deleted"], [3])
        self.assertEqual(self.seqs(), [0, 1, 2])
        self.assertEqual(len(self.fx.sidecars()), 1)
        backup = out["backup"]

        rc, out, err = self.cli("restore", SID, backup)
        self.assertEqual(rc, 0, err)
        self.assertTrue(out["dry_run"])
        self.assertEqual(self.seqs(), [0, 1, 2])

        rc, out, err = self.cli("restore", SID, backup, "--apply")
        self.assertEqual(rc, 0, err)
        self.assertEqual(self.seqs(), [0, 1, 2, 3])

    def test_unknown_seq_is_refused_with_exit_1(self):
        rc, out, err = self.cli("trim", SID, "--seq", "99", "--apply")
        self.assertEqual(rc, 1)
        self.assertEqual(out["error"], "seq_not_found")
        self.assertEqual(out["missing"], [99])
        self.assertEqual(self.seqs(), [0, 1, 2, 3])

    def test_missing_seq_argument_is_exit_2(self):
        rc, out, err = self.cli("trim", SID)
        self.assertEqual(rc, 2)
        self.assertIsNone(out)

    def test_running_session_needs_explicit_allow_running(self):
        self.fx.sql("INSERT INTO session_runtime_presence VALUES (?,?)", (SID, os.getpid()))
        rc, out, err = self.cli("trim", SID, "--seq", "3", "--apply")
        self.assertEqual(rc, 1)
        self.assertEqual(out["error"], "session_running")
        self.assertEqual(self.seqs(), [0, 1, 2, 3])
        rc, out, err = self.cli("trim", SID, "--seq", "3", "--apply", "--allow-running")
        self.assertEqual(rc, 0, err)
        self.assertEqual(self.seqs(), [0, 1, 2])


if __name__ == "__main__":
    unittest.main()
