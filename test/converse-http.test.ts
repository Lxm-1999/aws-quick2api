import assert from "node:assert/strict";
import fs from "node:fs";
import type net from "node:net";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { describe, it } from "node:test";
import { loadConfigFromEnv } from "../src/core/config.js";
import { createGatewayServer } from "../src/server.js";
import type { ParsedProtocolTurn } from "../src/core/types.js";

const TOKEN = "sk-converse-http-test-0001";
// Independent reference CRC (Node built-in), not the implementation's own crc32.
const refCrc32 = (b: Buffer): number => (zlib as unknown as { crc32(data: Buffer): number }).crc32(b);

const tools = [
  { toolSpec: { name: "Read", description: "Read a file", inputSchema: { json: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } } } },
  { toolSpec: { name: "Write", description: "Write a file", inputSchema: { json: { type: "object", properties: { path: { type: "string" }, content: { type: "string" } }, required: ["path", "content"] } } } },
];

function decodeFrames(buf: Buffer): Array<{ type: string; payload: Record<string, any> }> {
  const out: Array<{ type: string; payload: Record<string, any> }> = [];
  let off = 0;
  while (off < buf.length) {
    const total = buf.readUInt32BE(off);
    const headersLen = buf.readUInt32BE(off + 4);
    const frame = buf.subarray(off, off + total);
    assert.equal(frame.readUInt32BE(8), refCrc32(frame.subarray(0, 8)), "prelude CRC (zlib)");
    assert.equal(frame.readUInt32BE(total - 4), refCrc32(frame.subarray(0, total - 4)), "message CRC (zlib)");
    let h = 12;
    const headers: Record<string, string> = {};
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
    out.push({
      type: headers[":event-type"] ?? headers[":exception-type"] ?? "",
      payload: JSON.parse(frame.subarray(12 + headersLen, total - 4).toString("utf8")),
    });
    off += total;
  }
  return out;
}

describe("Converse over HTTP (server.ts, stubbed upstream)", () => {
  it("returns 200 JSON / binary eventstream with parallel toolUse, delivers toolResult, and keeps conversationKey stable across turns", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "q2a-converse-http-"));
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
    let mode: "parallel" | "text" = "parallel";

    (gw.engine as unknown as { executeTurnWithPool: typeof gw.engine.executeTurnWithPool }).executeTurnWithPool =
      async function* (turn, _pool, onExecMeta) {
        seenTurns.push(turn);
        onExecMeta?.({ slotId: "mock-slot", maskedKey: "token:mock***", execMode: "incognito" });
        if (mode === "parallel") {
          yield { type: "text", text: "Reading both. " };
          yield {
            type: "tool_calls",
            calls: [
              { id: "toolu_a", name: "Read", argumentsJson: '{"path":"a.txt"}', argsObject: { path: "a.txt" } },
              { id: "toolu_b", name: "Write", argumentsJson: '{"path":"b.txt","content":"hi"}', argsObject: { path: "b.txt", content: "hi" } },
            ],
          };
          yield { type: "done", stopReason: "tool_calls" };
        } else {
          yield { type: "text", text: "All done." };
          yield { type: "done", stopReason: "stop" };
        }
      };

    await new Promise<void>((resolve) => gw.server.listen(0, "127.0.0.1", resolve));
    const base = `http://127.0.0.1:${(gw.server.address() as net.AddressInfo).port}`;
    const headers = { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" };
    const system = [{ text: "You are a careful coding assistant." }];
    const turn1 = {
      system,
      messages: [{ role: "user", content: [{ text: "Refactor module alpha-7731" }] }],
      inferenceConfig: { maxTokens: 4096 },
      toolConfig: { tools },
    };
    const turn2 = {
      system,
      messages: [
        { role: "user", content: [{ text: "Refactor module alpha-7731" }] },
        {
          role: "assistant",
          content: [
            { toolUse: { toolUseId: "toolu_a", name: "Read", input: { path: "a.txt" } } },
            { toolUse: { toolUseId: "toolu_b", name: "Write", input: { path: "b.txt", content: "hi" } } },
          ],
        },
        {
          role: "user",
          content: [
            { toolResult: { toolUseId: "toolu_a", content: [{ text: "file-a-body" }] } },
            { toolResult: { toolUseId: "toolu_b", content: [{ text: "ok" }], status: "success" } },
          ],
        },
      ],
      inferenceConfig: { maxTokens: 4096 },
      toolConfig: { tools },
    };
    const other = {
      system,
      messages: [{ role: "user", content: [{ text: "A completely different task zeta-9902" }] }],
      inferenceConfig: { maxTokens: 4096 },
      toolConfig: { tools },
    };
    const post = (route: string, body: unknown) =>
      fetch(`${base}${route}`, { method: "POST", headers, body: JSON.stringify(body) });

    try {
      for (const model of ["claude-sonnet-5-5-max", "claude-opus-5-5-high"]) {
        // Non-streaming: 200 JSON, two parallel toolUse blocks, stopReason tool_use.
        mode = "parallel";
        const r1 = await post(`/model/${model}/converse`, turn1);
        assert.equal(r1.status, 200, `${model}: converse status`);
        assert.match(r1.headers.get("content-type") ?? "", /application\/json/);
        const j1 = (await r1.json()) as {
          stopReason: string;
          output: { message: { role: string; content: Array<{ text?: string; toolUse?: { toolUseId: string; name: string; input: unknown } }> } };
        };
        assert.equal(j1.stopReason, "tool_use");
        assert.equal(j1.output.message.role, "assistant");
        const uses = j1.output.message.content.filter((b) => b.toolUse).map((b) => b.toolUse!);
        assert.deepEqual(
          uses.map((u) => [u.toolUseId, u.name, u.input]),
          [
            ["toolu_a", "Read", { path: "a.txt" }],
            ["toolu_b", "Write", { path: "b.txt", content: "hi" }],
          ],
        );

        // Streaming: binary eventstream, valid CRCs, two distinct toolUse blocks, messageStop tool_use.
        const r2 = await post(`/model/${model}/converse-stream`, turn1);
        assert.equal(r2.status, 200, `${model}: converse-stream status`);
        assert.match(r2.headers.get("content-type") ?? "", /application\/vnd\.amazon\.eventstream/);
        const frames = decodeFrames(Buffer.from(await r2.arrayBuffer()));
        const starts = frames.filter((f) => f.type === "contentBlockStart" && f.payload.start?.toolUse);
        assert.deepEqual(starts.map((f) => f.payload.start.toolUse.name), ["Read", "Write"]);
        assert.equal(new Set(starts.map((f) => f.payload.contentBlockIndex)).size, 2, "distinct block indexes");
        for (const s of starts) {
          const json = frames
            .filter((f) => f.type === "contentBlockDelta" && f.payload.contentBlockIndex === s.payload.contentBlockIndex && f.payload.delta?.toolUse)
            .map((f) => f.payload.delta.toolUse.input as string)
            .join("");
          assert.doesNotThrow(() => JSON.parse(json), `${model}: tool input must be complete JSON`);
        }
        assert.equal(frames.find((f) => f.type === "messageStop")?.payload.stopReason, "tool_use");
        assert.equal(frames.at(-1)?.type, "metadata");

        // Second turn carries both toolResults to the engine and ends with end_turn.
        mode = "text";
        const before = seenTurns.length;
        const r3 = await post(`/model/${model}/converse`, turn2);
        assert.equal(r3.status, 200);
        const j3 = (await r3.json()) as { stopReason: string; output: { message: { content: Array<{ text?: string }> } } };
        assert.equal(j3.stopReason, "end_turn");
        assert.equal(j3.output.message.content.find((b) => b.text)?.text, "All done.");
        const t2 = seenTurns[before]!;
        assert.deepEqual(
          t2.trailingToolResults.map((r) => [r.toolCallId, r.content]),
          [
            ["toolu_a", "file-a-body"],
            ["toolu_b", "ok"],
          ],
        );
        assert.equal(t2.priorAssistantTurns, 1);

        // conversationKey: derived, stable across turns of one conversation, distinct across conversations.
        const t1Seen = seenTurns[before - 2]!;
        assert.ok(t1Seen.conversationKey, `${model}: conversationKey must be derived for Converse requests`);
        assert.equal(t2.conversationKey, t1Seen.conversationKey, `${model}: key must be stable across turns`);
        const n = seenTurns.length;
        await post(`/model/${model}/converse`, other);
        assert.notEqual(seenTurns[n]?.conversationKey, t1Seen.conversationKey, `${model}: different task must not share a key`);
        // The model id the client asked for reaches the engine unchanged.
        assert.equal(t2.requestedModel, model);
      }
    } finally {
      await gw.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
