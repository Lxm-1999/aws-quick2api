import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { UA_LABEL_TO_KIND, ZCODE_UA, detectClientKind } from '../src/core/client-detect.js';
import { classifyClient } from '../src/utils/user-agent.js';

// Real ZCode user agents (request-traces.json, ZCode records: 498 entries, all anthropic-messages).
const REAL_ZCODE_UAS = [
  'ZCode/4.2.0 ai-sdk/provider-utils/4.0.27 runtime/node.js/24',
  'ZCode/4.2.0 ai/6.0.193 ai-sdk/provider-utils/4.0.27 runtime/node.js/24',
];

describe('detectClientKind: ZCode', () => {
  it('both real ZCode user agents are zcode', () => {
    for (const ua of REAL_ZCODE_UAS) assert.equal(detectClientKind(ua), 'zcode', ua);
  });

  it('the ZCode rule must run before classifyClient, which labels a real ZCode UA "AI SDK"', () => {
    for (const ua of REAL_ZCODE_UAS) assert.equal(classifyClient(ua), 'AI SDK', ua);
  });

  it('the ZCode rule is anchored at the start of the header', () => {
    assert.equal(detectClientKind('zcode/4.2.0'), 'zcode');
    for (const ua of [
      'Mozilla/5.0 ZCode/4.2.0',
      'notZCode/1.0',
      'node',
      'ai-sdk/provider-utils/4.0.27 runtime/node.js/24',
      '',
    ]) {
      assert.equal(detectClientKind(ua), 'unknown', ua);
    }
    assert.equal(detectClientKind(undefined), 'unknown');
    assert.ok(ZCODE_UA.test('ZCode/1'));
    assert.ok(!ZCODE_UA.test('xZCode/1'));
  });
});

describe('detectClientKind: header shapes', () => {
  it('accepts a string, an array (first element) and a missing header', () => {
    assert.equal(detectClientKind(REAL_ZCODE_UAS[0]), 'zcode');
    assert.equal(detectClientKind([REAL_ZCODE_UAS[0]!, 'curl/8.0']), 'zcode');
    assert.equal(detectClientKind(['curl/8.0', REAL_ZCODE_UAS[0]!]), 'unknown');
    assert.equal(detectClientKind([]), 'unknown');
    assert.equal(detectClientKind(undefined), 'unknown');
  });

  it('a ZCode UA longer than the 160-character cap is truncated and still zcode', () => {
    assert.equal(detectClientKind('ZCode/4.2.0 ' + 'x'.repeat(500)), 'zcode');
  });

  it('the result is always one of the four enumerated strings', () => {
    const allowed = new Set(['zcode', 'claude-code', 'codex', 'unknown']);
    for (const ua of [...REAL_ZCODE_UAS, 'claude-cli/2.1', 'codex_cli_rs/0.1', 'curl/8.0', '', 'x'.repeat(1000)]) {
      assert.ok(allowed.has(detectClientKind(ua)), ua);
    }
  });
});

describe('detectClientKind: Claude Code and Codex', () => {
  // These two UA strings are hand-built fixtures matching the classifyClient regexes; they are NOT real
  // client UAs (no real sample was available), so the dedicated hints may never fire in production.
  it('UA_LABEL_TO_KIND keys equal what classifyClient actually returns', () => {
    assert.equal(classifyClient('claude-cli/2.1'), 'Claude Code');
    assert.equal(classifyClient('codex_cli_rs/0.1'), 'Codex');
    assert.equal(UA_LABEL_TO_KIND[classifyClient('claude-cli/2.1')], 'claude-code');
    assert.equal(UA_LABEL_TO_KIND[classifyClient('codex_cli_rs/0.1')], 'codex');
    assert.deepEqual(Object.keys(UA_LABEL_TO_KIND).sort(), ['Claude Code', 'Codex']);
    assert.equal(detectClientKind('claude-cli/2.1'), 'claude-code');
    assert.equal(detectClientKind('codex_cli_rs/0.1'), 'codex');
  });
});

describe('detectClientKind: nothing else is mapped, and nothing but the UA is read', () => {
  it('other coding clients and generic HTTP clients are unknown', () => {
    for (const ua of [
      'Cline/3.0',
      'RooCode/3.0',
      'opencode/1.0',
      'Kilo Code/1.0',
      'Cursor/0.4',
      'curl/8.0',
      'OpenAI/JS 4.0',
      'Mozilla/5.0 (Windows NT 10.0)',
    ]) {
      assert.equal(detectClientKind(ua), 'unknown', ua);
    }
  });

  it('the module does not read client profiles or prompt text', () => {
    const src = fs.readFileSync(path.resolve(process.cwd(), 'src/core/client-detect.ts'), 'utf8');
    assert.ok(!/client-profiles|systemPrompt|You are/.test(src));
  });
});
