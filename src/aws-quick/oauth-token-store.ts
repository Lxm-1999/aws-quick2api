import crypto from "node:crypto";
import type http from "node:http";
import WebSocket from "ws";
import { fetchViaOptionalProxy, getProxyAgent, resolveEffectiveProxyUrl } from "../utils/proxy-agent.js";
import { decodeCloudOutputFrame, drainEventStream, encodeCloudInputFrame } from "./event-stream-cbor.js";
import { sanitizeAwsQuickWsHost } from "./host-policy.js";

export { sanitizeAwsQuickWsHost };

export interface OAuthCredential {
  region: string;
  issuerUrl: string;
  wsHost: string;
  clientId: string;
  clientSecret: string;
  refreshToken: string;
  accessToken?: string;
  expiresAt?: number; // epoch ms
  accountId?: string;
  email?: string;
  name?: string;
}

export interface OAuthUserIdentity {
  email?: string;
  name?: string;
  accountId?: string;
}

export interface PendingOAuthFlow {
  flowId: string;
  region: string;
  issuerUrl: string;
  wsHost: string;
  accountId?: string;
  clientId: string;
  clientSecret: string;
  redirectUri: string;
  codeVerifier: string;
  state: string;
  authUrl: string;
  createdAt: number;
  status: "pending" | "completed" | "error";
  error?: string;
  credential?: OAuthCredential;
  proxyUrl?: string;
  server?: http.Server;
}

interface CachedOAuthTokenEntry {
  accessToken: string;
  refreshToken: string;
  expiresAt: number;
  lastRefreshedAt?: number;
  supersededRefreshTokens?: Set<string>;
}

const tokenCache = new Map<string, CachedOAuthTokenEntry>();
const inFlightRefresh = new Map<string, Promise<{ accessToken: string; expiresAt: number; rotatedRefreshToken?: string }>>();
const identityCache = new Map<string, OAuthUserIdentity>();
const identityNegativeCache = new Map<string, number>();
const IDENTITY_NEGATIVE_CACHE_TTL_MS = 60_000;
const IDENTITY_WS_TIMEOUT_MS = 2_200;
const IDENTITY_WS_PROXY_TIMEOUT_MS = 6_000;

export function seedOAuthTokenCacheEntry(clientId: string, entry: { accessToken: string; refreshToken: string; expiresAt: number }): void {
  tokenCache.set(clientId, { ...entry });
}

export function cacheOAuthUserIdentity(clientId: string, info: OAuthUserIdentity): void {
  if (!clientId) return;
  const prev = identityCache.get(clientId) || {};
  const next: OAuthUserIdentity = {
    ...(prev.email ? { email: prev.email } : {}),
    ...(prev.name ? { name: prev.name } : {}),
    ...(prev.accountId ? { accountId: prev.accountId } : {}),
    ...(info.email?.trim() ? { email: info.email.trim() } : {}),
    ...(info.name?.trim() ? { name: info.name.trim() } : {}),
    ...(info.accountId?.trim() ? { accountId: info.accountId.trim() } : {}),
  };
  if (next.email && next.accountId) {
    identityNegativeCache.delete(clientId);
  }
  if (next.email || next.name || next.accountId) {
    identityCache.set(clientId, next);
  }
}

export function getCachedOAuthUserIdentity(clientId: string): OAuthUserIdentity | undefined {
  return identityCache.get(clientId);
}

const tokenCacheGeneration = new Map<string, number>();
const supersededRefreshTokensByClient = new Map<string, Set<string>>();

function bumpTokenCacheGeneration(clientId: string): number {
  const next = (tokenCacheGeneration.get(clientId) ?? 0) + 1;
  tokenCacheGeneration.set(clientId, next);
  return next;
}

export function evictOAuthTokenCache(clientId: string): void {
  if (!clientId) return;
  bumpTokenCacheGeneration(clientId);
  inFlightRefresh.delete(clientId);
  tokenCache.delete(clientId);
  supersededRefreshTokensByClient.delete(clientId);
  identityCache.delete(clientId);
  identityNegativeCache.delete(clientId);
}

export function syncOAuthTokenCacheFromCredential(cred: OAuthCredential): void {
  if (!cred?.clientId) return;
  bumpTokenCacheGeneration(cred.clientId);
  inFlightRefresh.delete(cred.clientId);
  identityNegativeCache.delete(cred.clientId);
  if (cred.email || cred.name || cred.accountId) {
    cacheOAuthUserIdentity(cred.clientId, {
      ...(cred.email ? { email: cred.email } : {}),
      ...(cred.name ? { name: cred.name } : {}),
      ...(cred.accountId ? { accountId: cred.accountId } : {}),
    });
  }
  const existingSuperseded = supersededRefreshTokensByClient.get(cred.clientId);
  if (cred.refreshToken && existingSuperseded) {
    existingSuperseded.delete(cred.refreshToken);
  }
  if (cred.accessToken && typeof cred.expiresAt === "number" && cred.expiresAt > Date.now() + 60_000) {
    tokenCache.set(cred.clientId, {
      accessToken: cred.accessToken,
      refreshToken: cred.refreshToken,
      expiresAt: cred.expiresAt,
      ...(existingSuperseded && existingSuperseded.size > 0
        ? { supersededRefreshTokens: new Set(existingSuperseded) }
        : {}),
    });
  } else {
    tokenCache.delete(cred.clientId);
  }
}

/**
 * Performs a single lightweight official WebSocket `session_connect` handshake to read the
 * server-pushed `connected.payload.user` profile (`email`, `name`, `aws_account_id`).
 * Results are cached per `clientId` so repeated quota syncs never open extra sockets.
 */
export async function fetchOAuthUserIdentity(
  cred: OAuthCredential,
  proxyUrl?: string,
): Promise<OAuthUserIdentity | null> {
  const cached = identityCache.get(cred.clientId);
  if (cached?.email && cached.accountId) return cached;
  const fallbackEmail = cached?.email || cred.email?.trim() || undefined;
  const fallbackName = cached?.name || cred.name?.trim() || undefined;
  const fallbackAccountId = cached?.accountId || cred.accountId?.trim() || undefined;
  const fallback: OAuthUserIdentity | null =
    fallbackEmail || fallbackName || fallbackAccountId
      ? {
          ...(fallbackEmail ? { email: fallbackEmail } : {}),
          ...(fallbackName ? { name: fallbackName } : {}),
          ...(fallbackAccountId ? { accountId: fallbackAccountId } : {}),
        }
      : null;
  if (cred.email && cred.name && cred.accountId) {
    const info: OAuthUserIdentity = {
      email: cred.email,
      name: cred.name,
      accountId: cred.accountId,
    };
    identityNegativeCache.delete(cred.clientId);
    identityCache.set(cred.clientId, info);
    return info;
  }
  const negUntil = identityNegativeCache.get(cred.clientId);
  if (negUntil && negUntil > Date.now()) {
    return fallback;
  }

  try {
    const tok = await resolveOAuthAccessToken(cred, false, proxyUrl);
    const outpostId = deriveStableOutpostId(cred.clientId);
    const workingSessionId = crypto.randomUUID();
    const surfaceType = process.platform === "win32" ? "QUICK_WORK_DESKTOP_WINDOWS" : "QUICK_WORK_DESKTOP_MAC";
    const replayContext = `v1;setup;${crypto.randomBytes(32).toString("base64url")}`;
    const qs = new URLSearchParams({
      surfaceType,
      token: tok.accessToken,
      outpostId,
      workingSessionId,
      replayContext,
      channel: "prod",
    });
    const wsUrl = `wss://${cred.wsHost}/streaming/quickwork-chat-bidirectional-stream?${qs.toString()}`;
    const effectiveProxy = resolveEffectiveProxyUrl(proxyUrl, `https://${cred.wsHost}/`);
    const agent = getProxyAgent(effectiveProxy);
    const probeTimeoutMs = effectiveProxy ? IDENTITY_WS_PROXY_TIMEOUT_MS : IDENTITY_WS_TIMEOUT_MS;
    const handshakeTimeoutMs = Math.max(2_000, probeTimeoutMs - 200);

    const user = await new Promise<OAuthUserIdentity | null>((resolve) => {
      let settled = false;
      let buf: Buffer = Buffer.alloc(0);
      const ws = new WebSocket(wsUrl, {
        ...(agent ? { agent } : {}),
        headers: {
          "User-Agent": QUICK_DESKTOP_USER_AGENT,
          Authorization: `Bearer ${tok.accessToken}`,
          "x-amzn-qs-internal-trace-id": crypto.randomUUID(),
          "X-Surface-Type": surfaceType,
          "X-Outpost-Id": outpostId,
          "X-Agent-Service-Type": "UNIFIED_QUICK",
          "X-Working-Session-Id": workingSessionId,
        },
        handshakeTimeout: handshakeTimeoutMs,
      });
      ws.on("error", () => { });
      const finish = (val: OAuthUserIdentity | null) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        ws.on("error", () => { });
        try { ws.close(); } catch { }
        resolve(val);
      };
      const timer = setTimeout(() => finish(null), probeTimeoutMs);
      timer.unref?.();
      ws.once("open", () => {
        try {
          ws.send(
            encodeCloudInputFrame({
              type: "session_connect",
              payload: {
                actor_id: "",
                surfaceType,
                outpostId,
                appVersion: QUICK_APP_VERSION,
                acp_first_text: 1,
                user_notification: 1,
                subtask_progress: 1,
                external_agent_sign_in: 1,
                recents_promotion: 1,
              },
            }),
          );
        } catch {
          finish(null);
        }
      });
      ws.on("message", (data) => {
        try {
          const chunk = Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer);
          buf = Buffer.concat([buf, chunk]);
          const drained = drainEventStream(buf);
          buf = buf.subarray(drained.consumed);
          for (const frame of drained.messages) {
            const dec = decodeCloudOutputFrame(frame);
            if (dec?.type === "event" && dec.data && typeof dec.data === "object") {
              const inner = dec.data as { type?: string; payload?: { user?: Record<string, unknown> } };
              if (inner.type === "connected") {
                const u = inner.payload?.user;
                const email = typeof u?.email === "string" && u.email.trim() ? u.email.trim() : undefined;
                const name = typeof u?.name === "string" && u.name.trim() ? u.name.trim() : undefined;
                const accountId = typeof u?.aws_account_id === "string" && u.aws_account_id.trim()
                  ? u.aws_account_id.trim()
                  : undefined;
                if (email || name || accountId) {
                  const info: OAuthUserIdentity = {
                    ...(email ? { email } : {}),
                    ...(name ? { name } : {}),
                    ...(accountId ? { accountId } : {}),
                  };
                  cacheOAuthUserIdentity(cred.clientId, info);
                  finish(info);
                  return;
                }
                finish(null);
                return;
              }
            }
          }
        } catch {
          finish(null);
        }
      });
      ws.once("error", () => finish(null));
      ws.once("close", () => finish(null));
    });
    const merged: OAuthUserIdentity | null = user
      ? {
          ...(fallback ?? {}),
          ...user,
        }
      : fallback;
    if (merged && (merged.email || merged.name || merged.accountId) && cred.clientId) {
      cacheOAuthUserIdentity(cred.clientId, merged);
    }
    if ((!merged?.email || !merged?.accountId) && cred.clientId) {
      identityNegativeCache.set(cred.clientId, Date.now() + IDENTITY_NEGATIVE_CACHE_TTL_MS);
    }
    return merged;
  } catch {
    if (cred.clientId) {
      identityNegativeCache.set(cred.clientId, Date.now() + IDENTITY_NEGATIVE_CACHE_TTL_MS);
    }
    return fallback;
  }
}

export const QUICK_APP_VERSION = process.env.AWS_QUICK_APP_VERSION?.trim() || "1.2.4759";
export const QUICK_DESKTOP_USER_AGENT =
  process.platform === "win32"
    ? `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) AWSQuick/${QUICK_APP_VERSION} Chrome/150.0.7871.250 Electron/43.8.7 Safari/537.36`
    : `Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) AWSQuick/${QUICK_APP_VERSION} Chrome/150.0.7871.250 Electron/43.8.7 Safari/537.36`;

/**
 * Derives a deterministic RFC 4122 UUID v4 outpostId from `clientId` so each credential
 * presents a stable UUID-formatted device identifier across reconnects.
 */
export function deriveStableOutpostId(clientId: string): string {
  const hash = crypto.createHash("sha256").update(`aws-quick-outpost:${clientId}`).digest();
  hash[6] = (hash[6]! & 0x0f) | 0x40;
  hash[8] = (hash[8]! & 0x3f) | 0x80;
  const hex = hash.subarray(0, 16).toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

/**
 * Optional environment defaults for single-tenant or enterprise SSO deployments.
 * By default, each AWS Quick account discovers its own `issuerUrl`, `wsHost`, `region`, and `accountId`
 * via `buildOAuthDiscoveryUrl()` + `parseOAuthDiscoveryCallback()`.
 */
export const DEFAULT_OAUTH_ISSUER_URL = process.env.DEFAULT_OAUTH_ISSUER_URL?.trim() || "";
export const DEFAULT_OAUTH_WS_HOST = process.env.DEFAULT_OAUTH_WS_HOST?.trim() || "";

export function base64Url(buf: Buffer): string {
  return buf.toString("base64url");
}

export function serializeOAuthCredential(cred: OAuthCredential): string {
  return `oauth:${Buffer.from(JSON.stringify(cred), "utf8").toString("base64url")}`;
}

export function parseOAuthCredential(raw: string): OAuthCredential | null {
  const trimmed = raw.trim();
  if (!trimmed.startsWith("oauth:")) return null;
  try {
    const json = Buffer.from(trimmed.slice(6), "base64url").toString("utf8");
    const obj = JSON.parse(json) as Partial<OAuthCredential>;
    if (!obj.clientId || !obj.clientSecret || !obj.refreshToken || !obj.wsHost) return null;
    const wsHost = sanitizeAwsQuickWsHost(obj.wsHost);
    return {
      region: obj.region || "us-east-1",
      issuerUrl: obj.issuerUrl || "",
      wsHost,
      clientId: obj.clientId,
      clientSecret: obj.clientSecret,
      refreshToken: obj.refreshToken,
      ...(obj.accessToken ? { accessToken: obj.accessToken } : {}),
      ...(typeof obj.expiresAt === "number" ? { expiresAt: obj.expiresAt } : {}),
      ...(obj.accountId ? { accountId: obj.accountId } : {}),
      ...(obj.email ? { email: obj.email } : {}),
      ...(obj.name ? { name: obj.name } : {}),
    };
  } catch {
    return null;
  }
}

const AWS_REGION_RE = /^[a-z]{2}(?:-[a-z]+)+-\d+$/;


export function oidcBaseUrl(region: string): string {
  const clean = region.trim();
  if (!AWS_REGION_RE.test(clean)) {
    throw new Error(`Invalid AWS region: ${clean}`);
  }
  return `https://oidc.${clean}.amazonaws.com`;
}

export function extractEmailFromIdToken(idToken?: string | null): string | undefined {
  if (!idToken || typeof idToken !== "string") return undefined;
  const parts = idToken.split(".");
  if (parts.length !== 3) return undefined;
  try {
    const claims = JSON.parse(Buffer.from(parts[1]!, "base64url").toString("utf8")) as Record<string, unknown>;
    for (const k of ["email", "preferred_username", "upn"]) {
      const v = claims[k];
      if (typeof v === "string" && v.trim() && v.includes("@")) return v.trim();
    }
  } catch { }
  return undefined;
}

export function extractNameFromIdToken(idToken?: string | null): string | undefined {
  if (!idToken || typeof idToken !== "string") return undefined;
  const parts = idToken.split(".");
  if (parts.length !== 3) return undefined;
  try {
    const claims = JSON.parse(Buffer.from(parts[1]!, "base64url").toString("utf8")) as Record<string, unknown>;
    for (const k of ["name", "given_name"]) {
      const v = claims[k];
      if (typeof v === "string" && v.trim() && !v.includes("@")) return v.trim();
    }
  } catch { }
  return undefined;
}

export interface OAuthRefreshRotationEvent {
  clientId: string;
  rotatedRefreshToken: string;
  accessToken: string;
  expiresAt: number;
}

export type OAuthRefreshRotationListener = (ev: OAuthRefreshRotationEvent) => void;

const refreshRotationListeners = new Set<OAuthRefreshRotationListener>();

/**
 * Registers a listener invoked whenever AWS OIDC returns a rotated `refreshToken`.
 * Returns an unsubscribe function.
 */
export function onOAuthRefreshTokenRotated(listener: OAuthRefreshRotationListener): () => void {
  refreshRotationListeners.add(listener);
  return () => {
    refreshRotationListeners.delete(listener);
  };
}

/**
 * Returns the latest cached `accessToken` expiry timestamp (ms) for an OAuth `clientId`, if present.
 */
export function getCachedOAuthTokenExpiry(clientId: string): number | undefined {
  return tokenCache.get(clientId)?.expiresAt;
}

const PERMANENT_OAUTH_REVOCATION_RE =
  /invalid_grant|invalid_client|unauthorized_client|expired_token|access_denied|invalid refresh token/i;

const ACCOUNT_SUSPENDED_ERROR_RE =
  /sso-oauth:CreateToken|anonymous is not authorized to perform:\s*sso-oauth|account\s+(?:is\s+)?(?:suspended|on\s+hold)/i;

/**
 * Returns true when an error message indicates the AWS account itself was suspended / placed on hold
 * by AWS fraud prevention (e.g. `403 User: anonymous is not authorized to perform: sso-oauth:CreateToken`).
 * Unlike `invalid_grant`, re-authorizing OAuth will not revive a suspended account.
 */
export function isAccountSuspendedError(detail: string | undefined): boolean {
  return Boolean(detail && ACCOUNT_SUSPENDED_ERROR_RE.test(detail));
}

/**
 * Returns true when an error message indicates the 90-day OAuth refresh token / client registration
 * itself is permanently revoked or expired (requiring explicit user re-authorization, not retries).
 */
export function isPermanentOAuthRevocationError(detail: string | undefined): boolean {
  return Boolean(detail && PERMANENT_OAUTH_REVOCATION_RE.test(detail));
}

/**
 * Resolve a valid `accessToken` for an `OAuthCredential`, automatically refreshing via
 * `POST https://oidc.<region>.amazonaws.com/token` (`grantType: "refresh_token"`) whenever expired.
 */
export async function resolveOAuthAccessToken(
  cred: OAuthCredential,
  forceRefresh = false,
  proxyUrl?: string,
  opts?: { failedAccessToken?: string },
): Promise<{ accessToken: string; expiresAt: number; rotatedRefreshToken?: string }> {
  const now = Date.now();
  let cached = tokenCache.get(cred.clientId);
  const rememberedSuperseded = supersededRefreshTokensByClient.get(cred.clientId);
  if (cached && cred.refreshToken && cred.refreshToken !== cached.refreshToken) {
    // Only preserve `cached.refreshToken` when `cred.refreshToken` was superseded by an in-memory
    // OIDC rotation on this clientId; otherwise `cred` is a newer re-imported credential and must
    // never be poisoned by an older/dead cached refreshToken.
    const isSuperseded = Boolean(
      cached.supersededRefreshTokens?.has(cred.refreshToken) || rememberedSuperseded?.has(cred.refreshToken),
    );
    if (!isSuperseded) {
      bumpTokenCacheGeneration(cred.clientId);
      inFlightRefresh.delete(cred.clientId);
      if (cred.accessToken && typeof cred.expiresAt === "number" && cred.expiresAt > now + 60_000) {
        cached = {
          accessToken: cred.accessToken,
          refreshToken: cred.refreshToken,
          expiresAt: cred.expiresAt,
        };
        tokenCache.set(cred.clientId, cached);
      } else {
        tokenCache.delete(cred.clientId);
        cached = undefined;
      }
    }
  }

  // Deduplicate concurrent 401 force-refresh bursts on the same slot once a fresh token is already in cache.
  if (forceRefresh && cached?.accessToken && cached.expiresAt > now + 300_000) {
    if (opts?.failedAccessToken && cached.accessToken !== opts.failedAccessToken) {
      return { accessToken: cached.accessToken, expiresAt: cached.expiresAt };
    }
    if (
      !opts?.failedAccessToken &&
      typeof cached.lastRefreshedAt === "number" &&
      now - cached.lastRefreshedAt < 3_000
    ) {
      return { accessToken: cached.accessToken, expiresAt: cached.expiresAt };
    }
  }

  const currentAccess = cached?.accessToken || cred.accessToken;
  const currentRefresh = cached?.refreshToken || cred.refreshToken;
  const currentExpiry = cached?.expiresAt || cred.expiresAt || 0;

  const startRefresh = (): Promise<{ accessToken: string; expiresAt: number; rotatedRefreshToken?: string }> => {
    const existing = inFlightRefresh.get(cred.clientId);
    if (existing) return existing;

    const startedGen = tokenCacheGeneration.get(cred.clientId) ?? 0;
    const refreshPromise = (async () => {
      let resp!: Awaited<ReturnType<typeof fetchViaOptionalProxy>>;
      let text = "";
      for (let attempt = 0; attempt < 2; attempt++) {
        // Non-idempotent single-use refresh_token POST must NEVER auto-retry on transport reset
        // (maxRetries: 0), because AWS OIDC may have already rotated the token before the proxy dropped TCP.
        resp = await fetchViaOptionalProxy(
          `${oidcBaseUrl(cred.region)}/token`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              clientId: cred.clientId,
              clientSecret: cred.clientSecret,
              grantType: "refresh_token",
              refreshToken: currentRefresh,
            }),
          },
          proxyUrl,
          { maxRetries: 0 },
        );
        text = await resp.text();
        if ((resp.status === 429 || resp.status >= 500) && attempt < 1) {
          await sleepWithAbort(350 + Math.floor(Math.random() * 200));
          continue;
        }
        break;
      }
      if (!resp.ok) {
        if (resp.status === 400 || resp.status === 401 || isPermanentOAuthRevocationError(text)) {
          const curCached = tokenCache.get(cred.clientId);
          if (curCached && curCached.refreshToken === currentRefresh) {
            // Preserve superseded refresh token history across transient cache clear so concurrent callers
            // holding pre-rotation snapshots do not replay revoked single-use refresh tokens.
            if (curCached.supersededRefreshTokens && curCached.supersededRefreshTokens.size > 0) {
              const saved = supersededRefreshTokensByClient.get(cred.clientId) ?? new Set<string>();
              for (const tok of curCached.supersededRefreshTokens) saved.add(tok);
              supersededRefreshTokensByClient.set(cred.clientId, saved);
            }
            tokenCache.delete(cred.clientId);
          }
        }
        throw new Error(`OIDC refresh_token failed (${resp.status}): ${text.slice(0, 240)}`);
      }
      const data = JSON.parse(text) as {
        accessToken?: string;
        refreshToken?: string;
        expiresIn?: number;
      };
      if (!data.accessToken) {
        throw new Error("OIDC refresh response missing accessToken.");
      }
      const nextRefresh = data.refreshToken || currentRefresh;
      const refreshedAt = Date.now();
      const nextExpiry = refreshedAt + Math.max(300, Number(data.expiresIn || 3600)) * 1000;
      const superseded = new Set<string>([
        ...(cached?.supersededRefreshTokens ?? []),
        ...(supersededRefreshTokensByClient.get(cred.clientId) ?? []),
      ]);
      if (cred.refreshToken && cred.refreshToken !== nextRefresh) superseded.add(cred.refreshToken);
      if (currentRefresh && currentRefresh !== nextRefresh) superseded.add(currentRefresh);
      superseded.delete(nextRefresh);
      while (superseded.size > 16) {
        const oldest = superseded.values().next().value;
        if (oldest === undefined) break;
        superseded.delete(oldest);
      }
      if ((tokenCacheGeneration.get(cred.clientId) ?? 0) === startedGen) {
        if (superseded.size > 0) {
          supersededRefreshTokensByClient.set(cred.clientId, new Set(superseded));
        }
        tokenCache.set(cred.clientId, {
          accessToken: data.accessToken,
          refreshToken: nextRefresh,
          expiresAt: nextExpiry,
          lastRefreshedAt: refreshedAt,
          ...(superseded.size > 0 ? { supersededRefreshTokens: superseded } : {}),
        });
      }
      const rotated = Boolean(data.refreshToken && data.refreshToken !== currentRefresh);
      if (rotated && data.refreshToken) {
        const ev: OAuthRefreshRotationEvent = {
          clientId: cred.clientId,
          rotatedRefreshToken: data.refreshToken,
          accessToken: data.accessToken,
          expiresAt: nextExpiry,
        };
        for (const listener of refreshRotationListeners) {
          try {
            listener(ev);
          } catch {
            // Never fail token resolution if persistence listener errors
          }
        }
      }
      return {
        accessToken: data.accessToken,
        expiresAt: nextExpiry,
        ...(data.refreshToken && data.refreshToken !== cred.refreshToken
          ? { rotatedRefreshToken: data.refreshToken }
          : {}),
      };
    })().finally(() => {
      inFlightRefresh.delete(cred.clientId);
    });

    inFlightRefresh.set(cred.clientId, refreshPromise);
    return refreshPromise;
  };

  if (!forceRefresh && currentAccess && currentExpiry > now + 300_000) {
    // Proactive non-blocking background refresh when within 15 minutes of expiry so live turns
    // never stall 0.7s-2.7s waiting for an inline OIDC token round-trip.
    if (currentExpiry < now + 900_000 && !inFlightRefresh.has(cred.clientId)) {
      void startRefresh().catch(() => { });
    }
    return { accessToken: currentAccess, expiresAt: currentExpiry };
  }

  return startRefresh();
}

export async function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) throw new Error("Operation aborted by client.");
  await new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(t);
      reject(new Error("Operation aborted by client."));
    };
    const t = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}
