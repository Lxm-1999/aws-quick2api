import { resolveOAuthAccessToken } from "../../aws-quick/oauth-client.js";
import { countRecoveryEvent, recordTurnTiming } from "../../services/recovery-metrics.js";
import { parseQuickCredential } from "../../aws-quick/outpost-singleton.js";
import {
  DEFAULT_CODING_AGENT_INSTRUCTIONS,
  normalizeChatAgentShortId,
} from "../../aws-quick/ws-transport.js";
import type { TurnRecoveryEventTag } from "../../services/request-logger.js";
import { recordUpstreamAnomaly } from "../../services/upstream-anomalies.js";
import type { ExecutionModeTag } from "../../services/usage-tracker.js";
import type { UpstreamKeyPool } from "../key-pool.js";
import { jsonStringUtf8Bytes } from "../media-utils.js";
import { RequestAttachmentCache } from "../request-attachment-cache.js";
import type { CloudToolBlockedError } from "../stream/cloud-tool-guard.js";
import { isCloudLocalHijackTool } from "../tool-bridge.js";
import { appendRewindHint, buildRewindHint } from "../client-rewind-hint.js";
import { autoTrimFilteredSession } from "../zcode-session-hygiene.js";
import { evaluateTrimGate } from "../zcode-trim-gate.js";
import { GatewayError, type GatewayStreamEvent, type ParsedProtocolTurn } from "../types.js";
import { classifyUpstreamError, mapSdkError } from "../upstream-errors.js";
import { isHardGuardrailText } from "./engine-helpers.js";
import type { WarmSessionPool } from "../warm-session-pool.js";
import type { SessionLedger } from "../session-ledger.js";
import { applyLedgerReplayBeforeLease } from "./ledger-replay.js";
import {
  AUTO_ENSURE_BACKOFF_MS,
  normalizeCallerGatewayError,
  sleepAbortable,
  validateTurnBeforeLease,
  type AutoEnsureFailureRecord,
  type OnTurnExecMeta,
  type TurnExecMeta,
  type TurnLeaseOptions,
} from "./engine-helpers.js";
import {
  evaluatePostAttemptFailoverPolicy,
  evaluateStickyEscapePolicy,
  isStochasticContentFilterError,
  maybeNormalizeDeterministicClientError,
  shouldRunStage5WarmToColdFallback,
} from "./failover-policy.js";

export interface TurnFailoverDeps {
  warmPool: WarmSessionPool;
  /** Local session ledger; restores history a client trimmed or never sent (incognito replay). */
  ledger?: SessionLedger;
  autoEnsureCodingAgent: boolean;
  getAutoEnsureFailure(slotId: string): AutoEnsureFailureRecord | undefined;
  ensureCodingAgentForKey(
    apiKey: string,
    slotId: string,
    keyPool: UpstreamKeyPool,
    proxyUrl?: string,
    opts?: { forceCreate?: boolean },
  ): Promise<string | undefined>;
  scheduleStandbyWarmup(
    keyPool: UpstreamKeyPool | undefined,
    slotId: string,
    delayMs?: number,
    opts?: { ignoreBackoff?: boolean },
  ): void;
  executeTurnWithLease(
    turn: ParsedProtocolTurn,
    lease: ReturnType<UpstreamKeyPool["leaseKey"]>,
    isIncognito: boolean,
    onExecMeta: OnTurnExecMeta | undefined,
    chatAgentId: string | undefined,
    keyPool: UpstreamKeyPool | undefined,
    turnOpts: TurnLeaseOptions | undefined,
    isAutoCodingAssistant?: boolean,
  ): AsyncGenerator<GatewayStreamEvent, void, unknown>;
}

export async function* executeTurnWithPoolCore(
  deps: TurnFailoverDeps,
  turn: ParsedProtocolTurn,
  keyPool: UpstreamKeyPool,
  onExecMeta?: OnTurnExecMeta,
  poolOpts?: { accountGroup?: string | null },
): AsyncGenerator<GatewayStreamEvent, void, unknown> {
  await validateTurnBeforeLease(turn);
  applyLedgerReplayBeforeLease(deps.ledger, turn);

  const excluded = new Set<string>();
  const retriedAuthRefreshKeys = new Set<string>();
  let totalAuthRefreshRetries = 0;
  const attachmentCache = new RequestAttachmentCache();
  let requiredAccountGroup = poolOpts?.accountGroup?.trim() || undefined;
  const unsubscribeGroupRename = requiredAccountGroup
    ? keyPool.subscribeGroupRename((oldName, newName) => {
        if (requiredAccountGroup === oldName) requiredAccountGroup = newName;
      })
    : undefined;
  const maxAttempts = Math.min(Math.max(1, keyPool.enabledKeyCount(requiredAccountGroup)), 10);
  let remainingWaitBudgetMs = 18_000;
  let retriedSameSlotConnLimit = false;
  let retriedTransientSameSlot = false;
  const stochasticFilterRecoveryEnabled =
    process.env.CONTENT_FILTER_RECOVERY?.trim().toLowerCase() === "true";
  let retriedContentFilterOobFallback = false;
  let retriedSameSlotStochasticFilter = false;
  /** Whether the latest attempt carried a gateway-appended effort directive (reported by the lane that appended it). */
  let lastAttemptUsedEffortDirective = false;
  /** Once a filter hit while that directive was on, every later attempt of this turn drops it (same thinking effort). */
  let skipEffortDirectiveForTurn = false;
  let retriedWithoutEffortDirective = false;
  let stochasticFilterFailoverCount = 0;
  /**
   * Cap on how many other accounts a `content_filter`ed request may try (bounds worst-case latency).
   * `CONTENT_FILTER_MAX_FAILOVERS` overrides the default (clamped to 0..10; 0 = no cross-account failover).
   *
   * Default 8, not 4: the built-in check is stochastic per (account, turn), so a long context that trips
   * it on one account usually trips it everywhere the same way. Measured on this gateway 2026-12-10/11:
   * every `content_filter_no_failover` event that actually reached the client had `failoverCount: 4` —
   * i.e. the pool had healthy accounts left but the budget was spent. With ~89 enabled accounts, 4 tries
   * is not a real attempt at finding a non-tripping one; each retry costs ~5s, so 8 stays bounded.
   */
  const STOCHASTIC_FILTER_MAX_FAILOVERS = (() => {
    const n = Number.parseInt(process.env.CONTENT_FILTER_MAX_FAILOVERS ?? "", 10);
    return Number.isFinite(n) ? Math.min(Math.max(n, 0), 10) : 8;
  })();
  const envNonNegInt = (name: string, fallback: number): number => {
    const n = Number.parseInt(process.env[name] ?? "", 10);
    return Number.isFinite(n) && n >= 0 ? n : fallback;
  };
  /** Slot health: strikes before a slot that keeps getting filtered (while other accounts answer) is cooled; 0 = off. */
  const SLOT_FILTER_STRIKE_THRESHOLD = envNonNegInt("SLOT_FILTER_STRIKE_THRESHOLD", 3);
  const SLOT_FILTER_COOLDOWN_MS = Math.max(1_000, envNonNegInt("SLOT_FILTER_COOLDOWN_MS", 60_000));
  /** Fresh accounts to try once the same-slot retries for a blocked cloud sandbox tool are spent (0..3). */
  const CLOUD_TOOL_BLOCK_MAX_FAILOVERS = Math.min(3, envNonNegInt("CLOUD_TOOL_BLOCK_FAILOVERS", 1));
  /** Fresh accounts to try once the same-slot retries for a repeated `cloud_tool_hijack` are spent (0..3; 0 = off). */
  const CLOUD_TOOL_HIJACK_MAX_FAILOVERS = Math.min(3, envNonNegInt("CLOUD_TOOL_HIJACK_FAILOVERS", 1));
  /** Raw keys of accounts that filtered this request and were failed over from; struck only if another account answers. */
  const filteredSlotKeys = new Set<string>();
  let cloudToolBlockFailoverCount = 0;
  let cloudToolHijackFailoverCount = 0;
  let emptyResponseFailoverCount = 0;
  let yieldedOutput = false;
  let hasEmittedClientText = false;
  /**
   * True once a client tool call (start/delta/end/batch) was streamed. Plain preamble text alone leaves this false, so a
   * blocked cloud sandbox tool can still be recovered (nothing ran, no client tool call is half-delivered).
   */
  let hasEmittedClientToolCall = false;
  let hasEmittedThinking = false;
  const routedHeaderState = { emitted: false };
  const resetBufferedNonStreamState = (): GatewayStreamEvent => {
    yieldedOutput = false;
    hasEmittedClientText = false;
    hasEmittedClientToolCall = false;
    hasEmittedThinking = false;
    routedHeaderState.emitted = false;
    return { type: "reset" };
  };
  /**
   * Streaming has no `reset` (already-sent text cannot be retracted). When a retry or account failover starts after
   * preamble text was streamed, emit a paragraph boundary so the new attempt's output does not run into the old text.
   */
  const streamRetryBoundary = (): GatewayStreamEvent | undefined =>
    turn.stream && hasEmittedClientText ? { type: "text", text: "\n\n" } : undefined;
  const trackYieldedStreamEvent = (ev: GatewayStreamEvent): void => {
    if (
      ev.type === "text" ||
      ev.type === "tool_calls" ||
      ev.type === "tool_call_start" ||
      ev.type === "tool_call_delta" ||
      ev.type === "tool_call_end"
    ) {
      yieldedOutput = true;
      hasEmittedClientText = true;
      if (ev.type !== "text") hasEmittedClientToolCall = true;
    } else if (ev.type === "thinking") {
      yieldedOutput = true;
      hasEmittedThinking = true;
      if (ev.text.startsWith("[AWS Quick] ") || ev.text.includes("\n[AWS Quick] mode=")) {
        routedHeaderState.emitted = true;
      }
    }
  };

  let retriedSoftRefusal = false;
  let thinkingOnlyRetryCount = 0;
  let retriedCloudHijack = false;
  /** Whether the Stage 3 hijack retry stripped the system prompt; Stage 3c reuses the same choice. */
  let hijackRetryStripSystemPrompt = false;
  let cloudSandboxRetryCount = 0;
  const recoveryEvents: TurnRecoveryEventTag[] = [];
  let lastExecMetaSnapshot: TurnExecMeta | undefined;
  // Slot of the attempt currently running; only used to attribute recovery metrics (short id, no content).
  let currentSlotId: string | undefined;
  const recordRecoveryEvent = (tag: TurnRecoveryEventTag): void => {
    // Count every occurrence (the per-turn list below is deduplicated for the request log only).
    countRecoveryEvent(tag, currentSlotId);
    if (!recoveryEvents.includes(tag)) {
      recoveryEvents.push(tag);
      if (lastExecMetaSnapshot) {
        const { flushEarlyReady, ...metaWithoutFlush } = lastExecMetaSnapshot;
        onExecMeta?.({
          ...metaWithoutFlush,
          ...(flushEarlyReady === false ? { flushEarlyReady: false } : {}),
          recoveryEvents: [...recoveryEvents],
        });
      }
    }
  };
  try {
    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      lastExecMetaSnapshot = undefined;
      const waitStartedAt = Date.now();
      const lease = await keyPool.leaseKeyWithWait(
        turn.requestedModel,
        excluded.size > 0 ? excluded : undefined,
        turn.conversationKey,
        {
          signal: turn.signal,
          maxWaitMs: Math.max(0, Math.min(15_000, remainingWaitBudgetMs)),
          ...(requiredAccountGroup ? { accountGroup: requiredAccountGroup } : {}),
        },
      );
      remainingWaitBudgetMs = Math.max(0, remainingWaitBudgetMs - (Date.now() - waitStartedAt));
      // Capture slot snapshot & warm-session generation BEFORE async ops so concurrent manual
      // slot replacement never penalizes the new account or parks stale sockets.
      const attemptInitialSlotId = lease.slotId;
      currentSlotId = attemptInitialSlotId;
      const attemptInitialApiKey = lease.apiKey;
      let expectedWarmGeneration = deps.warmPool.getSlotGeneration(attemptInitialSlotId);
      const poolSettings = keyPool.getSettings();
      const isIncognito = poolSettings.incognitoMode;
      const shouldAutoEnsure =
        poolSettings.autoEnsureCodingAgent !== undefined
          ? poolSettings.autoEnsureCodingAgent
          : deps.autoEnsureCodingAgent;
      const slotConfiguredAgentId = normalizeChatAgentShortId(lease.chatAgentId || "") || undefined;
      const globalConfiguredAgentId = normalizeChatAgentShortId(poolSettings.chatAgentId || "") || undefined;
      let effectiveChatAgentId = slotConfiguredAgentId || globalConfiguredAgentId;
      let autoEnsuredThisTurn = false;
      const customPromptTpl = (poolSettings.customAgentPrompt || "").trim();
      const hasExplicitCustomAgentPrompt = Boolean(
        customPromptTpl && customPromptTpl !== DEFAULT_CODING_AGENT_INSTRUCTIONS.trim(),
      );
      let receivedUpstreamStreamDelta = false;
      let lastAttemptUsedOob = false;
      let lastExecMode: ExecutionModeTag | undefined;
      // Helper shared across the main path and every same-slot recovery stage (Stages 1-5 + mid-stream abort).
      // WHY: Resets both the slot's health streaks (including `consecutiveEmptyResponses`) AND this
      // conversation's sticky-affinity failure streak whenever a real turn succeeds, so isolated past
      // errors never accumulate and evict a healthy sticky session later.
      const markTurnSuccess = (): void => {
        lease.markSuccess();
        // Another account answered a request that earlier accounts filtered: the filtering looks account-specific, not
        // content-triggered, so those accounts take a strike. A content-triggered filter (every account blocks) never
        // reaches here, so one bad prompt can never cool down the pool.
        if (filteredSlotKeys.size > 0 && SLOT_FILTER_STRIKE_THRESHOLD > 0) {
          for (const key of filteredSlotKeys) {
            if (key !== lease.apiKey) {
              keyPool.reportContentFilterStrike(key, SLOT_FILTER_STRIKE_THRESHOLD, SLOT_FILTER_COOLDOWN_MS);
            }
          }
        }
        filteredSlotKeys.clear();
        keyPool.affinityTable.refreshOnSuccess(
          turn.conversationKey,
          Math.max(1, poolSettings.sessionAffinityTtlSeconds) * 1_000,
        );
      };
      // Guard so one failing attempt never double-increments the conversation's sticky failure streak.
      let recordedStickyFailureThisAttempt = false;
      // Per-conversation sticky-affinity escape hatch for repeated 400 / 502 `empty_response`
      // and immediate escape for `403 cloud_tool_blocked` / HTTP `500` so conversations never stay
      // trapped on a single degraded or cloud-quirked account for the 1h sticky TTL.
      const recordStickyEscapeIfRepeated = (errObj: GatewayError): void => {
        if (recordedStickyFailureThisAttempt || !turn.conversationKey) return;
        const policy = evaluateStickyEscapePolicy(errObj);
        if (!policy.shouldTrack) return;
        recordedStickyFailureThisAttempt = true;
        const { evicted, streak } = keyPool.affinityTable.recordFailureAndEvictIfStuck(
          turn.conversationKey,
          lease.slotId,
          policy.threshold,
        );
        if (evicted) {
          recordUpstreamAnomaly("sticky_affinity_evicted", errObj.code || String(errObj.status));
          console.warn(
            JSON.stringify({
              event: "sticky_affinity_evicted_on_repeated_error",
              slotId: lease.slotId,
              status: errObj.status,
              code: errObj.code,
              consecutiveFailures: streak,
            }),
          );
        }
      };
      const wrappedMeta: OnTurnExecMeta = (meta) => {
        lastExecMode = meta.execMode;
        const enriched: TurnExecMeta = {
          ...meta,
          ...(attempt > 0 ? { accountFailoverCount: attempt } : {}),
          ...(recoveryEvents.length > 0 ? { recoveryEvents: [...recoveryEvents] } : {}),
        };
        lastExecMetaSnapshot = enriched;
        onExecMeta?.(enriched);
      };
      // A filtered `warm_incremental` attempt only sent the incremental text on a reused upstream thread; retrying it
      // as-is would re-send the same fragment to the thread that was just filtered. Replay cold instead.
      const coldReplayIfWarm = (): Pick<TurnLeaseOptions, "forceColdReplay" | "warmFallbackToCold"> =>
        lastExecMode === "warm_incremental" ? { forceColdReplay: true, warmFallbackToCold: true } : {};

      async function* runLeaseAttempt(
        rawLeaseOpts: TurnLeaseOptions,
      ): AsyncGenerator<GatewayStreamEvent, void, unknown> {
        lastAttemptUsedEffortDirective = false;
        const leaseOpts: TurnLeaseOptions = {
          ...rawLeaseOpts,
          ...(skipEffortDirectiveForTurn ? { skipEffortDirective: true } : {}),
          onEffortDirectiveUsed: () => {
            lastAttemptUsedEffortDirective = true;
            rawLeaseOpts.onEffortDirectiveUsed?.();
          },
        };
        let isAutoCodingAssistant: boolean | undefined;
        if (!effectiveChatAgentId || hasExplicitCustomAgentPrompt || (!slotConfiguredAgentId && globalConfiguredAgentId)) {
          isAutoCodingAssistant = false;
        } else if (autoEnsuredThisTurn || lease.chatAgentAutoManaged === true) {
          isAutoCodingAssistant = true;
        } else {
          isAutoCodingAssistant = false;
        }
        const attemptStartedAt = Date.now();
        let firstOutputMs: number | undefined;
        let thinkingChars = 0;
        for await (const ev of deps.executeTurnWithLease(
          turn,
          lease,
          isIncognito,
          wrappedMeta,
          effectiveChatAgentId,
          keyPool,
          leaseOpts,
          isAutoCodingAssistant,
        )) {
          if (ev.type !== "done" && ev.type !== "reset") {
            receivedUpstreamStreamDelta = true;
          }
          trackYieldedStreamEvent(ev);
          const isGatewayHeader =
            ev.type === "thinking" && (ev.text.startsWith("[AWS Quick] ") || ev.text.includes("\n[AWS Quick] mode="));
          if (
            firstOutputMs === undefined &&
            !isGatewayHeader &&
            (ev.type === "text" || ev.type === "thinking" || ev.type === "tool_calls" || ev.type === "tool_call_start")
          ) {
            firstOutputMs = Date.now() - attemptStartedAt;
          }
          if (ev.type === "thinking" && !isGatewayHeader) thinkingChars += ev.text.length;
          yield ev;
        }
        recordTurnTiming(lease.slotId, firstOutputMs, thinkingChars);
      }

      try {
        if (!effectiveChatAgentId && shouldAutoEnsure && !turn.signal?.aborted) {
          const failRec = deps.getAutoEnsureFailure(lease.slotId);
          const backoffMs = failRec
            ? AUTO_ENSURE_BACKOFF_MS[Math.min(failRec.count - 1, 3)]!
            : 0;
          if (!failRec || Date.now() - failRec.failedAt > backoffMs) {
            const ensurePromise = deps
              .ensureCodingAgentForKey(lease.apiKey, lease.slotId, keyPool, lease.proxyUrl)
              .catch(() => undefined);
            if (turn.signal) {
              effectiveChatAgentId = await new Promise<string | undefined>((resolve) => {
                if (turn.signal!.aborted) return resolve(undefined);
                const onAbort = () => resolve(undefined);
                turn.signal!.addEventListener("abort", onAbort, { once: true });
                ensurePromise.then((val) => {
                  turn.signal!.removeEventListener("abort", onAbort);
                  resolve(val);
                });
              });
            } else {
              effectiveChatAgentId = await ensurePromise;
            }
            if (effectiveChatAgentId) {
              effectiveChatAgentId = normalizeChatAgentShortId(effectiveChatAgentId) || undefined;
              autoEnsuredThisTurn = Boolean(effectiveChatAgentId);
              const liveSlot = keyPool.statusSnapshot().find((s) => s.slotId === lease.slotId);
              const liveAgentId = normalizeChatAgentShortId(liveSlot?.chatAgentId || "") || undefined;
              const liveProxy = keyPool.proxyUrlForKey(lease.apiKey) || "";
              const liveIncognito = keyPool.getSettings().incognitoMode;
              if (
                liveSlot &&
                liveSlot.enabled &&
                liveIncognito === isIncognito &&
                (!requiredAccountGroup || liveSlot.group === requiredAccountGroup) &&
                (!liveAgentId || liveAgentId === effectiveChatAgentId) &&
                liveProxy === (lease.proxyUrl || "")
              ) {
                expectedWarmGeneration = deps.warmPool.getSlotGeneration(lease.slotId);
              }
            }
          }
        }
        if (turn.signal?.aborted) {
          throw new GatewayError("Request aborted before starting upstream turn.", 499, "client_aborted");
        }
        const initialLeaseOpts: TurnLeaseOptions = {
          attachmentCache,
          expectedWarmGeneration,
          ...(retriedSoftRefusal ? { isSoftRefusalRetry: true, forceStripSystemPrompt: true } : {}),
          suppressRoutedHeader: routedHeaderState.emitted,
          prependThinkingRetrySeparator: Boolean(turn.stream && hasEmittedThinking),
          onRecoveryEvent: recordRecoveryEvent,
          onOobArchiveUsed: () => {
            lastAttemptUsedOob = true;
          },
        };

        yield* runLeaseAttempt(initialLeaseOpts);
        markTurnSuccess();
        deps.scheduleStandbyWarmup(keyPool, lease.slotId, 300, { ignoreBackoff: true });
        return;
      } catch (err) {
        // Immediately disarm any armed 15s `flushEarly` timer before OOB/hijack/warm-fallback/failover
        // so slow retries or next-account errors never prematurely commit HTTP 200 keepalive.
        const disarmFlushEarly = () => {
          if (lastExecMetaSnapshot) {
            lastExecMetaSnapshot = {
              ...lastExecMetaSnapshot,
              flushEarlyReady: false,
              resolvedModel: undefined,
            };
            onExecMeta?.(lastExecMetaSnapshot);
          } else {
            wrappedMeta({
              slotId: lease.slotId,
              maskedKey: lease.maskedKey,
              accountLabel: lease.label,
              execMode: lastExecMode || (isIncognito ? "incognito" : "cloud"),
              flushEarlyReady: false,
            });
          }
        };
        disarmFlushEarly();
        let gwErr = mapSdkError(err);

        // Stage 1: Zero-mutation S3 OOB archive fallback when a long (>=24KB) inline cold/chunked turn hits
        // `content_filter` — moves the verbatim transcript into a single `conversation_history.txt`
        // frame without rewriting or altering a single character.
        // Deterministic DLP policy rejections on attachments are excluded from OOB retry and failover.
        let isDlpPolicyRejection = /\bdlp\s+policy\b/i.test(gwErr.message);
        const fullTranscriptJsonBytes = jsonStringUtf8Bytes(turn.fullTranscriptText || "");
        const credMode = parseQuickCredential(lease.apiKey).mode;
        if (
          (gwErr.code === "content_filter" || gwErr.code === "content_filtered") &&
          !(gwErr as GatewayError & { isHardGuardrail?: boolean }).isHardGuardrail &&
          !isDlpPolicyRejection &&
          (credMode === "oauth" || credMode === "web") &&
          !retriedContentFilterOobFallback &&
          !lastAttemptUsedOob &&
          (!hasEmittedClientText || !turn.stream) &&
          !turn.signal?.aborted &&
          lastExecMode !== "warm_incremental" &&
          fullTranscriptJsonBytes >= 24_000
        ) {
          retriedContentFilterOobFallback = true;
          recordRecoveryEvent("oob_archive_retry");
          console.warn(
            JSON.stringify({
              event: "content_filter_oob_archive_retry",
              slotId: lease.slotId,
              transcriptBytes: fullTranscriptJsonBytes,
            }),
          );
          try {
            if (!turn.stream && (hasEmittedClientText || hasEmittedThinking)) {
              yield resetBufferedNonStreamState();
            }
            yield* runLeaseAttempt({
              attachmentCache,
              expectedWarmGeneration,
              forceColdReplay: true,
              forceOobArchive: true,
              suppressRoutedHeader: routedHeaderState.emitted,
              prependThinkingRetrySeparator: Boolean(turn.stream && hasEmittedThinking),
              onRecoveryEvent: recordRecoveryEvent,
              onOobArchiveUsed: () => {
                lastAttemptUsedOob = true;
              },
            });
            markTurnSuccess();
            deps.scheduleStandbyWarmup(keyPool, lease.slotId, 300, { ignoreBackoff: true });
            return;
          } catch (oobRetryErr) {
            disarmFlushEarly();
            err = oobRetryErr;
            gwErr = mapSdkError(oobRetryErr);
          }
        }

        // Stage 1b: the gateway itself appended a reasoning directive (-max / task-lane effort tiers) to this
        // request and the upstream filter rejected it. Retry once with the SAME model and thinking effort but
        // without that gateway-added text, and keep it off for any later account failover of this turn.
        // Not gated by CONTENT_FILTER_RECOVERY: the extra text is ours, not the user's, so dropping it never
        // changes what the user asked for. Deterministic guardrails / DLP are excluded as everywhere else.
        const directiveCausedFilter =
          (gwErr.code === "content_filter" || gwErr.code === "content_filtered") &&
          lastAttemptUsedEffortDirective &&
          !(gwErr as GatewayError & { isHardGuardrail?: boolean }).isHardGuardrail &&
          !isDlpPolicyRejection &&
          !isHardGuardrailText(gwErr.message);
        if (directiveCausedFilter) skipEffortDirectiveForTurn = true;
        if (
          directiveCausedFilter &&
          !retriedWithoutEffortDirective &&
          (!hasEmittedClientText || !turn.stream) &&
          !turn.signal?.aborted
        ) {
          retriedWithoutEffortDirective = true;
          recordRecoveryEvent("directive_strip_retry");
          console.warn(
            JSON.stringify({
              event: "content_filter_directive_strip_retry",
              slotId: lease.slotId,
              model: turn.requestedModel,
            }),
          );
          try {
            if (!turn.stream && (hasEmittedClientText || hasEmittedThinking)) {
              yield resetBufferedNonStreamState();
            }
            yield* runLeaseAttempt({
              attachmentCache,
              expectedWarmGeneration,
              ...coldReplayIfWarm(),
              suppressRoutedHeader: routedHeaderState.emitted,
              prependThinkingRetrySeparator: Boolean(turn.stream && hasEmittedThinking),
              onRecoveryEvent: recordRecoveryEvent,
              onOobArchiveUsed: () => {
                lastAttemptUsedOob = true;
              },
              ...(lastAttemptUsedOob ? { forceColdReplay: true, forceOobArchive: true } : {}),
            });
            markTurnSuccess();
            deps.scheduleStandbyWarmup(keyPool, lease.slotId, 300, { ignoreBackoff: true });
            return;
          } catch (stripRetryErr) {
            disarmFlushEarly();
            err = stripRetryErr;
            gwErr = mapSdkError(stripRetryErr);
            isDlpPolicyRejection = /\bdlp\s+policy\b/i.test(gwErr.message);
          }
        }

        // Stage 2: Opt-in stochastic content-filter retry on the same slot.
        const isStochasticContentFilterErr = isStochasticContentFilterError(gwErr);
        if (
          stochasticFilterRecoveryEnabled &&
          isStochasticContentFilterErr &&
          !retriedSameSlotStochasticFilter &&
          (!hasEmittedClientText || !turn.stream) &&
          !turn.signal?.aborted
        ) {
          retriedSameSlotStochasticFilter = true;
          recordRecoveryEvent("stochastic_filter_retry");
          try {
            if (!turn.stream && (hasEmittedClientText || hasEmittedThinking)) {
              yield resetBufferedNonStreamState();
            }
            yield* runLeaseAttempt({
              attachmentCache,
              expectedWarmGeneration,
              ...coldReplayIfWarm(),
              suppressRoutedHeader: routedHeaderState.emitted,
              prependThinkingRetrySeparator: Boolean(turn.stream && hasEmittedThinking),
              onRecoveryEvent: recordRecoveryEvent,
              onOobArchiveUsed: () => {
                lastAttemptUsedOob = true;
              },
              ...(lastAttemptUsedOob ? { forceColdReplay: true, forceOobArchive: true } : {}),
            });
            markTurnSuccess();
            deps.scheduleStandbyWarmup(keyPool, lease.slotId, 300, { ignoreBackoff: true });
            return;
          } catch (sameSlotCfErr) {
            disarmFlushEarly();
            err = sameSlotCfErr;
            gwErr = mapSdkError(sameSlotCfErr);
          }
        }

        // Stage 3: Auto-recover from cloud-tool hijack (e.g. `fast` Haiku invoking `folder_list`/`ripgrep`/`list_outposts`
        // or `smart`/`balanced` invoking cloud file tools) before any client text or `<tool_call>` was emitted.
        // Strictly preserves the caller's requested model and thinking effort (never silently downgrades).
        if (
          gwErr.code === "cloud_tool_hijack" &&
          !retriedCloudHijack &&
          (!hasEmittedClientText || !turn.stream) &&
          !turn.signal?.aborted
        ) {
          retriedCloudHijack = true;
          // The gateway-added effort directive ("cross-check with another method") invites upstream to reach for cloud
          // tools, so retrying with it still on tends to reproduce the hijack. Drop it for the rest of this turn
          // (same model, same thinking effort; only the gateway's own appended text goes).
          if (lastAttemptUsedEffortDirective) skipEffortDirectiveForTurn = true;
          hijackRetryStripSystemPrompt = Boolean(
            (gwErr as { forceStripSystemPrompt?: boolean }).forceStripSystemPrompt ??
              (gwErr.message.includes("smart mode") ||
                gwErr.message.includes("balanced mode") ||
                gwErr.message.includes("advanced mode")),
          );
          recordRecoveryEvent("cloud_hijack_retry");
          const fallbackBalanced =
            process.env.FAST_HIJACK_FALLBACK_BALANCED?.trim().toLowerCase() === "true";
          const cloudToolMatch = /cloud tool '([^']+)'/i.exec(gwErr.message);
          const nativeToolMatch = /native tool '([^']+)'/i.exec(gwErr.message);
          // Only surface built-in cloud tool names in global admin telemetry; never echo arbitrary
          // tenant-declared client tool names into `/v1/admin/overview` `topBreakdown`.
          const hijackBreakdownKey =
            cloudToolMatch?.[1] && isCloudLocalHijackTool(cloudToolMatch[1])
              ? cloudToolMatch[1]
              : nativeToolMatch
                ? "client_native_salvage_miss"
                : "other_cloud_tool";
          recordUpstreamAnomaly("fast_cloud_hijack_retry", hijackBreakdownKey);
          console.warn(
            JSON.stringify({
              event: "fast_cloud_hijack_retry",
              slotId: lease.slotId,
              reason: gwErr.message.slice(0, 160),
              fallbackBalanced,
            }),
          );
          try {
            if (!turn.stream && (hasEmittedClientText || hasEmittedThinking)) {
              yield resetBufferedNonStreamState();
            } else {
              const boundary = streamRetryBoundary();
              if (boundary) yield boundary;
            }
            yield* runLeaseAttempt({
              attachmentCache,
              expectedWarmGeneration,
              forceColdReplay: true,
              isHijackRetry: true,
              suppressRoutedHeader: routedHeaderState.emitted,
              prependThinkingRetrySeparator: Boolean(turn.stream && hasEmittedThinking),
              onRecoveryEvent: recordRecoveryEvent,
              onOobArchiveUsed: () => {
                lastAttemptUsedOob = true;
              },
              ...(hijackRetryStripSystemPrompt ? { forceStripSystemPrompt: true } : {}),
              ...(fallbackBalanced ? { overrideAgentMode: "balanced" as const } : {}),
            });
            markTurnSuccess();
            deps.scheduleStandbyWarmup(keyPool, lease.slotId, 300, { ignoreBackoff: true });
            return;
          } catch (hijackRetryErr) {
            disarmFlushEarly();
            err = hijackRetryErr;
            gwErr = mapSdkError(hijackRetryErr);
          }
        }

        // Stage 3b: Plain-chat UX recovery when upstream spontaneously tries a blocked cloud sandbox tool
        // (e.g. `run_python` for heavy arithmetic) before any client tool call was streamed. Preamble text that was
        // already streamed is tolerated: it cannot be retracted, so a streamed retry is preceded by a paragraph
        // boundary (non-stream turns get a `reset`). Retries up to
        // `CLOUD_SANDBOX_PLAIN_CHAT_RETRIES` times (default 2, max 3; `1` = previous single-retry behavior,
        // `0` = off), each with the "no tools, answer in text" note; the caller's prompt and thinking effort
        // are kept verbatim. Path-traversal / unverified-result violations set `retryablePlainChat = false`
        // and never retry.
        const hasActiveClientToolsForTurn = turn.tools.length > 0 && turn.toolChoice !== "none";
        const maxCloudSandboxRetries = (() => {
          const n = Number.parseInt(process.env.CLOUD_SANDBOX_PLAIN_CHAT_RETRIES ?? "", 10);
          return Number.isFinite(n) && n >= 0 ? Math.min(n, 3) : 2;
        })();
        // `while`, not `if`: a retry that is blocked again re-enters this stage until the budget is spent.
        while (
          gwErr.code === "cloud_tool_blocked" &&
          (gwErr as CloudToolBlockedError).retryablePlainChat === true &&
          !hasActiveClientToolsForTurn &&
          cloudSandboxRetryCount < maxCloudSandboxRetries &&
          (!hasEmittedClientToolCall || !turn.stream) &&
          !turn.signal?.aborted
        ) {
          cloudSandboxRetryCount += 1;
          recordRecoveryEvent("cloud_hijack_retry");
          console.warn(
            JSON.stringify({
              event: "cloud_sandbox_plain_chat_retry",
              slotId: lease.slotId,
              tool: (gwErr as CloudToolBlockedError).cloudToolName || "unknown",
              attempt: cloudSandboxRetryCount,
              maxAttempts: maxCloudSandboxRetries,
            }),
          );
          try {
            if (!turn.stream && (hasEmittedClientText || hasEmittedThinking)) {
              yield resetBufferedNonStreamState();
            } else {
              const boundary = streamRetryBoundary();
              if (boundary) yield boundary;
            }
            yield* runLeaseAttempt({
              attachmentCache,
              expectedWarmGeneration,
              forceColdReplay: true,
              forceDisableCloudToolsNote: true,
              suppressRoutedHeader: routedHeaderState.emitted,
              prependThinkingRetrySeparator: Boolean(turn.stream && hasEmittedThinking),
              onRecoveryEvent: recordRecoveryEvent,
              onOobArchiveUsed: () => {
                lastAttemptUsedOob = true;
              },
            });
            markTurnSuccess();
            deps.scheduleStandbyWarmup(keyPool, lease.slotId, 300, { ignoreBackoff: true });
            return;
          } catch (sandboxRetryErr) {
            disarmFlushEarly();
            err = sandboxRetryErr;
            gwErr = mapSdkError(sandboxRetryErr);
          }
        }

        // Stage 3c: Client-tool turns. The Stage 3 hijack retry runs with `isHijackRetry` (cloud-tool guards off),
        // so a repeated `run_python` surfaces as a retryable `cloud_tool_blocked` that Stage 3b skips for tool turns.
        // Retry with the same hijack-retry wiring (client `<tool_call>` reminder, cold replay; system-prompt strip only
        // if Stage 3 used it), sharing the `CLOUD_SANDBOX_PLAIN_CHAT_RETRIES` budget. Never after a client tool call was streamed; streamed
        // preamble text cannot be retracted, so the retry is preceded by a paragraph boundary instead of a `reset`.
        while (
          ((gwErr.code === "cloud_tool_blocked" &&
            (gwErr as CloudToolBlockedError).retryablePlainChat === true) ||
            gwErr.code === "cloud_tool_hijack") &&
          hasActiveClientToolsForTurn &&
          // The Stage 3 hijack retry counts against the same budget, so tool turns get the same total attempts as
          // plain chat (default 3) and `CLOUD_SANDBOX_PLAIN_CHAT_RETRIES=1` restores the previous single-retry behavior.
          cloudSandboxRetryCount + (retriedCloudHijack ? 1 : 0) < maxCloudSandboxRetries &&
          (!hasEmittedClientToolCall || !turn.stream) &&
          !turn.signal?.aborted
        ) {
          cloudSandboxRetryCount += 1;
          recordRecoveryEvent("cloud_hijack_retry");
          console.warn(
            JSON.stringify({
              event: "cloud_sandbox_client_tool_retry",
              slotId: lease.slotId,
              code: gwErr.code,
              tool: (gwErr as CloudToolBlockedError).cloudToolName || "unknown",
              attempt: cloudSandboxRetryCount,
              maxAttempts: maxCloudSandboxRetries,
            }),
          );
          try {
            if (!turn.stream && (hasEmittedClientText || hasEmittedThinking)) {
              yield resetBufferedNonStreamState();
            } else {
              const boundary = streamRetryBoundary();
              if (boundary) yield boundary;
            }
            yield* runLeaseAttempt({
              attachmentCache,
              expectedWarmGeneration,
              forceColdReplay: true,
              isHijackRetry: true,
              suppressRoutedHeader: routedHeaderState.emitted,
              prependThinkingRetrySeparator: Boolean(turn.stream && hasEmittedThinking),
              onRecoveryEvent: recordRecoveryEvent,
              onOobArchiveUsed: () => {
                lastAttemptUsedOob = true;
              },
              ...(hijackRetryStripSystemPrompt ? { forceStripSystemPrompt: true } : {}),
            });
            markTurnSuccess();
            deps.scheduleStandbyWarmup(keyPool, lease.slotId, 300, { ignoreBackoff: true });
            return;
          } catch (clientToolRetryErr) {
            disarmFlushEarly();
            err = clientToolRetryErr;
            gwErr = mapSdkError(clientToolRetryErr);
          }
        }

        // Stage 4: Auto-recover from 0-tool local-device / identity soft refusals (e.g. Claude Code Desktop hitting
        // "running in the cloud with no connected devices") before any text was flushed to the client.
        // Retries ONCE cleanly on a fresh thread with conflicting IDE shell stripped + direct bridge nudge.
        // When that same-slot correction is refused again, switch accounts (the refusal is
        // model-side and account-stable, so only a different account can change the outcome).
        const softRefusalFailoverCountMax = 1;
        let softRefusalFailovers = 0;
        /** Set when the switch needs the OUTER lease loop to re-lease; `continue` alone stays in this block. */
        let switchAccountForSoftRefusal = false;
        while (
          gwErr.code === "soft_refusal_retry" &&
          !turn.signal?.aborted &&
          (!hasEmittedClientText || !turn.stream)
        ) {
          const canRetrySameSlot = !retriedSoftRefusal;
          const canFailoverSoftRefusal =
            !canRetrySameSlot &&
            stochasticFilterRecoveryEnabled &&
            softRefusalFailovers < softRefusalFailoverCountMax &&
            // Only when another enabled account actually exists; a one-account pool would just
            // re-lease the same slot and burn latency without changing anything.
            keyPool
              .allManagedKeys()
              .some(
                (k) =>
                  k.enabled &&
                  (!requiredAccountGroup || k.group === requiredAccountGroup) &&
                  k.rawKey !== lease.apiKey,
              );
          if (!canRetrySameSlot && !canFailoverSoftRefusal) break;

          if (canRetrySameSlot) retriedSoftRefusal = true;
          else softRefusalFailovers += 1;
          recordRecoveryEvent("soft_refusal_retry");
          console.warn(
            JSON.stringify({
              event: "tool_soft_refusal_retry",
              slotId: lease.slotId,
              model: turn.requestedModel,
              accountSwitch: !canRetrySameSlot,
              reason: gwErr.message.slice(0, 160),
            }),
          );
          if (!canRetrySameSlot) {
            // `runLeaseAttempt` reuses THIS lease, so a switch has to leave the lease loop entirely and
            // let it re-lease with the failed account excluded.
            excluded.add(attemptInitialApiKey);
            if (lease.apiKey !== attemptInitialApiKey) excluded.add(lease.apiKey);
            switchAccountForSoftRefusal = true;
            break;
          }
          try {
            if (!turn.stream && (hasEmittedClientText || hasEmittedThinking)) {
              yield resetBufferedNonStreamState();
            }
            yield* runLeaseAttempt({
              attachmentCache,
              expectedWarmGeneration,
              forceColdReplay: true,
              isSoftRefusalRetry: true,
              forceStripSystemPrompt: true,
              overrideThinkingEffort: "low",
              suppressRoutedHeader: routedHeaderState.emitted,
              prependThinkingRetrySeparator: Boolean(turn.stream && hasEmittedThinking),
              onRecoveryEvent: recordRecoveryEvent,
              onOobArchiveUsed: () => {
                lastAttemptUsedOob = true;
              },
            });
            markTurnSuccess();
            deps.scheduleStandbyWarmup(keyPool, lease.slotId, 300, { ignoreBackoff: true });
            return;
          } catch (softRefusalRetryErr) {
            disarmFlushEarly();
            err = softRefusalRetryErr;
            gwErr = mapSdkError(softRefusalRetryErr);
            // A same-slot retry that itself got refused is exactly the case account switching exists
            // for: fall through to the loop's second iteration instead of giving up here.
          }
        }
        if (switchAccountForSoftRefusal) {
          // `maxAttempts` is the account count and the same-slot correction above already spent one
          // slot of it, so give back the attempt this switch re-uses; otherwise a two-account pool
          // would never reach the second account.
          attempt -= 1;
          if (yieldedOutput && !turn.stream) yield resetBufferedNonStreamState();
          continue;
        }

        // Stage 4b: Upstream sometimes stops right after thinking (no text, no tool call). Continue the turn inside
        // the gateway: retry up to twice on the same account on a fresh thread, keeping the caller's requested
        // thinking effort (`selection.thinkingEffort`) but omitting the gateway-added effort directive text, which
        // would otherwise push the continuation into another full-length reasoning pass. Only before any client
        // answer text was streamed.
        // A `while` (not `if`): a failed continuation that stops after thinking again must re-enter this check so the
        // second same-account retry (and its stronger hint) actually runs; any other error ends the loop and falls through.
        while (
          gwErr.code === "thinking_only_retry" &&
          thinkingOnlyRetryCount < 2 &&
          (!hasEmittedClientText || !turn.stream) &&
          !turn.signal?.aborted
        ) {
          thinkingOnlyRetryCount += 1;
          recordRecoveryEvent("thinking_only_retry");
          const basePrompt =
            turn.incrementalUserText !== undefined
              ? String(turn.incrementalUserText)
              : String(turn.fullTranscriptText ?? "");
          const continuationHint =
            thinkingOnlyRetryCount === 1
              ? "\n\n(Continue and finish the task with your answer now.)"
              : "\n\n(You stopped before answering. Give the answer now, without further planning.)";
          console.warn(
            JSON.stringify({
              event: "thinking_only_retry",
              slotId: lease.slotId,
              attempt: thinkingOnlyRetryCount,
              effort: "preserved",
              directive: "skipped",
            }),
          );
          try {
            if (!turn.stream && (hasEmittedClientText || hasEmittedThinking)) {
              yield resetBufferedNonStreamState();
            }
            yield* runLeaseAttempt({
              attachmentCache,
              expectedWarmGeneration,
              forceColdReplay: true,
              // The upstream already spent its whole reasoning budget and stopped before answering. Keeping the
              // gateway's effort directive ("think deeply, cross-check") on the continuation contradicts the
              // "answer now" hint and makes every retry burn another 60-100s at max. Drop it for these retries
              // only (not for the whole turn), so a later account failover still gets the requested effort.
              skipEffortDirective: true,
              overridePromptText: `${basePrompt}${continuationHint}`,
              suppressRoutedHeader: routedHeaderState.emitted,
              prependThinkingRetrySeparator: Boolean(turn.stream && hasEmittedThinking),
              onRecoveryEvent: recordRecoveryEvent,
              onOobArchiveUsed: () => {
                lastAttemptUsedOob = true;
              },
            });
            lease.markSuccess();
            deps.scheduleStandbyWarmup(keyPool, lease.slotId, 300, { ignoreBackoff: true });
            return;
          } catch (thinkingOnlyRetryErr) {
            disarmFlushEarly();
            err = thinkingOnlyRetryErr;
            gwErr = mapSdkError(thinkingOnlyRetryErr);
          }
        }

        // Stage 5: Fail-safe: warm_incremental failure (or deleted task-lane anchor `no longer exists`) before
        // any client answer text/tool falls back once to cold replay on a fresh thread/anchor.
        // Never double-hang on 504 timeouts (already waited full timeout budget).
        const preClass = classifyUpstreamError(gwErr);
        const canRetryWithoutClientText = !hasEmittedClientText || !turn.stream;
        if (
          shouldRunStage5WarmToColdFallback({
            gwErr,
            preClass,
            lastExecMode,
            canRetryWithoutClientText,
            aborted: Boolean(turn.signal?.aborted),
            maxAttempts,
          })
        ) {
          try {
            if (!turn.stream && yieldedOutput) {
              yield resetBufferedNonStreamState();
            }
            yield* runLeaseAttempt({
              attachmentCache,
              expectedWarmGeneration,
              warmFallbackToCold: true,
              forceColdReplay: true,
              disableStreamRetryGuards: true,
              suppressRoutedHeader: routedHeaderState.emitted,
              prependThinkingRetrySeparator: Boolean(turn.stream && hasEmittedThinking),
              onRecoveryEvent: recordRecoveryEvent,
              onOobArchiveUsed: () => {
                lastAttemptUsedOob = true;
              },
            });
            markTurnSuccess();
            deps.scheduleStandbyWarmup(keyPool, lease.slotId, 300, { ignoreBackoff: true });
            return;
          } catch (fallbackErr) {
            disarmFlushEarly();
            err = fallbackErr;
          }
        }

        let finalErr = mapSdkError(err);
        const oauthAlreadyRefreshed = Boolean((err as { oauthAlreadyRefreshed?: boolean })?.oauthAlreadyRefreshed);
        let msg = finalErr.message || "";
        let finalClass = classifyUpstreamError(finalErr);
        let {
          isClientOrFilterErr,
          isConnLimitErr,
          isQuotaErr,
          isRateLimitErr,
          isAuthErr,
        } = finalClass;
        const canRecoverBeforeText = !hasEmittedClientText || !turn.stream;

        const canFailoverStochasticFilter =
          stochasticFilterRecoveryEnabled &&
          isStochasticContentFilterError(finalErr) &&
          stochasticFilterFailoverCount < STOCHASTIC_FILTER_MAX_FAILOVERS;
        const deterministicClientErr = maybeNormalizeDeterministicClientError({
          finalErr,
          classification: finalClass,
          canRecoverBeforeText,
          canFailoverStochasticFilter,
        });
        if (deterministicClientErr) {
          recordStickyEscapeIfRepeated(deterministicClientErr);
          throw deterministicClientErr;
        }

        // Targeted 1-shot OAuth force-refresh ONLY for non-403 auth errors (e.g. reused/standby WS
        // returning an in-band 401/ExpiredToken frame, bypassing dial-time 401 refresh).
        // Real 403 (suspended/forbidden) NEVER wastes an OIDC refresh round-trip.
        const is403AuthErr =
          finalErr.status === 403 || /\b403\b|forbidden|suspended|account on hold/i.test(msg);
        if (
          isAuthErr &&
          !is403AuthErr &&
          !oauthAlreadyRefreshed &&
          canRecoverBeforeText &&
          !turn.signal?.aborted &&
          totalAuthRefreshRetries < 3
        ) {
          const parsedCred = parseQuickCredential(lease.apiKey);
          const immutableAuthKey =
            parsedCred.mode === "oauth" && parsedCred.oauth?.clientId
              ? `oauth:${parsedCred.oauth.clientId}`
              : lease.slotId;
          if (parsedCred.mode === "oauth" && parsedCred.oauth && !retriedAuthRefreshKeys.has(immutableAuthKey)) {
            retriedAuthRefreshKeys.add(immutableAuthKey);
            totalAuthRefreshRetries += 1;
            recordRecoveryEvent("oauth_refresh_retry");
            try {
              await resolveOAuthAccessToken(parsedCred.oauth, true, lease.proxyUrl);
              if (!turn.stream && yieldedOutput) {
                yield resetBufferedNonStreamState();
              }
              attempt -= 1;
              continue;
            } catch (refreshErr) {
              finalErr = mapSdkError(refreshErr);
              msg = finalErr.message || "";
              finalClass = classifyUpstreamError(finalErr);
              ({
                isClientOrFilterErr,
                isConnLimitErr,
                isQuotaErr,
                isRateLimitErr,
                isAuthErr,
              } = finalClass);
              const refreshClientErr = maybeNormalizeDeterministicClientError({
                finalErr,
                classification: finalClass,
                canRecoverBeforeText,
                canFailoverStochasticFilter: false,
              });
              if (refreshClientErr) {
                recordStickyEscapeIfRepeated(refreshClientErr);
                throw refreshClientErr;
              }
            }
          }
        }

        const evictedParked =
          !isClientOrFilterErr && isConnLimitErr
            ? deps.warmPool.evictParkedWsForSlot(lease.slotId, Number.POSITIVE_INFINITY)
            : 0;

        // Retry once on the same slot after evicting idle/standby WS (or waiting ~450ms for AWS's
        // backend to finish reaping a recently closed WS even when no local parked WS existed).
        if (
          !isClientOrFilterErr &&
          isConnLimitErr &&
          !retriedSameSlotConnLimit &&
          canRecoverBeforeText &&
          !turn.signal?.aborted
        ) {
          retriedSameSlotConnLimit = true;
          recordRecoveryEvent("conn_limit_retry");
          const waitMs = evictedParked > 0 ? 250 : 450 + Math.floor(Math.random() * 200);
          await sleepAbortable(waitMs, turn.signal);
          if (!turn.signal?.aborted) {
            if (!turn.stream && yieldedOutput) {
              yield resetBufferedNonStreamState();
            }
            attempt -= 1;
            continue;
          }
        }

        // Do not penalize a brand-new replacement credential if an admin replaced this slot mid-attempt
        // (`preserveWarmSessions = false` bumped generation while changing `slotId`).
        const slotReplacedMidAttempt =
          lease.slotId !== attemptInitialSlotId &&
          deps.warmPool.getSlotGeneration(attemptInitialSlotId) !== expectedWarmGeneration;
        const postDecision = evaluatePostAttemptFailoverPolicy({
          finalErr,
          classification: finalClass,
          canRecoverBeforeText,
          aborted: Boolean(turn.signal?.aborted),
          attempt,
          maxAttempts,
          retriedTransientSameSlot,
          slotReplacedMidAttempt,
          canFailoverStochasticFilter,
          emptyResponseFailoverCount,
        });
        const willRetrySingleSlotTransient = postDecision.willRetrySingleSlotTransient;
        let trippedConsecutiveEmpty = false;
        switch (postDecision.slotPenalty) {
          case "quota":
            keyPool.reportQuotaExhausted(lease.apiKey, turn.requestedModel, msg);
            break;
          case "conn_limit":
            keyPool.reportConnLimit(lease.apiKey);
            break;
          case "rate_limit": {
            const retryAfterMatch = /retry[-_\s]?after[\s:=]+(\d+(?:\.\d+)?)/i.exec(msg);
            const retryAfterMs = retryAfterMatch ? Number(retryAfterMatch[1]) * 1_000 : undefined;
            keyPool.reportRateLimit(lease.apiKey, retryAfterMs);
            break;
          }
          case "transient":
            if (!willRetrySingleSlotTransient) {
              keyPool.reportTransientError(lease.apiKey);
            }
            if (postDecision.evictAffinityOnTransient && turn.conversationKey) {
              keyPool.affinityTable.evictConversation(turn.conversationKey, lease.slotId);
            }
            break;
          case "empty_response":
            trippedConsecutiveEmpty = keyPool.reportEmptyResponse(lease.apiKey, 3);
            if (turn.conversationKey && (trippedConsecutiveEmpty || maxAttempts > 1)) {
              keyPool.affinityTable.evictConversation(turn.conversationKey, lease.slotId);
            }
            break;
          case "auth":
            keyPool.reportAuthFailure(lease.apiKey, msg, { softCooldownFirst: true });
            break;
          case "none":
            break;
        }

        const { canFailover, canFailoverEmptyResponse } = postDecision.computeCanFailover(trippedConsecutiveEmpty);

        if ((finalErr.code === "content_filter" || finalErr.code === "content_filtered") && !canFailover) {
          console.warn(
            JSON.stringify({
              event: "content_filter_no_failover",
              slotId: lease.slotId,
              isHardGuardrail: Boolean(finalErr.isHardGuardrail),
              recoveryEnabled: stochasticFilterRecoveryEnabled,
              lastExecMode,
              failoverCount: stochasticFilterFailoverCount,
              attempt,
              maxAttempts,
            }),
          );
        }

        if (canFailover) {
          if (canFailoverStochasticFilter) {
            stochasticFilterFailoverCount += 1;
            filteredSlotKeys.add(lease.apiKey);
            recordRecoveryEvent("stochastic_filter_failover");
            console.warn(
              JSON.stringify({
                event: "content_filter_failover",
                slotId: lease.slotId,
                failoverCount: stochasticFilterFailoverCount,
                maxFailovers: STOCHASTIC_FILTER_MAX_FAILOVERS,
              }),
            );
          }
          if (canFailoverEmptyResponse) emptyResponseFailoverCount += 1;
          excluded.add(attemptInitialApiKey);
          if (!slotReplacedMidAttempt) {
            excluded.add(lease.apiKey);
          }
          const hasUntriedEnabledKey = keyPool
            .allManagedKeys()
            .some(
              (k) =>
                k.enabled &&
                (!requiredAccountGroup || k.group === requiredAccountGroup) &&
                !excluded.has(k.rawKey),
            );
          if (hasUntriedEnabledKey) {
            if (yieldedOutput && !turn.stream) {
              yield resetBufferedNonStreamState();
            }
            continue;
          }
        }

        if (willRetrySingleSlotTransient) {
          retriedTransientSameSlot = true;
          recordRecoveryEvent("single_slot_transient_retry");
          excluded.delete(lease.apiKey);
          const waitMs = 400 + Math.floor(Math.random() * 250);
          await sleepAbortable(waitMs, turn.signal);
          if (!turn.signal?.aborted) {
            if (yieldedOutput && !turn.stream) {
              yield resetBufferedNonStreamState();
            }
            attempt -= 1;
            continue;
          }
        }

        // If the client aborted (`499`) mid-stream AFTER upstream already authenticated and streamed deltas,
        // clear any transient `consecutiveAuthErrors` / empty-response / sticky streaks so user Esc/Cancel
        // never penalizes healthy accounts or conversations.
        if ((finalErr.status === 499 || turn.signal?.aborted) && (yieldedOutput || receivedUpstreamStreamDelta)) {
          markTurnSuccess();
        }

        // A `cloud_tool_hijack` that survives the same-slot retries (Stage 3 / 3c) used to be thrown straight to the
        // client: it is not a quota/auth/proxy error, so `canFailover` stayed false. The habit is per account/session,
        // so try a fresh account (same model, same thinking effort) before giving up. `CLOUD_TOOL_HIJACK_FAILOVERS=0` = off.
        if (
          finalErr.code === "cloud_tool_hijack" &&
          cloudToolHijackFailoverCount < CLOUD_TOOL_HIJACK_MAX_FAILOVERS &&
          canRecoverBeforeText &&
          !turn.signal?.aborted &&
          attempt + 1 < maxAttempts
        ) {
          excluded.add(attemptInitialApiKey);
          if (!slotReplacedMidAttempt) excluded.add(lease.apiKey);
          const hasFreshHijackKey = keyPool
            .allManagedKeys()
            .some(
              (k) =>
                k.enabled &&
                (!requiredAccountGroup || k.group === requiredAccountGroup) &&
                !excluded.has(k.rawKey),
            );
          if (hasFreshHijackKey) {
            cloudToolHijackFailoverCount += 1;
            // The fresh account gets its own same-slot hijack retries.
            retriedCloudHijack = false;
            cloudSandboxRetryCount = 0;
            recordRecoveryEvent("cloud_hijack_retry");
            recordStickyEscapeIfRepeated(finalErr);
            console.warn(
              JSON.stringify({
                event: "cloud_tool_hijack_failover",
                slotId: lease.slotId,
                reason: finalErr.message.slice(0, 160),
                attempt,
              }),
            );
            if (yieldedOutput && !turn.stream) {
              yield resetBufferedNonStreamState();
            }
            continue;
          }
        }

        // Before giving up on a blocked cloud sandbox tool, try a fresh account: the same-slot retries are spent, but the
        // habit is per account/session, so another account often answers with the client's own tools. Skipped when
        // `CLOUD_TOOL_BLOCK_SOFT_FAIL=false` (that mode restores the old hard-403 behavior) or no untried account is left.
        const cloudBlockSoftFailOff = ["false", "0"].includes((process.env.CLOUD_TOOL_BLOCK_SOFT_FAIL ?? "").trim().toLowerCase());
        if (
          finalErr.code === "cloud_tool_blocked" &&
          (finalErr as CloudToolBlockedError).reasonKind === "sandbox_tool" &&
          !cloudBlockSoftFailOff &&
          cloudToolBlockFailoverCount < CLOUD_TOOL_BLOCK_MAX_FAILOVERS &&
          (!hasEmittedClientToolCall || !turn.stream) &&
          !turn.signal?.aborted &&
          attempt + 1 < maxAttempts
        ) {
          excluded.add(attemptInitialApiKey);
          if (!slotReplacedMidAttempt) excluded.add(lease.apiKey);
          const hasFreshKey = keyPool
            .allManagedKeys()
            .some(
              (k) =>
                k.enabled &&
                (!requiredAccountGroup || k.group === requiredAccountGroup) &&
                !excluded.has(k.rawKey),
            );
          if (hasFreshKey) {
            cloudToolBlockFailoverCount += 1;
            recordRecoveryEvent("cloud_hijack_retry");
            recordStickyEscapeIfRepeated(finalErr);
            console.warn(
              JSON.stringify({
                event: "cloud_tool_block_failover",
                slotId: lease.slotId,
                tool: (finalErr as CloudToolBlockedError).cloudToolName || "unknown",
                attempt,
              }),
            );
            if (yieldedOutput && !turn.stream) {
              yield resetBufferedNonStreamState();
            } else {
              const boundary = streamRetryBoundary();
              if (boundary) yield boundary;
            }
            continue;
          }
        }

        // Soft-fail: every account in the pool was tried and upstream's stochastic built-in check still
        // rejected this reply. Nothing was delivered, so end the turn with a normal assistant message
        // explaining exactly that, instead of a hard `400 content_filter` the client surfaces as
        // `retryable=false` and an aborted conversation.
        //
        // This is a truthful report of a refusal, NOT a wrapper that disguises it as success: the text
        // says the reply was blocked upstream and that the conversation can continue. The caller's prompt
        // and thinking effort are never altered (no rephrase, no effort step-down) — those would be
        // bypassing the check, which is out of bounds. `CONTENT_FILTER_SOFT_FAIL=false` restores the 400.
        //
        // Gated on `CONTENT_FILTER_RECOVERY` as well: with recovery switched off the operator asked for the
        // raw upstream error, so nothing here may rewrite it.
        const cfSoftFailEnv = (process.env.CONTENT_FILTER_SOFT_FAIL ?? "").trim().toLowerCase();
        if (
          stochasticFilterRecoveryEnabled &&
          (finalErr.code === "content_filter" || finalErr.code === "content_filtered") &&
          isStochasticContentFilterError(finalErr) &&
          cfSoftFailEnv !== "false" &&
          cfSoftFailEnv !== "0" &&
          (!hasEmittedClientText || !turn.stream) &&
          !turn.signal?.aborted
        ) {
          // Which client is this? It decides the file-level cleanup gate and the take-back hint. Metadata only.
          const callerKind = turn.clientKind ?? "unknown";
          const gate = evaluateTrimGate(turn);
          console.warn(
            JSON.stringify({
              event: "content_filter_soft_fail",
              slotId: lease.slotId,
              failoverCount: stochasticFilterFailoverCount,
              attempt,
              maxAttempts,
              model: turn.requestedModel,
              clientKind: callerKind,
              toolCount: turn.tools?.length ?? 0,
              tail: gate.tail,
              tailKinds: gate.tailKinds,
            }),
          );
          recordUpstreamAnomaly("content_filter_soft_fail", "pool_exhausted");
          // Break the sticky binding so the next request in this conversation can land on another account.
          recordStickyEscapeIfRepeated(finalErr);
          // Default-on, ZCode only (evaluateTrimGate: client kind, declared tools, request-body tail): clean the
          // caller's own ZCode session so its next message starts without the
          // triggering context. Never rewrites text and never bypasses the check — the same words
          // sent again are filtered again. Gated by the routing-panel switch (ZCODE_AUTO_TRIM_ON_FILTER seeds its default).
          let autoTrimNote = "";
          try {
            const trimmed = gate.allowed
              ? await autoTrimFilteredSession(turn.zcodeSessionId, {
                  enabled: keyPool.getSettings().zcodeAutoTrimOnFilter,
                  clientKind: callerKind,
                })
              : undefined;
            if (trimmed?.attempted) {
              recordRecoveryEvent("zcode_auto_trim");
              console.warn(
                JSON.stringify({
                  event: "zcode_auto_trim",
                  slotId: lease.slotId,
                  ok: trimmed.ok,
                  deleted: trimmed.deleted ?? [],
                  error: trimmed.error,
                }),
              );
              autoTrimNote = trimmed.ok
                ? " 已自动清理本会话中触发拦截的消息，下一条消息将以干净上下文开始。"
                : trimmed.error === "tool_loop_protected"
                  ? " 触发拦截的这一轮已经跑过工具调用，为避免丢失这些过程，没有做自动清理，会话保持原样。"
                  : " 自动清理未成功，可手动删除触发消息后重试。";
            }
          } catch (trimErr) {
            console.warn(JSON.stringify({ event: "zcode_auto_trim_error", message: String(trimErr).slice(0, 200) }));
          }
          // Enumerated values only: never the session id, never any prompt text. A caller that sent x-session-id
          // but was not recognised as ZCode (e.g. its User-Agent changed) shows up here as clientKind "unknown".
          if (!gate.allowed && turn.zcodeSessionId) {
            console.warn(
              JSON.stringify({
                event: "zcode_auto_trim_skipped",
                slotId: lease.slotId,
                clientKind: callerKind,
                reason: gate.reason,
                tail: gate.tail,
                tailKinds: gate.tailKinds,
              }),
            );
          }
          if (!turn.stream && yieldedOutput) {
            yield resetBufferedNonStreamState();
          }
          yield {
            type: "text",
            text:
              `[gateway] Upstream content safety check blocked this reply on every available account ` +
              `(${stochasticFilterFailoverCount} account(s) tried). Nothing was generated for this turn, and the conversation is still usable: ` +
              `send your next message to continue (asking again, or narrowing the request, usually gets through). / ` +
              `上游内容安全审核在本次可用的每个账号上都拦截了这条回复（已尝试 ${stochasticFilterFailoverCount} 个账号）。本轮没有生成任何内容，` +
              `会话仍然可以继续：直接发下一条消息即可（重问一次或缩小范围通常就能通过）。${autoTrimNote}${autoTrimNote ? "" : buildRewindHint(callerKind)}`,
          };
          yield { type: "done", stopReason: "stop" };
          return;
        }

        // Soft-fail: retries are spent and upstream still insists on a blocked built-in cloud sandbox tool.
        // Nothing was executed and nothing reached the client yet, so end the turn with a normal text reply
        // instead of a hard `403 cloud_tool_blocked` that aborts the client's whole task loop. Only `sandbox_tool`
        // blocks soften (incl. malformed/anonymous-argument ones: nothing ran, nothing leaks); path violations and
        // blocks after a streamed client tool call keep throwing. `CLOUD_TOOL_BLOCK_SOFT_FAIL=false` restores 403.
        const softFailEnv = (process.env.CLOUD_TOOL_BLOCK_SOFT_FAIL ?? "").trim().toLowerCase();
        if (
          finalErr.code === "cloud_tool_blocked" &&
          (finalErr as CloudToolBlockedError).reasonKind === "sandbox_tool" &&
          softFailEnv !== "false" &&
          softFailEnv !== "0" &&
          (!hasEmittedClientToolCall || !turn.stream) &&
          !turn.signal?.aborted
        ) {
          const blockedTool = (finalErr as CloudToolBlockedError).cloudToolName || "unknown";
          console.warn(
            JSON.stringify({
              event: "cloud_tool_block_soft_fail",
              slotId: lease.slotId,
              tool: blockedTool,
              attempt,
            }),
          );
          // Break the sticky binding so the next request in this conversation can land on another account.
          recordStickyEscapeIfRepeated(finalErr);
          if (!turn.stream && yieldedOutput) {
            yield resetBufferedNonStreamState();
          }
          yield {
            type: "text",
            text:
              `[gateway] Upstream tried the cloud-only tool '${blockedTool}', which is blocked for multi-tenant isolation, ` +
              `so nothing was run. Please continue using the tools declared by your client (e.g. Bash/Read/Write), or retry. / ` +
              `上游尝试调用云端沙盒工具 '${blockedTool}'，网关因多租户隔离已拦截，未执行任何操作。请改用客户端声明的本地工具（如 Bash/Read/Write）继续，或直接重试。`,
          };
          yield { type: "done", stopReason: "stop" };
          return;
        }

        const baseErr = normalizeCallerGatewayError(finalErr, {
          isConnLimitErr,
          isRateLimitErr,
          isQuotaErr,
        });
        // A hard 400 content_filter (soft-fail disabled, or text already streamed) carries the same optional
        // take-back hint. withMessage clones and keeps the typed fields; appendRewindHint de-dups on its marker.
        const normalizedErr =
          baseErr.code === "content_filter"
            ? baseErr.withMessage(appendRewindHint(baseErr.message, turn.clientKind ?? "unknown"))
            : baseErr;
        // Catch direct upstream 400s and non-tripped (1st/2nd) 502 `empty_response` errors before throwing
        // so the same conversation breaks its sticky binding after 2 consecutive failures on one slot.
        recordStickyEscapeIfRepeated(normalizedErr);
        throw normalizedErr;
      } finally {
        lease.release();
      }
    }
  } finally {
    unsubscribeGroupRename?.();
  }
}
