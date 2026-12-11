import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
  evictOAuthTokenCache,
  parseOAuthCredential,
  serializeOAuthCredential,
  type OAuthCredential,
} from "../src/aws-quick/oauth-client.js";
import { TASK_LANE_ANCHOR_PROMPT } from "../src/aws-quick/scheduled-anchor.js";
import { DEFAULT_CODING_AGENT_INSTRUCTIONS } from "../src/aws-quick/ws-transport.js";
import {
  applyPoolRoutingSettingsPatch,
  buildPersistedPoolState,
  getPoolRoutingSettings,
  hydratePoolOnBoot,
  initPoolRoutingState,
  loadSavedIdentitiesFromFile,
  persistSavedIdentitiesToFile,
} from "../src/core/key-pool/pool-settings.js";
import { UpstreamKeyPool } from "../src/core/key-pool.js";
import {
  classifyModelQuotaPool,
  computeKeySlotId,
  DEFAULT_CONN_LIMIT_COOLDOWN_MS,
  DEFAULT_MAX_INFLIGHT_PER_SLOT,
  DEFAULT_RATE_LIMIT_COOLDOWN_MAX_MS,
  detectKeyAuthType,
  getRemainingPercentForPool,
  maskSecretKey,
  normalizeAccountGroup,
  toSlotStatus,
  validateChatAgentId,
  type InternalKeySlot,
  type KeyLease,
  type PoolRoutingState,
  type SavedIdentityEntry,
  type SlotWaiterEntry,
  type UpstreamKeyPoolConfig,
} from "../src/core/key-pool/shared.js";
import {
  addOrUpdateKeyInPool,
  dedupeImportedOAuthSlotsInPool,
  findMatchingOAuthMembers,
  findMatchingOAuthSlot,
  isGenericPlaceholderLabel,
  normalizeAccountIdForMatch,
  normalizeRealEmailForMatch,
  type SlotDedupeContext,
} from "../src/core/key-pool/slot-dedupe.js";
import {
  getRecoveryProbeKeys,
  recheckSlotInPool,
  reportAuthFailureInPool,
  reportConnLimitInPool,
  reportQuotaExhaustedInPool,
  reportRateLimitInPool,
  reportTransientErrorInPool,
  reviveCycleResetAccountsInPool,
  updateSlotQuotaCacheInPool,
  type SlotHealthContext,
} from "../src/core/key-pool/slot-health.js";
import {
  computeSoonestAutoResetSec,
  isSlotEligibleForPool,
  isSlotPoolExhausted,
  leaseKeyWithWaitInPool,
  nextRoundRobinSlot,
  notifySlotWaitersAvailable,
  peekKeyForCatalogInPool,
  pickBestCandidate,
  pickFromPool,
  wakeDepletedPoolWaiters,
  type SlotSelectorContext,
} from "../src/core/key-pool/slot-selector.js";
import {
  hashEnvKeyForSeedTracking,
  POOL_STATE_VERSION,
  type PersistedPoolState,
} from "../src/core/pool-state-store.js";
import { SessionAffinityTable } from "../src/core/session-affinity.js";
import { GatewayError } from "../src/core/types.js";
import type { QuickPlanQuotaView } from "../src/services/quota-service.js";

// Build synthetic proxy URLs dynamically so test fixtures never trigger secret-scanner regexes.
const SYNTHETIC_AUTH_PROXY = ["http://", "proxyuser", ":", "proxypass", "@proxy.example.com:8080"].join("");
const SYNTHETIC_PLAIN_PROXY = "http://proxy.example.com:8080";
const SYNTHETIC_ALT_PROXY = "http://alt-proxy.example.com:8081";

let seqCounter = 0;
function nextSeq(prefix: string): string {
  seqCounter += 1;
  return `${prefix}-${seqCounter}`;
}

function makeOAuthKey(overrides: Partial<OAuthCredential> = {}): string {
  const id = nextSeq("cid");
  const cred: OAuthCredential = {
    region: "us-east-1",
    issuerUrl: "https://d-1000000001.awsapps.com/start",
    wsHost: "chat.us-east-1.quick.aws.com",
    clientId: id,
    clientSecret: `csec-${id}`,
    refreshToken: `rtok-${id}`,
    ...overrides,
  };
  return serializeOAuthCredential(cred);
}

function makeWebKey(accountId: string, token = "dummy_tok", mbtc = "mbtc-1"): string {
  return `web:${accountId}|${mbtc}|aws-ds-access-token=${token}`;
}

function makeQuota(opts: {
  sessionRem?: number | null;
  apiRem?: number | null;
  overallRem?: number | null;
  onDemandEnabled?: boolean;
  resumeInMinutes?: number | null;
  resumeAt?: string;
  billingCycleEnd?: string;
} = {}): QuickPlanQuotaView {
  const sessionRem = opts.sessionRem === undefined ? 80 : opts.sessionRem;
  const apiRem = opts.apiRem === undefined ? 70 : opts.apiRem;
  const overallRem = opts.overallRem === undefined ? 75 : opts.overallRem;
  return {
    membershipType: "PRO",
    ...(opts.billingCycleEnd ? { billingCycleEnd: opts.billingCycleEnd } : {}),
    sessionPool: {
      usedPercent: sessionRem === null ? null : Math.max(0, 100 - sessionRem),
      remainingPercent: sessionRem,
      ...(opts.resumeInMinutes !== undefined ? { resumeInMinutes: opts.resumeInMinutes } : {}),
      ...(opts.resumeAt ? { resumeAt: opts.resumeAt } : {}),
    },
    premiumApiPool: {
      usedPercent: apiRem === null ? null : Math.max(0, 100 - apiRem),
      remainingPercent: apiRem,
    },
    overallIncludedPlan: {
      usedPercent: overallRem === null ? null : Math.max(0, 100 - overallRem),
      remainingPercent: overallRem,
      allowanceUsd: 20,
    },
    onDemandSpend: {
      enabled: opts.onDemandEnabled === true,
      usedUsd: 0,
      limitUsd: opts.onDemandEnabled ? 100 : null,
      remainingUsd: opts.onDemandEnabled ? 100 : null,
    },
  };
}

function makeBaseConfig(overrides: Partial<UpstreamKeyPoolConfig> = {}): UpstreamKeyPoolConfig {
  return {
    quickTokens: [],
    disabledQuickTokens: [],
    keyLabels: {},
    keyProxies: {},
    keyAddedAt: {},
    keyAutoDisabled: {},
    keyCooldownMs: 30_000,
    lbStrategy: "quota-aware",
    sessionAffinityEnabled: true,
    sessionAffinityTtlMs: 3_600_000,
    autoDisableExhaustedKeys: true,
    incognitoMode: true,
    ...overrides,
  };
}

function makeRoutingState(overrides: Partial<PoolRoutingState> = {}): PoolRoutingState {
  return {
    lbStrategy: "quota-aware",
    sessionAffinityEnabled: true,
    sessionAffinityTtlMs: 3_600_000,
    autoDisableExhaustedKeys: true,
    incognitoMode: true,
    taskLaneEnabled: false,
    taskLaneStateful: true,
    autoEnsureCodingAgent: true,
    taskLaneToolSpecEvery: 6,
    proactiveWorkspaceTools: true,
    sanitizeClientSystemPrompt: "whitelist",
    showRoutedModelInThinking: "true",
    zcodeAutoTrimOnFilter: false,
    ...overrides,
  };
}

function makeSlot(rawKey: string, overrides: Partial<InternalKeySlot> = {}): InternalKeySlot {
  return {
    slotId: computeKeySlotId(rawKey),
    authType: detectKeyAuthType(rawKey),
    addedAt: 1_700_000_000_000,
    rawKey,
    maskedKey: maskSecretKey(rawKey),
    enabled: true,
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
    ...overrides,
  };
}

function makePersistedState(overrides: Partial<PersistedPoolState> = {}): PersistedPoolState {
  return {
    version: POOL_STATE_VERSION,
    updatedAt: "2026-01-01T00:00:00.000Z",
    seenEnvKeyHashes: [],
    activeKeys: [],
    disabledKeys: [],
    keyLabels: {},
    keyProxies: {},
    accountGroups: [],
    keyGroups: {},
    chatAgentId: "",
    keyChatAgentIds: {},
    keyAddedAt: {},
    keyAutoDisabled: {},
    lbStrategy: "quota-aware",
    sessionAffinityEnabled: true,
    sessionAffinityTtlMs: 3_600_000,
    autoDisableExhaustedKeys: true,
    incognitoMode: true,
    autoEnsureCodingAgent: true,
    ...overrides,
  };
}

function makeDedupeHarness(initialSlots: InternalKeySlot[] = []) {
  const slots: InternalKeySlot[] = [...initialSlots];
  const accountGroups = new Set<string>();
  const affinityTable = new SessionAffinityTable();
  const seenEnvKeyHashes = new Set<string>();
  const slotIdAliases = new Map<string, string>();
  const savedIdentities: Record<string, SavedIdentityEntry> = {};
  const quotaProbeCooldownBySlot = new Map<string, number>();
  const lastAuthFailureBySlot = new Map<string, number>();
  const lastRateLimitEscalatedBySlot = new Map<string, number>();

  const invalidated: Array<{ slotId: string; opts?: { keepStandby?: boolean } }> = [];
  const persisted: Array<{ mirrorToEnv?: boolean } | undefined> = [];
  let savedIdentitiesPersisted = 0;
  const notified: Array<{ slotId?: string; maxWake?: number }> = [];
  let depletedWakes = 0;

  const resolveSlotId = (id: string): string => {
    let cur = id;
    const seen = new Set<string>();
    while (slotIdAliases.has(cur) && !seen.has(cur)) {
      seen.add(cur);
      cur = slotIdAliases.get(cur)!;
    }
    return cur;
  };

  const upsertInternal = (rawKey: string, enabled: boolean, label?: string): InternalKeySlot => {
    const existing = slots.find((s) => s.rawKey === rawKey);
    if (existing) {
      existing.enabled = enabled;
      if (label?.trim()) existing.label = label.trim();
      return existing;
    }
    const created = makeSlot(rawKey, {
      enabled,
      ...(label?.trim() ? { label: label.trim() } : {}),
    });
    slots.push(created);
    return created;
  };

  const rekeySlotCredential = (slot: InternalKeySlot, newRawKey: string): void => {
    const oldRawKey = slot.rawKey;
    const oldSlotId = slot.slotId;
    if (oldRawKey === newRawKey) return;
    seenEnvKeyHashes.add(hashEnvKeyForSeedTracking(oldRawKey));
    const newSlotId = computeKeySlotId(newRawKey);
    const newMaskedKey = maskSecretKey(newRawKey);
    slot.rawKey = newRawKey;
    slot.slotId = newSlotId;
    slot.maskedKey = newMaskedKey;
    if (oldSlotId !== newSlotId) {
      slotIdAliases.delete(newSlotId);
      for (const [k, v] of slotIdAliases.entries()) {
        if (v === oldSlotId) {
          if (k === newSlotId) slotIdAliases.delete(k);
          else slotIdAliases.set(k, newSlotId);
        }
      }
      slotIdAliases.set(oldSlotId, newSlotId);
      const prevProbeAt = quotaProbeCooldownBySlot.get(oldSlotId);
      if (prevProbeAt !== undefined) {
        quotaProbeCooldownBySlot.delete(oldSlotId);
        quotaProbeCooldownBySlot.set(newSlotId, prevProbeAt);
      }
      const prevAuthFailAt = lastAuthFailureBySlot.get(oldSlotId);
      if (prevAuthFailAt !== undefined) {
        lastAuthFailureBySlot.delete(oldSlotId);
        lastAuthFailureBySlot.set(newSlotId, prevAuthFailAt);
      }
      const prevRateEscAt = lastRateLimitEscalatedBySlot.get(oldSlotId);
      if (prevRateEscAt !== undefined) {
        lastRateLimitEscalatedBySlot.delete(oldSlotId);
        lastRateLimitEscalatedBySlot.set(newSlotId, prevRateEscAt);
      }
      affinityTable.rekeyEntries(oldRawKey, newRawKey, newSlotId, newMaskedKey);
    }
  };

  const ctx: SlotDedupeContext = {
    slots,
    accountGroups,
    affinityTable,
    seenEnvKeyHashes,
    slotIdAliases,
    savedIdentities,
    quotaProbeCooldownBySlot,
    lastAuthFailureBySlot,
    lastRateLimitEscalatedBySlot,
    maxInflightPerSlot: DEFAULT_MAX_INFLIGHT_PER_SLOT,
    resolveSlotId,
    upsertInternal,
    rekeySlotCredential,
    emitSlotInvalidated: (slotId, opts) => {
      invalidated.push({ slotId, opts });
    },
    persist: (opts) => {
      persisted.push(opts);
    },
    persistSavedIdentities: () => {
      savedIdentitiesPersisted += 1;
    },
    notifySlotAvailable: (releasedSlot, maxWake) => {
      notified.push({ slotId: releasedSlot?.slotId, maxWake });
    },
    wakeWaitersIfPoolDepleted: () => {
      depletedWakes += 1;
    },
  };

  return {
    ctx,
    invalidated,
    persisted,
    getSavedIdentitiesPersisted: () => savedIdentitiesPersisted,
    notified,
    getDepletedWakes: () => depletedWakes,
  };
}

function makeHealthHarness(
  initialSlots: InternalKeySlot[],
  opts: {
    routing?: Partial<PoolRoutingState>;
    baseCooldownMs?: number;
    maxInflightPerSlot?: number;
    rateLimitCooldownMaxMs?: number;
    onQuotaExhausted?: (slotId: string) => void;
    persistImpl?: (o?: { mirrorToEnv?: boolean }) => void;
    slotIdAliases?: Map<string, string>;
  } = {},
) {
  const slots = initialSlots;
  const affinityTable = new SessionAffinityTable();
  const routing = makeRoutingState(opts.routing);
  const savedIdentities: Record<string, SavedIdentityEntry> = {};
  const quotaProbeCooldownBySlot = new Map<string, number>();
  const lastRateLimitEscalatedBySlot = new Map<string, number>();
  const lastAuthFailureBySlot = new Map<string, number>();
  const aliases = opts.slotIdAliases ?? new Map<string, string>();

  const persisted: Array<{ mirrorToEnv?: boolean } | undefined> = [];
  let savedIdentityPersists = 0;
  const invalidated: Array<{ slotId: string; opts?: { keepStandby?: boolean } }> = [];
  const notified: Array<{ slotId?: string; maxWake?: number }> = [];
  let depletedWakes = 0;

  const ctx: SlotHealthContext = {
    slots,
    affinityTable,
    routing,
    savedIdentities,
    quotaProbeCooldownBySlot,
    lastRateLimitEscalatedBySlot,
    lastAuthFailureBySlot,
    baseCooldownMs: opts.baseCooldownMs ?? 30_000,
    maxInflightPerSlot: opts.maxInflightPerSlot ?? DEFAULT_MAX_INFLIGHT_PER_SLOT,
    rateLimitCooldownMaxMs: opts.rateLimitCooldownMaxMs ?? DEFAULT_RATE_LIMIT_COOLDOWN_MAX_MS,
    getOnQuotaExhausted: () => opts.onQuotaExhausted,
    resolveSlotId: (id) => aliases.get(id) ?? id,
    findSlotByRawKeyOrClientId: (rawKey) => slots.find((s) => s.rawKey === rawKey),
    emitSlotInvalidated: (slotId, o) => {
      invalidated.push({ slotId, opts: o });
    },
    persist: (o) => {
      persisted.push(o);
      opts.persistImpl?.(o);
    },
    persistSavedIdentities: () => {
      savedIdentityPersists += 1;
    },
    notifySlotAvailable: (releasedSlot, maxWake) => {
      notified.push({ slotId: releasedSlot?.slotId, maxWake });
    },
    wakeWaitersIfPoolDepleted: () => {
      depletedWakes += 1;
    },
  };

  return {
    ctx,
    persisted,
    getSavedIdentityPersists: () => savedIdentityPersists,
    invalidated,
    notified,
    getDepletedWakes: () => depletedWakes,
  };
}

function makeSelectorHarness(
  initialSlots: InternalKeySlot[],
  opts: {
    routing?: Partial<PoolRoutingState>;
    maxInflightPerSlot?: number;
    standbySlotIds?: Set<string>;
    standbyProbe?: (slotId: string) => boolean;
  } = {},
) {
  const slots = initialSlots;
  const slotWaiters: SlotWaiterEntry[] = [];
  const affinityTable = new SessionAffinityTable();
  const routing = makeRoutingState(opts.routing);
  const rrIndexByGroup = new Map<string, number>();
  let reviveCalls = 0;

  const leaseSpecificKey = (rawKey: string, viaAffinity = false): KeyLease => {
    const slot = slots.find((s) => s.rawKey === rawKey);
    if (!slot) throw new GatewayError("Slot not found", 404, "not_found");
    slot.activeInflight += 1;
    slot.selected += 1;
    if (viaAffinity) slot.affinityHits += 1;
    let released = false;
    return {
      apiKey: slot.rawKey,
      slotId: slot.slotId,
      maskedKey: slot.maskedKey,
      label: slot.label,
      group: slot.group,
      proxyUrl: slot.proxyUrl,
      chatAgentId: slot.chatAgentId,
      viaAffinity,
      markSuccess: () => {
        slot.consecutiveRateLimits = 0;
        slot.consecutiveAuthErrors = 0;
      },
      release: () => {
        if (released) return;
        released = true;
        slot.activeInflight = Math.max(0, slot.activeInflight - 1);
        notifySlotWaitersAvailable(slotWaiters, slot, 1);
      },
    };
  };

  const bindAndLease = (slot: InternalKeySlot, conversationKey?: string): KeyLease => {
    if (routing.sessionAffinityEnabled && conversationKey) {
      affinityTable.bind({
        conversationKey,
        rawKey: slot.rawKey,
        slotId: slot.slotId,
        maskedKey: slot.maskedKey,
        ttlMs: routing.sessionAffinityTtlMs,
      });
    }
    return leaseSpecificKey(slot.rawKey, false);
  };

  const ctx: SlotSelectorContext = {
    slots,
    slotWaiters,
    affinityTable,
    routing,
    rrIndexByGroup,
    maxInflightPerSlot: opts.maxInflightPerSlot ?? DEFAULT_MAX_INFLIGHT_PER_SLOT,
    getStandbyProbe: () =>
      opts.standbyProbe ?? (opts.standbySlotIds ? (slotId: string) => opts.standbySlotIds!.has(slotId) : undefined),
    reviveCycleResetAccounts: () => {
      reviveCalls += 1;
    },
    leaseSpecificKey,
    bindAndLease,
  };

  return {
    ctx,
    getReviveCalls: () => reviveCalls,
  };
}

describe("src/core/key-pool/* direct unit tests", () => {
  describe("shared.ts", () => {
    it("detectKeyAuthType classifies oauth:, web:, and outpost keys with trimming", () => {
      assert.equal(detectKeyAuthType("oauth:synthetic-payload"), "oauth");
      assert.equal(detectKeyAuthType("  oauth:trimmed  "), "oauth");
      assert.equal(detectKeyAuthType("web:123456789012|mbtc|aws-ds-access-token=dummy_tok"), "cookie");
      assert.equal(detectKeyAuthType("\tweb:trimmed"), "cookie");
      assert.equal(detectKeyAuthType("local-outpost"), "outpost");
      assert.equal(detectKeyAuthType("plain-token-value"), "outpost");
    });

    it("normalizeAccountGroup trims/collapses valid names, returns undefined for empty/null, and rejects forbidden/invalid names with 400", () => {
      assert.equal(normalizeAccountGroup(undefined), undefined);
      assert.equal(normalizeAccountGroup(null), undefined);
      assert.equal(normalizeAccountGroup(""), undefined);
      assert.equal(normalizeAccountGroup("   "), undefined);

      assert.equal(normalizeAccountGroup("  Prod   Team-1  "), "Prod Team-1");
      assert.equal(normalizeAccountGroup("Prod\tTeam\nEast"), "Prod Team East");
      assert.equal(normalizeAccountGroup("a".repeat(48)), "a".repeat(48));

      const invalidCases = [
        "__proto__",
        "__PROTO__",
        "constructor",
        "Constructor",
        "prototype",
        ".",
        "..",
        "a,b",
        "team/east",
        "team\\west",
        "bad\x00nul",
        "bad\x01ctrl",
        "bad\x1funit",
        "bad\x7fdel",
        "a".repeat(49),
      ];
      for (const bad of invalidCases) {
        assert.throws(
          () => normalizeAccountGroup(bad),
          (err: unknown) => err instanceof GatewayError && err.status === 400 && err.code === "invalid_account_group",
          `expected 400 invalid_account_group for ${JSON.stringify(bad)}`,
        );
      }
    });

    it("validateChatAgentId accepts short IDs, normalizes AWS Quick ARNs, and rejects malformed IDs with 400", () => {
      assert.equal(validateChatAgentId(undefined), undefined);
      assert.equal(validateChatAgentId(""), undefined);
      assert.equal(validateChatAgentId("   "), undefined);

      assert.equal(validateChatAgentId("agent-01"), "agent-01");
      assert.equal(validateChatAgentId("  ag_2.3:4  "), "ag_2.3:4");
      assert.equal(
        validateChatAgentId("arn:aws:quick:us-east-1:123456789012:agent/custom-agent-42"),
        "custom-agent-42",
      );

      for (const bad of ["x", "has space", "bad@char", "bad$char", "a".repeat(257)]) {
        assert.throws(
          () => validateChatAgentId(bad),
          (err: unknown) => err instanceof GatewayError && err.status === 400 && err.code === "invalid_chat_agent_id",
          `expected 400 invalid_chat_agent_id for ${JSON.stringify(bad)}`,
        );
      }
    });

    it("maskSecretKey, computeKeySlotId, and classifyModelQuotaPool handle all edge cases", () => {
      assert.equal(maskSecretKey("short12chars"), "***");
      assert.equal(maskSecretKey("1234567890123"), "12345678...0123");

      const idA = computeKeySlotId("synthetic-key-alpha");
      const idB = computeKeySlotId("synthetic-key-beta");
      assert.match(idA, /^[0-9a-f]{10}$/);
      assert.equal(idA, computeKeySlotId("synthetic-key-alpha"));
      assert.notEqual(idA, idB);

      assert.equal(classifyModelQuotaPool(""), "auto");
      assert.equal(classifyModelQuotaPool("auto"), "auto");
      assert.equal(classifyModelQuotaPool("default"), "auto");
      assert.equal(classifyModelQuotaPool("quick-balanced"), "auto");
      assert.equal(classifyModelQuotaPool("claude-sonnet-4-5"), "auto");
      assert.equal(classifyModelQuotaPool("custom-external-api-model"), "api");
    });

    it("getRemainingPercentForPool computes min(session, api), single-pool preference, overall fallback, and null for undefined", () => {
      assert.equal(getRemainingPercentForPool(undefined, "auto"), null);
      assert.equal(getRemainingPercentForPool(undefined, "api"), null);

      const both = makeQuota({ sessionRem: 25, apiRem: 80, overallRem: 90 });
      assert.equal(getRemainingPercentForPool(both, "auto"), 25);
      assert.equal(getRemainingPercentForPool(both, "api"), 25);

      const apiTighter = makeQuota({ sessionRem: 95, apiRem: 12, overallRem: 50 });
      assert.equal(getRemainingPercentForPool(apiTighter, "auto"), 12);
      assert.equal(getRemainingPercentForPool(apiTighter, "api"), 12);

      const sessionOnly = makeQuota({ sessionRem: 64, apiRem: null, overallRem: 41 });
      assert.equal(getRemainingPercentForPool(sessionOnly, "auto"), 64);
      assert.equal(getRemainingPercentForPool(sessionOnly, "api"), 41);

      const apiOnly = makeQuota({ sessionRem: null, apiRem: 53, overallRem: 39 });
      assert.equal(getRemainingPercentForPool(apiOnly, "api"), 53);
      assert.equal(getRemainingPercentForPool(apiOnly, "auto"), 39);

      const overallOnly = makeQuota({ sessionRem: null, apiRem: null, overallRem: 77 });
      assert.equal(getRemainingPercentForPool(overallOnly, "auto"), 77);
      assert.equal(getRemainingPercentForPool(overallOnly, "api"), 77);

      const allNull = makeQuota({ sessionRem: null, apiRem: null, overallRem: null });
      assert.equal(getRemainingPercentForPool(allNull, "api"), null);
    });

    it("toSlotStatus projects slot status, sticky counts, masked proxy, region fallback, and authFailureCategory", () => {
      const oauthKey = makeOAuthKey({ region: "eu-west-1", clientId: "cid-status-1" });
      const futureReset = Date.now() + 120_000;
      const slot = makeSlot(oauthKey, {
        label: "EU Account",
        group: "tier-1",
        proxyUrl: SYNTHETIC_AUTH_PROXY,
        chatAgentId: "agent-eu-1",
        enabled: true,
        activeInflight: 2,
        selected: 15,
        affinityHits: 9,
        rateLimits: 1,
        quotaExhaustedHits: 0,
        authErrors: 0,
      });

      const sticky = new Map<string, number>([[slot.slotId, 4]]);
      const healthyStatus = toSlotStatus(slot, sticky);
      assert.equal(healthyStatus.slotId, slot.slotId);
      assert.equal(healthyStatus.label, "EU Account");
      assert.equal(healthyStatus.group, "tier-1");
      assert.equal(healthyStatus.maskedProxy, "http://***@proxy.example.com:8080");
      assert.equal(healthyStatus.stickySessions, 4);
      assert.equal(healthyStatus.healthy, true);
      assert.equal(healthyStatus.region, "eu-west-1");
      assert.equal(healthyStatus.autoDisabledKind, undefined);
      assert.equal(healthyStatus.autoRecoverAt, undefined);

      // Quota auto-disabled projects autoDisabledKind & autoRecoverAt and marks healthy=false
      const quotaDisabled = makeSlot("local-outpost-status-2", {
        enabled: false,
        autoDisabledKind: "quota",
        autoDisabledReason: "Auto-disabled: quota exhausted",
        autoResetAtMs: futureReset,
        proxyUrl: SYNTHETIC_PLAIN_PROXY,
      });
      const qStatus = toSlotStatus(quotaDisabled, new Map());
      assert.equal(qStatus.healthy, false);
      assert.equal(qStatus.autoDisabledKind, "quota");
      assert.equal(qStatus.autoRecoverAt, new Date(futureReset).toISOString());
      assert.equal(qStatus.maskedProxy, "http://proxy.example.com:8080");
      assert.equal(qStatus.stickySessions, 0);

      // Auth failure category inferred from error text when not explicitly stored
      const suspended = makeSlot("local-outpost-status-3", {
        enabled: false,
        autoDisabledKind: "auth",
        autoDisabledReason: "403 User: anonymous is not authorized to perform: sso-oauth:CreateToken",
      });
      assert.equal(toSlotStatus(suspended, new Map()).authFailureCategory, "account_suspended");

      const revoked = makeSlot("local-outpost-status-4", {
        enabled: false,
        autoDisabledKind: "auth",
        lastSyncError: "OIDC refresh failed: invalid_grant",
      });
      assert.equal(toSlotStatus(revoked, new Map()).authFailureCategory, "token_revoked");
    });
  });

  describe("pool-settings.ts", () => {
    it("initPoolRoutingState & getPoolRoutingSettings convert TTL ms/seconds, clamp numeric fields, and compute prompt BaseHashes", () => {
      const cfg = makeBaseConfig({
        lbStrategy: "least-busy",
        sessionAffinityEnabled: true,
        sessionAffinityTtlMs: 125_400,
        incognitoMode: false,
        taskLaneEnabled: true,
        taskLaneStateful: false,
        autoEnsureCodingAgent: false,
        proactiveWorkspaceTools: false,
        customAgentPrompt: "Custom operator agent instructions",
        taskLaneAnchorPrompt: "Custom task lane anchor prompt",
        taskLaneToolSpecEvery: 88.9,
        toolBridgeExtraNote: `  ${"x".repeat(700)}  `,
        sanitizeClientSystemPrompt: "strip",
        showRoutedModelInThinking: "always",
        chatAgentId: "arn:aws:quick:us-east-1:123456789012:agent/boot-agent-9",
      });

      const state = initPoolRoutingState(cfg);
      assert.equal(state.lbStrategy, "least-busy");
      assert.equal(state.incognitoMode, false);
      assert.equal(state.taskLaneEnabled, true);
      assert.equal(state.taskLaneStateful, false);
      assert.equal(state.autoEnsureCodingAgent, false);
      assert.equal(state.proactiveWorkspaceTools, false);
      assert.equal(state.taskLaneToolSpecEvery, 50);
      assert.equal(state.toolBridgeExtraNote?.length, 600);
      assert.equal(state.sanitizeClientSystemPrompt, "strip");
      assert.equal(state.showRoutedModelInThinking, "always");
      assert.equal(state.chatAgentId, "boot-agent-9");
      assert.match(state.customAgentPromptBaseHash ?? "", /^[0-9a-f]{8}$/);
      assert.match(state.taskLaneAnchorPromptBaseHash ?? "", /^[0-9a-f]{8}$/);

      const settings = getPoolRoutingSettings(state);
      assert.equal(settings.sessionAffinityTtlSeconds, 125);
      assert.equal(settings.chatAgentId, "boot-agent-9");
      assert.equal(settings.customAgentPromptBaseHash, state.customAgentPromptBaseHash);

      // Identical-to-default prompts omit BaseHash; invalid boot chatAgentId is dropped safely instead of passed through
      const defaultPromptState = initPoolRoutingState(
        makeBaseConfig({
          customAgentPrompt: DEFAULT_CODING_AGENT_INSTRUCTIONS.trim(),
          taskLaneAnchorPrompt: TASK_LANE_ANCHOR_PROMPT.trim(),
          chatAgentId: "bad agent id with spaces",
        }),
      );
      assert.equal(defaultPromptState.customAgentPromptBaseHash, undefined);
      assert.equal(defaultPromptState.taskLaneAnchorPromptBaseHash, undefined);
      assert.equal(defaultPromptState.chatAgentId, undefined);
    });

    it("applyPoolRoutingSettingsPatch applies partial patches, triggers onAffinityDisabled, normalizes enums, and validates chatAgentId", () => {
      const routing = makeRoutingState({
        customAgentPrompt: "Old prompt",
        customAgentPromptBaseHash: "deadbeef",
        taskLaneAnchorPrompt: "Old anchor",
        taskLaneAnchorPromptBaseHash: "cafebabe",
      });

      let affinityDisabledCalls = 0;
      const onAffinityDisabled = () => {
        affinityDisabledCalls += 1;
      };

      applyPoolRoutingSettingsPatch(
        routing,
        {
          lbStrategy: "round-robin",
          sessionAffinityEnabled: false,
          sessionAffinityTtlSeconds: 90,
          autoDisableExhaustedKeys: false,
          incognitoMode: false,
          taskLaneEnabled: true,
          taskLaneStateful: false,
          autoEnsureCodingAgent: false,
          proactiveWorkspaceTools: false,
          taskLaneToolSpecEvery: 12.9,
          toolBridgeExtraNote: "  prefer concise diffs  ",
          sanitizeClientSystemPrompt: "strip",
          showRoutedModelInThinking: "always",
          chatAgentId: "arn:aws:quick:us-east-1:123456789012:agent/patched-agent",
          customAgentPrompt: "",
          taskLaneAnchorPrompt: "   ",
        },
        onAffinityDisabled,
      );

      assert.equal(affinityDisabledCalls, 1);
      assert.equal(routing.lbStrategy, "round-robin");
      assert.equal(routing.sessionAffinityEnabled, false);
      assert.equal(routing.sessionAffinityTtlMs, 90_000);
      assert.equal(routing.autoDisableExhaustedKeys, false);
      assert.equal(routing.incognitoMode, false);
      assert.equal(routing.taskLaneEnabled, true);
      assert.equal(routing.taskLaneStateful, false);
      assert.equal(routing.autoEnsureCodingAgent, false);
      assert.equal(routing.proactiveWorkspaceTools, false);
      assert.equal(routing.taskLaneToolSpecEvery, 12);
      assert.equal(routing.toolBridgeExtraNote, "prefer concise diffs");
      assert.equal(routing.sanitizeClientSystemPrompt, "strip");
      assert.equal(routing.showRoutedModelInThinking, "always");
      assert.equal(routing.chatAgentId, "patched-agent");
      assert.equal(routing.customAgentPrompt, undefined);
      assert.equal(routing.customAgentPromptBaseHash, undefined);
      assert.equal(routing.taskLaneAnchorPrompt, undefined);
      assert.equal(routing.taskLaneAnchorPromptBaseHash, undefined);

      // Re-enabling affinity does not invoke onAffinityDisabled; TTL < 10 is ignored; clamps & enum fallback work
      applyPoolRoutingSettingsPatch(
        routing,
        {
          sessionAffinityEnabled: true,
          sessionAffinityTtlSeconds: 5,
          taskLaneToolSpecEvery: -10,
          sanitizeClientSystemPrompt: "bogus-mode" as unknown as PoolRoutingState["sanitizeClientSystemPrompt"],
          showRoutedModelInThinking: "bogus" as unknown as PoolRoutingState["showRoutedModelInThinking"],
        },
        onAffinityDisabled,
      );
      assert.equal(affinityDisabledCalls, 1);
      assert.equal(routing.sessionAffinityTtlMs, 90_000);
      assert.equal(routing.taskLaneToolSpecEvery, 0);
      assert.equal(routing.sanitizeClientSystemPrompt, "whitelist");
      assert.equal(routing.showRoutedModelInThinking, "true");

      // Invalid chatAgentId throws 400
      assert.throws(
        () => applyPoolRoutingSettingsPatch(routing, { chatAgentId: "invalid agent!" }, onAffinityDisabled),
        (err: unknown) => err instanceof GatewayError && err.status === 400 && err.code === "invalid_chat_agent_id",
      );
    });

    it("P1-7 #1 & P2 #6 applyPoolRoutingSettingsPatch validates chatAgentId atomically and ignores non-finite sessionAffinityTtlSeconds", () => {
      const routing = makeRoutingState({
        lbStrategy: "quota-aware",
        sessionAffinityEnabled: true,
        sessionAffinityTtlMs: 3_600_000,
        incognitoMode: true,
      });
      let affinityDisabledCalls = 0;

      // Invalid chatAgentId MUST throw 400 BEFORE mutating any prior field or invoking onAffinityDisabled
      assert.throws(
        () =>
          applyPoolRoutingSettingsPatch(
            routing,
            {
              lbStrategy: "round-robin",
              sessionAffinityEnabled: false,
              incognitoMode: false,
              chatAgentId: "bad!!invalid",
            },
            () => {
              affinityDisabledCalls += 1;
            },
          ),
        (err: unknown) => err instanceof GatewayError && err.status === 400 && err.code === "invalid_chat_agent_id",
      );
      assert.equal(routing.sessionAffinityEnabled, true);
      assert.equal(routing.lbStrategy, "quota-aware");
      assert.equal(routing.incognitoMode, true);
      assert.equal(affinityDisabledCalls, 0);

      // Non-finite TTL values (Infinity, -Infinity, NaN) MUST leave sessionAffinityTtlMs unchanged
      applyPoolRoutingSettingsPatch(routing, { sessionAffinityTtlSeconds: Number.POSITIVE_INFINITY }, () => {});
      assert.equal(routing.sessionAffinityTtlMs, 3_600_000);
      applyPoolRoutingSettingsPatch(routing, { sessionAffinityTtlSeconds: Number.NaN }, () => {});
      assert.equal(routing.sessionAffinityTtlMs, 3_600_000);
      applyPoolRoutingSettingsPatch(routing, { sessionAffinityTtlSeconds: Number.NEGATIVE_INFINITY }, () => {});
      assert.equal(routing.sessionAffinityTtlMs, 3_600_000);

      // Huge finite TTL values MUST be capped so `seconds * 1000` never overflows to `Infinity`
      applyPoolRoutingSettingsPatch(routing, { sessionAffinityTtlSeconds: 1e308 }, () => {});
      assert.equal(Number.isFinite(routing.sessionAffinityTtlMs), true);
      assert.equal(routing.sessionAffinityTtlMs, 30 * 24 * 3600 * 1000);
    });

    it("loadSavedIdentitiesFromFile & persistSavedIdentitiesToFile round-trip safely and block prototype pollution", () => {
      const tmpDir = mkdtempSync(path.join(os.tmpdir(), "aq2a-identities-"));
      try {
        const filePath = path.join(tmpDir, "nested", "identities.json");
        const initial: Record<string, SavedIdentityEntry> = {
          slotA: { userEmail: "alice@example.com", displayName: "Alice" },
          slotB: { userEmail: "bob@example.com" },
        };

        persistSavedIdentitiesToFile(filePath, initial);
        const loaded: Record<string, SavedIdentityEntry> = {};
        loadSavedIdentitiesFromFile(filePath, loaded);
        assert.deepEqual(loaded, initial);

        // Missing or undefined paths are safe no-ops
        const empty: Record<string, SavedIdentityEntry> = {};
        loadSavedIdentitiesFromFile(undefined, empty);
        loadSavedIdentitiesFromFile(path.join(tmpDir, "does-not-exist.json"), empty);
        assert.deepEqual(empty, {});

        // Malformed JSON and non-object JSON are safely ignored
        const corruptPath = path.join(tmpDir, "corrupt.json");
        writeFileSync(corruptPath, "{not-valid-json", "utf8");
        loadSavedIdentitiesFromFile(corruptPath, empty);
        assert.deepEqual(empty, {});

        const arrayPath = path.join(tmpDir, "array.json");
        writeFileSync(arrayPath, JSON.stringify([{ userEmail: "x@example.com" }]), "utf8");
        loadSavedIdentitiesFromFile(arrayPath, empty);
        assert.deepEqual(empty, {});

        // Prototype-pollution keys are strictly dropped
        const hostilePath = path.join(tmpDir, "hostile.json");
        writeFileSync(
          hostilePath,
          '{"__proto__":{"userEmail":"evil@example.com"},"constructor":{"displayName":"Evil"},"prototype":{"displayName":"Evil"},"legit":{"userEmail":"  carol@example.com  ","displayName":"  Carol  "}}',
          "utf8",
        );
        const safeTarget: Record<string, SavedIdentityEntry> = {};
        loadSavedIdentitiesFromFile(hostilePath, safeTarget);
        assert.deepEqual(Object.keys(safeTarget), ["legit"]);
        assert.deepEqual(safeTarget.legit, { userEmail: "carol@example.com", displayName: "Carol" });
        assert.equal(({} as Record<string, unknown>).userEmail, undefined);

        // Verify persisted file contents are valid JSON
        const persistedRaw = JSON.parse(readFileSync(filePath, "utf8")) as Record<string, SavedIdentityEntry>;
        assert.equal(persistedRaw.slotA?.userEmail, "alice@example.com");
      } finally {
        rmSync(tmpDir, { recursive: true, force: true });
      }
    });

    it("buildPersistedPoolState serializes active/disabled keys, labels, proxies, groups, BaseHashes, auto-disabled states, and settings", () => {
      const activeKey = makeOAuthKey({ clientId: "cid-persist-1" });
      const disabledKey = makeOAuthKey({ clientId: "cid-persist-2" });
      const manualDisabledKey = makeOAuthKey({ clientId: "cid-persist-3" });

      const activeSlot = makeSlot(activeKey, {
        label: "Primary",
        group: "zeta",
        proxyUrl: SYNTHETIC_PLAIN_PROXY,
        chatAgentId: "agent-active",
        addedAt: 1_700_000_001_000,
      });
      const disabledSlot = makeSlot(disabledKey, {
        enabled: false,
        label: "Revoked",
        group: "alpha",
        addedAt: 1_700_000_002_000,
        autoDisabledKind: "auth",
        autoDisabledReason: "OIDC invalid_grant",
        autoResetAtMs: 1_800_000_000_000,
        authPermanentlyRevoked: true,
        authFailureCategory: "token_revoked",
      });
      const manualSlot = makeSlot(manualDisabledKey, {
        enabled: false,
        addedAt: 1_700_000_003_000,
      });

      const routing = makeRoutingState({
        lbStrategy: "round-robin",
        customAgentPrompt: "My prompt",
        customAgentPromptBaseHash: "11223344",
        taskLaneAnchorPrompt: "My anchor",
        taskLaneAnchorPromptBaseHash: "55667788",
        chatAgentId: "global-agent",
        toolBridgeExtraNote: "extra-note",
      });

      const persisted = buildPersistedPoolState({
        slots: [activeSlot, disabledSlot, manualSlot],
        accountGroups: new Set(["beta"]),
        seenEnvKeyHashes: new Set(["hash-1", "hash-2"]),
        migratedFromEnvAt: "2026-01-01T00:00:00.000Z",
        routing,
      });

      assert.equal(persisted.version, POOL_STATE_VERSION);
      assert.equal(persisted.migratedFromEnvAt, "2026-01-01T00:00:00.000Z");
      assert.deepEqual(persisted.activeKeys, [activeKey]);
      assert.deepEqual(persisted.disabledKeys, [disabledKey, manualDisabledKey]);
      assert.equal(persisted.keyLabels[activeSlot.slotId], "Primary");
      assert.equal(persisted.keyProxies[activeSlot.slotId], SYNTHETIC_PLAIN_PROXY);
      assert.deepEqual(persisted.accountGroups, ["alpha", "beta", "zeta"]);
      assert.deepEqual(persisted.keyGroups, {
        [activeSlot.slotId]: "zeta",
        [disabledSlot.slotId]: "alpha",
      });
      assert.equal(persisted.keyChatAgentIds[activeSlot.slotId], "agent-active");
      assert.equal(persisted.keyAddedAt[activeSlot.slotId], 1_700_000_001_000);
      assert.deepEqual(persisted.keyAutoDisabled, {
        [disabledSlot.slotId]: {
          kind: "auth",
          reason: "OIDC invalid_grant",
          resetAtMs: 1_800_000_000_000,
          permanent: true,
          authFailureCategory: "token_revoked",
        },
      });
      assert.equal(persisted.customAgentPromptBaseHash, "11223344");
      assert.equal(persisted.taskLaneAnchorPromptBaseHash, "55667788");
      assert.equal(persisted.chatAgentId, "global-agent");
      assert.equal(persisted.toolBridgeExtraNote, "extra-note");
      assert.deepEqual(persisted.seenEnvKeyHashes, ["hash-1", "hash-2"]);
    });

    it("hydratePoolOnBoot migrates v1 sanitizeClientSystemPrompt 'false' -> 'whitelist' with persist BEFORE flushSync, preserves explicit 'strip', infers 'legacy' BaseHash, and heals legacy masked email labels", () => {
      const k1 = makeOAuthKey({ clientId: "cid-boot-1", email: "alice@example.com" });
      const k2 = makeOAuthKey({ clientId: "cid-boot-2", email: "bob@example.com" });
      const k1Id = computeKeySlotId(k1);
      const k2Id = computeKeySlotId(k2);

      // 1) v1 -> v2 upgrade from "false" -> "whitelist" calls persist BEFORE flushSync
      const callOrder: string[] = [];
      const slots: InternalKeySlot[] = [];
      const routing = makeRoutingState({ sanitizeClientSystemPrompt: "false" });
      const accountGroups = new Set<string>();
      const seenEnvKeyHashes = new Set<string>();
      let migratedAt: string | undefined;

      hydratePoolOnBoot({
        config: makeBaseConfig(),
        persistedState: makePersistedState({
          version: 1,
          sanitizeClientSystemPrompt: "false",
          customAgentPrompt: "Legacy customized agent instructions",
          taskLaneAnchorPrompt: "Legacy customized anchor prompt",
          activeKeys: [k1, k2],
          keyLabels: {
            [k1Id]: "a***e@example.com",
            [k2Id]: "prod-vip-8",
          },
          accountGroups: ["vip", "__proto__"],
          keyGroups: { [k1Id]: "vip" },
        }),
        routing,
        slots,
        accountGroups,
        seenEnvKeyHashes,
        hasPoolStateWriter: true,
        setMigratedFromEnvAt: (v) => {
          migratedAt = v;
        },
        upsertInternal: (rawKey, enabled) => {
          const s = makeSlot(rawKey, {
            enabled,
            identity:
              rawKey === k1
                ? { apiKeyName: "oauth", userEmail: "alice@example.com", createdAt: "2026-01-01T00:00:00.000Z" }
                : { apiKeyName: "oauth", userEmail: "bob@example.com", createdAt: "2026-01-01T00:00:00.000Z" },
          });
          slots.push(s);
          return s;
        },
        persist: () => {
          callOrder.push("persist");
        },
        flushSync: () => {
          callOrder.push("flushSync");
        },
      });

      assert.equal(routing.sanitizeClientSystemPrompt, "whitelist");
      assert.equal(routing.customAgentPromptBaseHash, "legacy");
      assert.equal(routing.taskLaneAnchorPromptBaseHash, "legacy");
      // First persist+flushSync pair comes from v1 migration; trailing persist is from masked-label healing
      const firstPersistIdx = callOrder.indexOf("persist");
      const flushIdx = callOrder.indexOf("flushSync");
      assert.ok(firstPersistIdx >= 0 && flushIdx > firstPersistIdx, `expected persist before flushSync: ${callOrder}`);
      assert.equal(slots[0]!.label, "alice@example.com", "legacy masked email label must heal to real email");
      assert.equal(slots[1]!.label, "prod-vip-8", "custom operator alias must stay untouched");
      assert.equal(accountGroups.has("vip"), true);
      assert.equal(accountGroups.has("__proto__"), false);
      assert.equal(migratedAt, undefined);

      // 2) v1 -> v2 preserves explicit "strip" in routing (e.g. from .env) and still persists+flushes
      const stripOrder: string[] = [];
      const stripRouting = makeRoutingState({ sanitizeClientSystemPrompt: "strip" });
      hydratePoolOnBoot({
        config: makeBaseConfig(),
        persistedState: makePersistedState({
          version: 1,
          sanitizeClientSystemPrompt: "false",
          customAgentPrompt: "",
        }),
        routing: stripRouting,
        slots: [],
        accountGroups: new Set(),
        seenEnvKeyHashes: new Set(),
        hasPoolStateWriter: true,
        setMigratedFromEnvAt: () => {},
        upsertInternal: (rawKey, enabled) => makeSlot(rawKey, { enabled }),
        persist: () => stripOrder.push("persist"),
        flushSync: () => stripOrder.push("flushSync"),
      });
      assert.equal(stripRouting.sanitizeClientSystemPrompt, "strip");
      assert.equal(stripRouting.customAgentPromptBaseHash, undefined);
      assert.deepEqual(stripOrder, ["persist", "flushSync"]);

      // 3) v2 honors explicit "false" permanently without upgrading
      const v2Routing = makeRoutingState({ sanitizeClientSystemPrompt: "whitelist" });
      const v2Calls: string[] = [];
      hydratePoolOnBoot({
        config: makeBaseConfig(),
        persistedState: makePersistedState({
          version: 2,
          sanitizeClientSystemPrompt: "false",
        }),
        routing: v2Routing,
        slots: [],
        accountGroups: new Set(),
        seenEnvKeyHashes: new Set(),
        hasPoolStateWriter: true,
        setMigratedFromEnvAt: () => {},
        upsertInternal: (rawKey, enabled) => makeSlot(rawKey, { enabled }),
        persist: () => v2Calls.push("persist"),
        flushSync: () => v2Calls.push("flushSync"),
      });
      assert.equal(v2Routing.sanitizeClientSystemPrompt, "false");
      assert.deepEqual(v2Calls, []);

      // 4) First boot (persistedState === null) seeds .env keys & flushes migration timestamp
      const firstBootSlots: InternalKeySlot[] = [];
      let firstBootMigratedAt: string | undefined;
      let firstBootFlushed = 0;
      const seedActive = makeOAuthKey({ clientId: "cid-seed-1" });
      const seedDisabled = makeOAuthKey({ clientId: "cid-seed-2" });
      const seedDisabledId = computeKeySlotId(seedDisabled);
      hydratePoolOnBoot({
        config: makeBaseConfig({
          quickTokens: [seedActive],
          disabledQuickTokens: [seedDisabled],
          keyAutoDisabled: {
            [seedDisabledId]: { kind: "auth", reason: "OIDC invalid_grant" },
          },
        }),
        persistedState: null,
        routing: makeRoutingState(),
        slots: firstBootSlots,
        accountGroups: new Set(),
        seenEnvKeyHashes: new Set(),
        hasPoolStateWriter: true,
        setMigratedFromEnvAt: (v) => {
          firstBootMigratedAt = v;
        },
        upsertInternal: (rawKey, enabled) => {
          const s = makeSlot(rawKey, { enabled });
          firstBootSlots.push(s);
          return s;
        },
        persist: () => {},
        flushSync: () => {
          firstBootFlushed += 1;
        },
      });
      assert.equal(firstBootSlots.length, 2);
      assert.equal(firstBootSlots[1]!.authPermanentlyRevoked, true);
      assert.ok(firstBootMigratedAt);
      assert.equal(firstBootFlushed, 1);
    });
  });

  describe("slot-dedupe.ts", () => {
    it("normalizeRealEmailForMatch, normalizeAccountIdForMatch, and isGenericPlaceholderLabel validate inputs accurately", () => {
      assert.equal(normalizeRealEmailForMatch("  Alice.Dev@Example.COM  "), "alice.dev@example.com");
      assert.equal(normalizeRealEmailForMatch("a***e@example.com"), undefined);
      assert.equal(normalizeRealEmailForMatch("has space@example.com"), undefined);
      assert.equal(normalizeRealEmailForMatch("no-at-sign.example.com"), undefined);
      assert.equal(normalizeRealEmailForMatch("a@b@example.com"), undefined);
      assert.equal(normalizeRealEmailForMatch("alice@localhost"), undefined);
      assert.equal(normalizeRealEmailForMatch("alice@.example.com"), undefined);
      assert.equal(normalizeRealEmailForMatch("alice@example.com."), undefined);
      assert.equal(normalizeRealEmailForMatch(undefined), undefined);

      assert.equal(normalizeAccountIdForMatch("  123456789012  "), "123456789012");
      assert.equal(normalizeAccountIdForMatch("12345678"), "12345678");
      assert.equal(normalizeAccountIdForMatch("1234567"), undefined);
      assert.equal(normalizeAccountIdForMatch("1234***89012"), undefined);
      assert.equal(normalizeAccountIdForMatch("1234 5678"), undefined);
      assert.equal(normalizeAccountIdForMatch(undefined), undefined);

      for (const placeholder of ["", "   ", undefined, "Account #1", "OAuth #2", "Key #3", "AWS #abcd", "account #42"]) {
        assert.equal(isGenericPlaceholderLabel(placeholder), true, String(placeholder));
      }
      for (const custom of ["Prod VIP", "alice@example.com", "Account #abc", "OAuth #", "My Key #3"]) {
        assert.equal(isGenericPlaceholderLabel(custom), false, custom);
      }
    });

    it("findMatchingOAuthMembers excludes excludeSlotId BEFORE computing rawEmailMatches/scopes, isolates workspace members, and refuses ambiguous/bare-accountId absorption", () => {
      const wsHost = "chat.us-east-1.quick.aws.com";
      const issuerA = "https://d-1111111111.awsapps.com/start";
      const issuerB = "https://d-2222222222.awsapps.com/start";

      const slotAcc1Alice = makeSlot(
        makeOAuthKey({
          clientId: "cid-m-1",
          accountId: "111111111111",
          email: "alice@example.com",
          wsHost,
          issuerUrl: issuerA,
        }),
      );
      const slotAcc1Bob = makeSlot(
        makeOAuthKey({
          clientId: "cid-m-2",
          accountId: "111111111111",
          email: "bob@example.com",
          wsHost,
          issuerUrl: issuerA,
        }),
      );
      const slotAcc2Alice = makeSlot(
        makeOAuthKey({
          clientId: "cid-m-3",
          accountId: "222222222222",
          email: "alice@example.com",
          wsHost,
          issuerUrl: issuerB,
        }),
      );
      const slotUnscopedAlice = makeSlot(
        makeOAuthKey({
          clientId: "cid-m-4",
          accountId: undefined,
          email: "alice@example.com",
          wsHost,
          issuerUrl: issuerA,
        }),
      );

      const all = [slotAcc1Alice, slotAcc1Bob, slotAcc2Alice, slotUnscopedAlice];

      // 1) Bare accountId without valid email is NEVER matched
      assert.deepEqual(findMatchingOAuthMembers(all, "111111111111", undefined, wsHost, issuerA), []);
      assert.deepEqual(findMatchingOAuthMembers(all, "111111111111", "a***e@example.com", wsHost, issuerA), []);

      // 2) Different members in the same AWS workspace accountId are strictly isolated
      const bobMatches = findMatchingOAuthMembers(all, "111111111111", "bob@example.com", wsHost, issuerA);
      assert.deepEqual(
        bobMatches.map((s) => s.slotId),
        [slotAcc1Bob.slotId],
      );

      // 3) Same email in multiple distinct accountIds: candidate lacking accountId refuses ambiguous absorption
      assert.deepEqual(findMatchingOAuthMembers(all, undefined, "alice@example.com", wsHost, issuerA), []);

      // 4) Same email in multiple distinct accountIds: candidate WITH accountId matches ONLY exact accountId (never unscoped)
      const acc1Only = findMatchingOAuthMembers(all, "111111111111", "alice@example.com", wsHost, issuerA);
      assert.deepEqual(
        acc1Only.map((s) => s.slotId),
        [slotAcc1Alice.slotId],
      );

      // 5) Excluding slotAcc2Alice BEFORE computing rawEmailMatches removes the conflicting accountId,
      //    so searching for accountId=111111111111 can now match both slotAcc1Alice and same-scope slotUnscopedAlice!
      const afterExcludeConflicting = findMatchingOAuthMembers(
        [slotAcc1Alice, slotAcc2Alice, slotUnscopedAlice],
        "111111111111",
        "alice@example.com",
        wsHost,
        issuerA,
        slotAcc2Alice.slotId,
      );
      assert.deepEqual(
        afterExcludeConflicting.map((s) => s.slotId).sort(),
        [slotAcc1Alice.slotId, slotUnscopedAlice.slotId].sort(),
      );

      // 6) Excluding slotAcc1Alice BEFORE computing rawEmailMatches leaves ONLY slotUnscopedAlice,
      //    allowing unscoped lookup to match it cleanly instead of seeing 2 distinct workspace scopes!
      const afterExcludeScoped = findMatchingOAuthMembers(
        [slotAcc1Alice, slotUnscopedAlice],
        undefined,
        "alice@example.com",
        wsHost,
        issuerA,
        slotAcc1Alice.slotId,
      );
      assert.deepEqual(
        afterExcludeScoped.map((s) => s.slotId),
        [slotUnscopedAlice.slotId],
      );
    });

    it("findMatchingOAuthSlot prioritizes exact clientId first, then workspace-scoped email (disabled preferred over newest)", () => {
      const k1 = makeOAuthKey({
        clientId: "cid-slot-match-1",
        accountId: "333333333333",
        email: "dev@example.com",
      });
      const k2 = makeOAuthKey({
        clientId: "cid-slot-match-2",
        accountId: "333333333333",
        email: "dev@example.com",
      });
      const slotEnabledNew = makeSlot(k1, { enabled: true, addedAt: 2000 });
      const slotDisabledOld = makeSlot(k2, { enabled: false, autoDisabledKind: "auth", addedAt: 1000 });

      // Exact clientId wins even when another slot is disabled
      assert.equal(
        findMatchingOAuthSlot([slotDisabledOld, slotEnabledNew], "cid-slot-match-1", "333333333333", "dev@example.com")
          ?.slotId,
        slotEnabledNew.slotId,
      );

      // Different clientId falls back to workspace-scoped email and picks disabled slot first
      assert.equal(
        findMatchingOAuthSlot([slotEnabledNew, slotDisabledOld], "cid-new", "333333333333", "dev@example.com")?.slotId,
        slotDisabledOld.slotId,
      );

      // When both are healthy/enabled, picks most recently added
      slotDisabledOld.enabled = true;
      slotDisabledOld.autoDisabledKind = undefined;
      assert.equal(
        findMatchingOAuthSlot([slotDisabledOld, slotEnabledNew], "cid-new", "333333333333", "dev@example.com")?.slotId,
        slotEnabledNew.slotId,
      );
    });

    it("addOrUpdateKeyInPool preserves custom alias over placeholder, re-enables renewed OAuth slots, and updates group/proxy cleanly", () => {
      const cidOld = "cid-add-renew-1";
      const cidNew = "cid-add-renew-2";
      try {
        const oldKey = makeOAuthKey({
          clientId: cidOld,
          accountId: "444444444444",
          email: "renew@example.com",
        });
        const existingSlot = makeSlot(oldKey, {
          label: "Prod VIP",
          group: "group-a",
          proxyUrl: SYNTHETIC_PLAIN_PROXY,
          enabled: false,
          autoDisabledKind: "auth",
          autoDisabledReason: "OIDC invalid_grant",
          lastSyncError: "invalid_grant",
          apiPoolExhausted: true,
          autoPoolExhausted: true,
          cooldownUntil: Date.now() + 60_000,
          consecutiveAuthErrors: 3,
          authPermanentlyRevoked: true,
          authFailureCategory: "token_revoked",
        });
        const h = makeDedupeHarness([existingSlot]);
        h.ctx.lastAuthFailureBySlot.set(existingSlot.slotId, Date.now());
        h.ctx.affinityTable.bind({
          conversationKey: "conv-renew-1",
          rawKey: oldKey,
          slotId: existingSlot.slotId,
          maskedKey: existingSlot.maskedKey,
          ttlMs: 60_000,
        });

        const oldSlotId = existingSlot.slotId;
        const newKey = makeOAuthKey({
          clientId: cidNew,
          accountId: "444444444444",
          email: "renew@example.com",
          name: "Renewed User",
        });

        // Renewing with generic placeholder label keeps custom "Prod VIP" and switches group + proxy
        const res = addOrUpdateKeyInPool(
          h.ctx,
          newKey,
          true,
          "OAuth #2",
          SYNTHETIC_ALT_PROXY,
          "agent-renew-1",
          "group-b",
        );

        assert.equal(res.replaced, true);
        assert.equal(res.previousSlotId, oldSlotId);
        assert.equal(existingSlot.label, "Prod VIP", "generic placeholder must NOT overwrite custom alias");
        assert.equal(existingSlot.enabled, true);
        assert.equal(existingSlot.autoDisabledKind, undefined);
        assert.equal(existingSlot.lastSyncError, undefined);
        assert.equal(existingSlot.apiPoolExhausted, false);
        assert.equal(existingSlot.autoPoolExhausted, false);
        assert.equal(existingSlot.cooldownUntil, 0);
        assert.equal(existingSlot.consecutiveAuthErrors, 0);
        assert.equal(existingSlot.authPermanentlyRevoked, false);
        assert.equal(existingSlot.authFailureCategory, undefined);
        assert.equal(existingSlot.group, "group-b");
        assert.equal(existingSlot.proxyUrl, SYNTHETIC_ALT_PROXY);
        assert.equal(existingSlot.chatAgentId, "agent-renew-1");
        assert.equal(existingSlot.identity?.userEmail, "renew@example.com");
        assert.equal(existingSlot.identity?.displayName, "Renewed User");
        assert.equal(h.ctx.affinityTable.lookup("conv-renew-1", 60_000), null, "group change must evict affinity");
        assert.equal(h.invalidated.length, 1);
        assert.equal(h.getDepletedWakes(), 1);
        assert.equal(h.notified.length, 1);

        // Web credential in-place renewal also preserves custom alias
        const webOld = makeWebKey("555555555555", "dummy_tok", "mbtc-old");
        const webNew = makeWebKey("555555555555", "dummy_tok", "mbtc-new");
        addOrUpdateKeyInPool(h.ctx, webOld, true, "Web VIP");
        const webRenew = addOrUpdateKeyInPool(h.ctx, webNew, true, "Account #9");
        assert.equal(webRenew.replaced, true);
        assert.equal(webRenew.slot.label, "Web VIP");

        // Invalid proxy / key rejected with 400
        assert.throws(
          () => addOrUpdateKeyInPool(h.ctx, "local-outpost", true, undefined, "ftp://invalid-proxy.example.com:21"),
          (err: unknown) => err instanceof GatewayError && err.status === 400 && err.code === "invalid_proxy_url",
        );
        assert.throws(
          () => addOrUpdateKeyInPool(h.ctx, "a,b,c"),
          (err: unknown) => err instanceof GatewayError && err.status === 400 && err.code === "invalid_api_key",
        );
      } finally {
        evictOAuthTokenCache(cidOld);
        evictOAuthTokenCache(cidNew);
      }
    });

    it("dedupeImportedOAuthSlotsInPool merges bare OAuth duplicates, skips activeInflight & lastSyncError, preserves custom alias, rewrites transitive aliases without self-loops, evicts ungrouped affinities, and emits invalidation", () => {
      const accountId = "666666666666";
      const email = "merge@example.com";
      const oldKey = makeOAuthKey({ clientId: "cid-dedupe-old", accountId, email });
      const busyOldKey = makeOAuthKey({ clientId: "cid-dedupe-busy", accountId, email });
      const newKey = makeOAuthKey({ clientId: "cid-dedupe-new", accountId, email });
      const erroredCandKey = makeOAuthKey({ clientId: "cid-dedupe-err", accountId: "777777777777", email: "err@example.com" });
      const erroredDupKey = makeOAuthKey({ clientId: "cid-dedupe-err-old", accountId: "777777777777", email: "err@example.com" });

      const oldSlot = makeSlot(oldKey, {
        label: "Custom Ops Alias",
        group: "prod-group",
        proxyUrl: SYNTHETIC_PLAIN_PROXY,
        chatAgentId: "agent-prod",
        activeInflight: 0,
      });
      const busyOldSlot = makeSlot(busyOldKey, {
        label: "Busy Duplicate",
        activeInflight: 2,
      });
      const newSlot = makeSlot(newKey, {
        // Auto-filled email label should yield to oldSlot's custom alias
        label: "merge@example.com",
        activeInflight: 0,
      });
      const erroredCand = makeSlot(erroredCandKey, { lastSyncError: "temporary network error" });
      const erroredDup = makeSlot(erroredDupKey, { label: "Should Not Merge" });

      const h = makeDedupeHarness([oldSlot, busyOldSlot, newSlot, erroredCand, erroredDup]);
      const oldSlotId = oldSlot.slotId;
      const newSlotId = newSlot.slotId;

      // Set up transitive alias grandOld -> oldSlotId AND a reverse alias newSlotId -> oldSlotId to test anti-self-loop guard
      h.ctx.slotIdAliases.set("grand-old-slot", oldSlotId);
      h.ctx.slotIdAliases.set(newSlotId, oldSlotId);
      h.ctx.savedIdentities[oldSlotId] = { userEmail: email };
      h.ctx.quotaProbeCooldownBySlot.set(oldSlotId, 123);

      // Bind an ungrouped affinity onto newSlot (must be evicted when newSlot inherits oldSlot.group)
      // and a grouped affinity onto oldSlot (must be rekeyed onto newSlot)
      h.ctx.affinityTable.bind({
        conversationKey: "conv-ungrouped-new",
        rawKey: newKey,
        slotId: newSlotId,
        maskedKey: newSlot.maskedKey,
        ttlMs: 60_000,
      });
      h.ctx.affinityTable.bind({
        conversationKey: "conv-from-old",
        rawKey: oldKey,
        slotId: oldSlotId,
        maskedKey: oldSlot.maskedKey,
        ttlMs: 60_000,
      });

      // Resolve candidate using direct newSlotId (remove reverse alias after setting? Wait: resolveSlotId walks aliases!
      // Keep newSlotId -> oldSlotId AFTER resolveSlotId? No: if candidateSlotIds has newSlotId and newSlotId -> oldSlotId exists,
      // resolveSlotId(newSlotId) would point to oldSlotId. In real life, a prior cycle alias `k === newSlot.slotId` happens when
      // `slotIdAliases` has an unrelated entry pointing to `oldSlotId` with key `newSlotId` while `candidateSlotIds` uses `newSlotId`
      // only if `resolveSlotId` resolves to `newSlotId` — let's test the exact map loop by putting `grand-old -> oldSlotId` and
      // testing the cycle-elimination branch via a second dedupe pass where `newSlotId` isn't aliased before lookup!)
      h.ctx.slotIdAliases.delete(newSlotId);

      // Direct verification: before loop, seed `slotIdAliases` with `grand-old -> oldSlotId` and a stale self-target
      // only reachable when resolveSlotId returns raw id:
      const origResolve = h.ctx.resolveSlotId;
      let calls = 0;
      h.ctx.resolveSlotId = (id) => {
        calls += 1;
        if (id === newSlotId) return newSlotId;
        return origResolve(id);
      };
      h.ctx.slotIdAliases.set(newSlotId, oldSlotId);

      const result = dedupeImportedOAuthSlotsInPool(h.ctx, [newSlotId, erroredCand.slotId]);

      assert.ok(calls >= 1);
      assert.equal(result.mergedCount, 1, "only idle oldSlot should merge; busyOldSlot & erroredCand must be skipped");
      assert.equal(h.ctx.slots.some((s) => s.slotId === oldSlotId), false);
      assert.equal(h.ctx.slots.some((s) => s.slotId === busyOldSlot.slotId), true, "activeInflight > 0 must NOT be merged");
      assert.equal(h.ctx.slots.some((s) => s.slotId === erroredDup.slotId), true, "candidate with lastSyncError must be skipped");

      // Metadata & custom alias inherited
      assert.equal(newSlot.label, "Custom Ops Alias");
      assert.equal(newSlot.group, "prod-group");
      assert.equal(newSlot.proxyUrl, SYNTHETIC_PLAIN_PROXY);
      assert.equal(newSlot.chatAgentId, "agent-prod");

      // Transitive alias updated & zero self-loop on newSlotId
      assert.equal(h.ctx.slotIdAliases.get("grand-old-slot"), newSlotId);
      assert.equal(h.ctx.slotIdAliases.get(oldSlotId), newSlotId);
      assert.equal(h.ctx.slotIdAliases.has(newSlotId), false, "must delete self-loop alias k === newSlot.slotId");

      // Affinity eviction on group inheritance + rekey of oldSlot's affinity
      assert.equal(h.ctx.affinityTable.lookup("conv-ungrouped-new", 60_000), null);
      assert.equal(h.ctx.affinityTable.lookup("conv-from-old", 60_000), newKey);

      // Invalidation emitted for both removed oldSlot and mutated newSlot
      const invalidatedIds = h.invalidated.map((e) => e.slotId);
      assert.deepEqual(invalidatedIds, [oldSlotId, newSlotId]);
      assert.equal(h.ctx.savedIdentities[oldSlotId], undefined);
      assert.equal(h.ctx.quotaProbeCooldownBySlot.has(oldSlotId), false);
      assert.equal(h.getSavedIdentitiesPersisted(), 1);
      assert.equal(h.persisted.length, 1);
      assert.equal(h.getDepletedWakes(), 1);
      assert.deepEqual(result.survivingSlotIds.sort(), [newSlotId, erroredCand.slotId].sort());
    });

    it("P1-7 #2 web: in-place renewal resets all exhaustion, revocation, auth-error, and cooldown flags to healthy", () => {
      const accountId = "999999999999";
      const oldWebKey = makeWebKey(accountId, "old_tok", "mbtc-stale");
      const newWebKey = makeWebKey(accountId, "fresh_tok", "mbtc-fresh");

      const degradedSlot = makeSlot(oldWebKey, {
        label: "Web Prod",
        enabled: false,
        autoDisabledKind: "auth",
        autoDisabledReason: "Session cookie expired",
        autoResetAtMs: Date.now() + 300_000,
        lastRuntimeQuotaTripAt: Date.now() - 10_000,
        lastSyncError: "401 Unauthorized",
        apiPoolExhausted: true,
        autoPoolExhausted: true,
        consecutiveAuthErrors: 5,
        consecutiveRateLimits: 3,
        authPermanentlyRevoked: true,
        authFailureCategory: "token_revoked",
        cooldownUntil: Date.now() + 60_000,
        connLimitCooldownUntil: Date.now() + 30_000,
      });

      const h = makeDedupeHarness([degradedSlot]);
      const oldSlotId = degradedSlot.slotId;
      h.ctx.quotaProbeCooldownBySlot.set(oldSlotId, Date.now() + 60_000);
      h.ctx.lastAuthFailureBySlot.set(oldSlotId, Date.now());
      h.ctx.lastRateLimitEscalatedBySlot.set(oldSlotId, Date.now());

      const renewed = addOrUpdateKeyInPool(h.ctx, newWebKey, true);

      assert.equal(renewed.replaced, true);
      assert.equal(renewed.previousSlotId, oldSlotId);
      assert.equal(renewed.slot.healthy, true);
      assert.equal(degradedSlot.enabled, true);
      assert.equal(degradedSlot.apiPoolExhausted, false);
      assert.equal(degradedSlot.autoPoolExhausted, false);
      assert.equal(degradedSlot.consecutiveAuthErrors, 0);
      assert.equal(degradedSlot.consecutiveRateLimits, 0);
      assert.equal(degradedSlot.authPermanentlyRevoked, false);
      assert.equal(degradedSlot.authFailureCategory, undefined);
      assert.equal(degradedSlot.cooldownUntil, 0);
      assert.equal(degradedSlot.connLimitCooldownUntil, 0);
      assert.equal(degradedSlot.autoDisabledKind, undefined);
      assert.equal(degradedSlot.autoDisabledReason, undefined);
      assert.equal(degradedSlot.autoResetAtMs, undefined);
      assert.equal(degradedSlot.lastRuntimeQuotaTripAt, undefined);
      assert.equal(degradedSlot.lastSyncError, undefined);
      assert.equal(h.ctx.quotaProbeCooldownBySlot.has(degradedSlot.slotId), false);
      assert.equal(h.ctx.lastAuthFailureBySlot.has(degradedSlot.slotId), false);
      assert.equal(h.ctx.lastRateLimitEscalatedBySlot.has(degradedSlot.slotId), false);
    });
  });

  describe("slot-health.ts", () => {
    it("reportConnLimitInPool and reportTransientErrorInPool apply brief non-escalating cooldowns without evicting sticky affinity", () => {
      const k1 = makeOAuthKey({ clientId: "cid-conn-1" });
      const slot = makeSlot(k1);
      const h = makeHealthHarness([slot]);
      h.ctx.affinityTable.bind({
        conversationKey: "conv-conn",
        rawKey: k1,
        slotId: slot.slotId,
        maskedKey: slot.maskedKey,
        ttlMs: 60_000,
      });

      const before = Date.now();
      reportConnLimitInPool(h.ctx, k1, DEFAULT_CONN_LIMIT_COOLDOWN_MS);
      assert.equal(slot.rateLimits, 1);
      assert.equal(slot.consecutiveRateLimits, 0);
      assert.ok(slot.connLimitCooldownUntil >= before + DEFAULT_CONN_LIMIT_COOLDOWN_MS);
      assert.equal(slot.cooldownUntil, slot.connLimitCooldownUntil);
      assert.equal(h.ctx.affinityTable.lookup("conv-conn", 60_000), k1);

      // Floor at 500ms and non-escalating
      slot.cooldownUntil = 0;
      slot.connLimitCooldownUntil = 0;
      const beforeTransient = Date.now();
      reportTransientErrorInPool(h.ctx, k1, 100);
      assert.equal(slot.rateLimits, 1, "transient error must not increment rateLimits");
      assert.equal(slot.consecutiveRateLimits, 0);
      assert.ok(slot.cooldownUntil >= beforeTransient + 500);
      assert.ok(slot.cooldownUntil <= beforeTransient + 2_600);
      assert.equal(h.ctx.affinityTable.lookup("conv-conn", 60_000), k1);
    });

    it("reportRateLimitInPool applies capped exponential backoff, deduplicates 3s bursts, honors retryAfterMs, and evicts affinity", () => {
      const k1 = makeOAuthKey({ clientId: "cid-rl-1" });
      const slot = makeSlot(k1);
      const h = makeHealthHarness([slot], { baseCooldownMs: 10_000, rateLimitCooldownMaxMs: 50_000 });
      h.ctx.affinityTable.bind({
        conversationKey: "conv-rl",
        rawKey: k1,
        slotId: slot.slotId,
        maskedKey: slot.maskedKey,
        ttlMs: 60_000,
      });

      // 1st hit -> consecutiveRateLimits = 1
      reportRateLimitInPool(h.ctx, k1);
      assert.equal(slot.rateLimits, 1);
      assert.equal(slot.consecutiveRateLimits, 1);
      assert.equal(h.ctx.affinityTable.lookup("conv-rl", 60_000), null);

      // 2nd hit immediately within 3s burst window -> does NOT escalate consecutiveRateLimits
      reportRateLimitInPool(h.ctx, k1);
      assert.equal(slot.rateLimits, 2);
      assert.equal(slot.consecutiveRateLimits, 1, "burst within 3s must not double-escalate");

      // Simulate >3s elapsed -> escalates consecutiveRateLimits to 2, then cap test at high streak
      h.ctx.lastRateLimitEscalatedBySlot.set(slot.slotId, Date.now() - 4_000);
      slot.cooldownUntil = 0;
      reportRateLimitInPool(h.ctx, k1);
      assert.equal(slot.consecutiveRateLimits, 2);

      // Explicit retryAfterMs honored and clamped to [1000, rateLimitCooldownMaxMs]
      slot.cooldownUntil = 0;
      const t0 = Date.now();
      reportRateLimitInPool(h.ctx, k1, 25_000);
      assert.ok(slot.cooldownUntil >= t0 + 24_900 && slot.cooldownUntil <= t0 + 25_500);

      // retryAfterMs above ceiling is capped at rateLimitCooldownMaxMs (50s)
      slot.cooldownUntil = 0;
      const t1 = Date.now();
      reportRateLimitInPool(h.ctx, k1, 999_000);
      assert.ok(slot.cooldownUntil >= t1 + 49_900 && slot.cooldownUntil <= t1 + 50_500);
    });

    it("reportQuotaExhaustedInPool sets lastRuntimeQuotaTripAt, respects autoDisableExhaustedKeys, and debounces onQuotaExhausted by 60s", () => {
      const k1 = makeOAuthKey({ clientId: "cid-qe-1" });
      const slot = makeSlot(k1);
      const probeCalls: string[] = [];
      const h = makeHealthHarness([slot], {
        routing: { autoDisableExhaustedKeys: true },
        onQuotaExhausted: (slotId) => {
          probeCalls.push(slotId);
        },
      });
      h.ctx.affinityTable.bind({
        conversationKey: "conv-qe",
        rawKey: k1,
        slotId: slot.slotId,
        maskedKey: slot.maskedKey,
        ttlMs: 60_000,
      });

      const before = Date.now();
      reportQuotaExhaustedInPool(h.ctx, k1, "quick-balanced", "Monthly usage limit reached");
      assert.equal(slot.quotaExhaustedHits, 1);
      assert.ok((slot.lastRuntimeQuotaTripAt ?? 0) >= before);
      assert.equal(slot.autoPoolExhausted, true);
      assert.equal(slot.apiPoolExhausted, true);
      assert.ok((slot.autoResetAtMs ?? 0) >= before + 5 * 60 * 60 * 1000 - 1_000);
      assert.equal(slot.enabled, false);
      assert.equal(slot.autoDisabledKind, "quota");
      assert.match(slot.autoDisabledReason ?? "", /Auto-disabled \(quota exhausted\)/);
      assert.equal(h.ctx.affinityTable.lookup("conv-qe", 60_000), null);
      assert.equal(h.persisted.length, 1);
      assert.equal(h.invalidated.length, 1);
      assert.equal(h.getDepletedWakes(), 1);
      assert.deepEqual(probeCalls, [slot.slotId]);

      // Second call within 60s is debounced for onQuotaExhausted callback
      reportQuotaExhaustedInPool(h.ctx, k1, "quick-balanced");
      assert.equal(probeCalls.length, 1);

      // Once >60s has elapsed in cooldown map, callback fires again
      h.ctx.quotaProbeCooldownBySlot.set(slot.slotId, Date.now() - 61_000);
      reportQuotaExhaustedInPool(h.ctx, k1, "quick-balanced");
      assert.equal(probeCalls.length, 2);

      // When autoDisableExhaustedKeys is false, slot remains enabled
      const k2 = makeOAuthKey({ clientId: "cid-qe-2" });
      const slot2 = makeSlot(k2);
      const h2 = makeHealthHarness([slot2], { routing: { autoDisableExhaustedKeys: false } });
      reportQuotaExhaustedInPool(h2.ctx, k2, "quick-balanced");
      assert.equal(slot2.enabled, true);
      assert.equal(slot2.autoDisabledKind, undefined);
      assert.equal(slot2.autoPoolExhausted, true);
      assert.equal(slot2.apiPoolExhausted, true);
    });

    it("reportAuthFailureInPool handles 60s soft cooldown, 5s burst dedup, manual-disable guard, and permanent revocation/suspension", () => {
      const origWarn = console.warn;
      console.warn = () => {};
      try {
        // 1) Soft-cooldown-first + 5s burst dedup + escalation
        const k1 = makeOAuthKey({ clientId: "cid-auth-1" });
        const slot1 = makeSlot(k1);
        const h1 = makeHealthHarness([slot1]);

        const t0 = Date.now();
        reportAuthFailureInPool(h1.ctx, k1, "401 Unauthorized edge blip", { softCooldownFirst: true });
        assert.equal(slot1.enabled, true, "1st transient 401 should soft-cooldown instead of disabling");
        assert.equal(slot1.authErrors, 1);
        assert.equal(slot1.consecutiveAuthErrors, 1);
        assert.ok(slot1.cooldownUntil >= t0 + 59_500);
        assert.equal(h1.invalidated.length, 1);

        // Concurrent burst within 5s is deduplicated
        reportAuthFailureInPool(h1.ctx, k1, "401 Unauthorized edge blip", { softCooldownFirst: true });
        assert.equal(slot1.enabled, true);
        assert.equal(slot1.authErrors, 1, "burst within 5s must be deduplicated");
        assert.equal(slot1.consecutiveAuthErrors, 1);

        // After >5s (or bypassBurstDedup), 2nd auth failure escalates to auto-disable
        h1.ctx.lastAuthFailureBySlot.set(slot1.slotId, Date.now() - 6_000);
        reportAuthFailureInPool(h1.ctx, k1, "401 Unauthorized again", { softCooldownFirst: true });
        assert.equal(slot1.enabled, false);
        assert.equal(slot1.autoDisabledKind, "auth");
        assert.equal(slot1.consecutiveAuthErrors, 2);
        assert.equal(h1.persisted.length, 1);

        // 2) Manual-disable guard: never sets autoDisabledKind on operator-disabled slot
        const kManual = makeOAuthKey({ clientId: "cid-auth-manual" });
        const manualSlot = makeSlot(kManual, { enabled: false, autoDisabledKind: undefined });
        const hManual = makeHealthHarness([manualSlot]);
        reportAuthFailureInPool(hManual.ctx, kManual, "OIDC invalid_grant");
        assert.equal(manualSlot.enabled, false);
        assert.equal(manualSlot.autoDisabledKind, undefined, "manual-disabled slot must NEVER gain autoDisabledKind");
        assert.equal(manualSlot.authErrors, 1);
        assert.equal(manualSlot.authFailureCategory, "token_revoked");
        assert.equal(manualSlot.authPermanentlyRevoked, true);

        // 3) Permanent revocation bypasses soft-cooldown and immediately auto-disables
        const kRevoked = makeOAuthKey({ clientId: "cid-auth-revoked" });
        const revokedSlot = makeSlot(kRevoked);
        const hRevoked = makeHealthHarness([revokedSlot]);
        reportAuthFailureInPool(hRevoked.ctx, kRevoked, "OIDC 400 invalid_grant", { softCooldownFirst: true });
        assert.equal(revokedSlot.enabled, false);
        assert.equal(revokedSlot.autoDisabledKind, "auth");
        assert.equal(revokedSlot.authFailureCategory, "token_revoked");
        assert.equal(revokedSlot.authPermanentlyRevoked, true);

        // 4) Account suspension bypasses soft-cooldown and marks account_suspended
        const kSusp = makeOAuthKey({ clientId: "cid-auth-susp" });
        const suspSlot = makeSlot(kSusp);
        const hSusp = makeHealthHarness([suspSlot]);
        reportAuthFailureInPool(
          hSusp.ctx,
          kSusp,
          "403 User: anonymous is not authorized to perform: sso-oauth:CreateToken",
          { softCooldownFirst: true },
        );
        assert.equal(suspSlot.enabled, false);
        assert.equal(suspSlot.autoDisabledKind, "auth");
        assert.equal(suspSlot.authFailureCategory, "account_suspended");
        assert.equal(suspSlot.authPermanentlyRevoked, true);
        assert.match(suspSlot.autoDisabledReason ?? "", /account suspended/i);
      } finally {
        console.warn = origWarn;
      }
    });

    it("updateSlotQuotaCacheInPool enforces 5m runtime trip grace, on-demand bypass, 5h vs monthly reset timestamps, wasAuthDisabled authErrors reset, and masked email healing", () => {
      const k1 = makeOAuthKey({ clientId: "cid-qcache-1" });
      const slot = makeSlot(k1, {
        label: "a***e@example.com",
        enabled: false,
        autoDisabledKind: "quota",
        autoDisabledReason: "Auto-disabled: quota exhausted",
        autoPoolExhausted: true,
        apiPoolExhausted: true,
        lastRuntimeQuotaTripAt: Date.now() - 30_000, // within 5m grace
        authErrors: 4,
      });
      const h = makeHealthHarness([slot]);

      // 1) Within 5m grace: stale >0% summary must NOT re-enable, but refines autoResetAtMs from resumeInMinutes & heals masked label
      const beforeGrace = Date.now();
      updateSlotQuotaCacheInPool(
        h.ctx,
        k1,
        { apiKeyName: "oauth", userEmail: "alice@example.com", displayName: "Alice", region: "us-west-2", createdAt: "2026-01-01T00:00:00.000Z" },
        makeQuota({ sessionRem: 55, apiRem: 60, resumeInMinutes: 45 }),
      );
      assert.equal(slot.enabled, false, "must stay disabled within 5m runtime trip grace");
      assert.equal(slot.autoPoolExhausted, true);
      assert.ok((slot.autoResetAtMs ?? 0) >= beforeGrace + 44 * 60_000);
      assert.equal(slot.label, "alice@example.com", "masked email label must heal from identity");
      assert.equal(slot.region, "us-west-2");
      assert.equal(h.ctx.savedIdentities[slot.slotId]?.userEmail, "alice@example.com");

      // 2) Outside 5m grace: healthy quota recovers quota-disabled slot while preserving pre-existing authErrors
      slot.lastRuntimeQuotaTripAt = Date.now() - 6 * 60_000;
      updateSlotQuotaCacheInPool(h.ctx, k1, undefined, makeQuota({ sessionRem: 80, apiRem: 70 }));
      assert.equal(slot.enabled, true);
      assert.equal(slot.autoDisabledKind, undefined);
      assert.equal(slot.authErrors, 4, "quota recovery must NOT clear authErrors");
      assert.equal(h.notified.length, 1);

      // 3) Auth-disabled recovery resets authErrors to 0 (wasAuthDisabled === true)
      slot.enabled = false;
      slot.autoDisabledKind = "auth";
      slot.authErrors = 3;
      updateSlotQuotaCacheInPool(h.ctx, k1, undefined, makeQuota({ sessionRem: 70, apiRem: 70 }));
      assert.equal(slot.enabled, true);
      assert.equal(slot.authErrors, 0, "auth recovery must reset authErrors");

      // 4) Only 5h session burst 0% (monthly >0%) schedules autoResetAtMs from resumeInMinutes, NOT billingCycleEnd
      const billingEndIso = "2027-02-01T00:00:00.000Z";
      const before5h = Date.now();
      updateSlotQuotaCacheInPool(
        h.ctx,
        k1,
        undefined,
        makeQuota({ sessionRem: 0, apiRem: 50, resumeInMinutes: 90, billingCycleEnd: billingEndIso }),
      );
      assert.equal(slot.enabled, false);
      assert.equal(slot.autoDisabledKind, "quota");
      assert.match(slot.autoDisabledReason ?? "", /Session burst pool/);
      assert.ok((slot.autoResetAtMs ?? 0) >= before5h + 89 * 60_000 && (slot.autoResetAtMs ?? 0) < Date.parse(billingEndIso));

      // 5) Monthly 10h pool 0% schedules autoResetAtMs from billingCycleEnd
      slot.enabled = true;
      slot.autoDisabledKind = undefined;
      updateSlotQuotaCacheInPool(
        h.ctx,
        k1,
        undefined,
        makeQuota({ sessionRem: 0, apiRem: 0, resumeInMinutes: 90, billingCycleEnd: billingEndIso }),
      );
      assert.equal(slot.enabled, false);
      assert.match(slot.autoDisabledReason ?? "", /Monthly 10h pool/);
      assert.equal(slot.autoResetAtMs, Date.parse(billingEndIso));

      // 6) On-demand spend bypass: 0% pool does NOT auto-disable when onDemandSpend.enabled === true
      const kOd = makeOAuthKey({ clientId: "cid-qcache-od" });
      const odSlot = makeSlot(kOd);
      const hOd = makeHealthHarness([odSlot]);
      updateSlotQuotaCacheInPool(
        hOd.ctx,
        kOd,
        undefined,
        makeQuota({ sessionRem: 0, apiRem: 0, onDemandEnabled: true }),
      );
      assert.equal(odSlot.enabled, true, "onDemandSpend.enabled must prevent auto-disable at 0%");
      assert.equal(odSlot.autoPoolExhausted, true);
      assert.equal(odSlot.apiPoolExhausted, true);
    });

    it("reviveCycleResetAccountsInPool revives expired slots, clears 0% quota, swallows persist errors, and wakes maxInflightPerSlot waiters", () => {
      const origWarn = console.warn;
      let warnCount = 0;
      console.warn = () => {
        warnCount += 1;
      };
      try {
        const now = Date.now();
        const expiredQuotaSlot = makeSlot(makeOAuthKey({ clientId: "cid-rev-1" }), {
          enabled: false,
          autoDisabledKind: "quota",
          autoDisabledReason: "Auto-disabled: Session burst pool reached 0%",
          autoResetAtMs: now - 1_000,
          autoPoolExhausted: true,
          quota: makeQuota({ sessionRem: 0, apiRem: 50 }),
        });
        const expiredEnabledExhausted = makeSlot(makeOAuthKey({ clientId: "cid-rev-2" }), {
          enabled: true,
          apiPoolExhausted: true,
          autoResetAtMs: now - 500,
          quota: makeQuota({ sessionRem: 40, apiRem: 0 }),
        });
        const futureQuotaSlot = makeSlot(makeOAuthKey({ clientId: "cid-rev-3" }), {
          enabled: false,
          autoDisabledKind: "quota",
          autoResetAtMs: now + 60_000,
        });
        const authDisabledSlot = makeSlot(makeOAuthKey({ clientId: "cid-rev-4" }), {
          enabled: false,
          autoDisabledKind: "auth",
          autoResetAtMs: now - 1_000,
        });

        const h = makeHealthHarness([expiredQuotaSlot, expiredEnabledExhausted, futureQuotaSlot, authDisabledSlot], {
          maxInflightPerSlot: 4,
          persistImpl: () => {
            throw new Error("EROFS: read-only file system");
          },
        });

        assert.doesNotThrow(() => reviveCycleResetAccountsInPool(h.ctx));
        assert.equal(warnCount, 1);

        assert.equal(expiredQuotaSlot.enabled, true);
        assert.equal(expiredQuotaSlot.autoDisabledKind, undefined);
        assert.equal(expiredQuotaSlot.autoPoolExhausted, false);
        assert.equal(expiredQuotaSlot.quota, undefined, "stale 0% quota must be cleared on revival");

        assert.equal(expiredEnabledExhausted.enabled, true);
        assert.equal(expiredEnabledExhausted.apiPoolExhausted, false);
        assert.equal(expiredEnabledExhausted.quota, undefined);

        assert.equal(futureQuotaSlot.enabled, false);
        assert.equal(authDisabledSlot.enabled, false);

        assert.deepEqual(h.notified, [
          { slotId: expiredQuotaSlot.slotId, maxWake: 4 },
          { slotId: expiredEnabledExhausted.slotId, maxWake: 4 },
        ]);
      } finally {
        console.warn = origWarn;
      }
    });

    it("getRecoveryProbeKeys filters quota & rescuable auth slots accurately, and recheckSlotInPool resolves aliases & rejects unknown slots", () => {
      const kQuota = makeOAuthKey({ clientId: "cid-probe-quota" });
      const kAuthRescuable = makeOAuthKey({ clientId: "cid-probe-auth-ok" });
      const kAuthRevoked = makeOAuthKey({ clientId: "cid-probe-auth-rev" });
      const kAuthWeb = makeWebKey("888888888888");
      const kManual = makeOAuthKey({ clientId: "cid-probe-manual" });

      const sQuota = makeSlot(kQuota, { enabled: false, autoDisabledKind: "quota", authErrors: 2 });
      const sAuthRescuable = makeSlot(kAuthRescuable, {
        enabled: false,
        autoDisabledKind: "auth",
        authErrors: 5,
        authPermanentlyRevoked: false,
      });
      const sAuthRevoked = makeSlot(kAuthRevoked, {
        enabled: false,
        autoDisabledKind: "auth",
        authPermanentlyRevoked: true,
      });
      const sAuthWeb = makeSlot(kAuthWeb, { enabled: false, autoDisabledKind: "auth" });
      const sManual = makeSlot(kManual, { enabled: false });

      const all = [sQuota, sAuthRescuable, sAuthRevoked, sAuthWeb, sManual];
      assert.deepEqual(getRecoveryProbeKeys(all), [kQuota]);
      assert.deepEqual(getRecoveryProbeKeys(all, { includeRescuableAuth: true }), [kQuota, kAuthRescuable]);

      const aliases = new Map<string, string>([["legacy-alias-id", sAuthRescuable.slotId]]);
      const h = makeHealthHarness(all, { slotIdAliases: aliases });

      // Rechecking via alias re-enables auth slot & resets authErrors
      recheckSlotInPool(h.ctx, "legacy-alias-id");
      assert.equal(sAuthRescuable.enabled, true);
      assert.equal(sAuthRescuable.autoDisabledKind, undefined);
      assert.equal(sAuthRescuable.authErrors, 0);
      assert.equal(h.persisted.length, 1);
      assert.equal(h.notified.length, 1);

      // Rechecking quota slot preserves authErrors
      recheckSlotInPool(h.ctx, sQuota.slotId);
      assert.equal(sQuota.enabled, true);
      assert.equal(sQuota.authErrors, 2);

      // Rechecking manually disabled slot is a safe no-op
      recheckSlotInPool(h.ctx, sManual.slotId);
      assert.equal(sManual.enabled, false);

      // Unknown slot throws 404
      assert.throws(
        () => recheckSlotInPool(h.ctx, "nonexistent-slot"),
        (err: unknown) => err instanceof GatewayError && err.status === 404 && err.code === "not_found",
      );
    });
  });

  describe("slot-selector.ts", () => {
    it("isSlotPoolExhausted, isSlotEligibleForPool, and computeSoonestAutoResetSec evaluate eligibility and reset windows accurately", () => {
      const now = 1_700_000_000_000;
      const healthy = makeSlot("key-elig-1");
      assert.equal(isSlotPoolExhausted(healthy, "auto"), false);
      assert.equal(isSlotEligibleForPool(healthy, "auto", now), true);

      const exhaustedAuto = makeSlot("key-elig-2", { autoPoolExhausted: true });
      assert.equal(isSlotPoolExhausted(exhaustedAuto, "auto"), true);
      assert.equal(isSlotPoolExhausted(exhaustedAuto, "api"), false);
      assert.equal(isSlotEligibleForPool(exhaustedAuto, "auto", now), false);
      assert.equal(isSlotEligibleForPool(exhaustedAuto, "api", now), true);

      // On-demand spend bypasses pool exhaustion
      const exhaustedWithOnDemand = makeSlot("key-elig-3", {
        autoPoolExhausted: true,
        apiPoolExhausted: true,
        quota: makeQuota({ sessionRem: 0, apiRem: 0, onDemandEnabled: true }),
      });
      assert.equal(isSlotPoolExhausted(exhaustedWithOnDemand, "auto"), false);
      assert.equal(isSlotEligibleForPool(exhaustedWithOnDemand, "api", now), true);

      // Disabled or cooling down is ineligible
      assert.equal(isSlotEligibleForPool(makeSlot("key-elig-4", { enabled: false }), "auto", now), false);
      assert.equal(isSlotEligibleForPool(makeSlot("key-elig-5", { cooldownUntil: now + 1000 }), "auto", now), false);

      // computeSoonestAutoResetSec picks nearest future timestamp, clamps [5, 3600], supports subset
      const sPast = makeSlot("key-rst-1", { autoResetAtMs: now - 5_000 });
      const sSoon = makeSlot("key-rst-2", { autoResetAtMs: now + 2_000 }); // clamps up to 5s
      const sMid = makeSlot("key-rst-3", { autoResetAtMs: now + 120_000 });
      const sFar = makeSlot("key-rst-4", { autoResetAtMs: now + 10_000_000 }); // clamps down to 3600s

      assert.equal(computeSoonestAutoResetSec([sPast], now), undefined);
      assert.equal(computeSoonestAutoResetSec([sPast, sSoon, sMid, sFar], now), 5);
      assert.equal(computeSoonestAutoResetSec([sPast, sSoon, sMid, sFar], now, [sMid, sFar]), 120);
      assert.equal(computeSoonestAutoResetSec([sFar], now), 3600);
    });

    it("pickBestCandidate enforces quota-aware tiers/endangered protection/standby cap <=16, round-robin rotation, and least-busy lowest inflight", () => {
      // 1) quota-aware: protects endangered (<15%) ahead of activeInflight
      const sEndangered = makeSlot("qa-1", { activeInflight: 0, quota: makeQuota({ sessionRem: 5, apiRem: 80 }) });
      const sSafeLoaded = makeSlot("qa-2", { activeInflight: 2, quota: makeQuota({ sessionRem: 30, apiRem: 60 }) });
      const hQa1 = makeSelectorHarness([sEndangered, sSafeLoaded], { routing: { lbStrategy: "quota-aware" } });
      assert.equal(pickBestCandidate(hQa1.ctx, [sEndangered, sSafeLoaded], "auto"), sSafeLoaded);

      // 2) quota-aware: among safe (>=15%), spreads lowest activeInflight ahead of >=40% tier
      const sTopLoaded = makeSlot("qa-3", { activeInflight: 1, quota: makeQuota({ sessionRem: 90, apiRem: 90 }) });
      const sMidIdle = makeSlot("qa-4", { activeInflight: 0, quota: makeQuota({ sessionRem: 25, apiRem: 25 }) });
      const hQa2 = makeSelectorHarness([sTopLoaded, sMidIdle], { routing: { lbStrategy: "quota-aware" } });
      assert.equal(pickBestCandidate(hQa2.ctx, [sTopLoaded, sMidIdle], "auto"), sMidIdle);

      // 3) quota-aware: tied inflight prefers >=40% tier over 15-39%
      sTopLoaded.activeInflight = 0;
      assert.equal(pickBestCandidate(hQa2.ctx, [sMidIdle, sTopLoaded], "auto"), sTopLoaded);

      // 4) quota-aware: prefers included quota over exhausted on-demand slot
      const sOnDemandZero = makeSlot("qa-od", {
        activeInflight: 0,
        autoPoolExhausted: true,
        quota: makeQuota({ sessionRem: 0, apiRem: 0, onDemandEnabled: true }),
      });
      const sIncluded = makeSlot("qa-inc", { activeInflight: 2, quota: makeQuota({ sessionRem: 50, apiRem: 50 }) });
      const hQaOd = makeSelectorHarness([sOnDemandZero, sIncluded], { routing: { lbStrategy: "quota-aware" } });
      assert.equal(pickBestCandidate(hQaOd.ctx, [sOnDemandZero, sIncluded], "auto"), sIncluded);

      // 5) quota-aware standby tiebreak: active when <=16 candidates, disabled when >16 (17 candidates)
      const warmSlot = makeSlot("qa-warm-b", { quota: makeQuota({ sessionRem: 80, apiRem: 80 }) });
      const coldSlot = makeSlot("qa-cold-a", { quota: makeQuota({ sessionRem: 80, apiRem: 80 }) });
      const hWarmSmall = makeSelectorHarness([coldSlot, warmSlot], {
        routing: { lbStrategy: "quota-aware" },
        standbySlotIds: new Set([warmSlot.slotId]),
      });
      assert.equal(pickBestCandidate(hWarmSmall.ctx, [coldSlot, warmSlot], "auto"), warmSlot);

      const seventeen = Array.from({ length: 17 }, (_, i) =>
        makeSlot(`qa-big-${i}`, { quota: makeQuota({ sessionRem: 80, apiRem: 80 }) }),
      );
      const hWarmLarge = makeSelectorHarness(seventeen, {
        routing: { lbStrategy: "quota-aware" },
        standbySlotIds: new Set([seventeen[16]!.slotId]),
      });
      assert.equal(
        pickBestCandidate(hWarmLarge.ctx, seventeen, "auto"),
        seventeen[0],
        "standby tiebreaker must be disabled when candidate count > 16",
      );

      // 6) round-robin ignores standby probe & inflight and rotates evenly via nextRoundRobinSlot
      const rrSlots = [
        makeSlot("rr-0", { activeInflight: 3 }),
        makeSlot("rr-1", { activeInflight: 0 }),
        makeSlot("rr-2", { activeInflight: 0 }),
      ];
      let standbyProbeCalled = false;
      const hRr = makeSelectorHarness(rrSlots, {
        routing: { lbStrategy: "round-robin" },
        standbyProbe: () => {
          standbyProbeCalled = true;
          return true;
        },
      });
      assert.equal(pickBestCandidate(hRr.ctx, rrSlots, "auto"), rrSlots[0]);
      assert.equal(pickBestCandidate(hRr.ctx, rrSlots, "auto"), rrSlots[1]);
      assert.equal(pickBestCandidate(hRr.ctx, rrSlots, "auto"), rrSlots[2]);
      assert.equal(pickBestCandidate(hRr.ctx, rrSlots, "auto"), rrSlots[0]);
      assert.equal(standbyProbeCalled, false, "round-robin must ignore standby probe");
      assert.equal(nextRoundRobinSlot(rrSlots, new Map(), [rrSlots[1]!, rrSlots[2]!], "g1"), rrSlots[1]);

      // 7) least-busy picks lowest activeInflight regardless of quota tier
      const lbHighQuotaBusy = makeSlot("lb-1", { activeInflight: 2, quota: makeQuota({ sessionRem: 95, apiRem: 95 }) });
      const lbLowQuotaIdle = makeSlot("lb-2", { activeInflight: 0, quota: makeQuota({ sessionRem: 5, apiRem: 5 }) });
      const hLb = makeSelectorHarness([lbHighQuotaBusy, lbLowQuotaIdle], { routing: { lbStrategy: "least-busy" } });
      assert.equal(pickBestCandidate(hLb.ctx, [lbHighQuotaBusy, lbLowQuotaIdle], "auto"), lbLowQuotaIdle);
    });

    it("peekKeyForCatalogInPool enforces accountGroup isolation and throws 503 when empty", () => {
      const sGroupA = makeSlot("cat-a", { group: "alpha", enabled: true });
      const sDisabledB = makeSlot("cat-b", { group: "beta", enabled: false });
      const h = makeSelectorHarness([sGroupA, sDisabledB]);

      assert.equal(peekKeyForCatalogInPool(h.ctx), "cat-a");
      assert.equal(peekKeyForCatalogInPool(h.ctx, "alpha"), "cat-a");
      assert.equal(h.getReviveCalls(), 2);

      assert.throws(
        () => peekKeyForCatalogInPool(h.ctx, "beta"),
        (err: unknown) => err instanceof GatewayError && err.status === 503 && err.code === "group_no_enabled_keys",
      );

      sGroupA.enabled = false;
      assert.throws(
        () => peekKeyForCatalogInPool(h.ctx),
        (err: unknown) => err instanceof GatewayError && err.status === 503 && err.code === "no_enabled_keys",
      );
    });

    it("pickFromPool handles sticky affinity hits, elastic borrow on busy/connLimit, strict accountGroup isolation, and excludeKeys", () => {
      const sA1 = makeSlot("pick-a1", { group: "alpha" });
      const sA2 = makeSlot("pick-a2", { group: "alpha" });
      const sB1 = makeSlot("pick-b1", { group: "beta" });
      const h = makeSelectorHarness([sA1, sA2, sB1], { maxInflightPerSlot: 2 });

      // 1) Initial lease binds affinity to sA1; second turn hits sticky affinity
      const l1 = pickFromPool(h.ctx, "quick-balanced", undefined, "conv-sticky", "alpha");
      assert.equal(l1.slotId, sA1.slotId);
      assert.equal(l1.viaAffinity, false);
      const l2 = pickFromPool(h.ctx, "quick-balanced", undefined, "conv-sticky", "alpha");
      assert.equal(l2.slotId, sA1.slotId);
      assert.equal(l2.viaAffinity, true);

      // 2) sA1 is now at maxInflightPerSlot (2) -> elastic borrow picks spare sA2 in same group
      const l3 = pickFromPool(h.ctx, "quick-balanced", undefined, "conv-sticky", "alpha");
      assert.equal(l3.slotId, sA2.slotId);
      assert.equal(l3.viaAffinity, false);
      // Same-conversation burst is counted per (conversation, slot) for the affinity_borrow evidence log.
      assert.equal(h.ctx.affinityTable.conversationInflightOn("conv-sticky", sA1.rawKey), 2);
      assert.equal(h.ctx.affinityTable.conversationInflightOn("conv-sticky", sA2.rawKey), 1);
      l1.release();
      l2.release();
      l3.release();
      l3.release();
      assert.equal(h.ctx.affinityTable.conversationInflightOn("conv-sticky", sA1.rawKey), 0);
      assert.equal(h.ctx.affinityTable.conversationInflightOn("conv-sticky", sA2.rawKey), 0);

      // 2b) sA1 saturated by OTHER conversations -> borrow AND rebind so the next turn stays incremental on sA2
      h.ctx.affinityTable.bind({
        conversationKey: "conv-foreign-load",
        rawKey: sA1.rawKey,
        slotId: sA1.slotId,
        maskedKey: sA1.maskedKey,
        ttlMs: 60_000,
      });
      const f1 = h.ctx.leaseSpecificKey(sA1.rawKey, false);
      const f2 = h.ctx.leaseSpecificKey(sA1.rawKey, false);
      const moved = pickFromPool(h.ctx, "quick-balanced", undefined, "conv-foreign-load", "alpha");
      assert.equal(moved.slotId, sA2.slotId);
      assert.equal(h.ctx.affinityTable.lookup("conv-foreign-load", 60_000), sA2.rawKey);
      moved.release();
      f1.release();
      f2.release();

      // 3) Brief connLimit backoff on sticky slot borrows spare WITHOUT evicting affinity
      h.ctx.affinityTable.bind({
        conversationKey: "conv-conn-borrow",
        rawKey: sA1.rawKey,
        slotId: sA1.slotId,
        maskedKey: sA1.maskedKey,
        ttlMs: 60_000,
      });
      sA1.cooldownUntil = Date.now() + 2_000;
      sA1.connLimitCooldownUntil = sA1.cooldownUntil;
      const borrowed = pickFromPool(h.ctx, "quick-balanced", undefined, "conv-conn-borrow", "alpha");
      assert.equal(borrowed.slotId, sA2.slotId);
      borrowed.release();
      sA1.cooldownUntil = 0;
      sA1.connLimitCooldownUntil = 0;

      // 4) Strict accountGroup isolation: zero cross-group fallback even when beta has healthy sB1
      const excludedAlpha = new Set<string>([sA1.rawKey, sA2.rawKey]);
      assert.throws(
        () => pickFromPool(h.ctx, "quick-balanced", excludedAlpha, undefined, "alpha"),
        (err: unknown) => err instanceof GatewayError && err.status === 503 && err.code === "group_no_enabled_keys",
      );

      // 5) excludeKeys skips excluded slot and picks remaining slot in group
      const nonExcluded = pickFromPool(h.ctx, "quick-balanced", new Set([sA1.rawKey]), undefined, "alpha");
      assert.equal(nonExcluded.slotId, sA2.slotId);
      nonExcluded.release();

      // 6) Sticky slot moved out of requiredGroup breaks affinity cleanly and never crosses groups
      h.ctx.affinityTable.bind({
        conversationKey: "conv-moved",
        rawKey: sB1.rawKey,
        slotId: sB1.slotId,
        maskedKey: sB1.maskedKey,
        ttlMs: 60_000,
      });
      const movedLease = pickFromPool(h.ctx, "quick-balanced", undefined, "conv-moved", "alpha");
      assert.notEqual(movedLease.slotId, sB1.slotId);
      assert.equal(movedLease.group, "alpha");
      movedLease.release();
    });

    it("notifySlotWaitersAvailable, wakeDepletedPoolWaiters, and leaseKeyWithWaitInPool wake queued waiters on release, handle onGroupRenamed, and abort cleanly on AbortSignal", async () => {
      // 1) Direct notifySlotWaitersAvailable & wakeDepletedPoolWaiters
      const slotA = makeSlot("wait-a", { group: "alpha" });
      const woken: string[] = [];
      const waiters: SlotWaiterEntry[] = [
        {
          wake: () => woken.push("beta-waiter"),
          canUse: (s) => s?.group === "beta",
          hasRemainingCandidate: () => false,
          getRequiredGroup: () => "beta",
          onGroupRenamed: () => {},
        },
        {
          wake: () => woken.push("alpha-waiter-1"),
          canUse: (s) => s?.group === "alpha",
          hasRemainingCandidate: () => true,
          getRequiredGroup: () => "alpha",
          onGroupRenamed: () => {},
        },
        {
          wake: () => woken.push("alpha-waiter-2"),
          canUse: (s) => s?.group === "alpha",
          hasRemainingCandidate: () => true,
          getRequiredGroup: () => "alpha",
          onGroupRenamed: () => {},
        },
      ];
      notifySlotWaitersAvailable(waiters, slotA, 1);
      assert.deepEqual(woken, ["alpha-waiter-1"]);
      assert.equal(waiters.length, 2);

      wakeDepletedPoolWaiters(waiters);
      assert.deepEqual(woken, ["alpha-waiter-1", "beta-waiter"]);
      assert.equal(waiters.length, 1);

      // 2) leaseKeyWithWaitInPool queues while saturated and wakes immediately on release + honors onGroupRenamed
      const s1 = makeSlot("lease-wait-1", { group: "team-old" });
      const h = makeSelectorHarness([s1], { maxInflightPerSlot: 1 });
      const firstLease = await leaseKeyWithWaitInPool(h.ctx, "quick-balanced", undefined, undefined, {
        accountGroup: "team-old",
      });
      assert.equal(s1.activeInflight, 1);

      const waitingPromise = leaseKeyWithWaitInPool(h.ctx, "quick-balanced", undefined, undefined, {
        maxWaitMs: 500,
        accountGroup: "team-old",
      });

      // Waiter is synchronously registered before the next microtask
      assert.equal(h.ctx.slotWaiters.length, 1);
      assert.equal(h.ctx.slotWaiters[0]!.getRequiredGroup(), "team-old");

      // Rename group mid-wait and release slot -> waiter follows new group name and leases s1 immediately
      s1.group = "team-new";
      for (const w of h.ctx.slotWaiters) {
        w.onGroupRenamed("team-old", "team-new");
      }
      firstLease.release();

      const secondLease = await waitingPromise;
      assert.equal(secondLease.slotId, s1.slotId);
      assert.equal(secondLease.group, "team-new");

      // 3) AbortSignal mid-wait aborts cleanly with 499 client_aborted and removes waiter entry
      const ac = new AbortController();
      const abortingPromise = leaseKeyWithWaitInPool(h.ctx, "quick-balanced", undefined, undefined, {
        maxWaitMs: 500,
        signal: ac.signal,
        accountGroup: "team-new",
      });
      assert.equal(h.ctx.slotWaiters.length, 1);
      ac.abort();
      await assert.rejects(
        abortingPromise,
        (err: unknown) => err instanceof GatewayError && err.status === 499 && err.code === "client_aborted",
      );
      assert.equal(h.ctx.slotWaiters.length, 0);

      // 4) Already-aborted signal rejects immediately
      const preAborted = new AbortController();
      preAborted.abort();
      await assert.rejects(
        leaseKeyWithWaitInPool(h.ctx, "quick-balanced", undefined, undefined, {
          signal: preAborted.signal,
          accountGroup: "team-new",
        }),
        (err: unknown) => err instanceof GatewayError && err.status === 499 && err.code === "client_aborted",
      );

      secondLease.release();

      // 5) Fast-fail 429 rate_limit_exceeded when all usable slots are cooling beyond maxWaitMs
      s1.cooldownUntil = Date.now() + 10_000;
      await assert.rejects(
        leaseKeyWithWaitInPool(h.ctx, "quick-balanced", undefined, undefined, {
          maxWaitMs: 100,
          accountGroup: "team-new",
        }),
        (err: unknown) => err instanceof GatewayError && err.status === 429 && err.code === "rate_limit_exceeded",
      );
      s1.cooldownUntil = 0;

      // 6) Pool depleted mid-wait wakes queued waiter immediately via wakeDepletedPoolWaiters and throws 503
      const holdLease = await leaseKeyWithWaitInPool(h.ctx, "quick-balanced", undefined, undefined, {
        accountGroup: "team-new",
      });
      const depletedWait = leaseKeyWithWaitInPool(h.ctx, "quick-balanced", undefined, undefined, {
        maxWaitMs: 500,
        accountGroup: "team-new",
      });
      assert.equal(h.ctx.slotWaiters.length, 1);
      s1.enabled = false;
      wakeDepletedPoolWaiters(h.ctx.slotWaiters);
      await assert.rejects(
        depletedWait,
        (err: unknown) => err instanceof GatewayError && err.status === 503 && err.code === "group_no_enabled_keys",
      );
      holdLease.release();
    });
  });

  describe("UpstreamKeyPool disk persistence", () => {
    it("P1-7 #3 removeKey purges removed slot identity from account-identities.json on disk while preserving sibling slots", () => {
      const tmpDir = mkdtempSync(path.join(os.tmpdir(), "aq2a-remove-identity-"));
      const cidRemove = "cid-remove-disk-1";
      const cidKeep = "cid-remove-disk-2";
      let pool: UpstreamKeyPool | undefined;
      try {
        pool = new UpstreamKeyPool(makeBaseConfig({ dataDir: tmpDir }));
        const keyToRemove = makeOAuthKey({ clientId: cidRemove });
        const keyToKeep = makeOAuthKey({ clientId: cidKeep });

        const slotRemove = pool.addKey(keyToRemove, true, "Slot To Remove");
        const slotKeep = pool.addKey(keyToKeep, true, "Slot To Keep");

        pool.updateSlotQuotaCache(
          keyToRemove,
          {
            apiKeyName: "oauth",
            userEmail: "purge.target@example.org",
            displayName: "Purge Target",
            createdAt: "2026-01-01T00:00:00.000Z",
          },
          makeQuota(),
        );
        pool.updateSlotQuotaCache(
          keyToKeep,
          {
            apiKeyName: "oauth",
            userEmail: "keep.peer@example.org",
            displayName: "Keep Peer",
            createdAt: "2026-01-01T00:00:00.000Z",
          },
          makeQuota(),
        );

        const identitiesPath = path.join(tmpDir, "account-identities.json");
        const beforeRaw = readFileSync(identitiesPath, "utf8");
        assert.equal(beforeRaw.includes(slotRemove.slotId), true);
        assert.equal(beforeRaw.includes("purge.target@example.org"), true);
        const beforeJson = JSON.parse(beforeRaw) as Record<string, SavedIdentityEntry>;
        assert.equal(beforeJson[slotRemove.slotId]?.userEmail, "purge.target@example.org");
        assert.equal(beforeJson[slotKeep.slotId]?.userEmail, "keep.peer@example.org");

        pool.removeKey(slotRemove.slotId);

        const afterRaw = readFileSync(identitiesPath, "utf8");
        assert.equal(afterRaw.includes(slotRemove.slotId), false, "removed slotId must be purged from disk");
        assert.equal(
          afterRaw.includes("purge.target@example.org"),
          false,
          "removed slot email must be purged from account-identities.json",
        );
        const afterJson = JSON.parse(afterRaw) as Record<string, SavedIdentityEntry>;
        assert.equal(afterJson[slotRemove.slotId], undefined);
        assert.equal(afterJson[slotKeep.slotId]?.userEmail, "keep.peer@example.org");
      } finally {
        pool?.dispose();
        evictOAuthTokenCache(cidRemove);
        evictOAuthTokenCache(cidKeep);
        rmSync(tmpDir, { recursive: true, force: true });
      }
    });

    it("P1-New-4 persists chatAgentAutoManaged across restart and flips to false on manual chatAgentId override", () => {
      const tmpDir = mkdtempSync(path.join(os.tmpdir(), "aq2a-auto-agent-flag-"));
      const cid = `cid-auto-flag-${Date.now()}`;
      let pool1: UpstreamKeyPool | undefined;
      let pool2: UpstreamKeyPool | undefined;
      let pool3: UpstreamKeyPool | undefined;
      try {
        const key = makeOAuthKey({ clientId: cid, accountId: "555566667777", email: "autoflag@example.org" });
        const mkCfg = () => ({
          quickTokens: [key],
          disabledQuickTokens: [],
          keyLabels: {},
          keyProxies: {},
          keyAddedAt: {},
          keyAutoDisabled: {},
          keyCooldownMs: 30_000,
          lbStrategy: "quota-aware" as const,
          sessionAffinityEnabled: true,
          sessionAffinityTtlMs: 3_600_000,
          autoDisableExhaustedKeys: true,
          incognitoMode: true,
          dataDir: tmpDir,
        });

        pool1 = new UpstreamKeyPool(mkCfg());
        const slotId = pool1.statusSnapshot()[0]!.slotId;
        pool1.updateSlotMeta(slotId, { chatAgentId: "auto-coding-agent-1", chatAgentAutoManaged: true });
        pool1.dispose();
        pool1 = undefined;

        // Reload from pool-state.json: chatAgentAutoManaged === true survives restart
        pool2 = new UpstreamKeyPool(mkCfg());
        const reloaded1 = pool2.statusSnapshot()[0]!;
        assert.equal(reloaded1.chatAgentId, "auto-coding-agent-1");
        assert.equal(reloaded1.chatAgentAutoManaged, true);
        const lease1 = pool2.leaseKey("quick-smart");
        assert.equal(lease1.chatAgentAutoManaged, true);
        lease1.release();

        // Explicit manual PATCH of chatAgentId flips chatAgentAutoManaged to false
        pool2.updateSlotMeta(slotId, { chatAgentId: "explicit-custom-agent-2" });
        pool2.dispose();
        pool2 = undefined;

        pool3 = new UpstreamKeyPool(mkCfg());
        const reloaded2 = pool3.statusSnapshot()[0]!;
        assert.equal(reloaded2.chatAgentId, "explicit-custom-agent-2");
        assert.equal(reloaded2.chatAgentAutoManaged, false);
        const lease2 = pool3.leaseKey("quick-smart");
        assert.equal(lease2.chatAgentAutoManaged, false);
        lease2.release();
      } finally {
        pool1?.dispose();
        pool2?.dispose();
        pool3?.dispose();
        evictOAuthTokenCache(cid);
        rmSync(tmpDir, { recursive: true, force: true });
      }
    });

    it("seals P1-6 synthetic aws:<id> email filtering, P0-2 dual-slot invalidation on manual renewal, and P0-5 immediate refresh-token disk flush", () => {
      const tmpDir = mkdtempSync(path.join(os.tmpdir(), "aq2a-seal-p02-p05-p16-"));
      const cid = `cid-seal-${Date.now()}`;
      let pool: UpstreamKeyPool | undefined;
      try {
        const oauthKey = makeOAuthKey({
          clientId: cid,
          refreshToken: "rt-initial-flush-1",
          accountId: "444455556666",
          email: "real.oauth@example.org",
        });
        const oldWebKey = makeWebKey("777788889999", "tok_old_web", "mbtc-old-web");
        const newWebKey = makeWebKey("777788889999", "tok_new_web", "mbtc-new-web");
        pool = new UpstreamKeyPool({
          quickTokens: [oauthKey, oldWebKey],
          disabledQuickTokens: [],
          keyLabels: {},
          keyProxies: {},
          keyAddedAt: {},
          keyAutoDisabled: {},
          keyCooldownMs: 30_000,
          lbStrategy: "quota-aware",
          sessionAffinityEnabled: true,
          sessionAffinityTtlMs: 3_600_000,
          autoDisableExhaustedKeys: true,
          incognitoMode: true,
          dataDir: tmpDir,
        });

        // P1-6: synthetic userEmail "aws:<id> (<region>)" MUST NOT overwrite a verified real email AND MUST NOT be returned on bare slots
        const oauthSlot = pool.statusSnapshot().find((s) => s.authType === "oauth")!;
        pool.updateSlotQuotaCache(
          oauthKey,
          {
            apiKeyName: "oauth",
            userEmail: "aws:444455556666 (us-east-1)",
            displayName: "Ops User",
            createdAt: "2026-01-01T00:00:00.000Z",
          },
          makeQuota(),
        );
        const preservedOAuthHint = pool.getSlotIdentityHint(oauthSlot.slotId);
        assert.equal(preservedOAuthHint?.email, "real.oauth@example.org", "verified OAuth email must be preserved across synthetic aws:<id> sync");
        assert.equal(preservedOAuthHint?.name, "Ops User");
        const bareWebSlot = pool.statusSnapshot().find((s) => s.authType === "cookie")!;
        pool.updateSlotQuotaCache(
          oldWebKey,
          {
            apiKeyName: "web",
            userEmail: "aws:123456789012 (us-east-1)",
            displayName: "Web Bare",
            createdAt: "2026-01-01T00:00:00.000Z",
          },
          makeQuota(),
        );
        const bareWebHint = pool.getSlotIdentityHint(bareWebSlot.slotId);
        assert.equal(bareWebHint?.email, undefined, "synthetic aws:<id> userEmail must NOT be returned as email hint on bare slot");
        assert.equal(bareWebHint?.name, "Web Bare");

        // P0-5: rotateOAuthRefreshToken immediately flushes new refreshToken to pool-state.json synchronously (no 150ms window)
        const rotated = pool.rotateOAuthRefreshToken(
          cid,
          "rt-rotated-flush-2",
          "at-rotated-flush-2",
          Date.now() + 3_600_000,
        );
        assert.equal(rotated, true);
        const stateJson = JSON.parse(readFileSync(path.join(tmpDir, "pool-state.json"), "utf8")) as {
          activeKeys?: string[];
        };
        const persistedOAuth = (stateJson.activeKeys || [])
          .map((k) => parseOAuthCredential(k))
          .find((c) => c?.clientId === cid);
        assert.equal(
          persistedOAuth?.refreshToken,
          "rt-rotated-flush-2",
          "rotated single-use refreshToken must be durably on disk immediately",
        );

        // P0-2: manual renewal (preserveWarmSessions=false) MUST invalidate BOTH oldSlotId and newSlotId
        const invalidatedIds: string[] = [];
        pool.setOnSlotInvalidated((sid) => invalidatedIds.push(sid));
        const oldWebSlotId = pool.statusSnapshot().find((s) => s.authType === "cookie")!.slotId;
        const renewed = pool.addOrUpdateKey(newWebKey, true);
        assert.equal(renewed.replaced, true);
        assert.equal(
          invalidatedIds.includes(oldWebSlotId),
          true,
          "manual renewal must invalidate oldSlotId",
        );
        assert.equal(
          invalidatedIds.includes(renewed.slot.slotId),
          true,
          "manual renewal must ALSO invalidate newSlotId to prevent cross-account WS parking",
        );

        // Fail-closed on malformed oauth:/web: credentials (never fall through to zombie slots)
        assert.throws(
          () => pool!.addOrUpdateKey("oauth:not-valid-base64-json", true),
          /Malformed `oauth:`/i,
        );
        assert.throws(
          () => pool!.addOrUpdateKey("web:123456789012|bad|no-cookie", true),
          /Malformed `web:`/i,
        );

        // slot-health identity merge: transient synthetic aws:<id> fallback must NEVER clobber verified real email
        const liveOAuthSlot = pool.statusSnapshot().find((s) => s.authType === "oauth")!;
        const liveOAuthKey = pool.allManagedKeys().find((k) => k.slotId === liveOAuthSlot.slotId)!.rawKey;
        pool.updateSlotQuotaCache(
          liveOAuthKey,
          {
            apiKeyName: "oauth",
            userEmail: "verified-owner@corp.example",
            displayName: "Verified Owner",
            createdAt: "2026-01-01T00:00:00.000Z",
          },
          makeQuota(),
        );
        pool.updateSlotQuotaCache(
          liveOAuthKey,
          {
            apiKeyName: "oauth",
            userEmail: "aws:444455556666 (us-east-1)",
            createdAt: "2026-01-02T00:00:00.000Z",
          },
          makeQuota(),
        );
        const preservedHint = pool.getSlotIdentityHint(liveOAuthSlot.slotId);
        assert.equal(preservedHint?.email, "verified-owner@corp.example");
        assert.equal(preservedHint?.name, "Verified Owner");

        // Renewal must clear stale 0% quota cache on direct re-add
        const directKey = "local-outpost";
        const directAdded = pool.addOrUpdateKey(directKey, true);
        pool.updateSlotQuotaCache(directKey, undefined, makeQuota({ sessionRem: 0, apiRem: 0, overallRem: 0 }));
        assert.equal(pool.statusSnapshot().find((s) => s.slotId === directAdded.slot.slotId)?.quota?.sessionPool.remainingPercent, 0);
        pool.addOrUpdateKey(directKey, true);
        assert.equal(pool.statusSnapshot().find((s) => s.slotId === directAdded.slot.slotId)?.quota, undefined);
      } finally {
        pool?.dispose();
        evictOAuthTokenCache(cid);
        rmSync(tmpDir, { recursive: true, force: true });
      }
    });

    it("seals v0.1.34 round-2 concurrency & durability fixes: waiter starvation, standby claim token race, AdminAuth revocation persistence, and CF-Connecting-IP policy gate", async () => {
      // 1. Waiter starvation: full slot with brief cooldown must wake BOTH waiters promptly when cooldown expires
      // Note: release whichever waiter wins the cooldown expiry race first (if a 1ms clock tick gives w2
      // a 79ms timer vs w1's 80ms timer, sequentially awaiting w1 before releasing w2 would AB-BA deadlock).
      const s = makeSlot("k-starve", { slotId: "starve01", activeInflight: 1, cooldownUntil: Date.now() + 80 });
      const h = makeSelectorHarness([s], { maxInflightPerSlot: 1 });
      const t0 = Date.now();
      const w1 = leaseKeyWithWaitInPool(h.ctx, "claude-sonnet-4-5", undefined, undefined, { maxWaitMs: 3_000 }).then(
        (lease) => {
          assert.equal(lease.slotId, "starve01");
          lease.release();
          return lease;
        },
      );
      const w2 = leaseKeyWithWaitInPool(h.ctx, "claude-sonnet-4-5", undefined, undefined, { maxWaitMs: 3_000 }).then(
        (lease) => {
          assert.equal(lease.slotId, "starve01");
          lease.release();
          return lease;
        },
      );
      setTimeout(() => {
        s.activeInflight = 0;
        notifySlotWaitersAvailable(h.ctx.slotWaiters, s, 1);
      }, 20);
      const [lease1, lease2] = await Promise.all([w1, w2]);
      const elapsed = Date.now() - t0;
      assert.equal(lease1.slotId, "starve01");
      assert.equal(lease2.slotId, "starve01");
      assert.ok(elapsed < 1_000, `second waiter must not starve for 15s (elapsed=${elapsed}ms)`);

      // 2. WarmSessionPool tokenized standby dial claim survives cancel -> immediate re-claim without stale release clobbering
      const { WarmSessionPool } = await import("../src/core/warm-session-pool.js");
      const wp = new WarmSessionPool({});
      const tok1 = wp.claimStandbyDial("slot-tok");
      assert.ok(tok1 > 0);
      assert.equal(wp.claimStandbyDial("slot-tok"), 0, "second concurrent claim must be rejected");
      let cancelled1 = false;
      wp.registerStandbyCancel("slot-tok", () => { cancelled1 = true; }, tok1);
      assert.equal(wp.cancelPendingStandbyDial("slot-tok"), true);
      assert.equal(cancelled1, true);
      // Urgent post-invalidation re-claim MUST succeed synchronously even before old async .finally() runs
      const tok2 = wp.claimStandbyDial("slot-tok");
      assert.ok(tok2 > tok1, "immediate re-claim after cancel must succeed with a newer token");
      // Stale release(tok1) from old .finally() MUST NOT unlock tok2
      wp.releaseStandbyDial("slot-tok", tok1);
      assert.equal(wp.hasPendingStandbyDial("slot-tok"), true, "stale token release must not clobber active claim");
      wp.releaseStandbyDial("slot-tok", tok2);
      assert.equal(wp.hasPendingStandbyDial("slot-tok"), false);
      wp.disposeAll();

      // 3. AdminAuthManager persists revokedSessions across restarts + clientIpOf enforces TRUST_PROXY on CF-Connecting-IP
      const { AdminAuthManager, clientIpOf } = await import("../src/web/admin-auth.js");
      const authDir = mkdtempSync(path.join(os.tmpdir(), "q2a-revoked-"));
      try {
        const auth1 = new AdminAuthManager({ adminPassword: "super-strong-password-1", dataDir: authDir });
        const issued = auth1.verifyPasswordAndIssueSession("super-strong-password-1", "127.0.0.1");
        assert.equal(auth1.verifySignedSessionToken(issued.token), true);
        auth1.revokeSessionToken(issued.token);
        assert.equal(auth1.verifySignedSessionToken(issued.token), false);
        // Simulate process restart against same dataDir (same admin-session.key reloaded from disk)
        const auth2 = new AdminAuthManager({ adminPassword: "super-strong-password-1", dataDir: authDir });
        assert.equal(
          auth2.verifySignedSessionToken(issued.token),
          false,
          "logged-out session token must stay revoked after process restart",
        );
      } finally {
        rmSync(authDir, { recursive: true, force: true });
      }

      const fakeCfPreHopReq = {
        socket: { remoteAddress: "127.0.0.1" },
        headers: {
          "x-forwarded-for": "198.51.100.99, 173.245.48.10",
        },
      } as unknown as import("node:http").IncomingMessage;
      assert.equal(
        clientIpOf(fakeCfPreHopReq, "loopback"),
        "173.245.48.10",
        "TRUST_PROXY=loopback must NOT peel pre-CF XFF hop when CF-Connecting-IP is absent",
      );
      assert.equal(
        clientIpOf(fakeCfPreHopReq, "cloudflare"),
        "198.51.100.99",
        "TRUST_PROXY=cloudflare peels pre-CF XFF hop when edge hop is in Cloudflare CIDRs",
      );
    });
  });

  describe("sticky affinity escape & consecutive 502 empty_response circuit breaker", () => {
    it("SessionAffinityTable evicts sticky binding on 2nd consecutive failure on same slot and resets on success/rekey", () => {
      const table = new SessionAffinityTable();
      const ttlMs = 60_000;
      table.bind({
        conversationKey: "conv-sticky-1",
        rawKey: "tok-alpha",
        slotId: "slot-alpha",
        maskedKey: "tok-***pha",
        ttlMs,
      });

      // Mismatched slotId must never touch an existing binding
      assert.deepEqual(table.recordFailureAndEvictIfStuck("conv-sticky-1", "slot-other", 2), {
        evicted: false,
        streak: 0,
      });
      assert.equal(table.lookup("conv-sticky-1", ttlMs), "tok-alpha");

      // 1st failure on bound slot stays gentle (keeps sticky binding)
      assert.deepEqual(table.recordFailureAndEvictIfStuck("conv-sticky-1", "slot-alpha", 2), {
        evicted: false,
        streak: 1,
      });
      assert.equal(table.lookup("conv-sticky-1", ttlMs), "tok-alpha");

      // Any intervening success resets the failure streak back to 0
      table.clearFailureStreak("conv-sticky-1");
      assert.deepEqual(table.recordFailureAndEvictIfStuck("conv-sticky-1", "slot-alpha", 2), {
        evicted: false,
        streak: 1,
      });
      assert.equal(table.lookup("conv-sticky-1", ttlMs), "tok-alpha");

      // Rekeying resets failure streak as well
      table.rekeyEntries("tok-alpha", "tok-alpha-v2", "slot-alpha-v2", "tok-***-v2");
      assert.deepEqual(table.recordFailureAndEvictIfStuck("conv-sticky-1", "slot-alpha-v2", 2), {
        evicted: false,
        streak: 1,
      });
      assert.equal(table.lookup("conv-sticky-1", ttlMs), "tok-alpha-v2");

      // 2nd consecutive failure on the bound slot breaks the sticky lock immediately
      assert.deepEqual(table.recordFailureAndEvictIfStuck("conv-sticky-1", "slot-alpha-v2", 2), {
        evicted: true,
        streak: 2,
      });
      assert.equal(table.lookup("conv-sticky-1", ttlMs), null);
    });

    it("UpstreamKeyPool.reportEmptyResponse cools slot only on 3rd consecutive empty turn and resets on markSuccess", () => {
      const pool = new UpstreamKeyPool(
        makeBaseConfig({
          quickTokens: ["empty-slot-key-11111111", "empty-slot-key-22222222"],
          keyCooldownMs: 30_000,
        }),
      );
      const keyA = "empty-slot-key-11111111";

      // 1st and 2nd empty responses stay gentle (no cooldown)
      assert.equal(pool.reportEmptyResponse(keyA, 3), false);
      assert.equal(pool.reportEmptyResponse(keyA, 3), false);
      const snapAfter2 = pool.statusSnapshot().find((s) => s.slotId === computeKeySlotId(keyA))!;
      assert.equal(snapAfter2.cooldownRemainingMs, 0, "1st/2nd empty response must not cool down the slot");

      // Intervening real success resets consecutiveEmptyResponses back to 0
      const lease = pool.leaseSpecificKey(keyA);
      lease.markSuccess();
      lease.release();

      assert.equal(pool.reportEmptyResponse(keyA, 3), false);
      assert.equal(pool.reportEmptyResponse(keyA, 3), false);
      assert.equal(
        pool.statusSnapshot().find((s) => s.slotId === computeKeySlotId(keyA))!.cooldownRemainingMs,
        0,
      );

      // 3rd consecutive empty response trips short (~30s) cooldown and resets counter to 0
      assert.equal(pool.reportEmptyResponse(keyA, 3), true);
      const snapAfter3 = pool.statusSnapshot().find((s) => s.slotId === computeKeySlotId(keyA))!;
      assert.ok(
        snapAfter3.cooldownRemainingMs >= 29_000,
        `expected >=29000ms short cooldown after 3 consecutive empty responses, got ${snapAfter3.cooldownRemainingMs}ms`,
      );
      assert.equal(snapAfter3.enabled, true, "short cooldown must NOT auto-disable the account");

      // After admin clears cooldown, streak is reset so 1st empty response does not immediately re-trip
      pool.updateSlotMeta(snapAfter3.slotId, { clearCooldown: true });
      assert.equal(pool.reportEmptyResponse(keyA, 3), false);
    });

    it("executeTurnWithPoolCore breaks sticky affinity after 2 consecutive 400 errors so next request routes to healthy slot", async () => {
      const { executeTurnWithPoolCore } = await import("../src/core/engine/turn-failover.js");
      const { WarmSessionPool } = await import("../src/core/warm-session-pool.js");

      const keyA = "sticky-400-slot-A-111111";
      const keyB = "sticky-400-slot-B-222222";
      const slotAId = computeKeySlotId(keyA);
      const slotBId = computeKeySlotId(keyB);
      const pool = new UpstreamKeyPool(
        makeBaseConfig({
          quickTokens: [keyA, keyB],
          lbStrategy: "round-robin",
          sessionAffinityEnabled: true,
        }),
      );
      const warmPool = new WarmSessionPool({});

      const visitedSlots: string[] = [];
      const deps: import("../src/core/engine/turn-failover.js").TurnFailoverDeps = {
        warmPool,
        autoEnsureCodingAgent: false,
        getAutoEnsureFailure: () => undefined,
        ensureCodingAgentForKey: async () => undefined,
        scheduleStandbyWarmup: () => {},
        async *executeTurnWithLease(_turn, lease) {
          visitedSlots.push(lease.slotId);
          if (lease.slotId === slotAId) {
            throw new GatewayError("Blocked by guardrail_intervention", 502, "content_filter");
          }
          yield { type: "text", text: "recovered-on-slot-B" };
          yield { type: "done", stopReason: "stop" };
        },
      };

      const makeTurn = (): import("../src/core/types.js").ParsedProtocolTurn => ({
        requestedModel: "claude-sonnet-4.6",
        rawBody: {},
        fullTranscriptText: "hello",
        images: [],
        tools: [],
        toolChoice: "auto",
        trailingToolResults: [],
        stream: false,
        estimatedInputTokens: 10,
        conversationKey: "conv-stuck-400",
      });

      const runOnce = async () => {
        let out = "";
        for await (const ev of executeTurnWithPoolCore(deps, makeTurn(), pool)) {
          if (ev.type === "text") out += ev.text;
        }
        return out;
      };

      try {
        // Turn 1: binds conv -> Slot A, hits 400 (strike 1 -> keeps binding gently)
        await assert.rejects(() => runOnce(), (err: unknown) => err instanceof GatewayError && err.status === 400);
        assert.equal(pool.affinityTable.lookup("conv-stuck-400", 60_000), keyA);

        // Turn 2: hits sticky Slot A again, fails with 400 (strike 2 -> evicts sticky affinity)
        await assert.rejects(() => runOnce(), (err: unknown) => err instanceof GatewayError && err.status === 400);
        assert.equal(pool.affinityTable.lookup("conv-stuck-400", 60_000), null);

        // Turn 3: sticky lock broken -> routes to healthy Slot B and succeeds!
        const text = await runOnce();
        assert.equal(text, "recovered-on-slot-B");
        assert.deepEqual(visitedSlots, [slotAId, slotAId, slotBId]);
      } finally {
        warmPool.disposeAll();
      }
    });

    it("executeTurnWithPoolCore cools down and immediately fails over on a slot's 3rd consecutive 502 empty_response", async () => {
      const { executeTurnWithPoolCore } = await import("../src/core/engine/turn-failover.js");
      const { WarmSessionPool } = await import("../src/core/warm-session-pool.js");

      const keyA = "empty-502-slot-A-111111";
      const keyB = "empty-502-slot-B-222222";
      const slotAId = computeKeySlotId(keyA);
      const slotBId = computeKeySlotId(keyB);
      const pool = new UpstreamKeyPool(
        makeBaseConfig({
          quickTokens: [keyA, keyB],
          lbStrategy: "round-robin",
          sessionAffinityEnabled: true,
          keyCooldownMs: 30_000,
        }),
      );
      const warmPool = new WarmSessionPool({});

      // Pin 3 separate conversations to Slot A to simulate 3 consecutive turns landing on one broken slot
      for (const ck of ["conv-empty-1", "conv-empty-2", "conv-empty-3"]) {
        pool.affinityTable.bind({
          conversationKey: ck,
          rawKey: keyA,
          slotId: slotAId,
          maskedKey: maskSecretKey(keyA),
          ttlMs: 60_000,
        });
      }

      const visitedSlots: string[] = [];
      const deps: import("../src/core/engine/turn-failover.js").TurnFailoverDeps = {
        warmPool,
        autoEnsureCodingAgent: false,
        getAutoEnsureFailure: () => undefined,
        ensureCodingAgentForKey: async () => undefined,
        scheduleStandbyWarmup: () => {},
        async *executeTurnWithLease(_turn, lease) {
          visitedSlots.push(lease.slotId);
          if (lease.slotId === slotAId) {
            throw new GatewayError("Upstream returned an empty response.", 502, "empty_response");
          }
          yield { type: "text", text: "failover-success-slot-B" };
          yield { type: "done", stopReason: "stop" };
        },
      };

      const runConv = async (conversationKey: string) => {
        const turn: import("../src/core/types.js").ParsedProtocolTurn = {
          requestedModel: "claude-sonnet-4.6",
          rawBody: {},
          fullTranscriptText: "hello",
          images: [],
          tools: [],
          toolChoice: "auto",
          trailingToolResults: [],
          stream: false,
          estimatedInputTokens: 10,
          conversationKey,
        };
        let out = "";
        for await (const ev of executeTurnWithPoolCore(deps, turn, pool)) {
          if (ev.type === "text") out += ev.text;
        }
        return out;
      };

      try {
        // 1st and 2nd empty responses on Slot A: immediately fail over inside the same request to healthy Slot B
        // (zero visible 502 retries for the user), while keeping Slot A uncooled on strikes 1-2.
        const text1 = await runConv("conv-empty-1");
        assert.equal(text1, "failover-success-slot-B");
        const text2 = await runConv("conv-empty-2");
        assert.equal(text2, "failover-success-slot-B");
        assert.equal(
          pool.statusSnapshot().find((s) => s.slotId === slotAId)!.cooldownRemainingMs,
          0,
          "Slot A must remain uncooled on 1st and 2nd empty responses",
        );

        // 3rd consecutive empty response on Slot A: trips 3-strike circuit breaker, cools Slot A (~30s),
        // evicts conv-empty-3 affinity, AND immediately fails over to Slot B returning 200 text!
        const text3 = await runConv("conv-empty-3");
        assert.equal(text3, "failover-success-slot-B");
        assert.deepEqual(visitedSlots, [slotAId, slotBId, slotAId, slotBId, slotAId, slotBId]);
        assert.ok(
          pool.statusSnapshot().find((s) => s.slotId === slotAId)!.cooldownRemainingMs >= 29_000,
          "Slot A must be placed into ~30s cooldown on 3rd consecutive empty_response",
        );
        assert.equal(
          pool.affinityTable.lookup("conv-empty-3", 60_000),
          keyB,
          "conv-empty-3 should now be bound to healthy Slot B",
        );
      } finally {
        warmPool.disposeAll();
      }
    });

    it("seamless sticky rotation: lookup does not extend TTL, avoidSlotIds prevents bounce-back, 403/500 evict immediately, and transient cooldown separates from connLimit", async () => {
      const { executeTurnWithPoolCore } = await import("../src/core/engine/turn-failover.js");
      const { WarmSessionPool } = await import("../src/core/warm-session-pool.js");

      // 1) lookup() does not extend TTL; refreshOnSuccess() extends TTL and clears failure streak
      const table = new SessionAffinityTable();
      table.bind({
        conversationKey: "conv-ttl",
        rawKey: "tok-ttl-1",
        slotId: "slot-ttl-1",
        maskedKey: "tok-***1",
        ttlMs: 1_000,
      });
      const snapBefore = table.snapshot(10).find((e) => e.conversationKey === "conv-ttl")!;
      assert.equal(table.lookup("conv-ttl", 600_000), "tok-ttl-1");
      const snapAfterLookup = table.snapshot(10).find((e) => e.conversationKey === "conv-ttl")!;
      assert.ok(snapAfterLookup.expiresInSeconds <= snapBefore.expiresInSeconds + 1, "lookup must not extend TTL");
      table.refreshOnSuccess("conv-ttl", 600_000);
      const snapAfterRefresh = table.snapshot(10).find((e) => e.conversationKey === "conv-ttl")!;
      assert.ok(snapAfterRefresh.expiresInSeconds >= 590, "refreshOnSuccess must extend sliding TTL");

      // 2) avoidSlotIds prevents quota-aware + standby from immediately re-picking an escaped failing slot
      const keyA = "avoid-slot-A-1111111111";
      const keyB = "avoid-slot-B-2222222222";
      const slotAId = computeKeySlotId(keyA);
      const slotBId = computeKeySlotId(keyB);
      const pool = new UpstreamKeyPool(
        makeBaseConfig({
          quickTokens: [keyA, keyB],
          lbStrategy: "quota-aware",
          sessionAffinityEnabled: true,
        }),
      );
      pool.setStandbyProbe((sid) => sid === slotAId);
      pool.affinityTable.avoidSlotForConversation("conv-avoid", slotAId, 60_000);
      const picked = pool.leaseKey("claude-sonnet-4.6", undefined, "conv-avoid");
      assert.equal(picked.slotId, slotBId, "avoidSlotIds must prevent bouncing back onto escaped slot A");
      picked.release();

      // 3) 403 cloud_tool_blocked and HTTP 500 evict sticky affinity on strike 1 (zero permanent 1h lock)
      const warmPool = new WarmSessionPool({});
      try {
        pool.affinityTable.bind({
          conversationKey: "conv-403-trap",
          rawKey: keyA,
          slotId: slotAId,
          maskedKey: maskSecretKey(keyA),
          ttlMs: 60_000,
        });
        const deps403: import("../src/core/engine/turn-failover.js").TurnFailoverDeps = {
          warmPool,
          autoEnsureCodingAgent: false,
          getAutoEnsureFailure: () => undefined,
          ensureCodingAgentForKey: async () => undefined,
          scheduleStandbyWarmup: () => {},
          async *executeTurnWithLease(_turn, lease) {
            if (lease.slotId === slotAId) {
              throw new GatewayError("Blocked cloud tool", 403, "cloud_tool_blocked");
            }
            yield { type: "text", text: "ok-slot-B" };
            yield { type: "done", stopReason: "stop" };
          },
        };
        const turn403: import("../src/core/types.js").ParsedProtocolTurn = {
          requestedModel: "claude-sonnet-4.6",
          rawBody: {},
          fullTranscriptText: "hi",
          images: [],
          tools: [],
          toolChoice: "auto",
          trailingToolResults: [],
          stream: false,
          estimatedInputTokens: 5,
          conversationKey: "conv-403-trap",
        };
        await assert.rejects(
          async () => {
            for await (const _ of executeTurnWithPoolCore(deps403, turn403, pool)) {
              // noop
            }
          },
          (err: unknown) => err instanceof GatewayError && err.status === 403 && err.code === "cloud_tool_blocked",
        );
        assert.equal(pool.affinityTable.lookup("conv-403-trap", 60_000), null, "403 cloud_tool_blocked must evict sticky on strike 1");
        assert.ok(pool.affinityTable.getAvoidedSlotIds("conv-403-trap")?.has(slotAId));
      } finally {
        warmPool.disposeAll();
      }

      // 4) reportTransientErrorInPool does NOT pollute connLimitCooldownUntil and escalates mildly at strike 3 on multi-slot pools
      const kTrans = makeOAuthKey({ clientId: "cid-trans-esc" });
      const kTransBackup = makeOAuthKey({ clientId: "cid-trans-backup" });
      const slotT = makeSlot(kTrans);
      const slotTBackup = makeSlot(kTransBackup);
      const hT = makeHealthHarness([slotT, slotTBackup]);
      reportTransientErrorInPool(hT.ctx, kTrans);
      assert.equal(slotT.connLimitCooldownUntil, 0, "transient error must not write connLimitCooldownUntil");
      reportTransientErrorInPool(hT.ctx, kTrans);
      const before3 = Date.now();
      reportTransientErrorInPool(hT.ctx, kTrans);
      assert.ok(slotT.cooldownUntil >= before3 + 15_000, "3rd consecutive transient error must escalate to >=15s");
    });
  });
});
