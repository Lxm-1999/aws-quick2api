"""ZCode session store.

ZCode keeps everything in one CLI-owned sqlite database
(``%HOME%/.zcode/cli/db/db.sqlite``) laid out as a descendant of OpenCode's
schema — ``session`` / ``message`` / ``part`` — but with none of the columns
OpenCode has, so this is a sibling of opencode_store, not a reuse of it:

    session: id (sess_*), project_id, parent_id, directory (cwd), title,
        slug, version, task_type, title_source, owner_project_path,
        time_created/time_updated/time_archived/time_deleted (unix ms)
    message: id (msg_*), session_id, sequence, time_created, data (JSON)
    part:    id (part_*), message_id, session_id, sequence, data (JSON)

    message data: {role: user|assistant, time, modelSelection, semantics,
                   tokens/finish/cost (assistant)}
    part data:    {type: text|reasoning|tool|step-start|step-finish|file,
                   text, blockIndex, callID, tool, state:{status, input,
                   output, title}}

Two properties of the real store shape everything below:

* **Streaming fragments.** One logical block is written as many consecutive
  parts: a 50-piece reasoning block is normal, and a text reply arrives in
  pieces too. ``blockIndex`` is just the part's position in the message, so
  load() merges runs of same-kind parts and the editor writes the merged
  text back into the run's first part while blanking the rest — that keeps
  the part rows 1:1 with what the UI shows without deleting anything.
* **Harness noise.** Every user turn is followed by a swarm of
  ``semantics.origin = agent_runtime`` reminders (todo_reminder,
  total_tokens_reminder, …) carrying ``uiVisibility: hidden``. Only
  ``real_user`` traffic and visible assistant turns are shown, otherwise the
  viewer is 90% scaffolding.

The database is ~9 GB and counts must stay cheap, so per-session stats are
cached against ``session.time_updated``: a warm scan reads the (small)
session table plus only the sessions that actually changed. A cold cache
does one grouped pass over ``message`` instead of 1600 per-session queries
(measured 4 s vs 4.2 s, but the cached path is 0.02 s).
"""
from __future__ import annotations

import json
import sqlite3
import time
import uuid as uuidlib
from pathlib import Path
from urllib.parse import quote as _uriquote

from . import config, util
from .jsonlio import FileChangedError
from .models import LoadedSession, Message, Part, SessionMeta

# Cache layout: {session_id: {u: time_updated, n_msg, n_user, n_asst,
#                             size, model, tokens, preview}}
CACHE_VERSION = 1

# message.data always starts with {"role":… — anchoring on that prefix keeps
# the scan on the (session_id, sequence, …) index instead of parsing every
# row as JSON. ``%`` absorbs the space that a pretty-printed writer would
# put after the colon, so both storage styles count correctly.
_STATS_COLS = """
       SUM(CASE WHEN data LIKE '{"role":%"assistant"%' THEN 1 ELSE 0 END)
           AS n_asst,
       SUM(CASE WHEN data LIKE '{"role":%"user"%'
                AND data LIKE '%"kind":%"user_prompt"%' THEN 1 ELSE 0 END)
           AS n_user,
       SUM(LENGTH(data)) AS size
"""
_STATS_ONE = f"SELECT {_STATS_COLS} FROM message WHERE session_id=?"
_STATS_ALL = f"SELECT session_id, {_STATS_COLS} FROM message GROUP BY session_id"

_MODEL_ONE = ("SELECT model_id FROM model_usage WHERE session_id=?"
              " ORDER BY started_at DESC LIMIT 1")
_MODEL_ALL = ("SELECT session_id, model_id, MAX(started_at) FROM model_usage"
              " GROUP BY session_id")
_TOKENS_ONE = ("SELECT SUM(computed_total_tokens) AS t FROM turn_usage"
               " WHERE session_id=?")
_TOKENS_ALL = ("SELECT session_id, SUM(computed_total_tokens) AS t"
               " FROM turn_usage GROUP BY session_id")

# The first real user prompt's first text part, for the list preview.
_PREVIEW_ONE = """
SELECT p.data FROM message m JOIN part p ON p.message_id = m.id
 WHERE m.session_id=? AND m.data LIKE '{"role":%"user"%'
   AND m.data LIKE '%"kind":%"user_prompt"%'
   AND p.data LIKE '{"type":%"text"%'
 ORDER BY m.sequence, p.sequence LIMIT 1
"""


# ---------------------------------------------------------------- connect

def connect_ro(path: Path | None = None) -> sqlite3.Connection:
    db = Path(path or config.ZCODE_DB)
    uri = f"file:{_uriquote(str(db))}?mode=ro"
    con = sqlite3.connect(uri, uri=True, timeout=8)
    con.row_factory = sqlite3.Row
    con.execute("PRAGMA busy_timeout=8000")
    return con


def connect_rw(path: Path | None = None) -> sqlite3.Connection:
    db = Path(path or config.ZCODE_DB)
    uri = f"file:{_uriquote(str(db))}?mode=rw"
    con = sqlite3.connect(uri, uri=True, timeout=8, isolation_level=None)
    con.row_factory = sqlite3.Row
    con.execute("PRAGMA busy_timeout=8000")
    return con


def _tables(con: sqlite3.Connection) -> set[str]:
    rows = con.execute(
        "SELECT name FROM sqlite_master WHERE type='table'").fetchall()
    return {r[0] for r in rows}


# ---------------------------------------------------------------- scan cache

def _cache_path() -> Path:
    return config.APP_DIR / "zcode_scan_cache.json"


def _load_cache() -> dict:
    try:
        raw = json.loads(_cache_path().read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}
    if raw.get("version") != CACHE_VERSION:
        return {}
    ent = raw.get("entries")
    return ent if isinstance(ent, dict) else {}


def _save_cache(entries: dict) -> None:
    try:
        config.ensure_app_dirs()
        tmp = _cache_path().with_suffix(".json.admtmp")
        tmp.write_text(json.dumps(
            {"version": CACHE_VERSION, "entries": entries},
            ensure_ascii=False), encoding="utf-8")
        tmp.replace(_cache_path())
    except OSError:
        pass


def _stats_from_row(a) -> dict:
    if a is None:
        return {"n_user": 0, "n_asst": 0, "n_msg": 0, "size": 0}
    n_user = a["n_user"] or 0
    n_asst = a["n_asst"] or 0
    return {"n_user": n_user, "n_asst": n_asst,
            "n_msg": n_user + n_asst, "size": a["size"] or 0}


def _one_session_stats(con, sid: str, updated) -> dict:
    a = con.execute(_STATS_ONE, (sid,)).fetchone()
    d = _stats_from_row(a)
    row = con.execute(_MODEL_ONE, (sid,)).fetchone()
    d["model"] = (row[0] if row else "") or ""
    row = con.execute(_TOKENS_ONE, (sid,)).fetchone()
    d["tokens"] = (row["t"] if row and row["t"] else 0)
    row = con.execute(_PREVIEW_ONE, (sid,)).fetchone()
    d["preview"] = _preview_text(row[0]) if row else ""
    d["u"] = updated
    return d


def _session_stats(con, rows, progress=None) -> tuple[dict, bool]:
    """{session_id: stats} for every row, reusing cache entries whose
    ``time_updated`` still matches. Returns (stats, dirty)."""
    cache = _load_cache()
    out: dict[str, dict] = {}
    stale = []
    for r in rows:
        ent = cache.get(r["id"])
        if ent and ent.get("u") == r["time_updated"]:
            out[r["id"]] = ent
        else:
            stale.append(r)
    if not cache:
        # Cold: one grouped pass over message beats N per-session queries.
        if progress:
            progress("zcode: counting messages")
        aggreg = {r["session_id"]: r for r in con.execute(_STATS_ALL)}
        models = {r["session_id"]: r["model_id"] or ""
                  for r in con.execute(_MODEL_ALL)}
        toks = {r["session_id"]: (r["t"] or 0)
                for r in con.execute(_TOKENS_ALL)}
        for r in rows:
            d = _stats_from_row(aggreg.get(r["id"]))
            d["model"] = models.get(r["id"], "")
            d["tokens"] = toks.get(r["id"], 0)
            d["preview"] = ""      # too expensive to batch; titles cover it
            d["u"] = r["time_updated"]
            out[r["id"]] = d
        return out, True
    for k, r in enumerate(stale):
        if progress and k % 5 == 0:
            progress(f"zcode: recount {k + 1}/{len(stale)}")
        out[r["id"]] = _one_session_stats(con, r["id"], r["time_updated"])
    return out, bool(stale)


def _preview_text(part_json: str) -> str:
    try:
        p = json.loads(part_json or "{}")
    except ValueError:
        return ""
    if not isinstance(p, dict) or p.get("type") != "text":
        return ""
    return util.one_line(p.get("text") or "", 100)


def _running_ids(con: sqlite3.Connection) -> set[str]:
    """Sessions with a live owner process — the presence table is small
    (one row per open window) and pids are checked without killing them."""
    try:
        rows = con.execute(
            "SELECT session_id, process_id"
            " FROM session_runtime_presence").fetchall()
    except sqlite3.Error:
        return set()
    return {r[0] for r in rows if util.pid_alive(r[1] or 0)}


# ---------------------------------------------------------------- scan

def scan(progress=None, ctx=None) -> list[SessionMeta]:
    metas: list[SessionMeta] = []
    db = config.ZCODE_DB
    if not db.exists():
        return metas
    try:
        con = connect_ro(db)
    except sqlite3.Error:
        return metas
    try:
        if not {"session", "message", "part"} <= _tables(con):
            if progress:
                progress("zcode: schema not recognised, skipped")
            return metas
        rows = con.execute(
            "SELECT id, project_id, parent_id, directory, owner_project_path,"
            " title, task_type, time_created, time_updated, time_archived"
            " FROM session WHERE time_deleted IS NULL"
            " ORDER BY time_updated DESC").fetchall()
        stats, dirty = _session_stats(con, rows, progress)
        running = _running_ids(con) if rows else set()
        for r in rows:
            st = stats.get(r["id"]) or {}
            cwd = util.strip_verbatim(r["directory"] or "")
            proj = util.path_to_display(cwd or (r["owner_project_path"] or ""))
            m = SessionMeta(
                source="zcode", id=r["id"], path=str(db),
                project=proj or "ZCode", cwd=cwd,
                title=util.collapse_ws(r["title"] or ""),
                n_messages=st.get("n_msg", 0),
                n_user=st.get("n_user", 0),
                n_assistant=st.get("n_asst", 0),
                size=st.get("size", 0),
                created=util.ts_from_ms(r["time_created"]),
                updated=util.ts_from_ms(r["time_updated"]),
                model=st.get("model", ""),
                tokens=st.get("tokens"),
                archived=bool(r["time_archived"]),
                running=r["id"] in running,
                subagent=(r["task_type"] == "subagent_child"),
                preview=st.get("preview", ""),
            )
            if not m.title:
                m.title = m.preview or m.id[:12]
            metas.append(m)
        if dirty:
            _save_cache(stats)
        return metas
    except sqlite3.Error as e:
        if progress:
            progress(f"zcode scan error: {e}")
        return metas
    finally:
        con.close()


# ---------------------------------------------------------------- load

def load(meta: SessionMeta) -> LoadedSession:
    con = connect_ro()
    try:
        rows = con.execute(
            "SELECT id, sequence, time_created, data FROM message"
            " WHERE session_id=? ORDER BY sequence, time_created, id",
            (meta.id,)).fetchall()
        parts: dict[str, list[tuple[str, str]]] = {}
        if rows:
            for r in con.execute(
                    "SELECT id, message_id, data FROM part WHERE session_id=?"
                    " ORDER BY sequence, time_created, id", (meta.id,)):
                parts.setdefault(r["message_id"], []).append(
                    (r["id"], r["data"]))
    finally:
        con.close()
    msgs: list[Message] = []
    for r in rows:
        m = _to_message(r, parts.get(r["id"]) or [])
        if m:
            msgs.append(m)
    return LoadedSession(meta=meta, messages=msgs, raw_lines=[],
                         total_lines=len(rows))


def _to_message(row, part_jsons: list[tuple[str, str]]) -> Message | None:
    try:
        data = json.loads(row["data"] or "{}")
    except ValueError:
        return None
    if not isinstance(data, dict):
        return None
    sem = data.get("semantics") or {}
    if sem.get("uiVisibility") == "hidden":
        return None
    role = data.get("role")
    ts = util.ts_from_ms((data.get("time") or {}).get("created")
                         or row["time_created"])
    raw = {"id": row["id"], **data}
    if role == "user":
        # Only genuine user turns; agent_runtime reminders are noise even
        # when a future version forgets to mark them hidden.
        if sem.get("origin") not in (None, "real_user"):
            return None
        parts, _slots = _content_parts(part_jsons, keep_tools=False)
        if not any(p.kind == "text" and p.text.strip() for p in parts):
            return None
        return Message(line=row["sequence"], role="user", ts=ts, parts=parts,
                       raw_record=raw)
    if role == "assistant":
        parts, _slots = _content_parts(part_jsons)
        if not parts:
            return None
        mdl = data.get("modelSelection") or data.get("model") or {}
        model = (mdl.get("modelId") or mdl.get("modelID") or "") \
            if isinstance(mdl, dict) else ""
        return Message(line=row["sequence"], role="assistant", ts=ts,
                       parts=parts, model=model, raw_record=raw)
    return None


def _content_parts(part_jsons: list[tuple[str, str]], keep_tools: bool = True
                   ) -> tuple[list[Part], list[tuple[dict, list[dict]]]]:
    """Merge streaming fragments into display parts plus, parallel to each
    part, the (first, members) slot the editor writes back through. Each
    parsed fragment carries its row ``id`` so the editor can address it."""
    parts: list[Part] = []
    slots: list[tuple[dict, list[dict]]] = []
    run_kind = ""
    run: list[dict] = []

    def flush() -> None:
        if not run:
            return
        first = run[0]
        if run_kind == "tool":
            _tool_parts(parts, slots, first)
        elif run_kind == "file":
            name = first.get("filename") or first.get("url") or ""
            parts.append(Part(kind="text", text=f"[附件] {name}", raw=first))
            slots.append((first, list(run)))
        elif run_kind in ("text", "thinking"):
            text = "".join(str(p.get("text") or "") for p in run)
            if text.strip() or run_kind == "text":
                # the editor needs the rest of the run to blank it on save
                head = dict(first)
                head["_run"] = [dict(p) for p in run[1:]]
                parts.append(Part(kind=run_kind, text=text, raw=head))
                slots.append((first, list(run)))
        run.clear()

    for pid, raw in part_jsons:
        try:
            p = json.loads(raw)
        except ValueError:
            continue
        if not isinstance(p, dict):
            continue
        p["id"] = pid
        t = p.get("type")
        if t in ("step-start", "step-finish"):
            continue
        kind = {"text": "text", "reasoning": "thinking", "tool": "tool",
                "file": "file"}.get(t or "", "other")
        if kind == "other":
            if keep_tools:
                flush()
                run_kind = ""
                parts.append(Part(kind="tool_result", name=t or "part",
                                  text=json.dumps(p, ensure_ascii=False,
                                                  indent=2), raw=p))
                slots.append((p, [p]))
            continue
        if kind != run_kind:
            flush()
            run_kind = kind
        run.append(p)
    flush()
    return parts, slots


def _tool_parts(parts: list[Part], slots: list, p: dict) -> None:
    """One tool part -> a call part plus (when it produced output) a result
    part, both carrying the same callID so the viewer pairs them."""
    call_id = p.get("callID") or p.get("id") or ""
    state = p.get("state") or {}
    inp = state.get("input")
    pretty = inp if isinstance(inp, str) else (
        json.dumps(inp, ensure_ascii=False, indent=2) if inp is not None else "")
    parts.append(Part(kind="tool_call", name=p.get("tool") or "tool",
                      text=pretty, tool_id=call_id, raw=p))
    slots.append((p, [p]))
    out = state.get("output")
    if out is None:
        # older/other shapes carry content blocks instead of a flat output
        chunks = []
        for c in state.get("content") or []:
            if isinstance(c, dict) and isinstance(c.get("text"), str):
                chunks.append(c["text"])
        out = "\n".join(chunks) if chunks else None
    if isinstance(out, str) and out.strip():
        parts.append(Part(kind="tool_result", text=out, tool_id=call_id,
                          raw=p))
        slots.append((p, [p]))


# ---------------------------------------------------------------- search

def search_hits(con: sqlite3.Connection, sid: str, q: str,
                limit: int = 3000) -> list[tuple[int, str, str]]:
    """[(message sequence, role, hit text)] over part bodies only — the
    message row holds no prose in this schema."""
    try:
        rows = con.execute(
            "SELECT m.sequence AS seq, m.data AS mdata, p.data AS pdata"
            " FROM part p JOIN message m ON m.id = p.message_id"
            " WHERE p.session_id=? AND instr(lower(p.data), ?) > 0"
            "   AND m.data NOT LIKE '%\"uiVisibility\":\"hidden\"%'"
            " ORDER BY m.sequence, p.sequence LIMIT ?",
            (sid, q, limit)).fetchall()
    except sqlite3.Error:
        return []
    out: list[tuple[int, str, str]] = []
    for r in rows:
        try:
            mdata = json.loads(r["mdata"] or "{}")
            pdata = json.loads(r["pdata"] or "{}")
        except ValueError:
            continue
        role = mdata.get("role") or ""
        t = pdata.get("type")
        if t in ("text", "reasoning"):
            text = pdata.get("text") or ""
        elif t == "tool":
            st = pdata.get("state") or {}
            inp = st.get("input")
            text = "\n".join([
                pdata.get("tool") or "",
                inp if isinstance(inp, str) else
                json.dumps(inp, ensure_ascii=False) if inp is not None else "",
                st.get("output") or "",
            ])
        else:
            continue
        if text and q in text.lower():
            out.append((r["seq"], role, text))
    return out


# ---------------------------------------------------------------- edits

def _backup_db(sid: str) -> None:
    """Consistent snapshot via the sqlite backup API — a raw copy of a 9 GB
    file would miss commits still sitting in the -wal and take forever."""
    from .jsonlio import _prune
    d = config.BACKUP_DIR / "zcode" / sid
    d.mkdir(parents=True, exist_ok=True)
    stamp = time.strftime("%Y%m%d-%H%M%S") + \
        f"-{int(time.time() * 1000) % 1000:03d}"
    src = sqlite3.connect(f"file:{_uriquote(str(config.ZCODE_DB))}?mode=ro",
                          uri=True, timeout=8)
    dest = sqlite3.connect(str(d / f"{stamp}.db"))
    try:
        src.backup(dest)
    finally:
        dest.close()
        src.close()
    _prune(d, ".db")


class ZCodeEditor:
    """Row-level edits across message + part, with the same semantics as
    jsonlio.SessionEditor: backup -> external-change guard (every snapshot
    row must be untouched on disk; externally appended rows are kept) ->
    short BEGIN IMMEDIATE transaction."""

    def __init__(self, meta: SessionMeta):
        self.sid = meta.id
        con = connect_ro()
        try:
            self._msg_snap: dict[int, tuple[str, str]] = {
                r["sequence"]: (r["id"], r["data"] or "")
                for r in con.execute(
                    "SELECT id, sequence, data FROM message WHERE session_id=?",
                    (self.sid,))}
            self._part_snap: dict[str, str] = {
                r["id"]: (r["data"] or "")
                for r in con.execute(
                    "SELECT id, data FROM part WHERE session_id=?",
                    (self.sid,))}
        finally:
            con.close()
        self._msg_replaced: dict[int, dict] = {}
        self._msg_deleted: set[int] = set()
        self._part_replaced: dict[str, dict] = {}
        self._appended: list[tuple[dict, list[str]]] = []
        self.dirty = False

    @property
    def snapshot(self) -> dict[int, tuple[str, str]]:
        return self._msg_snap

    def replace_message(self, seq: int, data: dict) -> None:
        self._msg_replaced[seq] = data
        self.dirty = True

    def replace_part(self, pid: str, data: dict) -> None:
        self._part_replaced[pid] = data
        self.dirty = True

    def delete_message(self, seq: int) -> None:
        self._msg_deleted.add(seq)
        self.dirty = True

    def delete_messages(self, seqs) -> None:
        for s in seqs:
            self.delete_message(s)

    def append_message(self, data: dict, part_texts: list[str]) -> None:
        self._appended.append((data, list(part_texts)))
        self.dirty = True

    def save(self) -> int:
        if not self.dirty:
            return len(self._msg_snap)
        _backup_db(self.sid)
        now = int(time.time() * 1000)
        con = connect_rw()
        try:
            con.execute("BEGIN IMMEDIATE")
            current = {r["sequence"]: (r["id"], r["data"] or "")
                       for r in con.execute(
                           "SELECT id, sequence, data FROM message"
                           " WHERE session_id=?", (self.sid,))}
            for seq, snap in self._msg_snap.items():
                if current.get(seq) != snap:
                    raise FileChangedError(
                        f"message {seq} changed on disk since load")
            for pid, snap in self._part_snap.items():
                row = con.execute("SELECT data FROM part WHERE id=?",
                                  (pid,)).fetchone()
                if row is not None and (row[0] or "") != snap:
                    raise FileChangedError(
                        f"part {pid} changed on disk since load")
            for seq in self._msg_deleted:
                mid = self._msg_snap[seq][0]
                con.execute("DELETE FROM part WHERE message_id=?", (mid,))
                con.execute("DELETE FROM message WHERE id=?", (mid,))
            for seq, data in self._msg_replaced.items():
                con.execute(
                    "UPDATE message SET data=?, time_updated=? WHERE id=?",
                    (json.dumps(data, ensure_ascii=False, separators=(",", ":")),
                     now, self._msg_snap[seq][0]))
            for pid, data in self._part_replaced.items():
                con.execute(
                    "UPDATE part SET data=?, time_updated=? WHERE id=?",
                    (json.dumps(data, ensure_ascii=False), now, pid))
            if self._appended:
                seq = con.execute(
                    "SELECT COALESCE(MAX(sequence), -1) FROM message"
                    " WHERE session_id=?", (self.sid,)).fetchone()[0]
                pseq = con.execute(
                    "SELECT COALESCE(MAX(sequence), -1) FROM part"
                    " WHERE session_id=?", (self.sid,)).fetchone()[0]
                for data, texts in self._appended:
                    seq += 1
                    mid = f"msg_{uuidlib.uuid4().hex[:8]}_" + \
                        str(uuidlib.uuid4())
                    con.execute(
                        "INSERT INTO message (id, session_id, sequence,"
                        " time_created, time_updated, data)"
                        " VALUES (?,?,?,?,?,?)",
                        (mid, self.sid, seq, now, now,
                         json.dumps(data, ensure_ascii=False,
                                    separators=(",", ":"))))
                    for text in texts:
                        pseq += 1
                        con.execute(
                            "INSERT INTO part (id, message_id, session_id,"
                            " sequence, time_created, time_updated, data)"
                            " VALUES (?,?,?,?,?,?,?)",
                            ("part_" + uuidlib.uuid4().hex[:8] + "_" +
                             str(uuidlib.uuid4()), mid, self.sid, pseq,
                             now, now,
                             json.dumps({"type": "text", "text": text,
                                         "time": {"start": now, "end": now}},
                                        ensure_ascii=False)))
                con.execute("UPDATE session SET time_updated=? WHERE id=?",
                            (now, self.sid))
            con.execute("COMMIT")
        except BaseException:
            try:
                con.execute("ROLLBACK")
            except sqlite3.Error:
                pass
            raise
        finally:
            con.close()
        self._msg_snap = {s: v for s, v in self._msg_snap.items()
                          if s not in self._msg_deleted}
        self._msg_replaced.clear()
        self._msg_deleted.clear()
        self._part_replaced.clear()
        self._appended.clear()
        self.dirty = False
        return len(self._msg_snap)


def make_editor(session: LoadedSession) -> ZCodeEditor:
    return ZCodeEditor(session.meta)


def linked_lines(session: LoadedSession, target: Message) -> set[int]:
    # a tool call and its result are two display parts of ONE message row,
    # so there is nothing to pair across messages
    return {target.line}


def _split_raw(raw: dict) -> dict:
    """The editor's raw tab shows the merged record; only the message row
    lives there (parts are edited through the text tab)."""
    return {k: v for k, v in raw.items() if k != "id"}


def apply_text_edits(ed: ZCodeEditor, msg: Message, new_texts: dict[int, str],
                     slots: list | None = None) -> None:
    """Write each edited display part back to the part row that owns it.

    A text/thinking display part was merged from many streaming fragments
    (ZCode writes a reply in pieces), so the edit goes into the run's first
    fragment and the rest are blanked — the stored part count and order stay
    exactly as ZCode wrote them. ``Part.raw`` is that first fragment and
    carries the run's remaining fragment dicts under ``_run``.

    A tool call and its result are two display parts backed by ONE row, so
    edits are accumulated per row here instead of being applied one by one
    (the second write would otherwise start from the pre-edit snapshot and
    drop the first).
    """
    pending: dict[str, dict] = {}

    def target(part: Part) -> dict | None:
        src = part.raw
        if not isinstance(src, dict) or not src.get("id"):
            return None
        pid = src["id"]
        if pid not in pending:
            pending[pid] = json.loads(json.dumps(src))
        return pending[pid]

    for i, new in new_texts.items():
        if i >= len(msg.parts):
            continue
        part = msg.parts[i]
        head = target(part)
        if head is None:
            continue
        pid = head["id"]
        if part.kind in ("text", "thinking"):
            head["text"] = new
            for extra in head.get("_run") or []:
                if isinstance(extra, dict) and extra.get("id"):
                    blank = json.loads(json.dumps(extra))
                    blank.pop("_run", None)
                    blank["text"] = ""
                    ed.replace_part(blank.pop("id"), blank)
        elif part.kind == "tool_call":
            st = head.setdefault("state", {})
            try:
                st["input"] = json.loads(new)
            except ValueError:
                st["input"] = new
        elif part.kind == "tool_result":
            head.setdefault("state", {})["output"] = new
        elif part.name:
            # unknown part type shown as a raw JSON block — replace wholesale
            try:
                new_block = json.loads(new)
            except ValueError:
                continue
            if isinstance(new_block, dict):
                new_block["id"] = pid
                pending[pid] = new_block
    for pid, data in pending.items():
        ed.replace_part(pid, _strip_id(data))


def _strip_id(p: dict) -> dict:
    """Rows are addressed by id, which is not part of the stored payload."""
    return {k: v for k, v in p.items() if k not in ("id", "_run")}


def apply_raw_edit(ed: ZCodeEditor, msg: Message, raw_json: str) -> None:
    raw = json.loads(raw_json)
    if not isinstance(raw, dict):
        raise ValueError("record must be a JSON object")
    ed.replace_message(msg.line, _split_raw(raw))


def append_user_message(ed: ZCodeEditor, meta: SessionMeta, text: str) -> None:
    now = int(time.time() * 1000)
    ed.append_message(
        {"role": "user", "time": {"created": now},
         "semantics": {"origin": "real_user", "kind": "user_prompt",
                       "uiVisibility": "visible",
                       "providerVisibility": "visible",
                       "transcriptVisibility": "visible"}},
        [text])


# ---------------------------------------------------------------- session ops

def rename_session(sid: str, title: str) -> None:
    now = int(time.time() * 1000)
    con = connect_rw()
    try:
        con.execute("BEGIN IMMEDIATE")
        # time_title_updated / title_source arrived in a later schema; older
        # databases (and the fixture) only have the title itself.
        cols = {r[1] for r in con.execute("PRAGMA table_info(session)")}
        sets = ["title=?", "time_updated=?"]
        args: list = [title, now]
        if "title_source" in cols:
            sets.append("title_source='custom'")
        if "time_title_updated" in cols:
            sets.append("time_title_updated=?")
            args.append(now)
        con.execute(f"UPDATE session SET {', '.join(sets)} WHERE id=?",
                    (*args, sid))
        con.execute("COMMIT")
    except BaseException:
        try:
            con.execute("ROLLBACK")
        except sqlite3.Error:
            pass
        raise
    finally:
        con.close()


def duplicate_session(meta: SessionMeta) -> str | None:
    """Copy a session (and its parts) under a new id. ``slug`` is left as a
    copy of the original — ZCode derives it from the id at creation and the
    UI never reads it back."""
    try:
        con = connect_rw()
        try:
            row = con.execute("SELECT * FROM session WHERE id=?",
                              (meta.id,)).fetchone()
            if row is None:
                return None
            now = int(time.time() * 1000)
            new_id = "sess_" + str(uuidlib.uuid4())
            con.execute("BEGIN IMMEDIATE")
            # copy every session column except identity and timestamps
            keys = [k for k in row.keys()
                    if k not in ("id", "time_created", "time_updated")]
            vals = []
            for k in keys:
                if k == "title":
                    vals.append(f"{row['title']} (copy)")
                elif k in ("slug", "title_source"):
                    vals.append(f"s{new_id[5:21]}" if k == "slug"
                                else "custom")
                else:
                    vals.append(row[k])
            con.execute(
                f"INSERT INTO session (id, {', '.join(keys)},"
                f" time_created, time_updated)"
                f" VALUES (?, {', '.join('?' * len(keys))}, ?, ?)",
                [new_id, *vals, now, now])
            seq_rows = con.execute(
                "SELECT id, sequence, time_created, data FROM message"
                " WHERE session_id=?", (meta.id,)).fetchall()
            for r in seq_rows:
                new_mid = "msg_" + uuidlib.uuid4().hex[:8] + "_" + \
                    str(uuidlib.uuid4())
                con.execute(
                    "INSERT INTO message (id, session_id, sequence,"
                    " time_created, time_updated, data) VALUES (?,?,?,?,?,?)",
                    (new_mid, new_id, r["sequence"], r["time_created"],
                     now, r["data"]))
                for p in con.execute(
                        "SELECT sequence, time_created, data FROM part"
                        " WHERE message_id=? ORDER BY sequence",
                        (r["id"],)).fetchall():
                    con.execute(
                        "INSERT INTO part (id, message_id, session_id,"
                        " sequence, time_created, time_updated, data)"
                        " VALUES (?,?,?,?,?,?,?)",
                        ("part_" + uuidlib.uuid4().hex[:8] + "_" +
                         str(uuidlib.uuid4()), new_mid, new_id,
                         p["sequence"], p["time_created"], now, p["data"]))
            con.execute("COMMIT")
            return new_id
        finally:
            con.close()
    except sqlite3.Error:
        return None


def remove_session(meta: SessionMeta) -> bool:
    """Backup + delete one session's rows (usage rows cascade in sqlite but
    are removed explicitly so a foreign_keys=off connection can't leave
    orphans behind)."""
    try:
        _backup_db(meta.id)
        con = connect_rw()
        try:
            con.execute("BEGIN IMMEDIATE")
            for t in ("part", "message", "model_usage", "turn_usage",
                      "tool_usage", "session_entry", "todo",
                      "session_runtime_presence"):
                try:
                    con.execute(f"DELETE FROM {t} WHERE session_id=?",
                                (meta.id,))
                except sqlite3.Error:
                    continue   # optional table absent in older schemas
            con.execute("DELETE FROM session WHERE id=?", (meta.id,))
            con.execute("COMMIT")
        except BaseException:
            try:
                con.execute("ROLLBACK")
            except sqlite3.Error:
                pass
            raise
        finally:
            con.close()
        return True
    except (sqlite3.Error, OSError):
        return False
