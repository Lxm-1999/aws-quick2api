import type http from "node:http";
import {
  buildOAuthDiscoveryUrl,
  completeOAuthPkceCallback,
  getOAuthFlowStatus,
  parseOAuthCredential,
  serializeOAuthCredential,
  startOAuthPkceFlow,
} from "../../aws-quick/oauth-client.js";
import { normalizeAccountGroup, validateChatAgentId } from "../../core/key-pool.js";
import { GatewayError } from "../../core/types.js";
import { isRecord } from "../../protocols/common.js";
import { redactSecrets } from "../../utils/hash.js";
import { validateProxyUrl } from "../../utils/proxy-agent.js";
import { scheduleEagerEnsureAgents, type WebAdminContext } from "./route-helpers.js";

export async function tryHandleAdminOAuthImportRoutes(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  route: string,
  ctx: WebAdminContext,
): Promise<boolean> {
  const { config, keyPool, clientKeys, readJsonBody, sendJson } = ctx;

  if (route === "/v1/admin/keys/export" && req.method === "POST") {
    const body = await readJsonBody(req, config.maxBodyBytes);
    const slotIds =
      isRecord(body) && Array.isArray(body.slotIds)
        ? new Set(body.slotIds.filter((x): x is string => typeof x === "string").map((id) => keyPool.resolveSlotId(id)))
        : null;
    const all = keyPool.allManagedKeys();
    const picked = slotIds && slotIds.size > 0 ? all.filter((k) => slotIds.has(k.slotId)) : all;
    sendJson(res, 200, {
      ok: true,
      exportedAt: new Date().toISOString(),
      version: 1,
      credentials: picked.map((k) => ({
        apiKey: k.rawKey,
        enabled: k.enabled,
        ...(k.label ? { label: k.label } : {}),
        ...(k.group ? { group: k.group } : {}),
        ...(k.proxyUrl ? { proxyUrl: k.proxyUrl } : {}),
        ...(k.chatAgentId ? { chatAgentId: k.chatAgentId } : {}),
      })),
    });
    return true;
  }

  if (route === "/v1/admin/keys/import-json" && req.method === "POST") {
    const body = await readJsonBody(req, config.maxBodyBytes);
    const rawList = Array.isArray(body)
      ? body
      : isRecord(body) && Array.isArray(body.credentials)
        ? body.credentials
        : isRecord(body)
          ? [body]
          : null;
    if (!rawList || rawList.length === 0) {
      throw new GatewayError("`credentials` array or credential object required.", 400, "invalid_request_error");
    }
    let imported = 0;
    let addedCount = 0;
    let updatedCount = 0;
    let skipped = 0;
    const errors: Array<{ index: number; error: string }> = [];
    const newlyAddedSlotIds: string[] = [];
    const allImportedSlotIds: string[] = [];
    for (let idx = 0; idx < rawList.length; idx += 1) {
      const item = rawList[idx];
      if (!isRecord(item)) {
        skipped += 1;
        continue;
      }
      let resolvedApiKey = typeof item.apiKey === "string" && item.apiKey.trim() ? item.apiKey.trim() : "";
      if (
        !resolvedApiKey &&
        typeof item.clientId === "string" &&
        item.clientId.trim() &&
        typeof item.clientSecret === "string" &&
        item.clientSecret.trim() &&
        typeof item.refreshToken === "string" &&
        item.refreshToken.trim() &&
        typeof item.wsHost === "string" &&
        item.wsHost.trim()
      ) {
        const candidate = serializeOAuthCredential({
          region: typeof item.region === "string" && item.region.trim() ? item.region.trim() : "us-east-1",
          issuerUrl: typeof item.issuerUrl === "string" ? item.issuerUrl.trim() : "",
          wsHost: item.wsHost.trim(),
          clientId: item.clientId.trim(),
          clientSecret: item.clientSecret.trim(),
          refreshToken: item.refreshToken.trim(),
          ...(typeof item.accessToken === "string" && item.accessToken.trim() ? { accessToken: item.accessToken.trim() } : {}),
          ...(typeof item.expiresAt === "number" && Number.isFinite(item.expiresAt) ? { expiresAt: item.expiresAt } : {}),
          ...(typeof item.accountId === "string" && item.accountId.trim() ? { accountId: item.accountId.trim() } : {}),
          ...(typeof item.email === "string" && item.email.trim() ? { email: item.email.trim() } : {}),
          ...(typeof item.name === "string" && item.name.trim() ? { name: item.name.trim() } : {}),
        });
        const validated = parseOAuthCredential(candidate);
        if (validated) {
          resolvedApiKey = serializeOAuthCredential(validated);
        }
      }
      if (!resolvedApiKey) {
        skipped += 1;
        continue;
      }
      try {
        const emailHint =
          typeof item.email === "string" && item.email.trim()
            ? item.email.trim()
            : typeof item.userEmail === "string" && item.userEmail.trim()
              ? item.userEmail.trim()
              : undefined;
        const resAdd = keyPool.addOrUpdateKey(
          resolvedApiKey,
          item.enabled !== false,
          typeof item.label === "string" && item.label.trim() ? item.label : undefined,
          typeof item.proxyUrl === "string" && item.proxyUrl.trim() ? item.proxyUrl : undefined,
          typeof item.chatAgentId === "string" && item.chatAgentId.trim() ? item.chatAgentId : undefined,
          typeof item.group === "string" && item.group.trim() ? item.group : undefined,
          emailHint,
        );
        allImportedSlotIds.push(resAdd.slot.slotId);
        if (resAdd.replaced) {
          updatedCount += 1;
        } else {
          addedCount += 1;
          newlyAddedSlotIds.push(resAdd.slot.slotId);
        }
        imported += 1;
      } catch (err) {
        skipped += 1;
        errors.push({
          index: idx,
          error: redactSecrets(err instanceof Error ? err.message : String(err)),
        });
      }
    }
    if (imported === 0) {
      const firstErr = errors[0]?.error;
      throw new GatewayError(
        firstErr || "No valid credentials found in JSON payload.",
        400,
        "invalid_request_error",
      );
    }
    await ctx.syncKeyQuotas({ slotIds: allImportedSlotIds, includeDisabled: false }).catch(() => undefined);
    if (newlyAddedSlotIds.length > 0) {
      const dedup = keyPool.dedupeImportedOAuthSlots(newlyAddedSlotIds);
      if (dedup.mergedCount > 0) {
        updatedCount += dedup.mergedCount;
        addedCount = Math.max(0, addedCount - dedup.mergedCount);
      }
    }
    const postSlots = keyPool.statusSnapshot();
    const eagerAgentIds = Array.from(new Set(allImportedSlotIds.map((id) => keyPool.resolveSlotId(id)))).filter(
      (id) => {
        const s = postSlots.find((x) => x.slotId === id);
        return Boolean(s && s.enabled && !s.chatAgentId);
      },
    );
    scheduleEagerEnsureAgents(ctx, eagerAgentIds);
    sendJson(res, 200, {
      ok: true,
      imported,
      added: addedCount,
      updated: updatedCount,
      skipped,
      ...(errors.length > 0 ? { errors } : {}),
      groups: keyPool.listGroupSummaries(clientKeys.countByAccountGroup()),
      keyPool: postSlots,
    });
    return true;
  }

  const upsertCompletedOAuthAccount = (
    oauthCred: Parameters<typeof serializeOAuthCredential>[0],
    opts: {
      enabled: boolean;
      label?: string;
      proxyUrl?: string;
      chatAgentId?: string;
      group?: string;
      source: string;
    },
  ) => {
    const nextNum = keyPool.allManagedKeys().length + 1;
    const autoLabel =
      oauthCred.email?.trim() ||
      (oauthCred.accountId ? `AWS #${oauthCred.accountId.slice(-4)}` : `Account #${nextNum}`);
    const resUpsert = keyPool.addOrUpdateKey(
      serializeOAuthCredential(oauthCred),
      opts.enabled,
      opts.label,
      opts.proxyUrl,
      opts.chatAgentId,
      opts.group,
    );
    if (!opts.label && !resUpsert.slot.label && autoLabel) {
      keyPool.updateSlotMeta(resUpsert.slot.slotId, { label: autoLabel });
    }
    return resUpsert.slot;
  };

  if (route === "/v1/admin/oauth/discovery-url" && req.method === "POST") {
    const disc = buildOAuthDiscoveryUrl(18080, {
      onCompleted: (oauthCred) => {
        try {
          const added = upsertCompletedOAuthAccount(oauthCred, { enabled: true, source: "discovery" });
          void ctx
            .syncKeyQuotas({ slotIds: [added.slotId], includeDisabled: false })
            .then(() => {
              keyPool.dedupeImportedOAuthSlots([added.slotId]);
              scheduleEagerEnsureAgents(ctx, [keyPool.resolveSlotId(added.slotId)]);
            })
            .catch(() => {
              scheduleEagerEnsureAgents(ctx, [keyPool.resolveSlotId(added.slotId)]);
            });
        } catch (err) {
          console.warn(
            "[oauth-import] Failed to persist completed discovery OAuth account:",
            redactSecrets(err instanceof Error ? err.message : String(err)).slice(0, 200),
          );
        }
      },
    });
    sendJson(res, 200, { ok: true, ...disc });
    return true;
  }

  if (route === "/v1/admin/oauth/start" && req.method === "POST") {
    const body = await readJsonBody(req, config.maxBodyBytes);
    if (!isRecord(body)) {
      throw new GatewayError("JSON object expected.", 400, "invalid_request_error");
    }
    const discoveryCallbackUrl =
      typeof body.discoveryCallbackUrl === "string" && body.discoveryCallbackUrl.trim()
        ? body.discoveryCallbackUrl.trim()
        : undefined;
    const issuerUrl = typeof body.issuerUrl === "string" && body.issuerUrl.trim() ? body.issuerUrl.trim() : undefined;
    const wsHost = typeof body.wsHost === "string" && body.wsHost.trim() ? body.wsHost.trim() : undefined;
    const region = typeof body.region === "string" && body.region.trim() ? body.region.trim() : undefined;
    const label = typeof body.label === "string" && body.label.trim() ? body.label.trim() : undefined;
    const rawProxyUrl = typeof body.proxyUrl === "string" && body.proxyUrl.trim() ? body.proxyUrl.trim() : undefined;
    let proxyUrl: string | undefined;
    if (rawProxyUrl) {
      try {
        proxyUrl = validateProxyUrl(rawProxyUrl);
      } catch (err) {
        throw new GatewayError(err instanceof Error ? err.message : "Invalid proxy URL.", 400, "invalid_proxy_url");
      }
    }
    const chatAgentId = typeof body.chatAgentId === "string" ? validateChatAgentId(body.chatAgentId) : undefined;
    const enabled = body.enabled !== false;
    const group = typeof body.group === "string" ? normalizeAccountGroup(body.group) : undefined;
    const started = await startOAuthPkceFlow({
      ...(discoveryCallbackUrl ? { discoveryCallbackUrl } : {}),
      ...(issuerUrl ? { issuerUrl } : {}),
      ...(wsHost ? { wsHost } : {}),
      ...(region ? { region } : {}),
      ...(proxyUrl ? { proxyUrl } : {}),
      onCompleted: (oauthCred) => {
        try {
          const added = upsertCompletedOAuthAccount(oauthCred, {
            enabled,
            label,
            proxyUrl,
            chatAgentId,
            group,
            source: "pkce-start",
          });
          if (enabled) {
            void ctx
              .syncKeyQuotas({ slotIds: [added.slotId], includeDisabled: false })
              .then(() => {
                keyPool.dedupeImportedOAuthSlots([added.slotId]);
                scheduleEagerEnsureAgents(ctx, [keyPool.resolveSlotId(added.slotId)]);
              })
              .catch(() => {
                scheduleEagerEnsureAgents(ctx, [keyPool.resolveSlotId(added.slotId)]);
              });
          } else {
            scheduleEagerEnsureAgents(ctx, [added.slotId]);
          }
        } catch (err) {
          console.warn(
            "[oauth-import] Failed to persist completed PKCE OAuth account:",
            redactSecrets(err instanceof Error ? err.message : String(err)).slice(0, 200),
          );
        }
      },
    });
    sendJson(res, 200, { ok: true, ...started });
    return true;
  }

  if (route === "/v1/admin/oauth/status" && req.method === "GET") {
    const flowId = new URL(req.url || "/", "http://127.0.0.1").searchParams.get("flowId") || "";
    const status = getOAuthFlowStatus(flowId);
    sendJson(res, 200, { ok: true, ...status, ...(status.status === "completed" ? { keyPool: keyPool.statusSnapshot() } : {}) });
    return true;
  }

  if (route === "/v1/admin/oauth/complete" && req.method === "POST") {
    const body = await readJsonBody(req, config.maxBodyBytes);
    if (!isRecord(body) || typeof body.flowId !== "string" || typeof body.callbackUrl !== "string") {
      throw new GatewayError("`flowId` and `callbackUrl` strings are required.", 400, "invalid_request_error");
    }
    const label = typeof body.label === "string" && body.label.trim() ? body.label.trim() : undefined;
    const rawProxyUrl = typeof body.proxyUrl === "string" && body.proxyUrl.trim() ? body.proxyUrl.trim() : undefined;
    let proxyUrl: string | undefined;
    if (rawProxyUrl) {
      try {
        proxyUrl = validateProxyUrl(rawProxyUrl);
      } catch (err) {
        throw new GatewayError(err instanceof Error ? err.message : "Invalid proxy URL.", 400, "invalid_proxy_url");
      }
    }
    const chatAgentId = typeof body.chatAgentId === "string" ? validateChatAgentId(body.chatAgentId) : undefined;
    const enabled = body.enabled !== false;
    const group = typeof body.group === "string" ? normalizeAccountGroup(body.group) : undefined;
    const oauthCred = await completeOAuthPkceCallback(body.flowId, body.callbackUrl);
    let slot = upsertCompletedOAuthAccount(oauthCred, {
      enabled,
      label,
      proxyUrl,
      chatAgentId,
      group,
      source: "pkce-complete",
    });
    if (enabled) {
      await ctx.syncKeyQuotas({ slotIds: [slot.slotId], includeDisabled: false }).catch(() => undefined);
      keyPool.dedupeImportedOAuthSlots([slot.slotId]);
    }
    const resolvedId = keyPool.resolveSlotId(slot.slotId);
    const snapshot = keyPool.statusSnapshot();
    slot = snapshot.find((s) => s.slotId === resolvedId) ?? slot;
    scheduleEagerEnsureAgents(ctx, [resolvedId]);
    sendJson(res, 200, { ok: true, slot, keyPool: snapshot });
    return true;
  }

  return false;
}
