import crypto from "node:crypto";
import { DESKTOP_CAPABILITIES } from "../aws-quick/ws-transport.js";
import type { QuickAttachment } from "./media-utils.js";
import { buildTraceparent } from "./turn-protocol-state.js";
import type { ParsedProtocolTurn } from "./types.js";

export interface OutboundEditBranch {
  originalMessageId: string;
  rootSessionId: string;
  threadId: string;
}

export interface OutboundTurnFrameParams {
  chunkText: string;
  msgId: string;
  isFinal: boolean;
  isInternalRephraseCall: boolean;
  webSearchEnabled: boolean;
  turn: ParsedProtocolTurn;
  agentMode: string;
  canonicalModel?: string;
  thinkingEffort?: string;
  explicitThinkingEffort?: boolean;
  chatAgentId?: string;
  effectiveCustomPrompt: string | null;
  attachments: QuickAttachment[];
  surfaceType: string;
  outpostId: string;
  appVersion: string;
  surfaceName: "web" | "desktop";
  threadId: string;
  isIncognito: boolean;
  hasThreadAttachments?: boolean;
  editBranch?: OutboundEditBranch;
}

export function resolveEffectiveThinkingEffort(params: {
  agentMode: string;
  thinkingEffort?: string;
  explicitThinkingEffort?: boolean;
  hasClientTools: boolean;
  isFinal?: boolean;
  isInternalRephraseCall?: boolean;
  rawBody?: Record<string, unknown>;
  requestedModel?: string;
  canonicalModel?: string;
}): string | undefined {
  const {
    agentMode,
    thinkingEffort,
    isFinal = true,
    isInternalRephraseCall = false,
  } = params;
  if (isInternalRephraseCall) return undefined;
  const effectiveAgentMode = isFinal ? agentMode : "fast";
  if (effectiveAgentMode === "fast") return "off";
  return thinkingEffort;
}

// ─── NOTE: optional effort controls (no-ops unless configured) ───────────────────────────
// Upstream v0.1.29 removed the smart-mode `low` cap and the implicit-adaptive heuristic, so the wire
// effort is now whatever the caller asked for. These knobs let an operator adjust the final value
// without forking the function body on every release:
//   · BALANCED_DEFAULT_EFFORT / SMART_TOOLS_DEFAULT_EFFORT — fill a default when the caller stated
//     no preference (`off`/unset). Unset = upstream behavior.
//   · EFFORT_SKIP_MAX_TOKENS_BELOW — with a tiny output budget, do not run top-tier thinking: the
//     reasoning block eats the whole budget and the body comes back empty.
//   · EFFORT_CEILING — cap the final wire effort, including a client-explicit `max`.
const WIRE_EFFORT_RANK = ["off", "low", "medium", "high", "max"];
const VALID_WIRE_EFFORTS = new Set(WIRE_EFFORT_RANK);

function envEffort(name: string): string | undefined {
  const v = process.env[name]?.trim().toLowerCase();
  return v && VALID_WIRE_EFFORTS.has(v) ? v : undefined;
}

/** Below this `max_tokens`, top-tier effort may be reduced. `0` disables the guard. */
const SMALL_BUDGET_TOKENS = (() => {
  const raw = Number.parseInt(process.env.EFFORT_SKIP_MAX_TOKENS_BELOW?.trim() || "", 10);
  return Number.isFinite(raw) && raw >= 0 ? raw : 256;
})();

function clientMaxTokens(rawBody: Record<string, unknown> | undefined): number | undefined {
  if (!rawBody) return undefined;
  for (const key of ["max_tokens", "max_completion_tokens", "max_output_tokens"]) {
    const v = rawBody[key];
    if (typeof v === "number" && Number.isFinite(v) && v > 0) return v;
  }
  return undefined;
}

/** Applies the optional overrides above on top of upstream's resolution. */
export function applyEffortOverrides(
  params: Parameters<typeof resolveEffectiveThinkingEffort>[0],
  resolved: string | undefined,
): string | undefined {
  let effort = resolved;

  // Fill a default only when the caller expressed no preference at all.
  if ((!effort || effort === "off") && !params.explicitThinkingEffort) {
    if (params.agentMode === "smart" && params.hasClientTools) {
      effort = envEffort("SMART_TOOLS_DEFAULT_EFFORT") ?? effort;
    } else if (params.agentMode === "balanced") {
      effort = envEffort("BALANCED_DEFAULT_EFFORT") ?? effort;
    }
  }

  // Small output budget: drop the top tiers so the answer has room to be written.
  if (effort && SMALL_BUDGET_TOKENS > 0 && params.isFinal !== false) {
    const budget = clientMaxTokens(params.rawBody);
    if (
      typeof budget === "number" &&
      budget < SMALL_BUDGET_TOKENS &&
      WIRE_EFFORT_RANK.indexOf(effort) > WIRE_EFFORT_RANK.indexOf("medium")
    ) {
      effort = "medium";
    }
  }

  const ceiling = envEffort("EFFORT_CEILING");
  if (!ceiling || !effort) return effort;
  return WIRE_EFFORT_RANK.indexOf(effort) > WIRE_EFFORT_RANK.indexOf(ceiling) ? ceiling : effort;
}

/** Convenience wrapper: upstream resolution + local overrides in one call. */
export function resolveThinkingEffort(
  params: Parameters<typeof resolveEffectiveThinkingEffort>[0],
): string | undefined {
  return applyEffortOverrides(params, resolveEffectiveThinkingEffort(params));
}

export function buildOutboundChatFrame(params: OutboundTurnFrameParams): Record<string, unknown> {
  const {
    chunkText,
    msgId,
    isFinal,
    isInternalRephraseCall,
    webSearchEnabled,
    turn,
    agentMode,
    canonicalModel,
    thinkingEffort,
    explicitThinkingEffort,
    chatAgentId,
    effectiveCustomPrompt,
    attachments,
    surfaceType,
    outpostId,
    appVersion,
    surfaceName,
    threadId,
    isIncognito,
    hasThreadAttachments,
    editBranch,
  } = params;

  const hasClientTools = turn.tools.length > 0 && turn.toolChoice !== "none";
  const wantsNativeWebSearch = Boolean(turn.nativeSdkTools?.includes("webSearch"));
  const forceWebSearchWithTools = process.env.WEB_SEARCH_WITH_CLIENT_TOOLS?.trim().toLowerCase() === "true";
  const effectiveWebSearch =
    isInternalRephraseCall || !isFinal
      ? false
      : wantsNativeWebSearch
        ? true
        : hasClientTools && !forceWebSearchWithTools
          ? false
          : webSearchEnabled;
  const effectiveAgentMode = isFinal ? agentMode : "fast";
  // Match official desktop capture: explicitly send `"off"` for `fast` mode instead of omitting
  // (including intermediate inline-chunk ack frames which run on `fast`).
  // For `smart` with client tools where the caller did NOT explicitly disable thinking,
  // default `"off"` to `"low"` so the model runs a minimal internal intent check (preventing
  // reflexive prompt-injection refusals on `<tool_call>` blocks) while keeping TTFT ~34% faster
  // than `"medium"` and avoiding visible thinking blocks. Explicit `none`/`disabled`/`off` is always honored.
  const effectiveThinkingEffort = resolveEffectiveThinkingEffort({
    agentMode,
    thinkingEffort,
    explicitThinkingEffort,
    hasClientTools,
    isFinal,
    isInternalRephraseCall,
    rawBody: turn.rawBody,
    requestedModel: turn.requestedModel,
    canonicalModel,
  });
  const effectiveDirectChat =
    hasClientTools && (!isFinal || (!hasThreadAttachments && attachments.length === 0 && !effectiveWebSearch));

  const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  const locale = process.env.AWS_QUICK_LOCALE?.trim() || "en";

  if (editBranch) {
    // Match official desktop `edit_message` capture while preserving `direct_chat` parity with `user_message`
    // so Retry/Edit on local client-tool turns never falls back into AWS Quick cloud workspace refusals.
    return {
      type: "edit_message",
      payload: {
        original_message_id: editBranch.originalMessageId,
        message_id: msgId,
        thread_id: editBranch.threadId,
        root_session_id: editBranch.rootSessionId,
        text: chunkText,
        surfaceType,
        outpostId,
        appVersion,
        ...(isIncognito ? { coding_agent_setup_card: 0 } : {}),
        activityType: "chat",
        surface: surfaceName,
        clientVersion: appVersion,
        cohort: "general_availability",
        ...(effectiveCustomPrompt ? { custom_prompt: effectiveCustomPrompt } : {}),
        ...(attachments.length > 0 ? { attachments } : {}),
        agent_mode: agentMode,
        ...(chatAgentId ? { chat_agent_id: chatAgentId } : {}),
        ...(effectiveThinkingEffort ? { thinking_effort: effectiveThinkingEffort } : {}),
        auto_routing: turn.requestedModel.trim().toLowerCase() === "auto",
        web_search_enabled: effectiveWebSearch,
        direct_chat: effectiveDirectChat,
        user_timezone: timezone,
        user_locale: locale,
      },
    };
  }

  const traceId = crypto.randomUUID();
  return {
    type: "user_message",
    payload: {
      traceId,
      traceparent: buildTraceparent(traceId),
      send_origin: "composer",
      had_physical_input: true,
      surfaceType,
      outpostId,
      appVersion,
      ...DESKTOP_CAPABILITIES,
      activityType: "chat",
      surface: surfaceName,
      clientVersion: appVersion,
      cohort: "general_availability",
      thread_id: threadId,
      text: chunkText,
      ...(isFinal && effectiveCustomPrompt ? { custom_prompt: effectiveCustomPrompt } : {}),
      ...(isFinal && attachments.length > 0 ? { attachments } : {}),
      message_id: msgId,
      agent_mode: effectiveAgentMode,
      ...(chatAgentId ? { chat_agent_id: chatAgentId } : {}),
      ...(effectiveThinkingEffort ? { thinking_effort: effectiveThinkingEffort } : {}),
      auto_routing: isFinal && turn.requestedModel.trim().toLowerCase() === "auto",
      web_search_enabled: effectiveWebSearch,
      // Enable `direct_chat` for client-tool turns without attachments or native web search so AWS Quick
      // skips cloud workspace orchestration and directly honors structured `<tool_call>` output.
      direct_chat: effectiveDirectChat,
      voice_mode: false,
      voice_id: "matthew",
      tts_speed: 1.1,
      ...(isIncognito ? { incognito: true } : {}),
      user_timezone: timezone,
      user_locale: locale,
    },
  };
}
