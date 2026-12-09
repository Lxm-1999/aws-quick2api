import crypto from "node:crypto";
import http from "node:http";
import { redactSecrets, safeStringEquals } from "../utils/hash.js";
import { fetchViaOptionalProxy } from "../utils/proxy-agent.js";
import {
  base64Url,
  DEFAULT_OAUTH_ISSUER_URL,
  DEFAULT_OAUTH_WS_HOST,
  extractEmailFromIdToken,
  extractNameFromIdToken,
  fetchOAuthUserIdentity,
  oidcBaseUrl,
  QUICK_APP_VERSION,
  sanitizeAwsQuickWsHost,
  seedOAuthTokenCacheEntry,
  type OAuthCredential,
  type PendingOAuthFlow,
} from "./oauth-token-store.js";

const activeFlows = new Map<string, PendingOAuthFlow>();
let activeDiscoveryServer: http.Server | null = null;

/**
 * Generates the universal AWS Quick desktop account discovery URL.
 * When `onCompleted` is provided on a local deployment, also binds a lightweight temporary
 * listener on `127.0.0.1:<port>` that catches `/callback?issuerUrl=...&tenantUrl=...`,
 * automatically starts OIDC PKCE, and 302-redirects the browser straight to the Allow Access page!
 */
export function buildOAuthDiscoveryUrl(
  port = 18080,
  opts?: { onCompleted?: (cred: OAuthCredential) => void },
): { nonce: string; discoveryUrl: string } {
  const nonce = base64Url(crypto.randomBytes(24));
  const surface = `desktop:${nonce}:${port}:${QUICK_APP_VERSION}`;
  const discoveryUrl = `https://quick.aws.com/sn?qwSurface=${encodeURIComponent(surface)}`;

  if (opts?.onCompleted) {
    try {
      activeDiscoveryServer?.close();
    } catch { }
    const srv = http.createServer(async (req, res) => {
      try {
        const reqUrl = new URL(req.url || "/", `http://127.0.0.1:${port}`);
        if (reqUrl.pathname === "/callback" && (reqUrl.searchParams.has("issuerUrl") || reqUrl.searchParams.has("tenantUrl"))) {
          const cbNonce = (reqUrl.searchParams.get("nonce") || reqUrl.searchParams.get("state") || "").trim();
          if (!cbNonce || !safeStringEquals(cbNonce, nonce)) {
            res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
            res.end("OAuth discovery nonce mismatch.");
            return;
          }
          // Close discovery server first so startOAuthPkceFlow can bind the same port cleanly
          try { srv.close(); } catch { }
          if (activeDiscoveryServer === srv) activeDiscoveryServer = null;
          const started = await startOAuthPkceFlow({
            discoveryCallbackUrl: reqUrl.toString(),
            callbackPort: port,
            onCompleted: opts.onCompleted,
          });
          res.writeHead(302, { Location: started.authUrl });
          res.end();
          return;
        }
        res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
        res.end("Waiting for AWS Quick discovery callback...");
      } catch (err) {
        res.writeHead(500, { "Content-Type": "text/plain; charset=utf-8" });
        res.end(`OAuth discovery failed: ${redactSecrets(err instanceof Error ? err.message : String(err))}`);
      }
    });
    srv.once("error", () => {
      // Port busy (e.g. another flow or remote cloud); ignore silently — manual paste works everywhere.
      if (activeDiscoveryServer === srv) activeDiscoveryServer = null;
    });
    srv.listen(port, "127.0.0.1");
    activeDiscoveryServer = srv;
    setTimeout(() => {
      try { srv.close(); } catch { }
      if (activeDiscoveryServer === srv) activeDiscoveryServer = null;
    }, 10 * 60 * 1000).unref?.();
  }

  return { nonce, discoveryUrl };
}

/**
 * Parses the discovery callback URL (`http://localhost:18080/callback?...`) returned by `quick.aws.com`
 * to extract the account's exact `issuerUrl`, `wsHost`, `region`, and `accountId`.
 */
export function parseOAuthDiscoveryCallback(rawUrl: string): {
  issuerUrl: string;
  wsHost: string;
  region: string;
  accountId?: string;
} {
  const trimmed = String(rawUrl || "").trim();
  if (!trimmed) {
    throw new Error("Discovery callback URL is required.");
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error("Invalid discovery callback URL. Please paste the full http://localhost:18080/callback?... URL.");
  }
  const sp = parsed.searchParams;
  const idcInstanceId = sp.get("idcInstanceId")?.trim() || "";
  const issuerUrl =
    sp.get("issuerUrl")?.trim() ||
    (idcInstanceId ? `https://identitycenter.amazonaws.com/${idcInstanceId}` : "");
  const tenantRaw = sp.get("tenantUrl")?.trim() || sp.get("wsHost")?.trim() || "";
  const wsHost = tenantRaw ? sanitizeAwsQuickWsHost(tenantRaw) : "";
  const region = sp.get("idcRegion")?.trim() || sp.get("region")?.trim() || "us-east-1";
  const accountId = sp.get("account")?.trim() || undefined;

  if (!issuerUrl || !wsHost) {
    throw new Error(
      "Discovery URL is missing `issuerUrl` or `tenantUrl`. Make sure you copied the full http://localhost:18080/callback?... URL.",
    );
  }
  let parsedIssuer: URL;
  try {
    parsedIssuer = new URL(issuerUrl);
  } catch {
    throw new Error("Discovery URL contains an invalid `issuerUrl`.");
  }
  if (parsedIssuer.protocol !== "https:") {
    throw new Error("Discovery `issuerUrl` must use https://.");
  }
  return {
    issuerUrl,
    wsHost,
    region,
    ...(accountId ? { accountId } : {}),
  };
}

export function closeAllOAuthServers(): void {
  if (activeDiscoveryServer) {
    try { activeDiscoveryServer.close(); } catch { }
    activeDiscoveryServer = null;
  }
  for (const flow of activeFlows.values()) {
    try { flow.server?.close(); } catch { }
  }
  activeFlows.clear();
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (ch) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;",
  }[ch] || ch));
}


async function exchangeAuthCode(flow: PendingOAuthFlow, code: string): Promise<OAuthCredential> {
  const resp = await fetchViaOptionalProxy(
    `${oidcBaseUrl(flow.region)}/token`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        clientId: flow.clientId,
        clientSecret: flow.clientSecret,
        grantType: "authorization_code",
        code,
        redirectUri: flow.redirectUri,
        codeVerifier: flow.codeVerifier,
      }),
    },
    flow.proxyUrl,
    { maxRetries: 0 },
  );
  const text = await resp.text();
  if (!resp.ok) {
    throw new Error(`OIDC token exchange failed (${resp.status}): ${text.slice(0, 240)}`);
  }
  const data = JSON.parse(text) as {
    accessToken?: string;
    refreshToken?: string;
    idToken?: string | null;
    expiresIn?: number;
  };
  if (!data.accessToken || !data.refreshToken) {
    throw new Error("OIDC token response missing accessToken or refreshToken.");
  }
  const expiresAt = Date.now() + Math.max(300, Number(data.expiresIn || 3600)) * 1000;
  const email = extractEmailFromIdToken(data.idToken);
  const name = extractNameFromIdToken(data.idToken);
  const cred: OAuthCredential = {
    region: flow.region,
    issuerUrl: flow.issuerUrl,
    wsHost: flow.wsHost,
    clientId: flow.clientId,
    clientSecret: flow.clientSecret,
    refreshToken: data.refreshToken,
    accessToken: data.accessToken,
    expiresAt,
    ...(flow.accountId ? { accountId: flow.accountId } : {}),
    ...(email ? { email } : {}),
    ...(name ? { name } : {}),
  };
  seedOAuthTokenCacheEntry(flow.clientId, {
    accessToken: data.accessToken,
    refreshToken: data.refreshToken,
    expiresAt,
  });
  // Best-effort single WS connected-frame handshake to capture real user email & display name
  const wsIdentity = await fetchOAuthUserIdentity(cred, flow.proxyUrl).catch(() => null);
  if (wsIdentity) {
    if (wsIdentity.email && (!cred.email || !cred.email.includes("@"))) cred.email = wsIdentity.email;
    if (wsIdentity.name && !cred.name) cred.name = wsIdentity.name;
    if (wsIdentity.accountId && !cred.accountId) cred.accountId = wsIdentity.accountId;
  }
  return cred;
}

/**
 * Start a cross-platform AWS IAM Identity Center OIDC PKCE login flow.
 * Works on macOS, Linux, Windows, and Docker without Amazon Quick.app.
 */
export async function startOAuthPkceFlow(params: {
  discoveryCallbackUrl?: string;
  issuerUrl?: string;
  wsHost?: string;
  region?: string;
  accountId?: string;
  callbackPort?: number;
  proxyUrl?: string;
  onCompleted?: (cred: OAuthCredential) => void;
}): Promise<{ flowId: string; authUrl: string; redirectUri: string; issuerUrl: string; wsHost: string; region: string; accountId?: string }> {
  const discovered = params.discoveryCallbackUrl?.trim()
    ? parseOAuthDiscoveryCallback(params.discoveryCallbackUrl)
    : null;
  const region = (params.region || discovered?.region || "us-east-1").trim();
  const issuerUrl = (params.issuerUrl || discovered?.issuerUrl || DEFAULT_OAUTH_ISSUER_URL).trim();
  const wsHostRaw = (params.wsHost || discovered?.wsHost || DEFAULT_OAUTH_WS_HOST).trim();
  const accountId = (params.accountId || discovered?.accountId || "").trim() || undefined;
  if (!issuerUrl || !wsHostRaw) {
    throw new Error(
      "Please paste the discovery callback URL (http://localhost:18080/callback?...) or provide issuerUrl & wsHost.",
    );
  }
  let parsedIssuerUrl: URL;
  try {
    parsedIssuerUrl = new URL(issuerUrl);
  } catch {
    throw new Error("Invalid `issuerUrl`.");
  }
  if (parsedIssuerUrl.protocol !== "https:") {
    throw new Error("OAuth `issuerUrl` must use https://.");
  }
  const wsHost = sanitizeAwsQuickWsHost(wsHostRaw);

  // Bind a temporary local HTTP server for automatic browser callback (falls back to ephemeral port)
  const server = http.createServer();
  await new Promise<void>((resolve, reject) => {
    const onBindErr = () => {
      // Fallback to ephemeral port 0 if preferred port is busy
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => {
        server.off("error", reject);
        resolve();
      });
    };
    server.once("error", onBindErr);
    server.listen(params.callbackPort ?? 18080, "127.0.0.1", () => {
      server.off("error", onBindErr);
      resolve();
    });
  });
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 18080;
  const redirectUri = `http://127.0.0.1:${port}`;

  // Step 1: Dynamic public client registration (90-day clientSecret)
  const grantedScopes = ["quicksight:read_write"];
  let reg: { clientId?: string; clientSecret?: string };
  try {
    const regResp = await fetchViaOptionalProxy(
      `${oidcBaseUrl(region)}/client/register`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          clientName: "AmazonQuick-Desktop",
          clientType: "public",
          scopes: grantedScopes,
          grantTypes: ["authorization_code", "refresh_token"],
          redirectUris: [redirectUri],
          issuerUrl,
        }),
      },
      params.proxyUrl,
    );
    const regText = await regResp.text();
    if (!regResp.ok) {
      throw new Error(`OIDC client/register failed (${regResp.status}): ${regText.slice(0, 240)}`);
    }
    reg = JSON.parse(regText) as { clientId?: string; clientSecret?: string };
    if (!reg.clientId || !reg.clientSecret) {
      throw new Error("OIDC client/register did not return clientId/clientSecret.");
    }
  } catch (err) {
    try { server.close(); } catch { }
    throw err;
  }

  // Step 2: PKCE S256 challenge + authorization URL
  const codeVerifier = base64Url(crypto.randomBytes(48));
  const codeChallenge = base64Url(crypto.createHash("sha256").update(codeVerifier).digest());
  const state = base64Url(crypto.randomBytes(32));
  const flowId = `oauth_${crypto.randomBytes(6).toString("hex")}`;

  const authParams = new URLSearchParams({
    response_type: "code",
    client_id: reg.clientId,
    redirect_uri: redirectUri,
    scopes: grantedScopes.join(" "),
    state,
    code_challenge: codeChallenge,
    code_challenge_method: "S256",
  });
  const authUrl = `${oidcBaseUrl(region)}/authorize?${authParams.toString()}`;

  const flow: PendingOAuthFlow = {
    flowId,
    region,
    issuerUrl,
    wsHost,
    ...(accountId ? { accountId } : {}),
    clientId: reg.clientId,
    clientSecret: reg.clientSecret,
    redirectUri,
    codeVerifier,
    state,
    authUrl,
    createdAt: Date.now(),
    status: "pending",
    ...(params.proxyUrl ? { proxyUrl: params.proxyUrl } : {}),
    server,
  };
  activeFlows.set(flowId, flow);

  // Automatic local callback handler
  let callbackHandled = false;
  server.on("request", async (req, res) => {
    try {
      if (callbackHandled || flow.status === "completed") {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end("<h3>AWS Quick authorization complete! You can close this tab and return to aws-quick2api.</h3>");
        return;
      }
      const reqUrl = new URL(req.url || "/", redirectUri);
      const code = reqUrl.searchParams.get("code");
      const cbState = reqUrl.searchParams.get("state");
      if (!code || !cbState || !safeStringEquals(cbState, flow.state)) {
        res.writeHead(400, { "Content-Type": "text/html; charset=utf-8" });
        res.end("<h3>Invalid OAuth callback (missing code or state mismatch).</h3>");
        return;
      }
      callbackHandled = true;
      const cred = await exchangeAuthCode(flow, code);
      flow.status = "completed";
      flow.credential = cred;
      params.onCompleted?.(cred);
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end("<h3>AWS Quick authorization complete! You can close this tab and return to aws-quick2api.</h3>");
      setTimeout(() => { try { server.close(); } catch { } }, 500);
    } catch (err) {
      callbackHandled = false;
      flow.status = "error";
      flow.error = redactSecrets(err instanceof Error ? err.message : String(err));
      res.writeHead(500, { "Content-Type": "text/html; charset=utf-8" });
      res.end(`<h3>Authorization failed: ${escapeHtml(flow.error)}</h3>`);
    }
  });

  // Auto-cleanup after 10 minutes
  setTimeout(() => {
    const cur = activeFlows.get(flowId);
    if (cur) {
      try { cur.server?.close(); } catch { }
      activeFlows.delete(flowId);
    }
  }, 10 * 60_000).unref();

  return {
    flowId,
    authUrl,
    redirectUri,
    issuerUrl,
    wsHost,
    region,
    ...(accountId ? { accountId } : {}),
  };
}

/**
 * Manual callback completion (for headless Linux / Docker / SSH where the browser redirects
 * on the user's laptop and the user pastes `http://127.0.0.1:<port>/?code=...&state=...`).
 */
export async function completeOAuthPkceCallback(
  flowId: string,
  callbackUrlOrCode: string,
): Promise<OAuthCredential> {
  const flow = activeFlows.get(flowId);
  if (!flow) {
    throw new Error("OAuth login session expired or not found. Please start a new login.");
  }
  if (flow.status === "completed" && flow.credential) {
    return flow.credential;
  }

  let code = callbackUrlOrCode.trim();
  if (code.includes("code=")) {
    const parsed = new URL(code.startsWith("http") ? code : `http://127.0.0.1/?${code.replace(/^\?/, "")}`);
    const cbState = parsed.searchParams.get("state");
    if (!cbState || !safeStringEquals(cbState, flow.state)) {
      throw new Error("OAuth state mismatch. Please paste the full callback URL from the current login attempt.");
    }
    code = parsed.searchParams.get("code") || "";
  }
  if (!code) {
    throw new Error("Missing `code` parameter in callback URL.");
  }

  const cred = await exchangeAuthCode(flow, code);
  flow.status = "completed";
  flow.credential = cred;
  try { flow.server?.close(); } catch { }
  return cred;
}

export function getOAuthFlowStatus(flowId: string): {
  status: "pending" | "completed" | "error" | "not_found";
  error?: string;
} {
  const flow = activeFlows.get(flowId);
  if (!flow) return { status: "not_found" };
  return { status: flow.status, ...(flow.error ? { error: redactSecrets(flow.error) } : {}) };
}

