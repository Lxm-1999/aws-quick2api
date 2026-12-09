import { resolveOAuthAccessToken } from "../../aws-quick/oauth-client.js";
import { parseQuickCredential } from "../../aws-quick/outpost-singleton.js";
import {
  DEFAULT_CODING_AGENT_INSTRUCTIONS,
  normalizeChatAgentShortId,
} from "../../aws-quick/ws-transport.js";
import type { TurnRecoveryEventTag } from "../../services/request-logger.js";
import type { ExecutionModeTag } from "../../services/usage-tracker.js";
import type { UpstreamKeyPool } from "../key-pool.js";
import { jsonStringUtf8Bytes } from "../media-utils.js";
import { RequestAttachmentCache } from "../request-attachment-cache.js";
import type { CloudToolBlockedError } from "../stream/cloud-tool-guard.js";
import { GatewayError, type GatewayStreamEvent, type ParsedProtocolTurn } from "../types.js";
import { classifyUpstreamError, mapSdkError } from "../upstream-errors.js";
import { isHardGuardrailText } from "./engine-helpers.js";
import type { WarmSessionPool } from "../warm-session-pool.js";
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

export interface TurnFailoverDeps {
  warmPool: WarmSessionPool;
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
  let stochasticFilterFailoverCount = 0;
  /** Cap on how many other accounts a `content_filter`ed request may try (bounds worst-case latency). */
  const STOCHASTIC_FILTER_MAX_FAILOVERS = 2;
  let retriedStochasticThinkingOff = false;
  /** Whether thinking was on for the last attempt, so the thinking-off last resort only fires when it can help. */
  let stochasticThinkingOn = false;
  let yieldedOutput = false;
  let hasEmittedClientText = false;
  let hasEmittedThinking = false;
  const routedHeaderState = { emitted: false };
  const resetBufferedNonStreamState = (): GatewayStreamEvent => {
    yieldedOutput = false;
    hasEmittedClientText = false;
    hasEmittedThinking = false;
    routedHeaderState.emitted = false;
    return { type: "reset" };
  };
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
  let cloudSandboxRetryCount = 0;
  const recoveryEvents: TurnRecoveryEventTag[] = [];
  let lastExecMetaSnapshot: TurnExecMeta | undefined;
  const recordRecoveryEvent = (tag: TurnRecoveryEventTag): void => {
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
      const wrappedMeta: OnTurnExecMeta = (meta) => {
        lastExecMode = meta.execMode;
        if (typeof meta.thinkingEffort === "string") {
          stochasticThinkingOn = meta.thinkingEffort !== "off" && meta.thinkingEffort !== "";
        }
        const enriched: TurnExecMeta = {
          ...meta,
          ...(attempt > 0 ? { accountFailoverCount: attempt } : {}),
          ...(recoveryEvents.length > 0 ? { recoveryEvents: [...recoveryEvents] } : {}),
        };
        lastExecMetaSnapshot = enriched;
        onExecMeta?.(enriched);
      };

      async function* runLeaseAttempt(
        leaseOpts: TurnLeaseOptions,
      ): AsyncGenerator<GatewayStreamEvent, void, unknown> {
        let isAutoCodingAssistant: boolean | undefined;
        if (!effectiveChatAgentId || hasExplicitCustomAgentPrompt || (!slotConfiguredAgentId && globalConfiguredAgentId)) {
          isAutoCodingAssistant = false;
        } else if (autoEnsuredThisTurn || lease.chatAgentAutoManaged === true) {
          isAutoCodingAssistant = true;
        } else {
          isAutoCodingAssistant = false;
        }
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
          yield ev;
        }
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
              if (
                liveSlot &&
                liveSlot.enabled &&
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
        lease.markSuccess();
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
            lease.markSuccess();
            deps.scheduleStandbyWarmup(keyPool, lease.slotId, 300, { ignoreBackoff: true });
            return;
          } catch (oobRetryErr) {
            disarmFlushEarly();
            err = oobRetryErr;
            gwErr = mapSdkError(oobRetryErr);
            isDlpPolicyRejection = /\bdlp\s+policy\b/i.test(gwErr.message);
          }
        }

        // Stage 2: Opt-in stochastic content-filter retry on the same slot.
        const isStochasticContentFilterErr =
          (gwErr.code === "content_filter" || gwErr.code === "content_filtered") &&
          !(gwErr as GatewayError & { isHardGuardrail?: boolean }).isHardGuardrail &&
          !isDlpPolicyRejection &&
          !isHardGuardrailText(gwErr.message);
        if (
          stochasticFilterRecoveryEnabled &&
          isStochasticContentFilterErr &&
          !retriedSameSlotStochasticFilter &&
          lastExecMode !== "warm_incremental" &&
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
              suppressRoutedHeader: routedHeaderState.emitted,
              prependThinkingRetrySeparator: Boolean(turn.stream && hasEmittedThinking),
              onRecoveryEvent: recordRecoveryEvent,
              onOobArchiveUsed: () => {
                lastAttemptUsedOob = true;
              },
              ...(lastAttemptUsedOob ? { forceColdReplay: true, forceOobArchive: true } : {}),
            });
            lease.markSuccess();
            deps.scheduleStandbyWarmup(keyPool, lease.slotId, 300, { ignoreBackoff: true });
            return;
          } catch (sameSlotCfErr) {
            disarmFlushEarly();
            err = sameSlotCfErr;
            gwErr = mapSdkError(sameSlotCfErr);
          }
        }

        // Stage 2b: Last-resort content-filter recovery: replay once with thinking disabled when the same-slot
        // retry was spent and no other account is left to fail over to.
        if (
          stochasticFilterRecoveryEnabled &&
          retriedSameSlotStochasticFilter &&
          !retriedStochasticThinkingOff &&
          stochasticThinkingOn &&
          (gwErr.code === "content_filter" || gwErr.code === "content_filtered") &&
          !(gwErr as GatewayError & { isHardGuardrail?: boolean }).isHardGuardrail &&
          !isHardGuardrailText(gwErr.message) &&
          !/\bdlp\s+policy\b/i.test(gwErr.message) &&
          lastExecMode !== "warm_incremental" &&
          (!hasEmittedClientText || !turn.stream) &&
          !turn.signal?.aborted &&
          !(
            stochasticFilterFailoverCount < STOCHASTIC_FILTER_MAX_FAILOVERS &&
            attempt + 1 < maxAttempts &&
            keyPool
              .allManagedKeys()
              .some(
                (k) =>
                  k.enabled &&
                  (!requiredAccountGroup || k.group === requiredAccountGroup) &&
                  !excluded.has(k.rawKey) &&
                  k.rawKey !== lease.apiKey,
              )
          )
        ) {
          retriedStochasticThinkingOff = true;
          recordRecoveryEvent("stochastic_filter_retry");
          console.warn(JSON.stringify({ event: "content_filter_retry", slotId: lease.slotId, step: "thinking_off" }));
          try {
            if (!turn.stream && (hasEmittedClientText || hasEmittedThinking)) {
              yield resetBufferedNonStreamState();
            }
            if (turn.stream) {
              yield {
                type: "thinking",
                text: "\n[The content check kept blocking this reply; retrying once with thinking off.]\n",
              };
            }
            yield* runLeaseAttempt({
              attachmentCache,
              expectedWarmGeneration,
              suppressRoutedHeader: routedHeaderState.emitted,
              prependThinkingRetrySeparator: Boolean(turn.stream && hasEmittedThinking),
              onRecoveryEvent: recordRecoveryEvent,
              onOobArchiveUsed: () => {
                lastAttemptUsedOob = true;
              },
              overrideThinkingEffort: "off",
              ...(lastAttemptUsedOob ? { forceColdReplay: true, forceOobArchive: true } : {}),
            });
            lease.markSuccess();
            deps.scheduleStandbyWarmup(keyPool, lease.slotId, 300, { ignoreBackoff: true });
            return;
          } catch (thinkingOffErr) {
            disarmFlushEarly();
            err = thinkingOffErr;
            gwErr = mapSdkError(thinkingOffErr);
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
          recordRecoveryEvent("cloud_hijack_retry");
          const fallbackBalanced =
            process.env.FAST_HIJACK_FALLBACK_BALANCED?.trim().toLowerCase() === "true";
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
              ...(gwErr.message.includes("smart mode") || gwErr.message.includes("balanced mode")
                ? { forceStripSystemPrompt: true }
                : {}),
              ...(fallbackBalanced ? { overrideAgentMode: "balanced" as const } : {}),
            });
            lease.markSuccess();
            deps.scheduleStandbyWarmup(keyPool, lease.slotId, 300, { ignoreBackoff: true });
            return;
          } catch (hijackRetryErr) {
            disarmFlushEarly();
            err = hijackRetryErr;
            gwErr = mapSdkError(hijackRetryErr);
          }
        }

        // Stage 3b: Plain-chat UX recovery when upstream spontaneously tries a blocked cloud sandbox tool
        // (e.g. `run_python` for heavy arithmetic) before emitting text. Retries up to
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
          (!hasEmittedClientText || !turn.stream) &&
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
            lease.markSuccess();
            deps.scheduleStandbyWarmup(keyPool, lease.slotId, 300, { ignoreBackoff: true });
            return;
          } catch (sandboxRetryErr) {
            disarmFlushEarly();
            err = sandboxRetryErr;
            gwErr = mapSdkError(sandboxRetryErr);
          }
        }

        // Stage 4: Auto-recover from 0-tool local-device / identity soft refusals (e.g. Claude Code Desktop hitting
        // "running in the cloud with no connected devices") before any text was flushed to the client.
        // Retries ONCE cleanly on a fresh thread with conflicting IDE shell stripped + direct bridge nudge.
        if (
          gwErr.code === "soft_refusal_retry" &&
          !retriedSoftRefusal &&
          (!hasEmittedClientText || !turn.stream) &&
          !turn.signal?.aborted
        ) {
          retriedSoftRefusal = true;
          recordRecoveryEvent("soft_refusal_retry");
          console.warn(
            JSON.stringify({
              event: "tool_soft_refusal_retry",
              slotId: lease.slotId,
              model: turn.requestedModel,
              reason: gwErr.message.slice(0, 160),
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
            lease.markSuccess();
            deps.scheduleStandbyWarmup(keyPool, lease.slotId, 300, { ignoreBackoff: true });
            return;
          } catch (softRefusalRetryErr) {
            disarmFlushEarly();
            err = softRefusalRetryErr;
            gwErr = mapSdkError(softRefusalRetryErr);
          }
        }

        // Stage 4b: Upstream sometimes stops right after thinking (no text, no tool call). Continue the turn inside
        // the gateway: retry up to twice on the same account on a fresh thread, preserving the caller's thinking
        // effort verbatim. Only before any client answer text was streamed.
        if (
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
        const isDeletedTaskAnchorErr = /no longer exists/i.test(gwErr.message);
        if (
          (lastExecMode === "warm_incremental" || isDeletedTaskAnchorErr) &&
          canRetryWithoutClientText &&
          !turn.signal?.aborted &&
          gwErr.status !== 504 &&
          gwErr.code !== "content_filter" &&
          gwErr.code !== "content_filtered" &&
          gwErr.code !== "cloud_tool_hijack" &&
          gwErr.code !== "cloud_tool_blocked" &&
          gwErr.code !== "soft_refusal_retry" &&
          gwErr.code !== "thinking_only_retry" &&
          gwErr.code !== "empty_response" &&
          !preClass.isQuotaErr &&
          !preClass.isConnLimitErr &&
          !preClass.isRateLimitErr &&
          !preClass.isAuthErr &&
          (isDeletedTaskAnchorErr || !preClass.isClientOrFilterErr)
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
            lease.markSuccess();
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
        let {
          isClientOrFilterErr,
          isConnLimitErr,
          isPayloadOrContextSizeErr,
          isSessionLifecycleErr,
          isQuotaErr,
          isRateLimitErr,
          isAuthErr,
          isProxyOrConnErr,
        } = classifyUpstreamError(finalErr);
        const canRecoverBeforeText = !hasEmittedClientText || !turn.stream;

        // Oversized payloads/contexts and deterministic upstream validation/guardrail errors are client-side 400s:
        // fail fast without burning the account pool or leaking HTTP 502.
        if (isPayloadOrContextSizeErr && canRecoverBeforeText) {
          throw new GatewayError(finalErr.message, 400, "invalid_request_error");
        }
        const finalIsStochasticFilter =
          (finalErr.code === "content_filter" || finalErr.code === "content_filtered") &&
          !finalErr.isHardGuardrail &&
          !isHardGuardrailText(msg) &&
          !/\bdlp\s+policy\b/i.test(msg);
        const canFailoverStochasticFilter =
          stochasticFilterRecoveryEnabled &&
          finalIsStochasticFilter &&
          lastExecMode !== "warm_incremental" &&
          stochasticFilterFailoverCount < STOCHASTIC_FILTER_MAX_FAILOVERS;
        if (
          !canFailoverStochasticFilter &&
          isClientOrFilterErr &&
          finalErr.status >= 500 &&
          canRecoverBeforeText
        ) {
          const isFilterMsg = /\b(?:guardrail_blocked|guardrail_intervention|content_filter(?:ed)?|blocked\s+by\s+guardrail|built_in|dlp\s+policy)\b/i.test(
            msg,
          );
          throw new GatewayError(
            finalErr.message,
            400,
            isFilterMsg ? "content_filter" : "invalid_request_error",
          );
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
              ({
                isClientOrFilterErr,
                isConnLimitErr,
                isPayloadOrContextSizeErr,
                isSessionLifecycleErr,
                isQuotaErr,
                isRateLimitErr,
                isAuthErr,
                isProxyOrConnErr,
              } = classifyUpstreamError(finalErr));
              if (isPayloadOrContextSizeErr && canRecoverBeforeText) {
                throw new GatewayError(finalErr.message, 400, "invalid_request_error");
              }
              if (isClientOrFilterErr && finalErr.status >= 500 && canRecoverBeforeText) {
                const isFilterMsg = /\b(?:guardrail_blocked|guardrail_intervention|content_filter(?:ed)?|blocked\s+by\s+guardrail|built_in|dlp\s+policy)\b/i.test(
                  msg,
                );
                throw new GatewayError(
                  finalErr.message,
                  400,
                  isFilterMsg ? "content_filter" : "invalid_request_error",
                );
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

        // Single-account self-healing: decide BEFORE recording transient cooldown so the single slot
        // does not block itself for 2.5–4.5s in `leaseKeyWithWait` before its 1-shot retry.
        // Multi-account pools (`maxAttempts > 1`) fail over to healthy accounts instead of re-hitting failed slots.
        const willRetrySingleSlotTransient =
          maxAttempts === 1 &&
          !retriedTransientSameSlot &&
          canRecoverBeforeText &&
          !turn.signal?.aborted &&
          finalErr.status !== 504 &&
          (isProxyOrConnErr || isSessionLifecycleErr);

        // Do not penalize a brand-new replacement credential if an admin replaced this slot mid-attempt
        // (`preserveWarmSessions = false` bumped generation while changing `slotId`).
        const slotReplacedMidAttempt =
          lease.slotId !== attemptInitialSlotId &&
          deps.warmPool.getSlotGeneration(attemptInitialSlotId) !== expectedWarmGeneration;
        if (!isClientOrFilterErr && !slotReplacedMidAttempt) {
          if (isQuotaErr) {
            keyPool.reportQuotaExhausted(lease.apiKey, turn.requestedModel, msg);
          } else if (isConnLimitErr) {
            keyPool.reportConnLimit(lease.apiKey);
          } else if (isRateLimitErr) {
            const retryAfterMatch = /retry[-_\s]?after[\s:=]+(\d+(?:\.\d+)?)/i.exec(msg);
            const retryAfterMs = retryAfterMatch ? Number(retryAfterMatch[1]) * 1_000 : undefined;
            keyPool.reportRateLimit(lease.apiKey, retryAfterMs);
          } else if (isProxyOrConnErr) {
            if (!willRetrySingleSlotTransient) {
              keyPool.reportTransientError(lease.apiKey);
            }
            // Evict ONLY this failed conversation's sticky binding (leaving all other healthy
            // conversations on this account untouched) so retries never stay stuck on a busy/broken slot.
            if (turn.conversationKey) {
              keyPool.affinityTable.evictConversation(turn.conversationKey);
            }
          } else if (isAuthErr) {
            keyPool.reportAuthFailure(lease.apiKey, msg, { softCooldownFirst: true });
          }
        }

        const isModelNotAvailable = finalErr.code === "model_not_available";
        const canFailover =
          canRecoverBeforeText &&
          !turn.signal?.aborted &&
          finalErr.status !== 504 &&
          ((!isClientOrFilterErr &&
            (isQuotaErr ||
              isConnLimitErr ||
              isRateLimitErr ||
              isAuthErr ||
              isProxyOrConnErr ||
              isSessionLifecycleErr)) ||
            isModelNotAvailable ||
            canFailoverStochasticFilter) &&
          attempt + 1 < maxAttempts;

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
        // clear any transient `consecutiveAuthErrors` on the slot so user Esc/Cancel never penalizes healthy accounts.
        if ((finalErr.status === 499 || turn.signal?.aborted) && (yieldedOutput || receivedUpstreamStreamDelta)) {
          lease.markSuccess();
        }

        throw normalizeCallerGatewayError(finalErr, { isConnLimitErr, isRateLimitErr, isQuotaErr });
      } finally {
        lease.release();
      }
    }
  } finally {
    unsubscribeGroupRename?.();
  }
}
