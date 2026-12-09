/**
 * Public barrel for AWS Quick OAuth authentication, token caching/rotation, PKCE login,
 * QBS HTTP/RPC account APIs, and 3-step AIDP attachment uploads.
 *
 * Split into focused zero-cycle submodules while preserving 100% backward-compatible imports.
 */
export {
  cacheOAuthUserIdentity,
  DEFAULT_OAUTH_ISSUER_URL,
  DEFAULT_OAUTH_WS_HOST,
  deriveStableOutpostId,
  evictOAuthTokenCache,
  fetchOAuthUserIdentity,
  getCachedOAuthTokenExpiry,
  getCachedOAuthUserIdentity,
  isAccountSuspendedError,
  isPermanentOAuthRevocationError,
  onOAuthRefreshTokenRotated,
  parseOAuthCredential,
  QUICK_APP_VERSION,
  QUICK_DESKTOP_USER_AGENT,
  resolveOAuthAccessToken,
  sanitizeAwsQuickWsHost,
  serializeOAuthCredential,
  syncOAuthTokenCacheFromCredential,
  type OAuthCredential,
  type OAuthRefreshRotationEvent,
  type OAuthRefreshRotationListener,
  type OAuthUserIdentity,
  type PendingOAuthFlow,
} from "./oauth-token-store.js";
export * from "./oauth-pkce.js";
export * from "./oauth-qbs.js";
export * from "./oauth-attachments.js";
