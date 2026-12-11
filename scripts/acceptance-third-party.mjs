/**
 * Acceptance gate for third-party clients.
 *
 * Checks the contracts a client actually depends on, against a running gateway: the five protocol
 * paths, tool_use round-tripping, max_tokens, stop_sequences, the Anthropic error envelope, the
 * streaming event sequence, and the model list. Exits non-zero on the first failure count.
 *
 *   node scripts/acceptance-third-party.mjs <sk-aq-...> [baseUrl]
 *
 * Everything it asserts was verified by hand on 2026-12-11 against this deployment; the script keeps
 * those checks re-runnable after a config change or an upgrade.
 */
const KEY = process.argv[2];
const base = process.argv[3] || 'http://127.0.0.1:3456';
const H = { 'content-type': 'application/json', 'x-api-key': KEY, 'anthropic-version': '2023-06-01' };
const O = { 'content-type': 'application/json', authorization: `Bearer ${KEY}` };
const tools = [{ name: 'Bash', description: 'run', input_schema: { type: 'object', properties: { command: { type: 'string' } }, required: ['command'] } }];
let pass = 0, fail = 0;
const check = (name, ok, detail = '') => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ' — ' + detail : ''}`); ok ? pass++ : fail++; };

async function post(path, headers, body) {
  const t0 = Date.now();
  const r = await fetch(base + path, { method: 'POST', headers, body: JSON.stringify(body) });
  const txt = await r.text();
  return { status: r.status, txt, ms: Date.now() - t0, headers: r.headers };
}

// 1. 五协议
for (const [n, p, h, b] of [
  ['anthropic-messages', '/v1/messages', H, { model: 'quick-balanced', max_tokens: 32, messages: [{ role: 'user', content: 'Say OK' }] }],
  ['openai-chat', '/v1/chat/completions', O, { model: 'quick-balanced', max_tokens: 32, messages: [{ role: 'user', content: 'Say OK' }] }],
  ['openai-responses', '/v1/responses', O, { model: 'quick-balanced', max_output_tokens: 32, input: 'Say OK' }],
  ['bedrock-converse', '/model/quick-balanced/converse', O, { messages: [{ role: 'user', content: [{ text: 'Say OK' }] }], inferenceConfig: { maxTokens: 32 } }],
  ['bedrock-invoke', '/model/quick-balanced/invoke', O, { anthropic_version: 'bedrock-2023-05-31', max_tokens: 32, messages: [{ role: 'user', content: 'Say OK' }] }],
]) {
  const r = await post(p, h, b);
  check(`协议 ${n}`, r.status === 200, `${r.status} ${r.ms}ms`);
}

// 2. 工具调用
const r2 = await post('/v1/messages', H, { model: 'quick-balanced', max_tokens: 128, messages: [{ role: 'user', content: 'Run: echo hi' }], tools });
let toolOk = false;
try { const j = JSON.parse(r2.txt); toolOk = (j.content || []).some(c => c.type === 'tool_use'); } catch {}
check('工具调用回传 tool_use', r2.status === 200 && toolOk, `${r2.status}`);

// 3. max_tokens 精确
const r3 = await post('/v1/messages', H, { model: 'quick-balanced', max_tokens: 16, messages: [{ role: 'user', content: 'Write 200 words about oceans' }] });
let mtOk = false;
try { const j = JSON.parse(r3.txt); mtOk = j.usage?.output_tokens === 16 && j.stop_reason === 'max_tokens'; } catch {}
check('max_tokens 被精确尊重', mtOk);

// 4. stop_sequences
const r4 = await post('/v1/messages', H, { model: 'quick-balanced', max_tokens: 100, stop_sequences: ['END'], messages: [{ role: 'user', content: 'Write 1 2 3 then END then 4 5 6' }] });
let ssOk = false;
try { const j = JSON.parse(r4.txt); ssOk = j.stop_sequence === 'END'; } catch {}
check('stop_sequences 生效', ssOk);

// 5. 错误格式
const r5 = await post('/v1/messages', H, { model: 'no-such-xyz', max_tokens: 10, messages: [{ role: 'user', content: 'hi' }] });
let eOk = false;
try { const j = JSON.parse(r5.txt); eOk = r5.status === 404 && j.type === 'error' && j.error?.type === 'not_found_error'; } catch {}
check('Anthropic 错误格式', eOk, `status ${r5.status}`);

// 6. 流式事件
const r6 = await fetch(base + '/v1/messages', { method: 'POST', headers: H, body: JSON.stringify({ model: 'quick-balanced', max_tokens: 32, stream: true, messages: [{ role: 'user', content: 'Say OK' }] }) });
const sse = await r6.text();
const evs = [...sse.matchAll(/^event: (.+)$/gm)].map(m => m[1]);
check('Anthropic 流式事件序列', evs[0] === 'message_start' && evs[evs.length-1] === 'message_stop', evs.slice(0,3).join(','));

// 7. 模型清单
const r7 = await fetch(base + '/v1/models', { headers: O });
const models = (await r7.json()).data.map(m => m.id);
check('quick-advanced 已隐藏', !models.includes('quick-advanced'), `${models.length} 个模型`);

console.log(`\n通过 ${pass} / 失败 ${fail}`);
process.exit(fail > 0 ? 1 : 0);
