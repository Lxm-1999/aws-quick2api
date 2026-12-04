/**
 * Verify the upgraded catalog end to end: real model names resolve to the right upstream model and
 * every effort level is accepted for each of them.
 *
 * The trace row for a request is written asynchronously, so this snapshot-counts records before each
 * send and then waits for a NEW row, instead of reading "the last row" (which silently describes the
 * PREVIOUS request and made an earlier probe look like an off-by-one).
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

const countTraces = () =>
  (JSON.parse(fs.readFileSync(`${ROOT}/request-traces.json`, "utf8")).records ?? []).length;

/** Wait for the trace row belonging to the request we just sent. */
async function traceFor(model, before) {
  for (let i = 0; i < 24; i += 1) {
    const j = JSON.parse(fs.readFileSync(`${ROOT}/request-traces.json`, "utf8"));
    const fresh = (j.records ?? []).slice(before);
    const hit = fresh.find((r) => r.requestedModel === model);
    if (hit) return hit;
    await new Promise((r) => setTimeout(r, 250));
  }
  return undefined;
}

const MODELS = [
  "us.anthropic.claude-haiku-5-5",
  "us.anthropic.claude-sonnet-5-5",
  "us.anthropic.claude-sonnet-5",
  // Vendor prefix optional, and the short form must land on the same upstream model.
  "claude-sonnet-5-5",
  // `-think` variant: same model, reasoning on.
  "us.anthropic.claude-sonnet-5-5-think",
  // Fuzzy aliases must still work for clients that hardcode the old names.
  "quick-balanced",
];

console.log("model catalog verification\n");
let failures = 0;
for (const model of MODELS) {
  const before = countTraces();
  const r = await post({
    model,
    max_tokens: 64,
    stream: true,
    system: "Reply with exactly OK.",
    messages: [{ role: "user", content: "OK" }],
  });
  const rec = await traceFor(model, before);
  const resolved = rec?.metrics?.resolvedModel;
  const mode = rec?.agentMode;
  // The resolved model must be a real upstream id and must match the family we asked for.
  const wantedFamily = /haiku/i.test(model) ? "haiku" : "sonnet";
  const ok = r.status === 200 && Boolean(resolved) && resolved.toLowerCase().includes(wantedFamily);
  if (!ok) failures += 1;
  console.log(
    `${ok ? "PASS" : "FAIL"}  ${model.padEnd(38)} HTTP=${String(r.status).padEnd(4)} mode=${String(mode ?? "-").padEnd(9)} resolved=${resolved ?? "-"}`,
  );
  await new Promise((x) => setTimeout(x, 900));
}

// Effort matrix on one model: every level must be accepted.
console.log("\neffort matrix on us.anthropic.claude-sonnet-5-5\n");
for (const effort of ["low", "medium", "high", "max"]) {
  const before = countTraces();
  const r = await post({
    model: "us.anthropic.claude-sonnet-5-5",
    max_tokens: 128,
    stream: true,
    thinking: { type: "enabled", budget_tokens: 4000 },
    output_config: { effort },
    system: "Reply with exactly OK.",
    messages: [{ role: "user", content: "OK" }],
  });
  const rec = await traceFor("us.anthropic.claude-sonnet-5-5", before);
  const got = rec?.thinkingEffort;
  const ok = r.status === 200 && got === effort;
  if (!ok) failures += 1;
  console.log(
    `${ok ? "PASS" : "FAIL"}  effort=${effort.padEnd(7)} HTTP=${String(r.status).padEnd(4)} trace.effort=${got ?? "-"}`,
  );
  await new Promise((x) => setTimeout(x, 900));
}

console.log(`\n${failures === 0 ? "PASS" : "FAIL"}  ${failures} failure(s)`);
process.exit(failures === 0 ? 0 : 1);
