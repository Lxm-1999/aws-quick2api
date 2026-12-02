/**
 * Wire-in hook for "sync explicit local project roots to upstream workspaces".
 *
 * Off by default: nothing is collected or uploaded unless BOTH
 * `WORKSPACE_SYNC_ENABLED=true|1|yes` and an explicit `WORKSPACE_SYNC_ROOTS_JSON`
 * array are present. No drive root, filesystem root or cwd is ever scanned.
 *
 * This module never logs an absolute path, raw key or token. All errors are
 * redacted with `redactWorkspaceError` before they reach a logger or summary.
 */

import crypto from "node:crypto";
import { mkdir, readFile as fsReadFile, writeFile as fsWriteFile } from "node:fs/promises";
import path from "node:path";
import { parseQuickCredential } from "../aws-quick/outpost-singleton.js";
import { uploadOAuthTextAttachment } from "../aws-quick/oauth-client.js";
import { chmodBestEffort } from "./fs-chmod.js";
import {
  collectWorkspaceManifest as defaultCollectWorkspaceManifest,
  redactWorkspaceError,
  syncWorkspaceManifest as defaultSyncWorkspaceManifest,
  WORKSPACE_SYNC_DEFAULT_CONCURRENCY,
  type SyncWorkspaceManifestResult,
  type WorkspaceManifest,
  type WorkspaceRoot,
  type WorkspaceUploader,
} from "./workspace-sync.js";

export const WORKSPACE_SYNC_ENABLED_ENV = "WORKSPACE_SYNC_ENABLED";
export const WORKSPACE_SYNC_ROOTS_JSON_ENV = "WORKSPACE_SYNC_ROOTS_JSON";
export const WORKSPACE_SYNC_STATE_FILENAME = "workspace-sync-state.json";

export interface WorkspaceSyncRoot extends WorkspaceRoot {}

/** Parse the explicit roots JSON array. Invalid / empty input yields []. */
export function parseWorkspaceSyncRoots(raw: string | undefined): WorkspaceSyncRoot[] {
  if (typeof raw !== "string" || !raw.trim()) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];

  const roots: WorkspaceSyncRoot[] = [];
  const seen = new Set<string>();
  for (const item of parsed) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const entry = item as { label?: unknown; absPath?: unknown };
    const label = typeof entry.label === "string" ? entry.label.trim() : "";
    const rawPath = typeof entry.absPath === "string" ? entry.absPath.trim() : "";
    if (!label || !rawPath) continue;
    if (isForbiddenOrRelativeRoot(rawPath)) continue;
    const key = `${label}\u0000${rawPath}`;
    if (seen.has(key)) continue;
    seen.add(key);
    roots.push({ label, absPath: rawPath });
  }
  return roots;
}

/**
 * Reject empty strings, drive roots (`C:`, `C:/`), filesystem roots (`/`, `//`),
 * UNC paths and relative paths. Relative paths are rejected so a misconfigured
 * value can never silently make the gateway scan its cwd.
 */
function isForbiddenOrRelativeRoot(rawPath: string): boolean {
  const normalized = rawPath.trim().replace(/\\/g, "/");
  if (!normalized) return true;
  // UNC / namespace roots and bare backslash paths are never valid project roots.
  if (rawPath.trim().startsWith("\\")) return true;
  if (/^\/{2,}/.test(normalized)) return true;
  // Filesystem root (any number of leading slashes already handled above).
  if (normalized === "/") return true;
  // Windows drive root / drive-relative notation.
  if (/^[A-Za-z]:$/.test(normalized) || /^[A-Za-z]:\/?$/.test(normalized)) return true;
  // Must be an explicit absolute directory, never a cwd-relative path.
  const isAbsolute = /^[A-Za-z]:\//.test(normalized) || normalized.startsWith("/");
  return !isAbsolute;
}

/** `WORKSPACE_SYNC_ENABLED` alone is not enough: roots must also be configured. */
export function workspaceSyncHookEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const flag = String(env?.[WORKSPACE_SYNC_ENABLED_ENV] ?? "").trim().toLowerCase();
  if (flag !== "true" && flag !== "1" && flag !== "yes") return false;
  return parseWorkspaceSyncRoots(env?.[WORKSPACE_SYNC_ROOTS_JSON_ENV]).length > 0;
}

/** Stable, path-free digest over (rootLabel, relPath, size, mtimeMs). */
export function workspaceSyncManifestDigest(manifest: Pick<WorkspaceManifest, "files">): string {
  const rows = (manifest?.files ?? [])
    .map((file) => ({
      rootLabel: String(file?.rootLabel ?? ""),
      relPath: String(file?.relPath ?? ""),
      size: String(file?.size ?? 0),
      mtimeMs: String(file?.mtimeMs ?? 0),
    }))
    .sort((a, b) =>
      (a.rootLabel < b.rootLabel ? -1 : a.rootLabel > b.rootLabel ? 1 : 0) ||
      (a.relPath < b.relPath ? -1 : a.relPath > b.relPath ? 1 : 0) ||
      (a.size < b.size ? -1 : a.size > b.size ? 1 : 0) ||
      (a.mtimeMs < b.mtimeMs ? -1 : a.mtimeMs > b.mtimeMs ? 1 : 0));
  const hash = crypto.createHash("sha256");
  for (const row of rows) {
    hash.update(`${row.rootLabel}\u0000${row.relPath}\u0000${row.size}\u0000${row.mtimeMs}\u0000`);
  }
  return hash.digest("hex");
}

/** Deterministic UUID v4 derived from clientId/accountId (never a chat thread id). */
export function workspaceSyncThreadId(accountId: string, clientId: string): string {
  const bytes = crypto.createHash("sha256")
    .update(`aws-quick-workspace-sync\u0000${clientId}\u0000${accountId}`)
    .digest()
    .subarray(0, 16);
  bytes[6] = (bytes[6]! & 0x0f) | 0x40;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** Upload filename: label + flattened relative path; never contains an absolute path. */
export function workspaceSyncAttachmentName(rootLabel: string, relPath: string): string {
  return `${rootLabel}__${String(relPath).replace(/[\\/]/g, "_")}`;
}

export interface WorkspaceUploaderFactoryParams {
  accountId: string;
  getRawKeyByAccountId: (id: string) => string | undefined;
  readFile: (p: string) => Promise<string>;
  /** Optional per-account proxy URL (from an account mapping or the raw key). */
  proxyUrl?: string;
  signal?: AbortSignal;
  logger?: (ev: Record<string, unknown>) => void;
}

export type WorkspaceUploaderFactory = (params: WorkspaceUploaderFactoryParams) => WorkspaceUploader;

interface StateFile {
  version: 1;
  /** Per-account last-synced manifest digest + epoch ms. No paths or content. */
  accounts: Record<string, { digest: string; at: number }>;
}

export interface ScheduleWorkspaceSyncOptions {
  enabled?: boolean;
  roots: readonly WorkspaceRoot[];
  dataDir?: string;
  accountIds: string[];
  getRawKeyByAccountId: (id: string) => string | undefined;
  now?: () => number;
  collect?: typeof defaultCollectWorkspaceManifest;
  sync?: typeof defaultSyncWorkspaceManifest;
  readFile?: (p: string) => Promise<string>;
  uploaderFactory?: WorkspaceUploaderFactory;
  logger?: (ev: Record<string, unknown>) => void;
  signal?: AbortSignal;
  /** Optional proxy lookup; the default uploader falls back to a JSON field in the raw key. */
  getProxyUrlByAccountId?: (id: string) => string | undefined;
  /** Injectable state I/O (tests / restricted filesystems). */
  readStateFile?: (p: string) => Promise<string | undefined>;
  writeStateFile?: (p: string, content: string) => Promise<void>;
}

export interface WorkspaceSyncScheduleResult {
  enabled: boolean;
  reason: "disabled" | "no_roots" | "no_accounts" | "collect_failed" | "completed";
  digest?: string;
  accounts: string[];
  skippedAccounts: string[];
  collected?: { files: number; bytes: number };
  sync?: SyncWorkspaceManifestResult;
  /** Redacted error message; never contains a path, raw key or token. */
  error?: string;
  at: number;
}

const inMemoryState = new Map<string, string>();
const activeRuns = new Map<string, Promise<WorkspaceSyncScheduleResult>>();

/**
 * `redactWorkspaceError` strips paths; this additionally masks credential-like
 * key=value fragments so a raw key/token embedded in an error can never reach a
 * logger or a returned summary.
 */
function redactHookError(err: unknown): string {
  return redactWorkspaceError(err)
    .replace(/\b([A-Za-z0-9_.-]*(?:token|secret|password|passwd|key|auth)[A-Za-z0-9_.-]*)\s*[:=]\s*[^\s,;)]+/gi, "$1=<redacted>")
    .replace(/\b(?:aoa|aor|sk|ghp|gho)_[A-Za-z0-9._-]{6,}/g, "<redacted>")
    .replace(/\boauth:[A-Za-z0-9_-]{8,}/g, "oauth:<redacted>");
}

function safeLogger(logger: ((ev: Record<string, unknown>) => void) | undefined): (ev: Record<string, unknown>) => void {
  return (ev) => {
    try {
      logger?.(ev);
    } catch {
      // Logging must never break the background sync.
    }
  };
}

function stateCacheKey(dataDir: string | undefined, accountId: string): string {
  return `${dataDir ?? "<memory>"}\u0000${accountId}`;
}

const defaultReadStateFile: NonNullable<ScheduleWorkspaceSyncOptions["readStateFile"]> = async (p) => {
  try {
    return await fsReadFile(p, "utf8");
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    return code === "ENOENT" ? undefined : (() => { throw err; })();
  }
};

const defaultWriteStateFile: NonNullable<ScheduleWorkspaceSyncOptions["writeStateFile"]> = async (p, content) => {
  const dir = path.dirname(p);
  try {
    await mkdir(dir, { recursive: true });
  } catch {
    // Persistence is best-effort; never block the main flow.
    return;
  }
  await fsWriteFile(p, content, { mode: 0o600, encoding: "utf8" });
  await chmodBestEffort(p, 0o600);
};

function parseState(raw: string | undefined): StateFile {
  const empty: StateFile = { version: 1, accounts: {} };
  if (!raw) return empty;
  try {
    const parsed = JSON.parse(raw) as Partial<StateFile>;
    if (!parsed || parsed.version !== 1 || !parsed.accounts || typeof parsed.accounts !== "object") return empty;
    const accounts: StateFile["accounts"] = {};
    for (const [id, entry] of Object.entries(parsed.accounts)) {
      if (!id || !entry || typeof entry !== "object") continue;
      const digest = (entry as { digest?: unknown }).digest;
      const at = (entry as { at?: unknown }).at;
      if (typeof digest === "string" && /^[a-f0-9]{64}$/i.test(digest) && typeof at === "number") {
        accounts[id] = { digest, at };
      }
    }
    return { version: 1, accounts };
  } catch {
    return empty;
  }
}

function proxyFromRawKey(rawKey: string): string | undefined {
  if (!rawKey.trim().startsWith("{")) return undefined;
  try {
    const obj = JSON.parse(rawKey) as { proxyUrl?: unknown };
    return typeof obj.proxyUrl === "string" && obj.proxyUrl.trim() ? obj.proxyUrl.trim() : undefined;
  } catch {
    return undefined;
  }
}

function defaultUploaderFactory(params: WorkspaceUploaderFactoryParams): WorkspaceUploader {
  const log = safeLogger(params.logger);
  return async ({ accountId, file }) => {
    const rawKey = params.getRawKeyByAccountId(accountId);
    if (!rawKey) {
      log({ event: "workspace-sync.skipped", reason: "no_credential", accountId });
      return;
    }
    const cred = parseQuickCredential(rawKey);
    if (cred.mode !== "oauth" || !cred.oauth) {
      // OAuth web accounts are traffic-only; never upload for other credential modes.
      log({ event: "workspace-sync.skipped", reason: "non_oauth", accountId });
      return;
    }
    const text = await params.readFile(file.absPath);
    const filename = workspaceSyncAttachmentName(file.rootLabel, file.relPath);
    await uploadOAuthTextAttachment(
      cred.oauth,
      workspaceSyncThreadId(accountId, cred.oauth.clientId),
      filename,
      text,
      params.proxyUrl ?? proxyFromRawKey(rawKey),
      params.signal,
    );
  };
}

/**
 * Fire-and-forget friendly entry point. Never throws for collect / state / upload
 * failures: callers can safely use `void scheduleWorkspaceSyncForAccounts({...}).catch(() => undefined)`.
 */
export async function scheduleWorkspaceSyncForAccounts(
  options: ScheduleWorkspaceSyncOptions,
): Promise<WorkspaceSyncScheduleResult> {
  const log = safeLogger(options.logger);
  const now = options.now ?? (() => Date.now());
  const at = now();
  const base = (reason: WorkspaceSyncScheduleResult["reason"]): WorkspaceSyncScheduleResult => ({
    enabled: options.enabled === true,
    reason,
    accounts: [],
    skippedAccounts: [],
    at,
  });

  try {
    if (options.enabled !== true) return base("disabled");
    const roots = Array.isArray(options.roots) ? options.roots.filter((r) => Boolean(r?.absPath && r?.label)) : [];
    if (roots.length === 0) return base("no_roots");
    const accountIds = Array.from(new Set((options.accountIds ?? []).filter((id) => typeof id === "string" && id.trim() !== "")));
    if (accountIds.length === 0) return base("no_accounts");

    let manifest: WorkspaceManifest;
    try {
      manifest = await (options.collect ?? defaultCollectWorkspaceManifest)({ roots, signal: options.signal });
    } catch (err) {
      const error = redactHookError(err);
      log({ event: "workspace-sync.collect_failed", error });
      return { ...base("collect_failed"), error };
    }

    const digest = workspaceSyncManifestDigest(manifest);
    const result: WorkspaceSyncScheduleResult = {
      ...base("completed"),
      digest,
      accounts: [],
      collected: { files: manifest.stats?.files ?? manifest.files.length, bytes: manifest.stats?.bytes ?? 0 },
    };

    const statePath = options.dataDir ? path.join(options.dataDir, WORKSPACE_SYNC_STATE_FILENAME) : undefined;
    let state: StateFile = { version: 1, accounts: {} };
    if (statePath) {
      try {
        state = parseState(await (options.readStateFile ?? defaultReadStateFile)(statePath));
      } catch (err) {
        log({ event: "workspace-sync.state_read_failed", error: redactHookError(err) });
      }
    }

    const needsSync: string[] = [];
    for (const accountId of accountIds) {
      const cacheKey = stateCacheKey(options.dataDir, accountId);
      const cached = inMemoryState.get(cacheKey) ?? state.accounts[accountId]?.digest;
      if (cached === digest) continue;

      if (!options.uploaderFactory) {
        const rawKey = options.getRawKeyByAccountId(accountId);
        if (!rawKey) {
          result.skippedAccounts.push(accountId);
          log({ event: "workspace-sync.skipped", reason: "no_credential", accountId });
          continue;
        }
        const cred = parseQuickCredential(rawKey);
        if (cred.mode !== "oauth" || !cred.oauth) {
          result.skippedAccounts.push(accountId);
          log({ event: "workspace-sync.skipped", reason: "non_oauth", accountId });
          continue;
        }
      }
      needsSync.push(accountId);
    }

    if (needsSync.length === 0) {
      log({ event: "workspace-sync.unchanged", digest });
      return result;
    }

    // Avoid duplicate concurrent runs (e.g. two admin callbacks firing together).
    const runKey = `${options.dataDir ?? "<memory>"}\u0000${digest}\u0000${needsSync.join(",")}`;
    const active = activeRuns.get(runKey);
    if (active) return active;

    const run = (async (): Promise<WorkspaceSyncScheduleResult> => {
      const readFile = options.readFile ?? ((p: string) => fsReadFile(p, "utf8"));
      const factory = options.uploaderFactory ?? defaultUploaderFactory;
      for (const accountId of needsSync) {
        const rawKey = options.getRawKeyByAccountId(accountId);
        const proxyUrl = options.getProxyUrlByAccountId?.(accountId) ?? (rawKey ? proxyFromRawKey(rawKey) : undefined);
        const uploaderFactoryContext: WorkspaceUploaderFactoryParams = {
          accountId,
          getRawKeyByAccountId: options.getRawKeyByAccountId,
          readFile,
          logger: options.logger,
        };
        if (options.signal) uploaderFactoryContext.signal = options.signal;
        if (proxyUrl) uploaderFactoryContext.proxyUrl = proxyUrl;
        // One uploader per account; default factory handles OAuth detection itself.
        const uploader = factory(uploaderFactoryContext);
        const sync = await (options.sync ?? defaultSyncWorkspaceManifest)({
          manifest,
          accountIds: [accountId],
          uploader,
          concurrency: WORKSPACE_SYNC_DEFAULT_CONCURRENCY,
          signal: options.signal,
        }).catch((err: unknown) => {
          const error = redactHookError(err);
          log({ event: "workspace-sync.sync_failed", accountId, error });
          return null;
        });

        const failed = sync?.totals.failed ?? 0;
        result.accounts.push(accountId);
        if (!sync || failed > 0) {
          result.error = sync ? `${failed} upload(s) failed` : "sync failed";
        } else {
          const cacheKey = stateCacheKey(options.dataDir, accountId);
          inMemoryState.set(cacheKey, digest);
          state.accounts[accountId] = { digest, at: now() };
          log({ event: "workspace-synced", accountId, digest });
        }
      }

      if (statePath) {
        try {
          const writeStateFile = options.writeStateFile ?? defaultWriteStateFile;
          await writeStateFile(statePath, JSON.stringify(state));
        } catch (err) {
          log({ event: "workspace-sync.state_write_failed", error: redactHookError(err) });
        }
      }
      return result;
    })();

    activeRuns.set(runKey, run);
    try {
      return await run;
    } finally {
      if (activeRuns.get(runKey) === run) activeRuns.delete(runKey);
    }
  } catch (err) {
    // Last-resort guard: a scheduling bug must never propagate to the admin route.
    const error = redactHookError(err);
    log({ event: "workspace-sync.unexpected_error", error });
    return { ...base("collect_failed"), error };
  }
}
