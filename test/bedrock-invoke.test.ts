import assert from "node:assert/strict";
import fs from "node:fs";
import type net from "node:net";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { describe, it } from "node:test";
import { loadConfigFromEnv } from "../src/core/config.js";
import { createGatewayServer } from "../src/server.js";
import { invokeChunkFrame, invokeToAnthropicBody, matchInvokeRoute } from "../src/protocols/bedrock-invoke.js";
import type { ParsedProtocolTurn } from "../src/core/types.js";

const TOKEN = "sk-bedrock-invoke-test-0001";
const refCrc32 = (b: Buffer): number => (zlib as unknown as { crc32(data: Buffer): number }).crc32(b);

function decodeFrames(buf: Buffer): Array<{ type: string; messageType: string; payload: Record<string, any> }> {
  const out: Array<{ type: string; messageType: string; payload: Record<string, any> }> = [];
  let off = 0;
  while (off < buf.length) {
    const total = buf.readUInt32BE(off);
    const headersLen = buf.readUInt32BE(off + 4);
    const frame = buf.subarray(off, off + total);
    assert.equal(frame.readUInt32BE(8), refCrc32(frame.subarray(0, 8)), "prelude CRC");
    assert.equal(frame.readUInt32BE(total - 4), refCrc32(frame.subarray(0, total - 4)), "message CRC");
    let h = 12;
    let type = "";
    let messageType = "";
    while (h < 12 + headersLen) {
      const nameLen = frame.readUInt8(h++);
      const name = frame.subarray(h, h + nameLen).toString("utf8");
      h += nameLen + 1;
      const valLen = frame.readUInt16BE(h);
      h += 2;
      const val = frame.subarray(h, h + valLen).toString("utf8");
      h += valLen;
      if (name === ":event-type" || name === ":exception-type") type = val;
      if (name === ":message-type") messageType = val;
    }
    out.push({
      type,
      messageType,
      payload: JSON.parse(frame.subarray(12 + headersLen, total - 4).toString("utf8")),
    });
    off += total;
  }
  return out;
}

describe("InvokeModel route + body", () => {
  it("matches invoke and invoke-with-response-stream, and nothing else", () => {
    const a = matchInvokeRoute("/model/us.anthropic.claude-sonnet-5-5-max-v1%3A0/invoke");
    assert.deepEqual(a && { m: a.modelId, s: a.stream }, { m: "claude-sonnet-5-5-max", s: false });
    const b = matchInvokeRoute("/v1/model/claude-x/invoke-with-response-stream");
    assert.deepEqual(b && { m: b.modelId, s: b.stream }, { m: "claude-x", s: true });
    // Converse actions are not claimed here, and vice versa.
    assert.equal(matchInvokeRoute("/model/claude-x/converse"), null);
    assert.equal(matchInvokeRoute("/model/claude-x/converse-stream"), null);
    assert.equal(matchInvokeRoute("/v1/messages"), null);
    assert.equal(matchInvokeRoute("/model/%E0%A4%A/invoke"), null);
  });

  it("takes the model from the path and drops the Bedrock-only anthropic_version marker", () => {
    const match = { modelId: "claude-x", rawModelId: "claude-x", stream: false };
    const body = invokeToAnthropicBody(
      {
        anthropic_version: "bedrock-2023-05-31",
        max_tokens: 512,
        messages: [{ role: "user", content: "hi" }],
      },
      match,
    );
    assert.equal(body.model, "claude-x", "Bedrock sends no model in the body");
    assert.equal(body.anthropic_version, undefined, "the marker is not an Anthropic Messages field");
    assert.equal(body.max_tokens, 512, "an explicit cap is preserved");
  });

  it("does not invent a small cap when the client omits max_tokens", () => {
    const body = invokeToAnthropicBody(
      { messages: [{ role: "user", content: "hi" }] },
      { modelId: "claude-x", rawModelId: "claude-x", stream: false },
    );
    assert.equal(body.max_tokens, 1_000_000);
  });

  it("wraps one Anthropic event's JSON — not the SSE framing — per chunk event", () => {
    const sse = 'event: content_block_delta\ndata: {"type":"content_block_delta"}\n\n';
    const [frame] = decodeFrames(invokeChunkFrame(sse));
    assert.equal(frame!.type, "chunk");
    assert.equal(frame!.messageType, "event");
    // The Bedrock SDK JSON-parses `chunk.bytes` directly (anthropic/lib/bedrock/_stream_decoder.py ->
    // EventStreamJSONParser -> chunk.get("bytes").decode() -> _streaming.py sse.json()). Sending the
    // `event:`/`data:` framing fails that parse with "Expecting value: line 1 column 1".
    const decoded = Buffer.from(frame!.payload.bytes, "base64").toString("utf8");
    assert.equal(decoded, '{"type":"content_block_delta"}');
    assert.doesNotThrow(() => JSON.parse(decoded), "every chunk must be valid JSON on its own");
    assert.equal(decoded.includes("data:"), false, "no SSE framing inside chunk.bytes");
    assert.equal(decoded.includes("event:"), false, "no SSE framing inside chunk.bytes");
  });

  it("accepts an already-unwrapped JSON event unchanged", () => {
    const bare = '{"type":"message_stop"}';
    const [frame] = decodeFrames(invokeChunkFrame(bare));
    assert.equal(Buffer.from(frame!.payload.bytes, "base64").toString("utf8"), bare);
  });

  it("joins a multi-line data payload per the SSE spec", () => {
    const multi = 'event: x\ndata: {"a":\ndata: 1}\n\n';
    const [frame] = decodeFrames(invokeChunkFrame(multi));
    const decoded = Buffer.from(frame!.payload.bytes, "base64").toString("utf8");
    assert.doesNotThrow(() => JSON.parse(decoded));
  });
});

describe("InvokeModel over HTTP (server.ts, stubbed upstream)", () => {
  it("serves the Anthropic message shape verbatim, and streams base64 chunk events a Bedrock client reassembles", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "q2a-invoke-"));
    const cfg = loadConfigFromEnv({
      HOST: "127.0.0.1",
      PORT: "0",
      DATA_DIR: tmpDir,
      GATEWAY_TOKEN: TOKEN,
      QUICK_TOKENS: "cell.example.com|aoa-test-token-1",
      AUTO_ENSURE_CODING_AGENT: "false",
      ENABLE_STANDBY_WS_POOL: "false",
    });
    const gw = createGatewayServer({ config: cfg });
    const seenTurns: ParsedProtocolTurn[] = [];
    let withTool = true;
    (gw.engine as unknown as { executeTurnWithPool: typeof gw.engine.executeTurnWithPool }).executeTurnWithPool =
      async function* (turn, _pool, onExecMeta) {
        seenTurns.push(turn);
        onExecMeta?.({ slotId: "mock-slot", maskedKey: "token:mock***", execMode: "incognito" });
        yield { type: "text", text: "Let me read it. " };
        if (withTool) {
          yield {
            type: "tool_calls",
            calls: [{ id: "toolu_1", name: "Read", argumentsJson: '{"path":"a.txt"}', argsObject: { path: "a.txt" } }],
          };
          yield { type: "done", stopReason: "tool_calls" };
        } else {
          yield { type: "done", stopReason: "stop" };
        }
      };

    await new Promise<void>((resolve) => gw.server.listen(0, "127.0.0.1", resolve));
    const base = `http://127.0.0.1:${(gw.server.address() as net.AddressInfo).port}`;
    const auth = { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" };
    const body = {
      anthropic_version: "bedrock-2023-05-31",
      max_tokens: 4096,
      system: "You are a careful coding assistant.",
      messages: [{ role: "user", content: [{ type: "text", text: "Read a.txt" }] }],
      tools: [{ name: "Read", description: "Read a file", input_schema: { type: "object", properties: { path: { type: "string" } } } }],
    };

    try {
      // Non-streaming InvokeModel: the body IS an Anthropic message object.
      const r1 = await fetch(`${base}/model/us.anthropic.claude-sonnet-5-5-max-v1%3A0/invoke`, {
        method: "POST",
        headers: auth,
        body: JSON.stringify(body),
      });
      assert.equal(r1.status, 200);
      const msg = (await r1.json()) as {
        type: string;
        role: string;
        stop_reason: string;
        content: Array<{ type: string; text?: string; id?: string; name?: string; input?: unknown }>;
      };
      assert.equal(msg.type, "message", "InvokeModel returns an Anthropic message, not a Converse response");
      assert.equal(msg.role, "assistant");
      assert.equal(msg.stop_reason, "tool_use");
      assert.equal(msg.content.find((b) => b.type === "text")?.text, "Let me read it. ");
      const toolUse = msg.content.find((b) => b.type === "tool_use");
      assert.deepEqual([toolUse?.id, toolUse?.name, toolUse?.input], ["toolu_1", "Read", { path: "a.txt" }]);

      // The parser got the path model, the dropped marker, and the client's tools.
      const t = seenTurns.at(-1)!;
      assert.equal(t.requestedModel, "claude-sonnet-5-5-max");
      assert.equal(t.stream, false);
      assert.deepEqual(t.tools.map((x) => x.name), ["Read"]);

      // Streaming: binary event stream of base64 `chunk` events that reassemble into Anthropic SSE.
      const r2 = await fetch(`${base}/model/claude-sonnet-5-5-max/invoke-with-response-stream`, {
        method: "POST",
        headers: auth,
        body: JSON.stringify(body),
      });
      assert.equal(r2.status, 200);
      assert.match(r2.headers.get("content-type") ?? "", /application\/vnd\.amazon\.eventstream/);
      const frames = decodeFrames(Buffer.from(await r2.arrayBuffer()));
      assert.ok(frames.length > 0, "at least one chunk event");
      assert.equal(frames.every((f) => f.type === "chunk"), true, "only chunk events on the wire");
      const sse = frames.map((f) => Buffer.from(f.payload.bytes, "base64").toString("utf8")).join("");
      // Each chunk is a bare JSON event. A Bedrock client parses them one by one, so the assertions
      // check the sequence of `type` values rather than SSE framing.
      const types = frames.map((f) => {
        const decoded = Buffer.from(f.payload.bytes, "base64").toString("utf8");
        assert.doesNotThrow(() => JSON.parse(decoded), `chunk is not JSON: ${decoded.slice(0, 40)}`);
        return (JSON.parse(decoded) as { type?: string }).type;
      });
      assert.equal(types[0], "message_start", "client sees a complete Anthropic stream");
      assert.ok(types.includes("content_block_delta"));
      assert.match(sse, /"type":"tool_use"/, "the tool call survives the chunk transport");
      assert.equal(types[types.length - 1], "message_stop");

      // A text-only turn still ends cleanly with end_turn.
      withTool = false;
      const r3 = await fetch(`${base}/model/claude-sonnet-5-5-max/invoke`, {
        method: "POST",
        headers: auth,
        body: JSON.stringify(body),
      });
      assert.equal(r3.status, 200);
      const msg3 = (await r3.json()) as { stop_reason: string; content: Array<{ text?: string }> };
      assert.equal(msg3.stop_reason, "end_turn");
      assert.equal(msg3.content.find((b) => b.text)?.text, "Let me read it. ");

      // An unknown model id is a Bedrock ResourceNotFoundException, not an OpenAI 404 shape.
      const unknown = await fetch(`${base}/model/some-unknown-model/invoke`, {
        method: "POST",
        headers: auth,
        body: JSON.stringify(body),
      });
      assert.equal(unknown.status, 404);
      assert.equal(unknown.headers.get("x-amzn-errortype"), "ResourceNotFoundException");
    } finally {
      await gw.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
