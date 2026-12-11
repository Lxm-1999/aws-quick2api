import assert from "node:assert/strict";
import { describe, it } from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import {
  inspectZCodeSession,
  normalizeZCodeSessionId,
  trimZCodeSession,
  isAutoTrimEnabled,
  isSessionHygieneEnabled,
  autoTrimFilteredSession,
} from "../src/core/zcode-session-hygiene.js";

/** Build a tiny ZCode-shaped sqlite fixture; NEVER touch the real 9 GB ~/.zcode/cli/db/db.sqlite. */
function fixture(): { db: string; dir: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "zcode-hygiene-"));
  const db = path.join(dir, "db.sqlite");
  const schema = `
    CREATE TABLE session (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, workspace_id TEXT, parent_id TEXT,
      slug TEXT NOT NULL, directory TEXT NOT NULL, path TEXT, title TEXT NOT NULL, version TEXT NOT NULL,
      task_type TEXT DEFAULT 'interactive', title_source TEXT DEFAULT 'first_input', owner_project_path TEXT,
      time_created INTEGER, time_updated INTEGER, time_archived INTEGER, time_deleted INTEGER);
    CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, time_created INTEGER,
      time_updated INTEGER, data TEXT NOT NULL, sequence INTEGER);
    CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT NOT NULL, session_id TEXT NOT NULL,
      time_created INTEGER, time_updated INTEGER, data TEXT NOT NULL, sequence INTEGER);`;
  const script = `
import sqlite3, json, sys
db, sid = sys.argv[1], sys.argv[2]
con = sqlite3.connect(db); con.executescript(${JSON.stringify(schema)})
con.execute("INSERT INTO session (id,project_id,slug,directory,title,version,time_created,time_updated) VALUES (?,?,?,?,?,?,?,?)",
            (sid,"p","s","D:\\\\t","t","0.1",1,1))
for i,(role,txt) in enumerate([("system","sys"),("user","trigger long context"),("assistant","answer"),("user","follow up")]):
    mid=f"msg_{i}"
    con.execute("INSERT INTO message (id,session_id,time_created,time_updated,data,sequence) VALUES (?,?,?,?,?,?)",
                (mid,sid,1,1,json.dumps({"role":role}),i))
    con.execute("INSERT INTO part (id,message_id,session_id,time_created,time_updated,data,sequence) VALUES (?,?,?,?,?,?,?)",
                (f"part_{i}",mid,sid,1,1,json.dumps({"type":"text","text":txt}),i))
con.commit(); con.close()`;
  const py = spawnSync(process.platform === "win32" ? "python" : "python3", ["-X", "utf8", "-c", script, db, "sess_unit1"], {
    encoding: "utf8",
  });
  assert.equal(py.status, 0, `fixture setup failed: ${py.stderr}`);
  return { db, dir };
}

function withDb<T>(db: string, fn: () => Promise<T>): Promise<T> {
  const prev = process.env.GW_ZCODE_DB;
  const prevSide = process.env.GW_SIDECAR_DIR;
  process.env.GW_ZCODE_DB = db;
  // Keep the sidecar backups inside the fixture directory, never in the real %APPDATA%.
  process.env.GW_SIDECAR_DIR = path.join(path.dirname(db), "sidecar");
  return fn().finally(() => {
    if (prev === undefined) delete process.env.GW_ZCODE_DB;
    else process.env.GW_ZCODE_DB = prev;
    if (prevSide === undefined) delete process.env.GW_SIDECAR_DIR;
    else process.env.GW_SIDECAR_DIR = prevSide;
  });
}

describe("zcode-session-hygiene (vendored ai-dialog-manager bridge)", () => {
  it("normalizes session ids from the x-session-id header", () => {
    assert.equal(normalizeZCodeSessionId("e103f821-aaaa"), "sess_e103f821-aaaa");
    assert.equal(normalizeZCodeSessionId("sess_e103f821-aaaa"), "sess_e103f821-aaaa");
    assert.equal(normalizeZCodeSessionId("  "), "");
  });

  it("defaults: hygiene on, auto-trim on (explicit false required to disable)", () => {
    const prevA = process.env.ZCODE_SESSION_HYGIENE_ENABLED;
    const prevB = process.env.ZCODE_AUTO_TRIM_ON_FILTER;
    delete process.env.ZCODE_SESSION_HYGIENE_ENABLED;
    delete process.env.ZCODE_AUTO_TRIM_ON_FILTER;
    try {
      assert.equal(isSessionHygieneEnabled(), true);
      assert.equal(isAutoTrimEnabled(), true);
    } finally {
      if (prevA === undefined) delete process.env.ZCODE_SESSION_HYGIENE_ENABLED;
      else process.env.ZCODE_SESSION_HYGIENE_ENABLED = prevA;
      if (prevB === undefined) delete process.env.ZCODE_AUTO_TRIM_ON_FILTER;
      else process.env.ZCODE_AUTO_TRIM_ON_FILTER = prevB;
    }
  });

  it("inspect lists messages with hashes; trim deletes targeted rows and appends a fresh message", async () => {
    const { db, dir } = fixture();
    try {
      await withDb(db, async () => {
        const ins = await inspectZCodeSession("sess_unit1");
        assert.equal(ins.ok, true);
        assert.equal(ins.messages?.length, 4);
        const userSeqs = (ins.messages ?? []).filter((m) => m.role === "user").map((m) => m.seq);
        assert.deepEqual(userSeqs, [1, 3]);

        // dry run must not change anything
        const dry = await trimZCodeSession({ sessionId: "sess_unit1", seqs: userSeqs, dryRun: true });
        assert.equal(dry.ok, true);
        assert.equal(dry.changed, false);
        assert.equal((await inspectZCodeSession("sess_unit1")).messages?.length, 4);

        const expect = Object.fromEntries(
          (ins.messages ?? []).filter((m) => userSeqs.includes(m.seq)).map((m) => [String(m.seq), m.sha256]),
        );
        const real = await trimZCodeSession({
          sessionId: "sess_unit1",
          seqs: userSeqs,
          expect,
          append: "a clean re-send",
        });
        assert.equal(real.ok, true, JSON.stringify(real));
        assert.deepEqual(real.deleted, [1, 3]);
        assert.equal(real.appended, true);
        assert.ok(real.backup, "lightweight sidecar backup path expected");

        const after = await inspectZCodeSession("sess_unit1");
        assert.equal(after.messages?.length, 3);
        assert.ok((after.messages ?? []).some((m) => m.preview === "a clean re-send"));
        // Sidecar is small: no full 9 GB database copy.
        const backupBytes = fs.statSync(real.backup!).size;
        assert.ok(backupBytes < 100_000, `sidecar should be tiny, got ${backupBytes}`);
      });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("refuses a trim when ZCode changed the row meanwhile (external-change guard)", async () => {
    const { db, dir } = fixture();
    try {
      await withDb(db, async () => {
        const ins = await inspectZCodeSession("sess_unit1");
        const target = (ins.messages ?? []).find((m) => m.role === "user")!;
        const script = `import sqlite3,json,sys
con=sqlite3.connect(sys.argv[1]); con.execute("UPDATE message SET data=? WHERE session_id=? AND sequence=?",
  (json.dumps({"role":"user","external":1}), sys.argv[2], int(sys.argv[3]))); con.commit(); con.close()`;
        const upd = spawnSync(process.platform === "win32" ? "python" : "python3", ["-c", script, db, "sess_unit1", String(target.seq)], { encoding: "utf8" });
        assert.equal(upd.status, 0, upd.stderr);
        const r = await trimZCodeSession({
          sessionId: "sess_unit1",
          seqs: [target.seq],
          expect: { [String(target.seq)]: target.sha256 },
        });
        assert.equal(r.ok, false);
        assert.equal(r.error, "external_change");
      });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("autoTrimFilteredSession can be switched off with an explicit false and removes only the last user+assistant pair", async () => {
    const prev = process.env.ZCODE_AUTO_TRIM_ON_FILTER;
    const { db, dir } = fixture();
    try {
      // Explicit false switches it off: nothing attempted even with a valid id.
      process.env.ZCODE_AUTO_TRIM_ON_FILTER = "false";
      await withDb(db, async () => {
        const off = await autoTrimFilteredSession("sess_unit1");
        assert.equal(off.attempted, false);
        assert.equal(off.ok, true);
      });

      process.env.ZCODE_AUTO_TRIM_ON_FILTER = "true";
      await withDb(db, async () => {
        // No session id (non-ZCode client) -> safe skip.
        const none = await autoTrimFilteredSession(undefined);
        assert.equal(none.attempted, false);

        const r = await autoTrimFilteredSession("sess_unit1");
        assert.equal(r.attempted, true);
        assert.equal(r.ok, true, JSON.stringify(r));
        // Fixture: [system 0, user 1, assistant 2, user 3] -> removes seq 3 (last user);
        // no assistant after it, so only one message is deleted.
        assert.deepEqual(r.deleted, [3]);
        const after = await inspectZCodeSession("sess_unit1");
        assert.equal(after.messages?.length, 3);
        assert.ok((after.messages ?? []).some((m) => m.role === "user" && m.seq === 1), "earlier context kept");
        assert.ok(!(after.messages ?? []).some((m) => m.seq === 3), "triggering turn removed");
      });
    } finally {
      if (prev === undefined) delete process.env.ZCODE_AUTO_TRIM_ON_FILTER;
      else process.env.ZCODE_AUTO_TRIM_ON_FILTER = prev;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("running session: manual trim is refused, auto-trim opts in explicitly", async () => {
    const prev = process.env.ZCODE_AUTO_TRIM_ON_FILTER;
    const { db, dir } = fixture();
    try {
      // Mark the session as owned by a live process (this test process), like an open ZCode window.
      const script = `import sqlite3,sys
con=sqlite3.connect(sys.argv[1])
con.execute("CREATE TABLE IF NOT EXISTS session_runtime_presence (session_id TEXT, process_id INTEGER)")
con.execute("INSERT INTO session_runtime_presence VALUES (?,?)", (sys.argv[2], int(sys.argv[3])))
con.commit(); con.close()`;
      const py = spawnSync(process.platform === "win32" ? "python" : "python3", ["-X", "utf8", "-c", script, db, "sess_unit1", String(process.pid)], { encoding: "utf8" });
      assert.equal(py.status, 0, `presence setup failed: ${py.stderr}`);
      await withDb(db, async () => {
        const ins = await inspectZCodeSession("sess_unit1");
        assert.equal(ins.ok, true, JSON.stringify(ins));
        assert.equal(ins.running, true, "fixture session must look running");
        const last = (ins.messages ?? []).filter((m) => m.role === "user").pop()!;

        const refused = await trimZCodeSession({
          sessionId: "sess_unit1",
          seqs: [last.seq],
          expect: { [String(last.seq)]: last.sha256 },
        });
        assert.equal(refused.ok, false);
        assert.equal(refused.error, "session_running");
        assert.equal((await inspectZCodeSession("sess_unit1")).messages?.length, 4, "nothing deleted");

        process.env.ZCODE_AUTO_TRIM_ON_FILTER = "true";
        const auto = await autoTrimFilteredSession("sess_unit1");
        assert.equal(auto.attempted, true);
        assert.equal(auto.ok, true, JSON.stringify(auto));
        assert.deepEqual(auto.deleted, [last.seq]);
        assert.equal((await inspectZCodeSession("sess_unit1")).messages?.length, 3);
      });
    } finally {
      if (prev === undefined) delete process.env.ZCODE_AUTO_TRIM_ON_FILTER;
      else process.env.ZCODE_AUTO_TRIM_ON_FILTER = prev;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  /** Append an assistant reply (seq 4) after the fixture's last user message, optionally with a tool block. */
  function addReply(db: string, withTool: boolean): void {
    const script = `import sqlite3, json, sys
db, withTool = sys.argv[1], sys.argv[2] == "1"
con = sqlite3.connect(db)
con.execute("INSERT INTO message (id,session_id,time_created,time_updated,data,sequence) VALUES (?,?,?,?,?,?)",
            ("msg_4", "sess_unit1", 1, 1, json.dumps({"role": "assistant"}), 4))
con.execute("INSERT INTO part (id,message_id,session_id,time_created,time_updated,data,sequence) VALUES (?,?,?,?,?,?,?)",
            ("part_4", "msg_4", "sess_unit1", 1, 1, json.dumps({"type": "text", "text": "working on it"}), 4))
if withTool:
    con.execute("INSERT INTO part (id,message_id,session_id,time_created,time_updated,data,sequence) VALUES (?,?,?,?,?,?,?)",
                ("part_4t", "msg_4", "sess_unit1", 1, 1, json.dumps({"type": "tool", "tool": "bash"}), 5))
con.commit(); con.close()`;
    const py = spawnSync(process.platform === "win32" ? "python" : "python3", ["-X", "utf8", "-c", script, db, withTool ? "1" : "0"], {
      encoding: "utf8",
    });
    assert.equal(py.status, 0, `reply setup failed: ${py.stderr}`);
  }

  it("auto-trim never deletes a reply that already ran tools; a plain reply is still removed with its user message", async () => {
    const prev = process.env.ZCODE_AUTO_TRIM_ON_FILTER;
    process.env.ZCODE_AUTO_TRIM_ON_FILTER = "true";
    const withTool = fixture();
    const plain = fixture();
    try {
      addReply(withTool.db, true);
      addReply(plain.db, false);

      await withDb(withTool.db, async () => {
        const ins = await inspectZCodeSession("sess_unit1");
        assert.equal(ins.ok, true, JSON.stringify(ins));
        assert.deepEqual((ins.messages ?? []).map((m) => m.has_tool), [false, false, false, false, true]);
        const before = (ins.messages ?? []).map((m) => `${m.seq}:${m.sha256}`);

        const r = await autoTrimFilteredSession("sess_unit1");
        assert.equal(r.attempted, true);
        assert.equal(r.ok, false);
        assert.equal(r.error, "tool_loop_protected");
        assert.equal(r.deleted, undefined);
        const after = await inspectZCodeSession("sess_unit1");
        assert.deepEqual((after.messages ?? []).map((m) => `${m.seq}:${m.sha256}`), before, "session left untouched");
      });

      await withDb(plain.db, async () => {
        const ins = await inspectZCodeSession("sess_unit1");
        assert.deepEqual((ins.messages ?? []).map((m) => m.has_tool), [false, false, false, false, false]);
        const r = await autoTrimFilteredSession("sess_unit1");
        assert.equal(r.ok, true, JSON.stringify(r));
        assert.deepEqual(r.deleted, [3, 4]);
        assert.equal((await inspectZCodeSession("sess_unit1")).messages?.length, 3);
      });
    } finally {
      if (prev === undefined) delete process.env.ZCODE_AUTO_TRIM_ON_FILTER;
      else process.env.ZCODE_AUTO_TRIM_ON_FILTER = prev;
      fs.rmSync(withTool.dir, { recursive: true, force: true });
      fs.rmSync(plain.dir, { recursive: true, force: true });
    }
  });
});


describe("zcode auto-trim default-on switch", () => {
  it("isAutoTrimEnabled defaults ON and only an explicit false-like value turns it off", () => {
    assert.equal(isAutoTrimEnabled({} as NodeJS.ProcessEnv), true);
    for (const v of ["", "true", "1", "yes", "TRUE", "anything"]) {
      assert.equal(isAutoTrimEnabled({ ZCODE_AUTO_TRIM_ON_FILTER: v } as NodeJS.ProcessEnv), true, v);
    }
    for (const v of ["false", "0", "off", "no", " False "]) {
      assert.equal(isAutoTrimEnabled({ ZCODE_AUTO_TRIM_ON_FILTER: v } as NodeJS.ProcessEnv), false, v);
    }
  });

  it("enabled:false (panel switch off) skips silently and leaves the session untouched", async () => {
    const { db, dir } = fixture();
    try {
      await withDb(db, async () => {
        const r = await autoTrimFilteredSession("sess_unit1", { enabled: false });
        assert.deepEqual({ attempted: r.attempted, ok: r.ok, skipped: r.skipped }, { attempted: false, ok: true, skipped: "disabled" });
        assert.equal((await inspectZCodeSession("sess_unit1")).messages?.length, 4);
      });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("with no env override and no explicit option the trim runs (default on)", async () => {
    const prev = process.env.ZCODE_AUTO_TRIM_ON_FILTER;
    delete process.env.ZCODE_AUTO_TRIM_ON_FILTER;
    const { db, dir } = fixture();
    try {
      await withDb(db, async () => {
        const r = await autoTrimFilteredSession("sess_unit1");
        assert.equal(r.ok, true, JSON.stringify(r));
        assert.deepEqual(r.deleted, [3]);
        assert.equal((await inspectZCodeSession("sess_unit1")).messages?.length, 3);
      });
    } finally {
      if (prev === undefined) delete process.env.ZCODE_AUTO_TRIM_ON_FILTER;
      else process.env.ZCODE_AUTO_TRIM_ON_FILTER = prev;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("stays silent when the session or the ZCode database does not exist locally", async () => {
    const { db, dir } = fixture();
    try {
      await withDb(db, async () => {
        const r = await autoTrimFilteredSession("sess_does_not_exist", { enabled: true });
        assert.equal(r.attempted, false, JSON.stringify(r));
        assert.equal(r.ok, true);
        assert.equal(r.skipped, "session_not_found");
      });
      await withDb(path.join(dir, "missing.sqlite"), async () => {
        const r = await autoTrimFilteredSession("sess_unit1", { enabled: true });
        assert.equal(r.attempted, false, JSON.stringify(r));
        assert.equal(r.ok, true);
      });
      const sessionNoId = await autoTrimFilteredSession(undefined, { enabled: true });
      assert.deepEqual({ attempted: sessionNoId.attempted, ok: sessionNoId.ok, skipped: sessionNoId.skipped }, { attempted: false, ok: true, skipped: "no_session_id" });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("still reports a genuine failure (invalid session id) instead of hiding it", async () => {
    const { db, dir } = fixture();
    try {
      await withDb(db, async () => {
        const r = await autoTrimFilteredSession("bad id!", { enabled: true });
        assert.equal(r.attempted, true, JSON.stringify(r));
        assert.equal(r.ok, false);
        assert.equal(r.error, "invalid_session_id");
      });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});


describe("zcode auto-trim client scope guard", () => {
  it("refuses any non-ZCode client kind before touching the database; the session stays intact", async () => {
    const { db, dir } = fixture();
    try {
      await withDb(db, async () => {
        for (const kind of ["claude-code", "codex", "unknown"] as const) {
          const r = await autoTrimFilteredSession("sess_unit1", { enabled: true, clientKind: kind });
          assert.deepEqual(
            { attempted: r.attempted, ok: r.ok, skipped: r.skipped },
            { attempted: false, ok: true, skipped: "not_zcode_client" },
            kind,
          );
        }
        assert.equal((await inspectZCodeSession("sess_unit1")).messages?.length, 4);
      });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("clientKind zcode behaves exactly like a call without the option", async () => {
    const { db, dir } = fixture();
    try {
      await withDb(db, async () => {
        const r = await autoTrimFilteredSession("sess_unit1", { enabled: true, clientKind: "zcode" });
        assert.equal(r.ok, true, JSON.stringify(r));
        assert.deepEqual(r.deleted, [3]);
        assert.equal((await inspectZCodeSession("sess_unit1")).messages?.length, 3);
      });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
