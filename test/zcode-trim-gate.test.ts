import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { ClientKind } from '../src/core/client-detect.js';
import type { NormalizedTool, ToolChoiceMode } from '../src/core/types.js';
import { classifyTail, evaluateTrimGate, type TailKind, type TailShape } from '../src/core/zcode-trim-gate.js';

/**
 * Every request body below is built from the protocol adapters' source (anthropic.ts, openai-chat.ts,
 * openai-responses.ts) and the protocol contracts. None of them is a captured real client request.
 */
type Item = Record<string, unknown>;
const SENTINEL = 'SENTINEL-TEXT-MUST-NEVER-LEAK';

const user = (text = 'q'): Item => ({ role: 'user', content: text });
const assistant = (text = 'a'): Item => ({ role: 'assistant', content: text });

// Anthropic Messages
const aToolUse = (type = 'tool_use'): Item => ({
  role: 'assistant',
  content: [{ type: 'text', text: 'calling' }, { type, id: 't1', name: 'Read', input: {} }],
});
const aToolResult = (): Item => ({ role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'r' }] });

// OpenAI Chat Completions
const cToolCalls = (): Item => ({
  role: 'assistant',
  content: null,
  tool_calls: [{ id: 'c1', type: 'function', function: { name: 'Read', arguments: '{}' } }],
});
const cTool = (): Item => ({ role: 'tool', tool_call_id: 'c1', content: 'r' });

// OpenAI Responses
const rMsg = (role: string): Item => ({ type: 'message', role, content: 'x' });
const rCall = (type = 'function_call'): Item => ({ type, call_id: 'r1', name: 'Read', arguments: '{}' });
const rOut = (type = 'function_call_output'): Item => ({ type, call_id: 'r1', output: 'r' });

const messages = (...m: unknown[]): Record<string, unknown> => ({ messages: m });
const input = (...m: unknown[]): Record<string, unknown> => ({ input: m });

type Row = [name: string, body: unknown, expected: TailShape];
function check(rows: Row[]): void {
  for (const [name, body, expected] of rows) assert.equal(classifyTail(body).shape, expected, name);
}

describe('classifyTail: Anthropic messages', () => {
  it('table', () => {
    check([
      ['[user]', messages(user()), 'fresh'],
      ['[user, assistant text, user]', messages(user(), assistant(), user()), 'fresh'],
      ['[user, assistant tool_use, user tool_result]', messages(user(), aToolUse(), aToolResult()), 'after_tool_use'],
      [
        'tool loop finished, then a new user turn',
        messages(user(), aToolUse(), aToolResult(), assistant(), user()),
        'fresh',
      ],
      [
        'tool_result followed by a synthetic user text',
        messages(user(), aToolUse(), aToolResult(), user('synthetic')),
        'after_tool_use',
      ],
      ['server_tool_use then user (conservative)', messages(user(), aToolUse('server_tool_use'), user()), 'after_tool_use'],
      ['mcp_tool_use as the last assistant', messages(user(), aToolUse('mcp_tool_use')), 'after_tool_use'],
      ['assistant prefill (last entry is assistant text)', messages(user(), assistant()), 'unreadable'],
    ]);
  });

  it('reports the tail kinds from the end, at most 4', () => {
    assert.deepEqual(classifyTail(messages(user(), aToolUse(), aToolResult())).tailKinds, [
      'tool_result',
      'assistant_tool',
      'user',
    ]);
    assert.deepEqual(classifyTail(messages(user(), assistant(), user())).tailKinds, ['user', 'assistant', 'user']);
  });
});

describe('classifyTail: OpenAI Chat messages', () => {
  it('table (the mid-loop case is the one a content-block-only rule would wave through)', () => {
    check([
      ['[system, user]', messages({ role: 'system', content: 's' }, user()), 'fresh'],
      [
        '[system, user, assistant(content:null, tool_calls), tool]',
        messages({ role: 'system', content: 's' }, user(), cToolCalls(), cTool()),
        'after_tool_use',
      ],
      ['tool results then a user interjection', messages(user(), cToolCalls(), cTool(), cTool(), user()), 'after_tool_use'],
      ['tool loop finished, then a new user turn', messages(user(), cToolCalls(), cTool(), assistant(), user()), 'fresh'],
      [
        'assistant with an empty tool_calls array and text',
        messages(user(), { role: 'assistant', content: 'hi', tool_calls: [] }, user()),
        'fresh',
      ],
      [
        'legacy function_call followed by a function-role result',
        messages(
          user(),
          { role: 'assistant', content: null, function_call: { name: 'Read', arguments: '{}' } },
          { role: 'function', name: 'Read', content: 'r' },
        ),
        'after_tool_use',
      ],
      [
        'a trailing system notice after the tool result is skipped',
        messages(user(), cToolCalls(), cTool(), { role: 'system', content: 'notice' }),
        'after_tool_use',
      ],
      ['tool call without a result yet', messages(user(), cToolCalls()), 'after_tool_use'],
    ]);
  });
});

describe('classifyTail: OpenAI Responses input', () => {
  it('table', () => {
    check([
      ['input is a string', { input: 'hi' }, 'unreadable'],
      ['[system message, user message]', input(rMsg('system'), rMsg('user')), 'fresh'],
      ['[user, function_call, function_call_output]', input(rMsg('user'), rCall(), rOut()), 'after_tool_use'],
      ['[user, reasoning, function_call]', input(rMsg('user'), { type: 'reasoning' }, rCall()), 'after_tool_use'],
      [
        'tool loop finished, then a new user turn',
        input(rMsg('user'), rCall(), rOut(), rMsg('assistant'), rMsg('user')),
        'fresh',
      ],
      [
        'local_shell_call + shell_call_output',
        input(rMsg('user'), rCall('local_shell_call'), rOut('shell_call_output')),
        'after_tool_use',
      ],
      ['server-side web_search_call (conservative)', input(rMsg('user'), { type: 'web_search_call' }), 'after_tool_use'],
      ['unknown entry {foo:1}', input({ foo: 1 }), 'unreadable'],
      ['compaction entry only', input({ type: 'compaction' }), 'unreadable'],
      ['unknown entry before any verdict', input({ type: 'compaction' }, rMsg('user')), 'unreadable'],
    ]);
  });
});

describe('classifyTail: boundaries fail closed', () => {
  it('bodies it cannot read are unreadable', () => {
    check([
      ['undefined', undefined, 'unreadable'],
      ['null', null, 'unreadable'],
      ['empty object', {}, 'unreadable'],
      ['messages is not an array', { messages: 'x' }, 'unreadable'],
      ['empty messages', messages(), 'unreadable'],
      ['only a system message', messages({ role: 'system', content: 's' }), 'unreadable'],
      ['unknown role at the tail', messages(user(), { role: 'ipython', content: 'x' }), 'unreadable'],
    ]);
  });

  it('non-object entries are skipped', () => {
    check([['junk between and after', messages(user(), assistant(), 'junk', user(), null, 42), 'fresh']]);
  });

  it('an unknown entry met after the verdict stops the scan without changing it', () => {
    check([
      [
        'verdict from the tail, unknown further back',
        messages({ role: 'ipython', content: 'x' }, cToolCalls(), cTool()),
        'after_tool_use',
      ],
    ]);
  });

  it('tailKinds has at most 4 entries drawn from the four enumerated values', () => {
    const body = messages(user(), assistant(), user(), assistant(), user(), assistant(), user());
    const r = classifyTail(body);
    assert.equal(r.shape, 'fresh');
    assert.ok(r.tailKinds.length <= 4);
    const allowed = new Set<TailKind>(['user', 'assistant', 'assistant_tool', 'tool_result']);
    for (const k of r.tailKinds) assert.ok(allowed.has(k), k);
  });

  it('never returns any message text', () => {
    const body = messages(
      user(SENTINEL),
      { role: 'assistant', content: [{ type: 'tool_use', id: SENTINEL, name: SENTINEL, input: { a: SENTINEL } }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: SENTINEL, content: SENTINEL }] },
    );
    assert.ok(!JSON.stringify(classifyTail(body)).includes(SENTINEL));
    const gate = evaluateTrimGate({ clientKind: 'zcode', tools: [], toolChoice: 'auto', rawBody: body });
    assert.ok(!JSON.stringify(gate).includes(SENTINEL));
  });
});

describe('evaluateTrimGate', () => {
  const TOOL: NormalizedTool = { name: 'Read', description: 'Read a file', inputSchema: { type: 'object', properties: {} } };
  const BODIES: Record<TailShape, Record<string, unknown>> = {
    fresh: messages(user()),
    after_tool_use: messages(user(), cToolCalls(), cTool()),
    unreadable: {},
  };
  const KINDS: Array<ClientKind | undefined> = ['zcode', 'claude-code', 'codex', 'unknown', undefined];
  const TOOL_SETS: NormalizedTool[][] = [[], [TOOL]];
  const CHOICES: ToolChoiceMode[] = ['auto', 'none'];
  const TAILS: TailShape[] = ['fresh', 'after_tool_use', 'unreadable'];

  it('only (zcode, tools declared, tool_choice not none, fresh tail) is allowed; earlier conditions win', () => {
    let allowedCount = 0;
    for (const clientKind of KINDS) {
      for (const tools of TOOL_SETS) {
        for (const toolChoice of CHOICES) {
          for (const tail of TAILS) {
            const label = `${String(clientKind)} tools=${tools.length} choice=${String(toolChoice)} tail=${tail}`;
            const r = evaluateTrimGate({ clientKind, tools, toolChoice, rawBody: BODIES[tail] });
            const expected =
              (clientKind ?? 'unknown') !== 'zcode'
                ? 'not_zcode'
                : !(tools.length > 0 && toolChoice !== 'none')
                  ? 'no_tools'
                  : tail === 'unreadable'
                    ? 'tail_unreadable'
                    : tail === 'after_tool_use'
                      ? 'tool_loop_tail'
                      : undefined;
            assert.equal(r.reason, expected, label);
            assert.equal(r.allowed, expected === undefined, label);
            assert.equal(r.tail, tail, label);
            assert.ok(Array.isArray(r.tailKinds), label);
            if (r.allowed) allowedCount += 1;
          }
        }
      }
    }
    assert.equal(allowedCount, 1);
  });

  it('a forced tool choice still counts as tools being active', () => {
    const r = evaluateTrimGate({
      clientKind: 'zcode',
      tools: [TOOL],
      toolChoice: { type: 'tool', name: 'Read' },
      rawBody: BODIES.fresh,
    });
    assert.equal(r.allowed, true);
  });

  it('a missing clientKind is treated as unknown', () => {
    const r = evaluateTrimGate({ clientKind: undefined, tools: [TOOL], toolChoice: 'auto', rawBody: BODIES.fresh });
    assert.equal(r.allowed, false);
    assert.equal(r.reason, 'not_zcode');
  });
});
