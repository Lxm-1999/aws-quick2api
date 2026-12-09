import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { encodeEventStream } from "../src/aws-quick/event-stream-cbor.js";
import { serializeOAuthCredential } from "../src/aws-quick/oauth-client.js";
import { loadConfigFromEnv } from "../src/core/config.js";
import { QuickExecutionEngine } from "../src/core/engine.js";
import { collectToolCallsFromEvents, wrapWithGatewayToolLoop } from "../src/core/gateway-tool-loop.js";
import { UpstreamKeyPool } from "../src/core/key-pool.js";
import {
  extractWorkingDirectory,
  planOutpostLocalTools,
  resolveRelativeToolPaths,
} from "../src/core/outpost-local-tools.js";
import type { GatewayStreamEvent, NormalizedTool } from "../src/core/types.js";
import { parseChatCompletionsRequest } from "../src/protocols/openai.js";
import { UsageTracker } from "../src/services/usage-tracker.js";

/**
 * Engine-level proof of the outpost local-tool behaviour: what the model is told, which calls the
 * bridge whitelist lets through, and where a `local_*` call is executed. The upstream is a fake
 * AWS Quick WebSocket server; no real quickwork-agent (port 18780) and no gateway port is touched.
 */

async function drain(gen: AsyncIterable<GatewayStreamEvent>): Promise<GatewayStreamEvent[]> {
  const out: GatewayStreamEvent[] = [];
  for await (const ev of gen) out.push(ev);
  return out;
}

async function startHarness(firstReply: string): Promise<{
  engine: QuickExecutionEngine;
  pool: UpstreamKeyPool;
  prompts: string[];
  close: () => Promise<void>;
}> {
  const { WebSocket, WebSocketServer } = await import("ws");
  const sendCloudOutput = (ws: import("ws").WebSocket, ev: Record<string, unknown>) => {
    const b64 = Buffer.from(JSON.stringify(ev), "utf8").toString("base64");
    ws.send(
      encodeEventStream(
        { ":event-type": "rawOutputEvent", ":content-type": "application/json", ":message-type": "event" },
        Buffer.from(JSON.stringify({ payload: b64 }), "utf8"),
      ),
    );
  };
  const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await new Promise<void>((resolve) => wss.once("listening", resolve));
  const addr = wss.address() as import("node:net").AddressInfo;

  const prompts: string[] = [];
  let userMessageIndex = 0;
  wss.on("connection", (ws) => {
    sendCloudOutput(ws, { type: "connected", payload: { user: { email: "mock@example.com" } } });
    ws.on("message", (raw) => {
      const outer = JSON.parse(raw.toString("utf8")) as { payload?: { payload?: string } };
      const b64 = outer.payload?.payload;
      if (!b64) return;
      const inner = JSON.parse(Buffer.from(b64, "base64").toString("utf8")) as {
        type?: string;
        payload?: Record<string, unknown>;
      };
      if (inner.type === "ping") return;
      if (inner.type === "session_connect") {
        sendCloudOutput(ws, { type: "session_established", payload: {} });
        return;
      }
      if (inner.type !== "user_message") return;
      const p = inner.payload || {};
      prompts.push(`${String(p.text || "")}\n${String(p.custom_prompt || "")}`);
      const tid = String(p.thread_id || "");
      const round = userMessageIndex;
      userMessageIndex += 1;
      sendCloudOutput(ws, { type: "routing_decision", payload: { resolved_model_id: "us.anthropic.claude-opus-5-5" } });
      sendCloudOutput(ws, { type: "text_delta", payload: { delta: round === 0 ? firstReply : "DONE-AFTER-TOOL" } });
      sendCloudOutput(ws, { type: "turn_usage", payload: { input_tokens: 10, output_tokens: 3, cache_read_tokens: 0, cache_write_tokens: 0 } });
      sendCloudOutput(ws, { type: "message_complete", thread_id: tid, payload: {} });
    });
  });

  const cfg = loadConfigFromEnv({
    QUICK_TOKENS: [
      serializeOAuthCredential({
        clientId: "acct-a",
        clientSecret: "mock-client-secret",
        refreshToken: "mock-refresh-token",
        accessToken: "token-acct-a",
        expiresAt: Date.now() + 3_600_000,
        wsHost: "api.us-east-1.quick.aws.com",
        region: "us-east-1",
        issuerUrl: "https://oidc.us-east-1.amazonaws.com",
      }),
    ].join(","),
    INCOGNITO: "true",
    AUTO_ENSURE_CODING_AGENT: "false",
  });
  const pool = new UpstreamKeyPool(cfg);
  const engine = new QuickExecutionEngine({
    config: cfg,
    usageTracker: new UsageTracker(),
    webSocketFactory: (url) => new WebSocket(url.replace(/^wss:\/\/[^/]+/, `ws://127.0.0.1:${addr.port}`)),
  });
  return {
    engine,
    pool,
    prompts,
    close: async () => {
      await engine.disposeAll();
      await new Promise<void>((resolve) => wss.close(() => resolve()));
    },
  };
}

const clientTools = [
  { type: "function" as const, function: { name: "Read", description: "Read a file", parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } } },
];

const agentDefs: NormalizedTool[] = [
  { name: "url_fetch", description: "fetch a url on this machine", inputSchema: { type: "object", properties: { url: { type: "string" } }, required: ["url"] } },
  { name: "file_read", description: "read a local file", inputSchema: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } },
];

function run(h: Awaited<ReturnType<typeof startHarness>>, turn: ReturnType<typeof parseChatCompletionsRequest>) {
  return h.engine.executeTurnWithPool(turn, h.pool);
}

describe("outpost local tools: engine injection and whitelist", () => {
  it("declares local_* tools to the model and lets the model's local_* call through to the caller", async () => {
    const h = await startHarness('<tool_call>{"name":"local_url_fetch","arguments":{"url":"https://example.com/"}}</tool_call>');
    try {
      const turn = parseChatCompletionsRequest({
        model: "quick-smart[effort=medium]",
        stream: false,
        messages: [{ role: "user", content: "fetch example.com" }],
        tools: clientTools,
      });
      turn.outpostLocalTools = planOutpostLocalTools(agentDefs, turn.tools).tools;
      const events = await drain(run(h, turn));
      assert.equal(h.prompts.length, 1);
      assert.equal(h.prompts[0].includes('"name":"local_url_fetch"'), true, "local_url_fetch schema declared");
      assert.equal(h.prompts[0].includes('"name":"local_file_read"'), true, "local_file_read schema declared");
      assert.equal(h.prompts[0].includes('"name":"Read"'), true, "client tool still declared");
      assert.match(h.prompts[0], /Gateway-run tools:[^\n]*local_url_fetch/, "says the gateway runs it");
      assert.equal(
        collectToolCallsFromEvents(events).some((c) => c.name === "local_url_fetch"),
        true,
        "whitelisted: the call is parsed, not dropped",
      );
    } finally {
      await h.close();
    }
  });

  it("without a plan the same local_* call is not declared and is dropped", async () => {
    const h = await startHarness('<tool_call>{"name":"local_url_fetch","arguments":{"url":"https://example.com/"}}</tool_call>');
    try {
      const turn = parseChatCompletionsRequest({
        model: "quick-smart[effort=medium]",
        stream: false,
        messages: [{ role: "user", content: "fetch example.com" }],
        tools: clientTools,
      });
      const events = await drain(run(h, turn));
      assert.equal(h.prompts[0].includes("local_url_fetch"), false, "not declared");
      assert.equal(collectToolCallsFromEvents(events).some((c) => c.name === "local_url_fetch"), false, "call suppressed");
    } finally {
      await h.close();
    }
  });

  it("plain-text turns (no client tools) never gain local_* tools", async () => {
    const h = await startHarness("hello");
    try {
      const turn = parseChatCompletionsRequest({
        model: "quick-smart[effort=medium]",
        stream: false,
        messages: [{ role: "user", content: "hello" }],
      });
      turn.outpostLocalTools = planOutpostLocalTools(agentDefs, turn.tools).tools;
      await drain(run(h, turn));
      assert.equal(h.prompts[0].includes("local_url_fetch"), false);
    } finally {
      await h.close();
    }
  });
});

describe("gateway url_fetch: declared and not blocked", () => {
  it("declares url_fetch and lets the model's url_fetch call through to the gateway loop", async () => {
    const prev = process.env.GATEWAY_URL_FETCH_ENABLED;
    delete process.env.GATEWAY_URL_FETCH_ENABLED;
    const h = await startHarness('<tool_call>{"name":"url_fetch","arguments":{"url":"https://example.com/"}}</tool_call>');
    try {
      const turn = parseChatCompletionsRequest({
        model: "quick-smart[effort=medium]",
        stream: false,
        messages: [{ role: "user", content: "fetch example.com" }],
        tools: clientTools,
      });
      const events = await drain(run(h, turn));
      assert.equal(h.prompts[0].includes('"name":"url_fetch"'), true, "url_fetch schema declared");
      assert.match(h.prompts[0], /Gateway-run tools:[^\n]*url_fetch/);
      assert.equal(collectToolCallsFromEvents(events).some((c) => c.name === "url_fetch"), true, "call not dropped");
    } finally {
      await h.close();
      if (prev === undefined) delete process.env.GATEWAY_URL_FETCH_ENABLED;
      else process.env.GATEWAY_URL_FETCH_ENABLED = prev;
    }
  });

  it("GATEWAY_URL_FETCH_ENABLED=false: url_fetch is not declared and the call is dropped", async () => {
    const prev = process.env.GATEWAY_URL_FETCH_ENABLED;
    process.env.GATEWAY_URL_FETCH_ENABLED = "false";
    const h = await startHarness('<tool_call>{"name":"url_fetch","arguments":{"url":"https://example.com/"}}</tool_call>');
    try {
      const turn = parseChatCompletionsRequest({
        model: "quick-smart[effort=medium]",
        stream: false,
        messages: [{ role: "user", content: "fetch example.com" }],
        tools: clientTools,
      });
      const events = await drain(run(h, turn));
      assert.equal(h.prompts[0].includes('"name":"url_fetch"'), false);
      assert.equal(collectToolCallsFromEvents(events).some((c) => c.name === "url_fetch"), false);
    } finally {
      await h.close();
      if (prev === undefined) delete process.env.GATEWAY_URL_FETCH_ENABLED;
      else process.env.GATEWAY_URL_FETCH_ENABLED = prev;
    }
  });
});

describe("outpost local tools: local execution dispatch through the gateway tool loop", () => {
  it("runs a local_* call on the local executor with the ORIGINAL name, feeds the result back, and never forwards it to the client", async () => {
    const h = await startHarness('<tool_call>{"name":"local_file_read","arguments":{"path":"./a.txt"}}</tool_call>');
    try {
      const turn = parseChatCompletionsRequest({
        model: "quick-smart[effort=medium]",
        stream: false,
        messages: [
          { role: "system", content: "Env:\n - Primary working directory: C:\\proj\n - Platform: win32" },
          { role: "user", content: "read a.txt" },
        ],
        tools: clientTools,
      });
      const plan = planOutpostLocalTools(agentDefs, turn.tools);
      turn.outpostLocalTools = plan.tools;
      const executed: Array<{ tool: string; args: Record<string, unknown> }> = [];
      const events = await drain(
        wrapWithGatewayToolLoop(turn, {
          enabled: true,
          isGatewayTool: (name) => plan.originalByExposed.has(name),
          execute: async (call) => {
            const original = plan.originalByExposed.get(call.name) as string;
            const args = resolveRelativeToolPaths(call.argsObject ?? {}, extractWorkingDirectory(turn.systemPrompt));
            executed.push({ tool: original, args });
            return "STUB-LOCAL-RESULT";
          },
          createEvents: (t) => run(h, t),
        }),
      );
      assert.equal(executed.length, 1, "executed exactly once on the local side");
      assert.equal(executed[0].tool, "file_read", "the agent receives the original (unprefixed) name");
      assert.equal(executed[0].args.path, "C:\\proj/a.txt", "relative path resolved against the client's cwd");
      assert.equal(h.prompts.length, 2, "the loop re-asked the model with the result");
      assert.equal(h.prompts[1].includes("STUB-LOCAL-RESULT"), true, "local result fed back to the model");
      assert.equal(collectToolCallsFromEvents(events).length, 0, "the gateway-run call is not forwarded to the client");
      assert.equal(
        events.some((ev) => ev.type === "text" && ev.text.includes("DONE-AFTER-TOOL")),
        true,
        "the final answer reaches the client",
      );
    } finally {
      await h.close();
    }
  });
});
