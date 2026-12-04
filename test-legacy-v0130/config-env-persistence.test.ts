import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import {
  buildUpdatedPoolEnvContent,
  loadConfigFromEnv,
  persistEnvKeys,
  readDotEnvRaw,
} from "../src/core/config.js";
import { GatewayError } from "../src/core/types.js";
import { AdminAuthManager } from "../src/web/admin-auth.js";
import { tryHandleWebAdminRoute } from "../src/web/admin-routes.js";
import type { WebAdminContext } from "../src/web/admin-routes.js";

const tmpDirs: string[] = [];
afterEach(() => {
  for (const dir of tmpDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "env-persistence-test-"));
  tmpDirs.push(dir);
  return dir;
}

describe("environment key persistence", () => {
  it("normalizes duplicate managed keys instead of preserving ambiguous definitions", () => {
    const content = "QUICK_TOKENS=first\nQUICK_TOKENS=second\nOTHER=keep\n";
    const state = {
      activeKeys: ["current"], disabledKeys: [], keyLabels: {}, keyChatAgentIds: {},
      keyAddedAt: {}, keyAutoDisabled: {}, lbStrategy: "quota-aware" as const,
      autoDisableExhaustedKeys: true, incognitoMode: true, autoEnsureCodingAgent: true,
      customAgentPrompt: "",
    };
    const updated = buildUpdatedPoolEnvContent(content, state);
    assert.equal(updated.match(/^QUICK_TOKENS=/gm)?.length, 1);
    assert.match(updated, /^QUICK_TOKENS=current$/m);
    assert.match(updated, /^OTHER=keep$/m);
    assert.equal(buildUpdatedPoolEnvContent(updated, state), updated, "second write must be idempotent");
  });

  it("persistEnvKeys replaces duplicate keys with a single current definition", () => {
    const dir = tempDir();
    const envPath = path.join(dir, ".env");
    fs.writeFileSync(envPath, "AUX_MODEL_ID=old\nAUX_MODEL_ID=older\n");
    assert.equal(persistEnvKeys(envPath, { AUX_MODEL_ID: "new" }), true);
    const content = fs.readFileSync(envPath, "utf8");
    assert.equal(content.match(/^AUX_MODEL_ID=/gm)?.length, 1);
    assert.match(content, /^AUX_MODEL_ID=new$/m);
    assert.equal(readDotEnvRaw(envPath).values.AUX_MODEL_ID, "new", "loader must read back the value just written");
  });
});

describe("admin settings persistence failure is not reported as success", () => {
  it("returns HTTP 500 when a feature setting cannot be saved", async () => {
    const dir = tempDir();
    const envPath = path.join(dir, ".env");
    // Missing .env makes persistEnvKeys return false without touching production configuration.
    const config = loadConfigFromEnv({});
    config.envFilePath = envPath;
    const adminAuth = new AdminAuthManager({ adminPassword: "test-only-password", dataDir: dir, envFilePath: envPath });
    const token = adminAuth.verifyPasswordAndIssueSession("test-only-password").token;
    let responseStatus = 0;
    let responseBody = "";
    const req = Object.assign(new http.IncomingMessage(new net.Socket()), {
      method: "POST",
      url: "/v1/admin/settings",
      headers: { authorization: `Bearer ${token}` },
    });
    const res = {
      statusCode: 0,
      setHeader() {},
      end(chunk?: string) { responseBody += chunk || ""; },
      getHeader() { return undefined; },
      removeHeader() {},
      on() { return this; },
      once() { return this; },
      emit() { return false; },
      write() { return true; },
    } as unknown as http.ServerResponse;
    Object.defineProperty(res, "statusCode", {
      get: () => responseStatus,
      set: (value: number) => { responseStatus = value; },
    });
    const keyPool = {
      getSettings: () => ({}),
      updateSettings() {},
    };
    const ctx = {
      config,
      adminAuth,
      keyPool,
      readJsonBody: async () => ({ outpostLocalToolsEnabled: true }),
      extractClientCredential: (request: http.IncomingMessage) => String(request.headers.authorization || "").replace(/^Bearer\s+/i, ""),
      sendJson: (_res: http.ServerResponse, status: number, payload: unknown) => {
        responseStatus = status;
        responseBody = JSON.stringify(payload);
      },
    } as unknown as WebAdminContext;

    let error: unknown;
    try {
      await tryHandleWebAdminRoute(req, res, "/v1/admin/settings", new AbortController().signal, ctx);
    } catch (err) {
      error = err;
    }
    assert.ok(error instanceof GatewayError, "the route must surface the failed write");
    assert.equal((error as GatewayError).status, 500);
    assert.match((error as GatewayError).message, /could not be saved/);
    assert.equal(responseStatus, 0, "must not send a success response");
  });
});

describe("outpost local tool round budget", () => {
  it("defaults to 12 rounds and accepts the documented range", () => {
    // Raised from 3 after measuring real work: a plain "review this project for security issues"
    // asked for 8, 12 and 13 tool calls in a single round, so a 3-round default cut the
    // investigation off mid-way and told the user to continue manually.
    assert.equal(loadConfigFromEnv({}).outpostLocalToolMaxRounds, 12, "unset must default to 12");
    assert.equal(loadConfigFromEnv({ OUTPOST_LOCAL_TOOL_MAX_ROUNDS: "1" }).outpostLocalToolMaxRounds, 1);
    assert.equal(loadConfigFromEnv({ OUTPOST_LOCAL_TOOL_MAX_ROUNDS: "6" }).outpostLocalToolMaxRounds, 6);
    assert.equal(
      loadConfigFromEnv({ OUTPOST_LOCAL_TOOL_MAX_ROUNDS: "32" }).outpostLocalToolMaxRounds,
      32,
      "32 is the documented ceiling",
    );
  });

  it("rejects garbage and out-of-range values instead of silently clamping", () => {
    // 0 used to be the dangerous case: treating it as "unlimited" removes the only brake on the loop.
    for (const raw of ["0", "-1", "33", "999", "abc", "3.5", "  ", "2abc"]) {
      assert.equal(
        loadConfigFromEnv({ OUTPOST_LOCAL_TOOL_MAX_ROUNDS: raw }).outpostLocalToolMaxRounds,
        12,
        `"${raw}" must fall back to 12, never become unlimited or a surprising clamp`,
      );
    }
  });

  it("writes the round budget into pool-state .env content when present", () => {
    const content = buildUpdatedPoolEnvContent("OTHER=1\n", {
      activeKeys: [], disabledKeys: [], keyLabels: {}, keyChatAgentIds: {},
      keyAddedAt: {}, keyAutoDisabled: {}, lbStrategy: "quota-aware" as const,
      autoDisableExhaustedKeys: true, outpostLocalToolMaxRounds: 5,
    });
    assert.match(content, /^OUTPOST_LOCAL_TOOL_MAX_ROUNDS=5$/m);
    assert.match(content, /^OTHER=1$/m, "unrelated keys must survive");
  });

  it("admin rejects an out-of-range round budget with 400 and keeps the current value", async () => {
    const dir = tempDir();
    const envPath = path.join(dir, ".env");
    fs.writeFileSync(envPath, "OTHER=1\n");
    const config = loadConfigFromEnv({});
    config.envFilePath = envPath;
    const adminAuth = new AdminAuthManager({ adminPassword: "test-only-password", dataDir: dir, envFilePath: envPath });
    const token = adminAuth.verifyPasswordAndIssueSession("test-only-password").token;
    let responseStatus = 0;
    const req = Object.assign(new http.IncomingMessage(new net.Socket()), {
      method: "POST",
      url: "/v1/admin/settings",
      headers: { authorization: `Bearer ${token}` },
    });
    const res = {
      statusCode: 0, setHeader() {}, end() {}, getHeader() { return undefined; },
      removeHeader() {}, on() { return this; }, once() { return this; },
      emit() { return false; }, write() { return true; },
    } as unknown as http.ServerResponse;
    Object.defineProperty(res, "statusCode", {
      get: () => responseStatus,
      set: (value: number) => { responseStatus = value; },
    });
    const ctx = {
      config,
      adminAuth,
      keyPool: { getSettings: () => ({}), updateSettings() {} },
      readJsonBody: async () => ({ outpostLocalToolMaxRounds: 99 }),
      extractClientCredential: (request: http.IncomingMessage) =>
        String(request.headers.authorization || "").replace(/^Bearer\s+/i, ""),
      sendJson: (_res: http.ServerResponse, status: number) => { responseStatus = status; },
    } as unknown as WebAdminContext;

    let error: unknown;
    try {
      await tryHandleWebAdminRoute(req, res, "/v1/admin/settings", new AbortController().signal, ctx);
    } catch (err) {
      error = err;
    }
    assert.ok(error instanceof GatewayError, "an invalid budget must not be accepted");
    assert.equal((error as GatewayError).status, 400);
    assert.equal(config.outpostLocalToolMaxRounds, 12, "the rejected value must not be applied");
  });
});
