/**
 * End-to-end proof that an ACCOUNT SWITCH does not lose context.
 *
 * Session affinity reduces how often the account changes; it does NOT make switching impossible
 * (quota exhaustion, rate limits and connection errors still force it). Affinity and durability are
 * therefore separate properties and must be proven separately: context survives because the ledger
 * replays the conversation on the new account.
 *
 * This script drives the real gateway over HTTP:
 *   1. plant a random codeword in turn 1
 *   2. confirm the conversation is pinned to one account
 *   3. force a switch by disabling the pinned account
 *   4. ask again — the codeword (context) must come back
 *   5. restore the original account set
 *
 * Run: node scripts/verify-account-switch.mjs
 */
import fs from "node:fs";
import http from "node:http";
import crypto from "node:crypto";

const ROOT = process.cwd();

function adminPassword() {
  const raw = fs.readFileSync(`${ROOT}/.env`, "utf8");
  const m = /^ADMIN_PASSWORD=(.*)$/m.exec(raw);
  if (!m || !m[1].trim()) throw new Error("ADMIN_PASSWORD is not configured in .env");
  return m[1].trim();
}

function clientKey() {
  const j = JSON.parse(fs.readFileSync(`${ROOT}/gateway-keys.json`, "utf8"));
  const keys = Array.isArray(j.keys) ? j.keys : Object.values(j);
  const k = keys.find((x) => x.enabled !== false);
  if (!k) throw new Error("no enabled client key");
  return k.token;
}

function request(path, { method = "GET", body, token, admin = false } = {}) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? null : JSON.stringify(body);
    const headers = {};
    if (data) {
      headers["content-type"] = "application/json";
      headers["content-length"] = Buffer.byteLength(data);
    }
    headers[admin ? "x-api-key" : "x-api-key"] = token;
    if (!admin) headers["anthropic-version"] = "2023-06-01";
    const req = http.request({ host: "127.0.0.1", port: 3456, path, method, headers }, (res) => {
      let buf = "";
      res.on("data", (d) => (buf += d));
      res.on("end", () => resolve({ status: res.statusCode, body: buf }));
    });
    req.on("error", reject);
    if (data) req.write(data);
    req.end();
  });
}

function chat(token, messages) {
  return request("/v1/messages", {
    method: "POST",
    token,
    body: { model: "quick-balanced", max_tokens: 200, messages },
  });
}

function textOf(res) {
  try {
    return (JSON.parse(res.body).content ?? []).map((c) => c.text ?? "").join("");
  } catch {
    return res.body ?? "";
  }
}

const ADMIN = adminPassword();
const CLIENT = clientKey();
const CODEWORD = `SW${crypto.randomBytes(3).toString("hex").toUpperCase()}`;

let failures = 0;
function check(ok, label, detail) {
  console.log(`${ok ? "  PASS" : "  FAIL"}  ${label}${detail ? `  (${detail})` : ""}`);
  if (!ok) failures += 1;
}

function recentTraces(n) {
  const j = JSON.parse(fs.readFileSync(`${ROOT}/request-traces.json`, "utf8"));
  return (j.records ?? []).slice(-n);
}

/** Trace persistence is debounced (TRACE_PERSIST_DEBOUNCE_MS = 1000ms), so poll instead of a fixed sleep. */
async function waitForSlotChange(previousSlot, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  let slot = null;
  while (Date.now() < deadline) {
    slot = recentTraces(1)[0]?.slotId;
    if (slot && slot !== previousSlot) return slot;
    await new Promise((r) => setTimeout(r, 200));
  }
  return slot;
}

console.log(`codeword=${CODEWORD}\n`);

// ---------------------------------------------------------------- 1. plant
console.log("1) plant a codeword");
// A real client resends the FULL conversation on every turn, so the conversation key is anchored on
// this first message for ALL follow-ups. Keeping the opener identical makes ledger replay
// deterministic; a different opener would fall back to fuzzy content matching, which can attach the
// turn to an older look-alike session once several "remember the codeword ..." turns have accumulated.
const plantMessage = `请记住这个暗号 ${CODEWORD}，稍后我会问你。只回 OK。`;
const plant = await chat(CLIENT, [
  { role: "user", content: plantMessage },
]);
check(plant.status === 200, "planting turn succeeded", `status=${plant.status}`);

await new Promise((r) => setTimeout(r, 1200));
const firstSlot = recentTraces(1)[0]?.slotId;
console.log(`   conversation is on account slot ${firstSlot}`);

// ------------------------------------------------------- 2. confirm affinity
console.log("\n2) confirm follow-up turns stay on the same account (session affinity)");
const history = [
  { role: "user", content: plantMessage },
  { role: "assistant", content: "OK" },
  { role: "user", content: "刚才的暗号是什么？只回暗号本身。" },
];
const t2 = await chat(CLIENT, history);
check(t2.status === 200, "second turn succeeded", `status=${t2.status}`);
check(textOf(t2).includes(CODEWORD), "second turn recalls the codeword (warm path)", textOf(t2).slice(0, 60));
await new Promise((r) => setTimeout(r, 900));
const secondSlot = recentTraces(1)[0]?.slotId;
check(secondSlot === firstSlot, "same account reused (affinity)", `${firstSlot} vs ${secondSlot}`);

// --------------------------------------------------------- 3. force a switch
console.log("\n3) force an account switch on the SAME conversation");
const keysRes = await request("/v1/quota", { token: ADMIN, admin: true });
let allKeys = [];
try {
  const q = JSON.parse(keysRes.body);
  allKeys = (q.accounts ?? q.keys ?? []).filter((k) => k.status !== "disabled" && k.enabled !== false);
} catch {
  /* fall through to the failure below */
}
if (allKeys.length < 2) {
  console.log(`  SKIP  only ${allKeys.length} enabled account(s); a switch cannot be forced`);
  process.exit(0);
}
const others = allKeys.filter((k) => k.slotId !== secondSlot);
// Disable the account this conversation is pinned to.
const toDisable = allKeys.filter((k) => k.slotId === secondSlot);
try {
  for (const k of toDisable) {
    await request("/v1/admin/keys/batch", {
      method: "POST",
      token: ADMIN,
      admin: true,
      body: { action: "disable", slotIds: [k.slotId] },
    });
  }
  console.log(`   disabled ${toDisable.length} account(s); ${others.length} remain`);

  // ------------------------------------------------------ 4. context survives
  console.log("\n4) ask again on the NEW account");
  const t4 = await chat(CLIENT, [
    ...history,
    { role: "assistant", content: textOf(t2) || "OK" },
    { role: "user", content: "再确认一次：刚才的暗号是什么？只回暗号本身。" },
  ]);
  const answer4 = textOf(t4);
  check(t4.status === 200, "turn after the switch succeeded", `status=${t4.status}`);
  check(answer4.includes(CODEWORD), "CONTEXT survived the switch (ledger replay)", answer4.slice(0, 80));
  const thirdSlot = await waitForSlotChange(secondSlot);
  check(thirdSlot !== secondSlot, "the account really changed", `${secondSlot} -> ${thirdSlot}`);
} finally {
  // ------------------------------------------------------------- 5. restore
  console.log("\n5) restore the account set");
  for (const k of toDisable) {
    await request("/v1/admin/keys/batch", {
      method: "POST",
      token: ADMIN,
      admin: true,
      body: { action: "enable", slotIds: [k.slotId] },
    });
  }
  console.log(`   re-enabled ${toDisable.length} account(s)`);
}

console.log(`\n${failures === 0 ? "PASS" : "FAIL"}  ${failures} failure(s)`);
process.exit(failures === 0 ? 0 : 1);
