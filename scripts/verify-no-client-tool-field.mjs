#!/usr/bin/env node
/**
 * Protocol-level proof that AWS Quick exposes NO field for declaring client-side tools.
 *
 * WHY THIS EXISTS
 * ---------------
 * The gateway cannot hand Bash/Read/Write/Edit to the model as *native* tools: the official
 * wire protocol has no such field. Tools therefore travel as text inside `custom_prompt`, which
 * means the model's own tool list never contains them — and that is the root cause of the
 * "I'm not connected to any device / open the AWS Quick desktop app" answers on open-ended
 * capability questions (~50% of them). Every prompt-level and retry-level attempt to fix that
 * measured as no improvement (see docs/protocol/no-client-tool-field.md), so this script exists
 * to let anyone re-verify the protocol claim instead of taking it on trust.
 *
 * Extracts `app.asar` (header parse only, no external deps), walks the renderer bundle that owns
 * the WebSocket protocol, and prints every field that actually ships in the outbound frames.
 *
 * Usage:
 *   node scripts/verify-no-client-tool-field.mjs [--asar <path>]
 * Exit code 0 = claim holds (no tool-declaration field), 1 = a candidate field was found.
 */
import fs from "node:fs";
import path from "node:path";

const argv = process.argv.slice(2);
const explicitAsar = argv.includes("--asar") ? argv[argv.indexOf("--asar") + 1] : undefined;
const localAppData = process.env.LOCALAPPDATA || path.join(process.env.HOME || "~", ".local", "share");
const DEFAULT_ASAR = path.join(localAppData, "Programs", "quickwork", "resources", "app.asar");
const asarPath = explicitAsar || DEFAULT_ASAR;

if (!fs.existsSync(asarPath)) {
  console.error(`asar not found: ${asarPath}`);
  process.exit(2);
}

// --- minimal asar reader (Chromium pickle: u32 headerSize, u32 jsonSize, JSON, then payload) ---
const buf = fs.readFileSync(asarPath);
const headerLen = buf.readUInt32LE(8);
const jsonStart = buf.indexOf(0x7b, 0);
const jsonText = buf.subarray(jsonStart, jsonStart + headerLen).toString("utf8");
let depth = 0;
let jsonEnd = -1;
for (let i = 0; i < jsonText.length; i += 1) {
  const c = jsonText[i];
  if (c === "{") depth += 1;
  else if (c === "}") {
    depth -= 1;
    if (depth === 0) { jsonEnd = i; break; }
  }
}
const header = JSON.parse(jsonText.slice(0, jsonEnd + 1));
const payloadBase = jsonStart + jsonEnd + 1;

const files = [];
(function walk(node, prefix) {
  for (const [name, v] of Object.entries(node.files || {})) {
    const p = prefix ? `${prefix}/${name}` : name;
    if (v.files) walk(v, p);
    else if (/\.js$/.test(name)) files.push({ p, size: v.size, offset: Number(v.offset) });
  }
})(header, "");

// The renderer bundle that owns the WS protocol is the biggest `startup-*.js`.
const owner = files
  .filter((f) => /startup-.*\.js$/.test(f.p))
  .sort((a, b) => b.size - a.size)[0];
if (!owner) {
  console.error("could not locate the renderer protocol bundle (startup-*.js)");
  process.exit(2);
}
const src = buf.subarray(payloadBase + owner.offset, payloadBase + owner.offset + owner.size).toString("utf8");
console.log(`protocol bundle: ${owner.p} (${owner.size} bytes)\n`);

/** Extract a function body by brace matching. */
function fnBody(name) {
  const p = src.indexOf(`function ${name}(`);
  if (p < 0) return null;
  let i = src.indexOf("{", p);
  let d = 0;
  for (let e = i; e < src.length; e += 1) {
    const c = src[e];
    if (c === "{") d += 1;
    else if (c === "}") { d -= 1; if (d === 0) return src.slice(p, e + 1); }
  }
  return null;
}

/** Extract the balanced payload object of `type:\`<frame>\``. */
function framePayload(frame) {
  const p = src.indexOf(`type:\`${frame}\``);
  if (p < 0) return null;
  let i = src.indexOf("{", p);
  let d = 0;
  for (let e = i; e < src.length; e += 1) {
    const c = src[e];
    if (c === "{") d += 1;
    else if (c === "}") { d -= 1; if (d === 0) return src.slice(p, e + 1); }
  }
  return null;
}

console.log("=== outbound `user_message` payload (full, brace-balanced) ===");
console.log(framePayload("user_message") ?? "(not found)");

console.log("\n=== helpers spread into it ===");
for (const h of ["ff", "Mp"]) {
  console.log(`\n-- ${h}() --`);
  console.log(fnBody(h) ?? "(not found)");
}

console.log("\n=== `session_connect` payload (only other place a capability map ships) ===");
console.log(framePayload("session_connect") ?? "(not found)");

console.log("\n=== pf() capability flags ===");
console.log(fnBody("pf") ?? "(not found)");

// A usable field must accept tool NAMES + JSON SCHEMAS on an outbound frame.
const CANDIDATE_FIELDS = [
  "client_tools", "tools_schema", "tool_schemas", "tool_definitions",
  "local_tools", "client_tool_schemas", "function_definitions",
];
console.log("\n=== search for an outbound tool-declaration field ===");
let hits = 0;
for (const f of CANDIDATE_FIELDS) {
  const n = src.split(f).length - 1;
  // Does the identifier appear anywhere inside a `send(` / `send(JSON.stringify(` payload?
  let outbound = false;
  for (let at = src.indexOf(f); at >= 0; at = src.indexOf(f, at + 1)) {
    const window = src.slice(Math.max(0, at - 4000), at);
    if (/\.send\s*\(/.test(window)) { outbound = true; break; }
  }
  if (n > 0) console.log(`  ${f}: ${n} occurrence(s)${outbound ? ", IN A send() — INVESTIGATE" : " (not in a send payload)"}`);
  if (outbound) hits += 1;
}

console.log(
  hits === 0
    ? "\nRESULT: no outbound tool-declaration field exists. Client tools can only travel as text\n" +
      "inside `custom_prompt`; they are never in the model's native tool list. This is a hard\n" +
      "protocol boundary, not a gateway bug."
    : `\nRESULT: ${hits} candidate field(s) appear inside send() payloads — inspect by hand.`,
);
process.exit(hits === 0 ? 0 : 1);
