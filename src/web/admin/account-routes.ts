import type http from "node:http";
import { isPermanentOAuthRevocationError } from "../../aws-quick/oauth-client.js";
import { normalizeAccountGroup } from "../../core/key-pool.js";
import { GatewayError } from "../../core/types.js";
import { isRecord } from "../../protocols/common.js";
import type { AccountQuotaReport } from "../../services/quota-service.js";
import { validateProxyUrl } from "../../utils/proxy-agent.js";
import { scheduleEagerEnsureAgents, type WebAdminContext } from "./route-helpers.js";

const RECHECK_AUTH_REJECTION_RE =
  /(?:HTTP\s+|failed\s*\((?:inner\s+)?|\bstatus\s*[=:]\s*)(?:401|403)\b|\b(?:401|403)\b.*(?:unauthorized|forbidden)|(?:inner\s+)?error:\s*(?:forbidden|unauthorized)|session may be expired/i;

function isUpstreamRecheckAuthRejection(errText: string | undefined): boolean {
  if (!errText) return false;
  return RECHECK_AUTH_REJECTION_RE.test(errText) || isPermanentOAuthRevocationError(errText);
}

export async function tryHandleAdminAccountRoutes(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  route: string,
  ctx: WebAdminContext,
): Promise<boolean> {
  const { config, keyPool, clientKeys, readJsonBody, sendJson } = ctx;

  if (route === "/v1/admin/keys" && req.method === "POST") {
    const body = await readJsonBody(req, config.maxBodyBytes);
    if (!isRecord(body) || typeof body.apiKey !== "string") {
      throw new GatewayError("`apiKey` string required.", 400, "invalid_request_error");
    }
    const enabled = body.enabled !== false;
    const label = typeof body.label === "string" ? body.label : undefined;
    const proxyUrl = typeof body.proxyUrl === "string" ? body.proxyUrl : undefined;
    const chatAgentId = typeof body.chatAgentId === "string" ? body.chatAgentId : undefined;
    const group = body.group === null ? null : typeof body.group === "string" ? body.group : undefined;
    let slot = keyPool.addKey(body.apiKey, enabled, label, proxyUrl, chatAgentId, group);
    if (enabled) {
      await ctx.syncKeyQuotas({ slotIds: [slot.slotId], includeDisabled: false }).catch(() => undefined);
      keyPool.dedupeImportedOAuthSlots([slot.slotId]);
      const resolvedId = keyPool.resolveSlotId(slot.slotId);
      slot = keyPool.statusSnapshot().find((s) => s.slotId === resolvedId) ?? slot;
      scheduleEagerEnsureAgents(ctx, [resolvedId]);
    }
    sendJson(res, 200, {
      ok: true,
      slot,
      groups: keyPool.listGroupSummaries(clientKeys.countByAccountGroup()),
      keyPool: keyPool.statusSnapshot(),
    });
    return true;
  }

  if (route === "/v1/admin/keys/batch" && req.method === "POST") {
    const body = await readJsonBody(req, config.maxBodyBytes);
    if (!isRecord(body) || typeof body.action !== "string" || !Array.isArray(body.slotIds)) {
      throw new GatewayError("`action` and `slotIds` array required.", 400, "invalid_request_error");
    }
    const action = body.action;
    if (
      action !== "enable" &&
      action !== "disable" &&
      action !== "delete" &&
      action !== "recheck" &&
      action !== "set-group" &&
      action !== "set-proxy"
    ) {
      throw new GatewayError("Unsupported batch action.", 400, "invalid_request_error");
    }
    const ids = body.slotIds.filter((x): x is string => typeof x === "string");
    if (action === "set-proxy") {
      let rawEntries: string[];
      if (Array.isArray(body.proxyUrls)) {
        if (!body.proxyUrls.every((x): x is string => typeof x === "string")) {
          throw new GatewayError(
            "`proxyUrl` string/null or `proxyUrls` string array required for `set-proxy` action.",
            400,
            "invalid_request_error",
          );
        }
        rawEntries = body.proxyUrls.length > 0 ? body.proxyUrls : [""];
      } else if (body.proxyUrl === null || typeof body.proxyUrl === "string") {
        rawEntries = [body.proxyUrl ?? ""];
      } else {
        throw new GatewayError(
          "`proxyUrl` string/null or `proxyUrls` string array required for `set-proxy` action.",
          400,
          "invalid_request_error",
        );
      }

      const normalizedTargets: string[] = [];
      for (const rawItem of rawEntries) {
        const trimmed = rawItem.trim();
        if (!trimmed || /^direct$/i.test(trimmed) || trimmed === "直连") {
          normalizedTargets.push("");
          continue;
        }
        try {
          normalizedTargets.push(validateProxyUrl(trimmed) ?? "");
        } catch (err) {
          throw new GatewayError(
            err instanceof Error ? err.message : "Invalid proxy URL.",
            400,
            "invalid_request_error",
          );
        }
      }

      const uniqueIds = [...new Set(ids.map((id) => keyPool.resolveSlotId(id)))];
      const beforeProxyBySlot = new Map(
        keyPool.allManagedKeys().map((k) => [k.slotId, k.proxyUrl || ""] as const),
      );
      const changedCandidateIds: string[] = [];
      let affected = 0;
      for (const id of uniqueIds) {
        if (!beforeProxyBySlot.has(id)) continue;
        const nextProxy = normalizedTargets[affected % normalizedTargets.length] ?? "";
        // `updateSlotMeta` already emits `onSlotInvalidated` -> `invalidateWarmSessionsForSlot` + standby re-warm.
        keyPool.updateSlotMeta(id, { proxyUrl: nextProxy });
        changedCandidateIds.push(id);
        affected += 1;
      }
      const afterProxyBySlot = new Map(
        keyPool.allManagedKeys().map((k) => [k.slotId, k.proxyUrl || ""] as const),
      );
      let changed = 0;
      for (const id of changedCandidateIds) {
        if ((beforeProxyBySlot.get(id) ?? "") !== (afterProxyBySlot.get(id) ?? "")) {
          changed += 1;
        }
      }
      sendJson(res, 200, {
        ok: true,
        affected,
        changed,
        groups: keyPool.listGroupSummaries(clientKeys.countByAccountGroup()),
        keyPool: keyPool.statusSnapshot(),
      });
      return true;
    }
    if (action === "set-group") {
      if (body.group !== null && typeof body.group !== "string") {
        throw new GatewayError("`group` must be a string or null.", 400, "invalid_account_group");
      }
      const normalizedTarget = normalizeAccountGroup(body.group) ?? null;
      let affected = 0;
      for (const id of ids) {
        try {
          keyPool.updateSlotMeta(keyPool.resolveSlotId(id), { group: normalizedTarget });
          affected += 1;
        } catch (err) {
          if (err instanceof GatewayError && err.code === "invalid_account_group") throw err;
          // skip missing slotId
        }
      }
      sendJson(res, 200, {
        ok: true,
        affected,
        groups: keyPool.listGroupSummaries(clientKeys.countByAccountGroup()),
        keyPool: keyPool.statusSnapshot(),
      });
      return true;
    }
    if (action === "recheck") {
      const preSnapMap = new Map(keyPool.statusSnapshot().map((s) => [s.slotId, s] as const));
      const probeIds: string[] = [];
      const preMaskedByProbeId = new Map<string, string>();
      const seenIds = new Set<string>();
      for (const id of ids) {
        const resolved = keyPool.resolveSlotId(id);
        if (seenIds.has(resolved)) continue;
        const pre = preSnapMap.get(resolved);
        if (!pre) continue;
        seenIds.add(resolved);
        // Never probe or re-enable manually disabled slots (`!pre.enabled && !pre.autoDisabledKind`).
        if (pre.enabled || pre.autoDisabledKind) {
          probeIds.push(resolved);
          if (pre.maskedKey) preMaskedByProbeId.set(resolved, pre.maskedKey);
        }
      }
      const reports = probeIds.length
        ? await ctx.syncKeyQuotas({ includeDisabled: true, forceRefresh: true, slotIds: probeIds }).catch(() => [] as AccountQuotaReport[])
        : [];
      for (const probeId of probeIds) {
        const curId = keyPool.resolveSlotId(probeId);
        const target = keyPool.allManagedKeys().find((k) => k.slotId === curId);
        if (!target) continue;
        const curSnap = keyPool.statusSnapshot().find((s) => s.slotId === curId);
        const preMasked = preMaskedByProbeId.get(probeId);
        // Match strictly by resolved `slotId` first (prevents OAuth `maskedKey` prefix/suffix collisions);
        // fall back to `maskedKey` ONLY when unambiguous (exactly 1 matching report, e.g. legacy mock fetchers).
        const bySlotId = reports.find((r) => Boolean(r.slotId) && keyPool.resolveSlotId(r.slotId!) === curId);
        const byMaskedMatches = bySlotId
          ? []
          : reports.filter(
            (r) =>
              !r.slotId &&
              ((curSnap?.maskedKey && r.maskedKey === curSnap.maskedKey) ||
                (preMasked && r.maskedKey === preMasked)),
          );
        const mine = bySlotId ?? (byMaskedMatches.length === 1 ? byMaskedMatches[0] : undefined);
        if (mine?.status === "ok") {
          if (curSnap?.enabled && curSnap.cooldownRemainingMs > 0) {
            keyPool.updateSlotMeta(curId, { clearCooldown: true });
          }
        } else if (mine?.status === "error" && isUpstreamRecheckAuthRejection(mine.error)) {
          keyPool.reportAuthFailure(
            target.rawKey,
            mine.error || "Recheck rejected by upstream (401/403).",
            { permanent: isPermanentOAuthRevocationError(mine.error), fromQuotaSync: true },
          );
        }
      }
      const snap = keyPool.statusSnapshot();
      const resolvedSet = new Set(probeIds.map((id) => keyPool.resolveSlotId(id)));
      const checked = snap.filter((s) => resolvedSet.has(s.slotId));
      const okCount = checked.filter((s) => s.enabled && !s.lastSyncError).length;
      const failedCount = checked.length - okCount;
      sendJson(res, 200, {
        ok: true,
        affected: probeIds.length,
        okCount,
        failedCount,
        reports,
        groups: keyPool.listGroupSummaries(clientKeys.countByAccountGroup()),
        keyPool: snap,
      });
      return true;
    }
    let affected = 0;
    for (const id of ids) {
      try {
        const resolvedId = keyPool.resolveSlotId(id);
        if (action === "delete") {
          // `removeKey` / `updateSlotMeta` already emit `onSlotInvalidated` -> `engine.invalidateWarmSessionsForSlot`.
          keyPool.removeKey(resolvedId);
        } else {
          keyPool.updateSlotMeta(resolvedId, { enabled: action === "enable" });
        }
        affected += 1;
      } catch {
        // skip missing slotId
      }
    }
    sendJson(res, 200, {
      ok: true,
      affected,
      groups: keyPool.listGroupSummaries(clientKeys.countByAccountGroup()),
      keyPool: keyPool.statusSnapshot(),
    });
    return true;
  }

  const recheckMatch = /^\/v1\/admin\/keys\/([a-f0-9]+)\/recheck$/.exec(route);
  if (recheckMatch && req.method === "POST") {
    const slotId = recheckMatch[1]!;
    const resolvedPreId = keyPool.resolveSlotId(slotId);
    const preSnap = keyPool.statusSnapshot().find((s) => s.slotId === resolvedPreId);
    const target = keyPool.allManagedKeys().find((k) => k.slotId === resolvedPreId);
    if (!target || !preSnap) throw new GatewayError("Key slot not found.", 404, "not_found");
    if (!preSnap.enabled && !preSnap.autoDisabledKind) {
      sendJson(res, 200, {
        ok: true,
        recovered: false,
        slot: preSnap,
        groups: keyPool.listGroupSummaries(clientKeys.countByAccountGroup()),
        keyPool: keyPool.statusSnapshot(),
      });
      return true;
    }
    const reports = await ctx
      .syncKeyQuotas({ includeDisabled: true, forceRefresh: true, slotIds: [resolvedPreId] })
      .catch(() => [] as AccountQuotaReport[]);
    const resolvedSlotId = keyPool.resolveSlotId(resolvedPreId);
    const updatedTarget = keyPool.allManagedKeys().find((k) => k.slotId === resolvedSlotId);
    const midSnap = keyPool.statusSnapshot().find((s) => s.slotId === resolvedSlotId);
    const bySlotId = reports.find((r) => Boolean(r.slotId) && keyPool.resolveSlotId(r.slotId!) === resolvedSlotId);
    const byMaskedMatches = bySlotId
      ? []
      : reports.filter(
        (r) =>
          !r.slotId &&
          ((midSnap?.maskedKey && r.maskedKey === midSnap.maskedKey) ||
            (preSnap.maskedKey && r.maskedKey === preSnap.maskedKey)),
      );
    const mine =
      bySlotId ??
      (byMaskedMatches.length === 1 ? byMaskedMatches[0] : reports.length === 1 && !reports[0]?.slotId ? reports[0] : undefined);
    if (updatedTarget) {
      if (mine?.status === "ok") {
        if (midSnap?.enabled && midSnap.cooldownRemainingMs > 0) {
          keyPool.updateSlotMeta(resolvedSlotId, { clearCooldown: true });
        }
      } else if (mine?.status === "error" && isUpstreamRecheckAuthRejection(mine.error)) {
        keyPool.reportAuthFailure(
          updatedTarget.rawKey,
          mine.error || "Recheck rejected by upstream (401/403).",
          { permanent: isPermanentOAuthRevocationError(mine.error), fromQuotaSync: true },
        );
      }
    }
    const finalSnap = keyPool.statusSnapshot();
    const status = finalSnap.find((s) => s.slotId === resolvedSlotId);
    sendJson(res, 200, {
      ok: true,
      recovered: Boolean(status?.enabled && !status?.lastSyncError && mine?.status === "ok"),
      slot: status,
      groups: keyPool.listGroupSummaries(clientKeys.countByAccountGroup()),
      keyPool: finalSnap,
    });
    return true;
  }

  const adminKeyMatch = /^\/v1\/admin\/keys\/([a-f0-9]+)$/.exec(route);
  if (adminKeyMatch) {
    const slotId = adminKeyMatch[1]!;
    const resolvedId = keyPool.resolveSlotId(slotId);
    if (req.method === "DELETE") {
      // `removeKey` already emits `onSlotInvalidated`.
      keyPool.removeKey(resolvedId);
      sendJson(res, 200, {
        ok: true,
        groups: keyPool.listGroupSummaries(clientKeys.countByAccountGroup()),
        keyPool: keyPool.statusSnapshot(),
      });
      return true;
    }
    if (req.method === "PATCH") {
      const body = await readJsonBody(req, config.maxBodyBytes);
      if (!isRecord(body)) throw new GatewayError("JSON object expected.", 400, "invalid_request_error");
      // `updateSlotMeta` atomically emits `onSlotInvalidated` with the exact `keepStandby` semantics.
      keyPool.updateSlotMeta(resolvedId, {
        ...(typeof body.enabled === "boolean" ? { enabled: body.enabled } : {}),
        ...(typeof body.label === "string" ? { label: body.label } : {}),
        ...(body.group === null || typeof body.group === "string" ? { group: body.group } : {}),
        ...(typeof body.proxyUrl === "string" ? { proxyUrl: body.proxyUrl } : {}),
        ...(typeof body.chatAgentId === "string" ? { chatAgentId: body.chatAgentId } : {}),
        ...(body.clearCooldown === true ? { clearCooldown: true } : {})
      });
      sendJson(res, 200, {
        ok: true,
        groups: keyPool.listGroupSummaries(clientKeys.countByAccountGroup()),
        keyPool: keyPool.statusSnapshot(),
      });
      return true;
    }
  }

  return false;
}
