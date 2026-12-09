import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { GatewayError } from "../src/core/types.js";
import {
  anthropicMessageToConverse,
  ConverseStreamTranslator,
  converseErrorTypeFor,
  converseToAnthropicBody,
  converseUsage,
  crc32,
  encodeEventStreamFrame,
  matchConverseRoute,
  normalizeBedrockModelId,
  parseConverseRequest,
} from "../src/protocols/converse.js";

interface DecodedFrame {
  headers: Record<string, string>;
  payload: Record<string, unknown>;
}

/** Independent decoder of the AWS event stream wire format; also verifies both CRCs. */
function decodeFrames(buf: Buffer): DecodedFrame[] {
  const frames: DecodedFrame[] = [];
  let off = 0;
  while (off < buf.length) {
    const total = buf.readUInt32BE(off);
    const headersLen = buf.readUInt32BE(off + 4);
    const frame = buf.subarray(off, off + total);
    assert.equal(buf.readUInt32BE(off + 8), crc32(frame.subarray(0, 8)), "prelude CRC");
    assert.equal(frame.readUInt32BE(total - 4), crc32(frame.subarray(0, total - 4)), "message CRC");
    const headers: Record<string, string> = {};
    let h = 12;
    while (h < 12 + headersLen) {
      const nameLen = frame.readUInt8(h++);
      const name = frame.subarray(h, h + nameLen).toString("utf8");
      h += nameLen;
      assert.equal(frame.readUInt8(h++), 7, "string header type");
      const valLen = frame.readUInt16BE(h);
      h += 2;
      headers[name] = frame.subarray(h, h + valLen).toString("utf8");
      h += valLen;
    }
    const payload = JSON.parse(frame.subarray(12 + headersLen, total - 4).toString("utf8")) as Record<string, unknown>;
    frames.push({ headers, payload });
    off += total;
  }
  return frames;
}

const sse = (event: string, data: Record<string, unknown>): string =>
  `event: ${event}\ndata: ${JSON.stringify({ type: event, ...data })}\n\n`;

describe("Converse route + model id", () => {
  it("strips Bedrock decoration from model ids", () => {
    assert.equal(normalizeBedrockModelId("us.anthropic.claude-sonnet-5-5-max-v1:0"), "claude-sonnet-5-5-max");
    assert.equal(normalizeBedrockModelId("anthropic.claude-3-haiku-20240307-v1:0"), "claude-3-haiku-20240307");
    assert.equal(normalizeBedrockModelId("claude-sonnet-5-5-max"), "claude-sonnet-5-5-max");
    assert.equal(
      normalizeBedrockModelId(["arn","aws","bedrock","us-east-1","000000000000","inference-profile/us.anthropic.claude-x-v1:0"].join(":")),
      "claude-x",
    );
    // Other vendors' prefixes are decoration too, not part of the gateway's model id.
    assert.equal(normalizeBedrockModelId("amazon.nova-pro-v1:0"), "nova-pro");
    assert.equal(normalizeBedrockModelId("eu.meta.llama3-70b-v1:0"), "llama3-70b");
    // A dot inside the family name is NOT a vendor prefix: the id must survive intact.
    assert.equal(normalizeBedrockModelId("claude-opus-4.6"), "claude-opus-4.6");
    assert.equal(normalizeBedrockModelId("anthropic.claude-opus-4.6-v1:0"), "claude-opus-4.6");
  });

  it("matches converse and converse-stream, with optional /v1 prefix and url-encoded ids", () => {
    const a = matchConverseRoute("/model/us.anthropic.claude-x-v1%3A0/converse");
    assert.deepEqual(a && { m: a.modelId, s: a.stream }, { m: "claude-x", s: false });
    const b = matchConverseRoute("/v1/model/claude-x/converse-stream");
    assert.deepEqual(b && { m: b.modelId, s: b.stream }, { m: "claude-x", s: true });
    assert.equal(matchConverseRoute("/model/claude-x/invoke"), null);
    assert.equal(matchConverseRoute("/model/a/b/converse"), null);
    assert.equal(matchConverseRoute("/v1/messages"), null);
    assert.equal(matchConverseRoute("/model/%E0%A4%A/converse"), null);
  });
});

describe("Converse request -> Anthropic body", () => {
  const match = { modelId: "claude-x", rawModelId: "claude-x", stream: false };

  it("converts messages, system, inference config and tools", () => {
    const body = converseToAnthropicBody(
      {
        system: [{ text: "be brief" }, { cachePoint: { type: "default" } }],
        messages: [
          { role: "user", content: [{ text: "hi" }, { image: { format: "png", source: { bytes: "QUJD" } } }] },
          { role: "assistant", content: [{ toolUse: { toolUseId: "t1", name: "ls", input: { p: 1 } } }] },
          {
            role: "user",
            content: [{ toolResult: { toolUseId: "t1", status: "error", content: [{ text: "x" }, { json: { a: 1 } }] } }],
          },
        ],
        inferenceConfig: { maxTokens: 50, temperature: 0.5, topP: 0.9, stopSequences: ["END", ""] },
        toolConfig: {
          tools: [{ toolSpec: { name: "ls", description: "d", inputSchema: { json: { type: "object", properties: {} } } } }],
          toolChoice: { tool: { name: "ls" } },
        },
      },
      match,
    ) as Record<string, any>;
    assert.equal(body.model, "claude-x");
    assert.equal(body.max_tokens, 50);
    assert.equal(body.stream, false);
    assert.deepEqual(body.system, [{ type: "text", text: "be brief" }]);
    assert.deepEqual(body.stop_sequences, ["END"]);
    assert.equal(body.temperature, 0.5);
    assert.equal(body.top_p, 0.9);
    assert.deepEqual(body.tool_choice, { type: "tool", name: "ls" });
    assert.equal(body.tools[0].name, "ls");
    assert.deepEqual(body.messages[0].content[1], {
      type: "image",
      source: { type: "base64", media_type: "image/png", data: "QUJD" },
    });
    assert.deepEqual(body.messages[1].content[0], { type: "tool_use", id: "t1", name: "ls", input: { p: 1 } });
    assert.deepEqual(body.messages[2].content[0], {
      type: "tool_result",
      tool_use_id: "t1",
      content: [
        { type: "text", text: "x" },
        { type: "text", text: '{"a":1}' },
      ],
      is_error: true,
    });
  });

  it("does not impose a low default max_tokens", () => {
    const body = converseToAnthropicBody({ messages: [{ role: "user", content: [{ text: "hi" }] }] }, match) as Record<string, any>;
    assert.ok(body.max_tokens >= 100_000);
  });

  it("rejects malformed input with 400", () => {
    const bad = (b: unknown) =>
      assert.throws(
        () => converseToAnthropicBody(b, match),
        (e: unknown) => e instanceof GatewayError && e.status === 400,
      );
    bad(null);
    bad({ messages: [] });
    bad({ messages: [{ role: "system", content: [{ text: "x" }] }] });
    bad({ messages: [{ role: "user", content: [] }] });
    bad({ messages: [{ role: "user", content: [{ bogus: 1 }] }] });
    bad({ messages: [{ role: "user", content: [{ text: "x" }] }], inferenceConfig: { maxTokens: 0 } });
    bad({ messages: [{ role: "user", content: [{ image: { format: "png", source: { s3Location: {} } } }] }] });
  });

  it("parses into a protocol turn and honours the route's stream flag", () => {
    const turn = parseConverseRequest(
      { messages: [{ role: "user", content: [{ text: "hi" }] }] },
      { modelId: "claude-x", rawModelId: "claude-x", stream: true },
    );
    assert.equal(turn.stream, true);
  });
});

describe("Anthropic message -> Converse response", () => {
  it("maps content, stop reason and usage", () => {
    const out = anthropicMessageToConverse(
      {
        content: [
          { type: "text", text: "ok" },
          { type: "tool_use", id: "t1", name: "ls", input: { p: 1 } },
        ],
        stop_reason: "tool_use",
        usage: { input_tokens: 3, output_tokens: 4, cache_read_input_tokens: 1, cache_creation_input_tokens: 2 },
      },
      12,
    ) as Record<string, any>;
    assert.deepEqual(out.output.message.content, [
      { text: "ok" },
      { toolUse: { toolUseId: "t1", name: "ls", input: { p: 1 } } },
    ]);
    assert.equal(out.stopReason, "tool_use");
    assert.deepEqual(out.usage, {
      inputTokens: 3,
      outputTokens: 4,
      totalTokens: 10,
      cacheReadInputTokens: 1,
      cacheWriteInputTokens: 2,
    });
    assert.equal(out.metrics.latencyMs, 12);
  });

  it("never returns empty content and maps unknown stop reasons to end_turn", () => {
    const out = anthropicMessageToConverse({ content: [], stop_reason: "refusal" }, 0) as Record<string, any>;
    assert.deepEqual(out.output.message.content, [{ text: "" }]);
    assert.equal(out.stopReason, "end_turn");
    assert.equal(converseUsage(undefined).totalTokens, 0);
  });

  it("maps gateway statuses onto Bedrock exception names", () => {
    assert.equal(converseErrorTypeFor(400), "ValidationException");
    assert.equal(converseErrorTypeFor(401), "AccessDeniedException");
    assert.equal(converseErrorTypeFor(429), "ThrottlingException");
    assert.equal(converseErrorTypeFor(503), "ServiceUnavailableException");
    assert.equal(converseErrorTypeFor(500), "InternalServerException");
  });
});

describe("AWS event stream framing", () => {
  it("computes the standard CRC-32 check value", () => {
    assert.equal(crc32(Buffer.from("123456789")), 0xcbf43926);
  });

  it("produces frames a spec-compliant decoder accepts (including multibyte payloads)", () => {
    const payload = Buffer.from(JSON.stringify({ text: "你好 😀" }), "utf8");
    const frame = encodeEventStreamFrame([[":event-type", "contentBlockDelta"], [":message-type", "event"]], payload);
    const [decoded] = decodeFrames(frame);
    assert.equal(decoded!.headers[":event-type"], "contentBlockDelta");
    assert.equal(decoded!.payload.text, "你好 😀");
  });

  it("survives the latin1 string transport used by pipeSseStream", () => {
    const frame = encodeEventStreamFrame([[":event-type", "x"]], Buffer.from('{"a":"é你"}', "utf8"));
    assert.deepEqual(Buffer.from(frame.toString("latin1"), "latin1"), frame);
  });
});

describe("ConverseStreamTranslator", () => {
  it("translates a text + tool-call Anthropic stream into Converse events", () => {
    const t = new ConverseStreamTranslator();
    const chunks = [
      sse("message_start", { message: { id: "m", role: "assistant", content: [] } }),
      sse("content_block_start", { index: 0, content_block: { type: "text", text: "" } }),
      sse("content_block_delta", { index: 0, delta: { type: "text_delta", text: "hi" } }),
      sse("content_block_stop", { index: 0 }),
      sse("content_block_start", { index: 1, content_block: { type: "tool_use", id: "t1", name: "ls", input: {} } }),
      sse("content_block_stop", { index: 1 }),
      sse("message_delta", { delta: { stop_reason: "tool_use" }, usage: { input_tokens: 2, output_tokens: 3 } }),
      sse("message_stop", {}),
    ];
    const frames = decodeFrames(Buffer.concat(chunks.flatMap((c) => t.push(c))));
    const types = frames.map((f) => f.headers[":event-type"]);
    assert.deepEqual(types, [
      "messageStart",
      // Bedrock opens every block, text included: `ContentBlockStart.start` only models `toolUse`,
      // so a text/reasoning block's `start` is `{}`. A text delta for an unopened index is not a
      // shape any real ConverseStream emits.
      "contentBlockStart",
      "contentBlockDelta",
      "contentBlockStop",
      "contentBlockStart",
      "contentBlockDelta", // synthesized empty tool input
      "contentBlockStop",
      "messageStop",
      "metadata",
    ]);
    assert.deepEqual(frames[1]!.payload, { contentBlockIndex: 0, start: {} });
    assert.deepEqual(frames[2]!.payload, { contentBlockIndex: 0, delta: { text: "hi" } });
    assert.deepEqual(frames[4]!.payload, {
      contentBlockIndex: 1,
      start: { toolUse: { toolUseId: "t1", name: "ls" } },
    });
    assert.deepEqual(frames[5]!.payload, { contentBlockIndex: 1, delta: { toolUse: { input: "{}" } } });
    assert.equal(frames[7]!.payload.stopReason, "tool_use");
    assert.equal((frames[8]!.payload.usage as Record<string, number>).totalTokens, 5);
  });

  it("never opens the same block index twice", () => {
    const t = new ConverseStreamTranslator();
    const frames = decodeFrames(
      Buffer.concat(
        [
          sse("content_block_start", { index: 0, content_block: { type: "text", text: "" } }),
          sse("content_block_start", { index: 0, content_block: { type: "text", text: "" } }),
        ].flatMap((c) => t.push(c)),
      ),
    );
    assert.equal(frames.filter((f) => f.headers[":event-type"] === "contentBlockStart").length, 1);
  });

  it("streams tool input deltas without synthesizing an extra empty input", () => {
    const t = new ConverseStreamTranslator();
    const out = [
      sse("content_block_start", { index: 0, content_block: { type: "tool_use", id: "t", name: "n", input: {} } }),
      sse("content_block_delta", { index: 0, delta: { type: "input_json_delta", partial_json: '{"a":' } }),
      sse("content_block_delta", { index: 0, delta: { type: "input_json_delta", partial_json: "1}" } }),
      sse("content_block_stop", { index: 0 }),
    ].flatMap((c) => t.push(c));
    const frames = decodeFrames(Buffer.concat(out));
    const inputs = frames
      .filter((f) => f.headers[":event-type"] === "contentBlockDelta")
      .map((f) => ((f.payload.delta as any).toolUse.input as string));
    assert.equal(inputs.join(""), '{"a":1}');
  });

  it("emits a modeled exception frame for upstream errors", () => {
    const t = new ConverseStreamTranslator();
    const [frame] = decodeFrames(Buffer.concat(t.push(sse("error", { error: { type: "api_error", message: "boom" } }))));
    assert.equal(frame!.headers[":message-type"], "exception");
    assert.equal(frame!.headers[":exception-type"], "internalServerException");
    assert.equal(frame!.payload.message, "boom");
  });
});
