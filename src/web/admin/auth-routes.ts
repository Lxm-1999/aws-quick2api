import crypto from "node:crypto";
import type http from "node:http";
import { GatewayError } from "../../core/types.js";
import { isRecord } from "../../protocols/common.js";
import { type AdminAuthManager, clientIpOf, isDirectLoopbackRequest, isSocketPeerTrustedForForwardedProto, requestIsHttps } from "../admin-auth.js";
import { renderDashboardHtml } from "../dashboard-ui.js";
import type { WebAdminContext } from "./route-helpers.js";

export function assertAdminCsrf(
  req: http.IncomingMessage,
  route: string,
  adminAuth: AdminAuthManager,
): void {
  // CSRF defence: cookie-authenticated state-changing requests must carry the console header
  // (a custom header forces a CORS preflight, which cross-site pages cannot pass). Bearer callers are unaffected
  // because requireAdminAuth ignores cookies whenever Authorization / x-api-key headers are present.
  if (
    route.startsWith("/v1/admin/") &&
    req.method !== "GET" &&
    req.method !== "HEAD" &&
    !req.headers.authorization &&
    !req.headers["x-api-key"] &&
    adminAuth.hasSessionCookie(req) &&
    req.headers["x-console-csrf"] !== "1"
  ) {
    throw new GatewayError("Missing CSRF header.", 403, "csrf_required");
  }
}

export async function tryHandleAdminAuthPublicRoutes(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  route: string,
  ctx: WebAdminContext,
): Promise<boolean> {
  const { config, adminAuth, readJsonBody, sendJson, sendHtml } = ctx;

  // 1. Console UI HTML (`GET <DASHBOARD_PATH>`)
  if (route === config.dashboardPath && req.method === "GET") {
    const nonce = crypto.randomBytes(16).toString("base64");
    sendHtml(res, renderDashboardHtml(config.dashboardPath, nonce), nonce);
    return true;
  }

  // 2. First-Time Setup & Session Login / Logout / Probe
  if (route === "/v1/admin/setup-status" && req.method === "GET") {
    sendJson(res, 200, { ok: true, needsSetup: !adminAuth.isPasswordConfigured() });
    return true;
  }

  const normalizeHostForOriginCompare = (rawHost: string, protocol: string): string => {
    const clean = rawHost.trim().toLowerCase();
    if (!clean || /[\s/@?#]/.test(clean)) return "";
    try {
      return new URL(`${protocol}//${clean}`).host.toLowerCase();
    } catch {
      return clean;
    }
  };

  const assertBrowserSameOriginPost = (opts: {
    actionLabel: string;
    requireLoopbackOrigin: boolean;
    alwaysRequireJsonContentType: boolean;
  }): void => {
    const sfsHeader = req.headers["sec-fetch-site"];
    if (sfsHeader !== undefined) {
      if (Array.isArray(sfsHeader)) {
        throw new GatewayError(`Cross-site ${opts.actionLabel} request blocked.`, 403, "csrf_required");
      }
      const sfs = sfsHeader.trim().toLowerCase();
      if (sfs !== "same-origin" && sfs !== "none") {
        throw new GatewayError(`Cross-site ${opts.actionLabel} request blocked.`, 403, "csrf_required");
      }
    }
    const originHeader = req.headers.origin;
    const reqHost = typeof req.headers.host === "string" ? req.headers.host.trim().toLowerCase() : "";
    const rawFwdHost =
      isSocketPeerTrustedForForwardedProto(req, config.trustProxy) && typeof req.headers["x-forwarded-host"] === "string"
        ? req.headers["x-forwarded-host"].split(",").map((s) => s.trim()).filter(Boolean).pop() ?? ""
        : "";
    if (originHeader !== undefined) {
      if (Array.isArray(originHeader)) {
        throw new GatewayError(`Cross-origin ${opts.actionLabel} request blocked.`, 403, "csrf_required");
      }
      const rawOrigin = originHeader.trim();
      let originOk = false;
      if (rawOrigin) {
        try {
          const u = new URL(rawOrigin);
          const h = u.hostname.toLowerCase();
          const uHost = u.host.toLowerCase();
          const hostAllowed =
            !opts.requireLoopbackOrigin ||
            h === "127.0.0.1" ||
            h === "localhost" ||
            h === "::1" ||
            h === "[::1]";
          const protoOk = requestIsHttps(req, config.trustProxy)
            ? u.protocol === "https:"
            : u.protocol === "http:" || u.protocol === "https:";
          const normalizedReqHost = normalizeHostForOriginCompare(reqHost, u.protocol);
          const normalizedFwdHost = rawFwdHost ? normalizeHostForOriginCompare(rawFwdHost, u.protocol) : "";
          const directHostMatch =
            Boolean(normalizedReqHost) &&
            (uHost === normalizedReqHost || (Boolean(normalizedFwdHost) && uHost === normalizedFwdHost));
          // Browser CSRF defense for reverse-proxied `/v1/admin/login`:
          // Requests carrying BOTH the custom non-CORS-safelisted header `X-Console-CSRF: 1` AND
          // `Content-Type: application/json` (enforced below) force a browser CORS preflight (`OPTIONS`)
          // on any cross-origin call — and `/v1/admin/*` NEVER emits `Access-Control-Allow-Origin`.
          // Combined with the `Sec-Fetch-Site` check above (which blocks `cross-site` / `same-site`
          // even if an external proxy misconfigures CORS) and `protoOk` (which blocks HTTPS downgrade),
          // trusting `X-Console-CSRF: 1` + JSON without forcing `Origin.host === req.headers.host`
          // allows login over BOTH HTTP (where browsers omit `Sec-Fetch-Site`) and HTTPS behind ANY
          // reverse proxy (Nginx/BaoTa/1Panel/Docker/NPM/CDN/cross-server) even when "preserve original
          // Host header" is disabled. First-time `/v1/admin/setup` (`requireLoopbackOrigin: true`)
          // remains strictly loopback + direct Host-matched.
          const verifiedConsoleCsrfPost =
            !opts.requireLoopbackOrigin &&
            Boolean(reqHost) &&
            req.headers["x-console-csrf"] === "1";
          originOk = hostAllowed && protoOk && (directHostMatch || verifiedConsoleCsrfPost);
        } catch {
          originOk = false;
        }
      }
      if (!originOk) {
        throw new GatewayError(`Cross-origin ${opts.actionLabel} request blocked.`, 403, "csrf_required");
      }
    }
    if (opts.alwaysRequireJsonContentType || originHeader !== undefined || sfsHeader !== undefined) {
      const rawCt = Array.isArray(req.headers["content-type"]) ? req.headers["content-type"][0] : req.headers["content-type"];
      const mime = (rawCt || "").split(";")[0]?.trim().toLowerCase() ?? "";
      if (mime !== "application/json" && !mime.endsWith("+json")) {
        throw new GatewayError("Content-Type must be application/json.", 415, "unsupported_media_type");
      }
    }
  };

  if (route === "/v1/admin/setup" && req.method === "POST") {
    if (!isDirectLoopbackRequest(req)) {
      throw new GatewayError(
        "First-time admin setup is only allowed from localhost (127.0.0.1 / ::1). For remote servers, configure ADMIN_PASSWORD in .env before starting.",
        403,
        "setup_localhost_only"
      );
    }
    assertBrowserSameOriginPost({
      actionLabel: "setup",
      requireLoopbackOrigin: true,
      alwaysRequireJsonContentType: false,
    });
    if (req.headers["x-console-csrf"] !== "1") {
      throw new GatewayError("Missing CSRF header.", 403, "csrf_required");
    }
    assertBrowserSameOriginPost({
      actionLabel: "setup",
      requireLoopbackOrigin: true,
      alwaysRequireJsonContentType: true,
    });
    const ip = clientIpOf(req, config.trustProxy);
    adminAuth.throttle.assertAllowed(ip);
    const body = await readJsonBody(req, 16_384);
    const pwd = isRecord(body) && typeof body.password === "string" ? body.password.trim() : "";
    if (pwd.length < 8 || pwd.length > 128) {
      adminAuth.throttle.recordFailure(ip);
      throw new GatewayError("Admin password must be between 8 and 128 characters.", 400, "invalid_password");
    }
    // Synchronous in-memory check + write (no await between guard and mutation) prevents TOCTOU races.
    const issued = adminAuth.setupInitialPassword(pwd);
    adminAuth.throttle.recordSuccess(ip);
    sendJson(
      res,
      200,
      { ok: true, token: issued.token },
      { extraHeaders: { "set-cookie": adminAuth.buildSetCookieHeader(req, issued.token, issued.maxAgeSeconds) } }
    );
    return true;
  }

  if (route === "/v1/admin/login" && req.method === "POST") {
    assertBrowserSameOriginPost({
      actionLabel: "login",
      requireLoopbackOrigin: false,
      alwaysRequireJsonContentType: false,
    });
    const loginIp = clientIpOf(req, config.trustProxy);
    adminAuth.assertLoginAllowed(loginIp);
    const body = await readJsonBody(req, 16_384);
    const pwd = isRecord(body) && typeof body.password === "string" ? body.password : "";
    const issued = adminAuth.verifyPasswordAndIssueSession(pwd, loginIp);
    sendJson(
      res,
      200,
      { ok: true, token: issued.token },
      { extraHeaders: { "set-cookie": adminAuth.buildSetCookieHeader(req, issued.token, issued.maxAgeSeconds) } }
    );
    return true;
  }

  if (route === "/v1/admin/logout" && req.method === "POST") {
    const cookieTok = adminAuth.extractSessionFromCookie(req);
    const headerTok = ctx.extractClientCredential(req);
    if (cookieTok && !headerTok && req.headers["x-console-csrf"] !== "1") {
      throw new GatewayError("Missing CSRF header.", 403, "csrf_required");
    }
    if (cookieTok) adminAuth.revokeSessionToken(cookieTok);
    if (headerTok) adminAuth.revokeSessionToken(headerTok);
    sendJson(res, 200, { ok: true }, { extraHeaders: { "set-cookie": adminAuth.buildClearCookieHeader(req) } });
    return true;
  }

  return false;
}

export async function tryHandleAdminAuthProtectedRoutes(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  route: string,
  ctx: WebAdminContext,
): Promise<boolean> {
  const { adminAuth, readJsonBody, sendJson } = ctx;

  if (route === "/v1/admin/session" && req.method === "GET") {
    sendJson(res, 200, { ok: true });
    return true;
  }

  if (route === "/v1/admin/password" && req.method === "POST") {
    const body = await readJsonBody(req, 16_384);
    const newPassword = isRecord(body) && typeof body.newPassword === "string" ? body.newPassword : "";
    const issued = adminAuth.updatePassword(newPassword);
    sendJson(
      res,
      200,
      { ok: true, token: issued.token },
      { extraHeaders: { "set-cookie": adminAuth.buildSetCookieHeader(req, issued.token, issued.maxAgeSeconds) } }
    );
    return true;
  }

  return false;
}
