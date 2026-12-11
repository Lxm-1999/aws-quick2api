#!/usr/bin/env python3
'''Headless gateway bridge to the vendored ai-dialog-manager (hardened).

JSON in on stdin, exactly one JSON object out on stdout. PyQt6 is never imported;
only the storage layer is used. The Node gateway spawns this as a short-lived child.

Commands
--------
  inspect  {session_id, tail?=100}
      -> {ok, session_id, messages:[{seq, role, sha256, preview}], total, truncated,
          running, purging}
  trim     {session_id, seqs:[int], expect:{"<seq>": sha256}, append?, dry_run?, allow_running?}
      -> {ok, deleted, appended, backup, changed, dry_run, running}
  restore  {session_id, backup, dry_run?, allow_running?}
      -> {ok, restored:[seq], dry_run}
  help     {}

Safety
------
* Never calls ZCodeEditor.save(): that takes a full copy of the (multi-GB) ZCode database.
  Instead only the removed message/part rows go to a small sidecar JSON
  (<APPDATA>/ai-dialog-manager/gw-sidecar/<sid>/<stamp>.json, or $GW_SIDECAR_DIR), written
  atomically with fsync, newest 50 kept per session. `restore` puts them back.
* Session ids must match sess_[A-Za-z0-9_-]{1,128}; anything else is refused.
* A real trim needs `expect` for every target seq. The sha256 from `inspect` covers the message
  row and all of its part rows, so a change to either is detected (external_change).
* Refuses sessions that are being purged (session_purge) and, unless allow_running is true,
  sessions whose owner process is alive (session_runtime_presence).
* Bounded: at most 8 messages per trim, one short BEGIN IMMEDIATE transaction, ZCode sessions only.
* No content rewriting: `append` stores text verbatim. Removing old context cannot make blocked
  content pass a safety check; the same text sent again is checked again.
* stdout is reserved for the single JSON result; anything else printed goes to stderr.
'''
from __future__ import annotations

import contextlib
import hashlib
import json
import os
import re
import sqlite3
import sys
import time
import uuid
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))

_IMPORT_ERROR = ''
adm_config = None
adm_util = None
connect_ro = None
connect_rw = None
with contextlib.redirect_stdout(sys.stderr):
    try:
        from adm import config as adm_config  # noqa: E402
        from adm.zcode_store import connect_ro, connect_rw  # noqa: E402
    except Exception as exc:  # pragma: no cover
        _IMPORT_ERROR = (type(exc).__name__ + ': ' + str(exc))[:300]
    try:
        from adm import util as adm_util  # noqa: E402
    except Exception:  # pragma: no cover
        adm_util = None

MAX_DELETE = 8
DEFAULT_TAIL = 100
MAX_TAIL = 1000
MAX_APPEND_CHARS = 20000
MAX_REQUEST_BYTES = 1000000
SIDECAR_KEEP = 50
BACKUP_VERSION = 2
_SID_RE = re.compile(r'^sess_[A-Za-z0-9][A-Za-z0-9_-]{0,127}$')


class _Refuse(Exception):
    def __init__(self, error, **extra):
        super().__init__(error)
        self.payload = {'ok': False, 'error': error}
        self.payload.update(extra)


def _err(error, **extra):
    out = {'ok': False, 'error': error}
    out.update(extra)
    return out


def _apply_override():
    # Test override only. Production leaves GW_ZCODE_DB unset and uses the real ZCode DB.
    override = os.environ.get('GW_ZCODE_DB', '').strip()
    if override and adm_config is not None:
        adm_config.ZCODE_DB = Path(override)


def _sidecar_root():
    override = os.environ.get('GW_SIDECAR_DIR', '').strip()
    if override:
        return Path(override)
    return Path(adm_config.APP_DIR) / 'gw-sidecar'


def _sid(raw):
    s = str(raw or '').strip()
    if not s:
        return ''
    if not s.startswith('sess_'):
        s = 'sess_' + s
    return s if _SID_RE.match(s) else ''


def _digest(data, parts=()):
    h = hashlib.sha256()
    h.update((data or '').encode('utf-8', 'surrogatepass'))
    for pid, pdata in parts:
        h.update(bytes([0]))
        h.update(str(pid).encode('utf-8', 'surrogatepass'))
        h.update(bytes([0]))
        h.update((pdata or '').encode('utf-8', 'surrogatepass'))
    return h.hexdigest()


def _preview(text, limit=180):
    flat = ' '.join((text or '').split())
    return flat[:limit]


def _silent_unlink(path):
    try:
        Path(path).unlink()
    except OSError:
        pass


@contextlib.contextmanager
def _tx(con, write):
    if write:
        con.execute('BEGIN IMMEDIATE')
    try:
        yield
        if write:
            con.execute('COMMIT')
    except BaseException:
        if write:
            try:
                con.execute('ROLLBACK')
            except sqlite3.Error:
                pass
        raise


def _parts_for(con, message_ids):
    out = {m: [] for m in message_ids}
    ids = list(out)
    for i in range(0, len(ids), 200):
        chunk = ids[i:i + 200]
        sql = ('SELECT id, message_id, data FROM part WHERE message_id IN (%s)'
               ' ORDER BY message_id, sequence, id' % ','.join('?' * len(chunk)))
        for r in con.execute(sql, chunk):
            out[r['message_id']].append((r['id'], r['data'] or ''))
    return out


def _is_purging(con, sid):
    try:
        row = con.execute(
            'SELECT 1 FROM session_purge WHERE session_id=? OR root_id=? LIMIT 1', (sid, sid)
        ).fetchone()
    except sqlite3.Error:
        return False
    return row is not None


def _is_running(con, sid):
    alive = getattr(adm_util, 'pid_alive', None)
    if alive is None:
        return False
    try:
        rows = con.execute(
            'SELECT process_id FROM session_runtime_presence WHERE session_id=?', (sid,)
        ).fetchall()
    except sqlite3.Error:
        return False
    return any(alive(r[0] or 0) for r in rows)


def _check_session(con, sid, dry, allow_running):
    if not con.execute(
        'SELECT 1 FROM session WHERE id=? AND time_deleted IS NULL', (sid,)
    ).fetchone():
        raise _Refuse('session_not_found', session_id=sid)
    if _is_purging(con, sid):
        raise _Refuse('session_purging', session_id=sid)
    running = _is_running(con, sid)
    if running and not dry and not allow_running:
        raise _Refuse('session_running', session_id=sid)
    return running


def _columns(con, table):
    return {r[1] for r in con.execute('PRAGMA table_info(%s)' % table)}


def _write_sidecar(sid, snaps):
    d = _sidecar_root() / sid
    d.mkdir(parents=True, exist_ok=True)
    stamp = (time.strftime('%Y%m%d-%H%M%S') + '-%03d-' % (int(time.time() * 1000) % 1000)
             + uuid.uuid4().hex[:4])
    path = d / (stamp + '.json')
    tmp = d / (stamp + '.json.tmp')
    payload = {
        'version': BACKUP_VERSION,
        'session_id': sid,
        'created': time.time(),
        'messages': [{'seq': seq, 'message': row, 'parts': part_rows}
                     for seq, row, part_rows in snaps],
    }
    try:
        with open(tmp, 'w', encoding='utf-8') as fh:
            json.dump(payload, fh, ensure_ascii=False)
            fh.flush()
            os.fsync(fh.fileno())
        os.replace(tmp, path)
    except BaseException:
        _silent_unlink(tmp)
        raise
    try:
        os.chmod(path, 0o600)
    except OSError:
        pass
    return str(path)


def _prune_sidecar(directory, keep=SIDECAR_KEEP):
    try:
        files = sorted(Path(directory).glob('*.json'))
        for p in files[:-keep]:
            _silent_unlink(p)
    except OSError:
        pass


def _append_user_text(con, sid, text):
    now = int(time.time() * 1000)
    max_m = con.execute(
        'SELECT COALESCE(MAX(sequence), -1) FROM message WHERE session_id=?', (sid,)
    ).fetchone()[0]
    # Scoped to the session on purpose: an unscoped MAX() scans the whole multi-GB part table
    # while holding the write lock, and would also borrow another session's sequence number.
    max_p = con.execute(
        'SELECT COALESCE(MAX(sequence), -1) FROM part WHERE session_id=?', (sid,)
    ).fetchone()[0]
    mid = 'msg_' + uuid.uuid4().hex[:8] + '_' + str(uuid.uuid4())
    con.execute(
        'INSERT INTO message (id, session_id, sequence, time_created, time_updated, data)'
        ' VALUES (?,?,?,?,?,?)',
        (mid, sid, max_m + 1, now, now, json.dumps({
            'role': 'user',
            'time': {'created': now},
            'semantics': {
                'origin': 'real_user', 'kind': 'user_prompt',
                'uiVisibility': 'visible',
                'providerVisibility': 'visible',
                'transcriptVisibility': 'visible',
            },
        }, ensure_ascii=False, separators=(',', ':'))),
    )
    pid = 'part_' + uuid.uuid4().hex[:8] + '_' + str(uuid.uuid4())
    con.execute(
        'INSERT INTO part (id, message_id, session_id, sequence, time_created, time_updated, data)'
        ' VALUES (?,?,?,?,?,?,?)',
        (pid, mid, sid, max_p + 1, now, now, json.dumps({
            'type': 'text', 'text': text,
            'time': {'start': now, 'end': now},
        }, ensure_ascii=False)),
    )
    con.execute('UPDATE session SET time_updated=? WHERE id=?', (now, sid))


def cmd_inspect(req):
    sid = _sid(req.get('session_id'))
    if not sid:
        return _err('invalid_session_id')
    tail = req.get('tail', DEFAULT_TAIL)
    if type(tail) is not int or not (1 <= tail <= MAX_TAIL):
        return _err('invalid_tail', max=MAX_TAIL)
    con = connect_ro()
    try:
        if not con.execute(
            'SELECT 1 FROM session WHERE id=? AND time_deleted IS NULL', (sid,)
        ).fetchone():
            return _err('session_not_found', session_id=sid)
        total = con.execute(
            'SELECT COUNT(*) FROM message WHERE session_id=?', (sid,)
        ).fetchone()[0]
        rows = con.execute(
            'SELECT id, sequence, data FROM message WHERE session_id=? AND sequence IS NOT NULL'
            ' ORDER BY sequence DESC LIMIT ?', (sid, tail)
        ).fetchall()
        rows.reverse()
        parts = _parts_for(con, [r['id'] for r in rows])
        out = []
        for r in rows:
            try:
                data = json.loads(r['data'] or '{}')
            except Exception:
                data = {}
            if not isinstance(data, dict):
                data = {}
            texts = []
            has_tool = False
            for _pid, pdata in parts[r['id']]:
                try:
                    pd = json.loads(pdata or '{}')
                except Exception:
                    continue
                if not isinstance(pd, dict):
                    continue
                if pd.get('type') == 'tool':
                    has_tool = True
                elif pd.get('type') == 'text' and pd.get('text'):
                    texts.append(str(pd['text']))
            out.append({
                'seq': int(r['sequence']),
                'role': str(data.get('role') or '?'),
                'sha256': _digest(r['data'], parts[r['id']]),
                'preview': _preview(''.join(texts)),
                'has_tool': has_tool,
            })
        return {
            'ok': True, 'session_id': sid, 'messages': out,
            'total': total, 'truncated': total > len(rows),
            'running': _is_running(con, sid), 'purging': _is_purging(con, sid),
        }
    finally:
        con.close()


def cmd_trim(req):
    sid = _sid(req.get('session_id'))
    if not sid:
        return _err('invalid_session_id')
    seqs = req.get('seqs')
    if not isinstance(seqs, list) or not seqs:
        return _err('no_seqs')
    if any(type(x) is not int or x < 0 for x in seqs):
        return _err('invalid_seqs')
    seqs = sorted(set(seqs))
    if len(seqs) > MAX_DELETE:
        return _err('too_many', max=MAX_DELETE)
    dry = req.get('dry_run', False)
    if not isinstance(dry, bool):
        return _err('invalid_dry_run')
    allow_running = req.get('allow_running', False) is True
    append = req.get('append')
    if append is None:
        append = ''
    if not isinstance(append, str):
        return _err('invalid_append')
    if len(append) > MAX_APPEND_CHARS:
        return _err('append_too_long', max=MAX_APPEND_CHARS)
    expect = req.get('expect')
    if expect is None:
        expect = {}
    if not isinstance(expect, dict) or any(not isinstance(v, str) for v in expect.values()):
        return _err('invalid_expect')
    if not dry:
        missing = [s for s in seqs if str(s) not in expect]
        if missing:
            return _err('expect_required', missing=missing)

    con = connect_ro() if dry else connect_rw()
    backup_file = ''
    committed = False
    deleted = []
    appended = False
    running = False
    try:
        with _tx(con, not dry):
            running = _check_session(con, sid, dry, allow_running)
            snaps = []
            for seq in seqs:
                found = con.execute(
                    'SELECT * FROM message WHERE session_id=? AND sequence=?', (sid, seq)
                ).fetchall()
                if len(found) != 1:
                    raise _Refuse('seq_not_found' if not found else 'seq_ambiguous', seq=seq)
                row = dict(found[0])
                part_rows = [dict(p) for p in con.execute(
                    'SELECT * FROM part WHERE message_id=? ORDER BY sequence, id', (row['id'],)
                ).fetchall()]
                digest = _digest(row['data'], [(p['id'], p['data']) for p in part_rows])
                want = expect.get(str(seq))
                if want is not None and want != digest:
                    raise _Refuse('external_change', seq=seq)
                snaps.append((seq, row, part_rows))
            if not dry:
                backup_file = _write_sidecar(sid, snaps)
                for seq, row, _part_rows in snaps:
                    # foreign_keys is OFF in ZCode's database, so cascade does not happen: delete
                    # the parts explicitly before the message.
                    con.execute('DELETE FROM part WHERE message_id=?', (row['id'],))
                    cur = con.execute('DELETE FROM message WHERE id=?', (row['id'],))
                    if cur.rowcount != 1:
                        raise _Refuse('delete_mismatch', seq=seq)
                    deleted.append(seq)
                if append.strip():
                    _append_user_text(con, sid, append)
                    appended = True
        committed = True
    except BaseException:
        if backup_file and not committed:
            _silent_unlink(backup_file)
        raise
    finally:
        con.close()
    if backup_file:
        _prune_sidecar(Path(backup_file).parent)
    return {
        'ok': True, 'session_id': sid, 'dry_run': dry, 'running': running,
        'deleted': deleted, 'appended': appended,
        'backup': backup_file, 'changed': bool(deleted or appended),
    }


def cmd_restore(req):
    sid = _sid(req.get('session_id'))
    if not sid:
        return _err('invalid_session_id')
    backup = req.get('backup')
    if not isinstance(backup, str) or not backup.strip():
        return _err('invalid_backup')
    dry = req.get('dry_run', False)
    if not isinstance(dry, bool):
        return _err('invalid_dry_run')
    allow_running = req.get('allow_running', False) is True
    path = Path(backup).resolve()
    root = (_sidecar_root() / sid).resolve()
    if path.parent != root or path.suffix != '.json' or not path.is_file():
        return _err('backup_not_found')
    try:
        payload = json.loads(path.read_text(encoding='utf-8'))
    except Exception as exc:
        return _err('bad_backup', message=str(exc)[:200])
    if (not isinstance(payload, dict) or payload.get('version') != BACKUP_VERSION
            or payload.get('session_id') != sid or not isinstance(payload.get('messages'), list)):
        return _err('bad_backup', message='unexpected format')

    con = connect_ro() if dry else connect_rw()
    restored = []
    try:
        with _tx(con, not dry):
            _check_session(con, sid, dry, allow_running)
            mcols = _columns(con, 'message')
            pcols = _columns(con, 'part')
            for item in payload['messages']:
                row = item.get('message') if isinstance(item, dict) else None
                parts = item.get('parts') if isinstance(item, dict) else None
                if not isinstance(row, dict) or not isinstance(parts, list):
                    raise _Refuse('bad_backup', message='malformed item')
                if row.get('session_id') != sid or not set(row) <= mcols or 'id' not in row:
                    raise _Refuse('bad_backup', message='message columns')
                for p in parts:
                    if (not isinstance(p, dict) or not set(p) <= pcols or 'id' not in p
                            or p.get('message_id') != row['id']):
                        raise _Refuse('bad_backup', message='part columns')
                clash = con.execute(
                    'SELECT 1 FROM message WHERE id=? OR (session_id=? AND sequence=?)',
                    (row['id'], sid, row.get('sequence'))).fetchone()
                if clash:
                    raise _Refuse('conflict', seq=row.get('sequence'))
                for p in parts:
                    if con.execute('SELECT 1 FROM part WHERE id=?', (p['id'],)).fetchone():
                        raise _Refuse('conflict', seq=row.get('sequence'))
                if not dry:
                    cols = list(row)
                    con.execute(
                        'INSERT INTO message (%s) VALUES (%s)'
                        % (','.join(cols), ','.join('?' * len(cols))),
                        [row[c] for c in cols])
                    for p in parts:
                        pc = list(p)
                        con.execute(
                            'INSERT INTO part (%s) VALUES (%s)'
                            % (','.join(pc), ','.join('?' * len(pc))),
                            [p[c] for c in pc])
                restored.append(row.get('sequence'))
    finally:
        con.close()
    return {'ok': True, 'session_id': sid, 'dry_run': dry, 'restored': restored}


def help_msg():
    return {
        'ok': True,
        'purpose': 'Headless ZCode session hygiene for the gateway; no GUI, no full-db backup.',
        'commands': ['inspect', 'trim', 'restore', 'help'],
        'limits': {
            'max_delete': MAX_DELETE, 'default_tail': DEFAULT_TAIL, 'max_tail': MAX_TAIL,
            'max_append_chars': MAX_APPEND_CHARS, 'dry_run': True,
            'external_change_guard': True, 'sidecar_keep': SIDECAR_KEEP,
        },
        'note': 'Removing old context does not bypass safety checks; identical text is checked again.',
    }


COMMANDS = {'inspect': cmd_inspect, 'trim': cmd_trim, 'restore': cmd_restore}


def dispatch(req):
    cmd = req.get('cmd')
    cmd = 'help' if cmd in (None, '') else str(cmd).strip().lower()
    if cmd == 'help':
        return help_msg()
    fn = COMMANDS.get(cmd)
    if fn is None:
        return _err('unknown_cmd', cmd=cmd[:40], commands=sorted(COMMANDS) + ['help'])
    if _IMPORT_ERROR:
        return _err('adm_import_failed', message=_IMPORT_ERROR)
    _apply_override()
    try:
        return fn(req)
    except _Refuse as refusal:
        return refusal.payload
    except sqlite3.OperationalError as exc:
        text = str(exc)
        low = text.lower()
        kind = 'db_locked' if ('locked' in low or 'busy' in low) else 'sqlite_error'
        return _err(kind, message=text[:300])
    except sqlite3.Error as exc:
        return _err('sqlite_error', message=str(exc)[:300])
    except OSError as exc:
        return _err('io_error', message=str(exc)[:300])
    except Exception as exc:
        return _err('exception', message=(type(exc).__name__ + ': ' + str(exc))[:300])


def main():
    real_out = sys.stdout
    sys.stdout = sys.stderr  # stray prints from imported modules must not corrupt the JSON channel
    try:
        raw = sys.stdin.buffer.read(MAX_REQUEST_BYTES + 1)
        if len(raw) > MAX_REQUEST_BYTES:
            out = _err('request_too_large', max=MAX_REQUEST_BYTES)
        else:
            text = raw.decode('utf-8')
            req = json.loads(text) if text.strip() else {}
            if isinstance(req, dict):
                out = dispatch(req)
            else:
                out = _err('bad_request', message='request must be a JSON object')
    except Exception as exc:
        out = _err('bad_request', message=str(exc)[:300])
    finally:
        sys.stdout = real_out
    real_out.write(json.dumps(out, ensure_ascii=True))
    real_out.flush()


if __name__ == '__main__':
    main()
