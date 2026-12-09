import assert from "node:assert/strict";
import fs from "node:fs";
import type net from "node:net";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { loadConfigFromEnv } from "../src/core/config.js";
import { createGatewayServer } from "../src/server.js";

const TOKEN = "sk-converse-route-test-0001";

describe("Converse HTTP route wiring (server.ts)", () => {
  it("serves /model/{id}/converse[-stream] with Bedrock-style auth, validation and not-found errors", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "q2a-converse-route-"));
    const cfg = loadConfigFromEnv({
      HOST: "127.0.0.1",
      PORT: "0",
      DATA_DIR: tmpDir,
      GATEWAY_TOKEN: TOKEN,
      QUICK_TOKENS: "cell.example.com|aoa-test-token-1",
      AUTO_ENSURE_CODING_AGENT: "false",
      ENABLE_STANDBY_WS_POOL: "false",
    });
    const gw = createGatewayServer({ config: cfg });
    await new Promise<void>((resolve) => gw.server.listen(0, "127.0.0.1", resolve));
    const base = `http://127.0.0.1:${(gw.server.address() as net.AddressInfo).port}`;
    const auth = { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" };
    const okBody = { messages: [{ role: "user", content: [{ text: "hi" }] }] };

    try {
      for (const route of [
        "/model/claude-sonnet-5-5-max/converse",
        "/model/us.anthropic.claude-opus-5-5-high-v1%3A0/converse-stream",
        "/v1/model/claude-sonnet-5-5-max/converse",
      ]) {
        // Unauthenticated -> Bedrock AccessDeniedException, JSON {message}.
        const noAuth = await fetch(`${base}${route}`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(okBody),
        });
        assert.equal(noAuth.status, 401, `${route}: unauthenticated`);
        assert.equal(noAuth.headers.get("x-amzn-errortype"), "AccessDeniedException", route);
        const noAuthJson = (await noAuth.json()) as { message?: string; error?: unknown };
        assert.equal(typeof noAuthJson.message, "string", `${route}: Bedrock error body is {message}`);
        assert.equal(noAuthJson.error, undefined, `${route}: must not be OpenAI-shaped`);

        // Authenticated but malformed -> ValidationException (proves the route is matched and parsed as Converse).
        const bad = await fetch(`${base}${route}`, {
          method: "POST",
          headers: auth,
          body: JSON.stringify({ messages: [] }),
        });
        assert.equal(bad.status, 400, `${route}: malformed body`);
        assert.equal(bad.headers.get("x-amzn-errortype"), "ValidationException", route);

        // Converse-specific validation (inferenceConfig.maxTokens range) reaches the Converse parser.
        const badMax = await fetch(`${base}${route}`, {
          method: "POST",
          headers: auth,
          body: JSON.stringify({ ...okBody, inferenceConfig: { maxTokens: 0 } }),
        });
        assert.equal(badMax.status, 400);
        assert.match(((await badMax.json()) as { message: string }).message, /maxTokens/);
      }

      // Unknown model -> ResourceNotFoundException.
      const unknown = await fetch(`${base}/model/no-such-model-xyz/converse`, {
        method: "POST",
        headers: auth,
        body: JSON.stringify(okBody),
      });
      assert.equal(unknown.status, 404);
      assert.equal(unknown.headers.get("x-amzn-errortype"), "ResourceNotFoundException");

      // `/invoke` is a real Bedrock action too (InvokeModel), so it must be claimed — with a
      // Converse-shaped error when its own body is malformed, never a bare OpenAI 404.
      const invoke = await fetch(`${base}/model/claude-sonnet-5-5-max/invoke`, {
        method: "POST",
        headers: auth,
        body: JSON.stringify({ messages: [] }),
      });
      assert.equal(invoke.status, 400, "invoke is served, so a malformed body is a validation error");
      assert.equal(invoke.headers.get("x-amzn-errortype"), "ValidationException");

      // An action Bedrock does not define under /model/ stays a plain 404 with no Bedrock error type.
      const notAnAction = await fetch(`${base}/model/claude-sonnet-5-5-max/not-an-action`, {
        method: "POST",
        headers: auth,
        body: JSON.stringify(okBody),
      });
      assert.equal(notAnAction.status, 404);
      assert.equal(notAnAction.headers.get("x-amzn-errortype"), null);
    } finally {
      await gw.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
