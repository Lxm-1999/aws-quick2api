import crypto from "node:crypto";
import { getCachedOAuthUserIdentity } from "../aws-quick/oauth-client.js";
import { parseQuickCredential, stopSharedOutpost } from "../aws-quick/outpost-singleton.js";
import type { SDKModel } from "../aws-quick/types.js";
import {
  createAndPublishCodingAgentForKey as createCodingAgentViaWs,
  DEFAULT_CODING_AGENT_DESCRIPTION,
  DEFAULT_CODING_AGENT_INSTRUCTIONS,
  DEFAULT_CODING_AGENT_NAME,
  deleteCloudSessionsForKey as deleteCloudSessionsViaWs,
  LEGACY_CODING_AGENT_NAMES,
  listChatAgentsForKey as listChatAgentsViaWs,
  normalizeChatAgentShortId,
  updateAndPublishAgentForKey as updateAgentViaWs,
  type QuickChatAgentInfo,
  type QuickWebSocketFactory,
} from "../aws-quick/ws-transport.js";
import { listLiveModels, resolveModelSelection } from "../services/model-catalog.js";
import type { UsageTracker } from "../services/usage-tracker.js";
import { CodingAgentSyncManager, type SyncCodingAgentOptions, type SyncCodingAgentResult } from "./engine/agent-sync.js";
import {
  createInflightCloudThreadTracker,
  resolveProxyTargetHintUrl,
  type OnTurnExecMeta,
  type TurnLeaseOptions,
} from "./engine/engine-helpers.js";
import { StandbyWsPrewarmer } from "./engine/standby-prewarmer.js";
import { executeTurnWithPoolCore } from "./engine/turn-failover.js";
import { recoveryMetricsSnapshot } from "../services/recovery-metrics.js";
import {
  applySelectionRetryOverrides,
  buildTurnToolFilter,
  prepareTaskLaneTurn,
  prepareTurnPayloadAndChunks,
  prepareTurnPrompts,
} from "./engine/turn-preparation.js";
import {
  borrowWarmOrEditBranch,
  startStandbyAndSpeculativeDial,
} from "./engine/turn-ws-dialer.js";
import { ExecutionLaneRegistry } from "./execution-lanes.js";
import type { UpstreamKeyPool } from "./key-pool.js";
import {
  assertSafeRemoteImageUrl,
  buildOutOfBandContextPrompt,
  buildQuickImageAttachments,
  estimatePromptTokens,
  isPrivateOrReservedIp,
  mapAttachmentUploadError,
  pinnedHttpGet,
  prevalidateTurnMediaPayloads,
  splitPromptIntoSafeChunks,
  validateDecodableImageBuffer,
  type QuickAttachment,
  type QuickImageAttachment,
} from "./media-utils.js";
import { defaultPromptPipeline, PromptPipeline } from "./prompt-pipeline.js";
import {
  StreamingAccountPiiRedactor,
  type UpstreamAccountIdentity,
} from "./stream/account-pii-redactor.js";
import { TaskLaneStrategy, applyMaxEffortDirective } from "./task-lane.js";
import { resolveStreamSmoothOptions, smoothStream } from "./stream-smoother.js";
import { deepSanitizeClientSystemPrompt } from "./tool-bridge.js";
import {
  parseRoutedModelThinkingMode,
  runTurnStream,
  type RoutedModelThinkingMode,
  type RunTurnStreamParams,
} from "./turn-stream-runner.js";
import { isValidRealEmail } from "../utils/hash.js";
import {
  type GatewayConfig,
  type GatewayStreamEvent,
  type ParsedProtocolTurn,
} from "./types.js";
import { StreamingUiTagSanitizer } from "./ui-tag-sanitizer.js";
import {
  classifyUpstreamError,
  isLikelySoftRefusal,
  isPseudo200ContentFilterPrefix,
  isPseudo200ContentFilterText,
  isPseudo200UsageLimitPrefix,
  isPseudo200UsageLimitText,
  mapSdkError,
  SOFT_REFUSAL_PATTERNS,
} from "./upstream-errors.js";
import { MAX_PARKED_WS_PER_SLOT, WarmSessionPool } from "./warm-session-pool.js";
import { SessionLedger } from "./session-ledger.js";
import { ledgerKeyFor, recordLedgerTurn } from "./engine/ledger-replay.js";

// Re-export extracted helpers & constants so all external imports remain 100% backward-compatible.
export {
  assertSafeRemoteImageUrl,
  buildOutOfBandContextPrompt,
  buildQuickImageAttachments,
  classifyUpstreamError,
  deepSanitizeClientSystemPrompt,
  defaultPromptPipeline,
  PromptPipeline,
  DEFAULT_CODING_AGENT_DESCRIPTION,
  DEFAULT_CODING_AGENT_INSTRUCTIONS,
  DEFAULT_CODING_AGENT_NAME,
  parseRoutedModelThinkingMode,
  estimatePromptTokens,
  isLikelySoftRefusal,
  isPrivateOrReservedIp,
  isPseudo200ContentFilterPrefix,
  isPseudo200ContentFilterText,
  isPseudo200UsageLimitPrefix,
  isPseudo200UsageLimitText,
  LEGACY_CODING_AGENT_NAMES,
  mapAttachmentUploadError,
  mapSdkError,
  MAX_PARKED_WS_PER_SLOT,
  pinnedHttpGet,
  prevalidateTurnMediaPayloads,
  SOFT_REFUSAL_PATTERNS,
  splitPromptIntoSafeChunks,
  validateDecodableImageBuffer,
  type QuickAttachment,
  type QuickChatAgentInfo,
  type QuickImageAttachment,
};

export class QuickExecutionEngine {
  private readonly config: GatewayConfig;
  private readonly usageTracker: UsageTracker;
  private readonly modelListFetcher?: (apiKey: string) => Promise<SDKModel[]>;
  private readonly webSocketFactory?: QuickWebSocketFactory;
  private readonly autoEnsureCodingAgent: boolean;
  private readonly showRoutedModelInThinking: RoutedModelThinkingMode;
  private readonly webSearchEnabled: boolean;
  private readonly workingSessionIds = new Map<string, string>();
  private readonly slotConnectedIdentities = new Map<string, UpstreamAccountIdentity>();
  private readonly observedModelBySlotMode = new Map<string, string>();
  private readonly observedModelByMode = new Map<string, string>();
  private readonly warmPool: WarmSessionPool;
  private readonly laneRegistry: ExecutionLaneRegistry;
  private readonly inflightCloudThreads = new Map<string, number>();
  private readonly standbyPrewarmer: StandbyWsPrewarmer;
  private readonly agentSync: CodingAgentSyncManager;
  private readonly ledger?: SessionLedger;

  constructor(options: {
    config: GatewayConfig;
    usageTracker: UsageTracker;
    modelListFetcher?: (apiKey: string) => Promise<SDKModel[]>;
    webSocketFactory?: QuickWebSocketFactory;
    enableStandbyPrewarmWithFactory?: boolean;
    standbyTtlMs?: number;
    standbyMaintainIntervalMs?: number;
    standbyReplenishDelayMs?: number;
    /** Injectable for tests; defaults to SessionLedger under config.dataDir. */
    ledger?: SessionLedger;
  }) {
    this.config = options.config;
    // Only attach a ledger when a real `dataDir` is configured: falling back to `process.cwd()` made
    // unit tests share one `session-ledger.json` with the developer's own runs.
    const ledgerDir = options.config.dataDir?.trim() || process.env.DATA_DIR?.trim();
    this.ledger = options.ledger ?? (ledgerDir ? new SessionLedger({ dataDir: ledgerDir }) : undefined);
    this.ledger?.configureMatchWindows({
      contentTtlMs: options.config.ledgerContentMatchTtlMs,
      prefixTtlMs: options.config.ledgerPrefixMatchTtlMs,
    });
    this.usageTracker = options.usageTracker;
    this.modelListFetcher = options.modelListFetcher;
    this.webSocketFactory = options.webSocketFactory;
    this.warmPool = new WarmSessionPool({
      maxWarmSessions: options.config.maxWarmSessions,
      warmSessionTtlMs: options.config.warmSessionTtlMs,
      parkedWsIdleTtlMs: options.config.parkedWsIdleTtlMs,
      standbyTtlMs: options.standbyTtlMs,
      onStandbyRemoved: (slotId, reason) => this.standbyPrewarmer.handleStandbyRemoved(slotId, reason),
    });
    this.standbyPrewarmer = new StandbyWsPrewarmer({
      warmPool: this.warmPool,
      getWebSocketFactory: () => this.webSocketFactory,
      getOrCreateWorkingSessionId: (slotId) => this.getOrCreateWorkingSessionId(slotId),
      onConnectedIdentity: (slotId, expectedGen, ident) =>
        this.recordSlotConnectedIdentity(slotId, expectedGen, ident),
      enableStandbyPrewarmWithFactory: options.enableStandbyPrewarmWithFactory,
      standbyMaintainIntervalMs: options.standbyMaintainIntervalMs,
      standbyReplenishDelayMs: options.standbyReplenishDelayMs,
    });
    this.agentSync = new CodingAgentSyncManager({
      warmPool: this.warmPool,
      listChatAgentsForKey: (apiKey, proxyUrl) => this.listChatAgentsForKey(apiKey, proxyUrl),
      createAndPublishCodingAgentForKey: (apiKey, opts, proxyUrl) =>
        this.createAndPublishCodingAgentForKey(apiKey, opts, proxyUrl),
      updateAndPublishAgentForKey: (apiKey, agentId, opts, proxyUrl) =>
        this.updateAndPublishAgentForKey(apiKey, agentId, opts, proxyUrl),
      scheduleStandbyWarmup: (keyPool, slotId, delayMs, opts) =>
        this.scheduleStandbyWarmup(keyPool, slotId, delayMs, opts),
    });
    // Pluggable execution lanes: unregistering `TaskLaneStrategy` cleanly uninstalls Opus 5.5 task-stream routing.
    this.laneRegistry = new ExecutionLaneRegistry().register(new TaskLaneStrategy());
    this.autoEnsureCodingAgent =
      options.config.autoEnsureCodingAgent !== undefined
        ? options.config.autoEnsureCodingAgent
        : process.env.AUTO_ENSURE_CODING_AGENT !== "false";
    this.showRoutedModelInThinking =
      options.config.showRoutedModelInThinking ??
      parseRoutedModelThinkingMode(process.env.SHOW_ROUTED_MODEL_IN_THINKING);
    this.webSearchEnabled = process.env.WEB_SEARCH_ENABLED !== "false";
  }

  private getOrCreateWorkingSessionId(slotId: string): string {
    let workingSessionId = this.workingSessionIds.get(slotId);
    if (!workingSessionId) {
      workingSessionId = crypto.randomUUID();
      this.workingSessionIds.set(slotId, workingSessionId);
    }
    return workingSessionId;
  }

  private recordSlotConnectedIdentity(
    initialSlotId: string,
    expectedGeneration: number,
    ident: UpstreamAccountIdentity,
    liveSlotId?: string,
  ): void {
    if (!initialSlotId) return;
    // Reject late `connected` frames after `invalidateSlot`/`removeKey`/manual renewal bumped generation
    // so an old account's PII can never bleed into a renewed slot or re-insert a removed slot.
    if (this.warmPool.getSlotGeneration(initialSlotId) !== expectedGeneration) return;
    const targetSlotId =
      liveSlotId && this.warmPool.getSlotGeneration(liveSlotId) === expectedGeneration
        ? liveSlotId
        : initialSlotId;
    const prev = this.slotConnectedIdentities.get(targetSlotId);
    this.slotConnectedIdentities.set(targetSlotId, { ...prev, ...ident });
  }

  /** Records the real upstream `resolved_model_id` observed from `routing_decision` or `turn_usage`. */
  recordObservedModel(slotId: string | undefined, agentMode: string | undefined, modelId: string | undefined): void {
    const mode = typeof agentMode === "string" ? agentMode.trim() : "";
    const model = typeof modelId === "string" ? modelId.trim() : "";
    if (!mode || !model) return;
    this.observedModelByMode.set(mode, model);
    if (typeof slotId === "string" && slotId.trim()) {
      this.observedModelBySlotMode.set(`${slotId.trim()}:${mode}`, model);
    }
  }

  /** Returns the most recently observed real upstream model for `(slotId, agentMode)` or `agentMode`. */
  getObservedModelHint(slotId: string | undefined, agentMode: string): string | undefined {
    const mode = (agentMode || "").trim();
    if (!mode) return undefined;
    const bySlot = slotId?.trim() ? this.observedModelBySlotMode.get(`${slotId.trim()}:${mode}`) : undefined;
    return bySlot || this.observedModelByMode.get(mode);
  }

  /** Seeds observed model cache at startup from persisted metadata-only traces (oldest -> newest). */
  seedObservedModels(entries: Array<{ slotId?: string; agentMode?: string; resolvedModel?: string }>): void {
    for (const entry of entries) {
      this.recordObservedModel(entry.slotId, entry.agentMode, entry.resolvedModel);
    }
  }

  runtimeStats() {
    const { warmIncrementalSessions, warmIdleSessions, standbyWs } = this.warmPool.stats();
    return {
      parkedToolSessions: 0,
      warmIncrementalSessions,
      warmIdleSessions,
      standbyWs,
      memoryStore: { blobs: 0, totalBytes: 0 },
      recovery: recoveryMetricsSnapshot(),
    };
  }

  /** Drops cached lane thread mappings for an account (e.g. after `clear-cloud-sessions`). */
  invalidateTaskLaneForKey(rawKey: string): number {
    return this.laneRegistry.invalidateAccountAll(rawKey);
  }

  /** O(1) check whether a task-lane thread currently has an active streaming turn in flight. */
  isTaskLaneThreadInFlight(threadId: string): boolean {
    const taskLane = this.laneRegistry.get("task");
    return taskLane instanceof TaskLaneStrategy ? taskLane.isInFlightThread(threadId) : false;
  }

  /** O(1) check whether a standard cloud-lane thread currently has an active streaming turn in flight. */
  isCloudThreadInFlight(threadId: string): boolean {
    return (this.inflightCloudThreads.get(threadId) ?? 0) > 0;
  }

  /** Drops all cached task-lane mappings (e.g. when runtime lane settings are toggled). */
  invalidateTaskLaneAll(): void {
    const taskLane = this.laneRegistry.get("task");
    if (taskLane instanceof TaskLaneStrategy) {
      taskLane.invalidateAll();
    }
  }

  async disposeAll(): Promise<void> {
    // Flush the ledger first: `appendTurn` only schedules a debounced write, so an exit right after a
    // turn would otherwise lose it.
    try {
      await this.ledger?.closeAsync();
    } catch (err) {
      console.error(JSON.stringify({ event: "session_ledger_close_failed", message: err instanceof Error ? err.message : String(err) }));
    }
    this.standbyPrewarmer.dispose();
    try {
      await this.laneRegistry.disposeAll();
    } catch (err) {
      console.error(JSON.stringify({ event: "engine_dispose_lanes_failed", message: err instanceof Error ? err.message : String(err) }));
    }
    try {
      this.warmPool.disposeAll();
    } catch (err) {
      console.error(JSON.stringify({ event: "engine_dispose_warm_pool_failed", message: err instanceof Error ? err.message : String(err) }));
    }
    this.slotConnectedIdentities.clear();
    this.workingSessionIds.clear();
    this.observedModelBySlotMode.clear();
    stopSharedOutpost();
  }

  /**
   * Immediately invalidates parked WebSockets & warm sessions for `slotId` and bumps its generation
   * so in-flight turns with an outdated `chatAgentId` or instructions never park stale sockets.
   */
  invalidateWarmSessionsForSlot(slotId: string, opts?: { keepStandby?: boolean }): number {
    if (!opts?.keepStandby) {
      this.slotConnectedIdentities.delete(slotId);
    }
    const invalidated = this.warmPool.invalidateSlot(slotId, opts);
    const standbyKeyPool = this.standbyPrewarmer.getKeyPool();
    if (!opts?.keepStandby && standbyKeyPool) {
      const slot = standbyKeyPool.allManagedKeys().find((k) => k.slotId === slotId);
      if (slot?.enabled) {
        this.scheduleStandbyWarmup(standbyKeyPool, slotId, 400, { ignoreBackoff: true });
      } else if (!slot) {
        this.workingSessionIds.delete(slotId);
        for (const k of Array.from(this.observedModelBySlotMode.keys())) {
          if (k.startsWith(`${slotId}:`)) this.observedModelBySlotMode.delete(k);
        }
      }
    }
    return invalidated;
  }

  /** Read-only probe used by `UpstreamKeyPool` for standby-aware tiebreaking on cold turns. */
  hasOpenStandbyForSlot(slotId: string, isIncognito: boolean): boolean {
    return this.warmPool.hasOpenStandby(slotId, isIncognito);
  }

  /**
   * Preserves live parked & standby WebSockets when an OAuth slot's single-use refresh token
   * rotates (same account, new `slotId`).
   */
  rekeyWarmSessionsForSlot(oldSlotId: string, newSlotId: string, newRawKey?: string): void {
    this.warmPool.rekeySlot(oldSlotId, newSlotId, newRawKey);
    const oldWsId = this.workingSessionIds.get(oldSlotId);
    if (oldWsId) {
      this.workingSessionIds.delete(oldSlotId);
      if (!this.workingSessionIds.has(newSlotId)) {
        this.workingSessionIds.set(newSlotId, oldWsId);
      }
    }
    const oldConnectedIdent = this.slotConnectedIdentities.get(oldSlotId);
    if (oldConnectedIdent) {
      this.slotConnectedIdentities.delete(oldSlotId);
      if (!this.slotConnectedIdentities.has(newSlotId)) {
        this.slotConnectedIdentities.set(newSlotId, oldConnectedIdent);
      }
    }
    this.standbyPrewarmer.rekeySlot(oldSlotId, newSlotId);
    this.agentSync.rekeySlot(oldSlotId, newSlotId);
    for (const [k, v] of Array.from(this.observedModelBySlotMode.entries())) {
      if (k.startsWith(`${oldSlotId}:`)) {
        const suffix = k.slice(oldSlotId.length);
        this.observedModelBySlotMode.delete(k);
        this.observedModelBySlotMode.set(`${newSlotId}${suffix}`, v);
      }
    }
  }

  /**
   * Immediately invalidates parked WebSockets & warm sessions across all slots
   * (e.g. when global `chatAgentId` or `incognitoMode` changes).
   */
  invalidateWarmSessionsAll(opts?: { keepStandby?: boolean }): number {
    if (!opts?.keepStandby) {
      this.slotConnectedIdentities.clear();
    }
    const invalidated = this.warmPool.invalidateAll(opts);
    const standbyKeyPool = this.standbyPrewarmer.getKeyPool();
    if (!opts?.keepStandby && standbyKeyPool) {
      this.warmStandbyPool(standbyKeyPool);
    }
    return invalidated;
  }

  /**
   * Starts a lightweight periodic safety-net loop that sweeps expired sessions and gently
   * replenishes standby WebSockets for healthy enabled OAuth slots (e.g. after transient bursts,
   * cooldown recovery, global setting toggles, or newly enabled accounts).
   */
  startStandbyMaintenance(keyPool: UpstreamKeyPool): void {
    this.standbyPrewarmer.startMaintenance(keyPool);
  }

  /**
   * Schedules a non-blocking background pre-warm of 1 standby `session_established` WebSocket
   * for `slotId` (and caches its OAuth access token). Safe under AWS's 5-WS/account cap because
   * it skips whenever `active + parked > 3` and standby sockets are evicted first under load.
   */
  scheduleStandbyWarmup(
    keyPool: UpstreamKeyPool | undefined,
    slotId: string,
    delayMs = 300,
    opts?: { ignoreBackoff?: boolean },
  ): void {
    this.standbyPrewarmer.scheduleWarmup(keyPool, slotId, delayMs, opts);
  }

  /**
   * Staggered startup & maintenance pre-warm for enabled healthy OAuth slots (capped at 16 sockets globally).
   */
  warmStandbyPool(keyPool: UpstreamKeyPool): void {
    this.standbyPrewarmer.warmPoolAll(keyPool);
  }

  async resolveModel(
    apiKey: string,
    requestedModel: string,
    body: Record<string, unknown>,
    opts?: { taskLaneEnabled?: boolean },
  ) {
    const models = await listLiveModels(apiKey, this.modelListFetcher);
    return resolveModelSelection(requestedModel, body, models.find((m) => m.id === requestedModel), opts);
  }

  async deleteCloudSessionsForKey(apiKey: string, sessionIds: string[], proxyUrl?: string): Promise<string[]> {
    return deleteCloudSessionsViaWs(apiKey, sessionIds, proxyUrl, this.webSocketFactory);
  }

  async listChatAgentsForKey(apiKey: string, proxyUrl?: string): Promise<QuickChatAgentInfo[]> {
    return listChatAgentsViaWs(apiKey, proxyUrl, this.webSocketFactory);
  }

  async createAndPublishCodingAgentForKey(
    apiKey: string,
    opts?: { name?: string; description?: string; instructions?: string },
    proxyUrl?: string,
  ): Promise<{ agentId: string; name: string }> {
    return createCodingAgentViaWs(apiKey, opts, proxyUrl, this.webSocketFactory);
  }

  async updateAndPublishAgentForKey(
    apiKey: string,
    agentId: string,
    opts: { instructions: string; name?: string; description?: string },
    proxyUrl?: string,
  ): Promise<{ agentId: string }> {
    return updateAgentViaWs(apiKey, agentId, opts, proxyUrl, this.webSocketFactory);
  }

  /**
   * Finds an existing custom agent on the account (preferring `Coding Assistant` / legacy names,
   * otherwise any existing non-SYSTEM custom agent) or creates & publishes one, then binds it to `slotId`.
   * Deduplicates concurrent calls per `slotId` and fails open on errors.
   */
  async ensureCodingAgentForKey(
    apiKey: string,
    slotId: string,
    keyPool: UpstreamKeyPool,
    proxyUrl?: string,
    opts?: { forceCreate?: boolean },
  ): Promise<string | undefined> {
    return this.agentSync.ensureCodingAgentForKey(apiKey, slotId, keyPool, proxyUrl, opts);
  }

  /**
   * Batch/one-click cloud agent sync for an account (`create` or `upgrade`), optionally binding
   * the resulting `agentId` as default for `slotId` and hot-switching active warm sessions.
   */
  async syncCodingAgentForKey(
    apiKey: string,
    slotId: string,
    keyPool: UpstreamKeyPool,
    proxyUrl?: string,
    opts?: SyncCodingAgentOptions,
  ): Promise<SyncCodingAgentResult> {
    return this.agentSync.syncCodingAgentForKey(apiKey, slotId, keyPool, proxyUrl, opts);
  }

  async *executeTurnWithPool(
    turn: ParsedProtocolTurn,
    keyPool: UpstreamKeyPool,
    onExecMeta?: OnTurnExecMeta,
    poolOpts?: { accountGroup?: string | null },
  ): AsyncGenerator<GatewayStreamEvent, void, unknown> {
    yield* executeTurnWithPoolCore(
      {
        warmPool: this.warmPool,
        autoEnsureCodingAgent: this.autoEnsureCodingAgent,
        getAutoEnsureFailure: (slotId) => this.agentSync.getFailureRecord(slotId),
        ensureCodingAgentForKey: (apiKey, slotId, pool, proxyUrl, opts) =>
          this.ensureCodingAgentForKey(apiKey, slotId, pool, proxyUrl, opts),
        scheduleStandbyWarmup: (pool, slotId, delayMs, opts) =>
          this.scheduleStandbyWarmup(pool, slotId, delayMs, opts),
        executeTurnWithLease: (...args) => this.executeTurnWithLease(...args),
        ledger: this.ledger,
      },
      turn,
      keyPool,
      onExecMeta,
      poolOpts,
    );
  }

  private async *executeTurnWithLease(
    turn: ParsedProtocolTurn,
    lease: ReturnType<UpstreamKeyPool["leaseKey"]>,
    isIncognito: boolean,
    onExecMeta?: OnTurnExecMeta,
    chatAgentId?: string,
    keyPool?: UpstreamKeyPool,
    turnOpts?: TurnLeaseOptions,
    isAutoCodingAssistant?: boolean,
  ): AsyncGenerator<GatewayStreamEvent, void, unknown> {
    const initialSlotId = lease.slotId;
    const initialApiKey = lease.apiKey;
    const initialProxyUrl = lease.proxyUrl;
    const normalizedChatAgentId = chatAgentId ? normalizeChatAgentShortId(chatAgentId) || undefined : undefined;
    const effectiveIsAutoCodingAssistant =
      isAutoCodingAssistant ?? Boolean(normalizedChatAgentId && lease.chatAgentAutoManaged === true);
    const warmGeneration =
      turnOpts?.expectedWarmGeneration ?? this.warmPool.getSlotGeneration(initialSlotId);
    const isSameGeneration = (): boolean => this.warmPool.getSlotGeneration(initialSlotId) === warmGeneration;
    const resolveEffectiveSlotId = (): string => (isSameGeneration() ? lease.slotId : initialSlotId);
    const resolveEffectiveApiKey = (): string => (isSameGeneration() ? lease.apiKey : initialApiKey);
    const resolveEffectiveProxyUrl = (): string | undefined => (isSameGeneration() ? lease.proxyUrl : initialProxyUrl);
    const pickRealEmail = (raw: string | undefined): string | undefined =>
      isValidRealEmail(raw) ? raw!.trim() : undefined;
    const resolveUpstreamAccountIdentity = (
      credObj: ReturnType<typeof parseQuickCredential>,
      activeSlotId: string,
      wsConnectedIdentity?: UpstreamAccountIdentity,
    ): UpstreamAccountIdentity => {
      const cachedOAuthIdentity =
        credObj.mode === "oauth" && credObj.oauth?.clientId
          ? getCachedOAuthUserIdentity(credObj.oauth.clientId)
          : undefined;
      const cachedSlotIdentity = isSameGeneration()
        ? this.slotConnectedIdentities.get(activeSlotId) || this.slotConnectedIdentities.get(initialSlotId)
        : undefined;
      const slotIdentityHint = isSameGeneration() ? keyPool?.getSlotIdentityHint(activeSlotId) : undefined;
      const effectiveEmail =
        pickRealEmail(wsConnectedIdentity?.email) ||
        pickRealEmail(cachedSlotIdentity?.email) ||
        pickRealEmail(cachedOAuthIdentity?.email) ||
        pickRealEmail(slotIdentityHint?.email) ||
        pickRealEmail(credObj.oauth?.email) ||
        pickRealEmail(credObj.web?.email);
      const effectiveName =
        wsConnectedIdentity?.name ||
        cachedSlotIdentity?.name ||
        cachedOAuthIdentity?.name ||
        slotIdentityHint?.name ||
        credObj.oauth?.name;
      const effectiveAccountId =
        wsConnectedIdentity?.accountId ||
        cachedSlotIdentity?.accountId ||
        cachedOAuthIdentity?.accountId ||
        credObj.oauth?.accountId ||
        credObj.web?.accountId;
      return {
        ...(effectiveEmail ? { email: effectiveEmail } : {}),
        ...(effectiveName ? { name: effectiveName } : {}),
        ...(effectiveAccountId ? { accountId: effectiveAccountId } : {}),
      };
    };
    const { selection: resolvedSelection } = await this.resolveModel(resolveEffectiveApiKey(), turn.requestedModel, turn.rawBody, {
      taskLaneEnabled: keyPool ? keyPool.getSettings().taskLaneEnabled : this.config.taskLaneEnabled,
    });
    const selection = applySelectionRetryOverrides(resolvedSelection, turnOpts);

    const preparedPrompts = prepareTurnPrompts({
      turn,
      selection,
      slotId: resolveEffectiveSlotId(),
      normalizedChatAgentId,
      isAutoCodingAssistant: effectiveIsAutoCodingAssistant,
      config: this.config,
      keyPool,
      turnOpts,
    });
    const {
      sanitizeMode,
      hasActiveClientTools,
      hasNonInlineableFiles,
      toolBridgePrompt,
      pipelineSystemPromptText,
      effectiveSystemPromptChars,
    } = preparedPrompts;
    let customPrompt = preparedPrompts.customPrompt;

    const warmSlotId = resolveEffectiveSlotId();
    const warmState = borrowWarmOrEditBranch({
      warmPool: this.warmPool,
      turn,
      selection,
      slotId: warmSlotId,
      isIncognito,
      normalizedChatAgentId,
      hasActiveClientTools,
      forceColdReplay: turnOpts?.forceColdReplay,
      initialEditBranch: turnOpts?.editBranch,
    });
    let threadId = warmState.threadId;
    let effectiveRootThreadId = warmState.effectiveRootThreadId;
    let isWarmIncremental = warmState.isWarmIncremental;
    let hasThreadAttachments = warmState.hasThreadAttachments;
    let priorThreadAttachments = warmState.threadAttachments;

    const cred = parseQuickCredential(resolveEffectiveApiKey());
    const isWeb = cred.mode === "web" && Boolean(cred.web);
    const isOAuthAccount = cred.mode === "oauth" && Boolean(cred.oauth);
    // Pass only the explicit per-credential proxy; let `fetchViaOptionalProxy` resolve ambient env
    // proxies per target URL so `NO_PROXY` and loopback bypasses are always respected.
    const effectiveProxy = resolveEffectiveProxyUrl();
    const proxyTargetHintUrl = resolveProxyTargetHintUrl(cred, isWeb);
    const workingSessionId = this.getOrCreateWorkingSessionId(resolveEffectiveSlotId());

    // ---- Pluggable execution lane (e.g. TaskLaneStrategy for Opus 5.5) ----
    let effectiveOverridePromptText = turnOpts?.overridePromptText;
    const laneHandle = await prepareTaskLaneTurn({
      laneRegistry: this.laneRegistry,
      config: this.config,
      keyPool,
      selection,
      isOAuthAccount,
      oauthCred: cred.oauth,
      effectiveProxy,
      turn,
      slotId: resolveEffectiveSlotId(),
      customPrompt,
      pipelineSystemPromptText,
      sanitizeMode,
      hasActiveClientTools,
      overridePromptText: effectiveOverridePromptText,
      forceColdReplay: turnOpts?.forceColdReplay,
      forceStripSystemPrompt: turnOpts?.forceStripSystemPrompt,
      skipEffortDirective: turnOpts?.skipEffortDirective,
    });
    if (laneHandle) {
      warmState.activeEditBranch = undefined;
      warmState.warmThreadId = undefined;
      priorThreadAttachments = laneHandle.threadAttachments ?? [];
      hasThreadAttachments = priorThreadAttachments.length > 0;
      threadId = laneHandle.threadId;
      effectiveRootThreadId = threadId;
      isWarmIncremental = laneHandle.incremental;
      customPrompt = laneHandle.customPrompt;
      effectiveOverridePromptText = laneHandle.overridePromptText;
      if (laneHandle.effortDirectiveApplied) turnOpts?.onEffortDirectiveUsed?.();
    } else {
      // Plain lane: make `-max` effective (deep reasoning + independent cross-check) via native `custom_prompt`.
      // The task lane already injects its own per-tier directive; `MAX_EFFORT_DIRECTIVE=false` disables this.
      // A content-filter retry drops the gateway-added text only; selection.thinkingEffort stays as requested.
      if (!turnOpts?.skipEffortDirective) {
        const withDirective = applyMaxEffortDirective(customPrompt, selection.thinkingEffort);
        if (withDirective !== customPrompt) turnOpts?.onEffortDirectiveUsed?.();
        customPrompt = withDirective;
      }
    }

    const inflightTracker = createInflightCloudThreadTracker(
      this.inflightCloudThreads,
      Boolean(laneHandle?.allowTaskStreamScope),
    );

    try {
      inflightTracker.sync(threadId, effectiveRootThreadId);

      // Freeze `dialSlotId` / `dialApiKey` once for WS dial + stream so `trackActiveWsStart` and
      // `trackActiveWsEnd` always target the exact same slot even if an admin replaces the slot mid-upload.
      const dialSlotId = resolveEffectiveSlotId();
      const dialApiKey = resolveEffectiveApiKey();
      const dialProxyUrl = resolveEffectiveProxyUrl();
      const wsSession = startStandbyAndSpeculativeDial({
        warmPool: this.warmPool,
        keyPool,
        slotId: dialSlotId,
        apiKey: dialApiKey,
        proxyUrl: dialProxyUrl,
        workingSessionId,
        isIncognito,
        isWeb,
        isOAuthAccount,
        cred,
        turn,
        isWarmIncremental,
        effectiveOverridePromptText,
        customPrompt,
        agentMode: selection.agentMode,
        forceOobArchive: turnOpts?.forceOobArchive,
        warmState,
        getWebSocketFactory: () => this.webSocketFactory,
        onConnectedIdentity: (ident) =>
          this.recordSlotConnectedIdentity(initialSlotId, warmGeneration, ident, resolveEffectiveSlotId()),
        scheduleStandbyWarmup: (pool, slotId, delayMs, opts) =>
          this.scheduleStandbyWarmup(pool, slotId, delayMs, opts),
      });

      const preparedPayload = await prepareTurnPayloadAndChunks({
        turn,
        lease,
        selection,
        isIncognito,
        isWeb,
        isOAuthAccount,
        oauthCred: cred.oauth,
        webCred: cred.web,
        effectiveProxy,
        proxyTargetHintUrl,
        normalizedChatAgentId,
        effectiveSystemPromptChars,
        hasActiveClientTools,
        hasNonInlineableFiles,
        customPrompt,
        effectiveOverridePromptText,
        inlineCustomPromptMode: laneHandle?.inlineCustomPromptMode,
        reqAttCache: turnOpts?.attachmentCache,
        turnOpts,
        initialThreadId: threadId,
        initialEffectiveRootThreadId: effectiveRootThreadId,
        initialIsWarmIncremental: isWarmIncremental,
        initialHasThreadAttachments: hasThreadAttachments,
        onExecMeta,
        isReusedWsDeadOrClosed: () => warmState.isReusedWsDeadOrClosed(),
        safeCloseReusedWs: () => warmState.safeCloseReusedWs(),
        cleanupOnAbortOrError: () => wsSession.cleanupOnAbortOrError(),
        hasActiveEditBranch: () => Boolean(warmState.activeEditBranch),
        clearEditBranch: () => {
          warmState.activeEditBranch = undefined;
        },
        clearEditBranchWs: () => {
          if (warmState.activeEditBranch) warmState.activeEditBranch.ws = undefined;
        },
        clearWarmThreadId: () => {
          warmState.warmThreadId = undefined;
        },
        syncInflightCloudThreads: (nextTid, nextRootTid) => inflightTracker.sync(nextTid, nextRootTid),
      });
      const {
        chunks,
        effectiveCustomPrompt,
        attachments,
        execMode,
        buildBaseExecMeta,
      } = preparedPayload;
      threadId = preparedPayload.threadId;
      effectiveRootThreadId = preparedPayload.effectiveRootThreadId;
      isWarmIncremental = preparedPayload.isWarmIncremental;
      hasThreadAttachments = preparedPayload.hasThreadAttachments;
      if (!isWarmIncremental) {
        priorThreadAttachments = [];
      }

      const toolFilter = buildTurnToolFilter(turn, toolBridgePrompt);
      const uiTagSanitizer = new StreamingUiTagSanitizer();
      const adoptedWs = await wsSession.adoptOrDialFinalWs();

      // OOB `.txt` upload and upstream WS dial succeeded — arm the 15s `flushEarly` keepalive timer
      // immediately for single-frame turns, or wait until the final chunk is dispatched for multi-chunk turns.
      if (chunks.length <= 1) {
        onExecMeta?.({ ...buildBaseExecMeta(), flushEarlyReady: true });
      }

      const allowRetryGuards =
        !turnOpts?.isHijackRetry &&
        !turnOpts?.isSoftRefusalRetry &&
        !turnOpts?.disableStreamRetryGuards;
      const hasAnyTurnAttachment = attachments.length > 0 || hasThreadAttachments;
      // `ALLOW_CLOUD_SANDBOX_TOOLS=true` (trusted single-user private instance) disables CloudToolGuard,
      // but the hijack early-stop / hijack-retry guards are a second, independent gate: left on, they
      // still abort the stream mid-turn with `cloud_tool_hijack` even though nothing is being blocked.
      // With cloud tools allowed the upstream runs them inside its own sandbox, the client never sees a
      // `tool_use` for them, and only the final assistant text is forwarded — so both gates must honour
      // the same switch.
      const cloudSandboxAllowed = Boolean(this.config.allowCloudSandboxTools);
      const allowCloudToolGuards =
        hasActiveClientTools && !hasAnyTurnAttachment && allowRetryGuards && !cloudSandboxAllowed;
      // On client-tool turns carrying attachments (screenshot or >140KB OOB `.txt`), keep attachment
      // readers (`file_read_image`, `file_read`, `file_read_pdf`, etc.) flowing through CloudToolGuard,
      // while still allowing pre-text 1-shot `cloud_hijack_retry` if upstream erroneously invokes
      // non-attachment sandbox tools (`folder_list`, `run_python`, `fdfind`, etc.).
      const guardSandboxHijackWithAttachments =
        hasActiveClientTools && hasAnyTurnAttachment && allowRetryGuards && !cloudSandboxAllowed;

      const activeSlotId = isSameGeneration() ? resolveEffectiveSlotId() : dialSlotId;
      const activeApiKey = isSameGeneration() ? resolveEffectiveApiKey() : dialApiKey;
      const upstreamAccountIdentity = resolveUpstreamAccountIdentity(cred, activeSlotId, adoptedWs.connectedIdentity);

      const streamParams: RunTurnStreamParams = {
        ...adoptedWs,
        isWeb,
        oauthClientId: cred.mode === "oauth" ? cred.oauth?.clientId : undefined,
        turn,
        apiKey: activeApiKey,
        slotId: activeSlotId,
        proxyUrl: dialProxyUrl,
        execMode,
        selection,
        chatAgentId: normalizedChatAgentId,
        warmGeneration,
        isIncognito,
        isWarmIncremental,
        hasThreadAttachments,
        priorThreadAttachments,
        allowCloudSandboxTools: Boolean(this.config.allowCloudSandboxTools),
        redactUpstreamAccountPii: this.config.redactUpstreamAccountPii !== false,
        upstreamAccountIdentity,
        onConnectedIdentity: (ident) =>
          this.recordSlotConnectedIdentity(initialSlotId, warmGeneration, ident, resolveEffectiveSlotId()),
        isInternalHelperCall: false,
        suppressRoutedHeader: turnOpts?.suppressRoutedHeader,
        prependThinkingRetrySeparator: turnOpts?.prependThinkingRetrySeparator,
        guardFastCloudToolHijack: selection.agentMode === "fast" && allowCloudToolGuards,
        guardCloudToolStartEarlyStop:
          (selection.agentMode === "smart" || selection.agentMode === "balanced" || selection.agentMode === "advanced") &&
          allowCloudToolGuards,
        guardSandboxHijackWithAttachments,
        guardSoftRefusal: hasActiveClientTools && allowRetryGuards,
        threadId,
        effectiveRootThreadId,
        allowTaskStreamScope: Boolean(laneHandle?.allowTaskStreamScope),
        chunks,
        effectiveCustomPrompt,
        attachments,
        toolFilter,
        uiTagSanitizer,
        editBranch: warmState.activeEditBranch,
        ...(chunks.length > 1
          ? { onFinalChunkDispatched: () => onExecMeta?.({ ...buildBaseExecMeta(), flushEarlyReady: true }) }
          : {}),
        runMaxTimeoutMs: this.config.runMaxTimeoutMs,
        runIdleTimeoutMs: this.config.runIdleTimeoutMs,
        showRoutedModelInThinking: keyPool
          ? keyPool.getSettings().showRoutedModelInThinking
          : this.showRoutedModelInThinking,
        observedModelHint: this.getObservedModelHint(activeSlotId, selection.agentMode),
        onResolvedModel: (modelId) => {
          this.recordObservedModel(activeSlotId, selection.agentMode, modelId);
          onExecMeta?.({ ...buildBaseExecMeta(), resolvedModel: modelId });
          laneHandle?.onResolvedModel?.(modelId);
        },
        onTurnCompleted: (nextPrefixHashes, meta) => laneHandle?.onTurnCompleted?.(nextPrefixHashes, meta),
        onRecoveryEvent: turnOpts?.onRecoveryEvent,
        webSearchEnabled: this.webSearchEnabled,
        usageTracker: this.usageTracker,
        warmPool: this.warmPool,
      };
      const ledger = this.ledger;
      // `ledgerKeyFor` drops the per-process `ip_` segment so a conversation written before a restart
      // stays reachable after it (see its doc comment in ledger-replay.ts).
      const ledgerKey = ledgerKeyFor(turn);
      if (!ledger || !ledgerKey || turn.sideCall) {
        yield* smoothStream(runTurnStream(streamParams), resolveStreamSmoothOptions(turn.stream, turn.signal));
      } else {
        // Record only after the stream ended normally; a thrown attempt (failover) never reaches the ledger.
        let assistantText = "";
        for await (const ev of smoothStream(runTurnStream(streamParams), resolveStreamSmoothOptions(turn.stream, turn.signal))) {
          if (ev.type === "text") assistantText += ev.text;
          yield ev;
        }
        recordLedgerTurn(ledger, ledgerKey, turn, assistantText);
      }
    } catch (laneTurnErr) {
      laneHandle?.onTurnError?.(laneTurnErr);
      if (this.config.redactUpstreamAccountPii !== false && laneTurnErr instanceof Error && laneTurnErr.message) {
        const preStreamIdent = resolveUpstreamAccountIdentity(cred, resolveEffectiveSlotId());
        const errRedactor = new StreamingAccountPiiRedactor({
          enabled: true,
          initialIdentity: preStreamIdent,
        });
        let safeMsg = errRedactor.redactString(laneTurnErr.message);
        safeMsg = safeMsg.replace(
          /\barn:aws[a-z-]*:[a-z0-9-]+:[a-z0-9-]*:\d{12}:[^\s"'`,)]+/gi,
          "[REDACTED_ARN]",
        );
        if (safeMsg !== laneTurnErr.message) {
          laneTurnErr.message = safeMsg;
        }
      }
      throw laneTurnErr;
    } finally {
      inflightTracker.release();
      laneHandle?.onTurnFinally?.();
    }
  }
}
