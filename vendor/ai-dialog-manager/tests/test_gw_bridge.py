"""Fixture tests for gw_bridge.py. Uses a throwaway sqlite file shaped like ZCode's schema (WAL mode);
never touches the real ZCode database or %APPDATA%.

Run:  python -X utf8 -m unittest discover -s tests -v   (from vendor/ai-dialog-manager)
"""
import json
import os
import shutil
import sqlite3
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

BRIDGE = Path(__file__).resolve().parent.parent / "gw_bridge.py"
SID = "sess_unit1"
OTHER = "sess_other9"

SCHEMA = """
CREATE TABLE session (id text primary key, project_id text not null default 'p',
  title text not null default 't', time_created integer not null default 1,
  time_updated integer not null default 1, time_deleted integer);
CREATE TABLE message (id text primary key, session_id text not null, time_created integer not null,
  time_updated integer not null, data text not null, sequence integer);
CREATE TABLE part (id text primary key, message_id text not null, session_id text not null,
  time_created integer not null, time_updated integer not null, data text not null, sequence integer);
CREATE TABLE session_purge (session_id TEXT, root_id TEXT, state TEXT);
CREATE TABLE session_runtime_presence (session_id TEXT, process_id INTEGER);
CREATE INDEX part_session_idx ON part(session_id);
"""


def _dead_pid():
    p = subprocess.Popen([sys.executable, "-c", "pass"])
    p.wait()
    return p.pid


class Fx:
    def __init__(self):
        self.dir = tempfile.mkdtemp(prefix="gwb-")
        self.db = os.path.join(self.dir, "db.sqlite")
        self.side = os.path.join(self.dir, "side")
        con = sqlite3.connect(self.db)
        con.execute("PRAGMA journal_mode=wal")
        con.executescript(SCHEMA)
        con.execute("INSERT INTO session (id) VALUES (?)", (SID,))
        con.execute("INSERT INTO session (id) VALUES (?)", (OTHER,))
        rows = [(0, "assistant", "system hello"), (1, "user", "first question"),
                (2, "assistant", "first answer"), (3, "user", "second question")]
        for seq, role, text in rows:
            mid = "msg_%d" % seq
            con.execute("INSERT INTO message VALUES (?,?,?,?,?,?)",
                        (mid, SID, 1, 1, json.dumps({"role": role}), seq))
            con.execute("INSERT INTO part VALUES (?,?,?,?,?,?,?)",
                        ("part_%d" % seq, mid, SID, 1, 1, json.dumps({"type": "text", "text": text}), seq))
        con.execute("INSERT INTO part VALUES (?,?,?,?,?,?,?)",
                    ("part_tool", "msg_2", SID, 1, 1, json.dumps({"type": "tool", "text": "IGNORED"}), 10))
        con.execute("INSERT INTO message VALUES (?,?,?,?,?,?)",
                    ("msg_o", OTHER, 1, 1, json.dumps({"role": "user"}), 0))
        con.execute("INSERT INTO part VALUES (?,?,?,?,?,?,?)",
                    ("part_o", "msg_o", OTHER, 1, 1, json.dumps({"type": "text", "text": "other"}), 1000))
        con.commit()
        con.close()

    def sql(self, q, args=()):
        con = sqlite3.connect(self.db)
        try:
            rows = con.execute(q, args).fetchall()
            con.commit()
            return rows
        finally:
            con.close()

    def run(self, req):
        env = dict(os.environ, GW_ZCODE_DB=self.db, GW_SIDECAR_DIR=self.side, APPDATA=self.dir,
                   PYTHONUTF8="1", PYTHONIOENCODING="utf-8", PYTHONDONTWRITEBYTECODE="1")
        p = subprocess.run([sys.executable, "-X", "utf8", str(BRIDGE)], input=json.dumps(req).encode(),
                           capture_output=True, env=env, cwd=str(BRIDGE.parent), timeout=60)
        assert p.returncode == 0, p.stderr.decode("utf-8", "replace")
        return json.loads(p.stdout.decode("utf-8"))

    def expect(self, seqs):
        ins = self.run({"cmd": "inspect", "session_id": SID})
        return {str(m["seq"]): m["sha256"] for m in ins["messages"] if m["seq"] in seqs}

    def sidecars(self):
        return sorted(Path(self.side).rglob("*.json")) if Path(self.side).exists() else []

    def close(self):
        shutil.rmtree(self.dir, ignore_errors=True)


class BridgeTests(unittest.TestCase):
    def setUp(self):
        self.fx = Fx()
        self.addCleanup(self.fx.close)

    def test_inspect_and_tail(self):
        r = self.fx.run({"cmd": "inspect", "session_id": SID})
        self.assertTrue(r["ok"], r)
        self.assertEqual([m["seq"] for m in r["messages"]], [0, 1, 2, 3])
        self.assertEqual(r["total"], 4)
        self.assertFalse(r["truncated"])
        self.assertFalse(r["running"])
        self.assertFalse(r["purging"])
        self.assertEqual(r["messages"][2]["preview"], "first answer")  # tool part ignored
        # only the assistant message that carries a tool block is flagged
        self.assertEqual([m["has_tool"] for m in r["messages"]], [False, False, True, False])
        # bare id (without sess_ prefix) is normalised
        self.assertTrue(self.fx.run({"cmd": "inspect", "session_id": "unit1"})["ok"])
        t = self.fx.run({"cmd": "inspect", "session_id": SID, "tail": 2})
        self.assertEqual([m["seq"] for m in t["messages"]], [2, 3])
        self.assertTrue(t["truncated"])
        self.assertEqual(t["total"], 4)

    def test_input_validation(self):
        f = self.fx
        self.assertEqual(f.run({"cmd": "inspect", "session_id": "../../x"})["error"], "invalid_session_id")
        self.assertEqual(f.run({"cmd": "inspect", "session_id": SID, "tail": 0})["error"], "invalid_tail")
        self.assertEqual(f.run({"cmd": "inspect", "session_id": "nope"})["error"], "session_not_found")
        self.assertEqual(f.run({"cmd": "trimm"})["error"], "unknown_cmd")
        base = {"cmd": "trim", "session_id": SID}
        self.assertEqual(f.run(dict(base, seqs=[1, "2"]))["error"], "invalid_seqs")
        self.assertEqual(f.run(dict(base, seqs=[1.0]))["error"], "invalid_seqs")
        self.assertEqual(f.run(dict(base, seqs=[True]))["error"], "invalid_seqs")
        self.assertEqual(f.run(dict(base, seqs=[]))["error"], "no_seqs")
        self.assertEqual(f.run(dict(base, seqs=list(range(9))))["error"], "too_many")
        r = f.run(dict(base, seqs=[1, 3]))
        self.assertEqual((r["error"], r["missing"]), ("expect_required", [1, 3]))
        self.assertEqual(len(f.sql("SELECT id FROM message WHERE session_id=?", (SID,))), 4)

    def test_dry_run_is_read_only(self):
        before = self.fx.sql("SELECT id, data FROM message ORDER BY id")
        r = self.fx.run({"cmd": "trim", "session_id": SID, "seqs": [1, 3], "dry_run": True, "append": "x"})
        self.assertTrue(r["ok"], r)
        self.assertTrue(r["dry_run"])
        self.assertFalse(r["changed"])
        self.assertEqual(r["deleted"], [])
        self.assertEqual(self.fx.sql("SELECT id, data FROM message ORDER BY id"), before)
        self.assertEqual(self.fx.sidecars(), [])
        # dry run still validates the target rows
        miss = self.fx.run({"cmd": "trim", "session_id": SID, "seqs": [42], "dry_run": True})
        self.assertEqual(miss["error"], "seq_not_found")

    def test_trim_append_and_restore_roundtrip(self):
        f = self.fx
        exp = f.expect([1, 3])
        original = f.run({"cmd": "inspect", "session_id": SID})["messages"]
        r = f.run({"cmd": "trim", "session_id": SID, "seqs": [1, 3], "expect": exp, "append": "clean resend"})
        self.assertTrue(r["ok"], r)
        self.assertEqual(r["deleted"], [1, 3])
        self.assertTrue(r["appended"])
        self.assertEqual(len(f.sidecars()), 1)
        self.assertEqual(f.sql("SELECT count(*) FROM part WHERE message_id IN ('msg_1','msg_3')")[0][0], 0)
        # appended part sequence is scoped to this session (other session has a part at 1000)
        seqs = f.sql("SELECT p.sequence FROM part p JOIN message m ON m.id=p.message_id "
                     "WHERE p.session_id=? AND p.data LIKE '%clean resend%'", (SID,))
        self.assertEqual(len(seqs), 1)
        self.assertLess(seqs[0][0], 100)
        self.assertEqual(f.sql("SELECT count(*) FROM message WHERE session_id=?", (OTHER,))[0][0], 1)
        # restore: first remove the appended message so seq slot 3 is free again
        f.sql("DELETE FROM part WHERE data LIKE '%clean resend%'")
        f.sql("DELETE FROM message WHERE session_id=? AND sequence=3", (SID,))
        dry = f.run({"cmd": "restore", "session_id": SID, "backup": r["backup"], "dry_run": True})
        self.assertTrue(dry["ok"], dry)
        self.assertEqual(f.sql("SELECT count(*) FROM message WHERE id IN ('msg_1','msg_3')")[0][0], 0)
        rest = f.run({"cmd": "restore", "session_id": SID, "backup": r["backup"]})
        self.assertTrue(rest["ok"], rest)
        self.assertEqual(sorted(rest["restored"]), [1, 3])
        after = f.run({"cmd": "inspect", "session_id": SID})["messages"]
        self.assertEqual([(m["seq"], m["sha256"]) for m in after if m["seq"] in (1, 3)],
                         [(m["seq"], m["sha256"]) for m in original if m["seq"] in (1, 3)])
        # restoring twice conflicts instead of duplicating
        again = f.run({"cmd": "restore", "session_id": SID, "backup": r["backup"]})
        self.assertEqual(again["error"], "conflict")

    def test_restore_rejects_foreign_paths(self):
        f = self.fx
        outside = os.path.join(f.dir, "evil.json")
        Path(outside).write_text(json.dumps({"version": 2, "session_id": SID, "messages": []}))
        r = f.run({"cmd": "restore", "session_id": SID, "backup": outside})
        self.assertEqual(r["error"], "backup_not_found")

    def test_external_change_on_message_and_on_part(self):
        f = self.fx
        exp = f.expect([1])
        f.sql("UPDATE part SET data=? WHERE id='part_1'", (json.dumps({"type": "text", "text": "edited"}),))
        r = f.run({"cmd": "trim", "session_id": SID, "seqs": [1], "expect": exp})
        self.assertEqual((r["ok"], r["error"]), (False, "external_change"))
        exp2 = f.expect([3])
        f.sql("UPDATE message SET data=? WHERE id='msg_3'", (json.dumps({"role": "user", "x": 1}),))
        r2 = f.run({"cmd": "trim", "session_id": SID, "seqs": [3], "expect": exp2})
        self.assertEqual(r2["error"], "external_change")
        self.assertEqual(f.sql("SELECT count(*) FROM message WHERE session_id=?", (SID,))[0][0], 4)
        self.assertEqual(f.sidecars(), [])

    def test_running_session_needs_explicit_allow(self):
        f = self.fx
        f.sql("INSERT INTO session_runtime_presence VALUES (?,?)", (SID, os.getpid()))
        self.assertTrue(f.run({"cmd": "inspect", "session_id": SID})["running"])
        exp = f.expect([3])
        refused = f.run({"cmd": "trim", "session_id": SID, "seqs": [3], "expect": exp})
        self.assertEqual(refused["error"], "session_running")
        self.assertEqual(f.sql("SELECT count(*) FROM message WHERE id='msg_3'")[0][0], 1)
        # preview is allowed on a running session
        self.assertTrue(f.run({"cmd": "trim", "session_id": SID, "seqs": [3], "dry_run": True})["ok"])
        ok = f.run({"cmd": "trim", "session_id": SID, "seqs": [3], "expect": exp, "allow_running": True})
        self.assertTrue(ok["ok"], ok)
        self.assertTrue(ok["running"])
        self.assertEqual(ok["deleted"], [3])

    def test_dead_process_presence_is_not_running(self):
        f = self.fx
        f.sql("INSERT INTO session_runtime_presence VALUES (?,?)", (SID, _dead_pid()))
        self.assertFalse(f.run({"cmd": "inspect", "session_id": SID})["running"])
        r = f.run({"cmd": "trim", "session_id": SID, "seqs": [3], "expect": f.expect([3])})
        self.assertTrue(r["ok"], r)

    def test_purging_session_is_refused(self):
        f = self.fx
        f.sql("INSERT INTO session_purge VALUES (?,?,?)", (SID, SID, "deleting"))
        self.assertTrue(f.run({"cmd": "inspect", "session_id": SID})["purging"])
        r = f.run({"cmd": "trim", "session_id": SID, "seqs": [3], "expect": f.expect([3]),
                   "allow_running": True})
        self.assertEqual(r["error"], "session_purging")
        self.assertEqual(f.sql("SELECT count(*) FROM message WHERE id='msg_3'")[0][0], 1)

    def test_failed_transaction_rolls_back_and_removes_sidecar(self):
        f = self.fx
        exp = f.expect([1])
        f.sql("CREATE TRIGGER boom BEFORE DELETE ON message BEGIN SELECT RAISE(ABORT, 'boom'); END")
        r = f.run({"cmd": "trim", "session_id": SID, "seqs": [1], "expect": exp})
        self.assertFalse(r["ok"])
        self.assertEqual(r["error"], "sqlite_error")
        self.assertEqual(f.sql("SELECT count(*) FROM part WHERE message_id='msg_1'")[0][0], 1)
        self.assertEqual(f.sql("SELECT count(*) FROM message WHERE id='msg_1'")[0][0], 1)
        self.assertEqual(f.sidecars(), [], "a backup for a trim that never committed must not linger")

    def test_deleted_session_is_not_found(self):
        f = self.fx
        f.sql("UPDATE session SET time_deleted=5 WHERE id=?", (SID,))
        self.assertEqual(f.run({"cmd": "inspect", "session_id": SID})["error"], "session_not_found")

    def test_stdout_is_a_single_json_object_even_when_input_is_garbage(self):
        env = dict(os.environ, GW_ZCODE_DB=self.fx.db, GW_SIDECAR_DIR=self.fx.side, APPDATA=self.fx.dir,
                   PYTHONUTF8="1", PYTHONDONTWRITEBYTECODE="1")
        p = subprocess.run([sys.executable, "-X", "utf8", str(BRIDGE)], input=b"\xff\xfe not utf8",
                           capture_output=True, env=env, cwd=str(BRIDGE.parent), timeout=60)
        out = json.loads(p.stdout.decode("utf-8"))
        self.assertEqual(out["error"], "bad_request")


if __name__ == "__main__":
    unittest.main()
