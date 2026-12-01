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
 * The official client receives an auto-install prompt as an `auto_install_request` frame (payload carries
 * `request_id`, `session_id`, `agent_id`, `connectors`, `skills`, `unavailable_connectors`, `signature`), shows an
 * approval card and answers with an `auto_install_decision` frame carrying the same fields plus `approved`.
 * Upstream then waits on that answer and stays silent.
 *
 * The gateway never installs connectors or skills on the caller's behalf, so it must answer `approved: false`.
 * The mock upstream below only produces the answer after it has received the decision, so the turn can only succeed
 * if the gateway replied; without the reply the idle timer (1200ms) aborts the turn. A request that lists nothing
 * to install is ignored by the official client and must not produce a decision.
 */
describe("auto_install_request frames", () => {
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
    const decisions: Array<Record<string, unknown>> = [];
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
        if (type === "auto_install_decision") {
          decisions.push(payload);
          sendCloudOutput(ws, { type: "text_delta", payload: { delta: "AUTO-INSTALL-DECLINED-OK" } });
          sendCloudOutput(ws, { type: "message_complete", thread_id: askedThreadId, payload: {} });
          return;
        }
        if (type !== "user_message" && type !== "edit_message") return;
        askedThreadId = String(payload.thread_id || "");

        if (variant === "empty") {
          sendCloudOutput(ws, {
            type: "auto_install_request",
            thread_id: askedThreadId,
            payload: { request_id: "ai-empty", connectors: [], skills: [], signature: "sig-empty" },
          });
          sendCloudOutput(ws, { type: "text_delta", payload: { delta: "NOTHING-TO-INSTALL-OK" } });
          sendCloudOutput(ws, { type: "message_complete", thread_id: askedThreadId, payload: {} });
          return;
        }

        const ask = {
          request_id: "ai-1",
          session_id: askedThreadId,
          agent_id: "agent-1",
          connectors: [{ id: "conn-1", name: "Some Connector" }],
          skills: [{ id: "skill-1", name: "Some Skill" }],
          unavailable_connectors: 2,
          signature: "sig-1",
        };
        if (variant === "status") {
          sendCloudOutput(ws, {
            type: "status",
            thread_id: askedThreadId,
            payload: { type: "auto_install_request", ...ask },
          });
        } else {
          sendCloudOutput(ws, { type: "auto_install_request", thread_id: askedThreadId, payload: ask });
        }
      });
    });

    const oauthKey = serializeOAuthCredential({
      clientId: "mock-client-id-auto-install",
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
        { model: "quick-smart", stream: true, messages: [{ role: "user", content: "Install what you need please." }] },
        { "x-session-id": `auto-install-decline-${variant}` },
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
      return { text, error, decisions, askedThreadId };
    } finally {
      await engine.disposeAll();
      await new Promise<void>((r) => wss.close(() => r()));
    }
  };

  for (const variant of ["status", "top"] as const) {
    it(`declines a ${variant === "status" ? "status-wrapped" : "top-level"} auto_install_request instead of stalling`, async () => {
      const { text, error, decisions, askedThreadId } = await runTurn(variant);
      assert.equal(error, undefined, `auto-install prompt must not stall the turn: ${String(error)}`);
      assert.equal(text, "AUTO-INSTALL-DECLINED-OK");
      assert.equal(decisions.length, 1, "exactly one decision must be sent");
      const d = decisions[0];
      assert.equal(d.request_id, "ai-1");
      assert.equal(d.session_id, askedThreadId);
      assert.equal(d.agent_id, "agent-1");
      assert.deepEqual(d.connectors, [{ id: "conn-1", name: "Some Connector" }]);
      assert.deepEqual(d.skills, [{ id: "skill-1", name: "Some Skill" }]);
      assert.equal(d.unavailable_connectors, 2);
      assert.equal(d.signature, "sig-1");
      assert.equal(d.approved, false);
    });
  }

  it("ignores an auto_install_request that lists nothing to install, like the official client", async () => {
    const { text, error, decisions } = await runTurn("empty");
    assert.equal(error, undefined, String(error));
    assert.equal(text, "NOTHING-TO-INSTALL-OK");
    assert.equal(decisions.length, 0, "an empty request must not produce a decision");
  });
});
