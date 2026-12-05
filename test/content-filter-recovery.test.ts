import assert from "node:assert/strict";
import type net from "node:net";
import { describe, it } from "node:test";
import { encodeEventStream } from "../src/aws-quick/event-stream-cbor.js";
import { serializeOAuthCredential } from "../src/aws-quick/oauth-client.js";
import { loadConfigFromEnv } from "../src/core/config.js";
import { QuickExecutionEngine } from "../src/core/engine.js";
import type { GatewayStreamEvent } from "../src/core/types.js";
import { GatewayError } from "../src/core/types.js";
import { UpstreamKeyPool } from "../src/core/key-pool.js";
import { parseChatCompletionsRequest } from "../src/protocols/openai.js";
import { UsageTracker } from "../src/services/usage-tracker.js";

/**
 * Fake AWS Quick upstream over a real local WebSocketServer.
 * `onUserMessage(text, attempt)` returns a scenario name per `user_message`:
 *   "block"  -> in-band `error { error_code: "content_filtered" }`
 *   "pseudo" -> pseudo-200 text "That content did not pass our automated check..." then complete
 *   "ok"     -> routing_decision + text + usage + message_complete
 */
type Scenario = "block" | "pseudo" | "ok";

interface Harness {
  engine: QuickExecutionEngine;
  pool: UpstreamKeyPool;
  wss: import("ws").WebSocketServer;
  frames: Array<{ text: string; thinking_effort?: string; thread_id: string; agent_mode: string; token: string }>;
  dialedTokens: string[];
  run: (messages: Array<{ role: string; content: string }>, stream: boolean) => Promise<{
    text: string;
    thinking: string;
    efforts: string[];
  }>;
  dispose: () => Promise<void>;
}

const mockCred = (clientId: string) =>
  serializeOAuthCredential({
    clientId,
    clientSecret: "mock-client-secret",
    refreshToken: "mock-refresh-token",
    accessToken: `token-${clientId}`,
    expiresAt: Date.now() + 3_600_000,
    wsHost: "api.us-east-1.quick.aws.com",
    region: "us-east-1",
    issuerUrl: "https://oidc.us-east-1.amazonaws.com",
  });

async function startHarness(
  onUserMessage: (text: string, userMessageIndex: number) => Scenario,
  accountIds: string[] = ["acct-a"],
  disabledIds: string[] = [],
): Promise<Harness> {
  const { WebSocket, WebSocketServer } = await import("ws");
  const sendCloudOutput = (ws: import("ws").WebSocket, ev: Record<string, unknown>) => {
    const b64 = Buffer.from(JSON.stringify(ev), "utf8").toString("base64");
    ws.send(
      encodeEventStream(
        { ":event-type": "rawOutputEvent", ":content-type": "application/json", ":message-type": "event" },
        Buffer.from(JSON.stringify({ payload: b64 }), "utf8"),
      ),
    );
  };

  const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await new Promise<void>((resolve) => wss.once("listening", resolve));
  const addr = wss.address() as net.AddressInfo;

  const frames: Harness["frames"] = [];
  let userMessageIndex = 0;
  wss.on("connection", (ws, req) => {
    const token = new URL(req.url || "/", "http://x").searchParams.get("token") || "";
    sendCloudOutput(ws, { type: "connected", payload: { user: { email: "mock@example.com" } } });
    ws.on("message", (raw) => {
      const outer = JSON.parse(raw.toString("utf8")) as { payload?: { payload?: string } };
      const b64 = outer.payload?.payload;
      if (!b64) return;
      const inner = JSON.parse(Buffer.from(b64, "base64").toString("utf8")) as {
        type?: string;
        payload?: Record<string, unknown>;
      };
      if (inner.type === "ping") return;
      if (inner.type === "session_connect") {
        sendCloudOutput(ws, { type: "session_established", payload: {} });
        return;
      }
      if (inner.type !== "user_message") return;
      const p = inner.payload || {};
      const text = String(p.text || "");
      const tid = String(p.thread_id || "");
      frames.push({ text, thinking_effort: p.thinking_effort as string | undefined, thread_id: tid, agent_mode: String(p.agent_mode), token });
      const scenario = onUserMessage(text, userMessageIndex);
      userMessageIndex += 1;
      if (scenario === "block") {
        sendCloudOutput(ws, { type: "error", thread_id: tid, payload: { error_code: "content_filtered", error: "blocked" } });
        return;
      }
      if (scenario === "pseudo") {
        sendCloudOutput(ws, { type: "text_delta", payload: { delta: "That content did not pass our automated check. Try asking again - a small rephrase usually helps." } });
        sendCloudOutput(ws, { type: "message_complete", thread_id: tid, payload: {} });
        return;
      }
      sendCloudOutput(ws, { type: "routing_decision", payload: { resolved_model_id: "us.anthropic.claude-opus-5-5" } });
      sendCloudOutput(ws, { type: "text_delta", payload: { delta: "OK-after-retry" } });
      sendCloudOutput(ws, { type: "turn_usage", payload: { input_tokens: 10, output_tokens: 3, cache_read_tokens: 0, cache_write_tokens: 0 } });
      sendCloudOutput(ws, { type: "message_complete", thread_id: tid, payload: {} });
    });
  });

  const cfg = loadConfigFromEnv({
    QUICK_TOKENS: accountIds.map(mockCred).join(","),
    INCOGNITO: "true",
    AUTO_ENSURE_CODING_AGENT: "false",
  });
  const pool = new UpstreamKeyPool(cfg);
  // `disabledIds` model the real-world case where the other accounts exist but are switched off
  // (quota spent, cooling down, manually disabled): they are not candidates for failover.
  for (const id of disabledIds) pool.addKey(mockCred(id), false);
  const dialedTokens: string[] = [];
  const engine = new QuickExecutionEngine({
    config: cfg,
    usageTracker: new UsageTracker(),
    webSocketFactory: (url) => {
      dialedTokens.push(new URL(url).searchParams.get("token") || "");
      return new WebSocket(url.replace(/^wss:\/\/[^/]+/, `ws://127.0.0.1:${addr.port}`));
    },
  });

  const run = async (messages: Array<{ role: string; content: string }>, stream: boolean) => {
    const turn = parseChatCompletionsRequest({
      model: "quick-smart[effort=medium]",
      stream,
      messages,
    });
    const efforts: string[] = [];
    let text = "";
    let thinking = "";
    for await (const ev of engine.executeTurnWithPool(turn, pool, (meta) => {
      if (typeof meta.thinkingEffort === "string") efforts.push(meta.thinkingEffort);
    })) {
      if (ev.type === "text") text += ev.text;
      else if (ev.type === "thinking") thinking += ev.text;
    }
    return { text, thinking, efforts };
  };

  return {
    engine,
    pool,
    wss,
    frames,
    dialedTokens,
    run,
    dispose: async () => {
      await engine.disposeAll();
      await new Promise<void>((resolve) => wss.close(() => resolve()));
    },
  };
}

describe("content_filter recovery (cold turns): verbatim replay, thinking-off replay, account failover", () => {
  it("step 1: a blocked cold turn is replayed verbatim on the same account and passes", async () => {
    // 1st user_message blocked, 2nd passes.
    const h = await startHarness((_t, i) => (i === 0 ? "block" : "ok"));
    try {
      const r = await h.run([{ role: "user", content: "hello filter" }], true);
      assert.equal(r.text, "OK-after-retry");
      assert.equal(h.frames.length, 2, "exactly one replay");
      assert.equal(h.frames[0]!.token, h.frames[1]!.token, "same account");
      assert.deepEqual(
        h.frames.map((f) => ({ text: f.text, effort: f.thinking_effort, mode: f.agent_mode })),
        [h.frames[0], h.frames[0]].map((f) => ({ text: f.text, effort: f.thinking_effort, mode: f.agent_mode })),
        "replay is byte-identical in text, effort and mode",
      );
      assert.equal(h.frames[1]!.thinking_effort, "medium", "step 1 keeps the requested thinking effort");
    } finally {
      await h.dispose();
    }
  });

  it("step 3 (single account): blocked twice -> replays once with thinking off, says so in the thinking stream, keeps the model", async () => {
    const h = await startHarness((_t, i) => (i < 2 ? "block" : "ok"));
    try {
      const r = await h.run([{ role: "user", content: "hello filter" }], true);
      assert.equal(r.text, "OK-after-retry");
      assert.equal(h.frames.length, 3);
      assert.deepEqual(h.frames.map((f) => f.thinking_effort), ["medium", "medium", "off"]);
      assert.ok(h.frames.every((f) => f.agent_mode === "smart"), "agent mode untouched");
      assert.ok(r.thinking.includes("with thinking off"), "the thinking-off replay is disclosed, not silent");
    } finally {
      await h.dispose();
    }
  });

  it("failover keeps quality: blocked on account A -> account B retries with thinking still ON (no downgrade while accounts remain)", async () => {
    // Account A blocks twice (initial + replay), account B passes on its first try.
    const h = await startHarness((_t, i) => (i < 2 ? "block" : "ok"), ["acct-a", "acct-b", "acct-c"]);
    try {
      const r = await h.run([{ role: "user", content: "hello filter" }], true);
      assert.equal(r.text, "OK-after-retry");
      assert.deepEqual(h.frames.map((f) => f.token), ["token-acct-a", "token-acct-a", "token-acct-b"]);
      assert.deepEqual(h.frames.map((f) => f.thinking_effort), ["medium", "medium", "medium"], "no thinking-off downgrade on a middle account");
      assert.equal(r.thinking.includes("thinking off"), false, "no downgrade notice when the quality was preserved");
      // The blocked account stays healthy: content_filter is never recorded as an account fault.
      const snap = h.pool.statusSnapshot();
      assert.ok(snap.every((s) => s.enabled), "no account disabled");
      assert.ok(snap.every((s) => s.authErrors === 0), "no auth error recorded");
    } finally {
      await h.dispose();
    }
  });

  it("gives up honestly: every account blocks -> the original 400 content_filter surfaces, nothing is emitted", async () => {
    const h = await startHarness(() => "block", ["acct-a", "acct-b", "acct-c"]);
    try {
      await assert.rejects(
        () => h.run([{ role: "user", content: "hello filter" }], true),
        (err: unknown) => err instanceof GatewayError && err.status === 400 && err.code === "content_filter",
      );
      // Every account keeps thinking on (initial + verbatim replay); the thinking-off downgrade happens
      // exactly once, on the last account. At most CONTENT_FILTER_MAX_FAILOVERS (2) switches => 7 frames.
      assert.deepEqual(
        h.frames.map((f) => `${f.token.replace("token-", "")}:${f.thinking_effort}`),
        [
          "acct-a:medium", "acct-a:medium",
          "acct-b:medium", "acct-b:medium",
          "acct-c:medium", "acct-c:medium", "acct-c:off",
        ],
        "bounded: 2 frames per account across at most 3 accounts + a single final thinking-off replay",
      );
    } finally {
      await h.dispose();
    }
  });

  it("no account left to fail over to (others disabled) -> downgrades to thinking off instead of giving up", async () => {
    // Only acct-a is enabled; acct-b/acct-c exist but are disabled, so they are never candidates.
    const h = await startHarness(
      (_t, i) => (i < 2 ? "block" : "ok"),
      ["acct-a"],
      ["acct-b", "acct-c"],
    );
    try {
      const r = await h.run([{ role: "user", content: "hello filter" }], true);
      assert.equal(r.text, "OK-after-retry");
      assert.deepEqual(
        h.frames.map((f) => `${f.token.replace("token-", "")}:${f.thinking_effort}`),
        ["acct-a:medium", "acct-a:medium", "acct-a:off"],
        "thinking-off replay happens on the only usable account",
      );
      assert.ok(r.thinking.includes("with thinking off"), "downgrade is disclosed");
      assert.ok(h.dialedTokens.every((t) => t === "token-acct-a"), "never dials a disabled account");
    } finally {
      await h.dispose();
    }
  });

  it("pseudo-200 filter text triggers the same verbatim replay", async () => {
    const h = await startHarness((_t, i) => (i === 0 ? "pseudo" : "ok"));
    try {
      const r = await h.run([{ role: "user", content: "hello filter" }], true);
      assert.equal(r.text, "OK-after-retry");
      assert.equal(h.frames.length, 2);
    } finally {
      await h.dispose();
    }
  });

  it("does not replay once client text was already streamed", async () => {
    // Emit text first, then the filter error: the client already saw output, so no replay is possible.
    const { WebSocket, WebSocketServer } = await import("ws");
    const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    await new Promise<void>((resolve) => wss.once("listening", resolve));
    const addr = wss.address() as net.AddressInfo;
    let count = 0;
    const sendCloudOutput = (ws: import("ws").WebSocket, ev: Record<string, unknown>) => {
      const b64 = Buffer.from(JSON.stringify(ev), "utf8").toString("base64");
      ws.send(
        encodeEventStream(
          { ":event-type": "rawOutputEvent", ":content-type": "application/json", ":message-type": "event" },
          Buffer.from(JSON.stringify({ payload: b64 }), "utf8"),
        ),
      );
    };
    wss.on("connection", (ws) => {
      sendCloudOutput(ws, { type: "connected", payload: { user: { email: "mock@example.com" } } });
      ws.on("message", (raw) => {
        const outer = JSON.parse(raw.toString("utf8")) as { payload?: { payload?: string } };
        const inner = JSON.parse(Buffer.from(outer.payload?.payload || "", "base64").toString("utf8")) as { type?: string };
        if (inner.type === "session_connect") sendCloudOutput(ws, { type: "session_established", payload: {} });
        if (inner.type !== "user_message") return;
        count += 1;
        sendCloudOutput(ws, { type: "text_delta", payload: { delta: "Partial answer that already reached the client, " } });
        sendCloudOutput(ws, { type: "error", payload: { error_code: "content_filtered", error: "blocked" } });
      });
    });
    const cfg = loadConfigFromEnv({
      QUICK_TOKENS: mockCred("acct-a"),
      INCOGNITO: "true",
      AUTO_ENSURE_CODING_AGENT: "false",
    });
    const pool = new UpstreamKeyPool(cfg);
    const engine = new QuickExecutionEngine({
      config: cfg,
      usageTracker: new UsageTracker(),
      webSocketFactory: (url) => new WebSocket(url.replace(/^wss:\/\/[^/]+/, `ws://127.0.0.1:${addr.port}`)),
    });
    try {
      const turn = parseChatCompletionsRequest({
        model: "quick-smart[effort=medium]",
        stream: true,
        messages: [{ role: "user", content: "hello filter" }],
      });
      const events: GatewayStreamEvent[] = [];
      await assert.rejects(
        async () => {
          for await (const ev of engine.executeTurnWithPool(turn, pool)) events.push(ev);
        },
        (err: unknown) => err instanceof GatewayError && err.code === "content_filter",
      );
      assert.equal(count, 1, "no replay after client text was streamed");
      assert.ok(events.some((e) => e.type === "text"), "the partial text was delivered");
    } finally {
      await engine.disposeAll();
      await new Promise<void>((resolve) => wss.close(() => resolve()));
    }
  });

  it("CONTENT_FILTER_RECOVERY=false restores upstream v0.1.32 behaviour (no replay, no failover)", async () => {
    const prev = process.env.CONTENT_FILTER_RECOVERY;
    process.env.CONTENT_FILTER_RECOVERY = "false";
    let h: Harness | undefined;
    try {
      h = await startHarness((_t, i) => (i === 0 ? "block" : "ok"), ["acct-a", "acct-b"]);
      const harness = h;
      await assert.rejects(
        () => harness.run([{ role: "user", content: "hello filter" }], true),
        (err: unknown) => err instanceof GatewayError && err.status === 400 && err.code === "content_filter",
      );
      assert.equal(harness.frames.length, 1, "no replay when disabled");
    } finally {
      if (prev === undefined) delete process.env.CONTENT_FILTER_RECOVERY;
      else process.env.CONTENT_FILTER_RECOVERY = prev;
      await h?.dispose();
    }
  });

  it("non-stream: a blocked request replays and the client sees only the final answer", async () => {
    const h = await startHarness((_t, i) => (i < 2 ? "block" : "ok"));
    try {
      const r = await h.run([{ role: "user", content: "hello filter" }], false);
      assert.equal(r.text, "OK-after-retry");
      assert.equal(h.frames.length, 3);
    } finally {
      await h.dispose();
    }
  });
});
