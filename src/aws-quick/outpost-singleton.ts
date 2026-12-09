import { GatewayError } from "../core/types.js";
import { assertSafeWsHost } from "./host-policy.js";
import { parseOAuthCredential, type OAuthCredential } from "./oauth-client.js";
import { OutpostHandle, normalizeOutpostToolDefinitions } from "./outpost-client.js";
import type { NormalizedTool } from "../core/types.js";
import { parseWebCurlOrCredential, type WebCookieCredential } from "./web-client.js";

export { assertSafeWsHost };

let sharedOutpost: OutpostHandle | null = null;
let startingPromise: Promise<OutpostHandle> | null = null;
let outpostLockChain: Promise<void> = Promise.resolve();

export async function getSharedOutpost(): Promise<OutpostHandle> {
  if (sharedOutpost) {
    if (sharedOutpost.isAlive()) return sharedOutpost;
    sharedOutpost = null;
  }
  if (startingPromise) return startingPromise;
  const port = Number(process.env.QUICKWORK_OUTPOST_PORT || 18780);
  const agentPath = process.env.QUICKWORK_AGENT_PATH?.trim() || undefined;
  startingPromise = OutpostHandle.start({ port, agentPath })
    .then((handle) => {
      sharedOutpost = handle;
      handle.onExit(() => {
        if (sharedOutpost === handle) {
          sharedOutpost = null;
        }
      });
      return handle;
    })
    .finally(() => {
      startingPromise = null;
    });
  return startingPromise;
}

/**
 * Serializes access to the shared `OutpostHandle` singleton so concurrent token-mode requests
 * never race on `setImportedToken(...)` and mix credentials across accounts.
 */
export async function withSharedOutpostLock<T>(fn: (outpost: OutpostHandle) => Promise<T>): Promise<T> {
  const prev = outpostLockChain;
  let release!: () => void;
  outpostLockChain = new Promise<void>((resolve) => {
    release = resolve;
  });
  await prev;
  try {
    const outpost = await getSharedOutpost();
    return await fn(outpost);
  } finally {
    release();
  }
}

export function stopSharedOutpost(): void {
  if (sharedOutpost) {
    sharedOutpost.stop();
    sharedOutpost = null;
  }
}

export function isLocalOutpostKey(key: string): boolean {
  const k = key.trim().toLowerCase();
  return k === "local-outpost" || k === "local" || k === "auto";
}

/**
 * Parses an imported AWS Quick credential string.
 * Supports:
 * 1. `local-outpost` (macOS Amazon Quick.app automatic local session)
 * 2. `web:<accountId>|<mbtc>|<cookie>` or pasted browser `Copy as cURL` from quick.aws.com (cross-platform)
 * 3. Raw `id_token` (`aoa...`), `wsHost|id_token`, or JSON `{"jwt":"...","wsHost":"..."}`
 */
export function parseQuickCredential(rawKey: string): {
  mode: "outpost" | "token" | "web" | "oauth";
  jwt?: string;
  wsHost?: string;
  outpostId?: string;
  web?: WebCookieCredential;
  oauth?: OAuthCredential;
} {
  const trimmed = rawKey.trim();
  if (isLocalOutpostKey(trimmed)) {
    return { mode: "outpost" };
  }
  if (trimmed.startsWith("oauth:")) {
    const oauthCred = parseOAuthCredential(trimmed);
    if (!oauthCred) {
      throw new GatewayError("Malformed `oauth:` credential payload.", 400, "invalid_api_key");
    }
    return { mode: "oauth", oauth: oauthCred };
  }
  const webCred = parseWebCurlOrCredential(trimmed);
  if (webCred) {
    return { mode: "web", web: webCred };
  }
  if (trimmed.startsWith("web:")) {
    throw new GatewayError("Malformed `web:` credential payload.", 400, "invalid_api_key");
  }
  if (trimmed.startsWith("{")) {
    try {
      const obj = JSON.parse(trimmed) as { jwt?: string; id_token?: string; wsHost?: string; ws_host?: string; outpostId?: string };
      return {
        mode: "token",
        jwt: obj.jwt || obj.id_token || "",
        wsHost: obj.wsHost || obj.ws_host,
        outpostId: obj.outpostId,
      };
    } catch {
      // fall through
    }
  }
  if (trimmed.includes("|")) {
    const [wsHost, jwt, outpostId] = trimmed.split("|");
    return { mode: "token", wsHost: wsHost.trim(), jwt: (jwt || "").trim(), outpostId: outpostId?.trim() };
  }
  return { mode: "token", jwt: trimmed };
}

// ---- Outpost local tools (headless agent `/local/*` endpoints) ----

function envFlag(raw: string | undefined): boolean | undefined {
  const v = (raw || '').trim().toLowerCase();
  if (v === 'true' || v === '1' || v === 'on' || v === 'yes') return true;
  if (v === 'false' || v === '0' || v === 'off' || v === 'no') return false;
  return undefined;
}

/** `OUTPOST_LOCAL_TOOLS_ENABLED` — merge the agent's local tool schemas into the bridge. Unset = off (upstream behavior). */
export function isOutpostLocalToolsEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return envFlag(env.OUTPOST_LOCAL_TOOLS_ENABLED) === true;
}

/** `OUTPOST_LOCAL_TOOLS_EXECUTE` — gateway executes model-emitted outpost calls. Requires ENABLED; defaults on with it. */
export function isOutpostLocalToolsExecuteEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return isOutpostLocalToolsEnabled(env) && envFlag(env.OUTPOST_LOCAL_TOOLS_EXECUTE) !== false;
}

/**
 * Tiny TTL cache for outpost tool discovery. A cold agent takes ~10s to answer, so results are
 * cached briefly and failures are negatively cached so every request does not re-pay a failed spawn.
 * `forceRefresh` drops the cache but never an in-flight load: the agent binds a fixed port and a
 * second concurrent spawn dies with `OSError 10048`.
 */
export function createOutpostLocalToolCache(
  loader: () => Promise<NormalizedTool[]>,
  ttlMs = 5_000,
  failureTtlMs = 0,
): {
  get(options?: { forceRefresh?: boolean }): Promise<NormalizedTool[]>;
  invalidate(): void;
  loadCount(): number;
} {
  let cache: { tools: NormalizedTool[]; expiresAt: number } | null = null;
  let failure: { error: unknown; expiresAt: number } | null = null;
  let inFlight: Promise<NormalizedTool[]> | null = null;
  let loads = 0;
  return {
    invalidate() {
      cache = null;
      failure = null;
      inFlight = null;
    },
    loadCount() {
      return loads;
    },
    async get(options) {
      if (options?.forceRefresh) {
        cache = null;
        failure = null;
      }
      if (inFlight) return inFlight;
      if (failure && failure.expiresAt > Date.now()) throw failure.error;
      if (cache && cache.expiresAt > Date.now()) return cache.tools;
      loads += 1;
      inFlight = (async () => {
        try {
          const tools = await loader();
          cache = { tools, expiresAt: Date.now() + ttlMs };
          failure = null;
          return tools;
        } catch (err) {
          if (failureTtlMs > 0) failure = { error: err, expiresAt: Date.now() + failureTtlMs };
          throw err;
        } finally {
          inFlight = null;
        }
      })();
      return inFlight;
    },
  };
}

const OUTPOST_DISCOVERY_FAILURE_TTL_MS = 15_000;
let sharedToolCache: ReturnType<typeof createOutpostLocalToolCache> | undefined;

function sharedOutpostToolCache(): ReturnType<typeof createOutpostLocalToolCache> {
  if (!sharedToolCache) {
    sharedToolCache = createOutpostLocalToolCache(
      () =>
        withSharedOutpostLock(async (outpost) => {
          const response = await outpost.listLocalTools();
          return normalizeOutpostToolDefinitions(response.tools);
        }),
      5_000,
      OUTPOST_DISCOVERY_FAILURE_TTL_MS,
    );
  }
  return sharedToolCache;
}

/** Normalized local tool definitions exposed by the shared outpost agent. */
export async function getOutpostLocalToolDefinitions(options?: { forceRefresh?: boolean }): Promise<NormalizedTool[]> {
  return sharedOutpostToolCache().get(options);
}

/** Drop the shared discovery cache so the next read re-probes the agent. */
export function invalidateOutpostLocalToolCache(): void {
  sharedToolCache?.invalidate();
}

/**
 * Invokes a local tool through the shared agent. Deliberately NOT under `withSharedOutpostLock`:
 * that mutex serializes token import + SNCS session reads; `/local/*` authenticates with the
 * agent's fixed instance token, and serializing it queued every tool call behind one global lock.
 */
export async function invokeOutpostLocalTool(
  toolName: string,
  args: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<unknown> {
  const outpost = await getSharedOutpost();
  return outpost.invokeLocalTool(toolName, args, signal);
}
