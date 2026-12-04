import net from "node:net";
import { parseOAuthCredential, type OAuthCredential } from "./oauth-client.js";
import {
  normalizeOutpostToolDefinitions,
  OutpostHandle,
  type OutpostLocalToolsResponse,
} from "./outpost-client.js";
import type { NormalizedTool } from "../core/types.js";
import { parseWebCurlOrCredential, type WebCookieCredential } from "./web-client.js";

let sharedOutpost: OutpostHandle | null = null;
let startingPromise: Promise<OutpostHandle> | null = null;
let outpostLockChain: Promise<void> = Promise.resolve();

const ALLOWED_WS_HOST_RE = /^(?:[a-z0-9-]+\.)+(?:plato\.ai\.aws\.dev|quick\.aws\.com|quicksight\.aws\.amazon\.com|aws\.dev)$/i;

/**
 * Validates that an upstream AWS Quick WebSocket/API host belongs to an official AWS Quick domain.
 * Prevents SSRF / Bearer JWT exfiltration via crafted `wsHost|jwt` or JSON credentials.
 */
export function assertSafeWsHost(rawHost: string | undefined): string {
  const host = (rawHost || "").trim().toLowerCase().replace(/\.$/, "");
  if (!host || host.length > 253 || net.isIP(host) || !ALLOWED_WS_HOST_RE.test(host)) {
    throw new Error(`Blocked untrusted AWS Quick wsHost: "${rawHost || ""}"`);
  }
  return host;
}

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

/** Normalized local tool definitions exposed by the shared outpost agent. */
export async function getOutpostLocalToolDefinitions(
  options?: { forceRefresh?: boolean },
): Promise<NormalizedTool[]> {
  return sharedOutpostToolCache().get(options);
}

/**
 * Run a LOCAL-tool request against the shared agent.
 *
 * Deliberately NOT under `withSharedOutpostLock`. That mutex exists to serialise
 * `setImportedToken()` + `getSncsSession()`, because two token-mode requests could otherwise swap
 * credentials mid-flight and mix accounts. Local tool traffic never touches either: every `/local/*`
 * request authenticates with the agent's own `instanceToken`, fixed at spawn. Serialising it anyway
 * queued every local call behind one global mutex — measured 2026-12-03: a single `run_python` with a
 * 4s sleep held it for 10.9s and two concurrent `list_tools` each waited 10.59s.
 * `getSharedOutpost()` coalesces concurrent starts on its own, so no extra guard is needed here.
 */
async function withSharedOutpostForLocalTool<T>(fn: (outpost: OutpostHandle) => Promise<T>): Promise<T> {
  const outpost = await getSharedOutpost();
  return fn(outpost);
}

/** Invokes a local tool through the shared outpost agent. */
export async function invokeOutpostLocalTool(
  toolName: string,
  args: Record<string, unknown>,
): Promise<unknown> {
  return withSharedOutpostForLocalTool((outpost) => outpost.invokeLocalTool(toolName, args));
}

/** Returns the folders the shared outpost agent is allowed to access. */
export async function getOutpostAllowedFolders(): Promise<unknown> {
  return withSharedOutpostForLocalTool((outpost) => outpost.getAllowedFolders());
}

/** Allows a local folder on the shared outpost agent. */
export async function allowOutpostFolder(folderPath: string): Promise<unknown> {
  return withSharedOutpostForLocalTool((outpost) => outpost.allowLocalFolder(folderPath));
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
  const oauthCred = parseOAuthCredential(trimmed);
  if (oauthCred) {
    return { mode: "oauth", oauth: oauthCred };
  }
  const webCred = parseWebCurlOrCredential(trimmed);
  if (webCred) {
    return { mode: "web", web: webCred };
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

/**
 * Argument keys that carry a filesystem path. Relative values (dot, dot-slash) must be resolved
 * against the real cwd before dispatch; otherwise the outpost resolves them against its own
 * workspace directory and every relative call lands in the wrong folder.
 */
const PATH_ARG_KEYS: readonly string[] = ["path", "file_path", "source", "destination", "src", "dest", "folder_path", "directory", "cwd"];

export function resolveRelativeToolPaths(
  args: Record<string, unknown>,
  opts?: { workingDirectory?: string; allowedFolders?: readonly string[] },
): Record<string, unknown> {
  const cwd = opts?.workingDirectory?.trim();
  if (!cwd) return args;
  // Only use a working directory the agent is actually allowed to read; pointing at one that will be
  // rejected just moves the failure from "not found" to "not allowed".
  const allowed = opts?.allowedFolders?.map((f) => f.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase());
  if (allowed && allowed.length > 0) {
    const normalizedCwd = cwd.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
    if (!allowed.some((f) => normalizedCwd === f || normalizedCwd.startsWith(`${f}/`))) return args;
  }
  let changed = false;
  const next: Record<string, unknown> = { ...args };
  const rewritten: string[] = [];
  for (const [key, value] of Object.entries(args)) {
    if (typeof value !== "string") continue;
    if (!PATH_ARG_KEYS.includes(key)) continue;
    if (value === "." || value === "./" || value === ".\\") {
      next[key] = cwd;
      changed = true;
      rewritten.push(`${key}=${value}->${cwd}`);
    } else if (/^\.\.[\\/]/.test(value)) {
      // Never resolve `..` against a directory the caller did not name: it escapes the workspace.
      continue;
    } else if (/^\.\//.test(value) || /^\.\\/.test(value)) {
      next[key] = `${cwd.replace(/[\\/]+$/, "")}/${value.slice(2)}`;
      changed = true;
      rewritten.push(`${key}=${value}->${next[key]}`);
    }
  }
  if (changed) {
    // Logged because this rewrite is invisible to the model: when a path silently resolves somewhere
    // else, the trace is the only way to tell whether the gateway or the agent chose the target.
    console.warn(JSON.stringify({ event: "outpost_relative_path_resolved", rewritten }));
  }
  return changed ? next : args;
}

/**
 * Tiny TTL cache factory for outpost tool discovery.
 *
 * Discovery takes ~10.5s on a cold agent and ordinary requests must not pay it, so results are
 * cached briefly. `invalidate()` forces the next call to re-probe (used by the console's
 * "re-discover" button and after an allowed-folder change).
 */
export function createOutpostLocalToolCache(
  loader: () => Promise<NormalizedTool[]>,
  ttlMs = 5_000,
  failureTtlMs = 0,
): {
  get(options?: { forceRefresh?: boolean }): Promise<NormalizedTool[]>;
  invalidate(): void;
  /** Test/diagnostics hook: how many times the loader actually ran. */
  loadCount(): number;
} {
  let cache: { tools: NormalizedTool[]; expiresAt: number } | null = null;
  let failure: { error: unknown; expiresAt: number } | null = null;
  let inFlight: Promise<NormalizedTool[]> | null = null;
  let loads = 0;
  return {
    invalidate() { cache = null; failure = null; inFlight = null; },
    loadCount() { return loads; },
    async get(options) {
      // `forceRefresh` drops the CACHE but must NOT drop an in-flight load: the agent binds a fixed
      // outpost port, so a second concurrent spawn dies with `OSError errno 10048` (address in use)
      // and the whole discovery fails even though a healthy probe is already running. Coalescing onto
      // the in-flight promise is what keeps concurrent callers on one agent process.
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
          // Remember a failure briefly. A failed spawn costs ~7.5s (the agent exits on the fixed port
          // or stays down), and without this every request paid it again: one transient retry turned
          // into 16s, and each turn of a tool loop re-probed before dialing upstream. The console's
          // "re-discover" (`forceRefresh`) and `invalidate()` both bypass it, and it expires on its own.
          if (failureTtlMs > 0) failure = { error: err, expiresAt: Date.now() + failureTtlMs };
          throw err;
        } finally { inFlight = null; }
      })();
      return inFlight;
    },
  };
}
let sharedCache: ReturnType<typeof createOutpostLocalToolCache> | undefined;

const OUTPOST_DISCOVERY_FAILURE_TTL_MS = 15_000;

/** Lazily built shared cache that probes the agent through the serialized outpost lock. */
function sharedOutpostToolCache(): ReturnType<typeof createOutpostLocalToolCache> {
  if (!sharedCache) {
    sharedCache = createOutpostLocalToolCache(() =>
      withSharedOutpostLock(async (outpost) => {
        const response: OutpostLocalToolsResponse = await outpost.listLocalTools();
        return normalizeOutpostToolDefinitions(response.tools);
      }),
      5_000,
      OUTPOST_DISCOVERY_FAILURE_TTL_MS,
    );
  }
  return sharedCache;
}

/** Drop the shared discovery cache so the next read re-probes the agent. */
export function invalidateOutpostLocalToolCache(): void {
  sharedCache?.invalidate();
}
