import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { WebSocket, WebSocketServer } from "ws";
import { encodeEventStream } from "../src/aws-quick/event-stream-cbor.js";
import { loadConfigFromEnv } from "../src/core/config.js";
import { createGatewayServer } from "../src/server.js";

const decodeIn = (buf: Buffer): Record<string, unknown> | null => {
  try {
    const outer = JSON.parse(buf.toString("utf8")) as { payload?: { payload?: string } };
    if (typeof outer?.payload?.payload === "string") {
      return JSON.parse(Buffer.from(outer.payload.payload, "base64").toString("utf8")) as Record<string, unknown>;
    }
  } catch {
    // ignore non-JSON frames
  }
  return null;
};

const encodeOut = (ev: Record<string, unknown>): Uint8Array => {
  const b64 = Buffer.from(JSON.stringify(ev), "utf8").toString("base64");
  const payload = Buffer.from(JSON.stringify({ payload: b64 }), "utf8");
  return encodeEventStream({ ":event-type": "rawOutputEvent", ":message-type": "event" }, payload);
};

const mkOAuth = (suffix: string): string =>
  "oauth:" +
  Buffer.from(
    JSON.stringify({
      v: 1,
      region: "us-east-1",
      issuerUrl: "https://oidc.us-east-1.amazonaws.com",
      wsHost: "qbs-cell000.dp.appintegrations.us-east-1.prod.plato.ai.aws.dev",
      clientId: `cid-leak-${suffix}`,
      clientSecret: `csec-leak-${suffix}`,
      refreshToken: `rtok-leak-${suffix}`,
      accessToken: `atok-leak-${suffix}`,
      expiresAt: Date.now() + 3_600_000,
    }),
    "utf8",
  ).toString("base64url");

describe("ledger never stores compacted transcripts", () => {
  it("keeps the client's original history in the ledger when compaction rewrites the outgoing text", async () => {
    const envKeys = ["CONTEXT_COMPACT_TRIGGER_CHARS", "CONTEXT_COMPACT_TARGET_CHARS", "CONTEXT_COMPACT_KEEP_BLOCKS"] as const;
    const savedEnv = new Map<string, string | undefined>(envKeys.map((k) => [k, process.env[k]]));
    process.env.CONTEXT_COMPACT_TRIGGER_CHARS = "2000";
    process.env.CONTEXT_COMPACT_TARGET_CHARS = "1000";
    process.env.CONTEXT_COMPACT_KEEP_BLOCKS = "2";

    let compactionEvents = 0;
    const origWarn = console.warn;
    console.warn = (...args: unknown[]) => {
      if (typeof args[0] === "string" && args[0].includes('"event":"context_compacted"')) compactionEvents += 1;
      else origWarn(...args);
    };

    const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    await new Promise<void>((r) => wss.once("listening", r));
    const wsPort = (wss.address() as { port: number }).port;
    let replySeq = 0;
    wss.on("connection", (sock) => {
      sock.send(encodeOut({ type: "session_established", payload: { session_id: "s-leak" } }));
      sock.on("message", (raw) => {
        const f = decodeIn(Buffer.from(raw as Buffer));
        if (!f) return;
        const t = String(f.type || "");
        if (t === "session_connect") {
          sock.send(encodeOut({ type: "session_established", payload: { session_id: "s-leak" } }));
        } else if (t === "get_chat_agents") {
          sock.send(encodeOut({ type: "chat_agents_updated", payload: { agents: [] } }));
        } else if (t === "user_message") {
          replySeq += 1;
          const reply = `RPLY-${replySeq}-DONE`;
          sock.send(encodeOut({ type: "text_delta", payload: { delta: reply } }));
          sock.send(
            encodeOut({
              type: "turn_usage",
              payload: { input_tokens: 12, output_tokens: 3, resolved_model_id: "us.anthropic.claude-opus-5-5" },
            }),
          );
          sock.send(encodeOut({ type: "message_complete", payload: { text: reply } }));
        }
      });
    });

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "aq2a-ledger-leak-"));
    const keyA = mkOAuth("a");
    const keyB = mkOAuth("b");
    const envFile = path.join(tmpDir, ".env");
    fs.writeFileSync(envFile, `QUICK_TOKENS=${keyA},${keyB}\n`, "utf8");
    const clientToken = "sk-aq-ledger-leak-token-1122334455";
    const cfg = loadConfigFromEnv(
      {
        HOST: "127.0.0.1",
        PORT: "0",
        GATEWAY_TOKEN: clientToken,
        QUICK_TOKENS: `${keyA},${keyB}`,
        DATA_DIR: tmpDir,
        INCOGNITO: "true",
        AUTO_ENSURE_CODING_AGENT: "false",
      },
      envFile,
    );
    const gw = createGatewayServer({ config: cfg });
    (gw.engine as unknown as { webSocketFactory: (url: string) => unknown }).webSocketFactory = () =>
      new WebSocket(`ws://127.0.0.1:${wsPort}`);

    const [slotA, slotB] = gw.keyPool.allManagedKeys();
    assert.ok(slotA && slotB);
    gw.keyPool.updateSlotMeta(slotA.slotId, { chatAgentId: "agent-A-00" });
    gw.keyPool.updateSlotMeta(slotB.slotId, { enabled: false, chatAgentId: "agent-B-00" });
    await new Promise<void>((r) => gw.server.listen({ host: "127.0.0.1", port: 0 }, r));
    const base = `http://127.0.0.1:${(gw.server.address() as { port: number }).port}`;

    const filler = "lorem ipsum dolor sit amet ".repeat(110);
    const history: Array<{ role: string; content: string }> = [];
    const send = async (question: string): Promise<void> => {
      history.push({ role: "user", content: `${question} ${filler}` });
      const res = await fetch(`${base}/v1/messages`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-api-key": clientToken,
          "anthropic-version": "2023-06-01",
          "x-session-id": "ledger-leak-conv-1",
        },
        body: JSON.stringify({ model: "quick-smart", max_tokens: 64, messages: history }),
      });
      assert.equal(res.status, 200);
      const json = (await res.json()) as { content?: Array<{ text?: string }> };
      history.push({ role: "assistant", content: json.content?.[0]?.text ?? "" });
    };

    try {
      // The gateway meets this conversation for the first time with a history already over the
      // compaction threshold (fresh ledger, restart, or a client that resumed an old chat). With an
      // empty ledger `deltaFor` has no stored turn to anchor on, so whatever text it is handed is
      // stored whole: that must be the client's original text, not the compacted one.
      history.push({ role: "user", content: `Q1-FIRST-FACT ${filler}` });
      history.push({ role: "assistant", content: "A1" });
      history.push({ role: "user", content: `Q2-SECOND-FACT ${filler}` });
      history.push({ role: "assistant", content: "A2" });

      // Move the conversation to slotB: the next turn is a cold replay of a long history, which is
      // exactly where compaction rewrites the outgoing transcript.
      gw.keyPool.updateSlotMeta(slotB.slotId, { enabled: true });
      gw.keyPool.updateSlotMeta(slotA.slotId, { enabled: false });
      await send("Q3-THIRD-FACT");
      await send("Q4-FOURTH-FACT");
    } finally {
      try {
        await gw.engine.disposeAll();
      } catch {
        // best effort
      }
      gw.server.closeAllConnections?.();
      await new Promise<void>((r) => gw.server.close(() => r()));
      for (const c of wss.clients) c.terminate();
      await new Promise<void>((r) => wss.close(() => r()));
      console.warn = origWarn;
      for (const [k, v] of savedEnv) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }

    try {
      assert.ok(compactionEvents > 0, "compaction must have run, otherwise this test proves nothing");
      const ledgerRaw = fs.readFileSync(path.join(tmpDir, "session-ledger.json"), "utf8");
      assert.ok(ledgerRaw.includes("Q1-FIRST-FACT"), "the ledger must still hold the first turn verbatim");
      assert.ok(
        !ledgerRaw.includes("[COMPACTED_HISTORY]"),
        "the ledger must never store the gateway's own compaction summary",
      );
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
