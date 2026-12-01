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
      clientId: `cid-ledger-${suffix}`,
      clientSecret: `csec-ledger-${suffix}`,
      refreshToken: `rtok-ledger-${suffix}`,
      accessToken: `atok-ledger-${suffix}`,
      expiresAt: Date.now() + 3_600_000,
    }),
    "utf8",
  ).toString("base64url");

describe("ledger restores trimmed history after an account switch", () => {
  it("re-adds the oldest round the client dropped when the conversation lands on another account", async () => {
    const frames: Array<Record<string, unknown>> = [];
    const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    await new Promise<void>((r) => wss.once("listening", r));
    const wsPort = (wss.address() as { port: number }).port;
    let replySeq = 0;
    wss.on("connection", (sock) => {
      sock.send(encodeOut({ type: "session_established", payload: { session_id: "s-ledger" } }));
      sock.on("message", (raw) => {
        const f = decodeIn(Buffer.from(raw as Buffer));
        if (!f) return;
        const t = String(f.type || "");
        if (t === "session_connect") {
          sock.send(encodeOut({ type: "session_established", payload: { session_id: "s-ledger" } }));
        } else if (t === "get_chat_agents") {
          sock.send(encodeOut({ type: "chat_agents_updated", payload: { agents: [] } }));
        } else if (t === "user_message") {
          frames.push((f.payload || {}) as Record<string, unknown>);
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

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "aq2a-ledger-cold-"));
    const keyA = mkOAuth("a");
    const keyB = mkOAuth("b");
    const envFile = path.join(tmpDir, ".env");
    fs.writeFileSync(envFile, `QUICK_TOKENS=${keyA},${keyB}\n`, "utf8");
    const clientToken = "sk-aq-ledger-cold-token-1122334455";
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

    const history: Array<{ role: string; content: string }> = [];
    const send = async (question: string, pick: (h: typeof history) => typeof history) => {
      history.push({ role: "user", content: question });
      const before = frames.length;
      const res = await fetch(`${base}/v1/messages`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-api-key": clientToken,
          "anthropic-version": "2023-06-01",
          "x-session-id": "ledger-cold-conv-1",
        },
        body: JSON.stringify({ model: "quick-smart", max_tokens: 64, messages: pick(history) }),
      });
      assert.equal(res.status, 200);
      const json = (await res.json()) as { content?: Array<{ text?: string }> };
      history.push({ role: "assistant", content: json.content?.[0]?.text ?? "" });
      return frames.slice(before);
    };

    try {
      const all = (h: typeof history) => h;
      await send("QT1-ALPHA-1111 remember codeword ALPHA-1111", all);
      await send("QT2-BRAVO-2222 second fact BRAVO-2222", all);

      // Move the conversation to slotB, then let the client drop its OLDEST round.
      gw.keyPool.updateSlotMeta(slotB.slotId, { enabled: true });
      gw.keyPool.updateSlotMeta(slotA.slotId, { enabled: false });
      const sent = await send("QT3-what was my first codeword", (h) => [h[2]!, h[3]!, h[h.length - 1]!]);

      assert.ok(sent.length >= 1, "turn 3 must reach the upstream");
      assert.equal(sent[0]!.chat_agent_id, "agent-B-00", "turn 3 must have moved to slotB");
      const text = sent.map((p) => String(p.text || "")).join("");
      for (const needle of ["QT1-ALPHA-1111", "QT2-BRAVO-2222", "QT3-what was my first codeword"]) {
        assert.equal(text.split(needle).length - 1, 1, `${needle} must reach the new account exactly once`);
      }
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
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
