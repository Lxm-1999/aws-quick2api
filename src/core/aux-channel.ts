/**
 * Structured auxiliary model channel settings.
 *
 * The gateway treats OAuth accounts as traffic only. This object is the gateway-owned upstream
 * channel used when those accounts are unavailable. It follows the new-api "channel" mental model:
 * connection, protocol, model list, capability metadata and reasoning policy in one object.
 *
 * Security boundary: `apiKey` is runtime-only. It is never parsed from channel JSON,
 * serialized into `AUX_MODEL_SETTINGS_JSON`, returned by admin APIs, or written to logs.
 */
import {
  parseAuxModelEffort,
  parseAuxModelProtocol,
  parseAuxModelTrigger,
  type AuxModelEffort,
  type AuxModelProtocol,
  type AuxModelTrigger,
} from "./types.js";

export interface AuxChannelInputTypes {
  text: boolean;
  image: boolean;
  video: boolean;
  audio: boolean;
  pdf: boolean;
}

export interface AuxChannelCapabilities {
  structuredOutput: boolean;
  nativeWebSearch: boolean;
  systemMessagesInConversation: boolean;
}

export interface AuxChannelModel {
  id: string;
  enabled: boolean;
  contextWindow?: number;
  maxOutputTokens?: number;
  inputTypes?: Partial<AuxChannelInputTypes>;
  capabilities?: Partial<AuxChannelCapabilities>;
}

export interface AuxChannelSettings {
  enabled: boolean;
  providerType: string;
  baseUrl: string;
  apiKey?: string;
  protocol: AuxModelProtocol;
  models: AuxChannelModel[];
  modelId: string;
  smartConfigEnabled: boolean;
  contextWindow?: number;
  maxOutputTokens?: number;
  inputTypes: AuxChannelInputTypes;
  capabilities: AuxChannelCapabilities;
  reasoningLevels: AuxModelEffort[];
  reasoningParamMapping: string;
  trigger: AuxModelTrigger;
  timeoutMs: number;
  maxOutputChars: number;
}

export const AUX_REASONING_LEVELS: readonly AuxModelEffort[] = [
  "off", "low", "medium", "high", "xhigh", "max",
];

export const DEFAULT_AUX_REASONING_MAPPING = `{
  "enable_thinking": reasoningLevel != "off",
  "reasoning_effort": reasoningLevel == "off" ? "none" : reasoningLevel,
  "reasoning": {
    "effort": reasoningLevel == "off" ? "none" : reasoningLevel
  }
}`;

export const DEFAULT_AUX_INPUT_TYPES: AuxChannelInputTypes = {
  text: true, image: false, video: false, audio: false, pdf: false,
};

export const DEFAULT_AUX_CAPABILITIES: AuxChannelCapabilities = {
  structuredOutput: false, nativeWebSearch: false, systemMessagesInConversation: false,
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function bool(value: unknown, fallback: boolean): boolean {
  if (typeof value === "boolean") return value;
  if (value === "true" || value === "1") return true;
  if (value === "false" || value === "0") return false;
  return fallback;
}

function positiveInt(value: unknown, fallback?: number): number | undefined {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) return Math.floor(value);
  if (typeof value === "string" && value.trim() && Number.isFinite(Number(value)) && Number(value) > 0) {
    return Math.floor(Number(value));
  }
  return fallback;
}

/** Like positiveInt but accepts 0, which means "no limit" for fields such as maxOutputChars. */
function nonNegativeInt(value: unknown, fallback: number): number {
  if (typeof value === "number" && Number.isFinite(value) && value >= 0) return Math.floor(value);
  if (typeof value === "string" && value.trim() && Number.isFinite(Number(value)) && Number(value) >= 0) {
    return Math.floor(Number(value));
  }
  return fallback;
}

function text(value: unknown, fallback: string): string {
  return typeof value === "string" ? value.trim() : fallback;
}

function parseInputTypes(value: unknown, fallback: AuxChannelInputTypes): AuxChannelInputTypes {
  if (!isRecord(value)) return { ...fallback };
  return {
    text: bool(value.text, fallback.text),
    image: bool(value.image, fallback.image),
    video: bool(value.video, fallback.video),
    audio: bool(value.audio, fallback.audio),
    pdf: bool(value.pdf, fallback.pdf),
  };
}

function parseCapabilities(value: unknown, fallback: AuxChannelCapabilities): AuxChannelCapabilities {
  if (!isRecord(value)) return { ...fallback };
  return {
    structuredOutput: bool(value.structuredOutput, fallback.structuredOutput),
    nativeWebSearch: bool(value.nativeWebSearch, fallback.nativeWebSearch),
    systemMessagesInConversation: bool(value.systemMessagesInConversation, fallback.systemMessagesInConversation),
  };
}

function parseModel(value: unknown, fallback?: AuxChannelModel): AuxChannelModel | undefined {
  if (typeof value === "string") {
    const id = value.trim();
    return id ? { id, enabled: true } : undefined;
  }
  if (!isRecord(value)) return fallback ? { ...fallback } : undefined;
  const id = text(value.id, fallback?.id ?? "");
  if (!id) return undefined;
  return {
    id,
    enabled: bool(value.enabled, fallback?.enabled ?? true),
    ...(positiveInt(value.contextWindow, fallback?.contextWindow) !== undefined
      ? { contextWindow: positiveInt(value.contextWindow, fallback?.contextWindow) }
      : {}),
    ...(positiveInt(value.maxOutputTokens, fallback?.maxOutputTokens) !== undefined
      ? { maxOutputTokens: positiveInt(value.maxOutputTokens, fallback?.maxOutputTokens) }
      : {}),
    ...(isRecord(value.inputTypes)
      ? { inputTypes: parseInputTypes(value.inputTypes, DEFAULT_AUX_INPUT_TYPES) }
      : {}),
    ...(isRecord(value.capabilities)
      ? { capabilities: parseCapabilities(value.capabilities, DEFAULT_AUX_CAPABILITIES) }
      : {}),
  };
}

function parseLevels(value: unknown, fallback: AuxModelEffort[]): AuxModelEffort[] {
  if (!Array.isArray(value)) return [...fallback];
  const seen = new Set<AuxModelEffort>();
  const out: AuxModelEffort[] = [];
  for (const raw of value) {
    if (typeof raw !== "string") continue;
    const level = parseAuxModelEffort(raw);
    if (seen.has(level)) continue;
    seen.add(level);
    out.push(level);
  }
  return out.length > 0 ? out : [...fallback];
}

/**
 * Console-facing defaults. These are what a fresh install shows in the fallback channel form:
 * a reachable free OpenAI-compatible endpoint, smart config on, reasoning off (no thinking tokens
 * spent on a fallback reply), and no truncation. Env vars still win wherever they are set.
 */
export const DEFAULT_AUX_CHANNEL_BASE_URL = "https://apihub.agnes-ai.com/v1";
export const DEFAULT_AUX_CHANNEL_MODEL_ID = "agnes-3.0-flash";
export const DEFAULT_AUX_CHANNEL_CONTEXT_WINDOW = 512_000;
export const DEFAULT_AUX_CHANNEL_MAX_OUTPUT_TOKENS = 64_000;

export function defaultAuxChannelSettings(): AuxChannelSettings {
  return {
    enabled: true,
    providerType: "",
    baseUrl: DEFAULT_AUX_CHANNEL_BASE_URL,
    apiKey: "none",
    protocol: "openai-chat",
    models: [{ id: DEFAULT_AUX_CHANNEL_MODEL_ID, enabled: true }],
    modelId: DEFAULT_AUX_CHANNEL_MODEL_ID,
    smartConfigEnabled: true,
    contextWindow: DEFAULT_AUX_CHANNEL_CONTEXT_WINDOW,
    maxOutputTokens: DEFAULT_AUX_CHANNEL_MAX_OUTPUT_TOKENS,
    inputTypes: { ...DEFAULT_AUX_INPUT_TYPES },
    capabilities: { ...DEFAULT_AUX_CAPABILITIES },
    reasoningLevels: [...AUX_REASONING_LEVELS] as AuxModelEffort[],
    reasoningParamMapping: DEFAULT_AUX_REASONING_MAPPING,
    trigger: "errors",
    timeoutMs: 60_000,
    // 0 = never truncate the fallback reply.
    maxOutputChars: 0,
  };
}

/**
 * Parse a channel object. `fallback` carries flat-env values so existing AUX_MODEL_* settings keep
 * working when no structured JSON exists. Unknown fields are ignored; bad values fall back safely.
 */
export function parseAuxChannelSettings(
  raw: unknown,
  fallback: Partial<AuxChannelSettings> = {},
): AuxChannelSettings {
  const base = defaultAuxChannelSettings();
  const merged: AuxChannelSettings = {
    ...base,
    ...fallback,
    inputTypes: { ...base.inputTypes, ...(fallback.inputTypes ?? {}) },
    capabilities: { ...base.capabilities, ...(fallback.capabilities ?? {}) },
    reasoningLevels: fallback.reasoningLevels ? [...fallback.reasoningLevels] : [...base.reasoningLevels],
    models: fallback.models ? fallback.models.map((m) => ({ ...m })) : [],
  };
  if (!isRecord(raw)) return merged;

  const models = Array.isArray(raw.models)
    ? raw.models.map((m) => parseModel(m)).filter((m): m is AuxChannelModel => Boolean(m))
    : merged.models;
  const firstEnabled = models.find((m) => m.enabled)?.id;
  const explicitModelId = typeof raw.modelId === "string" ? raw.modelId.trim() : "";
  const modelId = explicitModelId || firstEnabled || merged.modelId;
  const normalizedModels = models.length > 0
    ? models
    : modelId
      ? [{ id: modelId, enabled: true }]
      : [];

  return {
    enabled: bool(raw.enabled, merged.enabled),
    providerType: text(raw.providerType, merged.providerType),
    baseUrl: text(raw.baseUrl, merged.baseUrl).replace(/\/+$/, ""),
    // API keys are environment-only. Never trust a key embedded in AUX_MODEL_SETTINGS_JSON.
    apiKey: merged.apiKey,
    protocol: raw.protocol === undefined ? merged.protocol : parseAuxModelProtocol(raw.protocol),
    models: normalizedModels,
    modelId,
    smartConfigEnabled: bool(raw.smartConfigEnabled, merged.smartConfigEnabled),
    ...(positiveInt(raw.contextWindow, merged.contextWindow) !== undefined
      ? { contextWindow: positiveInt(raw.contextWindow, merged.contextWindow) }
      : {}),
    ...(positiveInt(raw.maxOutputTokens, merged.maxOutputTokens) !== undefined
      ? { maxOutputTokens: positiveInt(raw.maxOutputTokens, merged.maxOutputTokens) }
      : {}),
    inputTypes: parseInputTypes(raw.inputTypes, merged.inputTypes),
    capabilities: parseCapabilities(raw.capabilities, merged.capabilities),
    reasoningLevels: parseLevels(raw.reasoningLevels, merged.reasoningLevels),
    reasoningParamMapping: typeof raw.reasoningParamMapping === "string"
      ? raw.reasoningParamMapping
      : merged.reasoningParamMapping,
    trigger: raw.trigger === undefined ? merged.trigger : parseAuxModelTrigger(raw.trigger),
    timeoutMs: positiveInt(raw.timeoutMs, merged.timeoutMs) ?? merged.timeoutMs,
    maxOutputChars: nonNegativeInt(raw.maxOutputChars, merged.maxOutputChars ?? 0),
  };
}

/** Merge a partial admin/test patch into an existing channel without losing unspecified fields. */
export function mergeAuxChannelSettings(
  base: AuxChannelSettings,
  patch: Partial<AuxChannelSettings>,
): AuxChannelSettings {
  return parseAuxChannelSettings(patch, base);
}

/** Serialize the persistable part of the channel. API keys are deliberately omitted. */
export function serializeAuxChannelSettings(settings: AuxChannelSettings): string {
  const { apiKey: _apiKey, ...persistable } = settings;
  void _apiKey;
  return JSON.stringify(persistable);
}

/** Strip credentials embedded in a URL before returning it to the console. */
export function redactUrlCredentials(url: string): string {
  if (!url) return url;
  try {
    const parsed = new URL(url);
    if (parsed.username || parsed.password) {
      parsed.username = "";
      parsed.password = "";
      return parsed.toString().replace(/\/+$/, "");
    }
  } catch {
    // Keep the original value when it is not a fully formed URL.
  }
  return url;
}

/** Public channel view used by admin APIs; never contains a key or URL credentials. */
export function toPublicAuxChannelSettings(settings: AuxChannelSettings): Omit<AuxChannelSettings, "apiKey"> {
  const { apiKey: _apiKey, ...rest } = settings;
  void _apiKey;
  return { ...rest, baseUrl: redactUrlCredentials(rest.baseUrl) };
}

/**
 * Resolve the model that should be used for an auxiliary request. A per-model enabled flag never
 * changes the wire model id; it only decides which configured model is picked by default.
 */
export function resolveAuxModel(settings: AuxChannelSettings, requestedId?: string): AuxChannelModel | undefined {
  const models = settings.models.filter((m) => m.enabled && m.id);
  if (requestedId) {
    return models.find((m) => m.id === requestedId) ?? { id: requestedId, enabled: true };
  }
  return models.find((m) => m.id === settings.modelId) ?? models[0];
}
