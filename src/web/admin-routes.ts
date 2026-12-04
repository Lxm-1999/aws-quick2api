import crypto from "node:crypto";
import fs from "node:fs";
import type http from "node:http";
import path from "node:path";
import {
  buildOAuthDiscoveryUrl,
  completeOAuthPkceCallback,
  getOAuthFlowStatus,
  isPermanentOAuthRevocationError,
  listOAuthCloudSessions,
  listOAuthRunThreadIds,
  parseOAuthCredential,
  purgeDeletedOAuthSessions,
  serializeOAuthCredential,
  softDeleteOAuthSession,
  startOAuthPkceFlow,
} from "../aws-quick/oauth-client.js";
import {
  allowOutpostFolder,
  getOutpostAllowedFolders,
  getOutpostLocalToolDefinitions,
  invokeOutpostLocalTool,
  parseQuickCredential,
  withSharedOutpostLock,
} from "../aws-quick/outpost-singleton.js";
import { listScheduledAgents, TASK_LANE_ANCHOR_DEFAULT_NAME } from "../aws-quick/scheduled-anchor.js";
import { listWebCloudSessions } from "../aws-quick/web-client.js";
import type { SDKModel } from "../aws-quick/types.js";
import {
  DEFAULT_CODING_AGENT_INSTRUCTIONS,
  type QuickExecutionEngine,
} from "../core/engine.js";
import { normalizeAccountGroup, type PoolRoutingSettings, type UpstreamKeyPool } from "../core/key-pool.js";
import { MAX_OUTPOST_LOCAL_TOOL_ROUNDS, persistEnvKeys } from "../core/config.js";
import { deriveProjectId } from "../core/project-scope.js";
import { buildConfigExport, parseConfigExport, type SwitchableSettings } from "../core/config-export.js";
import { redactSecrets } from "../utils/hash.js";
import {
  GatewayError,
  parseRoutedModelThinkingMode,
  parseSanitizeClientSystemPromptMode,
  type GatewayConfig,
  type GatewayStreamEvent,
} from "../core/types.js";
import { isRecord } from "../protocols/common.js";
import { openAiChatAdapter } from "../protocols/openai.js";
import {
  parseWorkspaceSyncRoots,
  scheduleWorkspaceSyncForAccounts,
  workspaceSyncHookEnabled,
} from "../core/workspace-sync-hook.js";
import type { ClientGatewayKeyManager } from "../services/client-keys.js";
import type { ModelAccessController } from "../services/model-access.js";
import {
  filterTaskLaneModels,
  listLiveModels,
  resolveKnownModelId,
  TASK_LANE_MODEL_IDS,
} from "../services/model-catalog.js";
import type { UsageLedger, LedgerRange } from "../services/usage-ledger.js";
import type { AccountQuotaReport } from "../services/quota-service.js";
import type { RequestTraceLogger } from "../services/request-logger.js";
import {
  applySelfUpdate,
  getSelfUpdateCapability,
  isSelfUpdateInProgress,
  rollbackSelfUpdate,
} from "../services/self-updater.js";
import { checkLatestVersion } from "../services/update-checker.js";
import type { UsageTracker } from "../services/usage-tracker.js";
import { validateProxyUrl } from "../utils/proxy-agent.js";
import { AdminAuthManager, clientIpOf, isDirectLoopbackRequest } from "./admin-auth.js";
import { resolveAdminLang } from "./admin-i18n.js";
import { renderDashboardHtml } from "./dashboard-ui.js";

export interface WebAdminContext {
  config: GatewayConfig;
  adminAuth: AdminAuthManager;
  engine: QuickExecutionEngine;
  keyPool: UpstreamKeyPool;
  clientKeys: ClientGatewayKeyManager;
  modelAccess: ModelAccessController;
  usageTracker: UsageTracker;
  usageLedger: UsageLedger;
  traceLogger: RequestTraceLogger;
  modelListFetcher?: (apiKey: string) => Promise<SDKModel[]>;
  sessionRpcFetcher?: typeof fetch;
  onDemandFetcher?: typeof fetch;
  selfUpdateFetcher?: typeof fetch;
  requestSelfUpdateRestart?: () => void;
  syncKeyQuotas: (opts: {
    includeDisabled?: boolean;
    forceRefresh?: boolean;
    bypassCooldown?: boolean;
    includeRecoveryProbes?: boolean;
    includeRescuableAuthProbes?: boolean;
    slotIds?: string[];
  }) => Promise<AccountQuotaReport[]>;
  tapStreamWithTrace: (
    events: AsyncGenerator<GatewayStreamEvent, void, unknown>,
    traceId: string | null,
    clientKeyId?: string
  ) => AsyncGenerator<GatewayStreamEvent, void, unknown>;
  extractClientCredential: (req: http.IncomingMessage) => string;
  readJsonBody: (req: http.IncomingMessage, maxBytes: number) => Promise<unknown>;
  sendJson: (
    res: http.ServerResponse,
    status: number,
    payload: unknown,
    opts?: { allowCors?: boolean; extraHeaders?: Record<string, string> }
  ) => void;
  sendHtml: (res: http.ServerResponse, html: string, nonce?: string) => void;
}

const RECHECK_AUTH_REJECTION_RE =
  /(?:HTTP\s+|failed\s*\((?:inner\s+)?|\bstatus\s*[=:]\s*)(?:401|403)\b|\b(?:401|403)\b.*(?:unauthorized|forbidden)|(?:inner\s+)?error:\s*(?:forbidden|unauthorized)|session may be expired/i;

function isUpstreamRecheckAuthRejection(errText: string | undefined): boolean {
  if (!errText) return false;
  return RECHECK_AUTH_REJECTION_RE.test(errText) || isPermanentOAuthRevocationError(errText);
}

/**
 * True when `folderPath` names a whole drive or filesystem root, which must never be whitelisted
 * (it would hand the outpost unrestricted filesystem access).
 *
 * The check runs on the RESOLVED path, not the typed string: `C:\Users\..\..` arrives at the drive
 * root while never looking like one, and a purely textual guard lets it through while appearing
 * strict. Comparing the resolved remainder against the empty string (rather than by length) keeps
 * single-character directory names like `D:/x` allowed.
 */
export function isDriveOrFilesystemRoot(folderPath: string): boolean {
  const normalized = folderPath.replace(/\\/g, "/");
  const resolved = path.resolve(folderPath).replace(/\\/g, "/");
  const parsedRoot = path.parse(path.resolve(folderPath)).root.replace(/\\/g, "/");
  const isRootOnly = (p: string): boolean => {
    if (p === "/" || /^[A-Za-z]:\/?$/.test(p)) return true;
    const rest = p.startsWith(parsedRoot) ? p.slice(parsedRoot.length) : p;
    return rest.replace(/\/+$/, "") === "";
  };
  return (
    isRootOnly(normalized) ||
    isRootOnly(resolved) ||
    /^\/{2,}/.test(normalized) ||
    (!/^[A-Za-z]:\//.test(normalized) && !normalized.startsWith("/"))
  );
}

/**
 * Switchable-settings bridge used by the portable config export/import endpoints.
 *
 * `capture` reads the shared config object + key-pool + model-access state; `apply` writes them back
 * through the SAME helpers the settings endpoint uses (persistEnvKeys / keyPool.updateSettings), so
 * an imported document behaves identically to a user setting each field by hand. Context-budget
 * keys are whitelisted: an import can only touch known compaction knobs.
 */
const CONTEXT_BUDGET_ENV_KEYS: Record<string, string> = {
  triggerChars: "CONTEXT_COMPACT_TRIGGER_CHARS",
  targetChars: "CONTEXT_COMPACT_TARGET_CHARS",
  keepBlocks: "CONTEXT_COMPACT_KEEP_BLOCKS",
  toolExcerptChars: "CONTEXT_COMPACT_TOOL_EXCERPT_CHARS",
  protectTailBlocks: "CONTEXT_COMPACT_PROTECT_TAIL_BLOCKS",
  minToolExcerptChars: "CONTEXT_COMPACT_MIN_TOOL_EXCERPT_CHARS",
};

export function captureSwitchableSettings(
  config: GatewayConfig,
  keyPool: UpstreamKeyPool,
  modelAccess: ModelAccessController,
): SwitchableSettings {
  const lb = keyPool.getSettings().lbStrategy;
  const payload: SwitchableSettings = {
    lbStrategy: lb,
    outpostLocalToolsEnabled: config.outpostLocalToolsEnabled === true,
    outpostLocalToolsExecute: config.outpostLocalToolsExecute === true,
    outpostLocalToolMaxRounds: config.outpostLocalToolMaxRounds,
    workspaceSyncEnabled: ["true", "1", "yes"].includes((process.env.WORKSPACE_SYNC_ENABLED || "").trim().toLowerCase()),
    disabledModels: modelAccess.disabledSnapshot(),
  };
  const budget: Record<string, number> = {};
  for (const [field, envKey] of Object.entries(CONTEXT_BUDGET_ENV_KEYS)) {
    const raw = process.env[envKey];
    if (raw !== undefined && /^\d+$/.test(raw.trim())) budget[field] = Number(raw.trim());
  }
  if (Object.keys(budget).length > 0) payload.contextBudget = budget;
  return payload;
}

export function applySwitchableSettings(
  payload: SwitchableSettings,
  config: GatewayConfig,
  keyPool: UpstreamKeyPool,
  modelAccess: ModelAccessController,
): void {
  const envUpdates: Record<string, string> = {};
  const patch: Partial<PoolRoutingSettings> = {};
  if (
    payload.lbStrategy === "quota-aware" ||
    payload.lbStrategy === "least-busy" ||
    payload.lbStrategy === "round-robin"
  ) {
    patch.lbStrategy = payload.lbStrategy;
  }

  const boolEnv = (value: boolean | undefined, configKey: keyof GatewayConfig, envKey: string): void => {
    if (typeof value !== "boolean") return;
    (config as unknown as Record<string, unknown>)[configKey as string] = value;
    process.env[envKey] = String(value);
    envUpdates[envKey] = String(value);
  };
  boolEnv(payload.outpostLocalToolsEnabled, "outpostLocalToolsEnabled", "OUTPOST_LOCAL_TOOLS_ENABLED");
  boolEnv(payload.outpostLocalToolsExecute, "outpostLocalToolsExecute", "OUTPOST_LOCAL_TOOLS_EXECUTE");
  if (typeof payload.workspaceSyncEnabled === "boolean") {
    process.env.WORKSPACE_SYNC_ENABLED = String(payload.workspaceSyncEnabled);
    envUpdates.WORKSPACE_SYNC_ENABLED = String(payload.workspaceSyncEnabled);
  }
  if (Number.isSafeInteger(payload.outpostLocalToolMaxRounds) && payload.outpostLocalToolMaxRounds! >= 1 && payload.outpostLocalToolMaxRounds! <= MAX_OUTPOST_LOCAL_TOOL_ROUNDS) {
    const rounds = payload.outpostLocalToolMaxRounds!;
    config.outpostLocalToolMaxRounds = rounds;
    process.env.OUTPOST_LOCAL_TOOL_MAX_ROUNDS = String(rounds);
    envUpdates.OUTPOST_LOCAL_TOOL_MAX_ROUNDS = String(rounds);
  }

  if (payload.contextBudget) {
    for (const [field, envKey] of Object.entries(CONTEXT_BUDGET_ENV_KEYS)) {
      const value = payload.contextBudget[field];
      if (typeof value === "number" && Number.isFinite(value) && value >= 0) {
        const normalized = String(Math.floor(value));
        process.env[envKey] = normalized;
        envUpdates[envKey] = normalized;
      }
    }
  }

  if (Object.keys(envUpdates).length > 0 && !persistEnvKeys(config.envFilePath, envUpdates)) {
    throw new GatewayError(
      "Settings were applied for this process, but could not be saved to .env; they will not survive a restart.",
      500,
      "persistence_error",
    );
  }
  if (Object.keys(patch).length > 0) keyPool.updateSettings(patch);
  if (Array.isArray(payload.disabledModels)) modelAccess.setDisabledModels(payload.disabledModels);
}

/** Accept either an array of `{label,absPath}` or a JSON string; invalid entries are dropped. */
function parseWorkspaceSyncRootsInput(raw: unknown): Array<{ label: string; absPath: string }> {
  let parsed: unknown = raw;
  if (typeof raw === "string") {
    if (!raw.trim()) return [];
    try {
      parsed = JSON.parse(raw);
    } catch {
      return [];
    }
  }
  if (!Array.isArray(parsed)) return [];
  const out: Array<{ label: string; absPath: string }> = [];
  const seen = new Set<string>();
  for (const item of parsed) {
    if (!item || typeof item !== "object") continue;
    const rec = item as { label?: unknown; absPath?: unknown };
    const label = typeof rec.label === "string" ? rec.label.trim() : "";
    const absPath = typeof rec.absPath === "string" ? rec.absPath.trim() : "";
    if (!label || !absPath) continue;
    const normalized = absPath.replace(/\\/g, "/");
    if (isDriveOrFilesystemRoot(absPath)) continue;
    const key = `${label}\u0000${absPath}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ label, absPath });
  }
  return out;
}

/**
 * Resolve the actual directory and reject links anywhere above it. `path.resolve` is purely
 * lexical, so a junction such as `safe-looking-link -> C:\\` would otherwise turn a "concrete
 * directory" into a whole-drive whitelist entry.
 */
export function assertConcreteOutpostFolder(folderPath: string): void {
  if (isDriveOrFilesystemRoot(folderPath)) {
    throw new GatewayError("`path` must be a concrete directory, not a drive or filesystem root.", 400, "invalid_request_error");
  }
  // Inspect the typed path before realpath erases the link from the result.
  const parsedRoot = path.parse(path.resolve(folderPath)).root;
  let typedCursor = path.resolve(folderPath);
  while (typedCursor !== parsedRoot) {
    try {
      if (fs.lstatSync(typedCursor).isSymbolicLink()) {
        throw new GatewayError("`path` must not traverse a symbolic link or junction.", 400, "invalid_request_error");
      }
    } catch (err) {
      if (err instanceof GatewayError) throw err;
      // Missing paths are diagnosed by realpath below.
      break;
    }
    typedCursor = path.dirname(typedCursor);
  }
  let resolved: string;
  try { resolved = fs.realpathSync.native(folderPath); } catch {
    throw new GatewayError("`path` must name an existing directory.", 400, "invalid_request_error");
  }
  if (isDriveOrFilesystemRoot(resolved)) {
    throw new GatewayError("`path` resolves to a drive or filesystem root.", 400, "invalid_request_error");
  }
  const root = path.parse(resolved).root;
  let cursor = resolved;
  while (cursor !== root) {
    try {
      if (fs.lstatSync(cursor).isSymbolicLink()) {
        throw new GatewayError("`path` must not traverse a symbolic link or junction.", 400, "invalid_request_error");
      }
    } catch (err) {
      if (err instanceof GatewayError) throw err;
      throw new GatewayError("`path` could not be verified as a concrete directory.", 400, "invalid_request_error");
    }
    cursor = path.dirname(cursor);
  }
}

export function adminFeatureSettings(config: GatewayConfig) {
  const rootsRaw = process.env.WORKSPACE_SYNC_ROOTS_JSON;
  let roots: Array<{ label: string; absPath: string }> = [];
  if (typeof rootsRaw === "string" && rootsRaw.trim()) {
    try {
      const parsed: unknown = JSON.parse(rootsRaw);
      if (Array.isArray(parsed)) {
        roots = parsed
          .filter((r): r is { label: string; absPath: string } =>
            !!r && typeof r === "object" &&
            typeof (r as { label?: unknown }).label === "string" &&
            typeof (r as { absPath?: unknown }).absPath === "string")
          .map((r) => ({ label: r.label, absPath: r.absPath }));
      }
    } catch {
      // Ignore malformed roots; UI shows an empty list rather than a broken config.
    }
  }
  const enabledRaw = (process.env.WORKSPACE_SYNC_ENABLED || "").trim().toLowerCase();
  return {
    outpostLocalToolsEnabled: config.outpostLocalToolsEnabled === true,
    outpostLocalToolsExecute: config.outpostLocalToolsExecute === true,
    outpostLocalToolMaxRounds: config.outpostLocalToolMaxRounds,
    workspaceSyncEnabled: enabledRaw === "true" || enabledRaw === "1" || enabledRaw === "yes",
    workspaceSyncRoots: roots,
    workspaceSyncProjects: roots.map((root) => ({
      label: root.label,
      absPath: root.absPath,
      projectId: deriveProjectId(root),
    })),
  };
}

/**
 * Isolated Web Console & Management API handler (`src/web/admin-routes.ts`).
 * Completely decoupled from the core OpenAI / Claude protocol proxy pipeline (`src/server.ts`).
 * Can be disabled entirely via `ENABLE_DASHBOARD=false` for pure headless deployments.
 */
export async function tryHandleWebAdminRoute(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  route: string,
  abortSignal: AbortSignal,
  ctx: WebAdminContext
): Promise<boolean> {
  const {
    config,
    adminAuth,
    engine,
    keyPool,
    clientKeys,
    modelAccess,
    usageTracker,
    traceLogger,
    readJsonBody,
    sendJson,
    sendHtml,
    extractClientCredential
  } = ctx;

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

  if (route === "/v1/admin/setup" && req.method === "POST") {
    if (!isDirectLoopbackRequest(req)) {
      throw new GatewayError(
        "First-time admin setup is only allowed from localhost (127.0.0.1 / ::1). For remote servers, configure ADMIN_PASSWORD in .env before starting.",
        403,
        "setup_localhost_only"
      );
    }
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
    const body = await readJsonBody(req, 16_384);
    const pwd = isRecord(body) && typeof body.password === "string" ? body.password : "";
    const issued = adminAuth.verifyPasswordAndIssueSession(pwd, clientIpOf(req, config.trustProxy));
    sendJson(
      res,
      200,
      { ok: true, token: issued.token },
      { extraHeaders: { "set-cookie": adminAuth.buildSetCookieHeader(req, issued.token, issued.maxAgeSeconds) } }
    );
    return true;
  }

  if (route === "/v1/admin/logout" && req.method === "POST") {
    sendJson(res, 200, { ok: true }, { extraHeaders: { "set-cookie": adminAuth.buildClearCookieHeader(req) } });
    return true;
  }

  if (route === "/v1/admin/session" && req.method === "GET") {
    adminAuth.requireAdminAuth(req, extractClientCredential(req));
    sendJson(res, 200, { ok: true });
    return true;
  }

  if (route === "/v1/admin/version" && req.method === "GET") {
    adminAuth.requireAdminAuth(req, extractClientCredential(req));
    const force = new URL(req.url || "/", "http://localhost").searchParams.get("force") === "1";
    const info = await checkLatestVersion(force);
    const effectiveDataDir =
      process.env.AWS_QUICK_UPDATES_DATA_DIR?.trim() ||
      config.dataDir ||
      path.resolve(process.cwd(), "data");
    sendJson(res, 200, {
      ok: true,
      ...info,
      selfUpdate: getSelfUpdateCapability({ dataDir: effectiveDataDir }),
      updateInProgress: isSelfUpdateInProgress(),
    });
    return true;
  }

  if (route === "/v1/admin/update/apply" && req.method === "POST") {
    adminAuth.requireAdminAuth(req, extractClientCredential(req));
    const effectiveDataDir =
      process.env.AWS_QUICK_UPDATES_DATA_DIR?.trim() ||
      config.dataDir ||
      path.resolve(process.cwd(), "data");
    const result = await applySelfUpdate({
      dataDir: effectiveDataDir,
      fetcher: ctx.selfUpdateFetcher,
    });
    sendJson(res, 200, result);
    if (result.willRestart && ctx.requestSelfUpdateRestart) {
      setImmediate(() => ctx.requestSelfUpdateRestart?.());
    }
    return true;
  }

  if (route === "/v1/admin/update/rollback" && req.method === "POST") {
    adminAuth.requireAdminAuth(req, extractClientCredential(req));
    const effectiveDataDir =
      process.env.AWS_QUICK_UPDATES_DATA_DIR?.trim() ||
      config.dataDir ||
      path.resolve(process.cwd(), "data");
    const result = rollbackSelfUpdate({ dataDir: effectiveDataDir });
    sendJson(res, 200, result);
    if (result.willRestart && ctx.requestSelfUpdateRestart) {
      setImmediate(() => ctx.requestSelfUpdateRestart?.());
    }
    return true;
  }

  if (route === "/v1/admin/overview" && req.method === "GET") {
    adminAuth.requireAdminAuth(req, extractClientCredential(req));
    const r = new URL(req.url || "/", "http://localhost").searchParams.get("range");
    const range: LedgerRange = r === "7d" || r === "30d" ? r : "today";
    const persistenceError = keyPool.getPersistenceError();
    sendJson(res, 200, {
      object: "gateway.overview",
      ...ctx.usageLedger.overview(range),
      runtime: engine.runtimeStats(),
      ipRecorded: config.recordClientIp !== false,
      ...(persistenceError ? { storageWarning: persistenceError } : {}),
      groups: keyPool.listGroupSummaries(clientKeys.countByAccountGroup()),
      keyPool: keyPool.statusSnapshot()
    });
    return true;
  }

  // 3. Usage & Quota Telemetry (`/v1/usage` & `/v1/quota`)
  if ((route === "/v1/usage" || route === "/usage") && req.method === "GET") {
    adminAuth.requireAdminAuth(req, extractClientCredential(req));
    sendJson(res, 200, {
      object: "gateway.usage",
      ...usageTracker.snapshot(),
      settings: {
        ...keyPool.getSettings(),
        defaultCustomAgentPrompt: DEFAULT_CODING_AGENT_INSTRUCTIONS,
        features: adminFeatureSettings(config),
      },
      runtime: engine.runtimeStats(),
      groups: keyPool.listGroupSummaries(clientKeys.countByAccountGroup()),
      keyPool: keyPool.statusSnapshot()
    });
    return true;
  }

  if ((route === "/v1/quota" || route === "/quota") && req.method === "GET") {
    const clientToken = extractClientCredential(req);
    adminAuth.requireAdminAuth(req, clientToken);
    const queryParams = new URL(req.url || "/", "http://localhost").searchParams;
    const includeDisabled = queryParams.get("includeDisabled") === "1" || queryParams.get("includeDisabled") === "true";
    const forceRefresh = queryParams.get("force") === "1";
    const slotIdsParam = (queryParams.get("slotIds") || "").trim();
    const slotIds = slotIdsParam
      ? slotIdsParam.split(",").map((s) => keyPool.resolveSlotId(s.trim())).filter(Boolean)
      : undefined;
    // A manual sync probes quota-tripped keys AND non-revoked OAuth auth-tripped keys (subject to
    // the 15s anti-risk-control cooldown) so mis-disabled accounts self-heal on one-click Refresh.
    const accounts = await ctx.syncKeyQuotas({
      includeDisabled,
      forceRefresh,
      includeRecoveryProbes: forceRefresh && !slotIds?.length,
      includeRescuableAuthProbes: forceRefresh && !slotIds?.length,
      ...(slotIds?.length ? { slotIds } : {}),
    });
    sendJson(res, 200, {
      object: "aws_quick.quota",
      accounts,
      settings: {
        ...keyPool.getSettings(),
        defaultCustomAgentPrompt: DEFAULT_CODING_AGENT_INSTRUCTIONS,
        features: adminFeatureSettings(config),
      },
      runtime: engine.runtimeStats(),
      groups: keyPool.listGroupSummaries(clientKeys.countByAccountGroup()),
      keyPool: keyPool.statusSnapshot(),
      gatewaySessionUsage: usageTracker.snapshot()
    });
    return true;
  }

  if (!route.startsWith("/v1/admin/")) {
    return false;
  }

  // All `/v1/admin/*` routes below require Admin Auth
  adminAuth.requireAdminAuth(req, extractClientCredential(req));

  // 5b. Portable config export/import. Metadata only — no credentials leave the gateway.
  if (route === "/v1/admin/config/export" && req.method === "GET") {
    const doc = buildConfigExport({
      captureSettings: () => captureSwitchableSettings(config, keyPool, modelAccess),
      disabledModels: () => modelAccess.disabledSnapshot(),
    });
    sendJson(res, 200, doc);
    return true;
  }

  if (route === "/v1/admin/config/import" && req.method === "POST") {
    const body = await readJsonBody(req, config.maxBodyBytes);
    let doc;
    try {
      doc = parseConfigExport(body);
    } catch (err) {
      throw new GatewayError(err instanceof Error ? err.message : "Invalid config export.", 400, "invalid_request_error");
    }
    // Import applies settings atomically from the caller's perspective: all writes go through the
    // same validated paths as the settings endpoint.
    if (Object.keys(doc.settings).length > 0) applySwitchableSettings(doc.settings, config, keyPool, modelAccess);
    if (Array.isArray(doc.disabledModels)) modelAccess.setDisabledModels(doc.disabledModels);
    engine.invalidateWarmSessionsAll({ keepStandby: true });
    sendJson(res, 200, {
      ok: true,
      appliedSettings: Object.keys(doc.settings).length > 0,
      disabledModels: doc.disabledModels.length,
    });
    return true;
  }

  // Local outpost tools. Errors from the outpost are sanitized before being surfaced so that
  // no instance token / JWT / credential-bearing URL can leak through the admin API.
  const localOutpostError = (action: string, err: unknown): GatewayError => {
    const raw = err instanceof Error ? err.message : typeof err === "string" ? err : "";
    // The outpost client never puts its instance token in error messages, but redact
    // credential-shaped values (Bearer tokens and key=value secrets) defensively.
    const detail = raw
      .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [redacted]")
      .replace(/\b(token|jwt|secret|password|authorization)\s*[:=]\s*\S+/gi, "$1=[redacted]")
      .trim();
    const safeDetail = detail.length > 300 ? `${detail.slice(0, 300)}…` : detail;
    return new GatewayError(
      `Outpost ${action} failed${safeDetail ? `: ${safeDetail}` : "."}`,
      502,
      "outpost_unavailable",
    );
  };

  if (route.startsWith("/v1/admin/outpost/")) {
    if (config.outpostLocalToolsEnabled !== true) {
      throw new GatewayError("Outpost local tools are disabled.", 403, "outpost_tools_disabled");
    }
    if (req.method !== "GET" && config.outpostLocalToolsExecute !== true) {
      throw new GatewayError("Outpost local tool execution is disabled.", 403, "outpost_execution_disabled");
    }
  }

  if (route === "/v1/admin/outpost/local-tools" && req.method === "GET") {
    // `?force=1` bypasses the discovery cache so the console's refresh button really re-probes the
    // outpost after a restart or an allowed-folder change.
    const forceRefresh = new URL(req.url || "/", "http://localhost").searchParams.get("force") === "1";
    let tools;
    try {
      tools = await getOutpostLocalToolDefinitions({ forceRefresh });
    } catch (err) {
      throw localOutpostError("local tool listing", err);
    }
    sendJson(res, 200, { enabled: true, tools });
    return true;
  }

  if (route === "/v1/admin/outpost/invoke" && req.method === "POST") {
    const body = await readJsonBody(req, config.maxBodyBytes);
    if (!isRecord(body)) throw new GatewayError("JSON object expected.", 400, "invalid_request_error");
    const toolName = typeof body.tool_name === "string" ? body.tool_name.trim() : "";
    if (!toolName) throw new GatewayError("`tool_name` must be a non-empty string.", 400, "invalid_request_error");
    if (!isRecord(body.arguments)) {
      throw new GatewayError("`arguments` must be a JSON object.", 400, "invalid_request_error");
    }
    let result: unknown;
    try {
      result = await invokeOutpostLocalTool(toolName, body.arguments);
    } catch (err) {
      throw localOutpostError(`local tool '${toolName}' invocation`, err);
    }
    sendJson(res, 200, { success: true, result });
    return true;
  }

  if (route === "/v1/admin/outpost/allowed-folders" && req.method === "GET") {
    let result: unknown;
    try {
      result = await getOutpostAllowedFolders();
    } catch (err) {
      throw localOutpostError("allowed folder listing", err);
    }
    sendJson(res, 200, result);
    return true;
  }

  if (route === "/v1/admin/outpost/allowed-folders" && req.method === "POST") {
    const body = await readJsonBody(req, config.maxBodyBytes);
    if (!isRecord(body)) throw new GatewayError("JSON object expected.", 400, "invalid_request_error");
    const folderPath = typeof body.path === "string" ? body.path.trim() : "";
    if (!folderPath) throw new GatewayError("`path` must be a non-empty string.", 400, "invalid_request_error");
    // Resolve links as well as `..`: a junction to C:\ is just as dangerous as typing C:\.
    assertConcreteOutpostFolder(folderPath);
    let result: unknown;
    try {
      result = await allowOutpostFolder(folderPath);
    } catch (err) {
      throw localOutpostError("allow folder", err);
    }
    sendJson(res, 200, { success: true, result });
    return true;
  }

  // 5. Routing & Password Settings
  if (route === "/v1/admin/settings" && req.method === "POST") {
    const body = await readJsonBody(req, config.maxBodyBytes);
    if (!isRecord(body)) throw new GatewayError("JSON object expected.", 400, "invalid_request_error");
    const patch: Partial<PoolRoutingSettings> = {};
    if (body.lbStrategy === "quota-aware" || body.lbStrategy === "least-busy" || body.lbStrategy === "round-robin") {
      patch.lbStrategy = body.lbStrategy;
    }
    if (typeof body.autoDisableExhaustedKeys === "boolean") patch.autoDisableExhaustedKeys = body.autoDisableExhaustedKeys;
    if (typeof body.incognitoMode === "boolean") {
      patch.incognitoMode = body.incognitoMode;
    }
    if (typeof body.taskLaneEnabled === "boolean") {
      patch.taskLaneEnabled = body.taskLaneEnabled;
    }
    if (typeof body.taskLaneStateful === "boolean") {
      patch.taskLaneStateful = body.taskLaneStateful;
    }
    if (typeof body.autoEnsureCodingAgent === "boolean") {
      patch.autoEnsureCodingAgent = body.autoEnsureCodingAgent;
    }
    if (typeof body.customAgentPrompt === "string") {
      patch.customAgentPrompt = body.customAgentPrompt;
    }
    if (body.sanitizeClientSystemPrompt !== undefined) {
      if (typeof body.sanitizeClientSystemPrompt === "boolean") {
        patch.sanitizeClientSystemPrompt = parseSanitizeClientSystemPromptMode(body.sanitizeClientSystemPrompt);
      } else if (typeof body.sanitizeClientSystemPrompt === "string") {
        const rawMode = body.sanitizeClientSystemPrompt.trim().toLowerCase();
        if (
          rawMode !== "false" &&
          rawMode !== "off" &&
          rawMode !== "true" &&
          rawMode !== "sanitize" &&
          rawMode !== "whitelist" &&
          rawMode !== "slim" &&
          rawMode !== "strip" &&
          rawMode !== "drop"
        ) {
          throw new GatewayError(
            "Invalid `sanitizeClientSystemPrompt` value (expected 'false', 'true', 'whitelist', or 'strip').",
            400,
            "invalid_request_error",
          );
        }
        patch.sanitizeClientSystemPrompt = parseSanitizeClientSystemPromptMode(rawMode);
      } else {
        throw new GatewayError(
          "Invalid `sanitizeClientSystemPrompt` value (expected 'false', 'true', 'whitelist', or 'strip').",
          400,
          "invalid_request_error",
        );
      }
    }
    if (body.showRoutedModelInThinking !== undefined) {
      if (typeof body.showRoutedModelInThinking === "boolean") {
        patch.showRoutedModelInThinking = parseRoutedModelThinkingMode(body.showRoutedModelInThinking);
      } else if (typeof body.showRoutedModelInThinking === "string") {
        const rawMode = body.showRoutedModelInThinking.trim().toLowerCase();
        if (
          rawMode !== "true" &&
          rawMode !== "auto" &&
          rawMode !== "always" &&
          rawMode !== "false" &&
          rawMode !== "off"
        ) {
          throw new GatewayError(
            "Invalid `showRoutedModelInThinking` value (expected 'true', 'always', or 'false').",
            400,
            "invalid_request_error",
          );
        }
        patch.showRoutedModelInThinking = parseRoutedModelThinkingMode(rawMode);
      } else {
        throw new GatewayError(
          "Invalid `showRoutedModelInThinking` value (expected 'true', 'always', or 'false').",
          400,
          "invalid_request_error",
        );
      }
    }
    if (typeof body.chatAgentId === "string") {
      patch.chatAgentId = body.chatAgentId;
    }

    // Feature flags: local tools and workspace sync.
    // These live in process.env / the .env file rather than the key pool settings.
    const envUpdates: Record<string, string | undefined> = {};
    if (typeof body.outpostLocalToolsEnabled === "boolean") {
      config.outpostLocalToolsEnabled = body.outpostLocalToolsEnabled;
      process.env.OUTPOST_LOCAL_TOOLS_ENABLED = String(body.outpostLocalToolsEnabled);
      envUpdates.OUTPOST_LOCAL_TOOLS_ENABLED = String(body.outpostLocalToolsEnabled);
    }
    if (typeof body.outpostLocalToolsExecute === "boolean") {
      config.outpostLocalToolsExecute = body.outpostLocalToolsExecute;
      process.env.OUTPOST_LOCAL_TOOLS_EXECUTE = String(body.outpostLocalToolsExecute);
      envUpdates.OUTPOST_LOCAL_TOOLS_EXECUTE = String(body.outpostLocalToolsExecute);
    }
    if (body.outpostLocalToolMaxRounds !== undefined) {
      const raw = body.outpostLocalToolMaxRounds;
      const rounds = typeof raw === "number" ? raw : typeof raw === "string" && /^\d+$/.test(raw.trim()) ? Number(raw) : Number.NaN;
      if (!Number.isSafeInteger(rounds) || rounds < 1 || rounds > MAX_OUTPOST_LOCAL_TOOL_ROUNDS) {
        throw new GatewayError(
          `outpostLocalToolMaxRounds must be an integer between 1 and ${MAX_OUTPOST_LOCAL_TOOL_ROUNDS}.`,
          400,
          "invalid_request_error",
        );
      }
      config.outpostLocalToolMaxRounds = rounds;
      process.env.OUTPOST_LOCAL_TOOL_MAX_ROUNDS = String(rounds);
      envUpdates.OUTPOST_LOCAL_TOOL_MAX_ROUNDS = String(rounds);
    }

    if (typeof body.workspaceSyncEnabled === "boolean") {
      process.env.WORKSPACE_SYNC_ENABLED = String(body.workspaceSyncEnabled);
      envUpdates.WORKSPACE_SYNC_ENABLED = String(body.workspaceSyncEnabled);
    }
    if (body.workspaceSyncRoots !== undefined) {
      const parsedRoots = parseWorkspaceSyncRootsInput(body.workspaceSyncRoots);
      const rootsJson = JSON.stringify(parsedRoots);
      process.env.WORKSPACE_SYNC_ROOTS_JSON = rootsJson;
      envUpdates.WORKSPACE_SYNC_ROOTS_JSON = rootsJson;
    }
    // Runtime settings and disk settings are separate facts. Reporting success when .env could not
    // be written makes a user believe the change survives a restart when it will silently revert.
    let featureSettingsPersisted = true;
    if (Object.keys(envUpdates).length > 0) {
      featureSettingsPersisted = persistEnvKeys(config.envFilePath, envUpdates);
      if (!featureSettingsPersisted) {
        throw new GatewayError(
          "Settings were applied for this process, but could not be saved to .env; they will not survive a restart.",
          500,
          "persistence_error",
        );
      }
    }

    const prevSettings = keyPool.getSettings();
    keyPool.updateSettings(patch);
    const nextSettings = keyPool.getSettings();
    config.incognitoMode = nextSettings.incognitoMode;
    config.taskLaneEnabled = nextSettings.taskLaneEnabled;
    config.taskLaneStateful = nextSettings.taskLaneStateful;
    config.autoEnsureCodingAgent = nextSettings.autoEnsureCodingAgent;
    config.chatAgentId = nextSettings.chatAgentId;
    config.customAgentPrompt = nextSettings.customAgentPrompt;
    config.sanitizeClientSystemPrompt = nextSettings.sanitizeClientSystemPrompt;
    config.showRoutedModelInThinking = nextSettings.showRoutedModelInThinking;
    if (
      prevSettings.taskLaneEnabled !== nextSettings.taskLaneEnabled ||
      prevSettings.taskLaneStateful !== nextSettings.taskLaneStateful
    ) {
      engine.invalidateTaskLaneAll();
    }
    if (prevSettings.incognitoMode !== nextSettings.incognitoMode) {
      engine.invalidateWarmSessionsAll();
    } else if (
      (prevSettings.chatAgentId || "") !== (nextSettings.chatAgentId || "") ||
      prevSettings.sanitizeClientSystemPrompt !== nextSettings.sanitizeClientSystemPrompt
    ) {
      engine.invalidateWarmSessionsAll({ keepStandby: true });
    }
    sendJson(res, 200, {
      ok: true,
      settingsPersisted: featureSettingsPersisted,
      settings: {
        ...keyPool.getSettings(),
        defaultCustomAgentPrompt: DEFAULT_CODING_AGENT_INSTRUCTIONS,
        features: adminFeatureSettings(config),
      },
    });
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

  // 6. Request Trace Logs
  const MASKED_EMAIL_DETECT_RE = /\*\*\*[^@\s]*@[^\s@]+/;
  const PURE_MASKED_EMAIL_RE = /^[^\s@]*\*\*\*[^@\s]*@[^\s@]+$/;
  const EMBEDDED_MASKED_EMAIL_RE = /[^\s@()[\]]*\*\*\*[^@\s()[\]]*@[^\s@()[\]]+/;

  const extractLiveSlotLabelInfo = (s: { label?: string; identity?: { userEmail?: string } }) => {
    const candLabel = s.label?.trim();
    const rawEmail = s.identity?.userEmail?.trim();
    const liveEmail = rawEmail && !rawEmail.includes("***") ? rawEmail : "";
    const liveLabel = candLabel && !candLabel.includes("***") ? candLabel : liveEmail;
    return { liveLabel, liveEmail };
  };

  const applyHydratedLogLabel = (
    accountLabel: string,
    info: { liveLabel: string; liveEmail: string } | undefined,
  ): string | null => {
    if (!info || (!info.liveLabel && !info.liveEmail)) return null;
    if (PURE_MASKED_EMAIL_RE.test(accountLabel)) {
      return info.liveLabel || info.liveEmail || null;
    }
    if (info.liveEmail && EMBEDDED_MASKED_EMAIL_RE.test(accountLabel)) {
      return accountLabel.replace(EMBEDDED_MASKED_EMAIL_RE, info.liveEmail);
    }
    return info.liveLabel || null;
  };

  const hydrateLegacyMaskedLogLabel = <T extends { slotId?: string; accountLabel?: string }>(item: T): T => {
    if (!item.slotId || !item.accountLabel || !MASKED_EMAIL_DETECT_RE.test(item.accountLabel)) {
      return item;
    }
    const resolvedId = keyPool.resolveSlotId(item.slotId);
    const slot = keyPool.statusSnapshot().find((s) => s.slotId === resolvedId);
    if (!slot) return item;
    const hydrated = applyHydratedLogLabel(item.accountLabel, extractLiveSlotLabelInfo(slot));
    if (!hydrated || hydrated.includes("***")) return item;
    return { ...item, accountLabel: hydrated };
  };

  if (route === "/v1/admin/logs" && req.method === "GET") {
    const rawLogs = traceLogger.listSummaries(100);
    const hasMasked = rawLogs.some(
      (item) => Boolean(item.slotId && item.accountLabel && MASKED_EMAIL_DETECT_RE.test(item.accountLabel)),
    );
    if (!hasMasked) {
      sendJson(res, 200, { logs: rawLogs });
      return true;
    }
    const infoBySlot = new Map<string, { liveLabel: string; liveEmail: string }>();
    for (const s of keyPool.statusSnapshot()) {
      const info = extractLiveSlotLabelInfo(s);
      if (info.liveLabel || info.liveEmail) infoBySlot.set(s.slotId, info);
    }
    const logs = rawLogs.map((item) => {
      if (item.slotId && item.accountLabel && MASKED_EMAIL_DETECT_RE.test(item.accountLabel)) {
        const resolvedId = keyPool.resolveSlotId(item.slotId);
        const hydrated = applyHydratedLogLabel(item.accountLabel, infoBySlot.get(resolvedId));
        if (hydrated && !hydrated.includes("***")) return { ...item, accountLabel: hydrated };
      }
      return item;
    });
    sendJson(res, 200, { logs });
    return true;
  }

  if (route === "/v1/admin/logs/clear" && req.method === "POST") {
    traceLogger.clear();
    sendJson(res, 200, { ok: true });
    return true;
  }

  const logDetailMatch = /^\/v1\/admin\/logs\/(req_[a-f0-9]+)$/.exec(route);
  if (logDetailMatch && req.method === "GET") {
    const detail = traceLogger.getDetail(logDetailMatch[1]!);
    if (!detail) throw new GatewayError("Log entry not found.", 404, "not_found");
    sendJson(res, 200, hydrateLegacyMaskedLogLabel(detail));
    return true;
  }

  // 7. Model Access Control
  if (route === "/v1/admin/models" && req.method === "GET") {
    const catalogKey = keyPool.enabledKeyCount() > 0 ? keyPool.peekKeyForCatalog() : "";
    const taskLaneEnabled = keyPool.getSettings().taskLaneEnabled;
    const live = filterTaskLaneModels(
      await listLiveModels(catalogKey, ctx.modelListFetcher),
      taskLaneEnabled
    );
    sendJson(res, 200, {
      models: filterTaskLaneModels(modelAccess.buildAdminCatalog(live), taskLaneEnabled),
      disabledModels: modelAccess.disabledSnapshot()
    });
    return true;
  }

  if (route === "/v1/admin/models/batch" && req.method === "POST") {
    const body = await readJsonBody(req, config.maxBodyBytes);
    if (!isRecord(body) || typeof body.action !== "string") {
      throw new GatewayError("`action` string required.", 400, "invalid_request_error");
    }
    const action = body.action;
    if (action !== "enable" && action !== "disable" && action !== "enable_all" && action !== "set_only_enabled") {
      throw new GatewayError("Unsupported batch action.", 400, "invalid_request_error");
    }
    const models = Array.isArray(body.models) ? body.models.filter((x): x is string => typeof x === "string") : [];
    const allCatalogIds = Array.isArray(body.allCatalogIds)
      ? body.allCatalogIds.filter((x): x is string => typeof x === "string")
      : [];
    const updated = modelAccess.applyBatchUpdate({ action, models, allCatalogIds });
    sendJson(res, 200, { ok: true, ...updated });
    return true;
  }

  // 7.5 Account Groups (Issue #9: single-instance pool isolation)
  if (route === "/v1/admin/groups" && req.method === "GET") {
    sendJson(res, 200, { ok: true, groups: keyPool.listGroupSummaries(clientKeys.countByAccountGroup()) });
    return true;
  }

  if (route === "/v1/admin/groups" && req.method === "POST") {
    const body = await readJsonBody(req, config.maxBodyBytes);
    if (!isRecord(body) || typeof body.name !== "string") {
      throw new GatewayError("`name` string required.", 400, "invalid_request_error");
    }
    const name = keyPool.createGroup(body.name);
    sendJson(res, 200, {
      ok: true,
      name,
      groups: keyPool.listGroupSummaries(clientKeys.countByAccountGroup()),
    });
    return true;
  }

  const adminGroupMatch = /^\/v1\/admin\/groups\/([^/]+)$/.exec(route);
  if (adminGroupMatch) {
    let rawGroupName: string;
    try {
      rawGroupName = decodeURIComponent(adminGroupMatch[1]!);
    } catch {
      throw new GatewayError("Invalid URL-encoded group name.", 400, "invalid_account_group");
    }
    if (req.method === "PATCH") {
      const body = await readJsonBody(req, config.maxBodyBytes);
      if (!isRecord(body) || typeof body.name !== "string") {
        throw new GatewayError("`name` string required.", 400, "invalid_request_error");
      }
      const boundGroups = new Set(clientKeys.countByAccountGroup().keys());
      const renamed = keyPool.renameGroup(rawGroupName, body.name, boundGroups);
      let updatedKeys = 0;
      try {
        updatedKeys = clientKeys.renameAccountGroup(renamed.oldName, renamed.newName);
      } catch (err) {
        if (renamed.oldName !== renamed.newName) {
          try {
            keyPool.renameGroup(renamed.newName, renamed.oldName);
          } catch {
            // Best-effort rollback if pool state cannot be reverted
          }
        }
        throw err;
      }
      sendJson(res, 200, {
        ok: true,
        ...renamed,
        updatedKeys,
        groups: keyPool.listGroupSummaries(clientKeys.countByAccountGroup()),
        keyPool: keyPool.statusSnapshot(),
        clientKeys: clientKeys.listKeys(),
      });
      return true;
    }
    if (req.method === "DELETE") {
      const deleted = keyPool.deleteGroup(rawGroupName);
      sendJson(res, 200, {
        ok: true,
        ...deleted,
        groups: keyPool.listGroupSummaries(clientKeys.countByAccountGroup()),
        keyPool: keyPool.statusSnapshot(),
      });
      return true;
    }
  }

  // 8. Client Gateway Sub-Keys
  if (route === "/v1/admin/client-keys" && req.method === "GET") {
    sendJson(res, 200, {
      clientKeys: clientKeys.listKeys(),
      groups: keyPool.listGroupSummaries(clientKeys.countByAccountGroup()),
    });
    return true;
  }

  if (route === "/v1/admin/client-keys" && req.method === "POST") {
    const body = await readJsonBody(req, config.maxBodyBytes);
    if (!isRecord(body)) throw new GatewayError("JSON object expected.", 400, "invalid_request_error");
    const lang = resolveAdminLang(req);
    const { view, rawToken } = clientKeys.createKey({
      name: typeof body.name === "string" ? body.name : (lang === "zh" ? "新建子密钥" : "New Sub-Key"),
      customToken: typeof body.customToken === "string" ? body.customToken : undefined,
      enabled: typeof body.enabled === "boolean" ? body.enabled : true,
      allowAllModels: typeof body.allowAllModels === "boolean" ? body.allowAllModels : true,
      allowedModels: Array.isArray(body.allowedModels)
        ? body.allowedModels.filter((x): x is string => typeof x === "string")
        : [],
      accountGroup:
        body.accountGroup === null
          ? null
          : typeof body.accountGroup === "string"
            ? body.accountGroup
            : undefined,
      maxRequests: body.maxRequests,
      maxConcurrent: body.maxConcurrent,
      perIpMaxConcurrent: body.perIpMaxConcurrent,
      maxTokenBudget: body.maxTokenBudget,
      expiresAt: body.expiresAt
    });
    if (view.accountGroup) {
      keyPool.createGroup(view.accountGroup);
    }
    sendJson(res, 200, {
      ok: true,
      key: view,
      rawToken,
      clientKeys: clientKeys.listKeys(),
      groups: keyPool.listGroupSummaries(clientKeys.countByAccountGroup()),
    });
    return true;
  }

  const clientKeyRevealMatch = /^\/v1\/admin\/client-keys\/(gk_[a-f0-9]+)\/reveal$/.exec(route);
  if (clientKeyRevealMatch && req.method === "GET") {
    const token = clientKeys.revealKeyToken(clientKeyRevealMatch[1]!);
    sendJson(res, 200, { ok: true, token });
    return true;
  }

  /**
   * Rotate a client key: create a replacement and move the conversation history across.
   *
   * Without this, rotating a leaked key silently orphaned all of that client's state — the scope IS
   * the key id, so the new key started with zero replayed history, and the user experienced it as
   * "the gateway forgot everything". Rotation is a CREDENTIAL change, not a change of user. A
   * brand-new key meant for someone else must NOT inherit anything, which is why this is an
   * explicit action rather than automatic on create/delete.
   *
   * The old key is disabled by default (not deleted): its data has already moved, and keeping the
   * record lets the operator verify the rotation before removing it.
   */
  const clientKeyRotateMatch = /^\/v1\/admin\/client-keys\/(gk_[a-f0-9]+)\/rotate$/.exec(route);
  if (clientKeyRotateMatch && req.method === "POST") {
    const oldKeyId = clientKeyRotateMatch[1]!;
    const existing = clientKeys.listKeys().find((k) => k.id === oldKeyId);
    if (!existing) throw new GatewayError(`Client key '${oldKeyId}' not found.`, 404, "not_found");
    const body = await readJsonBody(req, config.maxBodyBytes);
    if (!isRecord(body)) throw new GatewayError("JSON object expected.", 400, "invalid_request_error");
    const lang = resolveAdminLang(req);
    const { view, rawToken } = clientKeys.createKey({
      name: typeof body.name === "string" && body.name.trim()
        ? body.name
        : (lang === "zh" ? `${existing.name}（轮换）` : `${existing.name} (rotated)`),
      customToken: typeof body.customToken === "string" ? body.customToken : undefined,
      enabled: true,
      allowAllModels: existing.allowAllModels,
      allowedModels: [...existing.allowedModels],
      accountGroup: existing.accountGroup,
      maxRequests: existing.maxRequests,
      maxConcurrent: existing.maxConcurrent,
      perIpMaxConcurrent: existing.perIpMaxConcurrent,
      expiresAt: existing.expiresAt,
    });
    if (view.accountGroup) keyPool.createGroup(view.accountGroup);

    const migrated = engine.migrateClientScope(oldKeyId, view.id);

    // Disable the old credential unless the caller explicitly keeps it alive. Its data is already
    // re-pointed, so leaving it enabled would let a leaked key keep working against the same state.
    const keepOldEnabled = body.keepOldKeyEnabled === true;
    if (!keepOldEnabled) {
      clientKeys.updateKey(oldKeyId, { enabled: false });
    }
    const removeOld = body.removeOldKey === true;
    if (removeOld) clientKeys.deleteKey(oldKeyId);

    console.warn(
      JSON.stringify({
        event: "client_key_rotated",
        oldKeyId,
        newKeyId: view.id,
        conversationsMoved: migrated.conversations,
        oldKeyDisabled: !keepOldEnabled,
        oldKeyRemoved: removeOld,
      }),
    );

    sendJson(res, 200, {
      ok: true,
      key: view,
      rawToken,
      previousKeyId: oldKeyId,
      migrated,
      oldKeyDisabled: !keepOldEnabled,
      oldKeyRemoved: removeOld,
      clientKeys: clientKeys.listKeys(),
      groups: keyPool.listGroupSummaries(clientKeys.countByAccountGroup()),
    });
    return true;
  }

  const clientKeyMatch = /^\/v1\/admin\/client-keys\/(gk_[a-f0-9]+)$/.exec(route);
  if (clientKeyMatch) {
    const keyId = clientKeyMatch[1]!;
    if (req.method === "DELETE") {
      const { source } = clientKeys.deleteKey(keyId);
      sendJson(res, 200, {
        ok: true,
        source,
        clientKeys: clientKeys.listKeys(),
        groups: keyPool.listGroupSummaries(clientKeys.countByAccountGroup()),
      });
      return true;
    }
    if (req.method === "PATCH") {
      const body = await readJsonBody(req, config.maxBodyBytes);
      if (!isRecord(body)) throw new GatewayError("JSON object expected.", 400, "invalid_request_error");
      const prevGroup = clientKeys.listKeys().find((k) => k.id === keyId)?.accountGroup ?? null;
      const updated = clientKeys.updateKey(keyId, {
        ...(typeof body.name === "string" ? { name: body.name } : {}),
        ...(typeof body.enabled === "boolean" ? { enabled: body.enabled } : {}),
        ...(typeof body.allowAllModels === "boolean" ? { allowAllModels: body.allowAllModels } : {}),
        ...(Array.isArray(body.allowedModels)
          ? { allowedModels: body.allowedModels.filter((x): x is string => typeof x === "string") }
          : {}),
        ...(body.accountGroup === null || typeof body.accountGroup === "string"
          ? { accountGroup: body.accountGroup }
          : {}),
        ...(body.maxRequests !== undefined ? { maxRequests: body.maxRequests } : {}),
        ...(body.maxConcurrent !== undefined ? { maxConcurrent: body.maxConcurrent } : {}),
        ...(body.perIpMaxConcurrent !== undefined ? { perIpMaxConcurrent: body.perIpMaxConcurrent } : {}),
        ...(body.maxTokenBudget !== undefined ? { maxTokenBudget: body.maxTokenBudget } : {}),
        ...(body.expiresAt !== undefined ? { expiresAt: body.expiresAt } : {}),
        ...(body.resetRequests === true ? { resetRequests: true } : {})
      });
      if (typeof body.accountGroup === "string" && updated.accountGroup && updated.accountGroup !== prevGroup) {
        keyPool.createGroup(updated.accountGroup);
      }
      sendJson(res, 200, {
        ok: true,
        key: updated,
        clientKeys: clientKeys.listKeys(),
        groups: keyPool.listGroupSummaries(clientKeys.countByAccountGroup()),
      });
      return true;
    }
  }

  // 9. Playground & Upstream AWS Quick Key Pool
  if (route === "/v1/admin/playground" && req.method === "POST") {
    const body = await readJsonBody(req, config.maxBodyBytes);
    if (!isRecord(body) || typeof body.prompt !== "string") {
      throw new GatewayError("`prompt` string required.", 400, "invalid_request_error");
    }
    const chatBody = {
      model: typeof body.model === "string" ? body.model : "quick-balanced",
      stream: false,
      messages: [{ role: "user", content: body.prompt }]
    };
    const turn = openAiChatAdapter.parse(chatBody, {}, abortSignal);
    const taskLaneEnabled = keyPool.getSettings().taskLaneEnabled;
    const canonicalPgModel = resolveKnownModelId(turn.requestedModel, { taskLaneEnabled });
    if (!canonicalPgModel) {
      throw new GatewayError(`Model '${turn.requestedModel}' not found.`, 404, "model_not_found", "model");
    }
    if (
      (TASK_LANE_MODEL_IDS as readonly string[]).includes(canonicalPgModel) &&
      !taskLaneEnabled
    ) {
      throw new GatewayError(
        `Model '${turn.requestedModel}' is not enabled on this gateway.`,
        404,
        "model_not_found",
        "model"
      );
    }
    turn.scope = "admin_playground";
    const lang = resolveAdminLang(req);
    const traceId = traceLogger.startTrace("playground", turn, { keyName: lang === "zh" ? "后台拨测台" : "Playground" });
    const rawEvents = engine.executeTurnWithPool(
      turn,
      keyPool,
      (meta) => traceLogger.bindExecutionMeta(traceId, meta)
    );
    const events = ctx.tapStreamWithTrace(rawEvents, traceId);
    const json = await openAiChatAdapter.collectJson(events, turn);
    sendJson(res, 200, json);
    return true;
  }

  const scheduleEagerEnsureAgents = (slotIds: string[]): void => {
    if (!keyPool.getSettings().autoEnsureCodingAgent || slotIds.length === 0) return;
    const managedMap = new Map(keyPool.allManagedKeys().map((k) => [k.slotId, k]));
    const queue = Array.from(new Set(slotIds.map((id) => keyPool.resolveSlotId(id))))
      .map((id) => managedMap.get(id))
      .filter((m): m is NonNullable<typeof m> => Boolean(m && m.enabled && !m.chatAgentId));
    if (queue.length === 0) return;
    const maxConc = 3;
    let cursor = 0;
    const runNext = async (): Promise<void> => {
      while (cursor < queue.length) {
        const target = queue[cursor++]!;
        await engine.ensureCodingAgentForKey(target.rawKey, target.slotId, keyPool, target.proxyUrl).catch(() => undefined);
      }
    };
    for (let i = 0; i < Math.min(maxConc, queue.length); i += 1) {
      void runNext();
    }
  };

  // Fire-and-forget: never block / never change the account-add response shape.
  const scheduleWorkspaceSync = (rawSlotIds: string[]): void => {
    const roots = parseWorkspaceSyncRoots(process.env.WORKSPACE_SYNC_ROOTS_JSON);
    if (!workspaceSyncHookEnabled(process.env) || roots.length === 0 || rawSlotIds.length === 0) return;
    const accountIds = Array.from(new Set(rawSlotIds.map((id) => keyPool.resolveSlotId(id)).filter(Boolean)));
    if (accountIds.length === 0) return;
    void scheduleWorkspaceSyncForAccounts({
      enabled: true,
      roots,
      dataDir: config.dataDir,
      accountIds,
      getRawKeyByAccountId: (id) => keyPool.allManagedKeys().find((k) => k.slotId === id)?.rawKey,
      getProxyUrlByAccountId: (id) => keyPool.allManagedKeys().find((k) => k.slotId === id)?.proxyUrl,
      signal: abortSignal,
      logger: (ev) => {
        // Emit only aggregate counters / reason codes — never paths or credentials.
        const event = typeof ev?.event === "string" ? ev.event : "workspace-sync";
        const summary = {
          event,
          accounts: ev?.accounts,
          skippedAccounts: ev?.skippedAccounts,
          reason: ev?.reason,
          error: typeof ev?.error === "string" ? redactSecrets(String(ev.error)).slice(0, 200) : undefined,
        };
        console.error("[workspace-sync]", JSON.stringify(summary));
      },
    }).catch(() => undefined);
  };

  if (route === "/v1/admin/keys" && req.method === "POST") {
    const body = await readJsonBody(req, config.maxBodyBytes);
    if (!isRecord(body) || typeof body.apiKey !== "string") {
      throw new GatewayError("`apiKey` string required.", 400, "invalid_request_error");
    }
    const enabled = body.enabled !== false;
    const label = typeof body.label === "string" ? body.label : undefined;
    const proxyUrl = typeof body.proxyUrl === "string" ? body.proxyUrl : undefined;
    const chatAgentId = typeof body.chatAgentId === "string" ? body.chatAgentId : undefined;
    const group = body.group === null ? null : typeof body.group === "string" ? body.group : undefined;
    const slot = keyPool.addKey(body.apiKey, enabled, label, proxyUrl, chatAgentId, group);
    if (enabled) {
      await ctx.syncKeyQuotas({ includeDisabled: false }).catch(() => undefined);
      scheduleEagerEnsureAgents([keyPool.resolveSlotId(slot.slotId)]);
    }
    scheduleWorkspaceSync([slot.slotId]);
    sendJson(res, 200, {
      ok: true,
      slot,
      groups: keyPool.listGroupSummaries(clientKeys.countByAccountGroup()),
      keyPool: keyPool.statusSnapshot(),
    });
    return true;
  }

  if (route === "/v1/admin/keys/export" && req.method === "POST") {
    const body = await readJsonBody(req, config.maxBodyBytes);
    const slotIds =
      isRecord(body) && Array.isArray(body.slotIds)
        ? new Set(body.slotIds.filter((x): x is string => typeof x === "string").map((id) => keyPool.resolveSlotId(id)))
        : null;
    const all = keyPool.allManagedKeys();
    const picked = slotIds && slotIds.size > 0 ? all.filter((k) => slotIds.has(k.slotId)) : all;
    sendJson(res, 200, {
      ok: true,
      exportedAt: new Date().toISOString(),
      version: 1,
      credentials: picked.map((k) => ({
        apiKey: k.rawKey,
        enabled: k.enabled,
        ...(k.label ? { label: k.label } : {}),
        ...(k.group ? { group: k.group } : {}),
        ...(k.proxyUrl ? { proxyUrl: k.proxyUrl } : {}),
        ...(k.chatAgentId ? { chatAgentId: k.chatAgentId } : {}),
      })),
    });
    return true;
  }

  if (route === "/v1/admin/keys/import-json" && req.method === "POST") {
    const body = await readJsonBody(req, config.maxBodyBytes);
    const rawList = Array.isArray(body)
      ? body
      : isRecord(body) && Array.isArray(body.credentials)
        ? body.credentials
        : isRecord(body)
          ? [body]
          : null;
    if (!rawList || rawList.length === 0) {
      throw new GatewayError("`credentials` array or credential object required.", 400, "invalid_request_error");
    }
    let imported = 0;
    let addedCount = 0;
    let updatedCount = 0;
    let skipped = 0;
    const errors: Array<{ index: number; error: string }> = [];
    const newlyAddedSlotIds: string[] = [];
    const allImportedSlotIds: string[] = [];
    for (let idx = 0; idx < rawList.length; idx += 1) {
      const item = rawList[idx];
      if (!isRecord(item)) {
        skipped += 1;
        continue;
      }
      let resolvedApiKey = typeof item.apiKey === "string" && item.apiKey.trim() ? item.apiKey.trim() : "";
      if (
        !resolvedApiKey &&
        typeof item.clientId === "string" &&
        item.clientId.trim() &&
        typeof item.clientSecret === "string" &&
        item.clientSecret.trim() &&
        typeof item.refreshToken === "string" &&
        item.refreshToken.trim() &&
        typeof item.wsHost === "string" &&
        item.wsHost.trim()
      ) {
        const candidate = serializeOAuthCredential({
          region: typeof item.region === "string" && item.region.trim() ? item.region.trim() : "us-east-1",
          issuerUrl: typeof item.issuerUrl === "string" ? item.issuerUrl.trim() : "",
          wsHost: item.wsHost.trim(),
          clientId: item.clientId.trim(),
          clientSecret: item.clientSecret.trim(),
          refreshToken: item.refreshToken.trim(),
          ...(typeof item.accessToken === "string" && item.accessToken.trim() ? { accessToken: item.accessToken.trim() } : {}),
          ...(typeof item.expiresAt === "number" && Number.isFinite(item.expiresAt) ? { expiresAt: item.expiresAt } : {}),
          ...(typeof item.accountId === "string" && item.accountId.trim() ? { accountId: item.accountId.trim() } : {}),
          ...(typeof item.email === "string" && item.email.trim() ? { email: item.email.trim() } : {}),
          ...(typeof item.name === "string" && item.name.trim() ? { name: item.name.trim() } : {}),
        });
        const validated = parseOAuthCredential(candidate);
        if (validated) {
          resolvedApiKey = serializeOAuthCredential(validated);
        }
      }
      if (!resolvedApiKey) {
        skipped += 1;
        continue;
      }
      try {
        const emailHint =
          typeof item.email === "string" && item.email.trim()
            ? item.email.trim()
            : typeof item.userEmail === "string" && item.userEmail.trim()
              ? item.userEmail.trim()
              : undefined;
        const resAdd = keyPool.addOrUpdateKey(
          resolvedApiKey,
          item.enabled !== false,
          typeof item.label === "string" && item.label.trim() ? item.label : undefined,
          typeof item.proxyUrl === "string" && item.proxyUrl.trim() ? item.proxyUrl : undefined,
          typeof item.chatAgentId === "string" && item.chatAgentId.trim() ? item.chatAgentId : undefined,
          typeof item.group === "string" && item.group.trim() ? item.group : undefined,
          emailHint,
        );
        allImportedSlotIds.push(resAdd.slot.slotId);
        if (resAdd.replaced) {
          updatedCount += 1;
        } else {
          addedCount += 1;
          newlyAddedSlotIds.push(resAdd.slot.slotId);
        }
        imported += 1;
      } catch (err) {
        skipped += 1;
        errors.push({
          index: idx,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    if (imported === 0) {
      const firstErr = errors[0]?.error;
      throw new GatewayError(
        firstErr || "No valid credentials found in JSON payload.",
        400,
        "invalid_request_error",
      );
    }
    await ctx.syncKeyQuotas({ includeDisabled: false }).catch(() => undefined);
    let finalSlotIds = Array.from(new Set(allImportedSlotIds.map((id) => keyPool.resolveSlotId(id))));
    if (newlyAddedSlotIds.length > 0) {
      const dedup = keyPool.dedupeImportedOAuthSlots(newlyAddedSlotIds);
      if (dedup.mergedCount > 0) {
        updatedCount += dedup.mergedCount;
        addedCount = Math.max(0, addedCount - dedup.mergedCount);
        finalSlotIds = Array.from(new Set(finalSlotIds.map((id) => keyPool.resolveSlotId(id))));
      }
    }
    const postSlots = keyPool.statusSnapshot();
    const eagerAgentIds = finalSlotIds.filter((id) => {
      const s = postSlots.find((x) => x.slotId === id);
      return Boolean(s && s.enabled && !s.chatAgentId);
    });
    scheduleEagerEnsureAgents(eagerAgentIds);
    scheduleWorkspaceSync(finalSlotIds);
    sendJson(res, 200, {
      ok: true,
      imported,
      added: addedCount,
      updated: updatedCount,
      skipped,
      ...(errors.length > 0 ? { errors } : {}),
      groups: keyPool.listGroupSummaries(clientKeys.countByAccountGroup()),
      keyPool: postSlots,
    });
    return true;
  }

  if (route === "/v1/admin/keys/batch" && req.method === "POST") {
    const body = await readJsonBody(req, config.maxBodyBytes);
    if (!isRecord(body) || typeof body.action !== "string" || !Array.isArray(body.slotIds)) {
      throw new GatewayError("`action` and `slotIds` array required.", 400, "invalid_request_error");
    }
    const action = body.action;
    if (
      action !== "enable" &&
      action !== "disable" &&
      action !== "delete" &&
      action !== "recheck" &&
      action !== "set-group" &&
      action !== "set-proxy"
    ) {
      throw new GatewayError("Unsupported batch action.", 400, "invalid_request_error");
    }
    const ids = body.slotIds.filter((x): x is string => typeof x === "string");
    if (action === "set-proxy") {
      let rawEntries: string[];
      if (Array.isArray(body.proxyUrls)) {
        if (!body.proxyUrls.every((x): x is string => typeof x === "string")) {
          throw new GatewayError(
            "`proxyUrl` string/null or `proxyUrls` string array required for `set-proxy` action.",
            400,
            "invalid_request_error",
          );
        }
        rawEntries = body.proxyUrls.length > 0 ? body.proxyUrls : [""];
      } else if (body.proxyUrl === null || typeof body.proxyUrl === "string") {
        rawEntries = [body.proxyUrl ?? ""];
      } else {
        throw new GatewayError(
          "`proxyUrl` string/null or `proxyUrls` string array required for `set-proxy` action.",
          400,
          "invalid_request_error",
        );
      }

      const normalizedTargets: string[] = [];
      for (const rawItem of rawEntries) {
        const trimmed = rawItem.trim();
        if (!trimmed || /^direct$/i.test(trimmed) || trimmed === "直连") {
          normalizedTargets.push("");
          continue;
        }
        try {
          normalizedTargets.push(validateProxyUrl(trimmed) ?? "");
        } catch (err) {
          throw new GatewayError(
            err instanceof Error ? err.message : "Invalid proxy URL.",
            400,
            "invalid_request_error",
          );
        }
      }

      const uniqueIds = [...new Set(ids.map((id) => keyPool.resolveSlotId(id)))];
      const beforeProxyBySlot = new Map(
        keyPool.allManagedKeys().map((k) => [k.slotId, k.proxyUrl || ""] as const),
      );
      const changedCandidateIds: string[] = [];
      let affected = 0;
      for (const id of uniqueIds) {
        if (!beforeProxyBySlot.has(id)) continue;
        const nextProxy = normalizedTargets[affected % normalizedTargets.length] ?? "";
        // `updateSlotMeta` already emits `onSlotInvalidated` -> `invalidateWarmSessionsForSlot` + standby re-warm.
        keyPool.updateSlotMeta(id, { proxyUrl: nextProxy });
        changedCandidateIds.push(id);
        affected += 1;
      }
      const afterProxyBySlot = new Map(
        keyPool.allManagedKeys().map((k) => [k.slotId, k.proxyUrl || ""] as const),
      );
      let changed = 0;
      for (const id of changedCandidateIds) {
        if ((beforeProxyBySlot.get(id) ?? "") !== (afterProxyBySlot.get(id) ?? "")) {
          changed += 1;
        }
      }
      sendJson(res, 200, {
        ok: true,
        affected,
        changed,
        groups: keyPool.listGroupSummaries(clientKeys.countByAccountGroup()),
        keyPool: keyPool.statusSnapshot(),
      });
      return true;
    }
    if (action === "set-group") {
      if (body.group !== null && typeof body.group !== "string") {
        throw new GatewayError("`group` must be a string or null.", 400, "invalid_account_group");
      }
      const normalizedTarget = normalizeAccountGroup(body.group) ?? null;
      let affected = 0;
      for (const id of ids) {
        try {
          keyPool.updateSlotMeta(keyPool.resolveSlotId(id), { group: normalizedTarget });
          affected += 1;
        } catch (err) {
          if (err instanceof GatewayError && err.code === "invalid_account_group") throw err;
          // skip missing slotId
        }
      }
      sendJson(res, 200, {
        ok: true,
        affected,
        groups: keyPool.listGroupSummaries(clientKeys.countByAccountGroup()),
        keyPool: keyPool.statusSnapshot(),
      });
      return true;
    }
    if (action === "recheck") {
      const preSnapMap = new Map(keyPool.statusSnapshot().map((s) => [s.slotId, s] as const));
      const validIds: string[] = [];
      const probeIds: string[] = [];
      const preMaskedByProbeId = new Map<string, string>();
      const seenIds = new Set<string>();
      for (const id of ids) {
        const resolved = keyPool.resolveSlotId(id);
        if (seenIds.has(resolved)) continue;
        const pre = preSnapMap.get(resolved);
        if (!pre) continue;
        seenIds.add(resolved);
        validIds.push(resolved);
        // Never probe or re-enable manually disabled slots (`!pre.enabled && !pre.autoDisabledKind`).
        if (pre.enabled || pre.autoDisabledKind) {
          probeIds.push(resolved);
          if (pre.maskedKey) preMaskedByProbeId.set(resolved, pre.maskedKey);
        }
      }
      const reports = probeIds.length
        ? await ctx.syncKeyQuotas({ includeDisabled: true, forceRefresh: true, slotIds: probeIds }).catch(() => [] as AccountQuotaReport[])
        : [];
      for (const probeId of probeIds) {
        const curId = keyPool.resolveSlotId(probeId);
        const target = keyPool.allManagedKeys().find((k) => k.slotId === curId);
        if (!target) continue;
        const curSnap = keyPool.statusSnapshot().find((s) => s.slotId === curId);
        const preMasked = preMaskedByProbeId.get(probeId);
        // Match strictly by resolved `slotId` first (prevents OAuth `maskedKey` prefix/suffix collisions);
        // fall back to `maskedKey` ONLY when unambiguous (exactly 1 matching report, e.g. legacy mock fetchers).
        const bySlotId = reports.find((r) => Boolean(r.slotId) && keyPool.resolveSlotId(r.slotId!) === curId);
        const byMaskedMatches = bySlotId
          ? []
          : reports.filter(
            (r) =>
              !r.slotId &&
              ((curSnap?.maskedKey && r.maskedKey === curSnap.maskedKey) ||
                (preMasked && r.maskedKey === preMasked)),
          );
        const mine = bySlotId ?? (byMaskedMatches.length === 1 ? byMaskedMatches[0] : undefined);
        if (mine?.status === "ok") {
          if (curSnap?.enabled && curSnap.cooldownRemainingMs > 0) {
            keyPool.updateSlotMeta(curId, { clearCooldown: true });
          }
        } else if (mine?.status === "error" && isUpstreamRecheckAuthRejection(mine.error)) {
          keyPool.reportAuthFailure(
            target.rawKey,
            mine.error || "Recheck rejected by upstream (401/403).",
            { permanent: isPermanentOAuthRevocationError(mine.error), fromQuotaSync: true },
          );
        }
      }
      const snap = keyPool.statusSnapshot();
      const resolvedSet = new Set(validIds.map((id) => keyPool.resolveSlotId(id)));
      const checked = snap.filter((s) => resolvedSet.has(s.slotId));
      const okCount = checked.filter((s) => s.enabled && !s.lastSyncError).length;
      const failedCount = checked.length - okCount;
      sendJson(res, 200, {
        ok: true,
        affected: validIds.length,
        okCount,
        failedCount,
        reports,
        groups: keyPool.listGroupSummaries(clientKeys.countByAccountGroup()),
        keyPool: snap,
      });
      return true;
    }
    let affected = 0;
    for (const id of ids) {
      try {
        const resolvedId = keyPool.resolveSlotId(id);
        if (action === "delete") {
          keyPool.removeKey(resolvedId);
          engine.invalidateWarmSessionsForSlot(resolvedId);
        } else {
          keyPool.updateSlotMeta(resolvedId, { enabled: action === "enable" });
          if (action === "disable") engine.invalidateWarmSessionsForSlot(resolvedId);
        }
        affected += 1;
      } catch {
        // skip missing slotId
      }
    }
    if (action === "enable" && affected > 0) {
      await ctx.syncKeyQuotas({ includeDisabled: false }).catch(() => undefined);
    }
    sendJson(res, 200, {
      ok: true,
      affected,
      groups: keyPool.listGroupSummaries(clientKeys.countByAccountGroup()),
      keyPool: keyPool.statusSnapshot(),
    });
    return true;
  }

  if (route === "/v1/admin/oauth/discovery-url" && req.method === "GET") {
    const disc = buildOAuthDiscoveryUrl(18080, {
      onCompleted: (oauthCred) => {
        try {
          const nextNum = keyPool.allManagedKeys().length + 1;
          const autoLabel =
            oauthCred.email?.trim() ||
            (oauthCred.accountId ? `AWS #${oauthCred.accountId.slice(-4)}` : `Account #${nextNum}`);
          const added = keyPool.addKey(serializeOAuthCredential(oauthCred), true, autoLabel);
          void ctx.syncKeyQuotas({ includeDisabled: false }).catch(() => undefined);
          scheduleEagerEnsureAgents([added.slotId]);
          scheduleWorkspaceSync([added.slotId]);
        } catch { }
      },
    });
    sendJson(res, 200, { ok: true, ...disc });
    return true;
  }

  if (route === "/v1/admin/oauth/start" && req.method === "POST") {
    const body = await readJsonBody(req, config.maxBodyBytes);
    if (!isRecord(body)) {
      throw new GatewayError("JSON object expected.", 400, "invalid_request_error");
    }
    const discoveryCallbackUrl =
      typeof body.discoveryCallbackUrl === "string" && body.discoveryCallbackUrl.trim()
        ? body.discoveryCallbackUrl.trim()
        : undefined;
    const issuerUrl = typeof body.issuerUrl === "string" && body.issuerUrl.trim() ? body.issuerUrl.trim() : undefined;
    const wsHost = typeof body.wsHost === "string" && body.wsHost.trim() ? body.wsHost.trim() : undefined;
    const region = typeof body.region === "string" && body.region.trim() ? body.region.trim() : undefined;
    const label = typeof body.label === "string" && body.label.trim() ? body.label.trim() : undefined;
    const rawProxyUrl = typeof body.proxyUrl === "string" && body.proxyUrl.trim() ? body.proxyUrl.trim() : undefined;
    let proxyUrl: string | undefined;
    if (rawProxyUrl) {
      try {
        proxyUrl = validateProxyUrl(rawProxyUrl);
      } catch (err) {
        throw new GatewayError(err instanceof Error ? err.message : "Invalid proxy URL.", 400, "invalid_proxy_url");
      }
    }
    const chatAgentId = typeof body.chatAgentId === "string" && body.chatAgentId.trim() ? body.chatAgentId.trim() : undefined;
    const enabled = body.enabled !== false;
    const group = typeof body.group === "string" && body.group.trim() ? body.group.trim() : undefined;
    const started = await startOAuthPkceFlow({
      ...(discoveryCallbackUrl ? { discoveryCallbackUrl } : {}),
      ...(issuerUrl ? { issuerUrl } : {}),
      ...(wsHost ? { wsHost } : {}),
      ...(region ? { region } : {}),
      ...(proxyUrl ? { proxyUrl } : {}),
      onCompleted: (oauthCred) => {
        try {
          const nextNum = keyPool.allManagedKeys().length + 1;
          const autoLabel =
            oauthCred.email?.trim() ||
            (oauthCred.accountId ? `AWS #${oauthCred.accountId.slice(-4)}` : `Account #${nextNum}`);
          const added = keyPool.addKey(
            serializeOAuthCredential(oauthCred),
            enabled,
            label || autoLabel,
            proxyUrl,
            chatAgentId,
            group,
          );
          if (enabled) void ctx.syncKeyQuotas({ includeDisabled: false }).catch(() => undefined);
          scheduleEagerEnsureAgents([added.slotId]);
          scheduleWorkspaceSync([added.slotId]);
        } catch { }
      },
    });
    sendJson(res, 200, { ok: true, ...started });
    return true;
  }

  if (route === "/v1/admin/oauth/status" && req.method === "GET") {
    const flowId = new URL(req.url || "/", "http://127.0.0.1").searchParams.get("flowId") || "";
    const status = getOAuthFlowStatus(flowId);
    sendJson(res, 200, { ok: true, ...status, ...(status.status === "completed" ? { keyPool: keyPool.statusSnapshot() } : {}) });
    return true;
  }

  if (route === "/v1/admin/oauth/complete" && req.method === "POST") {
    const body = await readJsonBody(req, config.maxBodyBytes);
    if (!isRecord(body) || typeof body.flowId !== "string" || typeof body.callbackUrl !== "string") {
      throw new GatewayError("`flowId` and `callbackUrl` strings are required.", 400, "invalid_request_error");
    }
    const label = typeof body.label === "string" && body.label.trim() ? body.label.trim() : undefined;
    const rawProxyUrl = typeof body.proxyUrl === "string" && body.proxyUrl.trim() ? body.proxyUrl.trim() : undefined;
    let proxyUrl: string | undefined;
    if (rawProxyUrl) {
      try {
        proxyUrl = validateProxyUrl(rawProxyUrl);
      } catch (err) {
        throw new GatewayError(err instanceof Error ? err.message : "Invalid proxy URL.", 400, "invalid_proxy_url");
      }
    }
    const chatAgentId = typeof body.chatAgentId === "string" && body.chatAgentId.trim() ? body.chatAgentId.trim() : undefined;
    const enabled = body.enabled !== false;
    const group = typeof body.group === "string" && body.group.trim() ? body.group.trim() : undefined;
    const oauthCred = await completeOAuthPkceCallback(body.flowId, body.callbackUrl);
    const nextNum = keyPool.allManagedKeys().length + 1;
    const autoLabel =
      oauthCred.email?.trim() ||
      (oauthCred.accountId ? `AWS #${oauthCred.accountId.slice(-4)}` : `Account #${nextNum}`);
    const slot = keyPool.addKey(
      serializeOAuthCredential(oauthCred),
      enabled,
      label || autoLabel,
      proxyUrl,
      chatAgentId,
      group,
    );
    if (enabled) await ctx.syncKeyQuotas({ includeDisabled: false }).catch(() => undefined);
    scheduleEagerEnsureAgents([keyPool.resolveSlotId(slot.slotId)]);
    scheduleWorkspaceSync([slot.slotId]);
    sendJson(res, 200, { ok: true, slot, keyPool: keyPool.statusSnapshot() });
    return true;
  }

  const listCloudSessionsForTarget = async (target: ReturnType<typeof keyPool.allManagedKeys>[number]) => {
    const cred = parseQuickCredential(target.rawKey);
    if (cred.mode === "oauth" && cred.oauth) {
      return listOAuthCloudSessions(cred.oauth, 100, target.proxyUrl);
    }
    if (cred.mode === "web" && cred.web) {
      return listWebCloudSessions(cred.web, 100, target.proxyUrl);
    }
    return withSharedOutpostLock(async (outpost) => {
      if (cred.mode === "token" && cred.jwt) {
        outpost.setImportedToken({ jwt: cred.jwt, wsHost: cred.wsHost, outpostId: cred.outpostId });
      } else {
        outpost.setImportedToken(null);
      }
      return outpost.listCloudSessions(100);
    });
  };

  const listCloudMatch = /^\/v1\/admin\/keys\/([a-f0-9]+)\/cloud-sessions$/.exec(route);
  if (listCloudMatch && req.method === "GET") {
    const slotId = listCloudMatch[1]!;
    const resolvedId = keyPool.resolveSlotId(slotId);
    const target = keyPool.allManagedKeys().find((k) => k.slotId === resolvedId);
    if (!target) throw new GatewayError(`Key slot '${slotId}' not found.`, 404, "not_found");
    const sessions = await listCloudSessionsForTarget(target);
    keyPool.updateSlotQuotaCache(target.rawKey, undefined, undefined, undefined, {
      cloudSessionCount: sessions.length,
    });
    sendJson(res, 200, { ok: true, count: sessions.length, sessions });
    return true;
  }

  const clearCloudForTarget = async (target: ReturnType<typeof keyPool.allManagedKeys>[number]) => {
    const cred = parseQuickCredential(target.rawKey);
    const list = await listCloudSessionsForTarget(target);
    const idSet = new Set(list.map((s) => s.id));
    let runsOk = true;
    let runsError: string | undefined;
    if (cred.mode === "oauth" && cred.oauth) {
      try {
        const wantedAnchor =
          (process.env.TASK_LANE_ANCHOR_NAME || TASK_LANE_ANCHOR_DEFAULT_NAME).trim() ||
          TASK_LANE_ANCHOR_DEFAULT_NAME;
        const scheduledAgents = await listScheduledAgents(cred.oauth, target.proxyUrl);
        const gatewayAnchorPrefixes = scheduledAgents
          .filter((a) => a.id && (a.name === wantedAnchor || a.name === "opus-proxy-slot0"))
          .map((a) => `scheduled-${a.id}--`);
        if (gatewayAnchorPrefixes.length > 0) {
          const runThreadIds = await listOAuthRunThreadIds(cred.oauth, 200, target.proxyUrl);
          for (const tid of runThreadIds) {
            if (gatewayAnchorPrefixes.some((pfx) => tid.startsWith(pfx))) {
              idSet.add(tid);
            }
          }
        }
      } catch (err) {
        runsOk = false;
        runsError = err instanceof Error ? err.message.slice(0, 160) : String(err).slice(0, 160);
      }
    }
    const allIds = [...idSet];
    const deletedViaWs = allIds.length > 0
      ? await engine.deleteCloudSessionsForKey(target.rawKey, allIds, target.proxyUrl)
      : [];
    const deletedSet = new Set(deletedViaWs);
    let purged = 0;
    let purgeOk = true;
    let purgeError: string | undefined;
    if (cred.mode === "oauth" && cred.oauth) {
      const oauthCred = cred.oauth;
      const missedIds = allIds.filter((id) => !deletedSet.has(id));
      let missIdx = 0;
      const missWorkers = Array.from({ length: Math.min(5, missedIds.length) }, async () => {
        while (missIdx < missedIds.length) {
          const id = missedIds[missIdx++]!;
          const res = await softDeleteOAuthSession(oauthCred, id, target.proxyUrl).catch(() => ({ deleted: false }));
          if (res.deleted) deletedSet.add(id);
        }
      });
      await Promise.all(missWorkers);
      try {
        const purgeRes = await purgeDeletedOAuthSessions(oauthCred, 0, target.proxyUrl);
        purged = purgeRes.purged;
      } catch (err) {
        purgeOk = false;
        purgeError = err instanceof Error ? err.message.slice(0, 160) : String(err).slice(0, 160);
      }
    }
    engine.invalidateTaskLaneForKey(target.rawKey);
    const softRemaining = Math.max(0, allIds.length - deletedSet.size);
    const remaining = purgeOk ? softRemaining : allIds.length;
    const partial = !runsOk || !purgeOk || softRemaining > 0;
    const warning = [
      !runsOk ? `api/runs failed: ${runsError}` : "",
      !purgeOk ? `hard-purge failed: ${purgeError}` : "",
    ]
      .filter(Boolean)
      .join("; ");
    keyPool.updateSlotQuotaCache(target.rawKey, undefined, undefined, undefined, {
      cloudSessionCount: remaining,
    });
    return {
      deleted: deletedSet.size,
      purged,
      remaining,
      purgeOk,
      runsOk,
      partial,
      ...(warning ? { warning } : {}),
    };
  };

  if (route === "/v1/admin/keys/clear-cloud-sessions" && req.method === "POST") {
    const body = (await readJsonBody(req, config.maxBodyBytes)) as { slotIds?: string[] };
    const requestedIds = Array.isArray(body?.slotIds)
      ? body.slotIds.map((id) => keyPool.resolveSlotId(String(id || "").trim())).filter(Boolean)
      : [];
    const requestedSet = new Set(requestedIds);
    const allKeys = keyPool.allManagedKeys();
    const targets = requestedSet.size > 0
      ? allKeys.filter((k) => requestedSet.has(k.slotId))
      : allKeys;
    const settled: Array<
      PromiseSettledResult<{
        slotId: string;
        label: string;
        deleted: number;
        purged: number;
        remaining: number;
        purgeOk: boolean;
        runsOk: boolean;
        partial: boolean;
        warning?: string;
      }>
    > = new Array(targets.length);
    let cursor = 0;
    const workers = Array.from({ length: Math.min(4, targets.length) }, async () => {
      while (cursor < targets.length) {
        const idx = cursor++;
        const target = targets[idx]!;
        try {
          const r = await clearCloudForTarget(target);
          settled[idx] = { status: "fulfilled", value: { slotId: target.slotId, label: target.label || target.slotId, ...r } };
        } catch (reason) {
          settled[idx] = { status: "rejected", reason };
        }
      }
    });
    await Promise.all(workers);
    let totalDeleted = 0;
    let totalPurged = 0;
    let okCount = 0;
    let partialCount = 0;
    let failedCount = 0;
    const results = settled.map((item, idx) => {
      const target = targets[idx]!;
      if (item.status === "fulfilled") {
        totalDeleted += item.value.deleted;
        totalPurged += item.value.purged;
        if (item.value.partial) {
          partialCount += 1;
          return { ...item.value, status: "partial" as const };
        }
        okCount += 1;
        return { ...item.value, status: "ok" as const };
      }
      failedCount += 1;
      return {
        slotId: target.slotId,
        label: target.label || target.slotId,
        deleted: 0,
        purged: 0,
        remaining: 0,
        purgeOk: false,
        runsOk: false,
        partial: false,
        status: "error" as const,
        error: item.reason instanceof Error ? item.reason.message : String(item.reason),
      };
    });
    sendJson(res, 200, {
      ok: true,
      totalDeleted,
      totalPurged,
      okCount,
      partialCount,
      failedCount,
      results,
      keyPool: keyPool.statusSnapshot(),
    });
    return true;
  }

  const clearCloudMatch = /^\/v1\/admin\/keys\/([a-f0-9]+)\/clear-cloud-sessions$/.exec(route);
  if (clearCloudMatch && req.method === "POST") {
    const slotId = clearCloudMatch[1]!;
    const resolvedId = keyPool.resolveSlotId(slotId);
    const target = keyPool.allManagedKeys().find((k) => k.slotId === resolvedId);
    if (!target) throw new GatewayError(`Key slot '${slotId}' not found.`, 404, "not_found");
    const r = await clearCloudForTarget(target);
    sendJson(res, 200, {
      ok: true,
      deleted: r.deleted,
      purged: r.purged,
      remaining: r.remaining,
      purgeOk: r.purgeOk,
      runsOk: r.runsOk,
      status: r.partial ? "partial" : "ok",
      ...(r.warning ? { warning: r.warning } : {}),
      keyPool: keyPool.statusSnapshot(),
    });
    return true;
  }

  const recheckMatch = /^\/v1\/admin\/keys\/([a-f0-9]+)\/recheck$/.exec(route);
  if (recheckMatch && req.method === "POST") {
    const slotId = recheckMatch[1]!;
    const resolvedPreId = keyPool.resolveSlotId(slotId);
    const preSnap = keyPool.statusSnapshot().find((s) => s.slotId === resolvedPreId);
    const target = keyPool.allManagedKeys().find((k) => k.slotId === resolvedPreId);
    if (!target || !preSnap) throw new GatewayError("Key slot not found.", 404, "not_found");
    if (!preSnap.enabled && !preSnap.autoDisabledKind) {
      sendJson(res, 200, {
        ok: true,
        recovered: false,
        slot: preSnap,
        groups: keyPool.listGroupSummaries(clientKeys.countByAccountGroup()),
        keyPool: keyPool.statusSnapshot(),
      });
      return true;
    }
    const reports = await ctx
      .syncKeyQuotas({ includeDisabled: true, forceRefresh: true, slotIds: [resolvedPreId] })
      .catch(() => [] as AccountQuotaReport[]);
    const resolvedSlotId = keyPool.resolveSlotId(resolvedPreId);
    const updatedTarget = keyPool.allManagedKeys().find((k) => k.slotId === resolvedSlotId);
    const midSnap = keyPool.statusSnapshot().find((s) => s.slotId === resolvedSlotId);
    const bySlotId = reports.find((r) => Boolean(r.slotId) && keyPool.resolveSlotId(r.slotId!) === resolvedSlotId);
    const byMaskedMatches = bySlotId
      ? []
      : reports.filter(
        (r) =>
          !r.slotId &&
          ((midSnap?.maskedKey && r.maskedKey === midSnap.maskedKey) ||
            (preSnap.maskedKey && r.maskedKey === preSnap.maskedKey)),
      );
    const mine =
      bySlotId ??
      (byMaskedMatches.length === 1 ? byMaskedMatches[0] : reports.length === 1 && !reports[0]?.slotId ? reports[0] : undefined);
    if (updatedTarget) {
      if (mine?.status === "ok") {
        if (midSnap?.enabled && midSnap.cooldownRemainingMs > 0) {
          keyPool.updateSlotMeta(resolvedSlotId, { clearCooldown: true });
        }
      } else if (mine?.status === "error" && isUpstreamRecheckAuthRejection(mine.error)) {
        keyPool.reportAuthFailure(
          updatedTarget.rawKey,
          mine.error || "Recheck rejected by upstream (401/403).",
          { permanent: isPermanentOAuthRevocationError(mine.error), fromQuotaSync: true },
        );
      }
    }
    const finalSnap = keyPool.statusSnapshot();
    const status = finalSnap.find((s) => s.slotId === resolvedSlotId);
    sendJson(res, 200, {
      ok: true,
      recovered: Boolean(status?.enabled && !status?.lastSyncError && mine?.status === "ok"),
      slot: status,
      groups: keyPool.listGroupSummaries(clientKeys.countByAccountGroup()),
      keyPool: finalSnap,
    });
    return true;
  }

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
    const targets =
      requestedSet.size > 0
        ? allKeys.filter((k) => requestedSet.has(k.slotId))
        : allKeys.filter((k) => k.enabled);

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
    const workers = Array.from({ length: Math.min(3, targets.length) }, async () => {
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
        error: item.reason instanceof Error ? item.reason.message : String(item.reason),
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
    if (body.setAsDefault === true) {
      keyPool.updateSlotMeta(resolvedId, { chatAgentId: updated.agentId });
    }
    // Always invalidate warm sessions for this slot so active threads pick up the newly published instructions/agentId immediately
    // while keeping healthy standby sockets open (`session_connect` does not bind `chat_agent_id`).
    engine.invalidateWarmSessionsForSlot(resolvedId, { keepStandby: true });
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

  const adminKeyMatch = /^\/v1\/admin\/keys\/([a-f0-9]+)$/.exec(route);
  if (adminKeyMatch) {
    const slotId = adminKeyMatch[1]!;
    const resolvedId = keyPool.resolveSlotId(slotId);
    if (req.method === "DELETE") {
      keyPool.removeKey(resolvedId);
      engine.invalidateWarmSessionsForSlot(resolvedId);
      sendJson(res, 200, {
        ok: true,
        groups: keyPool.listGroupSummaries(clientKeys.countByAccountGroup()),
        keyPool: keyPool.statusSnapshot(),
      });
      return true;
    }
    if (req.method === "PATCH") {
      const body = await readJsonBody(req, config.maxBodyBytes);
      if (!isRecord(body)) throw new GatewayError("JSON object expected.", 400, "invalid_request_error");
      const before = keyPool.allManagedKeys().find((k) => k.slotId === resolvedId);
      keyPool.updateSlotMeta(resolvedId, {
        ...(typeof body.enabled === "boolean" ? { enabled: body.enabled } : {}),
        ...(typeof body.label === "string" ? { label: body.label } : {}),
        ...(body.group === null || typeof body.group === "string" ? { group: body.group } : {}),
        ...(typeof body.proxyUrl === "string" ? { proxyUrl: body.proxyUrl } : {}),
        ...(typeof body.chatAgentId === "string" ? { chatAgentId: body.chatAgentId } : {}),
        ...(body.clearCooldown === true ? { clearCooldown: true } : {})
      });
      const after = keyPool.allManagedKeys().find((k) => k.slotId === resolvedId);
      const proxyChanged = !before || !after || (before.proxyUrl || "") !== (after.proxyUrl || "");
      const disabledNow = Boolean(before && after && before.enabled && !after.enabled);
      if (proxyChanged || disabledNow) {
        engine.invalidateWarmSessionsForSlot(resolvedId);
      } else if (
        (before.chatAgentId || "") !== (after.chatAgentId || "") ||
        (before.group || "") !== (after.group || "")
      ) {
        engine.invalidateWarmSessionsForSlot(resolvedId, { keepStandby: true });
      }
      sendJson(res, 200, {
        ok: true,
        groups: keyPool.listGroupSummaries(clientKeys.countByAccountGroup()),
        keyPool: keyPool.statusSnapshot(),
      });
      return true;
    }
  }

  return false;
}
