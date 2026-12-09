import {
  evictOAuthTokenCache,
  getCachedOAuthUserIdentity,
  parseOAuthCredential,
  syncOAuthTokenCacheFromCredential,
} from "../../aws-quick/oauth-client.js";
import { parseWebCurlOrCredential, serializeWebCredential } from "../../aws-quick/web-client.js";
import { evictQuotaCachesForKey } from "../../services/quota-service.js";
import { validateProxyUrl } from "../../utils/proxy-agent.js";
import { hashEnvKeyForSeedTracking } from "../pool-state-store.js";
import type { SessionAffinityTable } from "../session-affinity.js";
import { GatewayError } from "../types.js";
import {
  normalizeAccountGroup,
  toSlotStatus,
  validateChatAgentId,
  type InternalKeySlot,
  type KeySlotStatus,
  type SavedIdentityEntry,
} from "./shared.js";

export function normalizeRealEmailForMatch(raw?: string): string | undefined {
  const v = String(raw || "")
    .trim()
    .toLowerCase();
  if (!v || v.includes("*") || /\s/.test(v)) return undefined;
  const at = v.indexOf("@");
  if (at <= 0 || at !== v.lastIndexOf("@")) return undefined;
  const domain = v.slice(at + 1);
  if (!domain || !domain.includes(".") || domain.startsWith(".") || domain.endsWith(".")) return undefined;
  return v;
}

export function normalizeAccountIdForMatch(raw?: string): string | undefined {
  const v = String(raw || "").trim();
  if (!v || v.length < 8 || v.includes("*") || /\s/.test(v)) return undefined;
  return v;
}

export function isGenericPlaceholderLabel(raw?: string): boolean {
  const v = String(raw || "").trim();
  if (!v) return true;
  return /^(?:AWS #[A-Za-z0-9]+|Account #\d+|OAuth #\d+|Key #\d+)$/i.test(v);
}

export function extractOAuthAccountIdentity(slot: InternalKeySlot): {
  clientId?: string;
  accountId?: string;
  wsHost?: string;
  issuerUrl?: string;
  email?: string;
} {
  if (slot.authType !== "oauth") return {};
  const parsed = parseOAuthCredential(slot.rawKey);
  const cached = parsed?.clientId ? getCachedOAuthUserIdentity(parsed.clientId) : undefined;
  return {
    clientId: parsed?.clientId || undefined,
    accountId: normalizeAccountIdForMatch(parsed?.accountId || cached?.accountId),
    wsHost: parsed?.wsHost?.trim().toLowerCase() || undefined,
    issuerUrl: parsed?.issuerUrl?.trim().toLowerCase().replace(/\/+$/, "") || undefined,
    email:
      normalizeRealEmailForMatch(slot.identity?.userEmail) ||
      normalizeRealEmailForMatch(cached?.email) ||
      normalizeRealEmailForMatch(parsed?.email),
  };
}

export function findMatchingOAuthMembers(
  slots: readonly InternalKeySlot[],
  accountId?: string,
  email?: string,
  wsHost?: string,
  issuerUrl?: string,
  excludeSlotId?: string,
): InternalKeySlot[] {
  const normEmail = normalizeRealEmailForMatch(email);
  if (!normEmail) return [];
  const normAccountId = normalizeAccountIdForMatch(accountId);
  const normWsHost = wsHost?.trim().toLowerCase() || undefined;
  const normIssuerUrl = issuerUrl?.trim().toLowerCase().replace(/\/+$/, "") || undefined;
  const rawEmailMatches = slots.flatMap((slot) => {
    if (slot.authType !== "oauth") return [];
    if (excludeSlotId && slot.slotId === excludeSlotId) return [];
    const identity = extractOAuthAccountIdentity(slot);
    return identity.email === normEmail ? [{ slot, ...identity }] : [];
  });
  if (rawEmailMatches.length === 0) return [];

  // Filter out slots proven to belong to a different AWS account, Quick wsHost, or Identity Center issuerUrl.
  const compatible = rawEmailMatches.filter((m) => {
    if (normAccountId && m.accountId && m.accountId !== normAccountId) return false;
    if (!normAccountId || !m.accountId) {
      if (normWsHost && m.wsHost && m.wsHost !== normWsHost) return false;
      if (normIssuerUrl && m.issuerUrl && m.issuerUrl !== normIssuerUrl) return false;
    }
    return true;
  });
  if (compatible.length === 0) return [];

  const allKnownAccountIds = new Set(rawEmailMatches.flatMap((m) => (m.accountId ? [m.accountId] : [])));
  const distinctWorkspaceScopes = new Set(
    rawEmailMatches.map((m) => m.accountId || `${m.wsHost || ""}|${m.issuerUrl || ""}`),
  );
  const isSharedRegionalWsHost = !normWsHost || /^(?:chat|api)\.[a-z0-9-]+\.quick\.aws\.com$/i.test(normWsHost);
  if (normAccountId) {
    const hasConflictingAccountId = [...allKnownAccountIds].some((id) => id !== normAccountId);
    if (hasConflictingAccountId) {
      // Same email exists in another workspace; require exact accountId match so ambiguous unscoped slots are never absorbed.
      return compatible.filter((m) => m.accountId === normAccountId).map((m) => m.slot);
    }
    if (distinctWorkspaceScopes.size > 1) {
      // Zero conflicting accountIds: allow exact accountId matches plus older unscoped slots on the same wsHost|issuerUrl.
      const targetHostScope = `${normWsHost || ""}|${normIssuerUrl || ""}`;
      return compatible
        .filter((m) => {
          if (m.accountId === normAccountId) return true;
          if (!m.accountId && (normWsHost || normIssuerUrl)) {
            return `${m.wsHost || ""}|${m.issuerUrl || ""}` === targetHostScope;
          }
          return false;
        })
        .map((m) => m.slot);
    }
  } else if (
    allKnownAccountIds.size > 1 ||
    (distinctWorkspaceScopes.size > 1 && (isSharedRegionalWsHost || compatible.some((m) => Boolean(m.accountId))))
  ) {
    // Unscoped email (no accountId) across multiple distinct workspaces — decline ambiguous guess until quota/WS sync
    // discovers the real `accountId` (unless matched exclusively by a dedicated custom enterprise `wsHost`).
    return [];
  }
  return compatible.map((m) => m.slot);
}

export function findMatchingOAuthSlot(
  slots: readonly InternalKeySlot[],
  clientId?: string,
  accountId?: string,
  email?: string,
  wsHost?: string,
  issuerUrl?: string,
): InternalKeySlot | undefined {
  // 1. Exact OIDC clientId match (same client registration token renewal)
  if (clientId) {
    const byClient = slots.find(
      (s) => s.authType === "oauth" && parseOAuthCredential(s.rawKey)?.clientId === clientId,
    );
    if (byClient) return byClient;
  }
  // 2. An AWS accountId / Quick instance identifies a workspace that can contain multiple distinct members.
  // When clientId differs, require a verified member email match scoped by workspace identity.
  // Acknowledgment: Thanks to community PR #25 for surfacing multi-member AWS workspace OAuth isolation;
  // implemented here with workspace-scoped email matching (accountId / wsHost / issuerUrl) and custom-label preservation.
  const candidates = findMatchingOAuthMembers(slots, accountId, email, wsHost, issuerUrl);
  if (candidates.length === 0) return undefined;
  return (
    candidates.find((s) => !s.enabled || Boolean(s.autoDisabledKind)) ||
    [...candidates].sort((a, b) => b.addedAt - a.addedAt)[0]
  );
}

export interface SlotDedupeContext {
  slots: InternalKeySlot[];
  accountGroups: Set<string>;
  affinityTable: SessionAffinityTable;
  seenEnvKeyHashes: Set<string>;
  slotIdAliases: Map<string, string>;
  savedIdentities: Record<string, SavedIdentityEntry>;
  quotaProbeCooldownBySlot: Map<string, number>;
  lastAuthFailureBySlot: Map<string, number>;
  lastRateLimitEscalatedBySlot: Map<string, number>;
  maxInflightPerSlot: number;
  resolveSlotId: (slotId: string) => string;
  upsertInternal: (rawKey: string, enabled: boolean, label?: string) => InternalKeySlot;
  rekeySlotCredential: (slot: InternalKeySlot, newRawKey: string, preserveWarmSessions?: boolean) => void;
  emitSlotInvalidated: (slotId: string, opts?: { keepStandby?: boolean }) => void;
  persist: (opts?: { mirrorToEnv?: boolean }) => void;
  persistSavedIdentities: () => void;
  notifySlotAvailable: (releasedSlot?: InternalKeySlot, maxWake?: number) => void;
  wakeWaitersIfPoolDepleted: () => void;
}

function resetSlotHealthForRenewal(existing: InternalKeySlot, ctx: SlotDedupeContext): void {
  existing.autoDisabledKind = undefined;
  existing.autoDisabledReason = undefined;
  existing.autoResetAtMs = undefined;
  existing.lastRuntimeQuotaTripAt = undefined;
  existing.lastSyncError = undefined;
  existing.apiPoolExhausted = false;
  existing.autoPoolExhausted = false;
  existing.cooldownUntil = 0;
  existing.connLimitCooldownUntil = 0;
  existing.consecutiveRateLimits = 0;
  existing.consecutiveAuthErrors = 0;
  existing.consecutiveEmptyResponses = 0;
  existing.consecutiveTransientErrors = 0;
  existing.authPermanentlyRevoked = false;
  existing.authFailureCategory = undefined;
  if (
    existing.quota &&
    (existing.quota.sessionPool.remainingPercent === 0 || existing.quota.premiumApiPool.remainingPercent === 0)
  ) {
    existing.quota = undefined;
  }
  evictQuotaCachesForKey(existing.rawKey);
  ctx.quotaProbeCooldownBySlot.delete(existing.slotId);
  ctx.lastAuthFailureBySlot.delete(existing.slotId);
  ctx.lastRateLimitEscalatedBySlot.delete(existing.slotId);
}

export function addOrUpdateKeyInPool(
  ctx: SlotDedupeContext,
  rawKey: string,
  enabled = true,
  label?: string,
  proxyUrl?: string,
  chatAgentId?: string,
  group?: string | null,
  emailHint?: string,
): { slot: KeySlotStatus; replaced: boolean; previousSlotId?: string } {
  let validProxy: string | undefined;
  try {
    validProxy = validateProxyUrl(proxyUrl);
  } catch (err) {
    throw new GatewayError(err instanceof Error ? err.message : "Invalid proxy URL.", 400, "invalid_proxy_url");
  }
  const validChatAgentId = validateChatAgentId(chatAgentId);
  const validGroup = normalizeAccountGroup(group);
  let normalized = rawKey.trim();
  const webCred = parseWebCurlOrCredential(normalized);
  if (!webCred && normalized.startsWith("web:")) {
    throw new GatewayError("Malformed `web:` credential payload.", 400, "invalid_api_key");
  }
  if (!webCred && (!normalized || normalized.length < 4 || /[,\r\n]/.test(normalized))) {
    throw new GatewayError(
      "Invalid AWS Quick credential (commas/newlines are not allowed; use `local-outpost`, `id_token`, or pasted `Copy as cURL` from quick.aws.com).",
      400,
      "invalid_api_key",
    );
  }
  if (validGroup) ctx.accountGroups.add(validGroup);
  if (webCred) {
    normalized = serializeWebCredential(webCred);
    // Manual renewal: if a web credential for the same AWS account already exists, refresh it in place
    // and migrate its slotId + metadata atomically so restarts never orphan labels/proxies/agents.
    const prefix = `web:${webCred.accountId}|`;
    const existing = ctx.slots.find((s) => s.rawKey.startsWith(prefix));
    if (existing) {
      const previousSlotId = existing.slotId;
      const prevProxy = existing.proxyUrl || "";
      const prevAgent = existing.chatAgentId || "";
      const prevGroup = existing.group || "";
      ctx.rekeySlotCredential(existing, normalized);
      existing.enabled = enabled;
      resetSlotHealthForRenewal(existing, ctx);
      if (label?.trim() && (!isGenericPlaceholderLabel(label) || isGenericPlaceholderLabel(existing.label))) {
        existing.label = label.trim();
      }
      if (proxyUrl !== undefined) existing.proxyUrl = validProxy;
      if (chatAgentId !== undefined) {
        existing.chatAgentId = validChatAgentId;
        existing.chatAgentAutoManaged = validChatAgentId ? false : undefined;
      }
      if (group !== undefined) existing.group = validGroup;
      const webEmail = normalizeRealEmailForMatch(webCred.email) || normalizeRealEmailForMatch(emailHint);
      if (webEmail) {
        const emailChanged = normalizeRealEmailForMatch(existing.identity?.userEmail) !== webEmail;
        existing.identity = {
          apiKeyName: existing.identity?.apiKeyName || "web-cookie",
          userEmail: webEmail,
          ...(!emailChanged && existing.identity?.displayName ? { displayName: existing.identity.displayName } : {}),
          createdAt: existing.identity?.createdAt || new Date().toISOString(),
        };
        ctx.savedIdentities[existing.slotId] = {
          userEmail: webEmail,
          ...(!emailChanged && ctx.savedIdentities[existing.slotId]?.displayName
            ? { displayName: ctx.savedIdentities[existing.slotId]!.displayName }
            : {}),
        };
        ctx.persistSavedIdentities();
      }
      const groupChanged = (existing.group || "") !== prevGroup;
      if (
        !enabled ||
        (existing.proxyUrl || "") !== prevProxy ||
        (existing.chatAgentId || "") !== prevAgent ||
        groupChanged
      ) {
        if (groupChanged || !enabled) ctx.affinityTable.evictAllForKey(existing.rawKey);
        ctx.emitSlotInvalidated(existing.slotId);
      }
      ctx.persist();
      if (enabled) ctx.notifySlotAvailable(existing, ctx.maxInflightPerSlot);
      if (groupChanged || !enabled) ctx.wakeWaitersIfPoolDepleted();
      return { slot: toSlotStatus(existing, ctx.affinityTable.countBySlot()), replaced: true, previousSlotId };
    }
  } else if (normalized.startsWith("oauth:")) {
    const oauthCred = parseOAuthCredential(normalized);
    if (!oauthCred) {
      throw new GatewayError("Malformed `oauth:` credential payload.", 400, "invalid_api_key");
    }
    {
      evictOAuthTokenCache(oauthCred.clientId);
      syncOAuthTokenCacheFromCredential(oauthCred);
      const matchEmail = normalizeRealEmailForMatch(oauthCred.email) || normalizeRealEmailForMatch(emailHint);
      // Account-level renewal: match by clientId -> workspace-scoped real email so re-authorized OAuth
      // overwrites the existing account slot in place while preserving group/proxy/agent metadata.
      const existing = findMatchingOAuthSlot(
        ctx.slots,
        oauthCred.clientId,
        oauthCred.accountId,
        matchEmail,
        oauthCred.wsHost,
        oauthCred.issuerUrl,
      );
      if (existing) {
        const previousSlotId = existing.slotId;
        const prevClientId = parseOAuthCredential(existing.rawKey)?.clientId;
        if (prevClientId && prevClientId !== oauthCred.clientId) {
          evictOAuthTokenCache(prevClientId);
        }
        const prevProxy = existing.proxyUrl || "";
        const prevAgent = existing.chatAgentId || "";
        const prevGroup = existing.group || "";
        ctx.rekeySlotCredential(existing, normalized);
        existing.enabled = enabled;
        resetSlotHealthForRenewal(existing, ctx);
        if (label?.trim() && (!isGenericPlaceholderLabel(label) || isGenericPlaceholderLabel(existing.label))) {
          existing.label = label.trim();
        }
        if (proxyUrl !== undefined) existing.proxyUrl = validProxy;
        if (chatAgentId !== undefined) {
          existing.chatAgentId = validChatAgentId;
          existing.chatAgentAutoManaged = validChatAgentId ? false : undefined;
        }
        if (group !== undefined) existing.group = validGroup;
        if (matchEmail || oauthCred.name) {
          existing.identity = {
            apiKeyName: existing.identity?.apiKeyName || "oauth-pkce (90d)",
            ...(matchEmail
              ? { userEmail: matchEmail }
              : existing.identity?.userEmail
                ? { userEmail: existing.identity.userEmail }
                : {}),
            ...(oauthCred.name
              ? { displayName: oauthCred.name }
              : existing.identity?.displayName
                ? { displayName: existing.identity.displayName }
                : {}),
            createdAt: existing.identity?.createdAt || new Date().toISOString(),
          };
        }
        const groupChanged = (existing.group || "") !== prevGroup;
        if (
          !enabled ||
          (existing.proxyUrl || "") !== prevProxy ||
          (existing.chatAgentId || "") !== prevAgent ||
          groupChanged
        ) {
          if (groupChanged || !enabled) ctx.affinityTable.evictAllForKey(existing.rawKey);
          ctx.emitSlotInvalidated(existing.slotId);
        }
        ctx.persist();
        if (enabled) ctx.notifySlotAvailable(existing, ctx.maxInflightPerSlot);
        if (groupChanged || !enabled) ctx.wakeWaitersIfPoolDepleted();
        return { slot: toSlotStatus(existing, ctx.affinityTable.countBySlot()), replaced: true, previousSlotId };
      }
    }
  }
  const existingDirect = ctx.slots.find((s) => s.rawKey === normalized);
  const previousDirectId = existingDirect?.slotId;
  const prevProxy = existingDirect?.proxyUrl || "";
  const prevAgent = existingDirect?.chatAgentId || "";
  const prevGroup = existingDirect?.group || "";
  const autoWebLabel = webCred ? webCred.email?.trim() || `AWS #${webCred.accountId.slice(-4)}` : undefined;
  const slot = ctx.upsertInternal(normalized, enabled, label || autoWebLabel);
  if (existingDirect && enabled) {
    resetSlotHealthForRenewal(slot, ctx);
  }
  const hintedEmail = normalizeRealEmailForMatch(emailHint) || normalizeRealEmailForMatch(webCred?.email);
  if ((slot.authType === "oauth" || slot.authType === "cookie") && hintedEmail && !normalizeRealEmailForMatch(slot.identity?.userEmail)) {
    slot.identity = {
      apiKeyName: slot.identity?.apiKeyName || (slot.authType === "cookie" ? "web-cookie" : "oauth-pkce (90d)"),
      userEmail: hintedEmail,
      ...(slot.identity?.displayName ? { displayName: slot.identity.displayName } : {}),
      createdAt: slot.identity?.createdAt || new Date().toISOString(),
    };
    if (slot.authType === "cookie") {
      ctx.savedIdentities[slot.slotId] = {
        userEmail: hintedEmail,
        ...(ctx.savedIdentities[slot.slotId]?.displayName ? { displayName: ctx.savedIdentities[slot.slotId]!.displayName } : {}),
      };
      ctx.persistSavedIdentities();
    }
  }
  if (proxyUrl !== undefined) slot.proxyUrl = validProxy;
  if (chatAgentId !== undefined) {
    slot.chatAgentId = validChatAgentId;
    slot.chatAgentAutoManaged = validChatAgentId ? false : undefined;
  }
  if (group !== undefined) slot.group = validGroup;
  const directGroupChanged = Boolean(existingDirect) && (slot.group || "") !== prevGroup;
  if (
    existingDirect &&
    (!enabled ||
      (slot.proxyUrl || "") !== prevProxy ||
      (slot.chatAgentId || "") !== prevAgent ||
      directGroupChanged)
  ) {
    if (directGroupChanged || !enabled) ctx.affinityTable.evictAllForKey(slot.rawKey);
    ctx.emitSlotInvalidated(slot.slotId);
  }
  ctx.persist();
  if (enabled) ctx.notifySlotAvailable(slot, ctx.maxInflightPerSlot);
  if (existingDirect && (directGroupChanged || !enabled)) ctx.wakeWaitersIfPoolDepleted();
  return {
    slot: toSlotStatus(slot, ctx.affinityTable.countBySlot()),
    replaced: Boolean(existingDirect),
    ...(previousDirectId ? { previousSlotId: previousDirectId } : {}),
  };
}

/**
 * Post-sync deduplication for bare OAuth imports whose JSON omitted email/label and only discovered
 * real account identity after `syncKeyQuotas`. Safely merges older idle duplicate OAuth slots for
 * the same accountId / verified email into the newly imported healthy slot, inheriting group/proxy/agent.
 */
export function dedupeImportedOAuthSlotsInPool(
  ctx: SlotDedupeContext,
  candidateSlotIds: string[],
): { mergedCount: number; survivingSlotIds: string[] } {
  const resolvedCandidates = new Set(candidateSlotIds.map((id) => ctx.resolveSlotId(id)));
  let mergedCount = 0;
  let mutated = false;

  for (const candId of [...resolvedCandidates]) {
    const newSlot = ctx.slots.find((s) => s.slotId === ctx.resolveSlotId(candId));
    if (!newSlot || newSlot.authType !== "oauth" || !newSlot.enabled || newSlot.lastSyncError) continue;
    const newId = extractOAuthAccountIdentity(newSlot);
    const duplicates = findMatchingOAuthMembers(
      ctx.slots,
      newId.accountId,
      newId.email,
      newId.wsHost,
      newId.issuerUrl,
      newSlot.slotId,
    ).filter((s) => s.slotId !== newSlot.slotId && s.activeInflight === 0);
    const prevNewGroup = newSlot.group || "";
    const prevNewProxy = newSlot.proxyUrl || "";
    const prevNewAgent = newSlot.chatAgentId || "";
    let mergedIntoNew = false;

    for (const oldSlot of duplicates) {
      if (!newSlot.group && oldSlot.group) newSlot.group = oldSlot.group;
      if (!newSlot.proxyUrl && oldSlot.proxyUrl) newSlot.proxyUrl = oldSlot.proxyUrl;
      if (!newSlot.chatAgentId && oldSlot.chatAgentId) {
        newSlot.chatAgentId = oldSlot.chatAgentId;
        newSlot.chatAgentAutoManaged = oldSlot.chatAgentAutoManaged;
      }
      const trimmedNewLabel = newSlot.label?.trim() || "";
      const trimmedOldLabel = oldSlot.label?.trim() || "";
      const newIsAutoPlaceholder =
        isGenericPlaceholderLabel(trimmedNewLabel) ||
        (Boolean(newId.email) && normalizeRealEmailForMatch(trimmedNewLabel) === newId.email);
      if (newIsAutoPlaceholder && trimmedOldLabel && !isGenericPlaceholderLabel(trimmedOldLabel)) {
        newSlot.label = trimmedOldLabel;
      }

      const idx = ctx.slots.findIndex((s) => s.slotId === oldSlot.slotId);
      if (idx >= 0) {
        if (!mergedIntoNew && (newSlot.group || "") !== prevNewGroup) {
          // Drop any ungrouped affinities bound onto `newSlot` before dedupe inherited `oldSlot.group`.
          ctx.affinityTable.evictAllForKey(newSlot.rawKey);
        }
        mergedIntoNew = true;
        ctx.slots.splice(idx, 1);
        oldSlot.enabled = false;
        ctx.seenEnvKeyHashes.add(hashEnvKeyForSeedTracking(oldSlot.rawKey));
        const oldCid = parseOAuthCredential(oldSlot.rawKey)?.clientId;
        if (oldCid && oldCid !== newId.clientId) evictOAuthTokenCache(oldCid);
        ctx.affinityTable.rekeyEntries(oldSlot.rawKey, newSlot.rawKey, newSlot.slotId, newSlot.maskedKey);
        ctx.quotaProbeCooldownBySlot.delete(oldSlot.slotId);
        ctx.lastAuthFailureBySlot.delete(oldSlot.slotId);
        ctx.lastRateLimitEscalatedBySlot.delete(oldSlot.slotId);
        delete ctx.savedIdentities[oldSlot.slotId];
        evictQuotaCachesForKey(oldSlot.rawKey);
        for (const [k, v] of ctx.slotIdAliases.entries()) {
          if (v === oldSlot.slotId) {
            if (k === newSlot.slotId) ctx.slotIdAliases.delete(k);
            else ctx.slotIdAliases.set(k, newSlot.slotId);
          }
        }
        if (ctx.slotIdAliases.size >= 2048) {
          const oldestAlias = ctx.slotIdAliases.keys().next().value;
          if (oldestAlias !== undefined) ctx.slotIdAliases.delete(oldestAlias);
        }
        ctx.slotIdAliases.set(oldSlot.slotId, newSlot.slotId);
        ctx.emitSlotInvalidated(oldSlot.slotId);
        resolvedCandidates.delete(oldSlot.slotId);
        mergedCount += 1;
        mutated = true;
      }
    }
    if (
      mergedIntoNew &&
      ((newSlot.group || "") !== prevNewGroup ||
        (newSlot.proxyUrl || "") !== prevNewProxy ||
        (newSlot.chatAgentId || "") !== prevNewAgent)
    ) {
      ctx.emitSlotInvalidated(newSlot.slotId);
    }
  }

  if (mutated) {
    ctx.persistSavedIdentities();
    ctx.persist();
    ctx.wakeWaitersIfPoolDepleted();
  }
  const survivingSlotIds = [...resolvedCandidates]
    .map((id) => ctx.resolveSlotId(id))
    .filter((id) => ctx.slots.some((s) => s.slotId === id));
  return { mergedCount, survivingSlotIds };
}
