import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import type http from "node:http";
import { describe, it } from "node:test";
import { GatewayError, type GatewayStreamEvent } from "../src/core/types.js";
import {
  extractClientCredential,
  ignoredParamsHeader,
  isAdminSurfaceRoute,
  normalizeRoutePath,
  pipeSseStream,
} from "../src/http/http-transport.js";
import { tapStreamWithLedger, tapStreamWithTrace } from "../src/http/stream-telemetry.js";
import { buildApplyPatchOperation } from "../src/protocols/openai-responses.js";

function makeFakeReq(headers: Record<string, string | undefined>): http.IncomingMessage {
  return { headers } as unknown as http.IncomingMessage;
}

class MockSseResponse extends EventEmitter {
  statusCode = 0;
  headers: Record<string, unknown> = {};
  chunks: string[] = [];
  writableEnded = false;
  destroyed = false;
  writableNeedDrain = false;
  socket = { setNoDelay: (_v: boolean) => undefined };
  writeHead(status: number, headers: Record<string, unknown>) {
    this.statusCode = status;
    this.headers = headers;
    return this;
  }
  flushHeaders() {}
  write(chunk: string) {
    this.chunks.push(chunk);
    return true;
  }
  end() {
    this.writableEnded = true;
    return this;
  }
  destroy() {
    this.destroyed = true;
    this.emit("close");
    return this;
  }
}

describe("extracted http-transport, stream-telemetry & openai-responses helpers", () => {
  it("http-transport pure route, credential, and ignored-params helpers", () => {
    assert.equal(extractClientCredential(makeFakeReq({ authorization: "Bearer sk-abc-123" })), "sk-abc-123");
    assert.equal(extractClientCredential(makeFakeReq({ "x-api-key": "sk-anth-9" })), "sk-anth-9");
    assert.equal(extractClientCredential(makeFakeReq({})), "");

    assert.equal(normalizeRoutePath("/v1/v1/chat/completions/"), "/v1/chat/completions");
    assert.equal(normalizeRoutePath("/v1/models?foo=1"), "/v1/models");
    assert.equal(normalizeRoutePath("//["), "/__invalid__");

    assert.equal(isAdminSurfaceRoute("/v1/admin/overview", "/adm-xyz"), true);
    assert.equal(isAdminSurfaceRoute("/adm-xyz", "/adm-xyz"), true);
    assert.equal(isAdminSurfaceRoute("/v1/chat/completions", "/adm-xyz"), false);

    assert.deepEqual(ignoredParamsHeader({ temperature: 0.7, max_tokens: 500, model: "quick-balanced" }), {
      "x-gateway-ignored-params": "temperature,max_tokens",
    });
    assert.deepEqual(ignoredParamsHeader({ model: "quick-balanced" }), {});
  });

  it("pipeSseStream propagates pre-header errors and emits SSE error frames post-header", async () => {
    const res1 = new MockSseResponse();
    async function* failImmediately(): AsyncGenerator<string> {
      throw new GatewayError("quota full", 429, "quota_exhausted");
    }
    await assert.rejects(
      () => pipeSseStream(res1 as unknown as http.ServerResponse, failImmediately(), (e) => `err:${e.code}`),
      (err: unknown) => err instanceof GatewayError && err.status === 429,
    );
    assert.equal(res1.statusCode, 0, "pre-header error must not commit HTTP 200");

    const res2 = new MockSseResponse();
    async function* failMidStream(): AsyncGenerator<string> {
      yield "data: first\n\n";
      throw new GatewayError("midstream drop", 502, "upstream_error");
    }
    await pipeSseStream(res2 as unknown as http.ServerResponse, failMidStream(), (e) => `err:${e.code}`);
    assert.equal(res2.statusCode, 200);
    assert.deepEqual(res2.chunks, ["data: first\n\n", "err:upstream_error"]);
    assert.equal(res2.writableEnded, true);
  });

  it("tapStreamWithTrace and tapStreamWithLedger record resets, usage, and 499 aborts cleanly", async () => {
    const traceCalls: string[] = [];
    const keyUsage: Array<{ id?: string; inp: number; out: number }> = [];
    const ledgerRows: Array<Record<string, unknown>> = [];

    const traceLogger = {
      resetTraceProgress: () => traceCalls.push("reset"),
      recordThinkingDelta: () => traceCalls.push("thinking"),
      recordTextDelta: () => traceCalls.push("text"),
      recordToolCallStart: () => traceCalls.push("tool_start"),
      recordToolCallCompleted: () => traceCalls.push("tool_end"),
      recordToolCalls: () => traceCalls.push("tool_calls"),
      recordUsage: () => traceCalls.push("usage"),
      finishSuccess: (_id: string | null, reason?: string) => traceCalls.push(`ok:${reason || ""}`),
      finishError: (_id: string | null, status: number) => traceCalls.push(`err:${status}`),
      getDetail: () => null,
    };
    const clientKeys = {
      recordUsage: (id: string | undefined, inp: number, out: number) => keyUsage.push({ id, inp, out }),
    };
    const usageLedger = {
      record: (row: unknown) => ledgerRows.push(row as Record<string, unknown>),
    };

    async function* sampleStream(): AsyncGenerator<GatewayStreamEvent> {
      yield { type: "text", text: "draft" };
      yield { type: "reset" };
      yield { type: "text", text: "final" };
      yield {
        type: "usage",
        metrics: {
          inputTokens: 100,
          cacheReadTokens: 200,
          cacheWriteTokens: 50,
          outputTokens: 25,
          resolvedModel: "claude-sonnet-4-5",
        },
      };
      yield { type: "done", stopReason: "stop" };
    }

    const tapped = tapStreamWithLedger(
      tapStreamWithTrace(sampleStream(), "tr-1", "ck-1", { traceLogger, clientKeys }),
      {
        traceId: "tr-1",
        model: "quick-balanced",
        key: "dev-key",
        ip: "127.0.0.1",
        ua: "claude-cli/1.0",
        protocol: "anthropic-messages",
        stream: true,
        meta: { account: "acct-1", execMode: "warm_incremental", usedProxy: false, startedAt: Date.now() - 10 },
      },
      { traceLogger, usageLedger },
    );
    const seen: GatewayStreamEvent[] = [];
    for await (const ev of tapped) seen.push(ev);

    assert.equal(seen.length, 5);
    assert.deepEqual(traceCalls, ["text", "reset", "text", "usage", "ok:stop"]);
    assert.deepEqual(keyUsage, [{ id: "ck-1", inp: 350, out: 25 }]);
    assert.equal(ledgerRows.length, 1);
    assert.equal(ledgerRows[0]?.ok, true);
    assert.equal(ledgerRows[0]?.inputTokens, 150, "cacheWriteTokens must be folded into uncached inputTokens");
    assert.equal(ledgerRows[0]?.cacheReadTokens, 200);
    assert.equal(ledgerRows[0]?.routedModel, "claude-sonnet-4-5");

    // Early client disconnect records status 499 cleanly
    async function* infiniteStream(): AsyncGenerator<GatewayStreamEvent> {
      yield { type: "text", text: "hello" };
      yield { type: "text", text: "world" };
    }
    const abortGen = tapStreamWithLedger(
      tapStreamWithTrace(infiniteStream(), "tr-2", "ck-1", { traceLogger, clientKeys }),
      {
        traceId: "tr-2",
        model: "quick-balanced",
        key: "dev-key",
        ip: "127.0.0.1",
        ua: "claude-cli/1.0",
        protocol: "anthropic-messages",
        stream: true,
        meta: { account: "acct-1", execMode: "fresh", usedProxy: false, startedAt: Date.now() },
      },
      { traceLogger, usageLedger },
    );
    for await (const _ev of abortGen) {
      break;
    }
    assert.equal(ledgerRows.length, 2);
    assert.equal(ledgerRows[1]?.status, 499);
    assert.equal(traceCalls.at(-1), "err:499");
  });

  it("buildApplyPatchOperation parses wrapped V4A Add/Update/Delete diffs cleanly", () => {
    const created = buildApplyPatchOperation(
      { input: "*** Begin Patch\n*** Add File: src/hello.ts\n+export const x = 1;\n*** End Patch" },
      "{}",
    );
    assert.deepEqual(created, {
      type: "create_file",
      path: "src/hello.ts",
      diff: "+export const x = 1;",
    });

    const deleted = buildApplyPatchOperation(
      { patch: "*** Delete File: src/obsolete.ts\n*** End Patch" },
      "{}",
    );
    assert.deepEqual(deleted, {
      type: "delete_file",
      path: "src/obsolete.ts",
    });
  });
});
