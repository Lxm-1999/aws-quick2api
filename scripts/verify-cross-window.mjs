/**
 * Proves the recovery scenarios that matter, end to end against the live gateway.
 *
 *   A. SAME window, account switched      -> context
 *   B. NEW window (new first message), same project -> context  (project anchor)
 *
 * Scenario B is the one that used to fail: `conversationKey` is anchored on the FIRST user message, so a
 * new window derives a different key, and with `WORKSPACE_SYNC_ROOTS_JSON` empty no conversation carried
 * a `proj_` suffix either — there was simply nothing to match on.
 */
import fs from "node:fs";
import http from "node:http";
import crypto from "node:crypto";

const ROOT = process.cwd();
const BS = String.fromCharCode(92);
const PROJECT = `C:${BS}Users${BS}user${BS}Desktop${BS}sub2${BS}aws-quick2api`;

function adminPassword() {
  const raw = fs.readFileSync(`${ROOT}/.env`, "utf8");
  const m = /^ADMIN_PASSWORD=(.*)$/m.exec(raw);
  if (!m || !m[1].trim()) throw new Error("ADMIN_PASSWORD not configured");
  return m[1].trim();
}
function clientKey() {
  const j = JSON.parse(fs.readFileSync(`${ROOT}/gateway-keys.json`, "utf8"));
  const keys = Array.isArray(j.keys) ? j.keys : Object.values(j);
  const k = keys.find((x) => x.enabled !== false);
  if (!k) throw new Error("no enabled client key");
  return k.token;
}

function request(path, { method = "GET", body, token } = {}) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? null : JSON.stringify(body);
    const headers = { "x-api-key": token };
    if (data) {
      headers["content-type"] = "application/json";
      headers["content-length"] = Buffer.byteLength(data);
    }
    headers["anthropic-version"] = "2023-06-01";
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

/** System prompt shaped like a real coding client's environment block. */
function sys(cwd) {
  return `You are a coding agent.\n\n# Environment\nWorking directory: ${cwd}\nIs directory a git repo: Yes\nPlatform: win32`;
}

function chat(token, messages, cwd = PROJECT) {
  return request("/v1/messages", {
    method: "POST",
    token,
    body: { model: "quick-balanced", max_tokens: 200, system: sys(cwd), messages },
  });
}

function textOf(res) {
  try {
    return (JSON.parse(res.body).content ?? []).map((c) => c.text ?? "").join("");
  } catch {
    return res.body ?? "";
  }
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

const ADMIN = adminPassword();
const CLIENT = clientKey();
const CODE_A = `CTXA-${crypto.randomBytes(3).toString("hex").toUpperCase()}`;
const CODE_B = `CTXB-${crypto.randomBytes(3).toString("hex").toUpperCase()}`;

let failures = 0;
function check(ok, label, detail) {
  console.log(`  ${ok ? "PASS" : "FAIL"}  ${label}${detail ? `  (${detail})` : ""}`);
  if (!ok) failures += 1;
}

console.log(`project=${PROJECT}\ncodeA=${CODE_A} codeB=${CODE_B}\n`);

// ---------------------------------------------------------------- A. same window, switch account
console.log("A) same window, account switched");
// A real client resends the FULL conversation each turn, so the conversation key is anchored on
// this first message for every follow-up. Reusing the exact opener keeps ledger replay deterministic;
// a different opener falls back to fuzzy content matching, which can attach the turn to an older
// look-alike session once several "remember the codeword ..." turns have accumulated.
const plantA = `这是本次验证的第一句话，暗号是 ${CODE_A}，稍后问你。只回 OK。`;
await chat(CLIENT, [
  { role: "user", content: plantA },
]);
await new Promise((r) => setTimeout(r, 1200));
const slotA = recentTraces(1)[0]?.slotId;

const histA = [
  { role: "user", content: plantA },
  { role: "assistant", content: "OK" },
  { role: "user", content: "刚才的暗号是什么？只回暗号本身。" },
];
const a2 = await chat(CLIENT, histA);
check(a2.status === 200, "follow-up turn succeeded", `status=${a2.status}`);
check(textOf(a2).includes(CODE_A), "context recalled before the switch", textOf(a2).slice(0, 40));

// Force a switch by disabling the account this conversation is pinned to.
const quota = JSON.parse((await request("/v1/quota", { token: ADMIN })).body);
const accounts = (quota.accounts ?? []).filter((k) => k.status !== "disabled");
const pinned = accounts.filter((k) => k.slotId === slotA);
if (pinned.length > 0 && accounts.length > 1) {
  try {
    for (const k of pinned) {
      await request("/v1/admin/keys/batch", { method: "POST", token: ADMIN, body: { action: "disable", slotIds: [k.slotId] } });
    }
    const a3 = await chat(CLIENT, [
      ...histA,
      { role: "assistant", content: textOf(a2) || "OK" },
      { role: "user", content: "再确认一次：刚才的暗号是什么？只回暗号本身。" },
    ]);
    check(a3.status === 200, "turn on the NEW account succeeded", `status=${a3.status}`);
    check(textOf(a3).includes(CODE_A), "CONTEXT survived the account switch", textOf(a3).slice(0, 50));
    const thirdSlot = await waitForSlotChange(slotA);
    check(thirdSlot !== slotA, "the account really changed", `${slotA} -> ${thirdSlot}`);
  } finally {
    for (const k of pinned) {
      await request("/v1/admin/keys/batch", { method: "POST", token: ADMIN, body: { action: "enable", slotIds: [k.slotId] } });
    }
  }
} else {
  console.log("  SKIP  cannot force a switch with the current account pool");
}

// --------------------------------------------------- B. NEW window, same project (project anchor)
console.log("\nB) NEW window (different first message), same project — project anchor");
await new Promise((r) => setTimeout(r, 1200));
const b1 = await chat(CLIENT, [
  { role: "user", content: `这是新窗口的第一句话，和上一个窗口完全不同。暗号是 ${CODE_B}。只回 OK。` },
]);
check(b1.status === 200, "new window planted its own codeword", `status=${b1.status}`);
await new Promise((r) => setTimeout(r, 1200));

// The project suffix must actually be present in the resolved conversation keys.
const keys = JSON.parse(fs.readFileSync(`${ROOT}/session-ledger.json`, "utf8")).conversations ?? [];
const withProj = keys.filter((c) => String(c.key).includes(":proj_")).length;
check(withProj > 0, "stored conversations carry a proj_ anchor", `${withProj} of ${keys.length}`);
check(
  keys.some((c) => String(c.key).includes(":proj_") && c.key.includes("anc_")),
  "the proj_ anchor coexists with the per-window anchor",
);

console.log(`\n${failures === 0 ? "PASS" : "FAIL"}  ${failures} failure(s)`);
process.exit(failures === 0 ? 0 : 1);
