import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  loadConfigFromEnv,
  buildUpdatedPoolEnvContent,
  serializeAuxChannelSettingsFromEnv,
} from "../src/core/config.js";
import {
  AUX_REASONING_LEVELS,
  DEFAULT_AUX_CHANNEL_BASE_URL,
  DEFAULT_AUX_CHANNEL_CONTEXT_WINDOW,
  DEFAULT_AUX_CHANNEL_MAX_OUTPUT_TOKENS,
  DEFAULT_AUX_CHANNEL_MODEL_ID,
  defaultAuxChannelSettings,
  parseAuxChannelSettings,
  resolveAuxModel,
  serializeAuxChannelSettings,
  toPublicAuxChannelSettings,
} from "../src/core/aux-channel.js";

function channelJson(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    enabled: true,
    providerType: "ollama",
    baseUrl: "http://127.0.0.1:11434/v1/",
    protocol: "openai-chat",
    models: [{ id: "structured-model", enabled: true }],
    modelId: "structured-model",
    trigger: "always",
    timeoutMs: 4321,
    maxOutputChars: 777,
    ...overrides,
  });
}

describe("AUX channel shipped defaults", () => {
  it("ships a working free endpoint, smart config on, reasoning off and no truncation", () => {
    const d = defaultAuxChannelSettings();
    assert.equal(d.enabled, true);
    assert.equal(d.smartConfigEnabled, true);
    assert.equal(d.baseUrl, DEFAULT_AUX_CHANNEL_BASE_URL);
    assert.equal(d.baseUrl, "https://apihub.agnes-ai.com/v1");
    assert.equal(d.protocol, "openai-chat");
    assert.equal(d.modelId, DEFAULT_AUX_CHANNEL_MODEL_ID);
    assert.equal(d.modelId, "agnes-3.0-flash");
    assert.equal(d.contextWindow, DEFAULT_AUX_CHANNEL_CONTEXT_WINDOW);
    assert.equal(d.contextWindow, 512_000);
    assert.equal(d.maxOutputTokens, DEFAULT_AUX_CHANNEL_MAX_OUTPUT_TOKENS);
    assert.equal(d.maxOutputTokens, 64_000);
    // Only text input is advertised by default.
    assert.deepEqual(d.inputTypes, { text: true, image: false, video: false, audio: false, pdf: false });
    assert.deepEqual(d.capabilities, {
      structuredOutput: false,
      nativeWebSearch: false,
      systemMessagesInConversation: false,
    });
    assert.equal(d.trigger, "errors");
    assert.equal(d.timeoutMs, 60_000);
    // 0 means "never truncate".
    assert.equal(d.maxOutputChars, 0);
  });

  it("an empty environment resolves to those defaults, with reasoning off and no API key", () => {
    const c = loadConfigFromEnv({});
    assert.equal(c.auxModelEnabled, true);
    assert.equal(c.auxModelBaseUrl, "https://apihub.agnes-ai.com/v1");
    assert.equal(c.auxModelProtocol, "openai-chat");
    assert.equal(c.auxModelId, "agnes-3.0-flash");
    assert.equal(c.auxModelEffort, "off");
    assert.equal(c.auxModelTrigger, "errors");
    assert.equal(c.auxModelTimeoutMs, 60_000);
    assert.equal(c.auxModelMaxOutputChars, 0);
    assert.equal(c.auxModelApiKey, "none");
  });

  it("keeps an explicit maxOutputChars of 0 instead of falling back", () => {
    const c = loadConfigFromEnv({ AUX_MODEL_MAX_OUTPUT_CHARS: "0" });
    assert.equal(c.auxModelMaxOutputChars, 0);
    const ch = parseAuxChannelSettings({ maxOutputChars: 0 }, { maxOutputChars: 12_000 });
    assert.equal(ch.maxOutputChars, 0);
  });
});

describe("AUX_MODEL_SETTINGS_JSON loading", () => {
  it("structured JSON overrides flat AUX_MODEL_* env", () => {
    const c = loadConfigFromEnv({
      AUX_MODEL_ENABLED: "false",
      AUX_MODEL_BASE_URL: "http://flat.example/v1",
      AUX_MODEL_ID: "flat-model",
      AUX_MODEL_PROTOCOL: "anthropic-messages",
      AUX_MODEL_TRIGGER: "errors",
      AUX_MODEL_TIMEOUT_MS: "1000",
      AUX_MODEL_MAX_OUTPUT_CHARS: "100",
      AUX_MODEL_SETTINGS_JSON: channelJson(),
    });
    assert.equal(c.auxModelEnabled, true);
    assert.equal(c.auxModelBaseUrl, "http://127.0.0.1:11434/v1");
    assert.equal(c.auxModelId, "structured-model");
    assert.equal(c.auxModelProtocol, "openai-chat");
    assert.equal(c.auxModelTrigger, "always");
    assert.equal(c.auxModelTimeoutMs, 4321);
    assert.equal(c.auxModelMaxOutputChars, 777);
  });

  it("flat env is used as fallback for fields missing from JSON", () => {
    const c = loadConfigFromEnv({
      AUX_MODEL_ENABLED: "true",
      AUX_MODEL_BASE_URL: "http://flat.example/v1/",
      AUX_MODEL_ID: "flat-model",
      AUX_MODEL_PROTOCOL: "openai-responses",
      AUX_MODEL_TRIGGER: "always",
      AUX_MODEL_TIMEOUT_MS: "2222",
      AUX_MODEL_MAX_OUTPUT_CHARS: "333",
      AUX_MODEL_SETTINGS_JSON: JSON.stringify({ providerType: "custom", enabled: true }),
    });
    assert.equal(c.auxModelEnabled, true);
    assert.equal(c.auxModelBaseUrl, "http://flat.example/v1");
    assert.equal(c.auxModelId, "flat-model");
    assert.equal(c.auxModelProtocol, "openai-responses");
    assert.equal(c.auxModelTrigger, "always");
    assert.equal(c.auxModelTimeoutMs, 2222);
    assert.equal(c.auxModelMaxOutputChars, 333);
  });

  it("apiKey comes only from AUX_MODEL_API_KEY, never from JSON", () => {
    const fromJson = loadConfigFromEnv({
      AUX_MODEL_API_KEY: "flat-key",
      AUX_MODEL_SETTINGS_JSON: JSON.stringify({ enabled: true, apiKey: "leaked-key" }),
    });
    assert.equal(fromJson.auxModelApiKey, "flat-key");
    const withOnlyJsonKey = loadConfigFromEnv({
      AUX_MODEL_SETTINGS_JSON: JSON.stringify({ enabled: true, apiKey: "leaked-key" }),
    });
    assert.equal(withOnlyJsonKey.auxModelApiKey, "none");
  });

  it("malformed or non-object JSON degrades safely to flat env", () => {
    const flat = {
      AUX_MODEL_ENABLED: "true",
      AUX_MODEL_BASE_URL: "http://flat.example/v1",
      AUX_MODEL_ID: "flat-model",
      AUX_MODEL_TRIGGER: "always",
    };
    for (const bad of ["{not json", "[1,2,3]", "null", "42", "   "]) {
      const c = loadConfigFromEnv({ ...flat, AUX_MODEL_SETTINGS_JSON: bad });
      assert.equal(c.auxModelEnabled, true, bad);
      assert.equal(c.auxModelBaseUrl, "http://flat.example/v1", bad);
      assert.equal(c.auxModelId, "flat-model", bad);
      assert.equal(c.auxModelTrigger, "always", bad);
    }
  });

  it("model selection: explicit modelId wins, otherwise first enabled model", () => {
    const channel = parseAuxChannelSettings({
      models: [
        { id: "first", enabled: false },
        { id: "second", enabled: true },
        { id: "third", enabled: true },
      ],
    });
    assert.equal(channel.modelId, "second");
    assert.equal(resolveAuxModel(channel)?.id, "second");

    const explicit = parseAuxChannelSettings({
      modelId: "third",
      models: [
        { id: "first", enabled: false },
        { id: "second", enabled: true },
        { id: "third", enabled: true },
      ],
    });
    assert.equal(explicit.modelId, "third");
    assert.equal(resolveAuxModel(explicit)?.id, "third");

    const loaded = loadConfigFromEnv({
      AUX_MODEL_ID: "flat-model",
      AUX_MODEL_SETTINGS_JSON: JSON.stringify({
        enabled: true,
        models: [{ id: "enabled-model", enabled: true }],
      }),
    });
    assert.equal(loaded.auxModelId, "enabled-model");
  });
});

describe("AUX channel serialization", () => {
  it("serializeAuxChannelSettings never contains apiKey", () => {
    const channel = parseAuxChannelSettings(
      { enabled: true, modelId: "m" },
      { apiKey: "super-secret", baseUrl: "http://localhost/v1" },
    );
    const serialized = serializeAuxChannelSettings(channel);
    assert.equal(serialized.includes("super-secret"), false);
    assert.equal(JSON.parse(serialized).apiKey, undefined);
    assert.ok(AUX_REASONING_LEVELS.includes("xhigh"));
  });

  it("serializeAuxChannelSettingsFromEnv uses the shared serializer without apiKey", () => {
    const json = serializeAuxChannelSettingsFromEnv({
      AUX_MODEL_API_KEY: "flat-only-key",
      AUX_MODEL_SETTINGS_JSON: channelJson({ apiKey: "json-key" }),
    });
    assert.equal(json.includes("flat-only-key"), false);
    assert.equal(json.includes("json-key"), false);
    assert.equal(JSON.parse(json).apiKey, undefined);
    assert.equal(JSON.parse(json).modelId, "structured-model");
  });

  it("toPublicAuxChannelSettings strips URL user:pass and apiKey", () => {
    const channel = parseAuxChannelSettings(
      { baseUrl: "http://user:pass@127.0.0.1:11434/v1/" },
      { apiKey: "super-secret" },
    );
    const pub = toPublicAuxChannelSettings(channel);
    assert.equal((pub as Record<string, unknown>).apiKey, undefined);
    assert.equal(pub.baseUrl, "http://127.0.0.1:11434/v1");
    assert.equal(pub.baseUrl.includes("user"), false);
    assert.equal(pub.baseUrl.includes("pass"), false);
  });
});

describe("buildUpdatedPoolEnvContent AUX_MODEL_SETTINGS_JSON", () => {
  const baseState = {
    activeKeys: ["k"],
    disabledKeys: [],
    keyLabels: {},
    keyAutoDisabled: {},
    lbStrategy: "round-robin" as const,
    autoDisableExhaustedKeys: true,
  };

  it("writes the JSON setting but never writes AUX_MODEL_API_KEY", () => {
    const json = serializeAuxChannelSettings(
      parseAuxChannelSettings({ enabled: true, modelId: "m" }, { apiKey: "flat-key" }),
    );
    const out = buildUpdatedPoolEnvContent("HOST=127.0.0.1\n", {
      ...baseState,
      auxModelEnabled: true,
      auxModelSettingsJson: json,
    });
    const lines = out.split("\n");
    const jsonLine = lines.find((l) => l.startsWith("AUX_MODEL_SETTINGS_JSON="));
    assert.ok(jsonLine);
    assert.equal(jsonLine!.includes("\n"), false);
    assert.equal(JSON.parse(jsonLine!.slice("AUX_MODEL_SETTINGS_JSON=".length)).apiKey, undefined);
    assert.equal(out.includes("AUX_MODEL_API_KEY"), false);
    assert.equal(out.includes("flat-key"), false);
    assert.equal(out.includes("AUX_MODEL_ENABLED=true"), true);
  });
});
