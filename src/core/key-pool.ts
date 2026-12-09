import path from "node:path";
import {
  classifyModelQuotaPool,
  computeKeySlotId,
  DEFAULT_CONCURRENCY_WAIT_MS,
  DEFAULT_CONN_LIMIT_COOLDOWN_MS,
  DEFAULT_MAX_INFLIGHT_PER_SLOT,
  DEFAULT_RATE_LIMIT_COOLDOWN_MAX_MS,
  detectKeyAuthType,
  LEGACY_MASKED_EMAIL_RE,
  maskSecretKey,
  normalizeAccountGroup,
  toSlotStatus,
  validateChatAgentId,
  type AccountGroupSummary,
  type InternalKeySlot,
  type KeyAuthType,
  type KeyIdentitySummary,
  type KeyLease,
  type KeySlotStatus,
  type PoolRoutingSettings,
  type PoolRoutingState,
  type SavedIdentityEntry,
  type SlotWaiterEntry,
  type UpstreamKeyPoolConfig,
} from "./key-pool/shared.js";
import {
  evictOAuthTokenCache,
  onOAuthRefreshTokenRotated,
  parseOAuthCredential,
  serializeOAuthCredential,
  type QuickAccountCapabilities,
} from "../aws-quick/oauth-client.js";
import type { BotQuotaView, QuickPlanQuotaView } from "../services/quota-service.js";
import { evictQuotaCachesForKey } from "../services/quota-service.js";
import { validateProxyUrl } from "../utils/proxy-agent.js";
import { persistPoolConfigToEnvFile } from "./config.js";
import {
  applyPoolRoutingSettingsPatch,
  buildPersistedPoolState,
  getPoolRoutingSettings,
  hydratePoolOnBoot,
  initPoolRoutingState,
  loadSavedIdentitiesFromFile,
  persistSavedIdentitiesToFile,
} from "./key-pool/pool-settings.js";
import {
  addOrUpdateKeyInPool,
  dedupeImportedOAuthSlotsInPool,
  type SlotDedupeContext,
} from "./key-pool/slot-dedupe.js";
import {
  getRecoveryProbeKeys,
  reportAuthFailureInPool,
  reportConnLimitInPool,
  reportContentFilterStrikeInPool,
  reportEmptyResponseInPool,
  reportQuotaExhaustedInPool,
  reportRateLimitInPool,
  reportTransientErrorInPool,
  reviveCycleResetAccountsInPool,
  updateSlotQuotaCacheInPool,
  type SlotHealthContext,
} from "./key-pool/slot-health.js";
import {
  leaseKeyWithWaitInPool,
  notifySlotWaitersAvailable,
  peekKeyForCatalogInPool,
  pickFromPool,
  wakeDepletedPoolWaiters,
  type SlotSelectorContext,
} from "./key-pool/slot-selector.js";
import {
  hashEnvKeyForSeedTracking,
  loadPoolStateDetailed,
  POOL_STATE_FILENAME,
  PoolStateWriter,
  type PersistedPoolState,
} from "./pool-state-store.js";
import { SessionAffinityTable, type AffinityBindingView } from "./session-affinity.js";
import { GatewayError } from "./types.js";

export {
  classifyModelQuotaPool,
  computeKeySlotId,
  DEFAULT_CONCURRENCY_WAIT_MS,
  DEFAULT_CONN_LIMIT_COOLDOWN_MS,
  DEFAULT_MAX_INFLIGHT_PER_SLOT,
  DEFAULT_RATE_LIMIT_COOLDOWN_MAX_MS,
  detectKeyAuthType,
  maskSecretKey,
  normalizeAccountGroup,
  validateChatAgentId,
  type AccountGroupSummary,
  type KeyAuthType,
  type KeyIdentitySummary,
  type KeyLease,
  type KeySlotStatus,
  type PoolRoutingSettings,
};

export class UpstreamKeyPool {
  private readonly slots: InternalKeySlot[] = [];
  private readonly accountGroups = new Set<string>();
  private readonly slotWaiters: SlotWaiterEntry[] = [];
  private onQuotaExhaustedCallback?: (slotId: string) => void;
  private readonly quotaProbeCooldownBySlot = new Map<string, number>();
  private readonly baseCooldownMs: number;
  private readonly maxInflightPerSlot: number;
  private readonly rateLimitCooldownMaxMs: number;
  private readonly envFilePath?: string;
  private readonly identityFilePath?: string;
  private readonly poolStateWriter?: PoolStateWriter;
  private readonly seenEnvKeyHashes = new Set<string>();
  private readonly slotIdAliases = new Map<string, string>();
  private migratedFromEnvAt?: string;
  private readonly savedIdentities: Record<string, SavedIdentityEntry> = Object.create(null);
  public readonly affinityTable = new SessionAffinityTable();

  private readonly routingSettings: PoolRoutingState;
  private readonly rrIndexByGroup = new Map<string, number>();
  private readonly lastRateLimitEscalatedBySlot = new Map<string, number>();
  private readonly lastAuthFailureBySlot = new Map<string, number>();
  private readonly unsubscribeOAuthRotation: () => void;
  private onSlotInvalidatedCallback?: (slotId: string, opts?: { keepStandby?: boolean }) => void;
  private onSlotRekeyedCallback?: (oldSlotId: string, newSlotId: string, newRawKey?: string) => void;
  private standbyProbe?: (slotId: string) => boolean;
  private readonly groupRenameListeners = new Set<(oldName: string, newName: string) => void>();

  private readonly healthCtx: SlotHealthContext;
  private readonly selectorCtx: SlotSelectorContext;
  private readonly dedupeCtx: SlotDedupeContext;

  constructor(config: UpstreamKeyPoolConfig) {
    this.baseCooldownMs = config.keyCooldownMs;
    this.maxInflightPerSlot = Math.max(1, config.maxInflightPerSlot ?? DEFAULT_MAX_INFLIGHT_PER_SLOT);
    this.rateLimitCooldownMaxMs = Math.max(
      1_000,
      config.rateLimitCooldownMaxMs ?? DEFAULT_RATE_LIMIT_COOLDOWN_MAX_MS,
    );
    this.routingSettings = initPoolRoutingState(config);
    this.envFilePath = config.envFilePath;

    this.healthCtx = {
      slots: this.slots,
      affinityTable: this.affinityTable,
      routing: this.routingSettings,
      savedIdentities: this.savedIdentities,
      quotaProbeCooldownBySlot: this.quotaProbeCooldownBySlot,
      lastRateLimitEscalatedBySlot: this.lastRateLimitEscalatedBySlot,
      lastAuthFailureBySlot: this.lastAuthFailureBySlot,
      baseCooldownMs: this.baseCooldownMs,
      maxInflightPerSlot: this.maxInflightPerSlot,
      rateLimitCooldownMaxMs: this.rateLimitCooldownMaxMs,
      getOnQuotaExhausted: () => this.onQuotaExhaustedCallback,
      resolveSlotId: (slotId) => this.resolveSlotId(slotId),
      findSlotByRawKeyOrClientId: (rawKey) => this.findSlotByRawKeyOrClientId(rawKey),
      emitSlotInvalidated: (slotId, opts) => this.emitSlotInvalidated(slotId, opts),
      persist: (opts) => this.persist(opts),
      persistSavedIdentities: () => this.persistSavedIdentities(),
      notifySlotAvailable: (releasedSlot, maxWake) => this.notifySlotAvailable(releasedSlot, maxWake),
      wakeWaitersIfPoolDepleted: () => this.wakeWaitersIfPoolDepleted(),
    };

    this.selectorCtx = {
      slots: this.slots,
      slotWaiters: this.slotWaiters,
      affinityTable: this.affinityTable,
      routing: this.routingSettings,
      rrIndexByGroup: this.rrIndexByGroup,
      maxInflightPerSlot: this.maxInflightPerSlot,
      getStandbyProbe: () => this.standbyProbe,
      reviveCycleResetAccounts: () => this.reviveCycleResetAccounts(),
      leaseSpecificKey: (rawKey, viaAffinity) => this.leaseSpecificKey(rawKey, viaAffinity),
      bindAndLease: (slot, conversationKey) => this.bindAndLease(slot, conversationKey),
    };

    this.dedupeCtx = {
      slots: this.slots,
      accountGroups: this.accountGroups,
      affinityTable: this.affinityTable,
      seenEnvKeyHashes: this.seenEnvKeyHashes,
      slotIdAliases: this.slotIdAliases,
      savedIdentities: this.savedIdentities,
      quotaProbeCooldownBySlot: this.quotaProbeCooldownBySlot,
      lastAuthFailureBySlot: this.lastAuthFailureBySlot,
      lastRateLimitEscalatedBySlot: this.lastRateLimitEscalatedBySlot,
      maxInflightPerSlot: this.maxInflightPerSlot,
      resolveSlotId: (slotId) => this.resolveSlotId(slotId),
      upsertInternal: (rawKey, enabled, label) => this.upsertInternal(rawKey, enabled, label),
      rekeySlotCredential: (slot, newRawKey, preserveWarmSessions) =>
        this.rekeySlotCredential(slot, newRawKey, preserveWarmSessions),
      emitSlotInvalidated: (slotId, opts) => this.emitSlotInvalidated(slotId, opts),
      persist: (opts) => this.persist(opts),
      persistSavedIdentities: () => this.persistSavedIdentities(),
      notifySlotAvailable: (releasedSlot, maxWake) => this.notifySlotAvailable(releasedSlot, maxWake),
      wakeWaitersIfPoolDepleted: () => this.wakeWaitersIfPoolDepleted(),
    };

    let persistedState: PersistedPoolState | null = null;
    let persistedStateCorrupt = false;
    if (config.dataDir) {
      this.identityFilePath = path.join(config.dataDir, "account-identities.json");
      this.loadSavedIdentities();
      const statePath = path.join(config.dataDir, POOL_STATE_FILENAME);
      this.poolStateWriter = new PoolStateWriter(statePath, { envFilePath: config.envFilePath });
      const loadRes = loadPoolStateDetailed(statePath);
      if (loadRes.kind === "ok") {
        persistedState = loadRes.state;
      } else if (loadRes.kind === "corrupt") {
        persistedStateCorrupt = true;
      }
    }

    hydratePoolOnBoot({
      config,
      persistedState,
      persistedStateCorrupt,
      routing: this.routingSettings,
      slots: this.slots,
      accountGroups: this.accountGroups,
      seenEnvKeyHashes: this.seenEnvKeyHashes,
      hasPoolStateWriter: Boolean(this.poolStateWriter),
      setMigratedFromEnvAt: (value) => {
        this.migratedFromEnvAt = value;
      },
      upsertInternal: (rawKey, enabled, label) => this.upsertInternal(rawKey, enabled, label),
      persist: (opts) => this.persist(opts),
      flushSync: () => {
        this.poolStateWriter?.flushSync(this.buildPersistedState());
      },
    });

    this.unsubscribeOAuthRotation = onOAuthRefreshTokenRotated((ev) => {
      this.rotateOAuthRefreshToken(ev.clientId, ev.rotatedRefreshToken, ev.accessToken, ev.expiresAt);
    });
  }

  flushStateToDisk(options?: { skipEnvMirror?: boolean }): void {
    if (this.poolStateWriter) {
      this.poolStateWriter.flushSync(this.buildPersistedState(), options);
    }
  }

  async flushStateAsync(): Promise<void> {
    if (this.poolStateWriter) {
      await this.poolStateWriter.flushAsync();
    }
  }

  getPoolStateWriteCount(): number {
    return this.poolStateWriter?.getWriteCount() ?? 0;
  }

  getEnvMirrorWriteCount(): number {
    return this.poolStateWriter?.getEnvMirrorWriteCount() ?? 0;
  }

  getPersistenceError(): string | null {
    return this.poolStateWriter?.getLastError() ?? null;
  }

  async flushEnvMirrorAsync(): Promise<void> {
    if (this.poolStateWriter) {
      await this.poolStateWriter.flushEnvMirrorAsync();
    }
  }

  dispose(): void {
    this.unsubscribeOAuthRotation();
    this.flushStateToDisk();
  }

  setOnSlotInvalidated(cb: ((slotId: string, opts?: { keepStandby?: boolean }) => void) | undefined): void {
    this.onSlotInvalidatedCallback = cb;
  }

  setOnSlotRekeyed(cb: ((oldSlotId: string, newSlotId: string, newRawKey?: string) => void) | undefined): void {
    this.onSlotRekeyedCallback = cb;
  }

  setStandbyProbe(probe: ((slotId: string) => boolean) | undefined): void {
    this.standbyProbe = probe;
  }

  private emitSlotInvalidated(slotId: string, opts?: { keepStandby?: boolean }): void {
    if (!slotId || !this.onSlotInvalidatedCallback) return;
    try {
      this.onSlotInvalidatedCallback(slotId, opts);
    } catch {
      // non-fatal
    }
  }

  resolveSlotId(slotId: string): string {
    let cur = slotId;
    const seen = new Set<string>();
    while (this.slotIdAliases.has(cur) && !seen.has(cur)) {
      seen.add(cur);
      cur = this.slotIdAliases.get(cur)!;
    }
    return cur;
  }

  private findSlotByRawKeyOrClientId(rawKey: string): InternalKeySlot | undefined {
    const direct = this.slots.find((s) => s.rawKey === rawKey);
    if (direct) return direct;
    if (rawKey.startsWith("oauth:")) {
      const cid = parseOAuthCredential(rawKey)?.clientId;
      if (cid) {
        return this.slots.find((s) => s.authType === "oauth" && parseOAuthCredential(s.rawKey)?.clientId === cid);
      }
    }
    return undefined;
  }

  private emitSlotRekeyed(oldSlotId: string, newSlotId: string, newRawKey?: string): void {
    if (!oldSlotId || !newSlotId || oldSlotId === newSlotId) return;
    if (this.onSlotRekeyedCallback) {
      try {
        this.onSlotRekeyedCallback(oldSlotId, newSlotId, newRawKey);
      } catch {
        // non-fatal
      }
      return;
    }
    this.emitSlotInvalidated(oldSlotId);
  }

  private rekeySlotCredential(slot: InternalKeySlot, newRawKey: string, preserveWarmSessions = false): void {
    const oldRawKey = slot.rawKey;
    const oldSlotId = slot.slotId;
    if (oldRawKey === newRawKey) return;
    if (this.seenEnvKeyHashes.size >= 2048) {
      const oldestHash = this.seenEnvKeyHashes.values().next().value;
      if (oldestHash !== undefined) this.seenEnvKeyHashes.delete(oldestHash);
    }
    this.seenEnvKeyHashes.add(hashEnvKeyForSeedTracking(oldRawKey));
    const newSlotId = computeKeySlotId(newRawKey);
    const newMaskedKey = maskSecretKey(newRawKey);
    slot.rawKey = newRawKey;
    slot.slotId = newSlotId;
    slot.maskedKey = newMaskedKey;
    if (oldSlotId !== newSlotId) {
      this.slotIdAliases.delete(newSlotId);
      for (const [k, v] of this.slotIdAliases.entries()) {
        if (v === oldSlotId) {
          if (k === newSlotId) this.slotIdAliases.delete(k);
          else this.slotIdAliases.set(k, newSlotId);
        }
      }
      if (this.slotIdAliases.size >= 2048) {
        const oldestAlias = this.slotIdAliases.keys().next().value;
        if (oldestAlias !== undefined) this.slotIdAliases.delete(oldestAlias);
      }
      this.slotIdAliases.set(oldSlotId, newSlotId);
      if (this.savedIdentities[oldSlotId]) {
        this.savedIdentities[newSlotId] = this.savedIdentities[oldSlotId]!;
        delete this.savedIdentities[oldSlotId];
        this.persistSavedIdentities();
      }
      const prevProbeAt = this.quotaProbeCooldownBySlot.get(oldSlotId);
      if (prevProbeAt !== undefined) {
        this.quotaProbeCooldownBySlot.delete(oldSlotId);
        this.quotaProbeCooldownBySlot.set(newSlotId, prevProbeAt);
      }
      const prevRateEscAt = this.lastRateLimitEscalatedBySlot.get(oldSlotId);
      if (prevRateEscAt !== undefined) {
        this.lastRateLimitEscalatedBySlot.delete(oldSlotId);
        this.lastRateLimitEscalatedBySlot.set(newSlotId, prevRateEscAt);
      }
      const prevAuthFailAt = this.lastAuthFailureBySlot.get(oldSlotId);
      if (prevAuthFailAt !== undefined) {
        this.lastAuthFailureBySlot.delete(oldSlotId);
        this.lastAuthFailureBySlot.set(newSlotId, prevAuthFailAt);
      }
      if (preserveWarmSessions) {
        this.emitSlotRekeyed(oldSlotId, newSlotId, newRawKey);
      } else {
        this.emitSlotInvalidated(oldSlotId);
        this.emitSlotInvalidated(newSlotId);
      }
    }
    this.affinityTable.rekeyEntries(oldRawKey, newRawKey, newSlotId, newMaskedKey);
    evictQuotaCachesForKey(oldRawKey);
  }

  /**
   * Persists a rotated AWS OIDC `refreshToken` back onto the matching OAuth slot and `.env`
   * so process restarts never fall back to an invalidated single-use refresh token.
   */
  rotateOAuthRefreshToken(
    clientId: string,
    rotatedRefreshToken: string,
    accessToken?: string,
    expiresAt?: number,
  ): boolean {
    if (!clientId || !rotatedRefreshToken) return false;
    for (const slot of this.slots) {
      if (slot.authType !== "oauth") continue;
      const parsed = parseOAuthCredential(slot.rawKey);
      if (!parsed || parsed.clientId !== clientId) continue;
      if (parsed.refreshToken === rotatedRefreshToken) return false;
      const updatedRawKey = serializeOAuthCredential({
        ...parsed,
        refreshToken: rotatedRefreshToken,
        ...(accessToken ? { accessToken } : {}),
        ...(typeof expiresAt === "number" && Number.isFinite(expiresAt) ? { expiresAt } : {}),
      });
      this.rekeySlotCredential(slot, updatedRawKey, true);
      this.persist();
      // Immediately persist rotated single-use OAuth refresh tokens to pool-state.json so a crash within
      // the 150ms debounce window can never orphan the account, while keeping `.env` mirroring async.
      this.flushStateToDisk({ skipEnvMirror: true });
      return true;
    }
    return false;
  }

  private upsertInternal(rawKey: string, enabled: boolean, label?: string): InternalKeySlot {
    const trimmed = rawKey.trim();
    const existing = this.slots.find((s) => s.rawKey === trimmed);
    if (existing) {
      existing.enabled = enabled;
      if (enabled) {
        existing.autoDisabledReason = undefined;
        existing.autoDisabledKind = undefined;
      }
      if (label !== undefined) existing.label = label.trim() || undefined;
      return existing;
    }
    const slotId = computeKeySlotId(trimmed);
    const authType = detectKeyAuthType(trimmed);
    let initialIdentity: KeyIdentitySummary | undefined;
    const savedId = this.savedIdentities[slotId];
    if (authType === "oauth") {
      const parsedOAuth = parseOAuthCredential(trimmed);
      if (parsedOAuth?.email || parsedOAuth?.name || savedId?.userEmail || savedId?.displayName) {
        initialIdentity = {
          apiKeyName: "oauth-pkce (90d)",
          ...(parsedOAuth?.email || savedId?.userEmail ? { userEmail: parsedOAuth?.email || savedId?.userEmail } : {}),
          ...(parsedOAuth?.name || savedId?.displayName ? { displayName: parsedOAuth?.name || savedId?.displayName } : {}),
          createdAt: new Date().toISOString(),
        };
      }
    } else if (savedId?.userEmail || savedId?.displayName) {
      initialIdentity = {
        apiKeyName: authType === "cookie" ? "web-cookie" : "local-outpost",
        ...(savedId.userEmail ? { userEmail: savedId.userEmail } : {}),
        ...(savedId.displayName ? { displayName: savedId.displayName } : {}),
        createdAt: new Date().toISOString(),
      };
    }
    const rawTrimmedLabel = label?.trim() || "";
    const isLegacyMaskedEmailLabel = LEGACY_MASKED_EMAIL_RE.test(rawTrimmedLabel);
    const healedEmail = initialIdentity?.userEmail?.trim();
    const effectiveLabel =
      isLegacyMaskedEmailLabel && healedEmail && healedEmail.includes("@") && !healedEmail.includes("***")
        ? healedEmail
        : rawTrimmedLabel;
    const slot: InternalKeySlot = {
      slotId,
      ...(effectiveLabel ? { label: effectiveLabel } : {}),
      authType,
      addedAt: Date.now(),
      rawKey: trimmed,
      maskedKey: maskSecretKey(trimmed),
      enabled,
      apiPoolExhausted: false,
      autoPoolExhausted: false,
      activeInflight: 0,
      cooldownUntil: 0,
      connLimitCooldownUntil: 0,
      consecutiveRateLimits: 0,
      selected: 0,
      affinityHits: 0,
      rateLimits: 0,
      quotaExhaustedHits: 0,
      authErrors: 0,
      consecutiveAuthErrors: 0,
      ...(initialIdentity ? { identity: initialIdentity } : {}),
    };
    this.slots.push(slot);
    return slot;
  }

  private loadSavedIdentities(): void {
    loadSavedIdentitiesFromFile(this.identityFilePath, this.savedIdentities);
  }

  private persistSavedIdentities(): void {
    persistSavedIdentitiesToFile(this.identityFilePath, this.savedIdentities);
  }

  private buildPersistedState(): PersistedPoolState {
    return buildPersistedPoolState({
      slots: this.slots,
      accountGroups: this.accountGroups,
      seenEnvKeyHashes: this.seenEnvKeyHashes,
      migratedFromEnvAt: this.migratedFromEnvAt,
      routing: this.routingSettings,
    });
  }

  private persist(opts?: { mirrorToEnv?: boolean }): void {
    const state = this.buildPersistedState();
    if (this.poolStateWriter) {
      this.poolStateWriter.schedule(state, { mirrorToEnv: opts?.mirrorToEnv !== false });
      return;
    }
    persistPoolConfigToEnvFile(this.envFilePath, state);
  }

  getSettings(): PoolRoutingSettings {
    return getPoolRoutingSettings(this.routingSettings);
  }

  updateSettings(patch: Partial<PoolRoutingSettings>): void {
    applyPoolRoutingSettingsPatch(this.routingSettings, patch, () => {
      this.affinityTable.clearAll();
    });
    this.persist();
  }

  allManagedKeys(): Array<{
    slotId: string;
    rawKey: string;
    enabled: boolean;
    label?: string;
    group?: string;
    proxyUrl?: string;
    chatAgentId?: string;
  }> {
    this.reviveCycleResetAccounts();
    return this.slots.map((s) => ({
      slotId: s.slotId,
      rawKey: s.rawKey,
      enabled: s.enabled,
      ...(s.label ? { label: s.label } : {}),
      ...(s.group ? { group: s.group } : {}),
      ...(s.proxyUrl ? { proxyUrl: s.proxyUrl } : {}),
      ...(s.chatAgentId ? { chatAgentId: s.chatAgentId } : {}),
    }));
  }

  proxyUrlForKey(rawKey: string): string | undefined {
    return this.slots.find((s) => s.rawKey === rawKey)?.proxyUrl;
  }

  enabledKeyCount(accountGroup?: string | null): number {
    this.reviveCycleResetAccounts();
    const requiredGroup = accountGroup ? accountGroup.trim() || undefined : undefined;
    return this.slots.filter((s) => s.enabled && (!requiredGroup || s.group === requiredGroup)).length;
  }

  listGroupNames(): string[] {
    const names = new Set<string>(this.accountGroups);
    for (const s of this.slots) {
      if (s.group) names.add(s.group);
    }
    return Array.from(names).sort((a, b) => a.localeCompare(b));
  }

  listGroupSummaries(boundKeyCounts?: ReadonlyMap<string, number>): AccountGroupSummary[] {
    this.reviveCycleResetAccounts();
    const now = Date.now();
    const names = new Set<string>(this.listGroupNames());
    if (boundKeyCounts) {
      for (const k of boundKeyCounts.keys()) {
        if (k) names.add(k);
      }
    }
    return Array.from(names)
      .sort((a, b) => a.localeCompare(b))
      .map((name) => {
        const members = this.slots.filter((s) => s.group === name);
        const enabled = members.filter((s) => s.enabled);
        const healthy = enabled.filter(
          (s) => s.cooldownUntil <= now && !s.autoPoolExhausted && !s.apiPoolExhausted,
        );
        return {
          name,
          defined: this.accountGroups.has(name) || members.length > 0,
          totalAccounts: members.length,
          enabledAccounts: enabled.length,
          healthyAccounts: healthy.length,
          boundKeys: boundKeyCounts?.get(name) ?? 0,
        };
      });
  }

  createGroup(rawName: string): string {
    const name = normalizeAccountGroup(rawName);
    if (!name) {
      throw new GatewayError("Account group name is required.", 400, "invalid_account_group");
    }
    if (!this.accountGroups.has(name)) {
      this.accountGroups.add(name);
      this.persist({ mirrorToEnv: false });
    }
    return name;
  }

  subscribeGroupRename(listener: (oldName: string, newName: string) => void): () => void {
    this.groupRenameListeners.add(listener);
    return () => {
      this.groupRenameListeners.delete(listener);
    };
  }

  renameGroup(
    oldRaw: string,
    newRaw: string,
    extraReservedNames?: ReadonlySet<string>,
  ): { oldName: string; newName: string; movedSlots: number } {
    const oldName = normalizeAccountGroup(oldRaw);
    const newName = normalizeAccountGroup(newRaw);
    if (!oldName || !newName) {
      throw new GatewayError("Both current and new group names are required.", 400, "invalid_account_group");
    }
    if (!this.accountGroups.has(oldName) && !this.slots.some((s) => s.group === oldName)) {
      throw new GatewayError(`Account group '${oldName}' not found.`, 404, "not_found");
    }
    if (oldName === newName) return { oldName, newName, movedSlots: 0 };
    if (
      this.accountGroups.has(newName) ||
      this.slots.some((s) => s.group === newName) ||
      extraReservedNames?.has(newName)
    ) {
      throw new GatewayError(`Account group '${newName}' already exists.`, 409, "duplicate_account_group");
    }
    this.accountGroups.delete(oldName);
    this.accountGroups.add(newName);
    const oldRr = this.rrIndexByGroup.get(oldName);
    if (oldRr !== undefined) {
      this.rrIndexByGroup.delete(oldName);
      this.rrIndexByGroup.set(newName, oldRr);
    }
    let movedSlots = 0;
    for (const s of this.slots) {
      if (s.group === oldName) {
        s.group = newName;
        movedSlots += 1;
      }
    }
    for (const w of this.slotWaiters) {
      w.onGroupRenamed(oldName, newName);
    }
    for (const listener of this.groupRenameListeners) {
      try {
        listener(oldName, newName);
      } catch {
        // ignore listener failure
      }
    }
    this.persist({ mirrorToEnv: false });
    return { oldName, newName, movedSlots };
  }

  deleteGroup(rawName: string): { name: string; ungroupedSlots: number } {
    const name = normalizeAccountGroup(rawName);
    if (!name) {
      throw new GatewayError("Account group name is required.", 400, "invalid_account_group");
    }
    const existed = this.accountGroups.delete(name);
    this.rrIndexByGroup.delete(name);
    let ungroupedSlots = 0;
    for (const s of this.slots) {
      if (s.group === name) {
        s.group = undefined;
        ungroupedSlots += 1;
        this.affinityTable.evictAllForKey(s.rawKey);
        this.emitSlotInvalidated(s.slotId);
      }
    }
    if (!existed && ungroupedSlots === 0) {
      throw new GatewayError(`Account group '${name}' not found.`, 404, "not_found");
    }
    this.persist({ mirrorToEnv: false });
    this.wakeWaitersIfPoolDepleted();
    return { name, ungroupedSlots };
  }

  activeInflightForSlot(slotId: string): number {
    return this.slots.find((s) => s.slotId === slotId)?.activeInflight ?? 0;
  }

  /** O(1) live identity snapshot for a leased slot (dynamically tracks add/delete/rekey/quota-sync). */
  getSlotIdentityHint(rawSlotId: string): { email?: string; name?: string } | undefined {
    const resolved = this.resolveSlotId(rawSlotId);
    const slot = this.slots.find((s) => s.slotId === resolved);
    if (!slot) return undefined;
    const rawIdEmail = slot.identity?.userEmail?.trim();
    const idEmail =
      rawIdEmail && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(rawIdEmail) && !rawIdEmail.includes("***")
        ? rawIdEmail
        : undefined;
    const labelEmail =
      slot.label && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(slot.label.trim()) && !slot.label.includes("***")
        ? slot.label.trim()
        : undefined;
    const email = idEmail || labelEmail;
    const name = slot.identity?.displayName?.trim() || undefined;
    if (!email && !name) return undefined;
    return { ...(email ? { email } : {}), ...(name ? { name } : {}) };
  }

  setOnQuotaExhausted(cb: ((slotId: string) => void) | undefined): void {
    this.onQuotaExhaustedCallback = cb;
  }

  private reviveCycleResetAccounts(): void {
    reviveCycleResetAccountsInPool(this.healthCtx);
  }

  leaseSpecificKey(rawKey: string, viaAffinity = false): KeyLease {
    const slot = this.slots.find((s) => s.rawKey === rawKey);
    if (slot) {
      slot.selected += 1;
      if (viaAffinity) slot.affinityHits += 1;
      slot.activeInflight += 1;
    }
    let released = false;
    const lease: KeyLease = {
      get apiKey() {
        return slot ? slot.rawKey : rawKey;
      },
      get slotId() {
        return slot ? slot.slotId : "direct";
      },
      get maskedKey() {
        return slot ? slot.maskedKey : maskSecretKey(rawKey);
      },
      get label() {
        return slot?.label;
      },
      get group() {
        return slot?.group;
      },
      get proxyUrl() {
        return slot?.proxyUrl;
      },
      get chatAgentId() {
        return slot?.chatAgentId;
      },
      get chatAgentAutoManaged() {
        return slot?.chatAgentAutoManaged;
      },
      viaAffinity,
      markSuccess: () => {
        if (slot) {
          slot.consecutiveRateLimits = 0;
          slot.consecutiveAuthErrors = 0;
          // Any real successful turn proves the slot is responsive, clearing prior empty/transient streaks.
          slot.consecutiveEmptyResponses = 0;
          slot.consecutiveTransientErrors = 0;
          slot.consecutiveContentFilters = 0;
          slot.authPermanentlyRevoked = false;
          this.lastAuthFailureBySlot.delete(slot.slotId);
        }
      },
      release: () => {
        if (released) return;
        released = true;
        if (slot && slot.activeInflight > 0) slot.activeInflight -= 1;
        this.notifySlotAvailable(slot);
      },
    };
    return lease;
  }

  private notifySlotAvailable(releasedSlot?: InternalKeySlot, maxWake = 1): void {
    notifySlotWaitersAvailable(this.slotWaiters, releasedSlot, maxWake);
  }

  private wakeWaitersIfPoolDepleted(): void {
    wakeDepletedPoolWaiters(this.slotWaiters);
  }

  /**
   * Read-only pick of one enabled upstream key for catalog lookups (`/v1/models`, admin model list).
   * Unlike `leaseKey` it does not count as a selection, bind affinity, occupy a concurrency slot,
   * or fail with a quota error just because the pool is busy.
   */
  peekKeyForCatalog(accountGroup?: string | null): string {
    return peekKeyForCatalogInPool(this.selectorCtx, accountGroup);
  }

  /**
   * Lease an optimal upstream AWS Quick credential after client authentication has already succeeded.
   * Always selects from the managed pool (1h sticky affinity); caller tokens are never used upstream.
   */
  leaseKey(
    requestedModel = "auto",
    excludeKeys?: ReadonlySet<string>,
    conversationKey?: string,
    accountGroup?: string | null,
  ): KeyLease {
    this.reviveCycleResetAccounts();

    // Never use caller tokens upstream; always pick from the managed credential pool.
    if (this.slots.length === 0) {
      const grp = accountGroup?.trim();
      throw new GatewayError(
        grp
          ? `No enabled upstream AWS Quick credentials available in group '${grp}'.`
          : "All upstream AWS Quick accounts are currently disabled or unconfigured.",
        503,
        grp ? "group_no_enabled_keys" : "no_enabled_keys",
      );
    }
    return pickFromPool(this.selectorCtx, requestedModel, excludeKeys, conversationKey, accountGroup);
  }

  /**
   * Async concurrency-aware lease: prefers accounts below `maxInflightPerSlot` (4, leaving 1 WS
   * headroom below AWS Quick's 5-connection hard limit). If every usable account is currently full,
   * performs a bounded soft-wait (default 4s, bounded queue) for a slot to free up instead of firing
   * a doomed 5th/6th WebSocket that triggers LimitExceededException / ThrottlingException.
   * When `opts.accountGroup` is set, strictly confines scheduling to that group (never crosses groups
   * and never falls back to the global pool).
   */
  async leaseKeyWithWait(
    requestedModel = "auto",
    excludeKeys?: ReadonlySet<string>,
    conversationKey?: string,
    opts?: { maxWaitMs?: number; signal?: AbortSignal; accountGroup?: string | null },
  ): Promise<KeyLease> {
    return leaseKeyWithWaitInPool(this.selectorCtx, requestedModel, excludeKeys, conversationKey, opts);
  }

  private bindAndLease(slot: InternalKeySlot, conversationKey?: string): KeyLease {
    if (this.routingSettings.sessionAffinityEnabled && conversationKey) {
      this.affinityTable.bind({
        conversationKey,
        rawKey: slot.rawKey,
        slotId: slot.slotId,
        maskedKey: slot.maskedKey,
        ttlMs: this.routingSettings.sessionAffinityTtlMs,
      });
    }
    return this.leaseSpecificKey(slot.rawKey, false);
  }

  reportConnLimit(rawKey: string, backoffMs = DEFAULT_CONN_LIMIT_COOLDOWN_MS): void {
    reportConnLimitInPool(this.healthCtx, rawKey, backoffMs);
  }

  reportTransientError(rawKey: string, baseBackoffMs = DEFAULT_CONN_LIMIT_COOLDOWN_MS): void {
    reportTransientErrorInPool(this.healthCtx, rawKey, baseBackoffMs);
  }

  /**
   * Record a `502 empty_response` on a slot; returns `true` once consecutive empty responses
   * hit `threshold` (default 3) and the slot has been placed into a short transient cooldown.
   */
  reportEmptyResponse(rawKey: string, threshold = 3, cooldownMs?: number): boolean {
    return reportEmptyResponseInPool(this.healthCtx, rawKey, threshold, cooldownMs);
  }

  /**
   * Records that this slot content-filtered a request another account then answered; returns `true` once the strike
   * threshold tripped and the slot was placed into a short transient cooldown (never an auto-disable).
   */
  reportContentFilterStrike(rawKey: string, threshold = 3, cooldownMs = 60_000): boolean {
    return reportContentFilterStrikeInPool(this.healthCtx, rawKey, threshold, cooldownMs);
  }

  reportRateLimit(rawKey: string, retryAfterMs?: number): void {
    reportRateLimitInPool(this.healthCtx, rawKey, retryAfterMs);
  }

  reportQuotaExhausted(rawKey: string, requestedModel: string, reasonDetail?: string): void {
    reportQuotaExhaustedInPool(this.healthCtx, rawKey, requestedModel, reasonDetail);
  }

  reportAuthFailure(
    rawKey: string,
    reasonDetail?: string,
    opts?: { softCooldownFirst?: boolean; permanent?: boolean; fromQuotaSync?: boolean; bypassBurstDedup?: boolean },
  ): void {
    reportAuthFailureInPool(this.healthCtx, rawKey, reasonDetail, opts);
  }

  updateSlotQuotaCache(
    rawKey: string,
    identity?: KeyIdentitySummary,
    quota?: QuickPlanQuotaView,
    bot?: BotQuotaView,
    extra?: {
      cloudSessionCount?: number | null;
      tokenRemainingSec?: number | null;
      capabilities?: QuickAccountCapabilities;
      syncError?: string | null;
    },
  ): void {
    updateSlotQuotaCacheInPool(this.healthCtx, rawKey, identity, quota, bot, extra);
  }

  recoveryProbeKeys(opts?: { includeRescuableAuth?: boolean }): string[] {
    return getRecoveryProbeKeys(this.slots, opts);
  }

  addKey(
    rawKey: string,
    enabled = true,
    label?: string,
    proxyUrl?: string,
    chatAgentId?: string,
    group?: string | null,
    emailHint?: string,
  ): KeySlotStatus {
    return this.addOrUpdateKey(rawKey, enabled, label, proxyUrl, chatAgentId, group, emailHint).slot;
  }

  addOrUpdateKey(
    rawKey: string,
    enabled = true,
    label?: string,
    proxyUrl?: string,
    chatAgentId?: string,
    group?: string | null,
    emailHint?: string,
  ): { slot: KeySlotStatus; replaced: boolean; previousSlotId?: string } {
    return addOrUpdateKeyInPool(this.dedupeCtx, rawKey, enabled, label, proxyUrl, chatAgentId, group, emailHint);
  }

  dedupeImportedOAuthSlots(candidateSlotIds: string[]): { mergedCount: number; survivingSlotIds: string[] } {
    return dedupeImportedOAuthSlotsInPool(this.dedupeCtx, candidateSlotIds);
  }

  updateSlotMeta(
    rawSlotId: string,
    patch: {
      enabled?: boolean;
      label?: string;
      group?: string | null;
      proxyUrl?: string;
      chatAgentId?: string;
      chatAgentAutoManaged?: boolean;
      clearCooldown?: boolean;
    },
  ): KeySlotStatus {
    const resolvedId = this.resolveSlotId(rawSlotId);
    const slot = this.slots.find((s) => s.slotId === resolvedId);
    if (!slot) throw new GatewayError(`Key slot '${rawSlotId}' not found.`, 404, "not_found");

    // Validate all mutable fields upfront before mutating slot or pool state.
    const nextGroup = patch.group !== undefined ? normalizeAccountGroup(patch.group) : slot.group;
    let nextProxy = slot.proxyUrl;
    if (patch.proxyUrl !== undefined) {
      try {
        nextProxy = validateProxyUrl(patch.proxyUrl);
      } catch (err) {
        throw new GatewayError(err instanceof Error ? err.message : "Invalid proxy URL.", 400, "invalid_proxy_url");
      }
    }
    const nextChatAgentId =
      patch.chatAgentId !== undefined ? validateChatAgentId(patch.chatAgentId) : slot.chatAgentId;

    if (patch.clearCooldown) {
      slot.cooldownUntil = 0;
      slot.connLimitCooldownUntil = 0;
      slot.consecutiveRateLimits = 0;
      slot.consecutiveAuthErrors = 0;
      slot.consecutiveEmptyResponses = 0;
      slot.consecutiveTransientErrors = 0;
      this.lastAuthFailureBySlot.delete(slot.slotId);
      this.lastRateLimitEscalatedBySlot.delete(slot.slotId);
    }
    if (patch.label !== undefined) {
      slot.label = patch.label.trim() || undefined;
    }
    let shouldInvalidateSlot = false;
    let mustDropStandby = false;
    let groupChanged = false;
    if (patch.group !== undefined) {
      if (nextGroup) this.accountGroups.add(nextGroup);
      if ((slot.group || "") !== (nextGroup || "")) {
        slot.group = nextGroup;
        groupChanged = true;
        this.affinityTable.evictAllForKey(slot.rawKey);
        shouldInvalidateSlot = true;
      }
    }
    if (patch.proxyUrl !== undefined && (slot.proxyUrl || "") !== (nextProxy || "")) {
      slot.proxyUrl = nextProxy;
      evictQuotaCachesForKey(slot.rawKey);
      shouldInvalidateSlot = true;
      mustDropStandby = true;
    }
    if (patch.chatAgentId !== undefined && (slot.chatAgentId || "") !== (nextChatAgentId || "")) {
      slot.chatAgentId = nextChatAgentId;
      slot.chatAgentAutoManaged = nextChatAgentId
        ? patch.chatAgentAutoManaged !== undefined
          ? patch.chatAgentAutoManaged
          : false
        : undefined;
      shouldInvalidateSlot = true;
    } else if (patch.chatAgentAutoManaged !== undefined) {
      slot.chatAgentAutoManaged = slot.chatAgentId ? patch.chatAgentAutoManaged : undefined;
    }
    if (typeof patch.enabled === "boolean") {
      slot.enabled = patch.enabled;
      if (patch.enabled) {
        slot.cooldownUntil = 0;
        slot.connLimitCooldownUntil = 0;
        slot.consecutiveRateLimits = 0;
        slot.consecutiveAuthErrors = 0;
        slot.consecutiveEmptyResponses = 0;
        slot.consecutiveTransientErrors = 0;
        slot.authPermanentlyRevoked = false;
        this.lastAuthFailureBySlot.delete(slot.slotId);
        this.lastRateLimitEscalatedBySlot.delete(slot.slotId);
        slot.apiPoolExhausted = false;
        slot.autoPoolExhausted = false;
        slot.lastRuntimeQuotaTripAt = undefined;
        slot.autoDisabledReason = undefined;
        slot.autoDisabledKind = undefined;
        evictQuotaCachesForKey(slot.rawKey);
      } else {
        slot.autoDisabledReason = undefined;
        slot.autoDisabledKind = undefined;
        this.affinityTable.evictAllForKey(slot.rawKey);
        shouldInvalidateSlot = true;
        mustDropStandby = true;
      }
    }
    if (shouldInvalidateSlot) {
      this.emitSlotInvalidated(slot.slotId, mustDropStandby ? undefined : { keepStandby: true });
    }
    this.persist();
    if (slot.enabled && (patch.enabled === true || patch.clearCooldown || groupChanged)) {
      this.notifySlotAvailable(slot, this.maxInflightPerSlot);
    }
    if (groupChanged || patch.enabled === false) {
      this.wakeWaitersIfPoolDepleted();
    }
    return toSlotStatus(slot, this.affinityTable.countBySlot());
  }

  removeKey(rawSlotId: string): void {
    const resolvedId = this.resolveSlotId(rawSlotId);
    const idx = this.slots.findIndex((s) => s.slotId === resolvedId);
    if (idx < 0) throw new GatewayError(`Key slot '${rawSlotId}' not found.`, 404, "not_found");
    const [removed] = this.slots.splice(idx, 1);
    let identityRemoved = false;
    if (removed) {
      removed.enabled = false;
      this.seenEnvKeyHashes.add(hashEnvKeyForSeedTracking(removed.rawKey));
      if (removed.authType === "oauth") {
        const cid = parseOAuthCredential(removed.rawKey)?.clientId;
        if (cid) evictOAuthTokenCache(cid);
      }
      this.affinityTable.evictAllForKey(removed.rawKey);
      this.quotaProbeCooldownBySlot.delete(removed.slotId);
      this.lastAuthFailureBySlot.delete(removed.slotId);
      this.lastRateLimitEscalatedBySlot.delete(removed.slotId);
      if (Object.prototype.hasOwnProperty.call(this.savedIdentities, removed.slotId)) {
        delete this.savedIdentities[removed.slotId];
        identityRemoved = true;
      }
      evictQuotaCachesForKey(removed.rawKey);
      this.emitSlotInvalidated(removed.slotId);
    }
    if (identityRemoved) this.persistSavedIdentities();
    this.persist();
    this.flushStateToDisk();
    this.wakeWaitersIfPoolDepleted();
  }

  affinitySnapshot(limit = 50): AffinityBindingView[] {
    return this.affinityTable.snapshot(limit);
  }

  clearAffinity(): void {
    this.affinityTable.clearAll();
  }

  statusSnapshot(): KeySlotStatus[] {
    this.reviveCycleResetAccounts();
    const stickyCounts = this.affinityTable.countBySlot();
    return this.slots.map((s) => toSlotStatus(s, stickyCounts));
  }
}
