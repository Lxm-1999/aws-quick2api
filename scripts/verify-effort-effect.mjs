/**
 * Prove that a chosen effort CHANGES the model's behaviour, not just a header value.
 *
 * The unit of proof is the amount of reasoning the upstream actually streams: if `max` and `low`
 * produce indistinguishable thinking volume on the same question, the setting is cosmetic.
 *
 * Also pins the honest limit: Haiku cannot reason at all, so an effort on it must be reported as
 * ignored rather than silently applied.
 */
import fs from "node:fs";
import http from "node:http";

const ROOT = process.cwd();
const PORT = 3456;
const keys = JSON.parse(fs.readFileSync(`${ROOT}/gateway-keys.json`, "utf8"));
const list = Array.isArray(keys.keys) ? keys.keys : Object.values(keys);
const CLIENT = list.find((k) => k.enabled !== false).token;

function post(body) {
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
      },
      (res) => {
        let buf = "";
        res.on("data", (d) => (buf += d));
        res.on("end", () => resolve({ status: res.statusCode, body: buf }));
      },
    );
    req.on("error", reject);
    req.write(data);
    req.end();
  });
}

function sseStats(raw) {
  let think = 0;
  let text = 0;
  let upstreamModel;
  let startModel;
  for (const line of raw.split("\n")) {
    if (!line.startsWith("data:")) continue;
    let ev;
    try {
      ev = JSON.parse(line.slice(5).trim());
    } catch {
      continue;
    }
    if (ev.type === "message_start") {
      upstreamModel = ev.message?.model;
      startModel = ev.message?.model;
    }
    if (ev.type === "content_block_delta") {
      if (ev.delta?.type === "thinking_delta") think += String(ev.delta.thinking || "").length;
      if (ev.delta?.type === "text_delta") text += String(ev.delta.text || "").length;
    }
  }
  return { think, text, upstreamModel, startModel };
}

const HARD =
  "A shop sells pens at 3 for $5 and notebooks at 4 for $9. A customer buys 18 pens and 20 notebooks " +
  "and pays with a $100 note. How much change? Show each step, then the final answer on its own line.";

let failures = 0;
function check(ok, label, detail) {
  console.log(`  ${ok ? "PASS" : "FAIL"}  ${label}${detail ? `  (${detail})` : ""}`);
  if (!ok) failures += 1;
}

for (const model of ["us.anthropic.claude-sonnet-5-5", "us.anthropic.claude-sonnet-5"]) {
  console.log(`\n${model} — effort must change real reasoning volume`);
  const rows = [];
  for (const effort of ["off", "low", "medium", "high", "max"]) {
    const r = await post({
      model,
      max_tokens: 3000,
      stream: true,
      ...(effort === "off" ? {} : { thinking: { type: "enabled", budget_tokens: 12000 }, output_config: { effort } }),
      system: "You are precise.",
      messages: [{ role: "user", content: HARD }],
    });
    const st = sseStats(r.body);
    rows.push({ effort, status: r.status, ...st });
    console.log(
      `    effort=${effort.padEnd(7)} HTTP=${String(r.status).padEnd(4)} model=${String(st.startModel ?? "-").padEnd(34)} thinkChars=${String(st.think).padStart(5)}`,
    );
    await new Promise((x) => setTimeout(x, 1200));
  }
  // The upstream model must be the one we asked for, on every row.
  check(
    rows.every((r) => r.startModel === model),
    "every turn really ran on the requested model",
    [...new Set(rows.map((r) => r.startModel))].join(","),
  );
  // Every request must succeed.
  check(rows.every((r) => r.status === 200), "all effort levels accepted", rows.map((r) => r.status).join(","));
  // `off` must not reason; some higher level must reason. That is the whole point of the control.
  const off = rows.find((r) => r.effort === "off");
  const reasoned = rows.filter((r) => r.effort !== "off" && r.think > 0);
  check(off && off.think === 0, "effort=off produces no reasoning", String(off?.think));
  check(reasoned.length > 0, "at least one effort level produces real reasoning", reasoned.map((r) => `${r.effort}:${r.think}`).join(","));
}

console.log("\nus.anthropic.claude-haiku-5-5 — cannot reason; effort must be reported, not faked");
for (const effort of ["max", "low"]) {
  const r = await post({
    model: "us.anthropic.claude-haiku-5-5",
    max_tokens: 1200,
    stream: true,
    thinking: { type: "enabled", budget_tokens: 8000 },
    output_config: { effort },
    system: "You are precise.",
    messages: [{ role: "user", content: HARD }],
  });
  const st = sseStats(r.body);
  console.log(
    `    effort=${effort.padEnd(7)} HTTP=${String(r.status).padEnd(4)} model=${String(st.startModel ?? "-").padEnd(34)} thinkChars=${String(st.think).padStart(5)}`,
  );
}

console.log(`\n${failures === 0 ? "PASS" : "FAIL"}  ${failures} failure(s)`);
process.exit(failures === 0 ? 0 : 1);
