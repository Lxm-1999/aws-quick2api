import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import { loadConfigFromEnv } from "../src/core/config.js";
import { UpstreamKeyPool } from "../src/core/key-pool.js";
import { ModelAccessController } from "../src/services/model-access.js";
import { applySwitchableSettings, captureSwitchableSettings } from "../src/web/admin-routes.js";

const tmpDirs: string[] = [];
function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "switchable-settings-"));
  tmpDirs.push(dir);
  return dir;
}

after(() => {
  for (const dir of tmpDirs) fs.rmSync(dir, { recursive: true, force: true });
});

function setup(dir: string) {
  const envPath = path.join(dir, ".env");
  fs.writeFileSync(envPath, "QUICK_TOKENS=a-token\n");
  const config = loadConfigFromEnv(
    { QUICK_TOKENS: "a-token", OUTPOST_LOCAL_TOOLS_ENABLED: "false" },
    envPath,
  );
  config.envFilePath = envPath;
  config.dataDir = dir;
  const keyPool = new UpstreamKeyPool(config);
  const modelAccess = new ModelAccessController(config);
  return { config, keyPool, modelAccess, envPath };
}

describe("config export/import switchable-settings bridge", () => {
  it("capture reads live switchable settings including disabled models and tool toggles", () => {
    const { config, keyPool, modelAccess } = setup(tempDir());
    config.outpostLocalToolsEnabled = true;
    config.outpostLocalToolMaxRounds = 9;
    keyPool.updateSettings({ lbStrategy: "least-busy" });
    modelAccess.applyBatchUpdate({ action: "disable", models: ["quick-fast"] });
    const payload = captureSwitchableSettings(config, keyPool, modelAccess);
    assert.equal(payload.lbStrategy, "least-busy");
    assert.equal(payload.outpostLocalToolsEnabled, true);
    assert.equal(payload.outpostLocalToolMaxRounds, 9);
    assert.deepEqual(payload.disabledModels, ["quick-fast"]);
    keyPool.dispose();
  });

  it("apply restores settings through the real write paths and persists to .env", () => {
    const dir = tempDir();
    const { config, keyPool, modelAccess, envPath } = setup(dir);
    applySwitchableSettings(
      {
        lbStrategy: "round-robin",
        outpostLocalToolsEnabled: true,
        outpostLocalToolsExecute: false,
        outpostLocalToolMaxRounds: 7,
        disabledModels: ["quick-smart"],
        contextBudget: { triggerChars: 900000 },
      },
      config,
      keyPool,
      modelAccess,
    );
    assert.equal(keyPool.getSettings().lbStrategy, "round-robin");
    assert.equal(config.outpostLocalToolsEnabled, true);
    assert.equal(config.outpostLocalToolsExecute, false);
    assert.equal(config.outpostLocalToolMaxRounds, 7);
    assert.deepEqual(modelAccess.disabledSnapshot(), ["quick-smart"]);
    const envText = fs.readFileSync(envPath, "utf8");
    assert.match(envText, /^OUTPOST_LOCAL_TOOLS_ENABLED=true$/m);
    assert.match(envText, /^OUTPOST_LOCAL_TOOL_MAX_ROUNDS=7$/m);
    assert.match(envText, /^CONTEXT_COMPACT_TRIGGER_CHARS=900000$/m);
    keyPool.dispose();
  });

  it("apply is safe with partial payloads (no fields wiped)", () => {
    const { config, keyPool, modelAccess } = setup(tempDir());
    config.outpostLocalToolMaxRounds = 6;
    const before = captureSwitchableSettings(config, keyPool, modelAccess);
    applySwitchableSettings({ outpostLocalToolsEnabled: true }, config, keyPool, modelAccess);
    const after = captureSwitchableSettings(config, keyPool, modelAccess);
    assert.equal(after.outpostLocalToolMaxRounds, before.outpostLocalToolMaxRounds);
    assert.equal(after.outpostLocalToolsEnabled, true);
    keyPool.dispose();
  });
});
