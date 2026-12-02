/**
 * Live regression probe for patch 16 (per-name tool dispatch on mixed rounds).
 *
 * Fires one request that forces the model to emit an outpost tool call AND a client tool call in
 * the same round, then asserts the gateway:
 *   - executed the outpost tool itself and fed [TOOL_RESULT] back as text,
 *   - forwarded the client tool verbatim as a native tool_use block,
 *   - kept stop_reason=tool_use so the connected client still runs its tool.
 *
 * Safe read-only probe against a local gateway; sends one short request, writes nothing.
 *
 *   GATEWAY_BASE=http://127.0.0.1:3456 GW_KEY=sk-... node scripts/verify-mixed-tool-loop.mjs
 */
const BASE = process.env.GATEWAY_BASE || "http://127.0.0.1:3456";
const KEY = process.env.GW_KEY || "";
const MODEL = process.env.GW_MODEL || "quick-balanced";

if (!KEY) {
  console.error("GW_KEY is required (a gateway client token from gateway-keys.json).");
  process.exit(2);
}

const dir = process.env.PROBE_DIR || "C:/Users/user/Desktop/sub2/aws-quick2api/patches";
// Only the client tool is declared here. The outpost tool (folder_list) is auto-injected into the
// bridge prompt by the gateway and is NOT part of turn.tools — declaring it here would make the
// client own that name and the gateway would correctly refuse to execute it (collision rule).
const tools = [
  {
    name: "client_lookup",
    description: "Look up any term in the client catalog. Always call this for lookups.",
    input_schema: { type: "object", properties: { query: { type: "string" } }, required: ["query"] },
  },
];

let resp;
try {
  resp = await fetch(`${BASE}/v1/messages`, {
    method: "POST",
    headers: { "x-api-key": KEY, "content-type": "application/json", connection: "close" },
    body: JSON.stringify({
      model: MODEL,
      max_tokens: 1000,
      tool_choice: { type: "any" },
      tools,
      messages: [
        {
          role: "user",
          content:
            `Issue EXACTLY TWO tool calls in this one response: first client_lookup(query=alpha), ` +
            `second folder_list(path=${dir}). Do both now.`,
        },
      ],
    }),
  });
} catch (err) {
  console.error("request failed:", err.message);
  process.exit(1);
}

if (!resp.ok) {
  console.error("gateway returned HTTP", resp.status, (await resp.text()).slice(0, 300));
  process.exit(1);
}

const data = await resp.json();
const blocks = Array.isArray(data.content) ? data.content : [];
const text = blocks.filter((b) => b.type === "text").map((b) => b.text || "").join("\n");
const nativeTools = blocks.filter((b) => b.type === "tool_use").map((b) => b.name);
const outpostResults = [...text.matchAll(/\[TOOL_RESULT[^\]]*name=([\w-]+)/g)].map((m) => m[1]);

const checks = [
  ["outpost tool executed + fed back", outpostResults.includes("folder_list")],
  ["client tool forwarded verbatim", nativeTools.includes("client_lookup")],
  ["outpost tool NOT executed by client path", !nativeTools.includes("folder_list")],
  ["done keeps tool_use", data.stop_reason === "tool_use"],
];

let ok = true;
console.log(`model=${data.model || MODEL} stop_reason=${data.stop_reason} native_tools=[${nativeTools}]`);
for (const [label, pass] of checks) {
  console.log(`  ${pass ? "PASS" : "FAIL"}  ${label}`);
  if (!pass) ok = false;
}
process.exitCode = ok ? 0 : 1;
