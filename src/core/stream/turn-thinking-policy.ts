import { resolveEffectiveThinkingEffort } from "../turn-frame-builder.js";
import type { ParsedProtocolTurn, RoutedModelThinkingMode } from "../types.js";

export interface TurnThinkingPolicyInput {
  turn: ParsedProtocolTurn;
  selection: {
    model: string;
    agentMode: "fast" | "balanced" | "smart" | "advanced";
    thinkingEffort?: string;
    explicitThinkingEffort?: boolean;
  };
  routedThinkingMode: RoutedModelThinkingMode;
  isInternalHelperCall: boolean;
  prependThinkingRetrySeparator: boolean;
}

export interface TurnThinkingPolicy {
  effectiveWireThinkingEffort: string;
  explicitThinkingDisabled: boolean;
  suppressDownstreamThinking: boolean;
  formatRoutedHeaderLine: (modelName?: string, isExact?: boolean) => string;
}

function isOffToken(v: unknown): boolean {
  if (typeof v !== "string") return false;
  const k = v.trim().toLowerCase();
  return k === "none" || k === "off" || k === "disabled" || k === "false";
}

/**
 * Pure policy calculator for downstream thinking suppression and routed-model header formatting.
 */
export function resolveTurnThinkingPolicy(input: TurnThinkingPolicyInput): TurnThinkingPolicy {
  const { turn, selection, routedThinkingMode, isInternalHelperCall, prependThinkingRetrySeparator } = input;
  const rawThinkingObj =
    turn.rawBody?.thinking && typeof turn.rawBody.thinking === "object"
      ? (turn.rawBody.thinking as { type?: unknown; budget_tokens?: unknown })
      : undefined;
  const rawReasoningObj =
    turn.rawBody?.reasoning && typeof turn.rawBody.reasoning === "object"
      ? (turn.rawBody.reasoning as { effort?: unknown })
      : undefined;
  const rawOutputCfgObj =
    turn.rawBody?.output_config && typeof turn.rawBody.output_config === "object"
      ? (turn.rawBody.output_config as { effort?: unknown })
      : undefined;
  const hasClientToolsForEffort = turn.tools.length > 0 && turn.toolChoice !== "none";
  const effectiveWireThinkingEffort =
    resolveEffectiveThinkingEffort({
      agentMode: selection.agentMode,
      thinkingEffort: selection.thinkingEffort,
      explicitThinkingEffort: selection.explicitThinkingEffort,
      hasClientTools: hasClientToolsForEffort,
      isFinal: true,
      isInternalRephraseCall: isInternalHelperCall,
      rawBody: turn.rawBody,
      requestedModel: turn.requestedModel,
      canonicalModel: selection.model,
    }) ||
    selection.thinkingEffort ||
    "off";
  const explicitThinkingDisabled =
    isOffToken(rawThinkingObj?.type) ||
    (typeof rawThinkingObj?.budget_tokens === "number" && rawThinkingObj.budget_tokens <= 0) ||
    turn.rawBody?.thinking === false ||
    turn.rawBody?.reasoning === false ||
    turn.rawBody?.reasoning === null ||
    turn.rawBody?.enable_thinking === false ||
    isOffToken(turn.rawBody?.reasoning_effort) ||
    isOffToken(turn.rawBody?.effort) ||
    isOffToken(rawReasoningObj?.effort) ||
    isOffToken(rawOutputCfgObj?.effort) ||
    /(?:\[effort=off\]|\(off\)|-off)$/i.test(turn.requestedModel.trim()) ||
    Boolean(selection.explicitThinkingEffort && selection.thinkingEffort === "off");
  const suppressDownstreamThinking = routedThinkingMode !== "always" && explicitThinkingDisabled;
  const formatRoutedHeaderLine = (modelName?: string, isExact = true): string => {
    const routedPart = modelName
      ? isExact
        ? ` · routed=${modelName}`
        : ` · routed≈${modelName}`
      : "";
    const leadSep = prependThinkingRetrySeparator ? "\n\n" : "";
    return `${leadSep}[AWS Quick] mode=${selection.agentMode} · effort=${effectiveWireThinkingEffort}${routedPart}\n`;
  };
  return {
    effectiveWireThinkingEffort,
    explicitThinkingDisabled,
    suppressDownstreamThinking,
    formatRoutedHeaderLine,
  };
}
