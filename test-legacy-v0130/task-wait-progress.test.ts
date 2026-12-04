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

/**
 * The official client treats `task_wait_progress` as a watchdog heartbeat (`task_wait_beat`): while a turn
 * waits on a background task upstream emits nothing else, only these frames, and the answer arrives later.
 *
 * Before the fix the gateway ignored them, so the content-progress idle timer fired mid-wait and aborted a turn
 * upstream was still working on. The heartbeat interval below is shorter than `RUN_IDLE_TIMEOUT_MS`, but the
 * total silent window is longer, so the turn only survives if each heartbeat re-arms the idle timer.
 */
describe("task_wait_progress heartbeat frames", () => {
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

  const runTurn = async (heartbeats: boolean) => {
    const wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
    await new Promise<void>((r) => wss.once("listening", () => r()));
    const port = (wss.address() as { port: number }).port;
    const timers: NodeJS.Timeout[] = [];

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

        if (heartbeats) {
          // Heartbeat every 500ms (< 1200ms idle limit) for 2.5s (> idle limit).
          for (let i = 1; i <= 5; i++) {
            timers.push(setTimeout(() => {
              try { sendCloudOutput(ws, { type: "task_wait_progress", thread_id: tid, payload: {} }); } catch { }
            }, i * 500));
          }
        }
        timers.push(setTimeout(() => {
          try {
            sendCloudOutput(ws, { type: "text_delta", payload: { delta: "WAITED-OK" } });
            sendCloudOutput(ws, { type: "message_complete", thread_id: tid, payload: {} });
          } catch { }
        }, 2600));
      });
    });

    const oauthKey = serializeOAuthCredential({
      clientId: "mock-client-id-task-wait",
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
        { model: "quick-smart", stream: true, messages: [{ role: "user", content: "Wait for the task please." }] },
        { "x-session-id": heartbeats ? "task-wait-hb" : "task-wait-silent" },
      );
      let text = "";
      let error: unknown;
      try {
        for await (const ev of engine.executeTurnWithPool(turn, pool, () => { })) {
          if (ev.type === "text") text += ev.text;
        }
      } catch (err) {
        error = err;
      }
      return { text, error };
    } finally {
      for (const t of timers) clearTimeout(t);
      await engine.disposeAll();
      await new Promise<void>((r) => wss.close(() => r()));
    }
  };

  it("keeps the turn alive through a long task wait that only emits heartbeats", async () => {
    const { text, error } = await runTurn(true);
    assert.equal(error, undefined, `heartbeats must not surface as a stall: ${String(error)}`);
    assert.equal(text, "WAITED-OK");
  });

  it("control: the same silent window without heartbeats still times out", async () => {
    const { text, error } = await runTurn(false);
    assert.notEqual(text, "WAITED-OK", "a truly silent upstream must still hit the idle timeout");
    assert.ok(error, "silent window longer than RUN_IDLE_TIMEOUT_MS must fail");
  });
});
