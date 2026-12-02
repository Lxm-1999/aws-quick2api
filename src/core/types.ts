export class GatewayError extends Error {
  readonly status: number;
  readonly code: string;
  readonly param?: string;
  retryAfter?: number;

  constructor(message: string, status = 500, code = "internal_error", param?: string, retryAfter?: number) {
    super(message);
    this.name = "GatewayError";
    this.status = status;
    this.code = code;
    this.param = param;
    if (typeof retryAfter === "number" && Number.isFinite(retryAfter) && retryAfter > 0) {
      this.retryAfter = Math.ceil(retryAfter);
    }
  }
}

export type LbStrategy = "quota-aware" | "least-busy" | "round-robin";

export type RoutedModelThinkingMode = "true" | "always" | "false";

export function parseRoutedModelThinkingMode(raw: unknown): RoutedModelThinkingMode {
  if (raw === false) return "false";
  if (raw === true) return "true";
  const val = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  if (val === "false" || val === "0" || val === "off" || val === "no") return "false";
  if (val === "always" || val === "force") return "always";
  return "true";
}

/** When the configurable auxiliary (OpenAI-compatible) model is used as a fallback. */
export type AuxModelTrigger = "errors" | "always";

export function parseAuxModelTrigger(raw: unknown): AuxModelTrigger {
  const val = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  return val === "always" ? "always" : "errors";
}

/** Wire protocol used when calling the configured auxiliary model. */
export type AuxModelProtocol = "openai-chat" | "openai-responses" | "anthropic-messages";

export function parseAuxModelProtocol(raw: unknown): AuxModelProtocol {
  const val = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  if (val === "openai-responses" || val === "responses") return "openai-responses";
  if (val === "anthropic-messages" || val === "anthropic" || val === "messages") return "anthropic-messages";
  return "openai-chat";
}

/** Reasoning level requested from the auxiliary model (`off` disables thinking entirely). */
export type AuxModelEffort = "off" | "low" | "medium" | "high" | "xhigh" | "max";

/**
 * Parse a reasoning level. Unset or unrecognized input means `off`: the fallback channel answers
 * when the primary path already failed, so it must not spend thinking budget unless asked to.
 */
export function parseAuxModelEffort(raw: unknown): AuxModelEffort {
  const val = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  if (val === "low" || val === "minimal") return "low";
  if (val === "medium") return "medium";
  if (val === "high") return "high";
  if (val === "xhigh") return "xhigh";
  if (val === "max") return "max";
  return "off";
}

export type SanitizeClientSystemPromptMode = "false" | "true" | "whitelist" | "strip";

export function parseSanitizeClientSystemPromptMode(raw: unknown): SanitizeClientSystemPromptMode {
  if (raw === true) return "true";
  if (raw === false) return "false";
  const val = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  if (val === "strip" || val === "drop") return "strip";
  if (val === "whitelist" || val === "slim") return "whitelist";
  if (val === "true" || val === "1" || val === "yes" || val === "sanitize") return "true";
  return "false";
}

export interface NormalizedTool {
  name: string;
  description?: string;
  inputSchema: Record<string, unknown>;
  /** OpenAI Responses API tool wire kind (defaults to `"function"`). */
  toolKind?: "function" | "custom" | "local_shell" | "shell";
  /** OpenAI Responses API namespace (used by Codex CLI for MCP / grouped tools). */
  toolNamespace?: string;
  /** Original unqualified tool name when bridged under a namespace prefix. */
  wireName?: string;
  /** Anthropic tool-search deferred tool flag (kept in whitelist, compacted in schema prompt). */
  deferLoading?: boolean;
}

export type NormalizedImage =
  | { url: string; dimension?: { width: number; height: number } }
  | { data: string; mimeType: string; dimension?: { width: number; height: number } };

export interface NormalizedFile {
  filename: string;
  mimeType: string;
  /** Base64-encoded raw bytes (without data: prefix). */
  data?: string;
  /** Remote http(s):// URL to fetch and upload out-of-band. */
  url?: string;
}

export interface NormalizedToolCall {
  id: string;
  name: string;
  argumentsJson: string;
  argsObject: Record<string, unknown>;
}

export interface NormalizedToolResult {
  toolCallId: string;
  name?: string;
  content: string;
  isError?: boolean;
  /** Images returned by the tool (inline base64 only; delivered to the parked SDK run). */
  images?: NormalizedImage[];
}

export type ToolChoiceMode =
  | "auto"
  | "none"
  | "required"
  | { type: "tool"; name: string };

/**
 * Pure protocol-parsed turn representation (decoupled from upstream `apiKey` selection).
 */
export interface ParsedProtocolTurn {
  requestedModel: string;
  rawBody: Record<string, unknown>;
  /** Deterministic or header-derived conversation key for local session ledger and replay. */
  conversationKey?: string;
  systemPrompt?: string;
  /** Gateway-generated JSON/JSON-Schema constraint bridged from `response_format` / `text.format` / `output_config.format` (preserved even when `SANITIZE_CLIENT_SYSTEM_PROMPT=strip`). */
  structuredOutputPrompt?: string;
  fullTranscriptText: string;
  /**
   * The client's transcript exactly as received, captured BEFORE ledger merging and compaction.
   * The session ledger must record from this, never from `fullTranscriptText`: compaction rewrites
   * that field, and storing the compacted text destroys the only durable copy of the history.
   */
  originalTranscriptText?: string;
  /** Whole stale turns dropped by deterministic compaction this turn (diagnostics only). */
  compactedBlocks?: number;
  /** Stale tool results shrunk to head+tail excerpts by compaction this turn (diagnostics only). */
  compactedExcerpts?: number;
  /** Transcript length after compaction; absent when compaction did not run. */
  compactedCharsAfter?: number;
  priorPrefixHash?: string;
  currentInputPrefixHash?: string;
  /** Number of completed assistant turns preceding the current user/tool input group. */
  priorAssistantTurns?: number;
  incrementalUserText?: string;
  images: NormalizedImage[];
  incrementalImages?: NormalizedImage[];
  files?: NormalizedFile[];
  incrementalFiles?: NormalizedFile[];
  tools: NormalizedTool[];
  /** Native cloud tools requested by caller (reserved for compatibility). */
  nativeSdkTools?: Array<"webSearch" | "webFetch">;
  toolChoice: ToolChoiceMode;
  trailingToolResults: NormalizedToolResult[];
  trailingUserText?: string;
  /** Images attached to the trailing user message that follows tool results. */
  trailingImages?: NormalizedImage[];
  stream: boolean;
  includeStreamUsage?: boolean;
  /** Client-requested stop sequences (`stop` on OpenAI, `stop_sequences` on Anthropic). */
  stopSequences?: string[];
  hasToolResults?: boolean;
  estimatedInputTokens: number;
  signal?: AbortSignal;
  /** Client identity (sub-key id or "master"); isolates warm/parked sessions between clients. */
  scope?: string;
  /**
   * Set by the server when the request is a client side call (sub-agent fork such as ZCode's goal
   * verifier or memory extractor) that shares the main conversation's session id. Side calls must
   * never write to, merge from, or recover keys through the session ledger.
   */
  sideCall?: boolean;
}

export interface TurnTokenMetrics {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  /** Total tokens reported by AWS Quick (`total_tokens`, or sum of input/output/cache). */
  totalTokens?: number;
  /** Upstream model context window reported by AWS Quick `turn_usage` (e.g. `1000000`). */
  contextWindow?: number;
  /** Upstream context occupancy percentage (0–100, 1 decimal place). */
  contextPercent?: number;
  reasoningTokens?: number;
  /** Actual upstream model routed by AWS Quick (e.g. `us.anthropic.claude-sonnet-5-5`). */
  resolvedModel?: string;
}

export type GatewayStreamEvent =
  | { type: "reset" }
  | { type: "thinking"; text: string; lateRoutingCorrection?: boolean; actualRoutedModel?: string }
  | { type: "text"; text: string }
  | { type: "tool_call_start"; index: number; id: string; name: string }
  | { type: "tool_call_delta"; index: number; id: string; argumentsDelta: string }
  | { type: "tool_call_end"; index: number; call: NormalizedToolCall }
  | { type: "tool_calls"; calls: NormalizedToolCall[] }
  | { type: "usage"; metrics: TurnTokenMetrics }
  | { type: "done"; stopReason: "stop" | "tool_calls" | "length" | "stop_sequence"; stopSequence?: string };

export type AuthFailureCategory = "account_suspended" | "token_revoked";

export interface AutoDisabledState {
  /** `quota`: ran out of quota (recovers by itself); `auth`: upstream rejected the key (needs a manual re-check). */
  kind: "quota" | "auth";
  reason: string;
  /** Epoch ms of the expected recovery (billing cycle end), when known. */
  resetAtMs?: number;
  /** True when OIDC refresh token / client registration was permanently revoked (`invalid_grant`, etc.) or account suspended. */
  permanent?: boolean;
  /** Distinguishes an AWS-suspended account (`403 sso-oauth:CreateToken`) from a revocable/re-authable token error (`400 invalid_grant`). */
  authFailureCategory?: AuthFailureCategory;
}

export type TrustProxyPolicy = "loopback" | "private" | "cloudflare" | "all" | "off" | (string & {});

export interface GatewayConfig {
  host: string;
  port: number;
  /** Trust proxy headers policy: "loopback" (default), "private" (Docker/LAN), "cloudflare", "all" (private+Cloudflare), "off", or comma-separated proxy IPs/CIDRs. */
  trustProxy?: TrustProxyPolicy;
  gatewayTokens: Set<string>;
  /** Dedicated admin console password. If unset the admin console is disabled (never falls back to client tokens). */
  adminPassword?: string;
  /** Mount the optional Web Console & `/v1/admin/*` management API (default `true`; set `false` for pure headless proxy). */
  enableDashboard: boolean;
  /** Custom URL path for the management console (default `/dashboard`, e.g. `/adm-7f3c9a`). */
  dashboardPath: string;
  quickTokens: string[];
  disabledQuickTokens: string[];
  /** Disabled base model IDs persisted in `.env` as `DISABLED_MODELS`. */
  disabledModels: string[];
  /** Optional `slotId:label` map persisted in `.env` as `KEY_LABELS`. */
  keyLabels: Record<string, string>;
  /** Optional per-credential HTTP/HTTPS proxy URLs keyed by slotId (`KEY_PROXIES`). */
  keyProxies: Record<string, string>;
  /** Optional global default AWS Quick custom agent ID (`CHAT_AGENT_ID`) to bypass default built-in prompt/device checks. */
  chatAgentId?: string;
  /** Automatically discover or create & bind a minimal coding agent per account (`AUTO_ENSURE_CODING_AGENT`, default true). */
  autoEnsureCodingAgent?: boolean;
  /** Merge discovered headless-outpost local tool schemas into the tool-bridge prompt and streaming whitelist (`OUTPOST_LOCAL_TOOLS_ENABLED`, default false). */
  outpostLocalToolsEnabled: boolean;
  /** Gateway-side execution of model-emitted outpost tool calls with result feedback (`OUTPOST_LOCAL_TOOLS_EXECUTE`, default false). Requires `outpostLocalToolsEnabled`; outpost tools are never handed to ZCode. */
  outpostLocalToolsExecute: boolean;
  /** Optional auxiliary OpenAI-compatible model fallback for plain text / local tool calls when upstream accounts are unavailable. Default off (`AUX_MODEL_ENABLED`). */
  auxModelEnabled: boolean;
  /** OpenAI-compatible chat/completions base URL of the auxiliary model (`AUX_MODEL_BASE_URL`). */
  auxModelBaseUrl: string;
  /** API key for the auxiliary model; env-only, never logged or returned to clients (`AUX_MODEL_API_KEY`, default `none`). */
  auxModelApiKey: string;
  /** Auxiliary endpoint protocol (`AUX_MODEL_PROTOCOL`, default `openai-chat`). */
  auxModelProtocol: AuxModelProtocol;
  /** Reasoning effort for the auxiliary model (`AUX_MODEL_EFFORT`, default `medium`; `off` disables thinking). */
  auxModelEffort: AuxModelEffort;
  /** Model id sent to the auxiliary endpoint (`AUX_MODEL_ID`, default `aux-local`). */
  auxModelId: string;
  /** When the auxiliary model may answer (`AUX_MODEL_TRIGGER`): `errors` (default) or `always`. */
  auxModelTrigger: AuxModelTrigger;
  /** Request timeout in ms (`AUX_MODEL_TIMEOUT_MS`, default 60000). */
  auxModelTimeoutMs: number;
  /** Max characters of auxiliary text emitted to the client (`AUX_MODEL_MAX_OUTPUT_CHARS`, default 12000). */
  auxModelMaxOutputChars: number;
  /** Optional default instructions template used when auto-creating custom agents (`CUSTOM_AGENT_PROMPT`). */
  customAgentPrompt?: string;
  /** Optional client `systemPrompt` handling (`SANITIZE_CLIENT_SYSTEM_PROMPT`, default `"false"`): `"false"` = verbatim passthrough on plain chat + minimal conflicting CLI/IDE identity removal on tool turns, `"true"` = soften IDE anti-bypass wrappers & fold high-risk skill descriptions while preserving rules, `"whitelist"` = extract ONLY workspace env (`cwd`/platform) + user project rules (`CLAUDE.md`/`AGENTS.md`/`.cursor/rules`) + `ToolSearch` index from heavy coding IDE/CLI wrappers while keeping custom business API prompts intact, `"strip"` = drop client system prompt keeping only tool schemas & JSON constraints. */
  sanitizeClientSystemPrompt?: SanitizeClientSystemPromptMode;
  /** Emit routed model & thinking effort header in thinking/reasoning block (`SHOW_ROUTED_MODEL_IN_THINKING`, default `"true"`: `"true"` | `"always"` | `"false"`). */
  showRoutedModelInThinking?: RoutedModelThinkingMode;
  /** Optional per-credential AWS Quick custom agent IDs keyed by slotId (`KEY_CHAT_AGENT_IDS`). */
  keyChatAgentIds?: Record<string, string>;
  /** Optional per-credential import timestamps (epoch ms) keyed by slotId (`KEY_ADDED_AT`). */
  keyAddedAt?: Record<string, number>;
  /** Persisted auto-disable state per slot (`KEY_AUTO_DISABLED`), so recovery survives restarts. */
  keyAutoDisabled?: Record<string, AutoDisabledState>;
  lbStrategy: LbStrategy;
  /** Automatically disable/trip accounts that run out of quota or return 401/402. */
  autoDisableExhaustedKeys: boolean;
  /** Privacy mode: when true, enables native AWS Quick incognito mode (default true). */
  incognitoMode: boolean;
  envFilePath?: string;
  /** Directory for persistent runtime state (`gateway-keys.json`, `admin-session.key`, `usage-ledger.json`). */
  dataDir?: string;
  /** Where the overview ledger (metadata only, no conversation text) is persisted; unset = memory only. */
  usageLedgerFile?: string;
  /** Record the client IP in the overview ledger (default `true`). */
  recordClientIp?: boolean;
  runIdleTimeoutMs: number;
  runMaxTimeoutMs: number;
  warmSessionTtlMs: number;
  /** Max idle lifetime for a parked/shared WebSocket (default 30 min; `PARKED_WS_IDLE_TTL_MS`). */
  parkedWsIdleTtlMs?: number;
  maxWarmSessions: number;
  keyCooldownMs: number;
  /** Max concurrent in-flight turns per upstream account (`MAX_INFLIGHT_PER_KEY`, default 4). */
  maxInflightPerSlot?: number;
  /** Max 429 rate-limit backoff ceiling in ms (`RATE_LIMIT_COOLDOWN_MAX_MS`, default 300000). */
  rateLimitCooldownMaxMs?: number;
  /** Default max in-flight requests per managed client key when the key has no own limit (0 = unlimited). */
  clientKeyMaxConcurrent: number;
  maxBodyBytes: number;
}
