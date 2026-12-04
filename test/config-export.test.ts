import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  buildConfigExport,
  CONFIG_EXPORT_VERSION,
  parseConfigExport,
} from "../src/core/config-export.js";

describe("portable config export/import", () => {
  it("builds a versioned document from supplied settings", () => {
    const doc = buildConfigExport({
      captureSettings: () => ({ lbStrategy: "least-busy", outpostLocalToolsEnabled: true, outpostLocalToolMaxRounds: 9 }),
      disabledModels: () => ["quick-fast"],
    });
    assert.equal(doc.schemaVersion, CONFIG_EXPORT_VERSION);
    assert.deepEqual(doc.settings, { lbStrategy: "least-busy", outpostLocalToolsEnabled: true, outpostLocalToolMaxRounds: 9 });
    assert.deepEqual(doc.disabledModels, ["quick-fast"]);
    assert.match(doc.exportedAt, /^\d{4}-\d{2}-\d{2}T/);
  });

  it("round-trips through parseConfigExport", () => {
    const doc = buildConfigExport({
      captureSettings: () => ({ outpostLocalToolMaxRounds: 7, contextBudget: { triggerChars: 900000 } }),
      disabledModels: () => ["quick-smart"],
    });
    const parsed = parseConfigExport(JSON.parse(JSON.stringify(doc)));
    assert.equal(parsed.settings.outpostLocalToolMaxRounds, 7);
    assert.equal(parsed.settings.contextBudget?.triggerChars, 900000);
    assert.deepEqual(parsed.disabledModels, ["quick-smart"]);
  });

  it("rejects an unsupported schemaVersion", () => {
    assert.throws(
      () => parseConfigExport({ schemaVersion: 999, settings: {} }),
      /Unsupported config export schemaVersion/,
    );
  });

  it("ignores fields from a retired feature instead of echoing them back", () => {
    // An export written by an older build may still carry the retired fallback-channel fields. They
    // must be dropped on import — the secret-bearing blob included — without failing the import.
    const doc = parseConfigExport({
      schemaVersion: CONFIG_EXPORT_VERSION,
      settings: {
        auxModelSettings: JSON.stringify({ baseUrl: "http://x", apiKey: "SECRET-SHOULD-DISAPPEAR", modelId: "m" }),
        auxModelApiKey: "ALSO-SECRET",
        outpostLocalToolsEnabled: true,
      },
      disabledModels: [],
    });
    assert.ok(!JSON.stringify(doc.settings).includes("SECRET"));
    assert.equal(doc.settings.outpostLocalToolsEnabled, true);
  });

  it("drops invalid payload values safely", () => {
    const doc = parseConfigExport({
      schemaVersion: CONFIG_EXPORT_VERSION,
      settings: { outpostLocalToolMaxRounds: -5, lbStrategy: 42 },
      disabledModels: ["ok", 3, ""],
    });
    assert.equal(doc.settings.outpostLocalToolMaxRounds, undefined);
    assert.equal(doc.settings.lbStrategy, undefined);
    assert.deepEqual(doc.disabledModels, ["ok"]);
  });

  it("ignores a retired `profiles` block from an older export instead of failing", () => {
    const doc = parseConfigExport({
      schemaVersion: CONFIG_EXPORT_VERSION,
      settings: { outpostLocalToolMaxRounds: 5 },
      disabledModels: [],
      profiles: [{ id: "pf_old", name: "stale", scope: "master", payload: { lbStrategy: "round-robin" } }],
    });
    assert.equal(doc.settings.outpostLocalToolMaxRounds, 5);
    assert.ok(!("profiles" in doc), "the retired block must not be echoed back");
  });
});
