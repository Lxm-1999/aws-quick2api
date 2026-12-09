import crypto from "node:crypto";
import { fetchViaOptionalProxy } from "../utils/proxy-agent.js";
import {
  deriveStableOutpostId,
  QUICK_APP_VERSION,
  QUICK_DESKTOP_USER_AGENT,
  resolveOAuthAccessToken,
  sleepWithAbort,
  type OAuthCredential,
} from "./oauth-token-store.js";
import type { CloudSessionMeta, QuickQuotaUsage } from "./types.js";

export function formatQbsErrorField(val: unknown): string {
  if (typeof val === "string") return val.replace(/\s+/g, " ").trim();
  if (val && typeof val === "object") {
    if (Array.isArray(val) ? val.length === 0 : Object.keys(val).length === 0) return "";
    try {
      return JSON.stringify(val).replace(/\s+/g, " ").trim();
    } catch {
      return "";
    }
  }
  return "";
}

export async function callOAuthQbsEvent(
  cred: OAuthCredential,
  path: string,
  httpMethod: "GET" | "POST" | "DELETE",
  bodyObj?: Record<string, unknown>,
  proxyUrl?: string,
  signal?: AbortSignal,
  extraQueryParams?: Record<string, string>,
): Promise<unknown> {
  let forceRefresh = false;
  let failedAccessToken: string | undefined;
  let refreshedOn401 = false;
  let lastErr: Error | undefined;
  const maxAttempts = 3;

  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    if (signal?.aborted) throw new Error(`qbs-event ${path} aborted by client.`);
    const { accessToken } = await resolveOAuthAccessToken(
      cred,
      forceRefresh,
      proxyUrl,
      failedAccessToken ? { failedAccessToken } : undefined,
    );
    forceRefresh = false;
    failedAccessToken = undefined;
    const surfaceType =
      process.platform === "win32" ? "QUICK_WORK_DESKTOP_WINDOWS" : "QUICK_WORK_DESKTOP_MAC";
    const outpostId = deriveStableOutpostId(cred.clientId);
    const workingSessionId = crypto.randomUUID();
    const resp = await fetchViaOptionalProxy(
      `https://${cred.wsHost}/integration/quick-work/qbs-event`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "User-Agent": QUICK_DESKTOP_USER_AGENT,
          Authorization: `Bearer ${accessToken}`,
          "x-amzn-qs-internal-trace-id": crypto.randomUUID(),
        },
        body: JSON.stringify({
          eventType: "invokeAgent",
          eventBody: {
            invokeAgent: {
              path,
              queryParams: {
                ...(extraQueryParams ?? {}),
                surfaceType,
                appVersion: QUICK_APP_VERSION,
                _method: httpMethod,
              },
              body: bodyObj ?? {},
              outpostId,
              workingSessionId,
            },
          },
        }),
        ...(signal ? { signal } : {}),
      },
      proxyUrl,
      { maxRetries: attempt === 0 ? 1 : 0 },
    );
    if (resp.status === 401 && !refreshedOn401) {
      await resp.text().catch(() => "");
      refreshedOn401 = true;
      forceRefresh = true;
      failedAccessToken = accessToken;
      attempt -= 1;
      continue;
    }
    const formatField = formatQbsErrorField;
    const readShortBodySummary = async (): Promise<string> => {
      try {
        const raw = (await resp.text()).replace(/\s+/g, " ").trim();
        return raw ? raw.slice(0, 220) : "";
      } catch {
        return "";
      }
    };
    if ((resp.status === 429 || resp.status >= 500) && attempt + 1 < maxAttempts) {
      const summary = await readShortBodySummary();
      lastErr = new Error(`qbs-event ${path} failed (${resp.status})${summary ? `: ${summary}` : ""}`);
      const jitterMs = 750 + Math.floor(Math.random() * 750);
      await sleepWithAbort(jitterMs * (attempt + 1), signal);
      continue;
    }
    if (!resp.ok) {
      const summary = await readShortBodySummary();
      const err = new Error(`qbs-event ${path} failed (${resp.status})${summary ? `: ${summary}` : ""}`);
      if (resp.status === 401 && refreshedOn401) {
        (err as Error & { oauthAlreadyRefreshed?: boolean }).oauthAlreadyRefreshed = true;
      }
      throw err;
    }
    let envelope: {
      errorMessage?: unknown;
      error?: unknown;
      eventResponse?: {
        invokeAgentResponse?:
          | string
          | { status?: number; statusCode?: number; body?: unknown; errorMessage?: unknown; error?: unknown };
      };
    };
    try {
      const envText = await resp.text();
      envelope = (envText.trim() ? JSON.parse(envText) : {}) as typeof envelope;
    } catch {
      throw new Error(`qbs-event ${path} returned malformed JSON envelope`);
    }
    const envErr = formatField(envelope?.errorMessage) || formatField(envelope?.error);
    if (envErr) {
      throw new Error(`qbs-event ${path} error: ${envErr.slice(0, 220)}`);
    }
    const rawInv = envelope?.eventResponse?.invokeAgentResponse;
    let apiResp:
      | { status?: number; statusCode?: number; body?: unknown; errorMessage?: unknown; error?: unknown }
      | undefined;
    if (typeof rawInv === "string") {
      try {
        apiResp = rawInv.trim() ? (JSON.parse(rawInv) as typeof apiResp) : undefined;
      } catch {
        throw new Error(`qbs-event ${path} returned malformed invokeAgentResponse payload`);
      }
    } else if (rawInv && typeof rawInv === "object") {
      apiResp = rawInv;
    }
    const innerStatus = typeof apiResp?.status === "number" ? apiResp.status : apiResp?.statusCode;
    const innerErr = formatField(apiResp?.errorMessage) || formatField(apiResp?.error);
    if (innerErr) {
      throw new Error(`qbs-event ${path} inner error: ${innerErr.slice(0, 220)}`);
    }
    if (typeof innerStatus === "number" && innerStatus >= 400) {
      const bodySnippet = formatField(apiResp?.body).slice(0, 220);
      if (innerStatus === 401 && !refreshedOn401) {
        refreshedOn401 = true;
        forceRefresh = true;
        failedAccessToken = accessToken;
        attempt -= 1;
        continue;
      }
      if ((innerStatus === 429 || innerStatus >= 500) && attempt + 1 < maxAttempts) {
        lastErr = new Error(`qbs-event ${path} failed (inner ${innerStatus})${bodySnippet ? `: ${bodySnippet}` : ""}`);
        const jitterMs = 750 + Math.floor(Math.random() * 750);
        await sleepWithAbort(jitterMs * (attempt + 1), signal);
        continue;
      }
      const err = new Error(`qbs-event ${path} failed (inner ${innerStatus})${bodySnippet ? `: ${bodySnippet}` : ""}`);
      if (innerStatus === 401 && refreshedOn401) {
        (err as Error & { oauthAlreadyRefreshed?: boolean }).oauthAlreadyRefreshed = true;
      }
      throw err;
    }
    if (typeof apiResp?.body === "string") {
      if (!apiResp.body.trim()) return {};
      try {
        return JSON.parse(apiResp.body);
      } catch {
        throw new Error(`qbs-event ${path} returned malformed body payload`);
      }
    }
    if (apiResp?.body && typeof apiResp.body === "object") {
      return apiResp.body;
    }
    return {};
  }
  throw lastErr ?? new Error(`qbs-event ${path} failed after retries`);
}

export async function fetchOAuthProfileUsage(
  cred: OAuthCredential,
  proxyUrl?: string,
): Promise<QuickQuotaUsage> {
  const data = await callOAuthQbsEvent(cred, "profile/usage", "GET", undefined, proxyUrl);
  return (data && typeof data === "object" ? data : {}) as QuickQuotaUsage;
}

export interface QuickModelSlotInfo {
  mode: string;
  label?: string;
  entitlement?: string;
}

export interface QuickAccountCapabilities {
  advancedModeEnabled: boolean;
  dynamicModelSlotsEnabled: boolean;
  autoModeEnabled: boolean;
  perChatModeEnabled: boolean;
  modelSlots?: QuickModelSlotInfo[];
  fetchedAt: string;
}

/**
 * Extracts non-PII routing/model capability flags from AWS Quick's `get_settings`
 * (`api/ws-rpc` frames or direct settings payload). Never persists user PII or secrets.
 */
export function parseQuickAccountCapabilities(raw: unknown): QuickAccountCapabilities | null {
  let obj: unknown = raw;
  if (typeof obj === "string") {
    try {
      obj = JSON.parse(obj);
    } catch {
      return null;
    }
  }
  if (!obj || typeof obj !== "object") return null;

  // Unwrap `api_response` `{ body: "{\"frames\":...}" }` envelope if present
  let record = obj as Record<string, unknown>;
  if (typeof record.body === "string") {
    try {
      const inner = JSON.parse(record.body);
      if (inner && typeof inner === "object") record = inner as Record<string, unknown>;
    } catch {
      // ignore malformed wrapper
    }
  }

  let settingsPayload: Record<string, unknown> | null = null;
  if (Array.isArray(record.frames)) {
    for (const frame of record.frames) {
      if (!frame || typeof frame !== "object") continue;
      const f = frame as Record<string, unknown>;
      if ((f.type === "settings" || f.type === "settings_updated") && f.payload && typeof f.payload === "object") {
        settingsPayload = f.payload as Record<string, unknown>;
        break;
      }
    }
  } else if (
    "advanced_mode_enabled" in record ||
    "dynamic_model_slots_enabled" in record ||
    "model_slots" in record ||
    "auto_mode_enabled" in record
  ) {
    settingsPayload = record;
  }

  if (!settingsPayload) return null;

  const rawSlotsObj = settingsPayload.model_slots;
  let modelSlots: QuickModelSlotInfo[] | undefined;
  if (rawSlotsObj && typeof rawSlotsObj === "object" && !Array.isArray(rawSlotsObj)) {
    const slotsArr = (rawSlotsObj as Record<string, unknown>).slots;
    if (Array.isArray(slotsArr)) {
      const parsed: QuickModelSlotInfo[] = [];
      for (const item of slotsArr) {
        if (!item || typeof item !== "object") continue;
        const s = item as Record<string, unknown>;
        const mode = typeof s.mode === "string" ? s.mode.trim() : "";
        if (!mode) continue;
        const label =
          typeof s.label === "string" && s.label.trim()
            ? s.label.trim().slice(0, 60)
            : typeof s.labelKey === "string" && s.labelKey.trim()
              ? s.labelKey.trim().slice(0, 60)
              : undefined;
        const entitlement =
          typeof s.entitlement === "string" && s.entitlement.trim()
            ? s.entitlement.trim().slice(0, 60)
            : undefined;
        parsed.push({
          mode: mode.slice(0, 32),
          ...(label ? { label } : {}),
          ...(entitlement ? { entitlement } : {}),
        });
      }
      if (parsed.length > 0) modelSlots = parsed;
    }
  }

  return {
    advancedModeEnabled: settingsPayload.advanced_mode_enabled === true,
    dynamicModelSlotsEnabled: settingsPayload.dynamic_model_slots_enabled === true,
    autoModeEnabled: settingsPayload.auto_mode_enabled === true,
    perChatModeEnabled: settingsPayload.per_chat_mode_enabled === true,
    ...(modelSlots ? { modelSlots } : {}),
    fetchedAt: new Date().toISOString(),
  };
}

/**
 * Fetches live account capability flags (`advanced_mode_enabled`, `model_slots`, `auto_mode_enabled`)
 * over HTTP `api/ws-rpc` (`get_settings`), avoiding any extra WebSocket connection or chat hot-path overhead.
 */
export async function fetchOAuthAccountSettings(
  cred: OAuthCredential,
  proxyUrl?: string,
): Promise<QuickAccountCapabilities | null> {
  const data = await callOAuthQbsEvent(
    cred,
    "api/ws-rpc",
    "POST",
    {
      type: "get_settings",
      payload: { profileGeneration: 0, settingsRequestId: "quick2api:1" },
    },
    proxyUrl,
  );
  return parseQuickAccountCapabilities(data);
}


export async function listOAuthCloudSessions(
  cred: OAuthCredential,
  limit = 50,
  proxyUrl?: string,
): Promise<CloudSessionMeta[]> {
  const data = (await callOAuthQbsEvent(
    cred,
    "api/ws-rpc",
    "POST",
    {
      type: "session_list",
      payload: { limit },
    },
    proxyUrl,
  )) as { frames?: Array<{ type?: string; payload?: { sessions?: CloudSessionMeta[] } }> };
  const frame = (data?.frames || []).find((f) => f.type === "session_list");
  return (frame?.payload?.sessions || []).map((s) => ({
    id: String(s.id),
    title: String(s.title || "(Untitled)"),
    created_at: Number(s.created_at || 0),
    updated_at: Number(s.updated_at || 0),
    message_count: Number(s.message_count || 0),
  }));
}

const SAFE_SESSION_ID_RE = /^[A-Za-z0-9_.:-]{1,200}$/;

/**
 * Soft-deletes a session (`DELETE store/sessions/{id}`). Note that soft-delete alone only
 * hides the session from lists; `purgeDeletedOAuthSessions(..., 0)` is required to erase messages.
 */
export async function softDeleteOAuthSession(
  cred: OAuthCredential,
  sessionId: string,
  proxyUrl?: string,
): Promise<{ deleted: boolean; deletedAt?: number }> {
  const cleanId = sessionId.trim();
  if (!cleanId || !SAFE_SESSION_ID_RE.test(cleanId) || /^\.+$/.test(cleanId)) {
    return { deleted: false };
  }
  try {
    const data = await callOAuthQbsEvent(
      cred,
      `store/sessions/${encodeURIComponent(cleanId)}`,
      "DELETE",
      undefined,
      proxyUrl,
    );
    const rec = data && typeof data === "object" && !Array.isArray(data) ? (data as Record<string, unknown>) : undefined;
    const deletedAt = typeof rec?.deleted_at === "number" ? rec.deleted_at : undefined;
    return { deleted: true, ...(deletedAt !== undefined ? { deletedAt } : {}) };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (/\b404\b/.test(msg)) return { deleted: true };
    throw err;
  }
}

/**
 * Hard-purges soft-deleted sessions (`POST store/sessions/purge`, `{ max_age_days }`).
 * With `maxAgeDays = 0`, permanently erases all soft-deleted sessions and their messages.
 */
export async function purgeDeletedOAuthSessions(
  cred: OAuthCredential,
  maxAgeDays = 0,
  proxyUrl?: string,
): Promise<{ purged: number }> {
  const days = Number.isFinite(maxAgeDays) ? Math.max(0, Math.trunc(maxAgeDays)) : 0;
  const data = await callOAuthQbsEvent(
    cred,
    "store/sessions/purge",
    "POST",
    { max_age_days: days },
    proxyUrl,
  );
  const rec = data && typeof data === "object" && !Array.isArray(data) ? (data as Record<string, unknown>) : undefined;
  const purged = typeof rec?.purged === "number" && Number.isFinite(rec.purged) ? rec.purged : 0;
  return { purged };
}

/**
 * Lists thread IDs from scheduled/task runs (`GET api/runs`) so `clear-cloud-sessions`
 * can also clean up task-stream / scheduled run threads not returned by `session_list`.
 */
export async function listOAuthRunThreadIds(
  cred: OAuthCredential,
  limit = 100,
  proxyUrl?: string,
): Promise<string[]> {
  const safeLimit = Number.isFinite(limit) ? Math.max(1, Math.min(200, Math.trunc(limit))) : 100;
  const data = await callOAuthQbsEvent(
    cred,
    "api/runs",
    "GET",
    undefined,
    proxyUrl,
    undefined,
    { limit: String(safeLimit) },
  );
  const rec = data && typeof data === "object" && !Array.isArray(data) ? (data as Record<string, unknown>) : undefined;
  const runs = Array.isArray(rec?.runs) ? rec.runs : [];
  const seen = new Set<string>();
  for (const item of runs) {
    const r = item && typeof item === "object" && !Array.isArray(item) ? (item as Record<string, unknown>) : undefined;
    const tid = typeof r?.thread_id === "string" ? r.thread_id.trim() : "";
    if (tid) seen.add(tid);
  }
  return [...seen];
}

export interface OAuthStoreSessionRow {
  id: string;
  session_type?: string | null;
  created_at?: unknown;
  updated_at?: unknown;
  message_count?: number;
  deleted_at?: unknown;
}

/**
 * Lists raw backing sessions (`GET store/sessions?limit=...`).
 * Unlike `api/ws-rpc session_list` and `GET api/runs`, this returns all backing rows,
 * including `session_type === "task"` threads whose anchor was deleted/rotated or that
 * rolled past `api/runs` pagination.
 */
export async function listOAuthStoreSessions(
  cred: OAuthCredential,
  limit = 200,
  proxyUrl?: string,
): Promise<OAuthStoreSessionRow[]> {
  const safeLimit = Number.isFinite(limit) ? Math.max(1, Math.min(200, Math.trunc(limit))) : 200;
  const data = await callOAuthQbsEvent(
    cred,
    "store/sessions",
    "GET",
    undefined,
    proxyUrl,
    undefined,
    { limit: String(safeLimit) },
  );
  const rec = data && typeof data === "object" && !Array.isArray(data) ? (data as Record<string, unknown>) : undefined;
  const list = Array.isArray(data)
    ? data
    : Array.isArray(rec?.sessions)
      ? rec.sessions
      : Array.isArray(rec?.items)
        ? rec.items
        : [];
  const out: OAuthStoreSessionRow[] = [];
  for (const item of list) {
    const row = item && typeof item === "object" && !Array.isArray(item) ? (item as Record<string, unknown>) : undefined;
    const id = typeof row?.id === "string" ? row.id.trim() : "";
    if (!id) continue;
    out.push({
      id,
      session_type: typeof row?.session_type === "string" ? row.session_type : null,
      created_at: row?.created_at,
      updated_at: row?.updated_at,
      message_count: typeof row?.message_count === "number" ? row.message_count : undefined,
      deleted_at: row?.deleted_at,
    });
  }
  return out;
}

