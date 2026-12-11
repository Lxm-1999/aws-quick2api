import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';

/**
 * Static tripwire, NOT a security proof. It pins where the file-level session cleanup may be reached from,
 * so a future change that widens it (another caller, another client's session files) turns this red and
 * has to be justified. The behaviour itself is covered by zcode-auto-trim-failover.test.ts.
 */
const SRC = path.resolve(process.cwd(), 'src');

function walk(dir: string, out: string[] = []): string[] {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else if (e.isFile() && p.endsWith('.ts')) out.push(p);
  }
  return out;
}

const rel = (p: string): string => path.relative(process.cwd(), p).split(path.sep).join('/');
const FILES = walk(SRC).map((p) => ({ file: rel(p), text: fs.readFileSync(p, 'utf8') }));
const filesWhere = (re: RegExp): string[] => FILES.filter((f) => re.test(f.text)).map((f) => f.file).sort();
const textOf = (file: string): string => {
  const f = FILES.find((x) => x.file === file);
  assert.ok(f, `${file} must exist`);
  return f.text;
};

const HYGIENE = 'src/core/zcode-session-hygiene.ts';
const FAILOVER = 'src/core/engine/turn-failover.ts';

describe('zcode file-level cleanup scope (static tripwire)', () => {
  it('only turn-failover imports the session hygiene module', () => {
    assert.deepEqual(filesWhere(/from\s+['"][^'"]*zcode-session-hygiene(?:\.js)?['"]/), [FAILOVER]);
  });

  it('only the hygiene module refers to the bridge or CLI scripts', () => {
    assert.deepEqual(filesWhere(/gw_bridge|gw_cli/), [HYGIENE]);
  });

  it('the hygiene module names no other client directory or store', () => {
    assert.ok(
      !/\.claude|\.codex|\.gemini|\.cline|\.goose|\.config[\\/]opencode|claude_store|codex_store/.test(textOf(HYGIENE)),
    );
  });

  it('turn-failover calls the cleanup only behind the gate, and passes the client kind', () => {
    const text = textOf(FAILOVER);
    assert.ok(text.includes('evaluateTrimGate(turn)'));
    assert.ok(text.includes('gate.allowed'));
    assert.ok(/autoTrimFilteredSession\(turn\.zcodeSessionId,\s*\{[^}]*clientKind:\s*callerKind/.test(text));
  });

  it('server.ts sets clientKind in the same block that sets zcodeSessionId', () => {
    assert.ok(
      /turn\.zcodeSessionId = raw\.trim\(\);\s*turn\.clientKind = detectClientKind\(/.test(textOf('src/server.ts')),
    );
  });

  it('clientKind stays out of everything except the files that need it', () => {
    const allowed = [
      'src/core/engine/turn-failover.ts',
      'src/core/types.ts',
      'src/core/zcode-session-hygiene.ts',
      'src/core/zcode-trim-gate.ts',
      'src/server.ts',
    ];
    for (const f of filesWhere(/clientKind/)) assert.ok(allowed.includes(f), `${f} must not use clientKind`);
    for (const f of FILES) {
      for (const line of f.text.split('\n')) {
        assert.ok(!(line.includes('conversationKey') && line.includes('clientKind')), `${f.file}: ${line.trim()}`);
      }
    }
  });

  it('the pure helper modules do no I/O and import only types', () => {
    for (const f of ['src/core/zcode-trim-gate.ts', 'src/core/client-rewind-hint.ts']) {
      const text = textOf(f);
      assert.ok(!/node:(fs|child_process|net|http)/.test(text), f);
      for (const line of text.split('\n')) {
        if (/^import\s/.test(line)) assert.ok(/^import type\s/.test(line), `${f}: ${line}`);
      }
    }
    assert.ok(!/node:(fs|child_process|net|http)/.test(textOf('src/core/client-detect.ts')));
  });
});
