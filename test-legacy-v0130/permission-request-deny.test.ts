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
 * The official client receives an SNCS connector permission prompt either as a top-level `permission_request`
 * frame or as a `status` frame whose `payload.type` is `permission_request`, and answers with a flat
 * `permission_denied` (or `tool_approval`) frame. Upstream then waits on that answer and stays silent.
 *
 * The gateway never runs cloud connector tools on the caller's behalf, so it must deny. The mock upstream below
 * only produces the answer after it has received the denial, so the turn can only succeed if the gateway
 * replied; without the reply the idle timer (1200ms) aborts the turn.
 */
describe("SNCS permission_request frames", () => {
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

  const runTurn = async (variant: "status" | "top") => {
    const wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
    await new Promise<void>((r) => wss.once("listening", () => r()));
    const port = (wss.address() as { port: number }).port;
    const denials: Array<Record<string, unknown>> = [];
    let askedThreadId = "";

    wss.on("connection", (ws: WebSocket) => {
      sendCloudOutput(ws, { type: "connected", payload: { user: { email: "mock@example.com" } } });
      ws.on("message", (raw) => {
        const outer = JSON.parse(raw.toString("utf8")) as { payload?: { payload?: string } };
        const b64 = outer.payload?.payload;
        if (!b64) return;
        const inner = JSON.parse(Buffer.from(b64, "base64").toString("utf8")) as Record<string, unknown> & {
          payload?: Record<string, unknown>;
        };
        const type = String(inner.type || "");
        const payload = inner.payload || {};
        if (type === "ping") return;
        if (type === "session_connect") {
          sendCloudOutput(ws, { type: "session_established", payload: {} });
          return;
        }
        if (type === "permission_denied") {
          denials.push(inner);
          sendCloudOutput(ws, { type: "text_delta", payload: { delta: "DENIED-OK" } });
          sendCloudOutput(ws, { type: "message_complete", thread_id: askedThreadId, payload: {} });
          return;
        }
        if (type !== "user_message" && type !== "edit_message") return;
        askedThreadId = String(payload.thread_id || "");

        const ask = {
          connector_id: "conn-1",
          action_id: "act-1",
          call_tool_use_id: "tool-use-1",
        };
        if (variant === "status") {
          sendCloudOutput(ws, {
            type: "status",
            thread_id: askedThreadId,
            payload: { type: "permission_request", ...ask },
          });
        } else {
          sendCloudOutput(ws, { type: "permission_request", thread_id: askedThreadId, payload: ask });
        }
      });
    });

    const oauthKey = serializeOAuthCredential({
      clientId: "mock-client-id-permission",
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
        { model: "quick-smart", stream: true, messages: [{ role: "user", content: "Use a connector please." }] },
        { "x-session-id": `permission-deny-${variant}` },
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
      return { text, error, denials, askedThreadId };
    } finally {
      await engine.disposeAll();
      await new Promise<void>((r) => wss.close(() => r()));
    }
  };

  for (const variant of ["status", "top"] as const) {
    it(`denies a ${variant === "status" ? "status-wrapped" : "top-level"} permission_request instead of stalling`, async () => {
      const { text, error, denials, askedThreadId } = await runTurn(variant);
      assert.equal(error, undefined, `permission prompt must not stall the turn: ${String(error)}`);
      assert.equal(text, "DENIED-OK");
      assert.equal(denials.length, 1, "exactly one denial must be sent");
      const d = denials[0];
      assert.equal(d.connectorId, "conn-1");
      assert.equal(d.actionId, "act-1");
      assert.equal(d.toolUseId, "tool-use-1");
      assert.equal(d.sessionId, askedThreadId);
    });
  }
});
