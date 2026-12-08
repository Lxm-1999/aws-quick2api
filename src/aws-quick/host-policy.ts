import net from "node:net";

const ALLOWED_WS_HOST_RE =
  /^(?:[a-z0-9-]+\.)+(?:plato\.ai\.aws\.dev|quick\.aws\.com|quicksight\.aws\.amazon\.com|aws\.dev)$/i;

const AWS_QUICK_WSHOST_RE =
  /^(?:[a-z0-9-]+\.)+(?:plato\.ai\.aws\.dev|quick\.aws\.com|quicksight\.aws\.amazon\.com)$/i;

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

/**
 * Normalizes and validates an AWS Quick OAuth / discovery `wsHost` / `tenantUrl` hostname.
 */
export function sanitizeAwsQuickWsHost(raw: string): string {
  const host = raw
    .trim()
    .replace(/^https?:\/\//i, "")
    .replace(/\/.*$/, "")
    .replace(/:443$/, "")
    .trim();
  if (!host || host.length > 253 || net.isIP(host) || !AWS_QUICK_WSHOST_RE.test(host)) {
    throw new Error(`Invalid AWS Quick host: ${host || "(empty)"}`);
  }
  return host;
}
