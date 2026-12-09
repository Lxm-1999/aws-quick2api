import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { anthropicMessagesAdapter } from "../src/protocols/anthropic.js";
import { createConverseAdapter, crc32 } from "../src/protocols/converse.js";
import { openAiChatAdapter } from "../src/protocols/openai.js";
import type { GatewayStreamEvent, ParsedProtocolTurn } from "../src/core/types.js";

const MODEL = "claude-opus-5-5-high";
const SCHEMA = { type: "object", properties: { path: { type: "string" } }, required: ["path"] };
const converseAdapter = createConverseAdapter({ modelId: MODEL, rawModelId: MODEL, stream: true });

const CALL = { id: "call_1", name: "ls", argumentsJson: '{"path":"."}', argsObject: { path: "." } };
const USAGE = {
  type: "usage",
  metrics: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 15 },
} as unknown as GatewayStreamEvent;

const streamedToolTurn: GatewayStreamEvent[] = [
  { type: "text", text: "Listing. " },
  { type: "tool_call_start", index: 0, id: CALL.id, name: CALL.name },
  { type: "tool_call_delta", index: 0, id: CALL.id, argumentsDelta: '{"path":' },
  { type: "tool_call_delta", index: 0, id: CALL.id, argumentsDelta: '"."}' },
  { type: "tool_call_end", index: 0, call: CALL },
  USAGE,
  { type: "done", stopReason: "tool_calls" },
];

const batchedToolTurn: GatewayStreamEvent[] = [
  { type: "text", text: "Listing. " },
  { type: "tool_calls", calls: [CALL] },
  USAGE,
  { type: "done", stopReason: "tool_calls" },
];

const plainTurn: GatewayStreamEvent[] = [{ type: "text", text: "Done." }, USAGE, { type: "done", stopReason: "stop" }];
const lengthTurn: GatewayStreamEvent[] = [{ type: "text", text: "cut" }, USAGE, { type: "done", stopReason: "length" }];

async function* gen(events: GatewayStreamEvent[]): AsyncGenerator<GatewayStreamEvent> {
  for (const e of events) yield e;
}

function makeTurn(stream: boolean): ParsedProtocolTurn {
  return {
    requestedModel: MODEL,
    rawBody: { model: MODEL, stream },
    fullTranscriptText: "list files",
    images: [],
    tools: [{ name: "ls", description: "list dir", inputSchema: SCHEMA }],
    toolChoice: "auto",
    trailingToolResults: [],
    stream,
    estimatedInputTokens: 10,
  } as ParsedProtocolTurn;
}

/** Independent decoder of the AWS event stream wire format (verifies both CRCs). */
function decodeFrames(buf: Buffer): Array<{ type: string; payload: Record<string, any> }> {
  const out: Array<{ type: string; payload: Record<string, any> }> = [];
  let off = 0;
  while (off < buf.length) {
    const total = buf.readUInt32BE(off);
    const headersLen = buf.readUInt32BE(off + 4);
    const frame = buf.subarray(off, off + total);
    assert.equal(frame.readUInt32BE(total - 4), crc32(frame.subarray(0, total - 4)), "message CRC");
    let h = 12;
    let type = "";
    while (h < 12 + headersLen) {
      const nameLen = frame.readUInt8(h++);
      const name = frame.subarray(h, h + nameLen).toString("utf8");
      h += nameLen;
      h += 1;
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

async function collectChunks(it: AsyncIterable<string>, latin1 = false): Promise<string[]> {
  const chunks: string[] = [];
  for await (const c of it) chunks.push(c);
  return latin1 ? [Buffer.from(chunks.join(""), "latin1").toString("binary")] : chunks;
}

function sseData(chunks: string[]): Array<Record<string, any>> {
  return chunks
    .join("")
    .split("\n")
    .filter((l) => l.startsWith("data: ") && !l.includes("[DONE]"))
    .map((l) => JSON.parse(l.slice(6)));
}

interface Observed {
  toolId: string;
  toolName: string;
  toolInput: unknown;
  stop: string;
}

async function observeStream(events: GatewayStreamEvent[]): Promise<Record<"openai" | "anthropic" | "converse", Observed>> {
  // OpenAI
  const oa = sseData(await collectChunks(openAiChatAdapter.streamSse(gen(events), makeTurn(true))));
  let oaId = "";
  let oaName = "";
  let oaArgs = "";
  let oaStop = "";
  for (const c of oa) {
    const choice = c.choices?.[0];
    for (const tc of choice?.delta?.tool_calls ?? []) {
      if (tc.id) oaId = tc.id;
      if (tc.function?.name) oaName = tc.function.name;
      if (tc.function?.arguments) oaArgs += tc.function.arguments;
    }
    if (choice?.finish_reason) oaStop = choice.finish_reason;
  }

  // Anthropic
  const an = sseData(await collectChunks(anthropicMessagesAdapter.streamSse(gen(events), makeTurn(true))));
  let anId = "";
  let anName = "";
  let anArgs = "";
  let anStop = "";
  for (const e of an) {
    if (e.type === "content_block_start" && e.content_block?.type === "tool_use") {
      anId = e.content_block.id;
      anName = e.content_block.name;
    }
    if (e.type === "content_block_delta" && e.delta?.type === "input_json_delta") anArgs += e.delta.partial_json;
    if (e.type === "message_delta" && e.delta?.stop_reason) anStop = e.delta.stop_reason;
  }

  // Converse
  const raw: string[] = [];
  for await (const c of converseAdapter.streamSse(gen(events), makeTurn(true))) raw.push(c);
  const frames = decodeFrames(Buffer.from(raw.join(""), "latin1"));
  let cvId = "";
  let cvName = "";
  let cvArgs = "";
  let cvStop = "";
  for (const f of frames) {
    const start = f.payload.start?.toolUse;
    if (f.type === "contentBlockStart" && start) {
      cvId = start.toolUseId;
      cvName = start.name;
    }
    if (f.type === "contentBlockDelta" && f.payload.delta?.toolUse) cvArgs += f.payload.delta.toolUse.input;
    if (f.type === "messageStop") cvStop = f.payload.stopReason;
  }

  const parse = (s: string): unknown => (s ? JSON.parse(s) : undefined);
  return {
    openai: { toolId: oaId, toolName: oaName, toolInput: parse(oaArgs), stop: oaStop },
    anthropic: { toolId: anId, toolName: anName, toolInput: parse(anArgs), stop: anStop },
    converse: { toolId: cvId, toolName: cvName, toolInput: parse(cvArgs), stop: cvStop },
  };
}

async function observeJson(events: GatewayStreamEvent[]): Promise<Record<"openai" | "anthropic" | "converse", Observed>> {
  const oa = (await openAiChatAdapter.collectJson(gen(events), makeTurn(false))) as Record<string, any>;
  const an = (await anthropicMessagesAdapter.collectJson(gen(events), makeTurn(false))) as Record<string, any>;
  const cv = (await converseAdapter.collectJson(gen(events), makeTurn(false))) as Record<string, any>;

  const oaCall = oa.choices?.[0]?.message?.tool_calls?.[0];
  const anCall = (an.content as any[]).find((b) => b.type === "tool_use");
  const cvCall = (cv.output?.message?.content as any[]).find((b) => b.toolUse)?.toolUse;
  return {
    openai: {
      toolId: oaCall?.id,
      toolName: oaCall?.function?.name,
      toolInput: oaCall ? JSON.parse(oaCall.function.arguments) : undefined,
      stop: oa.choices?.[0]?.finish_reason,
    },
    anthropic: { toolId: anCall?.id, toolName: anCall?.name, toolInput: anCall?.input, stop: an.stop_reason },
    converse: { toolId: cvCall?.toolUseId, toolName: cvCall?.name, toolInput: cvCall?.input, stop: cv.stopReason },
  };
}

describe("OpenAI / Anthropic / Converse tool-call output equivalence", () => {
  for (const [label, events] of [
    ["streamed tool_call_start/delta/end", streamedToolTurn],
    ["batched tool_calls", batchedToolTurn],
  ] as const) {
    it(`streaming: ${label} yields the same tool call on all three wires`, async () => {
      const r = await observeStream([...events]);
      for (const k of ["openai", "anthropic", "converse"] as const) {
        assert.equal(r[k].toolId, "call_1", `${k} tool id`);
        assert.equal(r[k].toolName, "ls", `${k} tool name`);
        assert.deepEqual(r[k].toolInput, { path: "." }, `${k} tool input`);
      }
      assert.equal(r.openai.stop, "tool_calls");
      assert.equal(r.anthropic.stop, "tool_use");
      assert.equal(r.converse.stop, "tool_use");
    });

    it(`non-streaming: ${label} yields the same tool call on all three wires`, async () => {
      const r = await observeJson([...events]);
      for (const k of ["openai", "anthropic", "converse"] as const) {
        assert.equal(r[k].toolId, "call_1", `${k} tool id`);
        assert.equal(r[k].toolName, "ls", `${k} tool name`);
        assert.deepEqual(r[k].toolInput, { path: "." }, `${k} tool input`);
      }
      assert.equal(r.openai.stop, "tool_calls");
      assert.equal(r.anthropic.stop, "tool_use");
      assert.equal(r.converse.stop, "tool_use");
    });
  }

  it("maps stop reasons for plain text and length truncation consistently (no tool call invented)", async () => {
    const plain = await observeStream([...plainTurn]);
    assert.deepEqual([plain.openai.stop, plain.anthropic.stop, plain.converse.stop], ["stop", "end_turn", "end_turn"]);
    for (const k of ["openai", "anthropic", "converse"] as const) assert.equal(plain[k].toolName, "");

    const len = await observeJson([...lengthTurn]);
    assert.deepEqual([len.openai.stop, len.anthropic.stop, len.converse.stop], ["length", "max_tokens", "max_tokens"]);
  });

  /**
   * PARALLEL tool calls. A client that runs its tools concurrently depends on every call keeping its own
   * id, name and arguments; a wire that collapses them into one, or interleaves their argument deltas,
   * would silently corrupt the client's tool loop. All three protocols must therefore carry both calls.
   */
  it("carries every parallel tool call, with its own id and arguments, on all three wires", async () => {
    const callA = { id: "call_a", name: "ls", argumentsJson: '{"path":"a"}', argsObject: { path: "a" } };
    const callB = { id: "call_b", name: "ls", argumentsJson: '{"path":"b"}', argsObject: { path: "b" } };
    const parallelTurn: GatewayStreamEvent[] = [
      { type: "tool_calls", calls: [callA, callB] },
      USAGE,
      { type: "done", stopReason: "tool_calls" },
    ];

    // --- OpenAI: one tool_calls entry per call, keyed by index.
    const oaChunks = sseData(await collectChunks(openAiChatAdapter.streamSse(gen([...parallelTurn]), makeTurn(true))));
    const oaByIndex = new Map<number, { id: string; name: string; args: string }>();
    for (const c of oaChunks) {
      for (const tc of c.choices?.[0]?.delta?.tool_calls ?? []) {
        const idx = typeof tc.index === "number" ? tc.index : 0;
        const entry = oaByIndex.get(idx) ?? { id: "", name: "", args: "" };
        if (tc.id) entry.id = tc.id;
        if (tc.function?.name) entry.name = tc.function.name;
        if (tc.function?.arguments) entry.args += tc.function.arguments;
        oaByIndex.set(idx, entry);
      }
    }
    assert.deepEqual(
      [...oaByIndex.values()].map((e) => [e.id, e.name, JSON.parse(e.args)]),
      [["call_a", "ls", { path: "a" }], ["call_b", "ls", { path: "b" }]],
    );

    // --- Anthropic: one tool_use block per call, keyed by block index.
    const anChunks = sseData(await collectChunks(anthropicMessagesAdapter.streamSse(gen([...parallelTurn]), makeTurn(true))));
    const anByIndex = new Map<number, { id: string; name: string; args: string }>();
    for (const e of anChunks) {
      if (e.type === "content_block_start" && e.content_block?.type === "tool_use") {
        anByIndex.set(e.index, { id: e.content_block.id, name: e.content_block.name, args: "" });
      }
      if (e.type === "content_block_delta" && e.delta?.type === "input_json_delta") {
        const entry = anByIndex.get(e.index);
        if (entry) entry.args += e.delta.partial_json;
      }
    }
    assert.deepEqual(
      [...anByIndex.values()].map((e) => [e.id, e.name, JSON.parse(e.args)]),
      [["call_a", "ls", { path: "a" }], ["call_b", "ls", { path: "b" }]],
    );

    // --- Converse: one contentBlockStart per call, keyed by contentBlockIndex.
    const raw: string[] = [];
    for await (const c of converseAdapter.streamSse(gen([...parallelTurn]), makeTurn(true))) raw.push(c);
    const frames = decodeFrames(Buffer.from(raw.join(""), "latin1"));
    const cvByIndex = new Map<number, { id: string; name: string; args: string }>();
    for (const f of frames) {
      const idx = f.payload.contentBlockIndex as number;
      const start = f.payload.start?.toolUse;
      if (f.type === "contentBlockStart" && start) {
        cvByIndex.set(idx, { id: start.toolUseId, name: start.name, args: "" });
      }
      if (f.type === "contentBlockDelta" && f.payload.delta?.toolUse) {
        const entry = cvByIndex.get(idx);
        if (entry) entry.args += f.payload.delta.toolUse.input;
      }
    }
    assert.deepEqual(
      [...cvByIndex.values()].map((e) => [e.id, e.name, JSON.parse(e.args)]),
      [["call_a", "ls", { path: "a" }], ["call_b", "ls", { path: "b" }]],
    );

    // Non-streaming: same two calls in the same order on every wire.
    const oa = (await openAiChatAdapter.collectJson(gen([...parallelTurn]), makeTurn(false))) as Record<string, any>;
    const an = (await anthropicMessagesAdapter.collectJson(gen([...parallelTurn]), makeTurn(false))) as Record<string, any>;
    const cv = (await converseAdapter.collectJson(gen([...parallelTurn]), makeTurn(false))) as Record<string, any>;
    const shape = (id: string, name: string, input: unknown) => [id, name, input];
    assert.deepEqual(
      (oa.choices[0].message.tool_calls as any[]).map((c) => shape(c.id, c.function.name, JSON.parse(c.function.arguments))),
      [["call_a", "ls", { path: "a" }], ["call_b", "ls", { path: "b" }]],
    );
    assert.deepEqual(
      (an.content as any[]).filter((b) => b.type === "tool_use").map((b) => shape(b.id, b.name, b.input)),
      [["call_a", "ls", { path: "a" }], ["call_b", "ls", { path: "b" }]],
    );
    assert.deepEqual(
      (cv.output.message.content as any[]).filter((b) => b.toolUse).map((b) => shape(b.toolUse.toolUseId, b.toolUse.name, b.toolUse.input)),
      [["call_a", "ls", { path: "a" }], ["call_b", "ls", { path: "b" }]],
    );
  });
});
