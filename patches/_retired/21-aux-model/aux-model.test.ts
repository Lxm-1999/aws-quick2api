import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { loadConfigFromEnv, buildUpdatedPoolEnvContent } from "../src/core/config.js";
import {
  buildAuxiliaryToolSchemas,
  callAuxiliaryModel,
  shouldUseAuxModel,
  testAuxiliaryModel,
  type AuxFetchInit,
  type AuxFetchResponse,
} from "../src/core/aux-model.js";
import {
  GatewayError,
  parseAuxModelEffort,
  parseAuxModelProtocol,
  type AuxModelEffort,
  type AuxModelProtocol,
  type GatewayConfig,
  type GatewayStreamEvent,
  type NormalizedTool,
} from "../src/core/types.js";

function cfg(overrides: Record<string, string | undefined> = {}): GatewayConfig {
  // Pin the model id so request-shape assertions stay independent of the shipped default.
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
  _json: unknown;
  json(): Promise<unknown>;
}

function resp(json: unknown, ok = true, status = 200): FakeResp {
  return { ok, status, _json: json, json: async () => json };
}

type Fetcher = (url: string, init: AuxFetchInit) => Promise<AuxFetchResponse>;

async function collect(gen: AsyncIterable<GatewayStreamEvent>): Promise<GatewayStreamEvent[]> {
  const out: GatewayStreamEvent[] = [];
  for await (const ev of gen) out.push(ev);
  return out;
}

const turn = {
  systemPrompt: "You are helpful.",
  fullTranscriptText: "hello there",
  tools: [] as NormalizedTool[],
};

describe("aux-model configuration", () => {
  it("uses the shipped console defaults when nothing is configured", () => {
    const c = loadConfigFromEnv({});
    assert.equal(c.auxModelEnabled, true);
    assert.equal(c.auxModelBaseUrl, "https://apihub.agnes-ai.com/v1");
    assert.equal(c.auxModelApiKey, "none");
    assert.equal(c.auxModelProtocol, "openai-chat");
    assert.equal(c.auxModelEffort, "off");
    assert.equal(c.auxModelId, "agnes-3.0-flash");
    assert.equal(c.auxModelTrigger, "errors");
    assert.equal(c.auxModelTimeoutMs, 60_000);
    // 0 = never truncate the fallback reply.
    assert.equal(c.auxModelMaxOutputChars, 0);
  });

  it("loads all AUX_MODEL_* env vars", () => {
    const c = cfg({
      AUX_MODEL_API_KEY: "secret-key-123",
      AUX_MODEL_PROTOCOL: "anthropic-messages",
      AUX_MODEL_EFFORT: "high",
      AUX_MODEL_ID: "llama3",
      AUX_MODEL_TRIGGER: "always",
      AUX_MODEL_TIMEOUT_MS: "1234",
      AUX_MODEL_MAX_OUTPUT_CHARS: "50",
      AUX_MODEL_BASE_URL: "http://127.0.0.1:11434/v1/",
    });
    assert.equal(c.auxModelApiKey, "secret-key-123");
    assert.equal(c.auxModelProtocol, "anthropic-messages");
    assert.equal(c.auxModelEffort, "high");
    assert.equal(c.auxModelId, "llama3");
    assert.equal(c.auxModelTrigger, "always");
    assert.equal(c.auxModelTimeoutMs, 1234);
    assert.equal(c.auxModelMaxOutputChars, 50);
    assert.equal(c.auxModelBaseUrl, "http://127.0.0.1:11434/v1");
  });
});

describe("shouldUseAuxModel", () => {
  it("is false when disabled, unconfigured, or the API key is missing", () => {
    const err = new GatewayError("boom", 503, "no_enabled_keys");
    assert.equal(shouldUseAuxModel(err, loadConfigFromEnv({ AUX_MODEL_ENABLED: "false" })), false);
    // An explicitly blank channel endpoint means there is nowhere to fall back to.
    const blank = loadConfigFromEnv({ AUX_MODEL_SETTINGS_JSON: JSON.stringify({ enabled: true, baseUrl: "" }) });
    assert.equal(blank.auxModelBaseUrl, "");
    assert.equal(shouldUseAuxModel(err, blank), false);
    // Shipped defaults are complete except the key: enabled but keyless must not hijack real errors.
    const noKey = loadConfigFromEnv({});
    assert.equal(noKey.auxModelEnabled, true);
    assert.equal(noKey.auxModelApiKey, "none");
    assert.equal(shouldUseAuxModel(err, noKey), false);
    // With a real key the channel is usable.
    assert.equal(shouldUseAuxModel(err, cfg({ AUX_MODEL_API_KEY: "sk-test-key" })), true);
  });

  it("falls back on quota/rate/auth/conn/model/tool-blocked errors", () => {
    const cases: Array<[unknown, boolean]> = [
      [new GatewayError("no accounts", 503, "no_enabled_keys"), true],
      [new GatewayError("quota", 429, "quota_exhausted"), true],
      [new GatewayError("rate", 429, "rate_limit_exceeded"), true],
      [new GatewayError("unauthorized", 401, "upstream_auth_error"), true],
      [new GatewayError("model not available", 400, "model_not_available"), true],
      [new GatewayError("content blocked", 400, "content_filter"), true],
      [new GatewayError("tool blocked by policy", 403, "x"), true],
      [new Error("ECONNREFUSED"), true],
    ];
    // A usable channel needs the API key too, so these all run with one configured.
    const keyed = cfg({ AUX_MODEL_API_KEY: "sk-test-key" });
    for (const [err, expected] of cases) {
      assert.equal(shouldUseAuxModel(err, keyed), expected, String(err));
    }
  });

  it("does not fall back on client 400 payload errors or aborts", () => {
    const keyed = cfg({ AUX_MODEL_API_KEY: "sk-test-key" });
    assert.equal(shouldUseAuxModel(new GatewayError("context_overflow", 400, "invalid_request_error"), keyed), false);
    assert.equal(shouldUseAuxModel(new GatewayError("message too large", 400, "invalid_request_error"), keyed), false);
    assert.equal(shouldUseAuxModel(new GatewayError("aborted", 499, "client_aborted"), keyed), false);
  });

  it("errors trigger needs an error; always trigger allows no error", () => {
    const keyed = cfg({ AUX_MODEL_API_KEY: "sk-test-key" });
    assert.equal(shouldUseAuxModel(undefined, keyed), false);
    assert.equal(shouldUseAuxModel(undefined, cfg({ AUX_MODEL_API_KEY: "sk-test-key", AUX_MODEL_TRIGGER: "always" })), true);
  });
});

describe("callAuxiliaryModel", () => {
  it("emits text + done on a plain text response", async () => {
    let seen: { url: string; init: AuxFetchInit } | undefined;
    const fetcher: Fetcher = async (url, init) => {
      seen = { url, init };
      return resp({ choices: [{ message: { content: "aux answer" } }] });
    };
    const events = await collect(callAuxiliaryModel({ cfg: cfg(), turn, fetcher }));
    assert.deepEqual(events, [
      { type: "text", text: "aux answer" },
      { type: "done", stopReason: "stop" },
    ]);
    assert.equal(seen!.url, "http://127.0.0.1:11434/v1/chat/completions");
    const body = JSON.parse(seen!.init.body);
    assert.equal(body.model, "aux-local");
    assert.equal(body.messages[0].role, "system");
    assert.equal(body.messages[1].content, "hello there");
    assert.equal("temperature" in body, false);
    assert.equal(seen!.init.headers.authorization, "Bearer none");
  });

  it("emits tool_calls + done on a tool response", async () => {
    const fetcher: Fetcher = async () => resp({
      choices: [{
        message: {
          content: null,
          tool_calls: [
            { id: "call_1", function: { name: "read_file", arguments: '{"path":"/tmp/a"}' } },
            { id: "call_2", function: { name: "list", arguments: "not-json" } },
          ],
        },
      }],
    });
    const events = await collect(callAuxiliaryModel({ cfg: cfg(), turn, fetcher }));
    assert.equal(events.length, 2);
    assert.equal(events[0]!.type, "tool_calls");
    const calls = (events[0] as { calls: Array<{ id: string; name: string; argsObject: Record<string, unknown>; argumentsJson: string }> }).calls;
    assert.equal(calls[0]!.id, "call_1");
    assert.equal(calls[0]!.name, "read_file");
    assert.deepEqual(calls[0]!.argsObject, { path: "/tmp/a" });
    assert.deepEqual(calls[1]!.argsObject, { input: "not-json" });
    assert.deepEqual(events[1], { type: "done", stopReason: "tool_calls" });
  });

  it("caps output at AUX_MODEL_MAX_OUTPUT_CHARS and passes everything through when it is 0", async () => {
    const fetcher: Fetcher = async () => resp({ choices: [{ message: { content: "x".repeat(100) } }] });
    const capped = await collect(callAuxiliaryModel({ cfg: cfg({ AUX_MODEL_MAX_OUTPUT_CHARS: "10" }), turn, fetcher }));
    assert.deepEqual(capped[0], { type: "text", text: "x".repeat(10) });
    // 0 = no truncation (the shipped default).
    const uncapped = await collect(callAuxiliaryModel({ cfg: cfg({ AUX_MODEL_MAX_OUTPUT_CHARS: "0" }), turn, fetcher }));
    assert.deepEqual(uncapped[0], { type: "text", text: "x".repeat(100) });
  });

  it("redacts API key and base URL from errors", async () => {
    const c = cfg({ AUX_MODEL_API_KEY: "sk-super-secret-123456" });
    const fetcher: Fetcher = async () => { throw new Error("failed at http://127.0.0.1:11434/v1 with sk-super-secret-123456"); };
    const events = await collect(callAuxiliaryModel({ cfg: c, turn, fetcher }));
    const text = (events[0] as { text: string }).text;
    assert.equal(text.includes("sk-super-secret-123456"), false);
    assert.equal(text.includes("http://127.0.0.1:11434/v1"), false);
    assert.equal(events[1]!.type, "done");
  });

  it("redacts non-ok HTTP status", async () => {
    const fetcher: Fetcher = async () => resp({}, false, 500);
    const events = await collect(callAuxiliaryModel({ cfg: cfg(), turn, fetcher }));
    assert.match((events[0] as { text: string }).text, /Auxiliary model HTTP 500/);
  });

  it("honors timeout via AbortSignal", async () => {
    let aborted = false;
    const fetcher: Fetcher = async (_url, init) => {
      await new Promise<void>((resolve) => {
        init.signal.addEventListener("abort", () => { aborted = true; resolve(); }, { once: true });
      });
      throw new Error("aborted");
    };
    const events = await collect(callAuxiliaryModel({ cfg: cfg({ AUX_MODEL_TIMEOUT_MS: "10" }), turn, fetcher }));
    assert.equal(aborted, true);
    assert.equal(events.at(-1)!.type, "done");
  });
});

describe("aux model protocol & effort parsing", () => {
  it("parses protocol aliases and defaults to openai-chat", () => {
    assert.equal(parseAuxModelProtocol(undefined), "openai-chat");
    assert.equal(parseAuxModelProtocol("openai-chat"), "openai-chat");
    assert.equal(parseAuxModelProtocol("OpenAI-Chat"), "openai-chat");
    assert.equal(parseAuxModelProtocol("openai-responses"), "openai-responses");
    assert.equal(parseAuxModelProtocol("responses"), "openai-responses");
    assert.equal(parseAuxModelProtocol("anthropic-messages"), "anthropic-messages");
    assert.equal(parseAuxModelProtocol("anthropic"), "anthropic-messages");
    assert.equal(parseAuxModelProtocol("garbage"), "openai-chat");
  });

  it("parses effort tiers and defaults to off", () => {
    const cases: Array<[unknown, AuxModelEffort]> = [
      [undefined, "off"],
      ["", "off"],
      ["off", "off"],
      ["none", "off"],
      ["0", "off"],
      ["low", "low"],
      ["medium", "medium"],
      ["HIGH", "high"],
      ["max", "max"],
      ["xhigh", "xhigh"],
      ["garbage", "off"],
    ];
    for (const [raw, expected] of cases) {
      assert.equal(parseAuxModelEffort(raw), expected, String(raw));
    }
  });
});

describe("protocol-specific requests", () => {
  const tools: NormalizedTool[] = [{
    name: "read_file",
    description: "read a file",
    inputSchema: { type: "object", properties: { path: { type: "string" } } },
  }];

  it("openai-chat posts to /chat/completions with bearer key and reasoning_effort", async () => {
    let seen!: { url: string; init: AuxFetchInit };
    const fetcher: Fetcher = async (url, init) => {
      seen = { url, init };
      return resp({ choices: [{ message: { content: "ok" } }] });
    };
    const c = cfg({ AUX_MODEL_API_KEY: "sk-abc", AUX_MODEL_EFFORT: "high" });
    await collect(callAuxiliaryModel({ cfg: c, turn: { ...turn, tools }, fetcher }));
    assert.equal(seen.url, "http://127.0.0.1:11434/v1/chat/completions");
    assert.equal(seen.init.method, "POST");
    assert.equal(seen.init.headers.authorization, "Bearer sk-abc");
    assert.equal(seen.init.headers["content-type"], "application/json");
    const body = JSON.parse(seen.init.body);
    assert.equal(body.model, "aux-local");
    assert.equal(body.reasoning_effort, "high");
    assert.equal(body.messages[0].role, "system");
    assert.equal(body.messages[1].content, "hello there");
    assert.equal(body.tools[0].function.name, "read_file");
    assert.equal(body.tools[0].function.parameters.properties.path.type, "string");
  });

  it("openai-chat omits reasoning_effort when effort is off", async () => {
    let seen!: { url: string; init: AuxFetchInit };
    const fetcher: Fetcher = async (url, init) => {
      seen = { url, init };
      return resp({ choices: [{ message: { content: "ok" } }] });
    };
    await collect(callAuxiliaryModel({ cfg: cfg({ AUX_MODEL_EFFORT: "off" }), turn, fetcher }));
    const body = JSON.parse(seen.init.body);
    assert.equal("reasoning_effort" in body, false);
  });

  it("openai-responses posts to /responses with input and reasoning.effort", async () => {
    let seen!: { url: string; init: AuxFetchInit };
    const fetcher: Fetcher = async (url, init) => {
      seen = { url, init };
      return resp({ output: [] });
    };
    const c = cfg({ AUX_MODEL_PROTOCOL: "openai-responses", AUX_MODEL_EFFORT: "max", AUX_MODEL_API_KEY: "rk-1" });
    await collect(callAuxiliaryModel({ cfg: c, turn, fetcher }));
    assert.equal(seen.url, "http://127.0.0.1:11434/v1/responses");
    assert.equal(seen.init.headers.authorization, "Bearer rk-1");
    const body = JSON.parse(seen.init.body);
    assert.equal(body.model, "aux-local");
    assert.equal(body.input, "hello there");
    assert.equal(body.instructions, "You are helpful.");
    assert.deepEqual(body.reasoning, { effort: "max" });
  });

  it("anthropic-messages posts to /messages with x-api-key and thinking budget", async () => {
    let seen!: { url: string; init: AuxFetchInit };
    const fetcher: Fetcher = async (url, init) => {
      seen = { url, init };
      return resp({ content: [] });
    };
    const c = cfg({ AUX_MODEL_PROTOCOL: "anthropic-messages", AUX_MODEL_EFFORT: "high", AUX_MODEL_API_KEY: "ak-1" });
    await collect(callAuxiliaryModel({ cfg: c, turn: { ...turn, tools }, fetcher }));
    assert.equal(seen.url, "http://127.0.0.1:11434/v1/messages");
    assert.equal(seen.init.headers["x-api-key"], "ak-1");
    assert.equal(seen.init.headers["anthropic-version"], "2023-06-01");
    assert.equal(seen.init.headers.authorization, undefined);
    const body = JSON.parse(seen.init.body);
    assert.equal(body.model, "aux-local");
    assert.equal(body.system, "You are helpful.");
    assert.equal(body.max_messages, 1);
    assert.deepEqual(body.thinking, { type: "enabled", budget_tokens: 4096 });
    assert.ok(body.max_tokens > body.thinking.budget_tokens);
    assert.equal(body.messages[0].role, "user");
    assert.equal(body.tools[0].input_schema.properties.path.type, "string");
  });

  it("anthropic-messages omits thinking when effort is off", async () => {
    let seen!: { url: string; init: AuxFetchInit };
    const fetcher: Fetcher = async (url, init) => {
      seen = { url, init };
      return resp({ content: [] });
    };
    await collect(callAuxiliaryModel({ cfg: cfg({ AUX_MODEL_PROTOCOL: "anthropic-messages", AUX_MODEL_EFFORT: "off" }), turn, fetcher }));
    const body = JSON.parse(seen.init.body);
    assert.equal("thinking" in body, false);
    assert.equal(body.max_tokens, 4096);
  });

  it("maps xhigh via built-in mapping for openai-chat (reasoning_effort)", async () => {
    let seen!: { url: string; init: AuxFetchInit };
    const fetcher: Fetcher = async (url, init) => {
      seen = { url, init };
      return resp({ choices: [{ message: { content: "ok" } }] });
    };
    await collect(callAuxiliaryModel({ cfg: cfg({ AUX_MODEL_EFFORT: "xhigh" }), turn, fetcher }));
    const body = JSON.parse(seen.init.body);
    assert.equal(body.reasoning_effort, "xhigh");
  });

  it("maps xhigh via built-in mapping for openai-responses (reasoning.effort)", async () => {
    let seen!: { url: string; init: AuxFetchInit };
    const fetcher: Fetcher = async (url, init) => {
      seen = { url, init };
      return resp({ output: [] });
    };
    await collect(callAuxiliaryModel({ cfg: cfg({ AUX_MODEL_PROTOCOL: "openai-responses", AUX_MODEL_EFFORT: "xhigh" }), turn, fetcher }));
    const body = JSON.parse(seen.init.body);
    assert.deepEqual(body.reasoning, { effort: "xhigh" });
  });

  it("maps xhigh via built-in mapping for anthropic (thinking budget, max_tokens above budget)", async () => {
    let seen!: { url: string; init: AuxFetchInit };
    const fetcher: Fetcher = async (url, init) => {
      seen = { url, init };
      return resp({ content: [] });
    };
    await collect(callAuxiliaryModel({ cfg: cfg({ AUX_MODEL_PROTOCOL: "anthropic-messages", AUX_MODEL_EFFORT: "xhigh" }), turn, fetcher }));
    const body = JSON.parse(seen.init.body);
    assert.equal(body.thinking.type, "enabled");
    assert.equal(body.thinking.budget_tokens, 6144);
    assert.ok(body.max_tokens > body.thinking.budget_tokens);
  });
});

describe("protocol-specific response parsing", () => {
  it("parses OpenAI Responses message content and function calls", async () => {
    const fetcher: Fetcher = async () => resp({
      output: [
        { type: "message", content: [{ type: "output_text", text: "hello " }, { type: "text", text: "world" }] },
        { type: "function_call", call_id: "fc_1", name: "lookup", arguments: '{"q":1}' },
      ],
    });
    const events = await collect(callAuxiliaryModel({
      cfg: cfg({ AUX_MODEL_PROTOCOL: "openai-responses" }),
      turn,
      fetcher,
    }));
    assert.deepEqual(events[0], { type: "text", text: "hello world" });
    const calls = (events[1] as { calls: Array<{ id: string; name: string; argsObject: Record<string, unknown> }> }).calls;
    assert.equal(calls[0].id, "fc_1");
    assert.equal(calls[0].name, "lookup");
    assert.deepEqual(calls[0].argsObject, { q: 1 });
    assert.deepEqual(events[2], { type: "done", stopReason: "tool_calls" });
  });

  it("parses Anthropic content text and tool_use with stop_reason=tool_use", async () => {
    const fetcher: Fetcher = async () => resp({
      content: [
        { type: "text", text: "thinking " },
        { type: "text", text: "done" },
        { type: "tool_use", id: "tu_1", name: "write", input: { file: "a.txt" } },
      ],
      stop_reason: "tool_use",
    });
    const events = await collect(callAuxiliaryModel({
      cfg: cfg({ AUX_MODEL_PROTOCOL: "anthropic-messages" }),
      turn,
      fetcher,
    }));
    assert.deepEqual(events[0], { type: "text", text: "thinking done" });
    const calls = (events[1] as { calls: Array<{ id: string; name: string; argsObject: Record<string, unknown> }> }).calls;
    assert.equal(calls[0].id, "tu_1");
    assert.equal(calls[0].name, "write");
    assert.deepEqual(calls[0].argsObject, { file: "a.txt" });
    assert.deepEqual(events[2], { type: "done", stopReason: "tool_calls" });
  });

  it("Anthropic stop_reason=end_turn with no tool_use yields stop", async () => {
    const fetcher: Fetcher = async () => resp({ content: [{ type: "text", text: "final" }], stop_reason: "end_turn" });
    const events = await collect(callAuxiliaryModel({
      cfg: cfg({ AUX_MODEL_PROTOCOL: "anthropic-messages" }),
      turn,
      fetcher,
    }));
    assert.deepEqual(events, [
      { type: "text", text: "final" },
      { type: "done", stopReason: "stop" },
    ]);
  });
});

describe("aux model error redaction", () => {
  it("redacts URL, bearer token and x-api-key from all protocols", async () => {
    for (const protocol of ["openai-chat", "openai-responses", "anthropic-messages"] as AuxModelProtocol[]) {
      const c = cfg({ AUX_MODEL_PROTOCOL: protocol, AUX_MODEL_API_KEY: "sk-super-secret-xyz" });
      const errText = `failed at http://127.0.0.1:11434/v1 with Bearer sk-super-secret-xyz and x-api-key: sk-super-secret-xyz`;
      const fetcher: Fetcher = async () => { throw new Error(errText); };
      const events = await collect(callAuxiliaryModel({ cfg: c, turn, fetcher }));
      const text = (events[0] as { text: string }).text;
      assert.equal(text.includes("sk-super-secret-xyz"), false, protocol);
      assert.equal(text.includes("http://127.0.0.1:11434/v1"), false, protocol);
      assert.equal(text.includes("127.0.0.1"), false, protocol);
      assert.equal(events[1]!.type, "done");
    }
  });

  it("testAuxiliaryModel redacts error details", async () => {
    const c = cfg({ AUX_MODEL_API_KEY: "sk-secret-99" });
    const fetcher: Fetcher = async () => { throw new Error("connect http://127.0.0.1:11434/v1 with sk-secret-99"); };
    const result = await testAuxiliaryModel(c, fetcher);
    assert.equal(result.ok, false);
    assert.equal((result.error ?? "").includes("sk-secret-99"), false);
    assert.equal((result.error ?? "").includes("http://127.0.0.1:11434/v1"), false);
    assert.equal(typeof result.latencyMs, "number");
  });

  it("redacts user:pass@ credentials embedded in a URL", async () => {
    const c = cfg();
    const fetcher: Fetcher = async () => {
      throw new Error("request to https://admin:hunter2@proxy.internal.example/v1 failed");
    };
    const events = await collect(callAuxiliaryModel({ cfg: c, turn, fetcher }));
    const text = (events[0] as { text: string }).text;
    assert.equal(text.includes("hunter2"), false);
    assert.equal(text.includes("admin:hunter2@"), false);
    assert.equal(text.includes("https://admin:hunter2@proxy.internal.example/v1"), false);
  });

  it("testAuxiliaryModel redacts URL credentials, tokens and IPs", async () => {
    const c = cfg({ AUX_MODEL_API_KEY: "sk-secret-99" });
    const fetcher: Fetcher = async () => {
      throw new Error("call https://user:pass@10.20.30.40:8443/v1?token=tok-abc failed");
    };
    const result = await testAuxiliaryModel(c, fetcher);
    const err = result.error ?? "";
    assert.equal(err.includes("user:pass@"), false);
    assert.equal(err.includes("user:pass"), false);
    assert.equal(err.includes("10.20.30.40"), false);
    assert.equal(err.includes("tok-abc"), false);
  });
});

describe("testAuxiliaryModel", () => {
  it("sends a minimal probe using the selected protocol and reports status", async () => {
    let seen!: { url: string; init: AuxFetchInit };
    const fetcher: Fetcher = async (url, init) => {
      seen = { url, init };
      return resp({ choices: [{ message: { content: "pong" } }] });
    };
    const c = cfg({ AUX_MODEL_PROTOCOL: "openai-responses" });
    const result = await testAuxiliaryModel(c, fetcher);
    assert.equal(result.ok, true);
    assert.equal(result.status, 200);
    assert.equal(result.model, "aux-local");
    assert.equal(seen.url, "http://127.0.0.1:11434/v1/responses");
    const body = JSON.parse(seen.init.body);
    assert.equal(body.input, "ping");
  });

  it("reports non-ok HTTP status without leaking endpoint", async () => {
    const fetcher: Fetcher = async () => resp({}, false, 401);
    const result = await testAuxiliaryModel(cfg(), fetcher);
    assert.equal(result.ok, false);
    assert.equal(result.status, 401);
    assert.equal((result.error ?? "").includes("401"), true);
    assert.equal((result.error ?? "").includes("127.0.0.1"), false);
  });

  it("overrides the probed model via third argument without mutating cfg", async () => {
    let seen!: { url: string; init: AuxFetchInit };
    const fetcher: Fetcher = async (url, init) => {
      seen = { url, init };
      return resp({ choices: [{ message: { content: "pong" } }] });
    };
    const c = cfg();
    const result = await testAuxiliaryModel(c, fetcher, "candidate-model-42");
    assert.equal(result.ok, true);
    assert.equal(result.model, "candidate-model-42");
    assert.equal(JSON.parse(seen.init.body).model, "candidate-model-42");
    // The caller's config must remain untouched.
    assert.equal(c.auxModelId, "aux-local");
  });

  it("keeps legacy two-argument signature compatible", async () => {
    let seen!: { url: string; init: AuxFetchInit };
    const fetcher: Fetcher = async (url, init) => {
      seen = { url, init };
      return resp({ choices: [{ message: { content: "pong" } }] });
    };
    const c = cfg();
    const result = await testAuxiliaryModel(c, fetcher);
    assert.equal(result.model, "aux-local");
    assert.equal(JSON.parse(seen.init.body).model, "aux-local");
  });
});

describe("buildUpdatedPoolEnvContent aux key isolation", () => {
  it("writes protocol/effort but never the API key in pool state", () => {
    const content = "QUICK_TOKENS=t\n";
    const out = buildUpdatedPoolEnvContent(content, {
      activeKeys: ["t"],
      disabledKeys: [],
      keyLabels: {},
      keyAutoDisabled: {},
      lbStrategy: "round-robin",
      autoDisableExhaustedKeys: true,
      auxModelProtocol: "anthropic-messages",
      auxModelEffort: "max",
    });
    assert.match(out, /AUX_MODEL_PROTOCOL=anthropic-messages/);
    assert.match(out, /AUX_MODEL_EFFORT=max/);
    assert.equal(out.includes("AUX_MODEL_API_KEY"), false);
  });
});

describe("buildAuxiliaryToolSchemas", () => {
  const t = (name: string): NormalizedTool => ({ name, inputSchema: { type: "object" } });

  it("returns a copy of turn tools when outpost tools are disabled", async () => {
    const input = [t("a"), t("b")];
    const out = await buildAuxiliaryToolSchemas(input, false);
    assert.deepEqual(out.map((x) => x.name), ["a", "b"]);
    assert.notEqual(out, input);
  });

  it("merges outpost tools with turn tools winning on name collisions", async () => {
    const out = await buildAuxiliaryToolSchemas([t("read")], true, async () => [t("read"), t("list"), t("bash")]);
    assert.deepEqual(out.map((x) => x.name), ["read", "list", "bash"]);
    assert.equal(out.find((x) => x.name === "read")!.inputSchema.type, "object");
  });

  it("degrades to turn tools when outpost discovery fails", async () => {
    const out = await buildAuxiliaryToolSchemas([t("a")], true, async () => { throw new Error("no agent"); });
    assert.deepEqual(out.map((x) => x.name), ["a"]);
  });
});
