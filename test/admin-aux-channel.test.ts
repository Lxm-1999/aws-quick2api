import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import type { AuxFetchInit, AuxFetchResponse } from "../src/core/aux-model.js";
import { parseAuxChannelSettings, serializeAuxChannelSettings } from "../src/core/aux-channel.js";
import { loadConfigFromEnv } from "../src/core/config.js";
import type { GatewayConfig } from "../src/core/types.js";
import {
  adminFeatureSettings,
  applyAuxChannelToConfig,
  buildAuxChannelEnvUpdates,
  loadAuxChannelSettings,
  runAuxModelTests,
} from "../src/web/admin-routes.js";

const KEYS = [
  "AUX_MODEL_SETTINGS_JSON",
  "AUX_MODEL_ENABLED",
  "AUX_MODEL_BASE_URL",
  "AUX_MODEL_PROTOCOL",
  "AUX_MODEL_EFFORT",
  "AUX_MODEL_ID",
  "AUX_MODEL_TRIGGER",
  "AUX_MODEL_TIMEOUT_MS",
  "AUX_MODEL_MAX_OUTPUT_CHARS",
  "AUX_MODEL_API_KEY",
] as const;

const savedEnv = new Map<string, string | undefined>();
for (const key of KEYS) savedEnv.set(key, process.env[key]);

afterEach(() => {
  for (const key of KEYS) {
    const value = savedEnv.get(key);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

function cfg(overrides: Record<string, string | undefined> = {}): GatewayConfig {
  return loadConfigFromEnv({
    AUX_MODEL_ENABLED: "true",
    AUX_MODEL_BASE_URL: "http://127.0.0.1:11434/v1",
    AUX_MODEL_ID: "aux-local",
    ...overrides,
  });
}

interface FakeResp extends AuxFetchResponse {
  ok: boolean;
  status: number;
  payload: unknown;
  json(): Promise<unknown>;
}

function resp(payload: unknown, ok = true, status = 200): FakeResp {
  return { ok, status, payload, json: async () => payload };
}

function probeBody(init: AuxFetchInit): Record<string, unknown> {
  return JSON.parse(init.body) as Record<string, unknown>;
}

describe("adminFeatureSettings auxModelSettings", () => {
  it("returns a public channel view with no apiKey and redacted URL credentials", () => {
    delete process.env.AUX_MODEL_SETTINGS_JSON;
    process.env.AUX_MODEL_BASE_URL = "http://alice:secret@127.0.0.1:11434/v1/";
    const features = adminFeatureSettings(cfg()) as Record<string, unknown>;
    const channel = features.auxModelSettings as Record<string, unknown>;
    assert.ok(channel, "features.auxModelSettings must be present");
    assert.equal("apiKey" in channel, false);
    assert.equal(JSON.stringify(features).includes("secret"), false);
    assert.equal(channel.baseUrl, "http://127.0.0.1:11434/v1");
    assert.equal(features.auxModelBaseUrl, "http://127.0.0.1:11434/v1");
    assert.equal(features.auxModelEnabled, true);
    assert.equal(Array.isArray(channel.models), true);
  });

  it("reads the structured JSON blob while keeping flat fields intact", () => {
    process.env.AUX_MODEL_SETTINGS_JSON = JSON.stringify({
      enabled: true,
      providerType: "ollama",
      baseUrl: "http://127.0.0.1:9999/v1",
      apiKey: "must-never-appear",
      modelId: "qwen3",
      models: [{ id: "qwen3", enabled: true }, { id: "llama", enabled: false }],
      maxOutputChars: 4321,
      timeoutMs: 9000,
    });
    const features = adminFeatureSettings(cfg()) as Record<string, unknown>;
    const channel = features.auxModelSettings as Record<string, unknown>;
    assert.equal(channel.providerType, "ollama");
    assert.equal(channel.modelId, "qwen3");
    assert.equal(channel.maxOutputChars, 4321);
    assert.equal(channel.timeoutMs, 9000);
    assert.equal("apiKey" in channel, false);
    assert.equal(JSON.stringify(features).includes("must-never-appear"), false);
    assert.equal(features.auxModelEnabled, true);
    // The flat mirror reads env only (no flat var set → shipped default 0), while the channel
    // object above carries the JSON value.
    assert.equal(features.auxModelMaxOutputChars, 0);
    // Boolean only — the key value itself never crosses the API boundary.
    assert.equal(features.auxModelApiKeyConfigured, false);
  });
});

describe("aux channel persistence helpers", () => {
  it("serializes JSON without apiKey and accepts only the flat new key", () => {
    delete process.env.AUX_MODEL_SETTINGS_JSON;
    const current = loadAuxChannelSettings(cfg({ AUX_MODEL_API_KEY: "sk-old" }));
    const patch = parseAuxChannelSettings(
      { enabled: true, modelId: "m1", baseUrl: "http://127.0.0.1:1234/v1" },
      current,
    );
    const updates = buildAuxChannelEnvUpdates(patch, "medium", "  sk-new-flat  ");
    const json = updates.AUX_MODEL_SETTINGS_JSON;
    assert.equal(json.includes("apiKey"), false);
    assert.equal(json.includes("sk-old"), false);
    assert.equal(JSON.parse(json).modelId, "m1");
    assert.equal(updates.AUX_MODEL_API_KEY, "sk-new-flat");
    assert.equal(updates.AUX_MODEL_ID, "m1");
    assert.equal(updates.AUX_MODEL_BASE_URL, "http://127.0.0.1:1234/v1");
    assert.equal(updates.AUX_MODEL_EFFORT, "medium");
    assert.equal(serializeAuxChannelSettings(patch) === json, true);
  });

  it("ignores a nested apiKey and keeps the current runtime key", () => {
    delete process.env.AUX_MODEL_SETTINGS_JSON;
    const base = cfg({ AUX_MODEL_API_KEY: "sk-keep" });
    const current = loadAuxChannelSettings(base);
    const patch = parseAuxChannelSettings(
      { apiKey: "sk-nested-should-be-ignored", modelId: "m2" } as Record<string, unknown>,
      current,
    );
    const updates = buildAuxChannelEnvUpdates(patch, "high", undefined);
    assert.equal("AUX_MODEL_API_KEY" in updates, false);
    assert.equal(updates.AUX_MODEL_SETTINGS_JSON.includes("sk-nested-should-be-ignored"), false);
    patch.apiKey = "sk-nested-should-be-ignored";
    applyAuxChannelToConfig(base, patch, "high", undefined);
    assert.equal(base.auxModelApiKey, "sk-keep");
    assert.equal(base.auxModelId, "m2");
    assert.equal(base.auxModelEffort, "high");
  });

  it("loadAuxChannelSettings falls back to flat config when JSON is malformed", () => {
    process.env.AUX_MODEL_SETTINGS_JSON = "{not-json";
    const loaded = loadAuxChannelSettings(cfg({ AUX_MODEL_ID: "fallback-id" }));
    assert.equal(loaded.modelId, "fallback-id");
    assert.equal(loaded.apiKey, "none");
  });
});

describe("runAuxModelTests per-model results", () => {
  it("probes each model with an isolated config and returns public fields only", async () => {
    const seenModels: string[] = [];
    const fetcher = async (_url: string, init: AuxFetchInit): Promise<AuxFetchResponse> => {
      const model = String(probeBody(init).model ?? "");
      seenModels.push(model);
      if (model === "bad-model") return resp({}, false, 401);
      return resp({ choices: [{ message: { content: "pong" } }] });
    };
    const base = cfg();
    const outcome = await runAuxModelTests(base, ["good-model", "bad-model"], fetcher);
    assert.deepEqual(seenModels, ["good-model", "bad-model"]);
    assert.equal(outcome.ok, true);
    assert.equal(outcome.flat, undefined);
    assert.ok(outcome.results);
    assert.equal(outcome.results.length, 2);
    assert.deepEqual(
      outcome.results.map((r) => r.model),
      ["good-model", "bad-model"],
    );
    assert.equal(outcome.results[0].ok, true);
    assert.equal(outcome.results[1].ok, false);
    assert.equal(outcome.results[1].status, 401);
    for (const result of outcome.results) {
      const text = JSON.stringify(result);
      assert.equal(text.includes("baseUrl"), false);
      assert.equal(text.includes("headers"), false);
      assert.equal(text.includes("request body"), false);
      assert.equal(text.includes("127.0.0.1"), false);
    }
    assert.equal(base.auxModelId, "aux-local", "base config must not be mutated");
  });

  it("sets ok=false when every model fails and keeps errors redacted", async () => {
    const base = cfg({ AUX_MODEL_BASE_URL: "http://secret-host/v1", AUX_MODEL_API_KEY: "sk-leaked-999" });
    const fetcher = async (): Promise<AuxFetchResponse> => {
      throw new Error("failed at http://secret-host/v1 with sk-leaked-999");
    };
    const outcome = await runAuxModelTests(base, ["m1", "m2"], fetcher);
    assert.equal(outcome.ok, false);
    assert.equal(outcome.results?.length, 2);
    for (const result of outcome.results ?? []) {
      assert.equal(result.ok, false);
      assert.equal(result.status, 0);
      assert.equal((result.error ?? "").includes("sk-leaked-999"), false);
      assert.equal((result.error ?? "").includes("secret-host"), false);
      assert.equal((result.error ?? "").startsWith("Auxiliary model request failed:"), true);
    }
  });

  it("keeps the legacy flat response when no array is supplied", async () => {
    const fetcher = async (): Promise<AuxFetchResponse> => resp({ choices: [] });
    const outcome = await runAuxModelTests(cfg(), undefined, fetcher);
    assert.equal(outcome.ok, true);
    assert.equal(outcome.results, undefined);
    assert.equal(outcome.flat?.model, "aux-local");
    assert.equal(outcome.flat?.ok, true);
  });
});
