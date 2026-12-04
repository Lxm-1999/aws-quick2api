import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { loadConfigFromEnv } from "../src/core/config.js";
import { GatewayError } from "../src/core/types.js";
import { ClientGatewayKeyManager } from "../src/services/client-keys.js";
import { AdminAuthManager } from "../src/web/admin-auth.js";
import { tryHandleWebAdminRoute, type WebAdminContext } from "../src/web/admin-routes.js";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "admin-security-round3-"));
  dirs.push(dir);
  return dir;
}

async function callRoute(
  config: ReturnType<typeof loadConfigFromEnv>,
  route: string,
  body: unknown,
  ctxOverride: Record<string, unknown> = {},
): Promise<{ status: number; payload: any }> {
  const dir = tempDir();
  const adminAuth = new AdminAuthManager({ adminPassword: "test-only-password", dataDir: dir, envFilePath: path.join(dir, ".env") });
  const token = adminAuth.verifyPasswordAndIssueSession("test-only-password").token;
  const req = Object.assign(new http.IncomingMessage(new net.Socket()), {
    method: "POST", url: route, headers: { authorization: `Bearer ${token}` },
  });
  let status = 0;
  let payload: any;
  const ctx = {
    config,
    adminAuth,
    keyPool: { getSettings: () => ({}), updateSettings() {}, invalidateWarmSessionsAll() {} },
    extractClientCredential: (request: http.IncomingMessage) => String(request.headers.authorization || "").replace(/^Bearer\s+/i, ""),
    readJsonBody: async () => body,
    sendJson: (_res: http.ServerResponse, code: number, data: unknown) => { status = code; payload = data; },
    ...ctxOverride,
  } as unknown as WebAdminContext;
  try {
    await tryHandleWebAdminRoute(req, {} as http.ServerResponse, route, new AbortController().signal, ctx);
  } catch (err) {
    if (!(err instanceof GatewayError)) throw err;
    status = err.status;
    payload = { code: err.code, message: err.message };
  }
  return { status, payload };
}

describe("admin security regressions", () => {
  it("zero is an enforced quota, and malformed limits are rejected", () => {
    const manager = new ClientGatewayKeyManager({ gatewayTokens: new Set() });
    const zero = manager.createKey({ name: "zero", maxRequests: 0, maxConcurrent: 0, perIpMaxConcurrent: 0 });
    assert.equal(zero.view.maxRequests, 0);
    assert.throws(() => manager.tryReserveRequest(zero.view.id), /maximum request limit/);
    for (const value of [-1, "5abc", true, 1e309]) {
      assert.throws(() => manager.createKey({ name: "bad", maxRequests: value }), /non-negative safe integers/);
    }
  });

  it("outpost admin routes honor the local-tool switches", async () => {
    const config = loadConfigFromEnv({ OUTPOST_LOCAL_TOOLS_ENABLED: "false", OUTPOST_LOCAL_TOOLS_EXECUTE: "false" });
    const listed = await callRoute(config, "/v1/admin/outpost/local-tools", {});
    assert.equal(listed.status, 403);
    assert.equal(listed.payload.code, "outpost_tools_disabled");
  });

  it("an aux test on a different origin never forwards the saved key", async () => {
    const config = loadConfigFromEnv({
      AUX_MODEL_BASE_URL: "https://configured.example/v1",
      AUX_MODEL_API_KEY: "saved-test-only-key",
    });
    const originalFetch = globalThis.fetch;
    let seenAuth = "";
    globalThis.fetch = (async (_url: unknown, init: RequestInit) => {
      seenAuth = String(new Headers(init.headers).get("authorization") || "");
      return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
    }) as typeof fetch;
    try {
      const result = await callRoute(config, "/v1/admin/settings/aux-model/test", {
        auxModelBaseUrl: "https://other.example/v1",
        auxModelProtocol: "openai-chat",
      });
      assert.equal(seenAuth, "Bearer none");
      assert.equal(result.status, 200);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});
