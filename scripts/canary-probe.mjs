#!/usr/bin/env node
/**
 * Canary probe: sends one tiny request per model through a RUNNING gateway and exits non-zero when a
 * channel is blocked (content_filter), erroring, timing out or returning an empty answer. Meant for cron /
 * Windows Task Scheduler / a nightly job, so a channel that is blocked as a whole is noticed before users do.
 *
 * Env:
 *   GW_BASE            gateway base URL, e.g. http://127.0.0.1:3999   (required)
 *   GW_KEY             gateway client key (required, never printed)
 *   CANARY_MODELS      comma-separated model ids (default "claude-sonnet-5-5"; add e.g. "claude-sonnet-5-5-max")
 *   CANARY_TIMEOUT_MS  per-request timeout (default 180000; -max tiers can take ~110s)
 *
 * Exit code: 0 every model answered, 1 at least one model failed, 2 misconfigured.
 */

let root = (process.env.GW_BASE || "").trim();
while (root.endsWith("/")) root = root.slice(0, -1);
const key = (process.env.GW_KEY || "").trim();
if (!root || !key) {
  console.error("canary: set GW_BASE and GW_KEY (the key is read from the environment and never printed)");
  process.exit(2);
}
const models = (process.env.CANARY_MODELS || "claude-sonnet-5-5")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);
const timeoutMs = Number(process.env.CANARY_TIMEOUT_MS) > 0 ? Number(process.env.CANARY_TIMEOUT_MS) : 180_000;

async function probe(model) {
  const started = Date.now();
  const out = { model, ok: false, status: 0, ms: 0 };
  try {
    const res = await fetch(`${root}/v1/messages`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${key}`,
        "x-api-key": key,
        "anthropic-version": "2023-06-01",
      },
      body: JSON.stringify({
        model,
        max_tokens: 64,
        stream: false,
        messages: [{ role: "user", content: "Reply with exactly one word: pong" }],
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    out.status = res.status;
    const raw = await res.text();
    let body;
    try {
      body = JSON.parse(raw);
    } catch {
      body = undefined;
    }
    if (!res.ok) {
      const e = body && typeof body === "object" && body.error && typeof body.error === "object" ? body.error : {};
      out.error = String(e.code ?? e.type ?? `http_${res.status}`).slice(0, 80);
    } else {
      const text = Array.isArray(body?.content)
        ? body.content.filter((b) => b?.type === "text").map((b) => b.text).join("")
        : "";
      if (text.trim()) out.ok = true;
      else out.error = "empty_response";
      const routed = res.headers.get("x-quick-routed-model");
      if (routed) out.routed = routed;
    }
  } catch (err) {
    out.error = err && err.name === "TimeoutError" ? "timeout" : "network_error";
  }
  out.ms = Date.now() - started;
  return out;
}

const results = [];
for (const model of models) {
  const r = await probe(model);
  results.push(r);
  console.log(JSON.stringify({ ts: new Date().toISOString(), event: "canary", ...r }));
}
const failed = results.filter((r) => !r.ok);
console.log(JSON.stringify({ event: "canary_summary", total: results.length, failed: failed.length, failedModels: failed.map((r) => r.model) }));
// Do not call process.exit() here: on Windows it can race with undici closing the fetch socket and crash
// the process (libuv UV_HANDLE_CLOSING assertion, exit 0xC0000409). Setting exitCode lets the loop drain.
process.exitCode = failed.length > 0 ? 1 : 0;
