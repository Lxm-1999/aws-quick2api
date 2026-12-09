import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { WebSocket as WsClient, WebSocketServer } from "ws";
import {
  decodeCloudOutputFrame,
  encodeCloudInputFrame,
  encodeEventStream,
} from "../src/aws-quick/event-stream-cbor.js";
import { runTurnStream } from "../src/core/turn-stream-runner.js";
import { StreamingToolCallFilter } from "../src/core/tool-bridge.js";
import { StreamingUiTagSanitizer } from "../src/core/ui-tag-sanitizer.js";
import { WarmSessionPool } from "../src/core/warm-session-pool.js";
import { UsageTracker } from "../src/services/usage-tracker.js";
import { anthropicMessagesAdapter, parseAnthropicMessagesRequest } from "../src/protocols/anthropic.js";
import { openAiChatAdapter, parseChatCompletionsRequest } from "../src/protocols/openai.js";

const sendCloudOut = (sock: WsClient, ev: Record<string, unknown>) => {
  const b64 = Buffer.from(JSON.stringify(ev), "utf8").toString("base64");
  sock.send(
    encodeEventStream(
      { ":event-type": "rawOutputEvent", ":content-type": "application/json", ":message-type": "event" },
      Buffer.from(JSON.stringify({ payload: b64 }), "utf8"),
    ),
  );
};

type Scenario = "prose" | "tool_call";

describe("max_tokens enforcement end-to-end (mock upstream WS)", () => {
  it("maps the cap to max_tokens / length, ignores thinking, and never cuts a tool call", async () => {
    let scenario: Scenario = "prose";
    const stopGenThreads: string[] = [];

    const wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
    await new Promise<void>((res) => wss.once("listening", res));
    const port = (wss.address() as { port: number }).port;
    wss.on("connection", (sock: WsClient) => {
      sock.on("message", (raw) => {
        let inner: { type?: string; payload?: Record<string, unknown> } | undefined;
        try {
          const outer = JSON.parse(raw.toString("utf8")) as { payload?: { payload?: string } };
          if (outer.payload?.payload) {
            inner = JSON.parse(Buffer.from(outer.payload.payload, "base64").toString("utf8"));
          }
        } catch {
          return;
        }
        if (!inner) return;
        if (inner.type === "session_connect") {
          sendCloudOut(sock, { type: "session_established", payload: {} });
        } else if (inner.type === "stop_generation") {
          stopGenThreads.push(String(inner.payload?.thread_id || ""));
          sendCloudOut(sock, { type: "turn_aborted", thread_id: inner.payload?.thread_id, payload: {} });
        } else if (inner.type === "user_message") {
          const tid = String(inner.payload?.thread_id || "th-cap");
          sendCloudOut(sock, { type: "message_start", thread_id: tid, message_id: "asst-cap", payload: {} });
          if (scenario === "prose") {
            // Long thinking must not count against the output cap.
            sendCloudOut(sock, {
              type: "thinking_delta",
              thread_id: tid,
              payload: { delta: "Thinking about it at length. ".repeat(40) },
            });
            for (const d of ["Alpha ", "Beta ", "Gamma ", "Delta Epsilon"]) {
              sendCloudOut(sock, { type: "text_delta", thread_id: tid, payload: { delta: d } });
            }
          } else {
            sendCloudOut(sock, {
              type: "text_delta",
              thread_id: tid,
              payload: {
                delta:
                  'Writing.<tool_call>{"name":"Write","arguments":{"file_path":"a.txt","content":"' +
                  "x".repeat(400) +
                  '"}}</tool_call>',
              },
            });
          }
          sendCloudOut(sock, { type: "message_complete", thread_id: tid, payload: {} });
        }
      });
    });

    const warmPool = new WarmSessionPool({ maxWarmSessions: 4, warmSessionTtlMs: 60_000 });
    const usageTracker = new UsageTracker();
    const makeStream = (turn: ReturnType<typeof parseAnthropicMessagesRequest>, sc: Scenario, tid: string) => {
      scenario = sc;
      const ws = new WsClient(`ws://127.0.0.1:${port}`);
      return runTurnStream({
        ws,
        isReusedOpenWs: false,
        encodeFrame: encodeCloudInputFrame,
        decodeFrame: decodeCloudOutputFrame,
        isWeb: false,
        surfaceType: "QUICK_WORK_DESKTOP_MAC",
        appVersion: "1.0",
        surfaceName: "desktop",
        outpostId: "op-cap",
        turn,
        apiKey: "oauth:mock",
        slotId: "slot-cap",
        execMode: "incognito",
        selection: { model: "quick-balanced", agentMode: "balanced", thinkingEffort: "high" },
        isIncognito: true,
        isWarmIncremental: false,
        isInternalHelperCall: false,
        threadId: tid,
        effectiveRootThreadId: tid,
        chunks: ["test"],
        effectiveCustomPrompt: null,
        attachments: [],
        toolFilter: turn.tools.length > 0 ? new StreamingToolCallFilter(new Set(turn.tools.map((t) => t.name))) : null,
        uiTagSanitizer: new StreamingUiTagSanitizer(),
        runMaxTimeoutMs: 5_000,
        runIdleTimeoutMs: 5_000,
        showRoutedModelInThinking: false,
        webSearchEnabled: false,
        usageTracker,
        warmPool,
      });
    };

    try {
      // 1. Anthropic: cap of 3 tokens = 12 latin chars -> cut mid-word, stop_reason max_tokens, upstream stopped.
      const anthTurn = parseAnthropicMessagesRequest({
        model: "quick-balanced-think",
        max_tokens: 3,
        messages: [{ role: "user", content: "Say Alpha Beta Gamma" }],
      });
      assert.equal(anthTurn.maxOutputTokens, 3);
      const anth = (await anthropicMessagesAdapter.collectJson(
        makeStream(anthTurn, "prose", "th-cap-anth"),
        anthTurn,
      )) as { stop_reason: string; content: Array<{ type: string; text?: string; thinking?: string }> };
      assert.equal(anth.stop_reason, "max_tokens");
      assert.equal(anth.content.find((b) => b.type === "text")?.text, "Alpha Beta G");
      await new Promise((r) => setTimeout(r, 40));
      assert.ok(stopGenThreads.includes("th-cap-anth"), "must send upstream stop_generation");

      // 2. Anthropic SSE: message_delta carries max_tokens and the stream ends with message_stop.
      const sseTurn = { ...anthTurn, stream: true };
      const sse: string[] = [];
      for await (const c of anthropicMessagesAdapter.streamSse(makeStream(sseTurn, "prose", "th-cap-sse"), sseTurn)) {
        sse.push(c);
      }
      const sseAll = sse.join("");
      assert.match(sseAll, /"stop_reason":"max_tokens"/);
      assert.match(sseAll, /event: message_stop/);
      assert.ok(!sseAll.includes("Delta"), "text past the cap must not be streamed");

      // 3. OpenAI Chat: finish_reason length.
      const oaTurn = parseChatCompletionsRequest({
        model: "quick-balanced",
        max_tokens: 3,
        messages: [{ role: "user", content: "Say Alpha Beta Gamma" }],
      });
      assert.equal(oaTurn.maxOutputTokens, 3);
      const oa = (await openAiChatAdapter.collectJson(
        makeStream(oaTurn, "prose", "th-cap-oa"),
        oaTurn,
      )) as { choices: Array<{ finish_reason: string; message: { content: string } }> };
      assert.equal(oa.choices[0]!.finish_reason, "length");
      assert.equal(oa.choices[0]!.message.content, "Alpha Beta G");

      // 4. A cap large enough for the reply leaves it untouched and a normal end_turn.
      const bigTurn = parseAnthropicMessagesRequest({
        model: "quick-balanced-think",
        max_tokens: 500,
        messages: [{ role: "user", content: "Say Alpha Beta Gamma" }],
      });
      const big = (await anthropicMessagesAdapter.collectJson(
        makeStream(bigTurn, "prose", "th-cap-big"),
        bigTurn,
      )) as { stop_reason: string; content: Array<{ type: string; text?: string }> };
      assert.equal(big.stop_reason, "end_turn");
      assert.equal(big.content.find((b) => b.type === "text")?.text, "Alpha Beta Gamma Delta Epsilon");

      // 5. A tool call larger than the cap stays whole: only prose is counted.
      const toolTurn = parseAnthropicMessagesRequest({
        model: "quick-balanced-think",
        max_tokens: 100,
        tools: [
          {
            name: "Write",
            description: "Write a file",
            input_schema: {
              type: "object",
              properties: { file_path: { type: "string" }, content: { type: "string" } },
              required: ["file_path", "content"],
            },
          },
        ],
        messages: [{ role: "user", content: "Write a.txt" }],
      });
      const tool = (await anthropicMessagesAdapter.collectJson(
        makeStream(toolTurn, "tool_call", "th-cap-tool"),
        toolTurn,
      )) as { stop_reason: string; content: Array<{ type: string; input?: { content?: string } }> };
      assert.equal(tool.stop_reason, "tool_use");
      const toolBlock = tool.content.find((b) => b.type === "tool_use");
      assert.equal(toolBlock?.input?.content?.length, 400, "tool arguments must arrive complete");
    } finally {
      await warmPool.disposeAll?.();
      await new Promise<void>((res) => wss.close(() => res()));
    }
  });
});
