import type http from "node:http";
import {
  listOAuthCloudSessions,
  listOAuthRunThreadIds,
  listOAuthStoreSessions,
  purgeDeletedOAuthSessions,
  softDeleteOAuthSession,
} from "../../aws-quick/oauth-client.js";
import { parseQuickCredential, withSharedOutpostLock } from "../../aws-quick/outpost-singleton.js";
import {
  listScheduledAgentsDetailed,
  selectStoreSessionTaskIdsForManualClear,
  TASK_LANE_ANCHOR_DEFAULT_NAME,
} from "../../aws-quick/scheduled-anchor.js";
import { listWebCloudSessions } from "../../aws-quick/web-client.js";
import type { UpstreamKeyPool } from "../../core/key-pool.js";
import { GatewayError } from "../../core/types.js";
import { redactSecrets } from "../../utils/hash.js";
import type { WebAdminContext } from "./route-helpers.js";

type ManagedKeyEntry = ReturnType<UpstreamKeyPool["allManagedKeys"]>[number];

async function listCloudSessionsForTarget(target: ManagedKeyEntry) {
  const cred = parseQuickCredential(target.rawKey);
  if (cred.mode === "oauth" && cred.oauth) {
    return listOAuthCloudSessions(cred.oauth, 100, target.proxyUrl);
  }
  if (cred.mode === "web" && cred.web) {
    return listWebCloudSessions(cred.web, 100, target.proxyUrl);
  }
  return withSharedOutpostLock(async (outpost) => {
    if (cred.mode === "token" && cred.jwt) {
      outpost.setImportedToken({ jwt: cred.jwt, wsHost: cred.wsHost, outpostId: cred.outpostId });
    } else {
      outpost.setImportedToken(null);
    }
    return outpost.listCloudSessions(100);
  });
}

async function clearCloudForTarget(ctx: WebAdminContext, target: ManagedKeyEntry) {
  const { engine, keyPool } = ctx;
  const cred = parseQuickCredential(target.rawKey);
  const list = await listCloudSessionsForTarget(target);
  const idSet = new Set(list.map((s) => s.id));
  let runsOk = true;
  let runsError: string | undefined;
  let storeMayHaveMore = false;
  if (cred.mode === "oauth" && cred.oauth) {
    try {
      const wantedAnchor =
        (process.env.TASK_LANE_ANCHOR_NAME || TASK_LANE_ANCHOR_DEFAULT_NAME).trim() ||
        TASK_LANE_ANCHOR_DEFAULT_NAME;
      const { agents: scheduledAgents, truncated: agentsTruncated } = await listScheduledAgentsDetailed(
        cred.oauth,
        target.proxyUrl,
      );
      // Fail-closed: if `get_agent_configs` returned truncated OR an unexpectedly empty list `[]`,
      // disable Class B dead-anchor sweeping so user-created Routines can never be misclassified.
      const aliveScheduledAgentIds =
        agentsTruncated || scheduledAgents.length === 0
          ? undefined
          : new Set(scheduledAgents.map((a) => a.id.trim()).filter(Boolean));
      const gatewayAnchorIds = scheduledAgents
        .filter((a) => {
          const aName = (a.name || "").trim();
          return a.id && (aName === wantedAnchor || aName === "opus-proxy-slot0");
        })
        .map((a) => a.id);
      const gatewayAnchorPrefixes = gatewayAnchorIds.map((id) => `scheduled-${id}--`);

      const [runsRes, storeRes] = await Promise.allSettled([
        gatewayAnchorPrefixes.length > 0
          ? listOAuthRunThreadIds(cred.oauth, 200, target.proxyUrl)
          : Promise.resolve([] as string[]),
        listOAuthStoreSessions(cred.oauth, 200, target.proxyUrl),
      ]);

      const scanErrors: string[] = [];
      if (runsRes.status === "fulfilled") {
        for (const tid of runsRes.value) {
          if (gatewayAnchorPrefixes.some((pfx) => tid.startsWith(pfx))) {
            idSet.add(tid);
          }
        }
      } else {
        scanErrors.push(
          `api/runs: ${redactSecrets(runsRes.reason instanceof Error ? runsRes.reason.message : String(runsRes.reason)).slice(0, 120)}`,
        );
      }

      if (storeRes.status === "fulfilled") {
        if (storeRes.value.length >= 200) storeMayHaveMore = true;
        const storeTaskIds = selectStoreSessionTaskIdsForManualClear(storeRes.value, {
          gatewayAnchorIds,
          ...(aliveScheduledAgentIds ? { aliveScheduledAgentIds } : {}),
        });
        for (const tid of storeTaskIds) {
          idSet.add(tid);
        }
      } else {
        scanErrors.push(
          `store/sessions: ${redactSecrets(storeRes.reason instanceof Error ? storeRes.reason.message : String(storeRes.reason)).slice(0, 120)}`,
        );
      }

      if (scanErrors.length > 0) {
        runsOk = false;
        runsError = scanErrors.join("; ");
      }
    } catch (err) {
      runsOk = false;
      runsError = redactSecrets(err instanceof Error ? err.message : String(err)).slice(0, 160);
    }
  }
  // Never delete threads that currently have an active streaming turn in flight (TaskLane or Cloud lane).
  const allIds = [...idSet].filter(
    (tid) => !engine.isTaskLaneThreadInFlight(tid) && !engine.isCloudThreadInFlight(tid),
  );
  engine.invalidateWarmSessionsForSlot(target.slotId, { keepStandby: true });
  engine.invalidateTaskLaneForKey(target.rawKey);
  const deletedViaWs = allIds.length > 0
    ? await engine.deleteCloudSessionsForKey(target.rawKey, allIds, target.proxyUrl)
    : [];
  const deletedSet = new Set(deletedViaWs);
  let purged = 0;
  let purgeOk = true;
  let purgeError: string | undefined;
  if (cred.mode === "oauth" && cred.oauth) {
    const oauthCred = cred.oauth;
    const missedIds = allIds.filter((id) => !deletedSet.has(id));
    let missIdx = 0;
    const missWorkers = Array.from({ length: Math.min(5, missedIds.length) }, async () => {
      while (missIdx < missedIds.length) {
        const id = missedIds[missIdx++]!;
        const res = await softDeleteOAuthSession(oauthCred, id, target.proxyUrl).catch(() => ({ deleted: false }));
        if (res.deleted) deletedSet.add(id);
      }
    });
    await Promise.all(missWorkers);
    try {
      const purgeRes = await purgeDeletedOAuthSessions(oauthCred, 0, target.proxyUrl);
      purged = purgeRes.purged;
    } catch (err) {
      purgeOk = false;
      purgeError = redactSecrets(err instanceof Error ? err.message : String(err)).slice(0, 160);
    }
  }
  const softRemaining = Math.max(0, allIds.length - deletedSet.size);
  const remaining = purgeOk ? softRemaining : allIds.length;
  const partial = !runsOk || !purgeOk || softRemaining > 0 || storeMayHaveMore;
  const warning = [
    !runsOk ? `cloud scan failed: ${runsError}` : "",
    !purgeOk ? `hard-purge failed: ${purgeError}` : "",
    storeMayHaveMore ? "store/sessions reached 200-item page cap; run clear again if older sessions remain" : "",
  ]
    .filter(Boolean)
    .join("; ");
  keyPool.updateSlotQuotaCache(target.rawKey, undefined, undefined, undefined, {
    cloudSessionCount: remaining,
  });
  return {
    deleted: deletedSet.size,
    purged,
    remaining,
    purgeOk,
    runsOk,
    partial,
    ...(warning ? { warning } : {}),
  };
}

export async function tryHandleAdminAccountCloudRoutes(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  route: string,
  ctx: WebAdminContext,
): Promise<boolean> {
  const { config, keyPool, readJsonBody, sendJson } = ctx;

  const listCloudMatch = /^\/v1\/admin\/keys\/([a-f0-9]+)\/cloud-sessions$/.exec(route);
  if (listCloudMatch && req.method === "GET") {
    const slotId = listCloudMatch[1]!;
    const resolvedId = keyPool.resolveSlotId(slotId);
    const target = keyPool.allManagedKeys().find((k) => k.slotId === resolvedId);
    if (!target) throw new GatewayError(`Key slot '${slotId}' not found.`, 404, "not_found");
    const sessions = await listCloudSessionsForTarget(target);
    keyPool.updateSlotQuotaCache(target.rawKey, undefined, undefined, undefined, {
      cloudSessionCount: sessions.length,
    });
    sendJson(res, 200, { ok: true, count: sessions.length, sessions });
    return true;
  }

  if (route === "/v1/admin/keys/clear-cloud-sessions" && req.method === "POST") {
    const body = (await readJsonBody(req, config.maxBodyBytes)) as { slotIds?: string[] };
    const requestedIds = Array.isArray(body?.slotIds)
      ? body.slotIds.map((id) => keyPool.resolveSlotId(String(id || "").trim())).filter(Boolean)
      : [];
    const requestedSet = new Set(requestedIds);
    const allKeys = keyPool.allManagedKeys();
    const targets = requestedSet.size > 0
      ? allKeys.filter((k) => requestedSet.has(k.slotId))
      : allKeys;
    const settled: Array<
      PromiseSettledResult<{
        slotId: string;
        label: string;
        deleted: number;
        purged: number;
        remaining: number;
        purgeOk: boolean;
        runsOk: boolean;
        partial: boolean;
        warning?: string;
      }>
    > = new Array(targets.length);
    let cursor = 0;
    const workers = Array.from({ length: Math.min(5, targets.length) }, async () => {
      while (cursor < targets.length) {
        const idx = cursor++;
        const target = targets[idx]!;
        try {
          const r = await clearCloudForTarget(ctx, target);
          settled[idx] = { status: "fulfilled", value: { slotId: target.slotId, label: target.label || target.slotId, ...r } };
        } catch (reason) {
          settled[idx] = { status: "rejected", reason };
        }
      }
    });
    await Promise.all(workers);
    let totalDeleted = 0;
    let totalPurged = 0;
    let okCount = 0;
    let partialCount = 0;
    let failedCount = 0;
    const results = settled.map((item, idx) => {
      const target = targets[idx]!;
      if (item.status === "fulfilled") {
        totalDeleted += item.value.deleted;
        totalPurged += item.value.purged;
        if (item.value.partial) {
          partialCount += 1;
          return { ...item.value, status: "partial" as const };
        }
        okCount += 1;
        return { ...item.value, status: "ok" as const };
      }
      failedCount += 1;
      return {
        slotId: target.slotId,
        label: target.label || target.slotId,
        deleted: 0,
        purged: 0,
        remaining: 0,
        purgeOk: false,
        runsOk: false,
        partial: false,
        status: "error" as const,
        error: redactSecrets(item.reason instanceof Error ? item.reason.message : String(item.reason)),
      };
    });
    sendJson(res, 200, {
      ok: true,
      totalDeleted,
      totalPurged,
      okCount,
      partialCount,
      failedCount,
      results,
      keyPool: keyPool.statusSnapshot(),
    });
    return true;
  }

  const clearCloudMatch = /^\/v1\/admin\/keys\/([a-f0-9]+)\/clear-cloud-sessions$/.exec(route);
  if (clearCloudMatch && req.method === "POST") {
    const slotId = clearCloudMatch[1]!;
    const resolvedId = keyPool.resolveSlotId(slotId);
    const target = keyPool.allManagedKeys().find((k) => k.slotId === resolvedId);
    if (!target) throw new GatewayError(`Key slot '${slotId}' not found.`, 404, "not_found");
    const r = await clearCloudForTarget(ctx, target);
    sendJson(res, 200, {
      ok: true,
      deleted: r.deleted,
      purged: r.purged,
      remaining: r.remaining,
      purgeOk: r.purgeOk,
      runsOk: r.runsOk,
      status: r.partial ? "partial" : "ok",
      ...(r.warning ? { warning: r.warning } : {}),
      keyPool: keyPool.statusSnapshot(),
    });
    return true;
  }

  return false;
}
