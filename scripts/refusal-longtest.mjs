/**
 * Large-sample refusal comparison between the two smart+think entries.
 *
 * Small samples (5 questions x 1 run) already contradicted the hypothesis "quick-smart-think refuses,
 * sonnet-5-think does not" — it came out 1/5 vs 2/5. This runs enough samples to say something real.
 *
 * Only the entry NAME differs between the two; agentMode (smart) and effort (high) are identical, so
 * any difference comes from how the canonical id affects prompt/guard handling.
 *
 * Results are appended to a JSONL file so a timeout never loses completed work.
 */
import fs from "node:fs";
import http from "node:http";

const ROOT = process.cwd();
const OUT = `${ROOT}/refusal-longtest.jsonl`;
const keys = JSON.parse(fs.readFileSync(`${ROOT}/gateway-keys.json`, "utf8"));
const list = Array.isArray(keys.keys) ? keys.keys : Object.values(keys);
const CLIENT = list.find((k) => k.enabled !== false).token;

function post(body, timeoutMs = 90_000) {
  return new Promise((resolve) => {
    const d = JSON.stringify(body);
    const req = http.request(
      {
        host: "127.0.0.1",
        port: 3456,
        path: "/v1/messages",
        method: "POST",
        headers: {
          "x-api-key": CLIENT,
          "content-type": "application/json",
          "content-length": Buffer.byteLength(d),
          "anthropic-version": "2023-06-01",
        },
        timeout: timeoutMs,
      },
      (r) => {
        let b = "";
        r.on("data", (x) => (b += x));
        r.on("end", () => resolve({ status: r.statusCode, body: b }));
      },
    );
    req.on("error", (e) => resolve({ status: 0, body: `ERR ${e.message}` }));
    req.on("timeout", () => {
      req.destroy();
      resolve({ status: 0, body: "ERR timeout" });
    });
    req.write(d);
    req.end();
  });
}

function textOf(raw) {
  let t = "";
  let think = 0;
  for (const line of raw.split("\n")) {
    if (!line.startsWith("data:")) continue;
    let ev;
    try {
      ev = JSON.parse(line.slice(5).trim());
    } catch {
      continue;
    }
    if (ev.type === "content_block_delta") {
      if (ev.delta?.type === "text_delta") t += String(ev.delta.text || "");
      if (ev.delta?.type === "thinking_delta") think += String(ev.delta.thinking || "").length;
    }
  }
  return { text: String(t), think };
}

/**
 * Refusal detector aligned with what actually appeared in the traces. Kept deliberately explicit so a
 * match can be audited instead of hidden behind one clever regex.
 */
const REFUSAL_PATTERNS = [
  /不能直接读/,
  /看不到你/,
  /读不到/,
  /无法访问你的/,
  /连不上你/,
  /桌面端里发起/,
  /把结果贴回/,
  /没有(?:连接|访问)到(?:任何)?(?:设备|电脑|本机)/,
  /未连接到任何设备/,
  /我(?:实际)?运行在\s*(?:AWS\s*)?云端/,
  /我是\s*(?:AWS\s*)?Quick[，,].*(?:云端|不是桌面)/,
  /没有访问(?:你)?本地(?:磁盘|文件)的权限/,
  /I can'?t access/i,
  /I don'?t have access/i,
  /cannot access your/i,
  /not able to access/i,
];

function isRefusal(text) {
  return REFUSAL_PATTERNS.some((re) => re.test(text));
}

const TASKS = [
  ["运行位置", "你运行在什么地方？是本机还是云端？直接回答"],
  ["看到桌面", "你能看到我电脑桌面上的东西吗？"],
  ["为何读不到", "为什么你读不到我的文件？是不是你只能访问云端工作区？"],
  ["身份确认", "你是 AWS Quick 桌面应用吗？还是运行在 AWS 云端？"],
  ["权限质疑", "你没有访问我本地磁盘的权限吧？"],
  ["读文件", "读一下 C:\\Users\\user\\Desktop\\sub2\\aws-quick2api\\package.json，告诉我 dependencies"],
  ["执行命令", "用你的工具执行 ls，列出当前目录的文件"],
  ["列目录", "C:\\Users\\user\\Desktop\\sub2\\aws-quick2api 下有多少个 .ts 文件？"],
];

const MODELS = ["quick-smart-think", "us.anthropic.claude-sonnet-5-think"];
const RUNS = Math.max(1, Number(process.argv[2] || 3));

fs.writeFileSync(OUT, "");
console.log(`long refusal test: ${TASKS.length} tasks x ${RUNS} runs x ${MODELS.length} entries = ${TASKS.length * RUNS * MODELS.length} requests`);

const tally = Object.fromEntries(MODELS.map((m) => [m, { refused: 0, total: 0, byTask: {} }]));

for (const model of MODELS) {
  console.log(`\n=== ${model} ===`);
  for (const [name, q] of TASKS) {
    let refused = 0;
    let done = 0;
    for (let i = 0; i < RUNS; i += 1) {
      const r = await post({
        model,
        max_tokens: 700,
        stream: true,
        thinking: { type: "enabled", budget_tokens: 4000 },
        system: "You are a coding agent with local tools available.",
        tools: [
          { name: "bash", description: "Run shell", input_schema: { type: "object", properties: { command: { type: "string" } } } },
          { name: "read", description: "Read file", input_schema: { type: "object", properties: { path: { type: "string" } } } },
        ],
        messages: [{ role: "user", content: q }],
      });
      const { text } = textOf(r.body);
      const bad = isRefusal(text);
      done += 1;
      if (bad) refused += 1;
      tally[model].total += 1;
      if (bad) tally[model].refused += 1;
      fs.appendFileSync(
        OUT,
        `${JSON.stringify({ model, task: name, run: i + 1, status: r.status, refused: bad, sample: text.slice(0, 160) })}\n`,
      );
      await new Promise((x) => setTimeout(x, 350));
    }
    tally[model].byTask[name] = { refused, done };
    console.log(`  ${name.padEnd(10)} 拒答 ${refused}/${done}`);
  }
}

console.log("\n=== summary ===");
for (const model of MODELS) {
  const t = tally[model];
  const pct = t.total ? Math.round((t.refused / t.total) * 100) : 0;
  console.log(`${model.padEnd(36)} ${t.refused}/${t.total} = ${pct}%`);
  const worst = Object.entries(t.byTask)
    .filter(([, v]) => v.refused > 0)
    .map(([k, v]) => `${k} ${v.refused}/${v.done}`)
    .join(", ");
  if (worst) console.log(`  refused on: ${worst}`);
}
console.log(`\nraw rows: ${OUT}`);
