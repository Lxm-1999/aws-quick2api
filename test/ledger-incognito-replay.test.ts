import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import { WebSocketServer, default as WsClient, type WebSocket } from "ws";
import { QuickExecutionEngine } from "../src/core/engine.js";
import { UpstreamKeyPool } from "../src/core/key-pool.js";
import { loadConfigFromEnv } from "../src/core/config.js";
import { SessionLedger } from "../src/core/session-ledger.js";
import { UsageTracker } from "../src/services/usage-tracker.js";
import { serializeOAuthCredential } from "../src/aws-quick/oauth-client.js";
import { encodeEventStream } from "../src/aws-quick/event-stream-cbor.js";
import { parseAnthropicMessagesRequest } from "../src/protocols/anthropic.js";

const FACT = "D:\\proj\\alpha";
const SESSION_HEADERS = { "x-session-id": "sess_ledger_p0_0001" };

const tmpDirs: string[] = [];
function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ledger-incognito-replay-"));
  tmpDirs.push(dir);
  return dir;
}
after(() => {
  for (const dir of tmpDirs) fs.rmSync(dir, { recursive: true, force: true });
});

/**
 * Fake AWS Quick upstream with NO memory of its own (incognito: every thread is new to it).
 * It can only answer the project path if the gateway put it into the prompt it received.
 */
async function startFakeUpstream(): Promise<{ port: number; prompts: string[]; threads: string[]; close: () => Promise<void> }> {
  const prompts: string[] = [];
  const threads: string[] = [];
  // A real upstream thread remembers its own earlier messages (warm incremental relies on that);
  // a NEW thread starts empty, which is exactly the incognito cold-replay case under test.
  const threadMemory = new Map<string, string>();
  const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await new Promise<void>((resolve) => wss.once("listening", () => resolve()));
  const addr = wss.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  const sendCloud = (ws: WebSocket, inner: Record<string, unknown>) => {
    const esPayload = new TextEncoder().encode(
      JSON.stringify({ payload: Buffer.from(JSON.stringify(inner), "utf8").toString("base64") }),
    );
    ws.send(encodeEventStream({ ":event-type": "rawOutputEvent", ":message-type": "event" }, esPayload));
  };
  wss.on("connection", (ws) => {
    ws.on("message", (raw) => {
      const outer = JSON.parse(raw.toString("utf8")) as { payload?: { payload?: string } };
      const inner = JSON.parse(Buffer.from(outer.payload?.payload || "", "base64").toString("utf8")) as {
        type: string;
        payload?: Record<string, unknown>;
      };
      if (inner.type === "session_connect") {
        sendCloud(ws, { type: "session_established", workingSessionId: "ws-ledger-p0" });
        sendCloud(ws, { type: "connected", payload: { user: { email: "ledger-p0@example.com" } }, _transport: { version: 1, sequence: "1" } });
        return;
      }
      if (inner.type !== "user_message") return;
      const text = String(inner.payload?.text ?? "");
      prompts.push(text);
      const tid = String(inner.payload?.thread_id || "t-ledger");
      threads.push(tid);
      const memory = `${threadMemory.get(tid) ?? ""}\n${text}`;
      threadMemory.set(tid, memory);
      const reply = /What is my project path\?/.test(text)
        ? memory.includes(FACT)
          ? `Your project path is ${FACT}.`
          : "I don't have a project path for you."
        : "noted";
      sendCloud(ws, { type: "text_delta", thread_id: tid, payload: { delta: reply }, _transport: { sequence: "2" } });
      sendCloud(ws, {
        type: "turn_usage",
        thread_id: tid,
        payload: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
        _transport: { sequence: "3" },
      });
      sendCloud(ws, { type: "message_complete", thread_id: tid, payload: { text: reply }, _transport: { sequence: "4" } });
    });
  });
  return { port, prompts, threads, close: () => new Promise<void>((resolve) => wss.close(() => resolve())) };
}

function buildEngine(port: number, ledger: SessionLedger) {
  const oauthKey = serializeOAuthCredential({
    region: "us-east-1",
    issuerUrl: "https://view.awsapps.com/start",
    wsHost: "qbs-cell-ledger.dp.appintegrations.us-east-1.prod.plato.ai.aws.dev",
    clientId: "cid_ledger_p0",
    clientSecret: "secret_ledger_p0",
    refreshToken: "aor_ledger_v1",
    accessToken: "aoa_ledger_valid",
    expiresAt: Date.now() + 3_600_000,
  });
  const cfg = loadConfigFromEnv({ QUICK_TOKENS: oauthKey, AUTO_ENSURE_CODING_AGENT: "false", INCOGNITO: "true" });
  const pool = new UpstreamKeyPool(cfg);
  const engine = new QuickExecutionEngine({
    config: cfg,
    usageTracker: new UsageTracker(),
    webSocketFactory: () => new WsClient(`ws://127.0.0.1:${port}`),
    ledger,
  });
  return { engine, pool };
}

async function runTurn(engine: QuickExecutionEngine, pool: UpstreamKeyPool, content: string): Promise<string> {
  const turn = parseAnthropicMessagesRequest(
    { model: "quick-balanced", max_tokens: 128, messages: [{ role: "user", content }] },
    SESSION_HEADERS,
  );
  let out = "";
  for await (const ev of engine.executeTurnWithPool(turn, pool)) {
    if (ev.type === "text") out += ev.text;
  }
  return out;
}

describe("session ledger: INCOGNITO client that sends only its last message", () => {
  it("P0: restores the planted fact when turn 2 carries only the new question on the same session", async () => {
    const upstream = await startFakeUpstream();
    const ledger = new SessionLedger({ dataDir: tempDir(), flushDelayMs: 0 });
    const { engine, pool } = buildEngine(upstream.port, ledger);
    try {
      const first = await runTurn(engine, pool, `My project path is ${FACT}. Just say noted.`);
      assert.equal(first, "noted");

      const second = await runTurn(engine, pool, "What is my project path?");
      assert.equal(upstream.prompts.length, 2);
      assert.ok(upstream.prompts[1]!.includes(FACT), `turn 2 upstream prompt lost history: ${upstream.prompts[1]}`);
      assert.ok(second.includes(FACT), `answer must contain the planted fact, got: ${second}`);
      // The live question must stay last and keep its own role marker (not glued onto the last answer).
      assert.match(upstream.prompts[1]!, /\[USER\]:\s*What is my project path\?\s*$/);
    } finally {
      await engine.disposeAll();
      await upstream.close();
    }
  });

  it("P1: still restores the fact after the gateway restarts (ledger reloaded from disk)", async () => {
    const dir = tempDir();
    const upstream = await startFakeUpstream();
    try {
      const a = buildEngine(upstream.port, new SessionLedger({ dataDir: dir }));
      try {
        assert.equal(await runTurn(a.engine, a.pool, `My project path is ${FACT}. Just say noted.`), "noted");
      } finally {
        await a.engine.disposeAll(); // must flush the debounced write
      }

      const b = buildEngine(upstream.port, new SessionLedger({ dataDir: dir }));
      try {
        const answer = await runTurn(b.engine, b.pool, "What is my project path?");
        assert.ok(answer.includes(FACT), `fact lost across restart, got: ${answer}`);
      } finally {
        await b.engine.disposeAll();
      }
    } finally {
      await upstream.close();
    }
  });

  it("does not duplicate history when the client resends its full transcript", async () => {
    const upstream = await startFakeUpstream();
    const ledger = new SessionLedger({ dataDir: tempDir(), flushDelayMs: 0 });
    const { engine, pool } = buildEngine(upstream.port, ledger);
    try {
      await runTurn(engine, pool, `My project path is ${FACT}. Just say noted.`);
      const turn = parseAnthropicMessagesRequest(
        {
          model: "quick-balanced",
          max_tokens: 128,
          messages: [
            { role: "user", content: `My project path is ${FACT}. Just say noted.` },
            { role: "assistant", content: "noted" },
            { role: "user", content: "What is my project path?" },
          ],
        },
        SESSION_HEADERS,
      );
      let out = "";
      for await (const ev of engine.executeTurnWithPool(turn, pool)) if (ev.type === "text") out += ev.text;
      console.log(JSON.stringify({ diag: "full_history_case", threads: upstream.threads, prompts: upstream.prompts }));
      assert.ok(out.includes(FACT), `answer lost the fact, got: ${out}`);
      const last = upstream.prompts[upstream.prompts.length - 1]!;
      assert.ok((last.match(/My project path is/g) ?? []).length <= 1, `planted turn replayed twice: ${last}`);
      // Ledger records each turn exactly once: user, assistant, user, assistant (deltaFor must not re-store history).
      const stored = ledger.turns(turn.conversationKey!).map((t) => `${t.role}:${t.text}`);
      assert.deepEqual(stored, [
        `user:My project path is ${FACT}. Just say noted.`,
        "assistant:noted",
        "user:What is my project path?",
        `assistant:Your project path is ${FACT}.`,
      ]);
    } finally {
      await engine.disposeAll();
      await upstream.close();
    }
  });
});
