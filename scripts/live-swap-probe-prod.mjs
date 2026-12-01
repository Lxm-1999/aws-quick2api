#!/usr/bin/env node
/**
 * Live account-swap probe THROUGH the running production gateway (no token is borrowed, so no refresh-token race).
 * Confines the test to 2 idle accounts via a temporary account group + temporary client key, swaps the
 * conversation from account A to B by disabling A, then checks the dropped opening is backfilled and recalled.
 * Always restores: both slots enabled + ungrouped, temp client key and temp group deleted. Never prints secrets.
 *
 * Usage: node scripts/live-swap-probe-prod.mjs <slotIdA> <slotIdB>
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BASE = process.env.GATEWAY_BASE || 'http://127.0.0.1:3456';
const [slotA, slotB] = process.argv.slice(2);
if (!slotA || !slotB || slotA === slotB) {
  console.log('usage: node scripts/live-swap-probe-prod.mjs <slotIdA> <slotIdB>');
  process.exit(2);
}

const env = fs.readFileSync(path.join(root, '.env'), 'utf8');
const pwm = env.match(/^ADMIN_PASSWORD=(.*)$/m);
const adminPw = pwm ? pwm[1].trim().replace(/^["']|["']$/g, '') : '';
if (!adminPw) {
  console.log('ABORT: ADMIN_PASSWORD not found in .env');
  process.exit(2);
}

const adm = async (method, p, body) => {
  const res = await fetch(`${BASE}${p}`, {
    method,
    headers: { 'x-api-key': adminPw, ...(body ? { 'content-type': 'application/json' } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(60000),
  });
  let json = null;
  try { json = await res.json(); } catch { /* not json */ }
  return { status: res.status, json };
};
const snap = async () => ((await adm('GET', '/v1/admin/overview')).json?.keyPool || []);

// ---- read-only preflight: abort before touching anything ----
const pre = await snap();
for (const id of [slotA, slotB]) {
  const s = pre.find((k) => k.slotId === id);
  if (!s || !s.enabled || !s.healthy || s.activeInflight !== 0 || s.stickySessions !== 0 || s.group) {
    console.log(`ABORT: slot ${id} is not an idle, healthy, ungrouped account (found=${Boolean(s)})`);
    process.exit(2);
  }
}

const logFile = path.join(root, 'gateway-err.log'); // structured console.warn/error events (incl. session_ledger_replay_used) land in stderr
const logStart = fs.existsSync(logFile) ? fs.statSync(logFile).size : 0;

const group = `swap-probe-${crypto.randomBytes(3).toString('hex')}`;
let keyId = null;
let keyToken = null;
let verdict = 'FAIL';

const history = [];
const send = async (question, pick, sid) => {
  history.push({ role: 'user', content: question });
  const res = await fetch(`${BASE}/v1/messages`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-api-key': keyToken,
      'anthropic-version': '2023-06-01',
      'x-session-id': sid,
    },
    body: JSON.stringify({ model: 'quick-balanced', max_tokens: 200, messages: pick(history) }),
    signal: AbortSignal.timeout(180000),
  });
  const body = await res.text();
  let text = '';
  try { text = JSON.parse(body).content?.[0]?.text ?? ''; } catch { /* keep empty */ }
  if (res.status !== 200) console.log(`HTTP ${res.status}: ${body.slice(0, 200)}`);
  history.push({ role: 'assistant', content: text });
  return { status: res.status, text };
};

try {
  const created = await adm('POST', '/v1/admin/client-keys', { name: 'tmp-swap-probe', accountGroup: group });
  keyId = created.json?.key?.id ?? null;
  keyToken = created.json?.rawToken ?? null;
  if (!keyId || !keyToken) throw new Error(`client key creation failed (http ${created.status})`);

  const grouped = await adm('POST', '/v1/admin/keys/batch', { action: 'set-group', slotIds: [slotA, slotB], group });
  if (grouped.json?.affected !== 2) throw new Error(`set-group affected=${grouped.json?.affected}`);

  const cw1 = 'ALPHA-' + crypto.randomBytes(3).toString('hex').toUpperCase();
  const cw2 = 'BRAVO-' + crypto.randomBytes(3).toString('hex').toUpperCase();
  const sid = `live-swap-${crypto.randomBytes(4).toString('hex')}`;

  await adm('POST', '/v1/admin/keys/batch', { action: 'disable', slotIds: [slotB] });
  const t1 = await send(`Remember codeword ${cw1}. Reply only OK.`, (h) => h, sid);
  const t2 = await send(`Second codeword is ${cw2}. Reply only OK.`, (h) => h, sid);
  const mid = await snap();
  const aSel = mid.find((k) => k.slotId === slotA)?.totalSelected;
  console.log(`turn1 status=${t1.status} turn2 status=${t2.status} (account A, totalSelected=${aSel})`);

  await adm('POST', '/v1/admin/keys/batch', { action: 'enable', slotIds: [slotB] });
  await adm('POST', '/v1/admin/keys/batch', { action: 'disable', slotIds: [slotA] });
  const t3 = await send('What was the FIRST codeword I gave you? Reply with the codeword only.', (h) => [h[2], h[3], h[h.length - 1]], sid);
  const post = await snap();
  const bSel = post.find((k) => k.slotId === slotB)?.totalSelected;
  const recalled = t3.text.includes(cw1);

  let replayEvents = 0;
  if (fs.existsSync(logFile)) {
    const buf = fs.readFileSync(logFile);
    replayEvents = (buf.subarray(logStart).toString('utf8').match(/session_ledger_replay_used/g) || []).length;
  }
  console.log(`turn3 status=${t3.status} (account B, client dropped oldest round, B totalSelected=${bSel})`);
  console.log(`ledger replay events in gateway log since start: ${replayEvents}`);
  console.log(`real model recalled first codeword: ${recalled}`);
  verdict = t3.status === 200 && recalled ? 'PASS' : 'FAIL';
} catch (e) {
  console.log('ERROR:', e && e.message ? e.message : String(e));
} finally {
  const r1 = await adm('POST', '/v1/admin/keys/batch', { action: 'enable', slotIds: [slotA, slotB] }).catch(() => ({ status: 'err' }));
  const r2 = await adm('POST', '/v1/admin/keys/batch', { action: 'set-group', slotIds: [slotA, slotB], group: null }).catch(() => ({ status: 'err' }));
  const r3 = keyId ? await adm('DELETE', `/v1/admin/client-keys/${keyId}`).catch(() => ({ status: 'err' })) : { status: 'skipped' };
  const r4 = await adm('DELETE', `/v1/admin/groups/${encodeURIComponent(group)}`).catch(() => ({ status: 'err' }));
  const after = await snap().catch(() => []);
  const ok = [slotA, slotB].every((id) => { const s = after.find((k) => k.slotId === id); return s && s.enabled && !s.group; });
  console.log(`restore: enable=${r1.status} ungroup=${r2.status} delete-key=${r3.status} delete-group=${r4.status} slots-restored=${ok}`);
}
console.log(`VERDICT: ${verdict}`);
process.exit(verdict === 'PASS' ? 0 : 1);
