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
import { resolveModelSelection } from "../src/services/model-catalog.js";
import { createConverseAdapter, crc32, parseConverseRequest } from "../src/protocols/converse.js";

const MODELS = ["claude-sonnet-5-5-max", "claude-opus-5-5-high"] as const;
const BIG = 20_000;

const sendCloudOut = (sock: WsClient, ev: Record<string, unknown>) => {
  const b64 = Buffer.from(JSON.stringify(ev), "utf8").toString("base64");
  sock.send(
    encodeEventStream(
      { ":event-type": "rawOutputEvent", ":content-type": "application/json", ":message-type": "event" },
      Buffer.from(JSON.stringify({ payload: b64 }), "utf8"),
    ),
  );
};

function decodeFrames(buf: Buffer): Array<{ type: string; payload: Record<string, any> }> {
  const out: Array<{ type: string; payload: Record<string, any> }> = [];
  let off = 0;
  while (off < buf.length) {
    const total = buf.readUInt32BE(off);
    const headersLen = buf.readUInt32BE(off + 4);
    const frame = buf.subarray(off, off + total);
    assert.equal(buf.readUInt32BE(off + 8), crc32(frame.subarray(0, 8)), "prelude CRC");
    assert.equal(frame.readUInt32BE(total - 4), crc32(frame.subarray(0, total - 4)), "message CRC");
    let h = 12;
    let type = "";
    while (h < 12 + headersLen) {
      const nameLen = frame.readUInt8(h++);
      const name = frame.subarray(h, h + nameLen).toString("utf8");
      h += nameLen + 1;
      const valLen = frame.readUInt16BE(h);
      h += 2;
      const val = frame.subarray(h, h + valLen).toString("utf8");
      h += valLen;
      if (name === ":event-type" || name === ":exception-type") type = val;
    }
    out.push({ type, payload: JSON.parse(frame.subarray(12 + headersLen, total - 4).toString("utf8")) });
    off += total;
  }
  return out;
}

const tools = [
  {
    toolSpec: {
      name: "Write",
      description: "Write a file",
      inputSchema: {
        json: {
          type: "object",
          properties: { file_path: { type: "string" }, content: { type: "string" } },
          required: ["file_path", "content"],
        },
      },
    },
  },
];

const firstTurnBody = (prompt: string) => ({
  messages: [{ role: "user", content: [{ text: prompt }] }],
  inferenceConfig: { maxTokens: 64_000 },
  toolConfig: { tools },
});

const secondTurnBody = (resultText: string) => ({
  messages: [
    { role: "user", content: [{ text: "Write a.txt" }] },
    { role: "assistant", content: [{ toolUse: { toolUseId: "tu_1", name: "Write", input: { file_path: "a.txt", content: "x" } } }] },
    { role: "user", content: [{ toolResult: { toolUseId: "tu_1", content: [{ text: resultText }] } }] },
  ],
  inferenceConfig: { maxTokens: 64_000 },
  toolConfig: { tools },
});

interface UpstreamSeen {
  text: string;
  agentMode?: unknown;
  thinkingEffort?: unknown;
}

describe("Converse end-to-end over the upstream turn runner (mock upstream WS)", () => {
  it("streams complete toolUse, echoes the real toolResult back, and rejects truncated tool calls, for both target models", async () => {
    const seen: UpstreamSeen[] = [];
    const wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
    await new Promise<void>((res) => wss.once("listening", res));
    const port = (wss.address() as { port: number }).port;
    wss.on("connection", (sock: WsClient) => {
      sock.on("message", (raw) => {
        let inner: { type?: string; payload?: Record<string, unknown> } | undefined;
        try {
          const outer = JSON.parse(raw.toString("utf8")) as { payload?: { payload?: string } };
          if (outer.payload?.payload) inner = JSON.parse(Buffer.from(outer.payload.payload, "base64").toString("utf8"));
        } catch {
          return;
        }
        if (!inner) return;
        if (inner.type === "session_connect") {
          sendCloudOut(sock, { type: "session_established", payload: {} });
        } else if (inner.type === "stop_generation") {
          sendCloudOut(sock, { type: "turn_aborted", thread_id: inner.payload?.thread_id, payload: {} });
        } else if (inner.type === "user_message") {
          const p = inner.payload ?? {};
          const tid = String(p.thread_id || "th-e2e");
          const received = String(p.text ?? "");
          seen.push({ text: received, agentMode: p.agent_mode, thinkingEffort: p.thinking_effort });
          sendCloudOut(sock, { type: "message_start", thread_id: tid, message_id: "asst-e2e", payload: {} });

          // The reply is decided ONLY by what the gateway actually sent upstream.
          const toolResult = /\[TOOL_RESULT id=tu_1[^\]]*\]:\n([\s\S]*?)\n\[\/TOOL_RESULT\]/.exec(received);
          let text: string;
          if (toolResult) {
            text = `GOT:${toolResult[1]}`;
          } else if (received.includes("TRUNCATE_ME")) {
            text = 'Writing.<tool_call>{"name":"Write","arguments":{"file_path":"a.txt","content":"' + "x".repeat(500);
          } else {
            text =
              'Writing.<tool_call>{"name":"Write","arguments":{"file_path":"a.txt","content":"' +
              "x".repeat(BIG) +
              '"}}</tool_call>';
          }
          // Split into several deltas so the filter must reassemble across chunk boundaries.
          for (let i = 0; i < text.length; i += 997) {
            sendCloudOut(sock, { type: "text_delta", thread_id: tid, payload: { delta: text.slice(i, i + 997) } });
          }
          sendCloudOut(sock, { type: "message_complete", thread_id: tid, payload: {} });
        }
      });
    });

    const warmPool = new WarmSessionPool({ maxWarmSessions: 4, warmSessionTtlMs: 60_000 });
    const usageTracker = new UsageTracker();
    let seq = 0;
    const makeStream = (turn: ReturnType<typeof parseConverseRequest>, model: string) => {
      const tid = `th-e2e-${++seq}`;
      const { selection } = resolveModelSelection(model, {});
      return runTurnStream({
        ws: new WsClient(`ws://127.0.0.1:${port}`),
        isReusedOpenWs: false,
        encodeFrame: encodeCloudInputFrame,
        decodeFrame: decodeCloudOutputFrame,
        isWeb: false,
        surfaceType: "QUICK_WORK_DESKTOP_MAC",
        appVersion: "1.0",
        surfaceName: "desktop",
        outpostId: "op-e2e",
        turn,
        apiKey: "oauth:mock",
        slotId: "slot-e2e",
        execMode: "incognito",
        selection,
        isIncognito: true,
        isWarmIncremental: false,
        isInternalHelperCall: false,
        threadId: tid,
        effectiveRootThreadId: tid,
        // The REAL prompt, so the upstream sees exactly what the gateway would send.
        chunks: [turn.fullTranscriptText],
        effectiveCustomPrompt: null,
        attachments: [],
        toolFilter: turn.tools.length > 0 ? new StreamingToolCallFilter(new Set(turn.tools.map((t) => t.name))) : null,
        uiTagSanitizer: new StreamingUiTagSanitizer(),
        runMaxTimeoutMs: 10_000,
        runIdleTimeoutMs: 10_000,
        showRoutedModelInThinking: false,
        webSearchEnabled: false,
        usageTracker,
        warmPool,
      });
    };

    const streamFrames = async (body: unknown, model: string) => {
      const match = { modelId: model, rawModelId: model, stream: true };
      const turn = parseConverseRequest(body, match);
      const raw: string[] = [];
      let error: unknown;
      try {
        for await (const c of createConverseAdapter(match).streamSse(makeStream(turn, model), turn)) raw.push(c);
      } catch (e) {
        error = e;
      }
      return { turn, frames: decodeFrames(Buffer.from(raw.join(""), "latin1")), error };
    };

    const collect = async (body: unknown, model: string) => {
      const match = { modelId: model, rawModelId: model, stream: false };
      const turn = parseConverseRequest(body, match);
      return (await createConverseAdapter(match).collectJson(makeStream(turn, model), turn)) as {
        stopReason: string;
        output: { message: { content: Array<{ text?: string; toolUse?: { name: string; input: { content: string } } }> } };
      };
    };

    try {
      for (const model of MODELS) {
        const expected = resolveModelSelection(model, {}).selection;

        // Turn 1, streaming: toolUse arrives whole and the turn stops with tool_use.
        const before = seen.length;
        const s1 = await streamFrames(firstTurnBody("Write a.txt"), model);
        assert.equal(s1.error, undefined, `${model}: no error`);
        assert.equal(s1.turn.requestedModel, model);
        assert.equal(seen[before]?.agentMode, expected.agentMode, `${model}: upstream agent_mode follows the model`);
        assert.ok(seen[before]?.text.includes("Write a.txt"), `${model}: upstream received the prompt`);
        const start = s1.frames.find((f) => f.type === "contentBlockStart" && f.payload.start?.toolUse);
        assert.equal(start?.payload.start.toolUse.name, "Write", `${model}: toolUse name`);
        const args = JSON.parse(
          s1.frames
            .filter((f) => f.type === "contentBlockDelta" && f.payload.delta?.toolUse)
            .map((f) => f.payload.delta.toolUse.input as string)
            .join(""),
        ) as { file_path: string; content: string };
        assert.equal(args.file_path, "a.txt");
        assert.equal(args.content.length, BIG, `${model}: tool arguments must not be truncated`);
        assert.equal(s1.frames.at(-1)?.type, "metadata", `${model}: stream ends with metadata`);
        assert.equal(s1.frames.find((f) => f.type === "messageStop")?.payload.stopReason, "tool_use");
        assert.ok(!s1.frames.some((f) => f.type.endsWith("Exception")), `${model}: no exception frame`);

        // Turn 1, non-streaming: same tool call in the Converse JSON response.
        const j1 = await collect(firstTurnBody("Write a.txt"), model);
        assert.equal(j1.stopReason, "tool_use");
        const tu = j1.output.message.content.find((b) => b.toolUse)?.toolUse;
        assert.equal(tu?.name, "Write");
        assert.equal(tu?.input.content.length, BIG);

        // Turn 2: the reply is derived from the toolResult the upstream actually received.
        for (const result of ["written", "zebra-42"]) {
          const n = seen.length;
          const fin = await collect(secondTurnBody(result), model);
          assert.ok(seen[n]?.text.includes(`[TOOL_RESULT id=tu_1`), `${model}: upstream must receive the toolResult`);
          assert.equal(fin.stopReason, "end_turn");
          assert.equal(fin.output.message.content.find((b) => b.text)?.text, `GOT:${result}`, `${model}: toolResult reached the model`);
          assert.ok(!fin.output.message.content.some((b) => b.toolUse), `${model}: no phantom toolUse after the result`);
        }

        // Truncated tool call: must be rejected, never surfaced as a complete toolUse / tool_use stop.
        const trunc = await streamFrames(firstTurnBody("Write a.txt TRUNCATE_ME"), model);
        assert.ok(trunc.error !== undefined || trunc.frames.some((f) => f.type.endsWith("Exception")), `${model}: truncation must surface as an error`);
        assert.ok(!trunc.frames.some((f) => f.type === "messageStop" && f.payload.stopReason === "tool_use"), `${model}: truncated call must not end with tool_use`);
        if (trunc.error !== undefined) {
          assert.match(String((trunc.error as Error).message), /truncated/i);
        }
        await assert.rejects(() => collect(firstTurnBody("Write a.txt TRUNCATE_ME"), model), /truncated/i);
      }
    } finally {
      await warmPool.disposeAll?.();
      await new Promise<void>((res) => wss.close(() => res()));
    }
  });
});
