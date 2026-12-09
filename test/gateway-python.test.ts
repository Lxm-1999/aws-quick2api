import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { encodeEventStream } from "../src/aws-quick/event-stream-cbor.js";
import { serializeOAuthCredential } from "../src/aws-quick/oauth-client.js";
import { loadConfigFromEnv } from "../src/core/config.js";
import { QuickExecutionEngine } from "../src/core/engine.js";
import {
  extractPythonCode,
  formatPythonResult,
  GATEWAY_PYTHON_TOOL,
  GATEWAY_PYTHON_TOOL_NAME,
  isGatewayPythonAvailable,
  isGatewayPythonEnabled,
  isGatewayPythonTool,
  resolveGatewayPythonBin,
  resolveGatewayPythonTimeoutMs,
  runGatewayPython,
} from "../src/core/gateway-python.js";
import { collectToolCallsFromEvents, resolveGatewayToolLoop } from "../src/core/gateway-tool-loop.js";
import type { GatewayStreamEvent } from "../src/core/types.js";
import { UpstreamKeyPool } from "../src/core/key-pool.js";
import { parseAnthropicMessagesRequest } from "../src/protocols/anthropic.js";
import { parseChatCompletionsRequest } from "../src/protocols/openai.js";
import { UsageTracker } from "../src/services/usage-tracker.js";

const localPython = isGatewayPythonAvailable(resolveGatewayPythonBin({}));

describe("gateway-python: the local replacement for the blocked cloud sandbox tool", () => {
  it("advertises exactly one required `code` string", () => {
    assert.equal(GATEWAY_PYTHON_TOOL.name, "run_python");
    assert.deepEqual(GATEWAY_PYTHON_TOOL.inputSchema.required, ["code"]);
    assert.deepEqual(Object.keys(GATEWAY_PYTHON_TOOL.inputSchema.properties), ["code"]);
  });

  it("recognises only its own exact tool name", () => {
    assert.equal(isGatewayPythonTool("run_python"), true);
    assert.equal(isGatewayPythonTool(" run_python "), true);
    assert.equal(isGatewayPythonTool("run_python_with_write"), false);
    assert.equal(isGatewayPythonTool("run_powershell"), false);
    assert.equal(isGatewayPythonTool(undefined), false);
  });

  it("takes the snippet from every argument name models actually use", () => {
    assert.equal(extractPythonCode({ code: "print(1)" }), "print(1)");
    assert.equal(extractPythonCode({ script: "print(2)" }), "print(2)");
    assert.equal(extractPythonCode({ source: "print(3)" }), "print(3)");
    assert.equal(extractPythonCode({ python: "print(4)" }), "print(4)");
    assert.equal(extractPythonCode({ command: "print(5)" }), "print(5)");
    assert.equal(extractPythonCode({ code: "   " }), "", "whitespace is not a snippet");
    assert.equal(extractPythonCode({}), "");
    assert.equal(extractPythonCode(undefined), "");
  });

  it("`GATEWAY_PYTHON_ENABLED=false` turns the tool off regardless of the interpreter", () => {
    assert.equal(isGatewayPythonEnabled({ GATEWAY_PYTHON_ENABLED: "false" }), false);
    assert.equal(isGatewayPythonEnabled({ GATEWAY_PYTHON_ENABLED: "0" }), false);
    assert.equal(isGatewayPythonEnabled({ GATEWAY_PYTHON_ENABLED: "off" }), false);
    // Any other value defers to whether the interpreter can actually be spawned.
    assert.equal(isGatewayPythonEnabled({ GATEWAY_PYTHON_ENABLED: "true" }), localPython);
    // A missing interpreter means the tool is never advertised, so the model is not asked to call it.
    assert.equal(isGatewayPythonEnabled({ GATEWAY_PYTHON_BIN: "definitely-not-python-xyz" }), false);
  });

  it("timeout: 120s default, env override honoured, junk falls back, floor 1s", () => {
    assert.equal(resolveGatewayPythonTimeoutMs({}), 120_000);
    assert.equal(resolveGatewayPythonTimeoutMs({ GATEWAY_PYTHON_TIMEOUT_MS: "5000" }), 5_000);
    assert.equal(resolveGatewayPythonTimeoutMs({ GATEWAY_PYTHON_TIMEOUT_MS: "abc" }), 120_000);
    assert.equal(resolveGatewayPythonTimeoutMs({ GATEWAY_PYTHON_TIMEOUT_MS: "10" }), 1_000);
  });

  it("the gateway loop is armed by either local executor", () => {
    assert.equal(
      resolveGatewayToolLoop({ GATEWAY_POWERSHELL_ENABLED: "false", GATEWAY_PYTHON_ENABLED: "true" }).enabled,
      localPython,
      "python alone can arm the loop, subject to the interpreter check",
    );
    assert.equal(
      resolveGatewayToolLoop({ GATEWAY_POWERSHELL_ENABLED: "false", GATEWAY_PYTHON_ENABLED: "false" }).enabled,
      false,
    );
  });

  it("formats stdout, stderr, exit code and the real timeout", () => {
    const text = formatPythonResult({
      stdout: "42",
      stderr: "",
      exitCode: 0,
      timedOut: false,
      timeoutMs: 120_000,
      cwd: "/tmp",
    });
    assert.equal(text, "42\n[exitCode: 0]");
    const withErr = formatPythonResult({
      stdout: "",
      stderr: "boom",
      exitCode: 1,
      timedOut: false,
      timeoutMs: 120_000,
      cwd: "/tmp",
    });
    assert.ok(withErr.includes("stderr:\nboom") && withErr.includes("[no output]") && withErr.includes("[exitCode: 1]"));
    const timedOut = formatPythonResult({
      stdout: "",
      stderr: "",
      exitCode: null,
      timedOut: true,
      timeoutMs: 2_500,
      cwd: "/tmp",
    });
    assert.ok(timedOut.includes("timed out after 2500ms") && timedOut.includes("[exitCode: n/a]"));
  });
});

describe("gateway-python: real execution on this host", { skip: !localPython }, () => {
  it("returns real stdout, and non-ASCII output survives the pipe intact", async () => {
    const r = await runGatewayPython('print("中文输出 ok")');
    assert.equal(r.exitCode, 0);
    assert.equal(r.stdout.trim(), "中文输出 ok");
  });

  it("reports a non-zero exit code and stderr instead of throwing", async () => {
    const r = await runGatewayPython('import sys\nsys.stderr.write("bad thing\\n")\nsys.exit(3)');
    assert.equal(r.exitCode, 3);
    assert.ok(r.stderr.includes("bad thing"));
  });

  it("runs a multi-line snippet with a real newline-sensitive body (no argv quoting loss)", async () => {
    const r = await runGatewayPython('def f(x):\n    return x * 2\nprint(f(21))');
    assert.equal(r.stdout.trim(), "42");
  });

  it("keeps the working directory across calls, so a written file can be read back", async () => {
    const write = await runGatewayPython('open("shared-state.txt", "w", encoding="utf-8").write("persisted")');
    assert.equal(write.exitCode, 0);
    const read = await runGatewayPython('print(open("shared-state.txt", encoding="utf-8").read())');
    assert.equal(read.stdout.trim(), "persisted");
  });

  it("times out and reports the real limit instead of hanging the turn", async () => {
    const r = await runGatewayPython("import time\ntime.sleep(30)", 1_000);
    assert.equal(r.timedOut, true);
    assert.equal(r.timeoutMs, 1_000);
    assert.equal(r.exitCode, null);
  });

  it("rejects empty code without spawning an interpreter", async () => {
    const r = await runGatewayPython("   ");
    assert.equal(r.stderr, "empty code");
    assert.equal(r.exitCode, null);
  });
});

describe("gateway-python: engine declares it and lets the call through", () => {
  /**
   * Fake AWS Quick upstream. Round 1 answers with a `<tool_call>` for `run_python`, round 2 with prose,
   * so the prompt and the parse path can both be asserted.
   */
  async function startHarness(): Promise<{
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
    let round = 0;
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
        const text = `${String(p.text || "")}\n${String(p.custom_prompt || "")}`;
        const tid = String(p.thread_id || "");
        prompts.push(text);
        const n = round;
        round += 1;
        sendCloudOutput(ws, { type: "routing_decision", payload: { resolved_model_id: "us.anthropic.claude-sonnet-5-5" } });
        sendCloudOutput(ws, {
          type: "text_delta",
          payload: {
            delta:
              n === 0
                ? 'Computing.\n<tool_call>{"name":"run_python","arguments":{"code":"print(6*7)"}}</tool_call>'
                : "The answer is 42.",
          },
        });
        sendCloudOutput(ws, {
          type: "turn_usage",
          payload: { input_tokens: 10, output_tokens: 3, cache_read_tokens: 0, cache_write_tokens: 0 },
        });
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
    {
      type: "function" as const,
      function: {
        name: "Read",
        description: "Read a file",
        parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
      },
    },
  ];

  async function drain(gen: AsyncGenerator<GatewayStreamEvent, void, unknown>): Promise<GatewayStreamEvent[]> {
    const out: GatewayStreamEvent[] = [];
    for await (const ev of gen) out.push(ev);
    return out;
  }

  it("declares local run_python next to the client's tools and parses the model's call", async () => {
    if (!localPython) return;
    const h = await startHarness();
    try {
      const turn = parseChatCompletionsRequest({
        model: "quick-balanced[effort=medium]",
        stream: false,
        messages: [{ role: "user", content: "what is 6*7" }],
        tools: clientTools,
      });
      const events = await drain(h.engine.executeTurnWithPool(turn, h.pool));
      assert.equal(h.prompts.length, 1);
      assert.equal(h.prompts[0].includes('"name":"run_python"'), true, "local schema declared in the prompt");
      assert.equal(h.prompts[0].includes('"name":"Read"'), true, "client tool still declared");
      assert.equal(h.prompts[0].includes("Gateway-run tools:"), true, "says where the result comes from");
      assert.equal(h.prompts[0].includes("run_python"), true);
      assert.equal(
        collectToolCallsFromEvents(events).some((c) => c.name === "run_python"),
        true,
        "the call reaches the gateway loop instead of being dropped as an unknown tool",
      );
    } finally {
      await h.close();
    }
  });

  it("with the tool off, run_python is neither declared nor let through", async () => {
    const prev = process.env.GATEWAY_PYTHON_ENABLED;
    process.env.GATEWAY_PYTHON_ENABLED = "false";
    const h = await startHarness();
    try {
      for (const parse of [
        () =>
          parseChatCompletionsRequest({
            model: "quick-balanced[effort=medium]",
            stream: false,
            messages: [{ role: "user", content: "what is 6*7" }],
            tools: clientTools,
          }),
        () =>
          parseAnthropicMessagesRequest({
            model: "quick-balanced",
            max_tokens: 256,
            messages: [{ role: "user", content: [{ type: "text", text: "what is 6*7" }] }],
            tools: [{ name: "Read", description: "Read a file", input_schema: { type: "object" } }],
          }),
      ]) {
        const turn = parse();
        const events = await drain(h.engine.executeTurnWithPool(turn, h.pool));
        assert.equal(h.prompts.at(-1)!.includes('"name":"run_python"'), false, "not declared");
        assert.equal(
          collectToolCallsFromEvents(events).some((c) => c.name === "run_python"),
          false,
          "not whitelisted, so the call is suppressed",
        );
      }
    } finally {
      await h.close();
      if (prev === undefined) delete process.env.GATEWAY_PYTHON_ENABLED;
      else process.env.GATEWAY_PYTHON_ENABLED = prev;
    }
  });

  it("plain-text requests (no client tools) stay byte-identical", async () => {
    const h = await startHarness();
    try {
      const turn = parseAnthropicMessagesRequest({
        model: "quick-balanced",
        max_tokens: 256,
        messages: [{ role: "user", content: [{ type: "text", text: "hello" }] }],
      });
      await drain(h.engine.executeTurnWithPool(turn, h.pool));
      assert.equal(h.prompts.length, 1);
      assert.equal(h.prompts[0].includes("run_python"), false, "no local tool on a tool-less turn");
    } finally {
      await h.close();
    }
  });
});
