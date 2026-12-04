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
 * The official client receives a Microsoft Graph consent prompt as a `graph_auth_request` frame (payload carries
 * `request_id`, `auth_url`, `session_id`, `connector_id`), shows a consent card and answers with a `graph_auth_response`
 * frame (`request_id`, `session_id`, plus `error: "cancelled"` when the user declines). Upstream then waits on that
 * answer and stays silent.
 *
 * The gateway cannot run a browser consent flow on the caller's behalf, so it must answer with a refusal. The mock
 * upstream below only produces the answer after it has received the response, so the turn can only succeed if the
 * gateway replied; without the reply the idle timer (1200ms) aborts the turn. A request missing `request_id` or
 * `auth_url` is ignored by the official client and must not produce a response.
 */
describe("graph_auth_request frames", () => {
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

  const runTurn = async (variant: "status" | "top" | "empty") => {
    const wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
    await new Promise<void>((r) => wss.once("listening", () => r()));
    const port = (wss.address() as { port: number }).port;
    const responses: Array<Record<string, unknown>> = [];
    let askedThreadId = "";

    const finish = (ws: WebSocket) => {
      sendCloudOutput(ws, { type: "text_delta", payload: { delta: "GRAPH-AUTH-DECLINED-OK" } });
      sendCloudOutput(ws, { type: "message_complete", thread_id: askedThreadId, payload: {} });
    };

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
        if (type === "graph_auth_response") {
          responses.push(payload);
          finish(ws);
          return;
        }
        if (type !== "user_message" && type !== "edit_message") return;
        askedThreadId = String(payload.thread_id || "");

        const ask =
          variant === "empty"
            ? { session_id: askedThreadId, connector_id: "outlook_graph" }
            : {
                request_id: "graph-1",
                auth_url: "https://login.microsoftonline.com/consent",
                session_id: askedThreadId,
                connector_id: "outlook_graph",
              };
        if (variant === "empty") {
          sendCloudOutput(ws, { type: "graph_auth_request", thread_id: askedThreadId, payload: ask });
          finish(ws);
        } else if (variant === "status") {
          sendCloudOutput(ws, {
            type: "status",
            thread_id: askedThreadId,
            payload: { type: "graph_auth_request", ...ask },
          });
        } else {
          sendCloudOutput(ws, { type: "graph_auth_request", thread_id: askedThreadId, payload: ask });
        }
      });
    });

    const oauthKey = serializeOAuthCredential({
      clientId: "mock-client-id-graph-auth",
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
        { model: "quick-smart", stream: true, messages: [{ role: "user", content: "Read my Outlook mail please." }] },
        { "x-session-id": `graph-auth-decline-${variant}` },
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
      return { text, error, responses, askedThreadId };
    } finally {
      await engine.disposeAll();
      await new Promise<void>((r) => wss.close(() => r()));
    }
  };

  for (const variant of ["status", "top"] as const) {
    it(`declines a ${variant === "status" ? "status-wrapped" : "top-level"} graph_auth_request instead of stalling`, async () => {
      const { text, error, responses, askedThreadId } = await runTurn(variant);
      assert.equal(error, undefined, `graph consent prompt must not stall the turn: ${String(error)}`);
      assert.equal(text, "GRAPH-AUTH-DECLINED-OK");
      assert.equal(responses.length, 1, "exactly one response must be sent");
      const r = responses[0];
      assert.equal(r.request_id, "graph-1");
      assert.equal(r.session_id, askedThreadId);
      assert.equal(r.error, "cancelled");
    });
  }

  it("ignores a graph_auth_request without request_id and auth_url, like the official client", async () => {
    const { text, error, responses } = await runTurn("empty");
    assert.equal(error, undefined, String(error));
    assert.equal(text, "GRAPH-AUTH-DECLINED-OK");
    assert.equal(responses.length, 0, "an incomplete request must not produce a response");
  });
});
