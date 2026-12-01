import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { loadConfigFromEnv } from "../src/core/config.js";
import { createGatewayServer } from "../src/server.js";

const CLIENT_TOKEN = "sk-aq-test-drain-token-9876543210";
const FINAL_TEXT = "DRAIN-FINAL-CHUNK";

async function withGateway(
  holdMs: number,
  fn: (ctx: { gw: ReturnType<typeof createGatewayServer>; base: string; started: Promise<void> }) => Promise<void>,
): Promise<void> {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "aq2a-drain-"));
  const cfg = loadConfigFromEnv({
    HOST: "127.0.0.1",
    PORT: "0",
    GATEWAY_TOKEN: CLIENT_TOKEN,
    QUICK_TOKENS: "ws1.example.com|tok_drain_1",
    GATEWAY_KEYS_FILE: path.join(tmpDir, "gateway-keys.json"),
    USAGE_LEDGER_FILE: path.join(tmpDir, "usage-ledger.json"),
    ADMIN_AUTH_FILE: path.join(tmpDir, "admin-auth.json"),
    ENV_FILE_PATH: path.join(tmpDir, ".env"),
    DATA_DIR: path.join(tmpDir, "data"),
    ENABLE_DASHBOARD: "false",
  });
  const gw = createGatewayServer({ config: cfg });
  let markStarted: () => void = () => { };
  const started = new Promise<void>((resolve) => {
    markStarted = resolve;
  });
  (gw.engine as unknown as { executeTurnWithPool: typeof gw.engine.executeTurnWithPool }).executeTurnWithPool =
    async function* (_turn, _pool, onExecMeta) {
      onExecMeta?.({ slotId: "mock-slot", maskedKey: "token:mock***", execMode: "incognito" });
      yield { type: "text", text: "first " };
      markStarted();
      await new Promise((r) => setTimeout(r, holdMs));
      yield { type: "text", text: FINAL_TEXT };
      yield { type: "done", stopReason: "stop" };
    };
  await new Promise<void>((r) => gw.server.listen({ host: "127.0.0.1", port: 0 }, r));
  const base = `http://127.0.0.1:${(gw.server.address() as { port: number }).port}`;
  try {
    await fn({ gw, base, started });
  } finally {
    try {
      await gw.close();
    } catch {
      // already closed by the test body
    }
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

function streamRequest(base: string): Promise<Response> {
  return fetch(`${base}/v1/messages`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-api-key": CLIENT_TOKEN,
      "anthropic-version": "2023-06-01",
    },
    body: JSON.stringify({
      model: "quick-balanced",
      max_tokens: 64,
      stream: true,
      messages: [{ role: "user", content: "drain me" }],
    }),
  });
}

describe("gateway graceful drain on close", () => {
  it("lets an in-flight streaming request finish when drainMs is large enough", async () => {
    await withGateway(400, async ({ gw, base, started }) => {
      const res = await streamRequest(base);
      assert.equal(res.status, 200);
      const bodyPromise = res.text();
      await started;
      assert.equal(gw.inflightCount(), 1, "the streaming request must be counted as in flight");

      await gw.close({ drainMs: 5_000 });

      const body = await bodyPromise;
      assert.ok(body.includes(FINAL_TEXT), "the stream must complete instead of being cut mid-flight");
      assert.ok(body.includes("message_stop"), "the stream must end with a proper terminator");
      assert.equal(gw.inflightCount(), 0);
    });
  });

  it("stops waiting after drainMs and cuts a request that is still running", async () => {
    await withGateway(5_000, async ({ gw, base, started }) => {
      const res = await streamRequest(base);
      assert.equal(res.status, 200);
      const bodyPromise = res.text().catch(() => "");
      await started;

      const t0 = Date.now();
      await gw.close({ drainMs: 200 });
      const elapsed = Date.now() - t0;

      assert.ok(elapsed < 3_000, `close must not wait for the slow request (took ${elapsed}ms)`);
      const body = await bodyPromise;
      assert.ok(!body.includes(FINAL_TEXT), "the late chunk must never arrive once the connection is cut");
    });
  });

  it("closes immediately when nothing is in flight", async () => {
    await withGateway(0, async ({ gw }) => {
      assert.equal(gw.inflightCount(), 0);
      const t0 = Date.now();
      await gw.close({ drainMs: 5_000 });
      assert.ok(Date.now() - t0 < 2_000, "an idle gateway must not sit out the drain window");
    });
  });
});
