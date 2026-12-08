import type http from "node:http";
import { parseQuickCredential } from "../../aws-quick/outpost-singleton.js";
import { normalizeChatAgentShortId } from "../../aws-quick/ws-transport.js";
import { GatewayError } from "../../core/types.js";
import { isRecord } from "../../protocols/common.js";
import { redactSecrets } from "../../utils/hash.js";
import type { WebAdminContext } from "./route-helpers.js";

export async function tryHandleAdminAccountAgentRoutes(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  route: string,
  ctx: WebAdminContext,
): Promise<boolean> {
  const { config, engine, keyPool, readJsonBody, sendJson } = ctx;

  if (route === "/v1/admin/keys/sync-agents" && req.method === "POST") {
    const rawBody = await readJsonBody(req, config.maxBodyBytes);
    if (!isRecord(rawBody)) {
      throw new GatewayError("JSON object expected.", 400, "invalid_request_error");
    }
    const body = rawBody as {
      slotIds?: string[];
      mode?: string;
      name?: string;
      description?: string;
      instructions?: string;
      setAsDefault?: boolean;
    };
    const requestedIds = Array.isArray(body?.slotIds)
      ? body.slotIds.map((id) => keyPool.resolveSlotId(String(id || "").trim())).filter(Boolean)
      : [];
    const requestedSet = new Set(requestedIds);
    const syncMode: "create" | "upgrade" = body?.mode === "upgrade" ? "upgrade" : "create";
    const syncName = typeof body?.name === "string" ? body.name.trim() : "";
    const syncDesc = typeof body?.description === "string" ? body.description.trim() : "";
    const syncInstructions = typeof body?.instructions === "string" ? body.instructions.trim() : "";
    const setAsDefault = body?.setAsDefault !== false;

    if (syncName.length > 120) {
      throw new GatewayError("Agent `name` must be 120 characters or fewer.", 400, "invalid_request_error");
    }
    if (syncDesc.length > 500) {
      throw new GatewayError("Agent `description` must be 500 characters or fewer.", 400, "invalid_request_error");
    }
    if (syncInstructions.length > 16_000) {
      throw new GatewayError("Agent `instructions` must be 16,000 characters or fewer.", 400, "invalid_request_error");
    }

    const allKeys = keyPool.allManagedKeys();
    const quotaPausedIds = new Set(
      keyPool
        .statusSnapshot()
        .filter((s) => s.autoDisabledKind === "quota")
        .map((s) => s.slotId),
    );
    const targets =
      requestedSet.size > 0
        ? allKeys.filter((k) => requestedSet.has(k.slotId))
        : allKeys.filter((k) => {
            if (parseQuickCredential(k.rawKey).mode !== "oauth") return false;
            return k.enabled || quotaPausedIds.has(k.slotId);
          });

    const settled: Array<
      PromiseSettledResult<{
        slotId: string;
        label: string;
        agentId: string;
        name: string;
        action: "upgraded" | "created" | "unchanged";
        boundAsDefault: boolean;
        previousName?: string;
      }>
    > = new Array(targets.length);

    let cursor = 0;
    const workers = Array.from({ length: Math.min(5, targets.length) }, async () => {
      while (cursor < targets.length) {
        const idx = cursor++;
        const target = targets[idx]!;
        try {
          const synced = await engine.syncCodingAgentForKey(
            target.rawKey,
            target.slotId,
            keyPool,
            target.proxyUrl,
            {
              mode: syncMode,
              ...(syncName ? { name: syncName } : {}),
              ...(syncDesc ? { description: syncDesc } : {}),
              ...(syncInstructions ? { instructions: syncInstructions } : {}),
              setAsDefault,
            },
          );
          settled[idx] = {
            status: "fulfilled",
            value: {
              slotId: target.slotId,
              label: target.label || target.slotId,
              ...synced,
            },
          };
        } catch (reason) {
          settled[idx] = { status: "rejected", reason };
        }
      }
    });
    await Promise.all(workers);

    let upgraded = 0;
    let created = 0;
    let unchanged = 0;
    let failedCount = 0;
    const results = settled.map((item, idx) => {
      const target = targets[idx]!;
      if (item.status === "fulfilled") {
        if (item.value.action === "upgraded") upgraded += 1;
        else if (item.value.action === "created") created += 1;
        else unchanged += 1;
        return { ...item.value, status: "ok" as const };
      }
      failedCount += 1;
      return {
        slotId: target.slotId,
        label: target.label || target.slotId,
        status: "error" as const,
        error: redactSecrets(item.reason instanceof Error ? item.reason.message : String(item.reason)),
      };
    });

    sendJson(res, 200, {
      ok: true,
      mode: syncMode,
      setAsDefault,
      total: targets.length,
      upgraded,
      created,
      unchanged,
      failedCount,
      results,
      keyPool: keyPool.statusSnapshot(),
    });
    return true;
  }

  const listAgentsMatch = /^\/v1\/admin\/keys\/([a-f0-9]+)\/agents$/.exec(route);
  if (listAgentsMatch && req.method === "GET") {
    const slotId = listAgentsMatch[1]!;
    const resolvedId = keyPool.resolveSlotId(slotId);
    const target = keyPool.allManagedKeys().find((k) => k.slotId === resolvedId);
    if (!target) throw new GatewayError(`Key slot '${slotId}' not found.`, 404, "not_found");
    const agents = await engine.listChatAgentsForKey(target.rawKey, target.proxyUrl);
    sendJson(res, 200, {
      ok: true,
      slotId: resolvedId,
      boundAgentId: target.chatAgentId || "",
      agents,
    });
    return true;
  }

  const ensureAgentMatch = /^\/v1\/admin\/keys\/([a-f0-9]+)\/agents\/ensure$/.exec(route);
  if (ensureAgentMatch && req.method === "POST") {
    const slotId = ensureAgentMatch[1]!;
    const resolvedId = keyPool.resolveSlotId(slotId);
    const target = keyPool.allManagedKeys().find((k) => k.slotId === resolvedId);
    if (!target) throw new GatewayError(`Key slot '${slotId}' not found.`, 404, "not_found");
    const body = await readJsonBody(req, 16_384);
    if (!isRecord(body)) {
      throw new GatewayError("JSON object expected.", 400, "invalid_request_error");
    }
    const upgrade = isRecord(body) && body.upgrade === true;
    if (upgrade) {
      const synced = await engine.syncCodingAgentForKey(
        target.rawKey,
        resolvedId,
        keyPool,
        target.proxyUrl,
        {
          mode: body.mode === "create" ? "create" : "upgrade",
          ...(typeof body.name === "string" && body.name.trim() ? { name: body.name.trim() } : {}),
          ...(typeof body.description === "string" && body.description.trim()
            ? { description: body.description.trim() }
            : {}),
          ...(typeof body.instructions === "string" && body.instructions.trim()
            ? { instructions: body.instructions.trim() }
            : {}),
          setAsDefault: body.setAsDefault !== false,
        },
      );
      const agents = await engine.listChatAgentsForKey(target.rawKey, target.proxyUrl).catch(() => []);
      sendJson(res, 200, {
        ok: true,
        slotId: resolvedId,
        chatAgentId: synced.agentId,
        action: synced.action,
        boundAsDefault: synced.boundAsDefault,
        ...(synced.previousName ? { previousName: synced.previousName } : {}),
        agents,
        keyPool: keyPool.statusSnapshot(),
      });
      return true;
    }
    const forceCreate = isRecord(body) && body.forceCreate === true;
    const chatAgentId = await engine.ensureCodingAgentForKey(
      target.rawKey,
      resolvedId,
      keyPool,
      target.proxyUrl,
      { forceCreate },
    );
    if (!chatAgentId) {
      throw new GatewayError(
        "Failed to list or create a custom AWS Quick agent for this credential.",
        502,
        "upstream_error",
      );
    }
    const agents = await engine.listChatAgentsForKey(target.rawKey, target.proxyUrl).catch(() => []);
    sendJson(res, 200, {
      ok: true,
      slotId: resolvedId,
      chatAgentId,
      agents,
      keyPool: keyPool.statusSnapshot(),
    });
    return true;
  }

  const updateAgentMatch = /^\/v1\/admin\/keys\/([a-f0-9]+)\/agents\/update$/.exec(route);
  if (updateAgentMatch && req.method === "POST") {
    const slotId = updateAgentMatch[1]!;
    const resolvedId = keyPool.resolveSlotId(slotId);
    const target = keyPool.allManagedKeys().find((k) => k.slotId === resolvedId);
    if (!target) throw new GatewayError(`Key slot '${slotId}' not found.`, 404, "not_found");
    const body = await readJsonBody(req, 32_768);
    if (!isRecord(body) || typeof body.agentId !== "string" || typeof body.instructions !== "string") {
      throw new GatewayError("`agentId` and `instructions` strings are required.", 400, "invalid_request_error");
    }
    if (typeof body.name === "string" && body.name.trim().length > 120) {
      throw new GatewayError("Agent `name` must be 120 characters or fewer.", 400, "invalid_request_error");
    }
    if (typeof body.description === "string" && body.description.trim().length > 500) {
      throw new GatewayError("Agent `description` must be 500 characters or fewer.", 400, "invalid_request_error");
    }
    if (body.instructions.trim().length > 16_000) {
      throw new GatewayError("Agent `instructions` must be 16,000 characters or fewer.", 400, "invalid_request_error");
    }
    const updated = await engine.updateAndPublishAgentForKey(
      target.rawKey,
      body.agentId,
      {
        instructions: body.instructions,
        ...(typeof body.name === "string" ? { name: body.name } : {}),
        ...(typeof body.description === "string" ? { description: body.description } : {}),
      },
      target.proxyUrl,
    );
    const prevBoundShortId = target.chatAgentId ? normalizeChatAgentShortId(target.chatAgentId) : "";
    const updatedShortId = normalizeChatAgentShortId(updated.agentId);
    const bindingChanged = body.setAsDefault === true && prevBoundShortId !== updatedShortId;
    if (body.setAsDefault === true) {
      keyPool.updateSlotMeta(resolvedId, { chatAgentId: updated.agentId, chatAgentAutoManaged: false });
    } else if (prevBoundShortId && prevBoundShortId === updatedShortId) {
      keyPool.updateSlotMeta(resolvedId, { chatAgentAutoManaged: false });
    }
    // Only invalidate manually when the binding did NOT change (in-place instruction update on existing agentId);
    // `updateSlotMeta` already emits `onSlotInvalidated` when `chatAgentId` changed.
    if (!bindingChanged) {
      engine.invalidateWarmSessionsForSlot(resolvedId, { keepStandby: true });
    }
    const agents = await engine.listChatAgentsForKey(target.rawKey, target.proxyUrl).catch(() => []);
    sendJson(res, 200, {
      ok: true,
      slotId: resolvedId,
      agentId: updated.agentId,
      agents,
      keyPool: keyPool.statusSnapshot(),
    });
    return true;
  }

  return false;
}
