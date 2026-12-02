import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { WebSocketServer } from "ws";
import { WebSocket } from "ws";
import { encodeEventStream } from "../src/aws-quick/event-stream-cbor.js";
import { loadConfigFromEnv } from "../src/core/config.js";
import { QuickExecutionEngine } from "../src/core/engine.js";
import { UpstreamKeyPool } from "../src/core/key-pool.js";
import { serializeOAuthCredential } from "../src/aws-quick/oauth-client.js";
import { parseChatCompletionsRequest } from "../src/protocols/openai.js";
import { UsageTracker } from "../src/services/usage-tracker.js";
import { RequestTraceLogger } from "../src/services/request-logger.js";

/**
 * The official client treats `context_summarization` as a first-class progress frame: a `blocking`
 * summarisation advertises `wait_budget_seconds` (observed 300) during which upstream emits nothing
 * else, and the answer arrives afterwards.
 *
 * Before the fix these frames fell through to the generic path, so a blocking window looked exactly
 * like a silent stall and the per-frame content-progress timer could abort a turn that upstream was
 * actively working on. This test drives that exact sequence and asserts the turn completes with the
 * real answer instead of timing out.
 */
describe("context_summarization progress frames", () => {
  it("keeps the turn alive through a blocking summarisation window and still returns the answer", async () => {
    const wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
    await new Promise<void>((r) => wss.once("listening", () => r()));
    const port = (wss.address() as { port: number }).port;

    // Encode an S2C frame exactly like the real service: base64 JSON wrapped in an EventStream
    // `rawOutputEvent` record. A plain `ws.send(JSON.stringify(...))` is rejected by the decoder
    // ("Invalid EventStream frame dimensions"), so this wrapper is mandatory.
    const sendCloudOutput = (ws: WebSocket, frame: Record<string, unknown>) => {
      const b64 = Buffer.from(JSON.stringify(frame), "utf8").toString("base64");
      const payload = Buffer.from(JSON.stringify({ payload: b64 }), "utf8");
      ws.send(
        encodeEventStream(
          { ":event-type": "rawOutputEvent", ":content-type": "application/json", ":message-type": "event" },
          payload,
        ),
      );
    };

    wss.on("connection", (ws: WebSocket) => {
      sendCloudOutput(ws, { type: "connected", payload: { user: { email: "mock@example.com" } } });
      ws.on("message", (raw) => {
        const outer = JSON.parse(raw.toString("utf8")) as { payload?: { payload?: string } };
        const b64 = outer.payload?.payload;
        if (!b64) return;
        const inner = JSON.parse(Buffer.from(b64, "base64").toString("utf8")) as {
          type?: string;
          payload?: Record<string, unknown>;
        };
        const type = String(inner.type || "");
        const payload = inner.payload || {};
        if (type === "ping") return;
        if (type === "session_connect") {
          sendCloudOutput(ws, { type: "session_established", payload: {} });
          return;
        }
        if (type !== "user_message" && type !== "edit_message") return;
        const tid = String(payload.thread_id || "");

        // 1) Announced, blocking summarisation with a 300s budget...
        sendCloudOutput(ws, {
          type: "context_summarization",
          thread_id: tid,
          payload: { operation_id: "op-1", status: "started", blocking: true, wait_budget_seconds: 300 },
        });
        // 2) ...a window with NO other frames. It is deliberately LONGER than
        // `RUN_IDLE_TIMEOUT_MS` below, so this test only passes if the summarisation frame itself
        // counts as server progress. Without that, the idle timer fires first and the turn dies with
        // "AWS Quick stream idle timed out" — which is exactly the production fault being guarded.
        setTimeout(() => {
          // 3) ...then completion and the real answer.
          sendCloudOutput(ws, {
            type: "context_summarized",
            thread_id: tid,
            payload: { operation_id: "op-1", status: "completed", context_percent: 41 },
          });
          sendCloudOutput(ws, { type: "text_delta", payload: { delta: "SUMMARISED-OK" } });
          sendCloudOutput(ws, { type: "message_complete", thread_id: tid, payload: {} });
        }, 2600);
      });
    });

    const oauthKey = serializeOAuthCredential({
      clientId: "mock-client-id-summarize",
      clientSecret: "mock-client-secret",
      refreshToken: "mock-refresh-token",
      accessToken: "mock-valid-access-token",
      expiresAt: Date.now() + 3_600_000,
      wsHost: "api.us-east-1.quick.aws.com",
      region: "us-east-1",
      issuerUrl: "https://oidc.us-east-1.amazonaws.com",
    });

    const cfg = loadConfigFromEnv({
      QUICK_TOKENS: oauthKey,
      INCOGNITO: "true",
      AUTO_ENSURE_CODING_AGENT: "false",
      // Shorter than the 2.6s silent window above, so a missed progress signal is fatal to the turn.
      RUN_IDLE_TIMEOUT_MS: "1200",
    });
    const pool = new UpstreamKeyPool(cfg);
    const engine = new QuickExecutionEngine({
      config: cfg,
      usageTracker: new UsageTracker(),
      webSocketFactory: () => new WebSocket(`ws://127.0.0.1:${port}/`),
    });

    try {
      const turn = parseChatCompletionsRequest(
        { model: "quick-smart", stream: true, messages: [{ role: "user", content: "Summarise the context please." }] },
        { "x-session-id": "summarize-conv-1" },
      );
      let text = "";
      for await (const ev of engine.executeTurnWithPool(turn, pool, () => { })) {
        if (ev.type === "text") text += ev.text;
      }
      assert.equal(text, "SUMMARISED-OK", "blocking summarisation must not surface as a stall or error");
    } finally {
      await engine.disposeAll();
      await new Promise<void>((r) => wss.close(() => r()));
    }
  });
});
