#!/usr/bin/env python3
"""Manual ZCode session hygiene CLI built on gw_bridge.py (same safety rules, no GUI).

  python -X utf8 gw_cli.py inspect SESSION [--tail N]
  python -X utf8 gw_cli.py trim    SESSION --seq N [--seq M ...] [--append TEXT] [--apply] [--allow-running]
  python -X utf8 gw_cli.py restore SESSION BACKUP_JSON [--apply] [--allow-running]

trim and restore are DRY-RUN unless --apply is given. trim fetches the current sha256 of every
target with `inspect` and passes it as the external-change guard, so a message that changed in
between is refused. Removing context never bypasses safety checks: identical text is checked again.
Exit code: 0 on ok, 1 on a refused/failed command, 2 on bad arguments.
"""
from __future__ import annotations

import argparse
import contextlib
import json
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))

import gw_bridge  # noqa: E402


def _call(req):
    with contextlib.redirect_stdout(sys.stderr):
        return gw_bridge.dispatch(req)


def _emit(obj):
    sys.stdout.write(json.dumps(obj, ensure_ascii=False, indent=2) + '\n')
    return 0 if obj.get('ok') else 1


def _session(raw):
    s = raw.strip()
    return s if s.startswith('sess_') else 'sess_' + s


def cmd_inspect(args):
    return _emit(_call({'cmd': 'inspect', 'session_id': _session(args.session), 'tail': args.tail}))


def cmd_trim(args):
    sid = _session(args.session)
    ins = _call({'cmd': 'inspect', 'session_id': sid, 'tail': gw_bridge.MAX_TAIL})
    if not ins.get('ok'):
        return _emit(ins)
    by_seq = {m['seq']: m for m in ins.get('messages', [])}
    missing = sorted(set(s for s in args.seq if s not in by_seq))
    if missing:
        return _emit({'ok': False, 'error': 'seq_not_found', 'missing': missing})
    seqs = sorted(set(args.seq))
    req = {
        'cmd': 'trim', 'session_id': sid, 'seqs': seqs,
        'expect': {str(s): by_seq[s]['sha256'] for s in seqs},
        'dry_run': not args.apply, 'allow_running': bool(args.allow_running),
    }
    if args.append:
        req['append'] = args.append
    return _emit(_call(req))


def cmd_restore(args):
    return _emit(_call({
        'cmd': 'restore', 'session_id': _session(args.session), 'backup': args.backup,
        'dry_run': not args.apply, 'allow_running': bool(args.allow_running),
    }))


def build_parser():
    p = argparse.ArgumentParser(prog='gw_cli.py', description='Manual ZCode session hygiene (dry-run by default).')
    sub = p.add_subparsers(dest='command', required=True)
    a = sub.add_parser('inspect', help='list messages with sha256 and has_tool')
    a.add_argument('session')
    a.add_argument('--tail', type=int, default=gw_bridge.DEFAULT_TAIL)
    a.set_defaults(fn=cmd_inspect)
    t = sub.add_parser('trim', help='delete messages by seq (dry-run unless --apply)')
    t.add_argument('session')
    t.add_argument('--seq', type=int, action='append', required=True)
    t.add_argument('--append', default='')
    t.add_argument('--apply', action='store_true')
    t.add_argument('--allow-running', action='store_true')
    t.set_defaults(fn=cmd_trim)
    r = sub.add_parser('restore', help='put back rows from a sidecar backup (dry-run unless --apply)')
    r.add_argument('session')
    r.add_argument('backup')
    r.add_argument('--apply', action='store_true')
    r.add_argument('--allow-running', action='store_true')
    r.set_defaults(fn=cmd_restore)
    return p


def main(argv=None):
    args = build_parser().parse_args(argv)
    return args.fn(args)


if __name__ == '__main__':
    sys.exit(main())
