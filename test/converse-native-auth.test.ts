import assert from "node:assert/strict";
import fs from "node:fs";
import type net from "node:net";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { loadConfigFromEnv } from "../src/core/config.js";
import { createGatewayServer } from "../src/server.js";
import { keepAliveFrame } from "../src/protocols/converse.js";
import type { ParsedProtocolTurn } from "../src/core/types.js";

const TOKEN = "sk-converse-native-test-0001";

/**
 * Bedrock's own credential conventions over HTTP, which decide whether a stock AWS client works at all:
 * - `@aws-sdk/client-bedrock-runtime` / boto3 signed with SigV4 send `Authorization: AWS4-HMAC-SHA256 Credential=<key>/...`
 *   and no `x-api-key`;
 * - `AWS_BEARER_TOKEN_BEDROCK` sends `Authorization: Bearer <token>`;
 * - neither client sends `x-api-key`, so that header alone is not "native support".
 *
 * A SigV4 credential is the access key ID: the gateway matches it against its own key ring. The signature
 * itself is deliberately not verified (the gateway holds no AWS signing authority to check it against), so
 * the assertion below is that a well-formed signed request authenticates and reaches the model layer.
 */
const sigV4Header = (accessKeyId: string): string =>
  `AWS4-HMAC-SHA256 Credential=${accessKeyId}/20261209/us-east-1/bedrock/aws4_request, ` +
  "SignedHeaders=content-type;host;x-amz-date, Signature=deadbeefdeadbeefdeadbeefdeadbeefdeadbeef";

describe("Converse native-client auth over HTTP (server.ts, stubbed upstream)", () => {
  it("accepts SigV4-signed and Bearer Bedrock credentials, rejects bad keys as AccessDeniedException", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "q2a-converse-native-"));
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
    const seenTurns: ParsedProtocolTurn[] = [];
    (gw.engine as unknown as { executeTurnWithPool: typeof gw.engine.executeTurnWithPool }).executeTurnWithPool =
      async function* (turn, _pool, onExecMeta) {
        seenTurns.push(turn);
        onExecMeta?.({ slotId: "mock-slot", maskedKey: "token:mock***", execMode: "incognito" });
        yield { type: "text", text: "pong" };
        yield { type: "done", stopReason: "stop" };
      };

    await new Promise<void>((resolve) => gw.server.listen(0, "127.0.0.1", resolve));
    const base = `http://127.0.0.1:${(gw.server.address() as net.AddressInfo).port}`;
    const body = {
      messages: [{ role: "user", content: [{ text: "ping" }] }],
      inferenceConfig: { maxTokens: 64 },
    };
    const post = (headers: Record<string, string>, route = "/model/claude-sonnet-5-5-max/converse") =>
      fetch(`${base}${route}`, { method: "POST", headers, body: JSON.stringify(body) });

    try {
      // 1. SigV4, the way @aws-sdk/client-bedrock-runtime signs: no x-api-key at all.
      const signed = await post({
        Authorization: sigV4Header(TOKEN),
        "Content-Type": "application/json",
        "X-Amz-Date": "20261209T000000Z",
      });
      assert.equal(signed.status, 200, "a SigV4-signed Bedrock request must authenticate");
      const signedJson = (await signed.json()) as { stopReason: string };
      assert.equal(signedJson.stopReason, "end_turn");

      // 2. AWS_BEARER_TOKEN_BEDROCK.
      const bearer = await post({ Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" });
      assert.equal(bearer.status, 200, "AWS_BEARER_TOKEN_BEDROCK must authenticate");

      // 3. x-api-key still works for curl-style clients.
      const apiKey = await post({ "x-api-key": TOKEN, "Content-Type": "application/json" });
      assert.equal(apiKey.status, 200, "x-api-key stays supported");

      // 4. A signed request with an unknown access key fails in Bedrock's vocabulary, not OpenAI's.
      const badKey = await post({
        Authorization: sigV4Header("not-a-real-gateway-key"),
        "Content-Type": "application/json",
      });
      assert.equal(badKey.status, 401);
      assert.equal(badKey.headers.get("x-amzn-errortype"), "AccessDeniedException");
      const badJson = (await badKey.json()) as { message?: string; error?: unknown };
      assert.equal(typeof badJson.message, "string", "Bedrock error body is {message}");
      assert.equal(badJson.error, undefined, "must not fall back to the OpenAI error shape");

      // 5. A malformed SigV4 header (no Credential) must not authenticate.
      const malformed = await post({ Authorization: "AWS4-HMAC-SHA256 SignedHeaders=host", "Content-Type": "application/json" });
      assert.equal(malformed.status, 401);
    } finally {
      await gw.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("sends a binary keepalive event a Bedrock client can parse and skip", () => {
    const frame = keepAliveFrame();
    // Prelude: total length + headers length + prelude CRC, then headers, payload, message CRC.
    assert.equal(frame.readUInt32BE(0), frame.length, "declared total length matches the frame");
    const headersLen = frame.readUInt32BE(4);
    assert.ok(headersLen > 0 && 12 + headersLen + 4 <= frame.length, "headers length is in range");
    const headers = frame.subarray(12, 12 + headersLen).toString("latin1");
    assert.ok(headers.includes(":event-type"), "carries :event-type");
    assert.ok(headers.includes("gatewayKeepalive"), "named so clients can recognise and ignore it");
    assert.ok(headers.includes(":message-type"), "carries :message-type");
    // Payload sits between the headers and the trailing 4-byte message CRC.
    const payloadEnd = frame.length - 4;
    assert.equal(frame.subarray(12 + headersLen, payloadEnd).toString("utf8"), "{}", "empty JSON payload");
  });
});
