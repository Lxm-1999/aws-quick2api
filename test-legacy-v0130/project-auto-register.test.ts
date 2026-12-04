import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { loadConfigFromEnv } from "../src/core/config.js";
import { deriveProjectIdFromPath } from "../src/core/project-scope.js";
import { createGatewayServer } from "../src/server.js";

const CLIENT_TOKEN = "sk-aq-test-autoproj-token-13579";
const BS = String.fromCharCode(92);

async function withGateway(projectDir: string, fn: (base: string, envFile: string) => Promise<void>): Promise<void> {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "aq2a-autoproj-"));
  const envFile = path.join(tmpDir, ".env");
  fs.writeFileSync(envFile, "WORKSPACE_SYNC_ROOTS_JSON=[]\n");
  const previous = process.env.WORKSPACE_SYNC_ROOTS_JSON;
  process.env.WORKSPACE_SYNC_ROOTS_JSON = "[]";
  const cfg = loadConfigFromEnv({
    HOST: "127.0.0.1",
    PORT: "0",
    GATEWAY_TOKEN: CLIENT_TOKEN,
    QUICK_TOKENS: "ws1.example.com|tok_autoproj_1",
    GATEWAY_KEYS_FILE: path.join(tmpDir, "gateway-keys.json"),
    USAGE_LEDGER_FILE: path.join(tmpDir, "usage-ledger.json"),
    ADMIN_AUTH_FILE: path.join(tmpDir, "admin-auth.json"),
    DATA_DIR: path.join(tmpDir, "data"),
    ENABLE_DASHBOARD: "false",
  }, envFile);
  const gw = createGatewayServer({ config: cfg });
  (gw.engine as unknown as { executeTurnWithPool: typeof gw.engine.executeTurnWithPool }).executeTurnWithPool =
    async function* () {
      yield { type: "text", text: "ok" };
      yield { type: "done", stopReason: "stop" };
    };
  await new Promise<void>((r) => gw.server.listen({ host: "127.0.0.1", port: 0 }, r));
  const base = `http://127.0.0.1:${(gw.server.address() as { port: number }).port}`;
  try {
    await fn(base, envFile);
  } finally {
    await gw.close();
    if (previous === undefined) delete process.env.WORKSPACE_SYNC_ROOTS_JSON;
    else process.env.WORKSPACE_SYNC_ROOTS_JSON = previous;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

function turnRequest(base: string, system: string): Promise<Response> {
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
      system,
      messages: [{ role: "user", content: "hello" }],
    }),
  });
}

async function readBody(res: Response): Promise<void> {
  assert.equal(res.status, 200, await res.text());
}

describe("automatic project registration from a real turn's cwd", () => {
  it("registers the cwd from the system prompt and persists it to the env file", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aq2a-autoproj-real-"));
    try {
      await withGateway(dir, async (base, envFile) => {
        await readBody(await turnRequest(base, `Environment\nWorking directory: ${dir}\nRules: ...`));
        const roots = JSON.parse(process.env.WORKSPACE_SYNC_ROOTS_JSON || "[]");
        assert.equal(roots.length, 1, "the discovered cwd must be registered");
        assert.equal(roots[0].absPath, dir);
        assert.equal(deriveProjectIdFromPath(roots[0].absPath), deriveProjectIdFromPath(dir));
        const persisted = fs.readFileSync(envFile, "utf8");
        assert.ok(persisted.includes(`WORKSPACE_SYNC_ROOTS_JSON=${JSON.stringify(roots)}`), "must survive a restart");
        // A second turn must not duplicate the entry.
        await readBody(await turnRequest(base, `Working directory: ${dir}`));
        assert.equal(JSON.parse(process.env.WORKSPACE_SYNC_ROOTS_JSON || "[]").length, 1);
      });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("never registers a drive root or a relative cwd", async () => {
    await withGateway(os.tmpdir(), async (base) => {
      await readBody(await turnRequest(base, `Working directory: C:${BS}`));
      await readBody(await turnRequest(base, "Working directory: ./relative"));
      assert.equal(JSON.parse(process.env.WORKSPACE_SYNC_ROOTS_JSON || "[]").length, 0);
    });
  });
});
