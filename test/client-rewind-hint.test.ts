import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { ClientKind } from '../src/core/client-detect.js';
import {
  REWIND_HINTS,
  REWIND_HINT_MARKER,
  appendRewindHint,
  buildRewindHint,
} from '../src/core/client-rewind-hint.js';

const GENERIC = buildRewindHint(undefined);
const ALL_KINDS: Array<ClientKind | undefined> = [
  'claude-code',
  'codex',
  'zcode',
  'unknown',
  undefined,
  ...(['cline', 'goose', 'gemini-cli', 'opencode', 'roo-code'] as unknown as ClientKind[]),
];
// The generic block must name no command, shortcut or menu.
const COMMAND_WORDS = /rewind|\/undo|redo|Esc|Ctrl|Restore|Rewind|Checkpoint|--edit|--fork/;
const REPHRASE_WORDS = /rephrase|reword|改写措辞|再次被检查|checked again/i;
const count = (s: string, sub: string): number => s.split(sub).length - 1;

describe('REWIND_HINTS table', () => {
  it('has exactly claude-code and codex: adding a client must come with evidence for its UA signal', () => {
    assert.deepEqual(Object.keys(REWIND_HINTS).sort(), ['claude-code', 'codex']);
  });

  it('claude-code block names /rewind, Restore conversation and Esc, and neither Restore code nor /undo', () => {
    const block = buildRewindHint('claude-code');
    for (const w of ['/rewind', 'Restore conversation', 'Esc', '先发一条新消息再退出']) assert.ok(block.includes(w), w);
    for (const w of ['Restore code', '/undo']) assert.ok(!block.includes(w), w);
  });

  it('codex block names Esc and fork, and neither Restore nor /new', () => {
    const block = buildRewindHint('codex');
    for (const w of ['Esc', 'fork']) assert.ok(block.includes(w), w);
    for (const w of ['Restore', '/new']) assert.ok(!block.includes(w), w);
  });

  it('every entry records where its wording came from', () => {
    for (const entry of Object.values(REWIND_HINTS)) assert.ok(entry!.source.includes('http'));
  });
});

describe('marker de-duplication is structural', () => {
  it('the marker carries both languages and names no command', () => {
    assert.ok(REWIND_HINT_MARKER.includes('可选') && REWIND_HINT_MARKER.includes('Optional'));
    assert.ok(!COMMAND_WORDS.test(REWIND_HINT_MARKER));
    assert.ok(!/undo/i.test(REWIND_HINT_MARKER));
  });

  it('every kind yields a block with the marker exactly once', () => {
    for (const k of ALL_KINDS) assert.equal(count(buildRewindHint(k), REWIND_HINT_MARKER), 1, String(k));
  });

  it('appending twice, or with a different kind afterwards, changes nothing', () => {
    const m = 'base message';
    for (const k of ALL_KINDS) {
      const once = appendRewindHint(m, k);
      assert.equal(appendRewindHint(once, k), once, String(k));
      for (const k2 of ALL_KINDS) assert.equal(appendRewindHint(once, k2), once, `${String(k)} then ${String(k2)}`);
    }
  });

  it('a message without the marker gets the block appended after the original text', () => {
    assert.equal(appendRewindHint('x', 'codex'), 'x' + buildRewindHint('codex'));
  });
});

describe('block shape and the generic fallback', () => {
  it('each block starts with two newlines, has one non-empty zh and en line, no trailing space, <= 700 chars', () => {
    for (const k of ALL_KINDS) {
      const block = buildRewindHint(k);
      assert.ok(block.startsWith('\n\n'), String(k));
      assert.equal(block, block.trimEnd(), String(k));
      assert.ok(block.length <= 700, `${String(k)} is ${block.length} chars`);
      const lines = block.split('\n');
      assert.equal(lines.length, 5, String(k));
      assert.equal(lines[2], REWIND_HINT_MARKER);
      assert.ok(/[\u4e00-\u9fff]/.test(lines[3]!) && /[A-Za-z]/.test(lines[4]!), String(k));
    }
  });

  it('no block leaks internals', () => {
    for (const k of ALL_KINDS) {
      const block = buildRewindHint(k);
      for (const w of ['vendor/', 'gw_cli', 'gw_bridge', 'sess_', 'x-session-id']) assert.ok(!block.includes(w), `${String(k)} ${w}`);
    }
  });

  it('unknown, zcode, undefined and kinds outside the table all get the generic block', () => {
    for (const k of ALL_KINDS) {
      if (k === 'claude-code' || k === 'codex') continue;
      assert.equal(buildRewindHint(k), GENERIC, String(k));
    }
    assert.notEqual(buildRewindHint('claude-code'), GENERIC);
    assert.notEqual(buildRewindHint('codex'), GENERIC);
  });

  it('the generic block names no command, shortcut, menu or Edit', () => {
    assert.ok(!COMMAND_WORDS.test(GENERIC));
    assert.ok(!/\bEdit\b/.test(GENERIC));
  });

  it('no block talks about rewording or being checked again', () => {
    for (const k of ALL_KINDS) assert.ok(!REPHRASE_WORDS.test(buildRewindHint(k)), String(k));
  });
});
