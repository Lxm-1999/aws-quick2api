#!/usr/bin/env python3
"""Read-only text scanner for the untrusted minified JS bundle.

Usage:
  python -I _scan_bundle_text.py <bundle> count <pat1> <pat2> ...
  python -I _scan_bundle_text.py <bundle> ctx <window> <max_hits> <pat1> <pat2> ...
  python -I _scan_bundle_text.py <bundle> regex <window> <max_hits> <regex1> ...

The bundle is opened with encoding utf-8, errors=replace, and NEVER executed.
"""
import sys
import re
import io

try:
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
except Exception:
    pass

path = sys.argv[1]
mode = sys.argv[2]
with open(path, "r", encoding="utf-8", errors="replace") as f:
    text = f.read()

if mode == "count":
    for pat in sys.argv[3:]:
        print("%-45s %d" % (pat, text.count(pat)))
    sys.exit(0)

if mode == "ctx":
    win = int(sys.argv[3])
    maxhits = int(sys.argv[4])
    pats = sys.argv[5:]
    for pat in pats:
        print("\n" + "=" * 100)
        print("PATTERN: %r  total=%d" % (pat, text.count(pat)))
        print("=" * 100)
        start = 0
        n = 0
        while n < maxhits:
            i = text.find(pat, start)
            if i < 0:
                break
            n += 1
            a = max(0, i - win)
            b = min(len(text), i + len(pat) + win)
            print("\n--- hit #%d @%d ---" % (n, i))
            print(text[a:b].replace("\n", "\\n"))
            start = i + len(pat)
        if n >= maxhits and text.find(pat, start) >= 0:
            print("\n... TRUNCATED at %d hits" % maxhits)
    sys.exit(0)

if mode == "regex":
    win = int(sys.argv[3])
    maxhits = int(sys.argv[4])
    pats = sys.argv[5:]
    for pat in pats:
        print("\n" + "=" * 100)
        print("REGEX: %r" % pat)
        print("=" * 100)
        try:
            rx = re.compile(pat)
        except Exception as e:
            print("BAD REGEX", e)
            continue
        n = 0
        for m in rx.finditer(text):
            n += 1
            if n > maxhits:
                print("\n... TRUNCATED at %d hits" % maxhits)
                break
            i = m.start()
            a = max(0, i - win)
            b = min(len(text), m.end() + win)
            print("\n--- hit #%d @%d (%r) ---" % (n, i, m.group(0)[:120]))
            print(text[a:b].replace("\n", "\\n"))
    sys.exit(0)

print("unknown mode", mode)
sys.exit(2)
