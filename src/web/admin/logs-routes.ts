import type http from "node:http";
import type { UpstreamKeyPool } from "../../core/key-pool.js";
import { GatewayError } from "../../core/types.js";
import type { LedgerRange } from "../../services/usage-ledger.js";
import { getUpstreamAnomaliesSnapshot } from "../../services/upstream-anomalies.js";
import { buildAdminSettingsPayload, type WebAdminContext } from "./route-helpers.js";

export function findMaskedEmailSpan(text: string): { start: number; end: number; isPure: boolean } | null {
  if (!text.includes("***") || !text.includes("@")) return null;
  const len = text.length;
  let i = 0;
  while (i < len) {
    while (i < len) {
      const ch = text.charCodeAt(i);
      // Skip whitespace (`<= 32`), `(`, `)`, `[`, `]`
      if (ch > 32 && ch !== 40 && ch !== 41 && ch !== 91 && ch !== 93) break;
      i += 1;
    }
    const start = i;
    while (i < len) {
      const ch = text.charCodeAt(i);
      if (ch <= 32 || ch === 40 || ch === 41 || ch === 91 || ch === 93) break;
      i += 1;
    }
    if (i <= start) continue;
    const tok = text.slice(start, i);
    const at = tok.indexOf("@");
    if (
      at > 0 &&
      at < tok.length - 1 &&
      tok.indexOf("@", at + 1) === -1 &&
      tok.slice(0, at).includes("***")
    ) {
      return { start, end: i, isPure: start === 0 && i === len };
    }
  }
  return null;
}

function extractLiveSlotLabelInfo(s: { label?: string; identity?: { userEmail?: string } }) {
  const candLabel = s.label?.trim();
  const rawEmail = s.identity?.userEmail?.trim();
  const liveEmail = rawEmail && !rawEmail.includes("***") ? rawEmail : "";
  const liveLabel = candLabel && !candLabel.includes("***") ? candLabel : liveEmail;
  return { liveLabel, liveEmail };
}

function applyHydratedLogLabel(
  accountLabel: string,
  info: { liveLabel: string; liveEmail: string } | undefined,
): string | null {
  if (!info || (!info.liveLabel && !info.liveEmail)) return null;
  const span = findMaskedEmailSpan(accountLabel);
  if (span?.isPure) {
    return info.liveLabel || info.liveEmail || null;
  }
  if (info.liveEmail && span) {
    return `${accountLabel.slice(0, span.start)}${info.liveEmail}${accountLabel.slice(span.end)}`;
  }
  return info.liveLabel || null;
}

function hydrateLegacyMaskedLogLabel<T extends { slotId?: string; accountLabel?: string }>(
  keyPool: UpstreamKeyPool,
  item: T,
): T {
  if (!item.slotId || !item.accountLabel || !findMaskedEmailSpan(item.accountLabel)) {
    return item;
  }
  const resolvedId = keyPool.resolveSlotId(item.slotId);
  const slot = keyPool.statusSnapshot().find((s) => s.slotId === resolvedId);
  if (!slot) return item;
  const hydrated = applyHydratedLogLabel(item.accountLabel, extractLiveSlotLabelInfo(slot));
  if (!hydrated || hydrated.includes("***")) return item;
  return { ...item, accountLabel: hydrated };
}

export async function tryHandlePublicTelemetryRoutes(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  route: string,
  ctx: WebAdminContext,
): Promise<boolean> {
  const { adminAuth, engine, keyPool, clientKeys, usageTracker, sendJson, extractClientCredential } = ctx;

  // 3. Usage & Quota Telemetry (`/v1/usage` & `/v1/quota`)
  if ((route === "/v1/usage" || route === "/usage") && req.method === "GET") {
    adminAuth.requireAdminAuth(req, extractClientCredential(req));
    sendJson(res, 200, {
      object: "gateway.usage",
      ...usageTracker.snapshot(),
      settings: buildAdminSettingsPayload(keyPool),
      runtime: engine.runtimeStats(),
      groups: keyPool.listGroupSummaries(clientKeys.countByAccountGroup()),
      keyPool: keyPool.statusSnapshot(),
      affinities: keyPool.affinitySnapshot()
    });
    return true;
  }

  if ((route === "/v1/quota" || route === "/quota") && req.method === "GET") {
    const clientToken = extractClientCredential(req);
    adminAuth.requireAdminAuth(req, clientToken);
    const queryParams = new URL(req.url || "/", "http://localhost").searchParams;
    const includeDisabled = queryParams.get("includeDisabled") === "1" || queryParams.get("includeDisabled") === "true";
    const forceRefresh = queryParams.get("force") === "1";
    const slotIdsParam = (queryParams.get("slotIds") || "").trim();
    const slotIds = slotIdsParam
      ? slotIdsParam.split(",").map((s) => keyPool.resolveSlotId(s.trim())).filter(Boolean)
      : undefined;
    // A manual sync probes quota-tripped keys AND non-revoked OAuth auth-tripped keys (subject to
    // the 15s anti-risk-control cooldown) so mis-disabled accounts self-heal on one-click Refresh.
    const accounts = await ctx.syncKeyQuotas({
      includeDisabled,
      forceRefresh,
      includeRecoveryProbes: forceRefresh && !slotIds?.length,
      includeRescuableAuthProbes: forceRefresh && !slotIds?.length,
      ...(slotIds?.length ? { slotIds } : {}),
    });
    sendJson(res, 200, {
      object: "aws_quick.quota",
      accounts,
      settings: buildAdminSettingsPayload(keyPool),
      runtime: engine.runtimeStats(),
      groups: keyPool.listGroupSummaries(clientKeys.countByAccountGroup()),
      keyPool: keyPool.statusSnapshot(),
      affinities: keyPool.affinitySnapshot(),
      gatewaySessionUsage: usageTracker.snapshot()
    });
    return true;
  }

  return false;
}

export async function tryHandleAdminLogsRoutes(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  route: string,
  ctx: WebAdminContext,
): Promise<boolean> {
  const { config, engine, keyPool, clientKeys, traceLogger, sendJson } = ctx;

  if (route === "/v1/admin/overview" && req.method === "GET") {
    const r = new URL(req.url || "/", "http://localhost").searchParams.get("range");
    const range: LedgerRange = r === "7d" || r === "30d" ? r : "today";
    const persistenceError = keyPool.getPersistenceError();
    const overview = ctx.usageLedger.overview(range);
    const enrichedRecent = overview.recent.map((rec) =>
      rec.traceId
        ? { ...rec, traceAvailable: Boolean(traceLogger.getDetail(rec.traceId)) }
        : rec,
    );
    sendJson(res, 200, {
      object: "gateway.overview",
      ...overview,
      recent: enrichedRecent,
      runtime: engine.runtimeStats(),
      upstreamAnomalies: getUpstreamAnomaliesSnapshot(),
      ipRecorded: config.recordClientIp !== false,
      ...(persistenceError ? { storageWarning: persistenceError } : {}),
      groups: keyPool.listGroupSummaries(clientKeys.countByAccountGroup()),
      keyPool: keyPool.statusSnapshot()
    });
    return true;
  }

  // 6. Request Trace Logs
  if (route === "/v1/admin/logs" && req.method === "GET") {
    const rawLogs = traceLogger.listSummaries(100);
    const hasMasked = rawLogs.some(
      (item) => Boolean(item.slotId && item.accountLabel && findMaskedEmailSpan(item.accountLabel)),
    );
    if (!hasMasked) {
      sendJson(res, 200, { logs: rawLogs });
      return true;
    }
    const infoBySlot = new Map<string, { liveLabel: string; liveEmail: string }>();
    for (const s of keyPool.statusSnapshot()) {
      const info = extractLiveSlotLabelInfo(s);
      if (info.liveLabel || info.liveEmail) infoBySlot.set(s.slotId, info);
    }
    const logs = rawLogs.map((item) => {
      if (item.slotId && item.accountLabel && findMaskedEmailSpan(item.accountLabel)) {
        const resolvedId = keyPool.resolveSlotId(item.slotId);
        const hydrated = applyHydratedLogLabel(item.accountLabel, infoBySlot.get(resolvedId));
        if (hydrated && !hydrated.includes("***")) return { ...item, accountLabel: hydrated };
      }
      return item;
    });
    sendJson(res, 200, { logs });
    return true;
  }

  if (route === "/v1/admin/logs/clear" && req.method === "POST") {
    traceLogger.clear();
    sendJson(res, 200, { ok: true });
    return true;
  }

  const logDetailMatch = /^\/v1\/admin\/logs\/(req_[a-f0-9]+)$/.exec(route);
  if (logDetailMatch && req.method === "GET") {
    const detail = traceLogger.getDetail(logDetailMatch[1]!);
    if (!detail) throw new GatewayError("Log entry not found.", 404, "not_found");
    sendJson(res, 200, hydrateLegacyMaskedLogLabel(keyPool, detail));
    return true;
  }

  return false;
}
