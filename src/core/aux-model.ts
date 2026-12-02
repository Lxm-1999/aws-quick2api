/**
 * Configurable auxiliary model fallback (OpenAI Chat / OpenAI Responses / Anthropic Messages).
 *
 * Upstream OAuth web accounts are treated as pure traffic: when an account is quota-limited,
 * model-restricted, or blocks a tool, the gateway can still complete a plain-text answer or a
 * local tool call through a locally configured model. Tools and memory stay in the gateway.
 *
 * The feature is OFF by default (`AUX_MODEL_ENABLED=false`) and never replaces a successful
 * upstream turn.
 */
import { redactSecrets } from "../utils/hash.js";
import {
  GatewayError,
  type AuxModelEffort,
  type GatewayConfig,
  type GatewayStreamEvent,
  type NormalizedTool,
  type NormalizedToolCall,
  type ParsedProtocolTurn,
} from "./types.js";
import {
  classifyUpstreamError,
  isLikelySoftRefusal,
  isPseudo200ContentFilterText,
} from "./upstream-errors.js";

/** Minimal response shape required from the HTTP client; structurally satisfied by the global `Response`. */
export interface AuxFetchResponse {
  ok: boolean;
  status: number;
  json(): Promise<unknown>;
}

export interface AuxFetchInit {
  method: string;
  headers: Record<string, string>;
  body: string;
  signal: AbortSignal;
}

/** Injectable HTTP client (defaults to native `fetch`) so tests never touch the network. */
export type AuxFetcher = (url: string, init: AuxFetchInit) => Promise<AuxFetchResponse>;

const defaultFetcher: AuxFetcher = async (url, init) => {
  return await fetch(url, {
    method: init.method,
    headers: init.headers,
    body: init.body,
    signal: init.signal,
  });
};

const FALLBACK_ERROR_CODES = new Set([
  "no_enabled_keys",
  "group_no_enabled_keys",
  "quota_exhausted",
  "rate_limit_exceeded",
  "model_not_available",
  "content_filter",
  "content_filtered",
]);

const TOOL_BLOCKED_RE = /\b(?:tool|function)\b[\s\S]{0,80}\b(?:blocked|denied|forbidden|disabled|not\s+(?:available|allowed|supported)|unavailable|rejected)\b/i;

/** Anthropic extended-thinking budget per effort tier (`off` disables thinking entirely). */
const AUX_THINKING_BUDGET: Record<AuxModelEffort, number> = {
  off: 0,
  low: 1024,
  medium: 2048,
  high: 4096,
  xhigh: 6144,
  max: 8192,
};

function toGatewayError(error: unknown): GatewayError {
  if (error instanceof GatewayError) return error;
  if (error instanceof Error) return new GatewayError(error.message, 502, "upstream_error");
  return new GatewayError(String(error ?? ""), 502, "upstream_error");
}

/**
 * Whether the auxiliary model may answer this failure.
 *
 * Gates: enabled, a complete channel (endpoint + non-placeholder API key), allowed trigger, and a
 * fallback-worthy error class. Client-side 400 payload/context errors and client aborts are never
 * redirected.
 *
 * The API key gate matters because the channel ships enabled: without a key every fallback would
 * replace the real upstream error with a second auth failure, hiding what actually went wrong.
 */
export function shouldUseAuxModel(error: unknown, cfg: GatewayConfig): boolean {
  if (cfg.auxModelEnabled !== true) return false;
  if (!cfg.auxModelBaseUrl?.trim()) return false;
  const key = (cfg.auxModelApiKey || "").trim();
  if (!key || key === "none") return false;
  if (cfg.auxModelTrigger !== "errors" && cfg.auxModelTrigger !== "always") return false;
  // No error object: only `always` permits a proactive attempt (callers still try upstream first).
  if (error === undefined || error === null) return cfg.auxModelTrigger === "always";

  const gwErr = toGatewayError(error);
  if (gwErr.status === 499 || gwErr.code === "client_aborted") return false;

  const cls = classifyUpstreamError(gwErr);
  // Oversized/invalid client payloads must stay as explicit 400s; never mask them with a fallback answer.
  if (cls.isPayloadOrContextSizeErr) return false;
  if (gwErr.status === 400 && gwErr.code === "invalid_request_error") return false;

  if (cfg.auxModelTrigger === "always") return true;

  const code = (gwErr.code || "").toLowerCase();
  if (FALLBACK_ERROR_CODES.has(code)) return true;
  if (TOOL_BLOCKED_RE.test(gwErr.message)) return true;
  if (isLikelySoftRefusal(gwErr.message) || isPseudo200ContentFilterText(gwErr.message)) return true;

  return (
    cls.isQuotaErr ||
    cls.isRateLimitErr ||
    cls.isAuthErr ||
    cls.isProxyOrConnErr ||
    cls.isSessionLifecycleErr ||
    cls.isTurnTimeoutErr
  );
}

/**
 * Build the OpenAI function-tool list for the auxiliary call.
 *
 * Turn tools win on name collisions. Outpost discovery is lazy and best-effort: any failure
 * (including no local agent) degrades to the caller's own tools without throwing.
 */
export async function buildAuxiliaryToolSchemas(
  turnTools: readonly NormalizedTool[],
  allowOutpostTools: boolean,
  loadOutpostTools?: () => Promise<NormalizedTool[]>,
): Promise<NormalizedTool[]> {
  const merged = new Map<string, NormalizedTool>();
  if (allowOutpostTools) {
    try {
      const loader =
        loadOutpostTools ??
        (async () => {
          const { getOutpostLocalToolDefinitions } = await import("../aws-quick/outpost-singleton.js");
          return await getOutpostLocalToolDefinitions();
        });
      for (const tool of await loader()) {
        if (tool && typeof tool.name === "string" && tool.name && !merged.has(tool.name)) {
          merged.set(tool.name, tool);
        }
      }
    } catch {
      // Outpost tools are optional; keep the caller's tools only.
    }
  }
  for (const tool of turnTools ?? []) {
    if (tool && typeof tool.name === "string" && tool.name) merged.set(tool.name, tool);
  }
  return [...merged.values()];
}

function normalizeToolCall(raw: unknown, index: number): NormalizedToolCall {
  const item = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const fn = item.function && typeof item.function === "object"
    ? (item.function as Record<string, unknown>)
    : {};
  const name = String(fn.name ?? item.name ?? "").trim() || `tool_${index}`;
  const id = String(item.id ?? "").trim() || `aux_call_${index}`;
  let rawArgs: unknown = fn.arguments ?? item.arguments ?? "{}";
  if (typeof rawArgs === "string") {
    const trimmed = rawArgs.trim();
    if (!trimmed) rawArgs = {};
    else {
      try {
        rawArgs = JSON.parse(trimmed) as unknown;
      } catch {
        rawArgs = { input: rawArgs };
      }
    }
  }
  if (!rawArgs || typeof rawArgs !== "object" || Array.isArray(rawArgs)) {
    rawArgs = { input: rawArgs };
  }
  const argsObject = rawArgs as Record<string, unknown>;
  return { id, name, argsObject, argumentsJson: JSON.stringify(argsObject) };
}

function normalizeToolCalls(raw: unknown): NormalizedToolCall[] {
  if (!Array.isArray(raw)) return [];
  return raw.map((call, idx) => normalizeToolCall(call, idx));
}

/** Redact secrets and strip any trace of the configured endpoint/key before an error reaches a client. */
function safeAuxErrorText(err: unknown, cfg: GatewayConfig, requestUrl?: string): string {
  let text = redactSecrets(err instanceof Error ? err.message : String(err ?? ""));
  const secrets = [cfg.auxModelApiKey, cfg.auxModelBaseUrl, requestUrl];
  for (const secret of secrets) {
    if (secret && secret !== "none") text = text.split(secret).join("[REDACTED]");
  }
  // Strip credentials embedded in any URL (user:pass@host), even when the host is not the
  // configured base URL. `redactSecrets` already covers the common http(s) form; this is a
  // second, scheme-agnostic pass so no user:info pair survives in a client-facing error.
  text = text.replace(/(\b[a-z][a-z0-9+.-]*:\/\/)[^/@\s]+@/gi, "$1[REDACTED]@");
  // Strip any IP address (IPv4 or bracketed IPv6) so server addresses never reach the client.
  text = text.replace(/\b(?:\d{1,3}\.){3}\d{1,3}\b|\[[0-9a-fA-F:]+\]/g, "[REDACTED]");
  // Strip token-bearing query parameters and auth headers.
  text = text.replace(/([?&](?:token|api[_-]?key|access[_-]?token|auth)=)[^&\s'"#]+/gi, "$1[REDACTED]");
  text = text.replace(/Bearer\s+\S+/gi, "Bearer [REDACTED]");
  text = text.replace(/(x-api-key\s*[:=]\s*)\S+/gi, "$1[REDACTED]");
  // Keep client-facing errors short and generic; upstream detail is logged server-side only.
  return `Auxiliary model request failed: ${text.slice(0, 300) || "unknown error"}`;
}

interface AuxRequest {
  url: string;
  init: AuxFetchInit;
}

/** Build the protocol-specific HTTP request for the auxiliary call. */
function buildAuxRequest(
  cfg: GatewayConfig,
  tools: readonly NormalizedTool[],
  system: string,
  userText: string,
  signal: AbortSignal,
): AuxRequest {
  const base = cfg.auxModelBaseUrl.replace(/\/+$/, "");
  const key = cfg.auxModelApiKey || "none";
  const effort = cfg.auxModelEffort;
  const bearerHeaders = {
    "content-type": "application/json",
    authorization: `Bearer ${key}`,
  };

  if (cfg.auxModelProtocol === "openai-responses") {
    const body: Record<string, unknown> = {
      model: cfg.auxModelId,
      instructions: system,
      input: userText,
      ...(effort !== "off" ? { reasoning: { effort } } : {}),
      ...(tools.length > 0
        ? {
            tools: tools.map((tool) => ({
              type: "function",
              name: tool.name,
              ...(tool.description ? { description: tool.description } : {}),
              parameters: tool.inputSchema ?? { type: "object", properties: {} },
            })),
          }
        : {}),
    };
    return {
      url: `${base}/responses`,
      init: { method: "POST", headers: bearerHeaders, body: JSON.stringify(body), signal },
    };
  }

  if (cfg.auxModelProtocol === "anthropic-messages") {
    const budget = AUX_THINKING_BUDGET[effort] ?? AUX_THINKING_BUDGET.medium;
    const messages = [{ role: "user", content: userText }];
    const body: Record<string, unknown> = {
      model: cfg.auxModelId,
      system,
      max_messages: messages.length,
      // max_tokens must stay strictly above the thinking budget.
      max_tokens: effort === "off" ? 4096 : budget + 2048,
      messages,
      ...(effort !== "off" ? { thinking: { type: "enabled", budget_tokens: budget } } : {}),
      ...(tools.length > 0
        ? {
            tools: tools.map((tool) => ({
              name: tool.name,
              ...(tool.description ? { description: tool.description } : {}),
              input_schema: tool.inputSchema ?? { type: "object", properties: {} },
            })),
          }
        : {}),
    };
    return {
      url: `${base}/messages`,
      init: {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-api-key": key,
          "anthropic-version": "2023-06-01",
        },
        body: JSON.stringify(body),
        signal,
      },
    };
  }

  // Default: OpenAI Chat Completions.
  const body: Record<string, unknown> = {
    model: cfg.auxModelId,
    messages: [
      { role: "system", content: system },
      { role: "user", content: userText },
    ],
    ...(effort !== "off" ? { reasoning_effort: effort } : {}),
    ...(tools.length > 0
      ? {
          tools: tools.map((tool) => ({
            type: "function",
            function: {
              name: tool.name,
              ...(tool.description ? { description: tool.description } : {}),
              parameters: tool.inputSchema ?? { type: "object", properties: {} },
            },
          })),
        }
      : {}),
  };
  return {
    url: `${base}/chat/completions`,
    init: { method: "POST", headers: bearerHeaders, body: JSON.stringify(body), signal },
  };
}

interface AuxReply {
  text: string;
  calls: NormalizedToolCall[];
  stopReason: "stop" | "tool_calls" | "length" | "stop_sequence";
}

function parseOpenAiChat(payload: unknown): AuxReply {
  const p = payload as {
    choices?: Array<{ message?: { content?: unknown; tool_calls?: unknown } }>;
  };
  const message = p?.choices?.[0]?.message;
  if (!message) throw new Error("Auxiliary model returned no choices.");
  const calls = normalizeToolCalls(message.tool_calls);
  const text = typeof message.content === "string" ? message.content : "";
  return { text, calls, stopReason: calls.length > 0 ? "tool_calls" : "stop" };
}

function parseOpenAiResponses(payload: unknown): AuxReply {
  const p = payload as { output?: unknown[] };
  const output = Array.isArray(p?.output) ? p.output : [];
  let text = "";
  const calls: NormalizedToolCall[] = [];
  for (const item of output) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    if (rec.type === "message") {
      const content = Array.isArray(rec.content) ? rec.content : [];
      for (const part of content) {
        if (!part || typeof part !== "object") continue;
        const pr = part as Record<string, unknown>;
        if ((pr.type === "output_text" || pr.type === "text" || pr.type === undefined) && typeof pr.text === "string") {
          text += pr.text;
        }
      }
    } else if (rec.type === "function_call") {
      calls.push(normalizeToolCall({
        id: rec.call_id ?? rec.id ?? `aux_call_${calls.length}`,
        name: rec.name ?? `tool_${calls.length}`,
        arguments: rec.arguments ?? "{}",
      }, calls.length));
    }
  }
  return { text, calls, stopReason: calls.length > 0 ? "tool_calls" : "stop" };
}

function parseAnthropicMessages(payload: unknown): AuxReply {
  const p = payload as { content?: unknown[]; stop_reason?: string };
  const content = Array.isArray(p?.content) ? p.content : [];
  let text = "";
  const calls: NormalizedToolCall[] = [];
  for (const block of content) {
    if (!block || typeof block !== "object") continue;
    const rec = block as Record<string, unknown>;
    if (rec.type === "text" && typeof rec.text === "string") text += rec.text;
    else if (rec.type === "tool_use") {
      calls.push(normalizeToolCall({
        id: rec.id ?? `aux_call_${calls.length}`,
        name: rec.name ?? `tool_${calls.length}`,
        arguments: rec.input ?? "{}",
      }, calls.length));
    }
  }
  const stopReason: AuxReply["stopReason"] =
    p?.stop_reason === "tool_use" || calls.length > 0 ? "tool_calls" : "stop";
  return { text, calls, stopReason };
}

function parseAuxReply(protocol: GatewayConfig["auxModelProtocol"], payload: unknown): AuxReply {
  if (protocol === "openai-responses") return parseOpenAiResponses(payload);
  if (protocol === "anthropic-messages") return parseAnthropicMessages(payload);
  return parseOpenAiChat(payload);
}

export interface AuxModelTestResult {
  ok: boolean;
  latencyMs: number;
  status: number;
  model?: string;
  error?: string;
}

/**
 * Send a minimal probe request to the configured auxiliary endpoint, honoring the selected
 * protocol. Used by the admin "test connection" action. Never persists anything, and the
 * returned error is fully redacted (no endpoint URL, API key or bearer token).
 *
 * An optional `modelId` overrides the probed model for this call only: the caller's `cfg` is
 * never mutated. This lets the admin route test one candidate model by cloning its config and
 * passing the candidate id here.
 */
export async function testAuxiliaryModel(
  cfg: GatewayConfig,
  fetcher: AuxFetcher = defaultFetcher,
  modelId?: string,
): Promise<AuxModelTestResult> {
  const probeModel = typeof modelId === "string" && modelId.trim() ? modelId.trim() : cfg.auxModelId;
  const probeCfg: GatewayConfig = probeModel === cfg.auxModelId ? cfg : { ...cfg, auxModelId: probeModel };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.max(1, probeCfg.auxModelTimeoutMs));
  const started = Date.now();
  let requestUrl = "";
  try {
    const request = buildAuxRequest(
      probeCfg,
      [],
      "You are a helpful assistant.",
      "ping",
      controller.signal,
    );
    requestUrl = request.url;
    const resp = await fetcher(request.url, request.init);
    const latencyMs = Date.now() - started;
    if (!resp.ok) {
      return {
        ok: false,
        latencyMs,
        status: resp.status,
        error: safeAuxErrorText(new Error(`Auxiliary model HTTP ${resp.status}.`), probeCfg, requestUrl),
      };
    }
    // Drain the body so protocol-level errors surface here rather than on the first real turn.
    await resp.json().catch(() => undefined);
    return { ok: true, latencyMs, status: resp.status, model: probeModel };
  } catch (err) {
    if (controller.signal.aborted) {
      return {
        ok: false,
        latencyMs: Date.now() - started,
        status: 0,
        error: safeAuxErrorText(new Error("Auxiliary model request timed out."), probeCfg, requestUrl),
      };
    }
    return {
      ok: false,
      latencyMs: Date.now() - started,
      status: 0,
      error: safeAuxErrorText(err, probeCfg, requestUrl),
    };
  } finally {
    clearTimeout(timer);
  }
}

export interface CallAuxiliaryModelParams {
  cfg: GatewayConfig;
  turn: Pick<ParsedProtocolTurn, "systemPrompt" | "fullTranscriptText" | "tools" | "signal">;
  /** Resolved tool schemas (turn tools + optional outpost tools). Defaults to `turn.tools`. */
  tools?: readonly NormalizedTool[];
  error?: unknown;
  /** Test seam; defaults to native `fetch`. */
  fetcher?: AuxFetcher;
}

/**
 * Call the auxiliary model non-streamingly and adapt its reply to the gateway event stream.
 * Emits at most one text chunk (capped by `auxModelMaxOutputChars`) and a final `done` event.
 */
export async function* callAuxiliaryModel(
  params: CallAuxiliaryModelParams,
): AsyncGenerator<GatewayStreamEvent, void, unknown> {
  const { cfg, fetcher = defaultFetcher } = params;
  const tools = params.tools ?? params.turn.tools ?? [];
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.max(1, cfg.auxModelTimeoutMs));
  const onClientAbort = () => controller.abort();
  const clientSignal = params.turn.signal;
  if (clientSignal) {
    if (clientSignal.aborted) controller.abort();
    else clientSignal.addEventListener("abort", onClientAbort, { once: true });
  }

  let requestUrl = "";
  try {
    const system = params.turn.systemPrompt?.trim() ||
      "You are a helpful assistant. Answer in plain text, or call one of the provided tools when needed.";
    const userText = params.turn.fullTranscriptText || "";
    const request = buildAuxRequest(cfg, tools, system, userText, controller.signal);
    requestUrl = request.url;
    const resp = await fetcher(request.url, request.init);
    if (!resp.ok) throw new Error(`Auxiliary model HTTP ${resp.status}.`);
    const payload = await resp.json() as unknown;
    const reply = parseAuxReply(cfg.auxModelProtocol, payload);

    // maxOutputChars <= 0 means "never truncate" — the fallback reply is passed through whole.
    const limit = cfg.auxModelMaxOutputChars;
    const text = limit > 0 ? reply.text.slice(0, limit) : reply.text;
    if (text) yield { type: "text", text };
    if (reply.calls.length > 0) {
      yield { type: "tool_calls", calls: reply.calls };
      yield { type: "done", stopReason: "tool_calls" };
    } else {
      yield { type: "done", stopReason: reply.stopReason };
    }
  } catch (err) {
    // A failed fallback must still produce a complete client stream, never leak the endpoint or key.
    yield { type: "text", text: safeAuxErrorText(err, cfg, requestUrl) };
    yield { type: "done", stopReason: "stop" };
  } finally {
    clearTimeout(timer);
    if (clientSignal) clientSignal.removeEventListener("abort", onClientAbort);
  }
}
