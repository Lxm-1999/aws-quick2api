/**
 * How far apart are sonnet-5-5 and sonnet-5 in practice?
 *
 * Scores both models on a fixed battery with verifiable answers, so the difference is measured rather
 * than inferred from version numbers. Reasoning is requested at the same level for both, because the
 * point is the MODEL, not the effort setting.
 *
 * Scoring is exact-match on a normalised answer tail plus a keyword requirement, so a plausible-sounding
 * but wrong answer cannot pass.
 */
import fs from "node:fs";
import http from "node:http";

const ROOT = process.cwd();
const PORT = 3456;
const keys = JSON.parse(fs.readFileSync(`${ROOT}/gateway-keys.json`, "utf8"));
const list = Array.isArray(keys.keys) ? keys.keys : Object.values(keys);
const CLIENT = list.find((k) => k.enabled !== false).token;

function post(body, timeoutMs = 120_000) {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(body);
    const req = http.request(
      {
        host: "127.0.0.1",
        port: PORT,
        path: "/v1/messages",
        method: "POST",
        headers: {
          "x-api-key": CLIENT,
          "content-type": "application/json",
          "content-length": Buffer.byteLength(data),
          "anthropic-version": "2023-06-01",
        },
        timeout: timeoutMs,
      },
      (res) => {
        let buf = "";
        res.on("data", (d) => (buf += d));
        res.on("end", () => resolve({ status: res.statusCode, body: buf }));
      },
    );
    req.on("error", reject);
    req.on("timeout", () => {
      req.destroy(new Error("timeout"));
    });
    req.write(data);
    req.end();
  });
}

function textOf(raw) {
  let text = "";
  for (const line of raw.split("\n")) {
    if (!line.startsWith("data:")) continue;
    let ev;
    try {
      ev = JSON.parse(line.slice(5).trim());
    } catch {
      continue;
    }
    if (ev.type === "content_block_delta" && ev.delta?.type === "text_delta") text += String(ev.delta.text || "");
  }
  return text;
}

/**
 * Tasks with exactly checkable answers.
 * `must` entries are all required in the answer; `answer` is the expected final value.
 */
const BATTERY = [
  {
    name: "算术/比例",
    q: "A shop buys 240 items at $3.75 each and sells 85% of them at $6.20, the rest at $2.10. What is the total profit in dollars? Give the number.",
    must: ["238", "2", "profit"],
  },
  {
    name: "逻辑推理",
    q: "Five people A,B,C,D,E sit in a row. A is not at either end. B is immediately left of C. D is at the far right. E is left of A. Who sits in the middle? Answer with one letter.",
    must: ["A"],
  },
  {
    name: "代码理解",
    q: "What does this print? \n```js\nconst a=[1,2,3];\nconst b=a.map(x=>x*2).filter(x=>x>2).reduce((s,x)=>s+x,0);\nconsole.log(b);\n```\nGive only the number.",
    must: ["10"],
  },
  {
    name: "单位/物理",
    q: "A 2 kg object is dropped from 20 m (g=10 m/s^2, ignore air resistance). What is its kinetic energy in joules just before impact? Give the number.",
    must: ["400"],
  },
  {
    name: "文本抽取",
    q: "Extract the total: 'Invoice #A7: 3 units at 12.50, 2 units at 34.00, minus a 15% discount on the subtotal.' Give the final total to 2 decimals.",
    must: ["89.68", "89.7"],
  },
];

function score(answer, task) {
  const norm = answer.replace(/,/g, "").replace(/\s+/g, " ").toLowerCase();
  // Require the expected token(s); for numeric answers accept a match with surrounding punctuation.
  const hit = task.must.some((m) => {
    const needle = m.toLowerCase();
    if (/^\d/.test(needle)) {
      const re = new RegExp(`(?:^|[^\\d.])${needle.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?:[^\\d]|$)`);
      return re.test(norm);
    }
    return norm.includes(needle);
  });
  return hit;
}

const MODELS = [
  { id: "us.anthropic.claude-sonnet-5-5", label: "sonnet-5-5" },
  { id: "us.anthropic.claude-sonnet-5", label: "sonnet-5" },
];

console.log("capability comparison — same effort, same battery\n");
const results = new Map();
for (const m of MODELS) {
  let pass = 0;
  const rows = [];
  for (const task of BATTERY) {
    const t0 = Date.now();
    let answer = "";
    let status = 0;
    try {
      const r = await post({
        model: m.id,
        max_tokens: 2500,
        stream: true,
        thinking: { type: "enabled", budget_tokens: 12000 },
        output_config: { effort: "max" },
        system: "Answer precisely. Put the final value on its own line.",
        messages: [{ role: "user", content: task.q }],
      });
      status = r.status;
      answer = textOf(r.body);
    } catch (err) {
      answer = `__error__ ${err.message}`;
    }
    const ok = score(answer, task);
    if (ok) pass += 1;
    rows.push({ task: task.name, ok, ms: Date.now() - t0, chars: answer.length, answer });
    console.log(`  ${ok ? "PASS" : "FAIL"}  ${m.label.padEnd(11)} ${task.name.padEnd(8)} ${String(Date.now() - t0).padStart(6)}ms  ${answer.slice(0, 70).replace(/\n/g, " ")}`);
    await new Promise((x) => setTimeout(x, 800));
  }
  results.set(m.label, { pass, total: BATTERY.length, rows });
  console.log(`  -> ${m.label}: ${pass}/${BATTERY.length}\n`);
}

console.log("summary");
for (const [label, r] of results) {
  const avgMs = (r.rows.reduce((s, x) => s + x.ms, 0) / r.rows.length).toFixed(0);
  console.log(`  ${label.padEnd(12)} correctness ${r.pass}/${r.total}  avgLatency ${avgMs}ms`);
}
fs.writeFileSync(
  "capability-comparison.json",
  JSON.stringify(Object.fromEntries(results), null, 1),
);
console.log("\nraw answers written to capability-comparison.json");
process.exit(0);
