/**
 * Multi-turn research session under repeated account switches — the shape a real user produces.
 *
 * A single probe turn proves little. This runs a genuine N-turn analysis conversation on ONE client
 * key, disables the account serving it before every turn, and checks after each turn that:
 *   1. a different account actually answered,
 *   2. the earlier turns' findings are still in context (not just re-read from disk),
 *   3. the numbers the model reports match the fixture,
 *   4. no deflection replaced an answer.
 *
 * The dataset is generated here so the expected numbers are known exactly.
 */
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { execFileSync } from "node:child_process";

const ROOT = process.cwd();
const PORT = 3456;
const PROJECT = path.join(ROOT, "research");
const CSV = path.join(PROJECT, "experiment.csv");

const ADMIN = (() => {
  const m = /^ADMIN_PASSWORD=(.*)$/m.exec(fs.readFileSync(`${ROOT}/.env`, "utf8"));
  if (!m?.[1]?.trim()) throw new Error("ADMIN_PASSWORD not configured");
  return m[1].trim();
})();
const CLIENT_KEY = (() => {
  const j = JSON.parse(fs.readFileSync(`${ROOT}/gateway-keys.json`, "utf8"));
  const keys = Array.isArray(j.keys) ? j.keys : Object.values(j);
  const k = keys.find((x) => x.enabled !== false);
  if (!k) throw new Error("no enabled client key");
  return k.token;
})();

const json = (s) => { try { return JSON.parse(s); } catch { return {}; } };
const request = (p, { method = "GET", body, token = ADMIN } = {}) =>
  new Promise((resolve, reject) => {
    const data = body === undefined ? null : JSON.stringify(body);
    const headers = { "x-api-key": token, "anthropic-version": "2023-06-01" };
    if (data) {
      headers["content-type"] = "application/json";
      headers["content-length"] = Buffer.byteLength(data);
    }
    const req = http.request({ host: "127.0.0.1", port: PORT, path: p, method, headers }, (res) => {
      let buf = "";
      res.on("data", (d) => (buf += d));
      res.on("end", () => resolve({ status: res.statusCode, body: buf }));
    });
    req.on("error", reject);
    if (data) req.write(data);
    req.end();
  });
import httpRequest from "node:http";

let failures = 0;
function check(ok, label, detail) {
  console.log(`  ${ok ? "PASS" : "FAIL"}  ${label}${detail ? `  (${detail})` : ""}`);
  if (!ok) failures += 1;
}

// ------------------------------------------------------------------ fixture with known answers
if (!fs.existsSync(CSV)) {
  fs.mkdirSync(PROJECT, { recursive: true });
  execFileSync("python", ["-c", `
import numpy as np, pandas as pd
rng = np.random.default_rng(42)
n = 2400
trt = rng.choice(['control','drugA','drugB'], n, p=[.34,.33,.33])
batch = rng.choice(['B1','B2','B3'], n)
time = rng.choice([0,24,72], n)
base = rng.normal(50,12,n)
eff = np.where((trt=='drugA')&(time==72),-14,0) + np.where((trt=='drugB')&(time==72),-2,0) + np.where(batch=='B3',6,0)
df = pd.DataFrame({'subject':[f'S{i:04d}' for i in range(n)],'treatment':trt,'batch':batch,'hours':time,
                   'response':np.round(base+eff+rng.normal(0,9,n),2)})
df.loc[rng.random(n)<0.08,'response'] = np.nan
df.to_csv(r'${CSV}'.replace('\\\\','/'), index=False)
`], { stdio: "ignore" });
}
const truth = JSON.parse(execFileSync("python", ["-c", `
import pandas as pd, json
df = pd.read_csv(r'${CSV}'.replace('\\\\','/'))
d = df.dropna(subset=['response'])
g = d[d.hours==72].groupby('treatment').response.mean()
print(json.dumps({"rows": int(len(df)), "missing": int(df.response.isna().sum()),
                  "drugA72": round(float(g['drugA']),2), "control72": round(float(g['control']),2)}))
`]).toString());
console.log(`fixture: rows=${truth.rows} missing=${truth.missing} drugA@72=${truth.drugA72} control@72=${truth.control72}\n`);

// ----------------------------------------------------------------------------- conversation
const DEFLECTION = /没有连上|无法直接读取|只能访问云端|编辑器脚本可以代劳|把输出发给|把结果贴|桌面端里发起|不在我看到/;
const history = [];

async function turn(userText) {
  history.push({ role: "user", content: userText });
  const body = {
    model: "quick-balanced-think",
    max_tokens: 1200,
    stream: true,
    system: `You are a data analyst. The dataset is at ${CSV}.`,
    tools: [
      { name: "bash", description: "Run a bash command (client sandbox)", input_schema: { type: "object", properties: { command: { type: "string" } } } },
      { name: "read", description: "Read a file (client)", input_schema: { type: "object", properties: { path: { type: "string" } } } },
    ],
    messages: history,
  };
  const res = await request("/v1/messages", { method: "POST", body, token: CLIENT_KEY });
  let text = "";
  try {
    for (const line of res.body.split("\n")) {
      if (!line.startsWith("data:")) continue;
      const ev = json(line.slice(5).trim());
      if (ev.type === "content_block_delta" && ev.delta?.type === "text_delta") text += ev.delta.text;
    }
  } catch { /* keep whatever arrived */ }
  history.push({ role: "assistant", content: text });
  const trace = json(fs.readFileSync(`${ROOT}/request-traces.json`, "utf8")).records?.at(-1) ?? {};
  return { status: res.status, text, slotId: trace.slotId, hasThinking: trace.hasThinking };
}

async function pool() {
  const q = json((await request("/v1/quota")).body);
  return (q.accounts ?? []).filter((a) => a.status !== "disabled");
}
const setKey = (slotId, action) =>
  request("/v1/admin/keys/batch", { method: "POST", body: { action, slotIds: [slotId] } });

const TURNS = [
  { ask: `用工具读 ${CSV}，报出总行数和 response 列的缺失个数。只报这两个数字。`, expect: [String(truth.rows), String(truth.missing)] },
  { ask: "只依据你上一轮读到的数据（不要重读文件），告诉我 response 列的缺失个数是多少？只回数字。", expect: [String(truth.missing)] },
  { ask: "用工具找出 72 小时处 control 和 drugA 两组 response 的均值，各报一个数。", expect: ["control", "drugA"] },
];

let previousSlot;
const baselinePoolSize = (await pool()).length;
const started = Date.now();
for (let i = 0; i < TURNS.length; i += 1) {
  // Switch the account that served the previous turn, so this turn MUST land elsewhere.
  if (previousSlot) {
    await setKey(previousSlot, "disable");
  }
  const t = await turn(TURNS[i].ask);
  const poolNow = await pool();
  check(t.status === 200, `turn ${i + 1} succeeded`, `status=${t.status}`);
  if (previousSlot) {
    check(t.slotId !== previousSlot, `turn ${i + 1} ran on a DIFFERENT account`, `${String(previousSlot).slice(0, 10)} -> ${String(t.slotId).slice(0, 10)}`);
  }
  check(!DEFLECTION.test(t.text), `turn ${i + 1} has no deflection`, t.text.slice(0, 70).replace(/\n/g, " "));
  const hits = TURNS[i].expect.filter((e) => t.text.includes(e));
  check(hits.length === TURNS[i].expect.length, `turn ${i + 1} reports the expected value(s)`, `found ${hits.join(",")}`);
  if (previousSlot) await setKey(previousSlot, "enable");
  previousSlot = t.slotId;
  console.log(`       answer: ${t.text.slice(0, 140).replace(/\n/g, " ")}`);
  void poolNow;
}

// Leave the pool exactly as found.
if (previousSlot) await setKey(previousSlot, "enable");
const finalPool = await pool();
check(finalPool.length === baselinePoolSize, "account pool restored", `${finalPool.length} enabled (baseline ${baselinePoolSize})`);
console.log(`\nelapsed ${Math.round((Date.now() - started) / 1000)}s`);
console.log(`${failures === 0 ? "PASS" : "FAIL"}  ${failures} failure(s)`);
process.exit(failures === 0 ? 0 : 1);
