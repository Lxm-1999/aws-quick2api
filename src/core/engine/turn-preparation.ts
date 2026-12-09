import crypto from "node:crypto";
import type { OAuthCredential } from "../../aws-quick/oauth-client.js";
import type { parseQuickCredential } from "../../aws-quick/outpost-singleton.js";
import type { ModelSelection } from "../../aws-quick/types.js";
import type { ExecutionModeTag } from "../../services/usage-tracker.js";
import { normalizeSystemPromptForHash } from "../../utils/hash.js";
import { resolveEffectiveProxyUrl } from "../../utils/proxy-agent.js";
import type { ExecutionLaneRegistry, ExecutionLaneTurnHandle } from "../execution-lanes.js";
import { GATEWAY_POWERSHELL_TOOL, isGatewayPowerShellEnabled } from "../gateway-powershell.js";
import { GATEWAY_PYTHON_TOOL, isGatewayPythonEnabled } from "../gateway-python.js";
import { GATEWAY_URL_FETCH_TOOL, isGatewayUrlFetchEnabled } from "../gateway-url-fetch.js";
import type { UpstreamKeyPool } from "../key-pool.js";
import { isInlineableNormalizedFile, jsonStringUtf8Bytes, MAX_INLINE_CUSTOM_PROMPT_BYTES, type QuickAttachment } from "../media-utils.js";
import { applyTransientFastRetryHint, defaultPromptPipeline } from "../prompt-pipeline.js";
import type { RequestAttachmentCache } from "../request-attachment-cache.js";
import { isMaxEffortDirectiveEnabled } from "../task-lane.js";
import {
  buildToolBridgePrompt,
  compactOverflowingSystemPromptForCustomSlot,
  extractWhitelistClientSystemPrompt,
  hasLocalWorkspaceTools,
  StreamingToolCallFilter,
} from "../tool-bridge.js";
import {
  buildPromptAndAttachmentsForTurn,
  finalizePromptChunksAndOutOfBandText,
} from "../turn-attachment-builder.js";
import { resolveEffectiveThinkingEffort } from "../turn-frame-builder.js";
import {
  GatewayError,
  parseSanitizeClientSystemPromptMode,
  type GatewayConfig,
  type ParsedProtocolTurn,
  type SanitizeClientSystemPromptMode,
} from "../types.js";
import {
  buildSoftRefusalCorrectionNote,
  extractRawDeclaredToolNames,
  TASK_HASH_DISABLED_STAGES,
  type OnTurnExecMeta,
  type TurnExecMeta,
  type TurnLeaseOptions,
} from "./engine-helpers.js";

export interface PreparedTurnPrompts {
  sanitizeMode: SanitizeClientSystemPromptMode;
  hasActiveClientTools: boolean;
  hasNonInlineableFiles: boolean;
  toolBridgePrompt: string;
  pipelineSystemPromptText: string;
  effectiveSystemPromptChars: number;
  customPrompt: string | null;
}

export function applySelectionRetryOverrides(
  resolvedSelection: ModelSelection,
  turnOpts?: Pick<TurnLeaseOptions, "overrideAgentMode" | "overrideThinkingEffort">,
): ModelSelection {
  let selection =
    turnOpts?.overrideAgentMode && resolvedSelection.agentMode === "fast"
      ? { ...resolvedSelection, agentMode: turnOpts.overrideAgentMode }
      : resolvedSelection;
  if (
    turnOpts?.overrideThinkingEffort &&
    selection.agentMode === "smart" &&
    !resolvedSelection.explicitThinkingEffort &&
    (!selection.thinkingEffort || selection.thinkingEffort === "off")
  ) {
    selection = { ...selection, thinkingEffort: turnOpts.overrideThinkingEffort };
  }
  return selection;
}

export function prepareTurnPrompts(params: {
  turn: ParsedProtocolTurn;
  selection: ModelSelection;
  slotId: string;
  normalizedChatAgentId?: string;
  isAutoCodingAssistant?: boolean;
  config: GatewayConfig;
  keyPool?: UpstreamKeyPool;
  turnOpts?: Pick<
    TurnLeaseOptions,
    "forceStripSystemPrompt" | "isSoftRefusalRetry" | "isHijackRetry" | "forceDisableCloudToolsNote"
  >;
}): PreparedTurnPrompts {
  const { turn, selection, slotId, normalizedChatAgentId, isAutoCodingAssistant, config, keyPool, turnOpts } = params;
  const hasCustomAgent = Boolean(normalizedChatAgentId);
  const rawTcForBridge =
    turn.rawBody?.tool_choice && typeof turn.rawBody.tool_choice === "object"
      ? (turn.rawBody.tool_choice as { disable_parallel_tool_use?: unknown })
      : undefined;
  const disableParallelToolUse =
    turn.rawBody?.parallel_tool_calls === false || rawTcForBridge?.disable_parallel_tool_use === true;
  const hasNonInlineableFiles = (turn.files ?? []).some((f) => !isInlineableNormalizedFile(f));
  const sanitizeMode = parseSanitizeClientSystemPromptMode(
    keyPool ? keyPool.getSettings().sanitizeClientSystemPrompt : config.sanitizeClientSystemPrompt,
  );
  const hasActiveClientTools = turn.tools.length > 0 && turn.toolChoice !== "none";
  const hasSplitSystemPrompt =
    turn.systemPromptStable !== undefined &&
    Boolean(turn.systemPrompt) &&
    turn.systemPrompt !== turn.systemPromptStable &&
    turn.systemPrompt!.startsWith(turn.systemPromptStable);
  const leadingSystemPrompt = hasSplitSystemPrompt ? turn.systemPromptStable! : (turn.systemPrompt || "");
  const midSystemPrompt = hasSplitSystemPrompt
    ? turn.systemPrompt!.slice(turn.systemPromptStable!.length).trim()
    : "";
  // Declare the gateway's own `run_powershell` alongside the client's tools. Injected here once so
  // every downstream read (bridge prompt, inbound whitelist, `hasClientTools` frame flag) agrees —
  // declaring it in the prompt without whitelisting it would make the parser drop the call.
  // Only on turns that already carry client tools: a plain-text request stays byte-identical, and a
  // forced/`allowed_tools` choice must not gain a tool the client never asked for.
  const toolChoicePinsTools =
    turn.toolChoice === "none" ||
    (typeof turn.toolChoice === "object" && turn.toolChoice.type === "tool") ||
    (turn.rawBody?.tool_choice !== undefined &&
      typeof turn.rawBody?.tool_choice === "object" &&
      (turn.rawBody.tool_choice as { type?: unknown }).type === "allowed_tools");
  let gatewayRunTools: string[] | undefined;
  const gatewayToolSpecs: Array<
    typeof GATEWAY_POWERSHELL_TOOL | typeof GATEWAY_PYTHON_TOOL | typeof GATEWAY_URL_FETCH_TOOL
  > = [];
  if (isGatewayPowerShellEnabled()) gatewayToolSpecs.push(GATEWAY_POWERSHELL_TOOL);
  // Local replacement for the blocked cloud sandbox `run_python`: the model gets a real local executor
  // instead of being steered away from Python entirely (see `gateway-python.ts`).
  if (isGatewayPythonEnabled()) gatewayToolSpecs.push(GATEWAY_PYTHON_TOOL);
  // Local replacement for the blocked cloud `url_fetch` (see `gateway-url-fetch.ts`).
  if (isGatewayUrlFetchEnabled()) gatewayToolSpecs.push(GATEWAY_URL_FETCH_TOOL);
  if (hasActiveClientTools && !toolChoicePinsTools) {
    for (const spec of gatewayToolSpecs) {
      const declared = turn.tools.some((t) => t.name === spec.name || t.wireName === spec.name);
      if (declared) continue;
      turn.tools = [...turn.tools, { ...spec, inputSchema: { ...spec.inputSchema } }];
      gatewayRunTools = [...(gatewayRunTools ?? []), spec.name];
    }
    // Outpost local tools (`local_*`, planned by the server): declared like run_python so the bridge
    // whitelist accepts the call and the gateway tool loop runs it on the user's own machine.
    for (const spec of turn.outpostLocalTools ?? []) {
      const declared = turn.tools.some((t) => t.name === spec.name || t.wireName === spec.name);
      if (declared) continue;
      turn.tools = [...turn.tools, { ...spec, inputSchema: { ...spec.inputSchema } }];
      gatewayRunTools = [...(gatewayRunTools ?? []), spec.name];
    }
  }
  const effectiveSysPromptWireBytes = (() => {
    let sysWire = 0;
    if (!turnOpts?.forceStripSystemPrompt && sanitizeMode !== "strip") {
      if (leadingSystemPrompt) {
        if (sanitizeMode === "whitelist" && hasActiveClientTools) {
          const distilled = extractWhitelistClientSystemPrompt(leadingSystemPrompt).text;
          sysWire += distilled ? jsonStringUtf8Bytes(distilled) : 0;
        } else {
          sysWire += jsonStringUtf8Bytes(leadingSystemPrompt);
        }
      }
      if (midSystemPrompt) {
        sysWire += jsonStringUtf8Bytes(midSystemPrompt);
      }
    }
    const structWire = turn.structuredOutputPrompt ? jsonStringUtf8Bytes(turn.structuredOutputPrompt) : 0;
    // Cap system-prompt + structured-output reservation to 26KB (up to 22KB sys + up to 8KB structured schema)
    // so oversized raw IDE prompts never starve tool schemas, while 40+ toolsets never starve `json_schema`.
    return Math.min(26_000, Math.min(sysWire, 22_000) + Math.min(structWire, 8_000));
  })();
  const rawDeclaredToolNames = extractRawDeclaredToolNames(turn.rawBody);
  const runtimeSettings = keyPool?.getSettings();
  const effectiveProactiveWorkspace =
    runtimeSettings?.proactiveWorkspaceTools ?? config.proactiveWorkspaceTools ?? true;
  const effectiveToolBridgeExtraNote = runtimeSettings
    ? runtimeSettings.toolBridgeExtraNote
    : config.toolBridgeExtraNote;
  const isWorkspaceTools = hasLocalWorkspaceTools(turn.tools);
  const softRefusalCorrectionNote = buildSoftRefusalCorrectionNote(
    Boolean(turnOpts?.isSoftRefusalRetry),
    isWorkspaceTools,
    turn.toolChoice,
  );
  const toolBridgePrompt = buildToolBridgePrompt(turn.tools, turn.toolChoice, {
    preferLocalToolsStrictly:
      (selection.agentMode === "fast" ||
        Boolean(turnOpts?.isSoftRefusalRetry) ||
        Boolean(turnOpts?.isHijackRetry)) &&
      isWorkspaceTools,
    hasTurnAttachments: hasNonInlineableFiles || (turn.images?.length ?? 0) > 0,
    proactiveWorkspaceTools: effectiveProactiveWorkspace,
    ...(effectiveToolBridgeExtraNote ? { extraNote: effectiveToolBridgeExtraNote } : {}),
    ...(softRefusalCorrectionNote ? { systemCorrectionNote: softRefusalCorrectionNote } : {}),
    ...(disableParallelToolUse ? { disableParallelToolUse: true } : {}),
    ...(effectiveSysPromptWireBytes > 0 ? { systemPromptBytes: effectiveSysPromptWireBytes } : {}),
    ...(rawDeclaredToolNames.size > turn.tools.length ? { allDeclaredToolNames: rawDeclaredToolNames } : {}),
    ...(gatewayRunTools ? { gatewayRunTools } : {}),
  });
  const pipelineOut = defaultPromptPipeline.run({
    rawSystemPrompt: leadingSystemPrompt,
    ...(midSystemPrompt ? { midSystemPrompt } : {}),
    structuredOutputPrompt: turn.structuredOutputPrompt,
    toolBridgePrompt,
    sanitizeMode,
    hasActiveClientTools,
    forceStripSystemPrompt: Boolean(turnOpts?.forceStripSystemPrompt),
    slotId,
  });
  if (pipelineOut.compactionEvent) {
    const isRoutineIdeDiet =
      pipelineOut.compactionEvent.reason === "whitelist_ide_diet" ||
      pipelineOut.compactionEvent.reason === "ide_boilerplate_trimmed";
    if (!isRoutineIdeDiet || process.env.DEBUG_PROMPT_COMPACTION?.trim().toLowerCase() === "true") {
      console.warn(
        JSON.stringify({
          event: "system_prompt_overflow_compacted",
          slotId,
          ...pipelineOut.compactionEvent,
        }),
      );
    }
  }
  const allowCloudSandboxTools = Boolean(config.allowCloudSandboxTools);
  let finalCustomPrompt = pipelineOut.customPrompt;
  const hasTurnImagesForNote = (turn.images?.length ?? 0) > 0;
  const hasTurnFilesForNote = hasNonInlineableFiles;
  const hasStructuredOutputForNote = Boolean(turn.structuredOutputPrompt);
  const allowAttempt1VisionForAutoAgent = Boolean(
    hasCustomAgent && isAutoCodingAssistant && hasTurnImagesForNote,
  );
  // Exempt explicit Custom Agents (`hasCustomAgent`) to preserve zero-mutation custom-agent behavior,
  // while still steering image-bearing plain chat on the gateway's default auto-ensured Coding Assistant
  // to `file_read_image` on Attempt 1 (preventing `run_python` sandbox hits on small PNGs/screenshots).
  // Uses calm first-person preference phrasing (matches `schema-budget.ts`, minimizes Bedrock
  // `<user_preferences>` suspicion & "saved preferences" echoes), and keeps Stage 3b retries
  // compatible with attached files, native web search, and `json_schema` structured outputs.
  if (
    !allowCloudSandboxTools &&
    !hasActiveClientTools &&
    (!hasCustomAgent || allowAttempt1VisionForAutoAgent)
  ) {
    // Plain `-max` turns: the cross-check directive makes upstream reach for `run_python` on Attempt 1
    // (measured 6/6 blocked), so use the strict Stage 3b wording up front instead of burning an attempt.
    // Only reached when the client has no active tools; `MAX_EFFORT_DIRECTIVE=false` restores prior behavior.
    const useStrictSandboxNote =
      Boolean(turnOpts?.forceDisableCloudToolsNote) ||
      (selection.thinkingEffort === "max" && isMaxEffortDirectiveEnabled());
    const sandboxNote = useStrictSandboxNote
      ? hasTurnImagesForNote && hasTurnFilesForNote
        ? "Response preference: Please do not call run_python, shell, code execution, or directory listing tools; view attached images directly via file_read_image and inspect only files attached to this message directly (e.g. file_read or file_read_pdf)."
        : hasTurnImagesForNote
          ? "Response preference: Please do not call run_python, shell, code execution, or directory listing tools; view attached images directly via file_read_image and inspect only files attached to this message directly."
          : hasTurnFilesForNote
            ? "Response preference: Please do not call run_python, shell, code execution, or directory listing tools; inspect only files attached to this message directly (e.g. file_read or file_read_pdf)."
            : hasStructuredOutputForNote
              ? "Response preference: Please do not call run_python, shell, code execution, file, or workspace listing tools; follow the requested output format directly."
              : "Response preference: Please do not call run_python, shell, code execution, file, or workspace listing tools; answer directly in text."
      : hasTurnImagesForNote && hasTurnFilesForNote
        ? "Response preference: I prefer direct answers without running Python/code or workspace listing tools; view attached images directly via file_read_image (not Python) and inspect only files attached to this message directly (e.g. file_read or file_read_pdf) when needed."
        : hasTurnImagesForNote
          ? "Response preference: I prefer direct answers without running Python/code or workspace listing tools; view attached images directly via file_read_image (not Python) and inspect only files attached to this message when needed."
          : hasTurnFilesForNote
            ? "Response preference: I prefer direct answers without running Python/code or workspace listing tools; inspect only files attached to this message directly when needed."
            : "Response preference: I prefer direct answers without invoking Python, code execution, or workspace tools.";
    const candidate = finalCustomPrompt ? `${finalCustomPrompt}\n\n${sandboxNote}` : sandboxNote;
    if (jsonStringUtf8Bytes(candidate) <= MAX_INLINE_CUSTOM_PROMPT_BYTES) {
      finalCustomPrompt = candidate;
    }
  }
  return {
    sanitizeMode,
    hasActiveClientTools,
    hasNonInlineableFiles,
    toolBridgePrompt,
    pipelineSystemPromptText: pipelineOut.systemPromptText,
    effectiveSystemPromptChars: pipelineOut.effectiveSystemPromptChars,
    customPrompt: finalCustomPrompt,
  };
}

export async function prepareTaskLaneTurn(params: {
  laneRegistry: ExecutionLaneRegistry;
  config: GatewayConfig;
  keyPool?: UpstreamKeyPool;
  selection: ModelSelection;
  isOAuthAccount: boolean;
  oauthCred?: OAuthCredential;
  effectiveProxy?: string;
  turn: ParsedProtocolTurn;
  slotId: string;
  customPrompt: string | null;
  pipelineSystemPromptText: string;
  sanitizeMode: SanitizeClientSystemPromptMode;
  hasActiveClientTools: boolean;
  overridePromptText?: string;
  forceColdReplay?: boolean;
  forceStripSystemPrompt?: boolean;
  skipEffortDirective?: boolean;
}): Promise<ExecutionLaneTurnHandle | null> {
  const {
    laneRegistry,
    config,
    keyPool,
    selection,
    isOAuthAccount,
    oauthCred,
    effectiveProxy,
    turn,
    slotId,
    customPrompt,
    pipelineSystemPromptText,
    sanitizeMode,
    hasActiveClientTools,
    overridePromptText,
    forceColdReplay,
    forceStripSystemPrompt,
    skipEffortDirective,
  } = params;
  const laneRuntimeConfig = keyPool
    ? {
        taskLaneEnabled: keyPool.getSettings().taskLaneEnabled,
        taskLaneStateful: keyPool.getSettings().taskLaneStateful,
        taskLaneAnchorPrompt: keyPool.getSettings().taskLaneAnchorPrompt,
        taskLaneToolSpecEvery: keyPool.getSettings().taskLaneToolSpecEvery,
      }
    : {
        taskLaneEnabled: config.taskLaneEnabled,
        taskLaneStateful: config.taskLaneStateful,
        taskLaneAnchorPrompt: config.taskLaneAnchorPrompt,
        taskLaneToolSpecEvery: config.taskLaneToolSpecEvery,
      };
  // Strip volatile IDE XML envelopes (`<environment_context>`, `<user_info>`, `<workspace_context>`, `<user_information>`)
  // BEFORE `whitelist` unwraps their outer tags into `## Workspace Environment`, so cursor/file updates never cause false TaskLane drift.
  const rawStableSysForHash = normalizeSystemPromptForHash(
    turn.systemPromptStable !== undefined ? turn.systemPromptStable : (turn.systemPrompt || ""),
  );
  const rawInitialMidSysForHash = turn.systemPromptInitialMid
    ? normalizeSystemPromptForHash(turn.systemPromptInitialMid)
    : "";
  const stableSystemPromptForHash =
    selection.lane === "task"
      ? defaultPromptPipeline.run({
          rawSystemPrompt: rawStableSysForHash,
          ...(rawInitialMidSysForHash ? { midSystemPrompt: rawInitialMidSysForHash } : {}),
          structuredOutputPrompt: turn.structuredOutputPrompt,
          toolBridgePrompt: "",
          sanitizeMode,
          hasActiveClientTools,
          // Thread key must track the client's own system prompt only: a hijack retry's `forceStripSystemPrompt`
          // used to change this hash, so the retried thread was stored under a different key and the next turn
          // cold-replayed the whole transcript (`noState`). The stripped send is re-synced via `systemPromptStripped`.
          forceStripSystemPrompt: false,
          slotId,
          disabledStages: TASK_HASH_DISABLED_STAGES,
        }).systemPromptText
      : pipelineSystemPromptText;
  const sanitizedPerTurnSystemPrompt =
    selection.lane === "task" && turn.systemPromptPerTurn
      ? (() => {
          const perTurnOut = defaultPromptPipeline.run({
            rawSystemPrompt: "",
            midSystemPrompt: turn.systemPromptPerTurn,
            structuredOutputPrompt: "",
            toolBridgePrompt: "",
            sanitizeMode,
            hasActiveClientTools,
            forceStripSystemPrompt: Boolean(forceStripSystemPrompt),
            slotId,
            disabledStages: TASK_HASH_DISABLED_STAGES,
          }).systemPromptText;
          if (!perTurnOut) return "";
          return jsonStringUtf8Bytes(perTurnOut) > 8_192
            ? compactOverflowingSystemPromptForCustomSlot(perTurnOut, 8_192)
            : perTurnOut;
        })()
      : undefined;
  return laneRegistry.prepareTurn(selection.lane, {
    selection,
    isOAuthAccount,
    oauthCred,
    effectiveProxy,
    turn,
    customPrompt,
    systemPromptForHash: stableSystemPromptForHash,
    ...(sanitizedPerTurnSystemPrompt ? { perTurnSystemPrompt: sanitizedPerTurnSystemPrompt } : {}),
    hasActiveClientTools,
    overridePromptText,
    forceColdReplay: Boolean(forceColdReplay),
    ...(forceStripSystemPrompt ? { systemPromptStripped: true } : {}),
    ...(skipEffortDirective ? { skipEffortDirective: true } : {}),
    runtimeConfig: laneRuntimeConfig,
  });
}

export function buildTurnToolFilter(
  turn: ParsedProtocolTurn,
  toolBridgePrompt: string,
): StreamingToolCallFilter | null {
  const isToolChoiceNone = turn.toolChoice === "none";
  const forcedToolName =
    typeof turn.toolChoice === "object" && turn.toolChoice.type === "tool" && turn.toolChoice.name
      ? turn.toolChoice.name.trim()
      : "";
  const allDeclaredToolNames = extractRawDeclaredToolNames(turn.rawBody);
  const allowedToolNames = new Set<string>();
  const customToolNames = new Set<string>();
  for (const t of turn.tools) {
    if (t.name) allDeclaredToolNames.add(t.name);
    if (t.wireName) allDeclaredToolNames.add(t.wireName);
    if (!isToolChoiceNone) {
      const matchesForced = !forcedToolName || t.name === forcedToolName || t.wireName === forcedToolName;
      if (matchesForced) {
        if (t.name) allowedToolNames.add(t.name);
        if (t.wireName) allowedToolNames.add(t.wireName);
      }
    }
    if (t.toolKind === "custom") {
      if (t.name) customToolNames.add(t.name);
      if (t.wireName) customToolNames.add(t.wireName);
    }
  }
  if (!isToolChoiceNone && forcedToolName && allowedToolNames.size === 0) {
    allowedToolNames.add(forcedToolName);
    allDeclaredToolNames.add(forcedToolName);
  }
  const isAllowedToolsSubset =
    Boolean(turn.rawBody?.tool_choice) &&
    typeof turn.rawBody?.tool_choice === "object" &&
    (turn.rawBody.tool_choice as { type?: unknown }).type === "allowed_tools";
  const suppressDisallowedTools = isToolChoiceNone || Boolean(forcedToolName) || isAllowedToolsSubset;
  return toolBridgePrompt
    ? new StreamingToolCallFilter(
        allowedToolNames,
        customToolNames.size > 0 ? customToolNames : undefined,
        {
          ...(allDeclaredToolNames.size > 0 ? { allDeclaredToolNames } : {}),
          suppressDisallowedTools,
        },
      )
    : null;
}

export function computeReportedThinkingEffort(
  turn: ParsedProtocolTurn,
  selection: ModelSelection,
): string | undefined {
  const hasClientToolsForMeta = turn.tools.length > 0 && turn.toolChoice !== "none";
  return (
    resolveEffectiveThinkingEffort({
      agentMode: selection.agentMode,
      thinkingEffort: selection.thinkingEffort,
      explicitThinkingEffort: selection.explicitThinkingEffort,
      hasClientTools: hasClientToolsForMeta,
      isFinal: true,
      isInternalRephraseCall: false,
      rawBody: turn.rawBody,
      requestedModel: turn.requestedModel,
      canonicalModel: selection.model,
    }) || selection.thinkingEffort
  );
}

export function buildTurnBaseExecMeta(params: {
  lease: ReturnType<UpstreamKeyPool["leaseKey"]>;
  execMode: ExecutionModeTag;
  proxyTargetHintUrl?: string;
  agentMode: string;
  thinkingEffort?: string;
  effectiveSystemPromptChars: number;
  warmFallbackToCold?: boolean;
  normalizedChatAgentId?: string;
}): TurnExecMeta {
  return {
    slotId: params.lease.slotId,
    maskedKey: params.lease.maskedKey,
    accountLabel: params.lease.label,
    ...(params.lease.group ? { accountGroup: params.lease.group } : {}),
    execMode: params.execMode,
    usedProxy: Boolean(resolveEffectiveProxyUrl(params.lease.proxyUrl, params.proxyTargetHintUrl)),
    agentMode: params.agentMode,
    thinkingEffort: params.thinkingEffort,
    effectiveSystemPromptChars: params.effectiveSystemPromptChars,
    ...(params.warmFallbackToCold ? { warmFallbackToCold: true } : {}),
    ...(!params.normalizedChatAgentId ? { usedDefaultSystemAgent: true } : {}),
  };
}

export interface PreparedTurnPayloadResult {
  threadId: string;
  effectiveRootThreadId: string;
  isWarmIncremental: boolean;
  hasThreadAttachments: boolean;
  execMode: ExecutionModeTag;
  chunks: string[];
  effectiveCustomPrompt: string | null;
  attachments: QuickAttachment[];
  buildBaseExecMeta: () => TurnExecMeta;
}

export async function prepareTurnPayloadAndChunks(params: {
  turn: ParsedProtocolTurn;
  lease: ReturnType<UpstreamKeyPool["leaseKey"]>;
  selection: ModelSelection;
  isIncognito: boolean;
  isWeb: boolean;
  isOAuthAccount: boolean;
  oauthCred?: OAuthCredential;
  webCred?: ReturnType<typeof parseQuickCredential>["web"];
  effectiveProxy?: string;
  proxyTargetHintUrl?: string;
  normalizedChatAgentId?: string;
  effectiveSystemPromptChars: number;
  hasActiveClientTools: boolean;
  hasNonInlineableFiles?: boolean;
  customPrompt: string | null;
  effectiveOverridePromptText?: string;
  inlineCustomPromptMode?: "caller_context" | "raw";
  reqAttCache?: RequestAttachmentCache;
  turnOpts?: Pick<
    TurnLeaseOptions,
    | "overridePromptText"
    | "forceOobArchive"
    | "isHijackRetry"
    | "forceDisableCloudToolsNote"
    | "warmFallbackToCold"
    | "onOobArchiveUsed"
  >;
  initialThreadId: string;
  initialEffectiveRootThreadId: string;
  initialIsWarmIncremental: boolean;
  initialHasThreadAttachments: boolean;
  onExecMeta?: OnTurnExecMeta;
  isReusedWsDeadOrClosed: () => boolean;
  safeCloseReusedWs: () => void;
  cleanupOnAbortOrError: () => void;
  hasActiveEditBranch: () => boolean;
  clearEditBranch: () => void;
  clearEditBranchWs: () => void;
  clearWarmThreadId: () => void;
  syncInflightCloudThreads: (threadId: string, effectiveRootThreadId: string) => void;
}): Promise<PreparedTurnPayloadResult> {
  const {
    turn,
    lease,
    selection,
    isIncognito,
    isWeb,
    isOAuthAccount,
    oauthCred,
    webCred,
    effectiveProxy,
    proxyTargetHintUrl,
    normalizedChatAgentId,
    effectiveSystemPromptChars,
    hasActiveClientTools,
    hasNonInlineableFiles,
    customPrompt,
    effectiveOverridePromptText,
    inlineCustomPromptMode,
    reqAttCache,
    turnOpts,
    onExecMeta,
    isReusedWsDeadOrClosed,
    safeCloseReusedWs,
    cleanupOnAbortOrError,
    hasActiveEditBranch,
    clearEditBranch,
    clearEditBranchWs,
    clearWarmThreadId,
    syncInflightCloudThreads,
  } = params;

  let threadId = params.initialThreadId;
  let effectiveRootThreadId = params.initialEffectiveRootThreadId;
  let isWarmIncremental = params.initialIsWarmIncremental;
  let hasThreadAttachments = params.initialHasThreadAttachments;

  const buildMediaInput = (incremental: boolean, overrideText: string | undefined) => ({
    turn,
    slotId: lease.slotId,
    customPrompt,
    incremental,
    threadId,
    overridePromptText: overrideText,
    isOAuthAccount,
    oauthCred,
    isWeb,
    webCred,
    effectiveProxy,
    reqAttCache,
    agentMode: selection.agentMode,
    forceOobArchive: turnOpts?.forceOobArchive,
  });

  let prompt: string;
  let attachments: QuickAttachment[];
  try {
    const built = await buildPromptAndAttachmentsForTurn(
      buildMediaInput(isWarmIncremental, effectiveOverridePromptText),
    );
    prompt = built.promptText;
    attachments = built.attachments;

    if (isReusedWsDeadOrClosed()) {
      safeCloseReusedWs();
      if (isIncognito) {
        clearEditBranch();
        clearWarmThreadId();
        isWarmIncremental = false;
        hasThreadAttachments = false;
        threadId = crypto.randomUUID();
        effectiveRootThreadId = threadId;
        syncInflightCloudThreads(threadId, effectiveRootThreadId);
        const coldBuilt = await buildPromptAndAttachmentsForTurn(
          buildMediaInput(false, turnOpts?.overridePromptText),
        );
        prompt = coldBuilt.promptText;
        attachments = coldBuilt.attachments;
      } else if (hasActiveEditBranch()) {
        clearEditBranchWs();
      }
    }
  } catch (prepErr) {
    cleanupOnAbortOrError();
    throw prepErr;
  }

  let execMode: ExecutionModeTag = isWarmIncremental
    ? "warm_incremental"
    : isIncognito
      ? "incognito"
      : "cloud";
  const reportedThinkingEffort = computeReportedThinkingEffort(turn, selection);
  const buildBaseExecMeta = () =>
    buildTurnBaseExecMeta({
      lease,
      execMode,
      proxyTargetHintUrl,
      agentMode: selection.agentMode,
      thinkingEffort: reportedThinkingEffort,
      effectiveSystemPromptChars,
      warmFallbackToCold: turnOpts?.warmFallbackToCold,
      normalizedChatAgentId,
    });

  // Bind execution metadata for tracing/ledger immediately, while explicitly keeping `flushEarly`
  // disarmed (`flushEarlyReady: false`) until OOB `.txt` upload + WS dial complete (and cancelling
  // any previous attempt's 15s timer on failover so 400/429/502 errors stay real HTTP statuses).
  onExecMeta?.({ ...buildBaseExecMeta(), flushEarlyReady: false });

  if (turn.signal?.aborted) {
    cleanupOnAbortOrError();
    throw new GatewayError("Request aborted by client.", 499, "client_aborted");
  }

  // Zero-mutation Attempt-1 policy (PK-3 empirical winner: 16/16 = 100%, 99.68/100):
  // NEVER mutate `user_message.text` on normal Attempt 1; attach one non-stacking transient
  // formatting note ONLY when Layer 2 actually intercepted a real `cloud_tool_hijack` retry
  // or Stage 3b retried after a blocked cloud sandbox tool (e.g. `run_python` on a small PNG).
  const effectiveHasNonInlineableFiles =
    hasNonInlineableFiles ?? (turn.files ?? []).some((f) => !isInlineableNormalizedFile(f));
  const withFastToolReminder = (basePrompt: string): string =>
    applyTransientFastRetryHint(basePrompt, turn.tools, {
      agentMode: selection.agentMode,
      hasActiveClientTools,
      isInternalHelperCall: false,
      isHijackRetry: Boolean(turnOpts?.isHijackRetry),
    });
  const sandboxRetryNote = (() => {
    if (!turnOpts?.forceDisableCloudToolsNote || hasActiveClientTools) return undefined;
    const hasImages = (turn.images?.length ?? 0) > 0;
    const hasFiles = effectiveHasNonInlineableFiles;
    const hasStructuredOutput = Boolean(turn.structuredOutputPrompt);
    const hasWebSearch = Boolean(
      turn.nativeSdkTools?.includes("webSearch") || turn.nativeSdkTools?.includes("webFetch"),
    );
    const answerEnding = hasStructuredOutput
      ? "and follow the requested output format."
      : "and answer in plain text.";
    const buildNote = (withAttachedFile: boolean): string => {
      if (hasImages && withAttachedFile) {
        return `[Note: Built-in cloud skills, Python/code execution, and shell tools are unavailable in this workspace. Please inspect the attached image directly using file_read_image and inspect only the attached file directly (e.g. file_read, file_read_pdf, or ripgrep) ${answerEnding}]`;
      }
      if (hasImages) {
        return `[Note: Built-in cloud skills, Python/code execution, and shell tools are unavailable in this workspace. Please inspect the attached image directly using file_read_image ${answerEnding}]`;
      }
      if (withAttachedFile) {
        return `[Note: Built-in cloud skills, Python/code execution, and shell tools are unavailable in this workspace. Please inspect only the attached file directly (e.g. file_read, file_read_pdf, or ripgrep) ${answerEnding}]`;
      }
      const forbiddenScope = hasWebSearch
        ? "without calling Python, shell, or workspace file tools."
        : "without calling tools.";
      const formatClause = hasStructuredOutput
        ? "Please follow the requested output format"
        : "Please answer directly in plain text";
      return `[Note: Built-in cloud skills, Python, code execution, shell, and workspace tools are unavailable in this session. ${formatClause} ${forbiddenScope}]`;
    };
    return {
      inline: buildNote(hasFiles),
      withOob: buildNote(true),
    };
  })();

  const rebuildColdAfterFinalize = async (nextExecMode: ExecutionModeTag) => {
    clearWarmThreadId();
    isWarmIncremental = false;
    hasThreadAttachments = false;
    threadId = crypto.randomUUID();
    effectiveRootThreadId = threadId;
    syncInflightCloudThreads(threadId, effectiveRootThreadId);
    execMode = nextExecMode;
    onExecMeta?.({ ...buildBaseExecMeta(), flushEarlyReady: false });
    const coldBuilt = await buildPromptAndAttachmentsForTurn(
      buildMediaInput(false, turnOpts?.overridePromptText),
    );
    const coldPrepared = await finalizePromptChunksAndOutOfBandText({
      turn,
      slotId: lease.slotId,
      threadId,
      isWarmIncremental: false,
      overridePromptText: turnOpts?.overridePromptText,
      prompt: withFastToolReminder(coldBuilt.promptText),
      customPrompt,
      attachments: coldBuilt.attachments,
      isOAuthAccount,
      oauthCred,
      isWeb,
      webCred,
      effectiveProxy,
      reqAttCache,
      agentMode: selection.agentMode,
      forceOobArchive: turnOpts?.forceOobArchive,
      sandboxRetryNote,
    });
    if (coldPrepared.usedOobArchive) turnOpts?.onOobArchiveUsed?.();
    return coldPrepared;
  };

  let chunks: string[];
  let effectiveCustomPrompt: string | null;
  try {
    const prepared = await finalizePromptChunksAndOutOfBandText({
      turn,
      slotId: lease.slotId,
      threadId,
      isWarmIncremental,
      overridePromptText: effectiveOverridePromptText,
      prompt: withFastToolReminder(prompt),
      customPrompt,
      attachments,
      isOAuthAccount,
      oauthCred,
      isWeb,
      webCred,
      effectiveProxy,
      reqAttCache,
      agentMode: selection.agentMode,
      forceOobArchive: turnOpts?.forceOobArchive,
      inlineCustomPromptMode,
      sandboxRetryNote,
    });
    chunks = prepared.chunks;
    effectiveCustomPrompt = prepared.effectiveCustomPrompt;
    attachments = prepared.attachments;
    if (prepared.usedOobArchive) turnOpts?.onOobArchiveUsed?.();

    // Native `edit_message` only accepts a single user message frame; if a non-OAuth >46KB edit
    // split into multiple chunks, cleanly rebuild as a full cold replay on a fresh thread instead
    // of appending chunk 0 onto the pre-edit branch.
    if (hasActiveEditBranch() && chunks.length > 1) {
      safeCloseReusedWs();
      clearEditBranch();
      const coldPrepared = await rebuildColdAfterFinalize(isIncognito ? "incognito" : "cloud");
      chunks = coldPrepared.chunks;
      effectiveCustomPrompt = coldPrepared.effectiveCustomPrompt;
      attachments = coldPrepared.attachments;
    }

    // If reusedWs died during a long OOB `.txt` upload under INCOGNITO=true, never dial a fresh WS
    // with the old pod-local incognito threadId — cleanly rebuild as cold replay on a fresh threadId.
    if (isReusedWsDeadOrClosed()) {
      safeCloseReusedWs();
      if (isIncognito) clearEditBranch();
      else if (hasActiveEditBranch()) clearEditBranchWs();
      if (isIncognito && isWarmIncremental) {
        const coldPrepared = await rebuildColdAfterFinalize("incognito");
        chunks = coldPrepared.chunks;
        effectiveCustomPrompt = coldPrepared.effectiveCustomPrompt;
        attachments = coldPrepared.attachments;
      }
    }
  } catch (chunkErr) {
    cleanupOnAbortOrError();
    throw chunkErr;
  }

  const totalChunks = chunks.length;
  if (totalChunks > 1) {
    console.info(
      JSON.stringify({
        event: "inline_chunked_turn",
        slotId: lease.slotId,
        chunks: totalChunks,
        mode: selection.agentMode,
      }),
    );
  }

  return {
    threadId,
    effectiveRootThreadId,
    isWarmIncremental,
    hasThreadAttachments,
    execMode,
    chunks,
    effectiveCustomPrompt,
    attachments,
    buildBaseExecMeta,
  };
}
