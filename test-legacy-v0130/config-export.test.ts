import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  buildConfigExport,
  CONFIG_EXPORT_VERSION,
  parseConfigExport,
} from "../src/core/config-export.js";

describe("portable config export/import", () => {
  it("builds a versioned document from supplied settings and profiles", () => {
    const doc = buildConfigExport({
      captureSettings: () => ({ lbStrategy: "least-busy", auxModelEnabled: true, auxModelId: "fallback" }),
      disabledModels: () => ["quick-fast"],
      profiles: () => [{ id: "pf_1", name: "工作档", scope: "proj_x", payload: { lbStrategy: "round-robin" } }],
    });
    assert.equal(doc.schemaVersion, CONFIG_EXPORT_VERSION);
    assert.deepEqual(doc.disabledModels, ["quick-fast"]);
    assert.equal(doc.profiles[0]!.payload.lbStrategy, "round-robin");
    assert.match(doc.exportedAt, /^\d{4}-\d{2}-\d{2}T/);
  });

  it("round-trips through parseConfigExport", () => {
    const doc = buildConfigExport({
      captureSettings: () => ({ auxModelEffort: "high", contextBudget: { triggerChars: 900000 } }),
      disabledModels: () => ["quick-smart"],
      profiles: () => [{ name: "A", scope: "proj_a", payload: { outpostLocalToolsEnabled: true } }],
    });
    const parsed = parseConfigExport(JSON.parse(JSON.stringify(doc)));
    assert.equal(parsed.settings.auxModelEffort, "high");
    assert.equal(parsed.settings.contextBudget?.triggerChars, 900000);
    assert.deepEqual(parsed.disabledModels, ["quick-smart"]);
    assert.equal(parsed.profiles[0]!.payload.outpostLocalToolsEnabled, true);
  });

  it("rejects an unsupported schemaVersion", () => {
    assert.throws(
      () => parseConfigExport({ schemaVersion: 999, settings: {} }),
      /Unsupported config export schemaVersion/,
    );
  });

  it("strips any apiKey smuggled into the aux channel blob", () => {
    const doc = parseConfigExport({
      schemaVersion: CONFIG_EXPORT_VERSION,
      settings: {
        auxModelSettings: JSON.stringify({ baseUrl: "http://x", apiKey: "SECRET-SHOULD-DISAPPEAR", modelId: "m" }),
        auxModelApiKey: "ALSO-SECRET",
      },
      disabledModels: [],
      profiles: [],
    });
    assert.ok(!JSON.stringify(doc.settings).includes("SECRET"));
    assert.ok(!JSON.stringify(doc.settings).includes("ALSO-SECRET"));
    const channel = JSON.parse(doc.settings.auxModelSettings!);
    assert.equal(channel.baseUrl, "http://x");
    assert.equal(channel.apiKey, undefined);
  });

  it("drops malformed profiles and invalid payload values safely", () => {
    const doc = parseConfigExport({
      schemaVersion: CONFIG_EXPORT_VERSION,
      settings: { outpostLocalToolMaxRounds: -5, lbStrategy: 42 },
      disabledModels: ["ok", 3, ""],
      profiles: [
        { name: "", scope: "proj_x", payload: {} },
        { name: "valid", scope: "proj_y", payload: { auxModelId: "kept" } },
      ],
    });
    assert.equal(doc.settings.outpostLocalToolMaxRounds, undefined);
    assert.equal(doc.settings.lbStrategy, undefined);
    assert.deepEqual(doc.disabledModels, ["ok"]);
    assert.equal(doc.profiles.length, 1);
    assert.equal(doc.profiles[0]!.payload.auxModelId, "kept");
  });
});
