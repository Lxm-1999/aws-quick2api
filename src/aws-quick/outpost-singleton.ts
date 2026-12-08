import { GatewayError } from "../core/types.js";
import { assertSafeWsHost } from "./host-policy.js";
import { parseOAuthCredential, type OAuthCredential } from "./oauth-client.js";
import { OutpostHandle } from "./outpost-client.js";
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
