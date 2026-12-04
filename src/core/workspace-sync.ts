/**
 * Local project path -> upstream workspace manifest syncing core.
 *
 * This module is deliberately transport-agnostic: it only BUILDS a manifest of
 * safe, text/code files under explicit roots and DISPATCHES that manifest to
 * per-account uploader callbacks. It never performs a network request, reads
 * .env or any real user directory, or logs an absolute path.
 *
 * Wire-in is a separate step (admin route / engine hook); callers own the
 * uploader that actually reads `file.absPath` and talks to the upstream.
 */

import { lstat, readdir } from "node:fs/promises";
import path from "node:path";

/** A single file entry in a workspace manifest. */
export interface WorkspaceFile {
  /** Label of the explicit root this file came from. */
  rootLabel: string;
  /** POSIX-style path relative to the root, normalized and never absolute. */
  relPath: string;
  /**
   * Absolute path for the uploader's internal use only. Must never be logged,
   * returned to a user, or embedded in an error message.
   */
  absPath: string;
  size: number;
  mtimeMs: number;
}

export type WorkspaceSkipReason =
  | "sensitive"
  | "symlink"
  | "extension"
  | "too-large"
  | "file-limit"
  | "total-limit"
  | "unreadable";

export interface WorkspaceSkip {
  relPath: string;
  reason: WorkspaceSkipReason;
}

/** Aggregate counters for one collectWorkspaceManifest run. */
export interface WorkspaceManifestStats {
  files: number;
  bytes: number;
  skippedSensitive: number;
  skippedSymlink: number;
  skippedExtension: number;
  skippedTooLarge: number;
  skippedFileLimit: number;
  skippedTotalLimit: number;
  skippedUnreadable: number;
}

export interface WorkspaceManifest {
  files: WorkspaceFile[];
  /** Sorted by relPath (then rootLabel) for deterministic display and diffing. */
  skipped: WorkspaceSkip[];
  stats: WorkspaceManifestStats;
}

/** Default collect caps (conservative). */
export const WORKSPACE_SYNC_DEFAULT_MAX_FILES = 500;
export const WORKSPACE_SYNC_DEFAULT_MAX_FILE_BYTES = 256 * 1024;
export const WORKSPACE_SYNC_DEFAULT_TOTAL_BYTES = 16 * 1024 * 1024;
/** Default sync behaviour. */
export const WORKSPACE_SYNC_DEFAULT_CONCURRENCY = 1;
export const WORKSPACE_SYNC_DEFAULT_RETRIES = 2;

/**
 * Default allow-list of text/code extensions. Anything outside this set is
 * skipped unless the caller replaces/extends it via `allowedExtensions`.
 */
export const WORKSPACE_SYNC_DEFAULT_ALLOWED_EXTENSIONS: ReadonlySet<string> = new Set([
  ".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".mts", ".cts",
  ".json", ".jsonc", ".yaml", ".yml", ".toml", ".md", ".mdx", ".txt",
  ".html", ".htm", ".css", ".scss", ".less",
  ".py", ".rb", ".go", ".rs", ".java", ".kt", ".kts", ".swift",
  ".c", ".h", ".cc", ".cpp", ".hpp", ".cs", ".php", ".sh", ".bash",
  ".ps1", ".sql", ".graphql", ".gql", ".proto", ".vue", ".svelte",
  ".gitignore", ".dockerignore", ".editorconfig",
  ".properties", ".ini", ".cfg", ".conf", ".tf", ".tfvars", ".csv",
]);

const REASON_TO_STAT_KEY: Record<WorkspaceSkipReason, keyof WorkspaceManifestStats> = {
  sensitive: "skippedSensitive",
  symlink: "skippedSymlink",
  extension: "skippedExtension",
  "too-large": "skippedTooLarge",
  "file-limit": "skippedFileLimit",
  "total-limit": "skippedTotalLimit",
  unreadable: "skippedUnreadable",
};

/** Exact file names that are always secret material, regardless of extension. */
const SENSITIVE_EXACT_FILES: ReadonlySet<string> = new Set([
  ".env",
  ".env.local",
  ".env.production",
  "gateway-keys.json",
  "pool-state.json",
  "admin-session.key",
  "account-identities.json",
  "memory-store.json",
  "session-ledger.json",
  // Browser credential / session stores that must never leave the machine.
  "cookies", "cookies.sqlite", "cookies.sqlite-journal", "local state",
  "local state.json", "login data", "web data", "history", "history.sqlite",
  "key4.db", "key3.db", "logins.json", "signons.sqlite", "places.sqlite",
]);

/** Directory segments that are skipped entirely (with their descendants). */
const SENSITIVE_DIR_NAMES: ReadonlySet<string> = new Set([
  ".git", "node_modules", "dist", "build", "out", "target", "coverage",
  ".next", ".cache", ".idea", ".vscode", "venv", ".venv", "__pycache__",
  "appdata", "application data", "credential", "credentials",
  "browser", "browsers", "user data", "userdata", "profiles",
  "sessions", "session storage", "local storage",
]);

/** Substring patterns that mark a path (file OR directory) as sensitive. */
const SENSITIVE_SUBSTRINGS: readonly string[] = [
  "secret", "token", "password", "passwd", "credential", "private_key",
  "privatekey", "id_rsa", "id_dsa", "id_ecdsa", "id_ed25519",
  // Browser / credential directories, checked case-insensitively.
  "appdata", "cookies", "local state", "login data", "web data", "user data",
];

/**
 * Windows reserves these names and rejects common filesystem calls. They are
 * also never valid project files, so treat them as "not found" (skip silently).
 */
const WINDOWS_RESERVED_NAMES: ReadonlySet<string> = new Set([
  "con", "prn", "aux", "nul",
  ...Array.from({ length: 32 }, (_, i) => `com${i + 1}`),
  ...Array.from({ length: 9 }, (_, i) => `lpt${i + 1}`),
]);

function isDotEnvFile(name: string): boolean {
  return /^\.env(?:\.|$)/i.test(name);
}

function hasSensitiveSubstring(lower: string): boolean {
  // State files AND every backup/copy of them. Matching only `<name>.` or end-of-string let
  // `pool-state-backup.json` through — that file carries real `oauth:` credentials and would have
  // been uploaded to an upstream account. Anything that STARTS with one of these names is skipped.
  if (/^(?:pool-state|session-ledger|gateway-keys|account-identities|memory-store|model-access|usage-ledger|request-traces|profiles|admin-password|admin-session)(?:[.\-_]|$)/.test(lower)) {
    return true;
  }
  return SENSITIVE_SUBSTRINGS.some((fragment) => lower.includes(fragment));
}

/**
 * Pure filter for a root-relative POSIX path. Returns a skip reason or null.
 * Directories must end with "/" so directory-only and file-only rules can be
 * expressed unambiguously; callers pass `true` for `isDirectory`.
 */
export function filterWorkspaceFile(
  relPath: string,
  options: Pick<CollectWorkspaceManifestOptions, "allowedExtensions"> = {},
  isDirectory = false,
): WorkspaceSkipReason | null {
  const raw = typeof relPath === "string" ? relPath : "";
  // Reject obvious absolute paths / drive prefixes / escapes before normalizing.
  if (!raw || raw.includes("\\") || raw.includes(":")) return "sensitive";
  const normalized = normalizeRelPath(raw, isDirectory);
  if (!normalized || normalized.startsWith("/") || normalized.includes("..")) return "sensitive";

  const segments = normalized.replace(/\/$/, "").split("/").filter(Boolean);
  const lowerSegments = segments.map((s) => s.toLowerCase());
  const last = lowerSegments[lowerSegments.length - 1] ?? "";

  // Sensitive directory segments apply to both the directory itself and every
  // descendant (e.g. node_modules/foo/index.ts).
  if (lowerSegments.some((s) => SENSITIVE_DIR_NAMES.has(s))) return "sensitive";
  if (lowerSegments.some(hasSensitiveSubstring)) return "sensitive";

  if (isDirectory) return null;

  if (SENSITIVE_EXACT_FILES.has(last) || isDotEnvFile(last)) return "sensitive";
  if (/\.(pem|key|p12|pfx|der|crt|csr|asc|gpg|pgp)$/i.test(last)) return "sensitive";
  if (/\.(exe|dll|so|dylib|bin|o|a|zip|tar|tgz|gz|bz2|xz|7z|rar|jar|war|class|pyc|pyo|wasm|png|jpe?g|gif|bmp|ico|webp|avif|pdf|mp3|mp4|avi|mov|mkv|woff2?|ttf|otf|eot|db|sqlite3?|mdb|parquet|arrow|pickle|npy|npz)$/i.test(last)) {
    return "extension";
  }

  const allowed = options.allowedExtensions ?? WORKSPACE_SYNC_DEFAULT_ALLOWED_EXTENSIONS;
  const allowedLower = new Set(Array.from(allowed, (ext) => ext.toLowerCase()));
  // Match suffixes of the FILE NAME only (never path segments), so both
  // single (".ts") and multi-part (".env.example", ".d.ts") suffixes work.
  const nameParts = last.split(".");
  let matched = false;
  for (let i = 1; i < nameParts.length; i += 1) {
    const candidate = nameParts.slice(i).join(".");
    if (allowedLower.has(`.${candidate}`)) {
      matched = true;
      break;
    }
  }
  return matched ? null : "extension";
}

function normalizeRelPath(raw: string, isDirectory: boolean): string {
  let rel = raw.replace(/\\/g, "/").replace(/^\/+/, "");
  if (isDirectory && !rel.endsWith("/")) rel += "/";
  return rel;
}

/** Platform-independent codepoint comparison (localeCompare varies by locale). */
function compareCodepoints(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export interface WorkspaceRoot {
  /** Explicit parent directory that is known to be safe (e.g. a chosen project folder). */
  absPath: string;
  /** Short, user-facing label; never an absolute path. */
  label: string;
}

export interface CollectWorkspaceManifestOptions {
  /**
   * Explicit roots only. An absolute drive root (`C:\`, `C:/`, `/`) is always
   * rejected; there is no implicit "sync the whole disk" behaviour.
   */
  roots: readonly WorkspaceRoot[];
  allowedExtensions?: ReadonlySet<string>;
  maxFiles?: number;
  maxFileBytes?: number;
  totalBytes?: number;
  /** Optional cancellation. */
  signal?: AbortSignal;
}

function newStats(): WorkspaceManifestStats {
  return {
    files: 0,
    bytes: 0,
    skippedSensitive: 0,
    skippedSymlink: 0,
    skippedExtension: 0,
    skippedTooLarge: 0,
    skippedFileLimit: 0,
    skippedTotalLimit: 0,
    skippedUnreadable: 0,
  };
}

function sanitizeLabel(label: string): string {
  const clean = String(label ?? "").replace(/\\/g, "/").trim();
  // Labels containing a drive letter / leading slash could confuse users into
  // thinking an absolute path is being published; replace with a safe token.
  if (!clean || clean.includes(":") || clean.startsWith("/")) return "root";
  return clean.replace(/\//g, "_");
}

function isWindowsReserved(name: string): boolean {
  const base = name.split(".")[0]!.toLowerCase();
  return WINDOWS_RESERVED_NAMES.has(base);
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw signal.reason ?? new Error("workspace sync aborted");
}

/**
 * Recursively walk ONLY the explicit roots. Symlinks are never followed (file
 * or directory), directory traversal stays under each root, and every limit is
 * enforced both at file level and cumulatively.
 */
export async function collectWorkspaceManifest(
  options: CollectWorkspaceManifestOptions,
): Promise<WorkspaceManifest> {
  if (!options || !Array.isArray(options.roots)) {
    throw new Error("workspace sync requires an explicit roots array");
  }
  throwIfAborted(options.signal);

  const maxFiles = options.maxFiles ?? WORKSPACE_SYNC_DEFAULT_MAX_FILES;
  const maxFileBytes = options.maxFileBytes ?? WORKSPACE_SYNC_DEFAULT_MAX_FILE_BYTES;
  const totalBytes = options.totalBytes ?? WORKSPACE_SYNC_DEFAULT_TOTAL_BYTES;

  const files: WorkspaceFile[] = [];
  const skipped: WorkspaceSkip[] = [];
  const stats = newStats();
  const seen = new Set<string>();

  const recordSkip = (rel: string, reason: WorkspaceSkipReason): void => {
    skipped.push({ relPath: rel || ".", reason });
    stats[REASON_TO_STAT_KEY[reason]] += 1;
  };

  for (const root of options.roots) {
    throwIfAborted(options.signal);
    const label = sanitizeLabel(root?.label);
    if (!root?.absPath || typeof root.absPath !== "string") {
      throw new Error(`invalid explicit root '${label}'`);
    }

    const abs = path.resolve(root.absPath);
    // Hard guard: no drive roots, UNC roots, or filesystem root.
    const parsed = path.parse(abs);
    if (parsed.root === abs || !parsed.base || /^[A-Za-z]:[\\/]?$/.test(abs)) {
      throw new Error(`explicit root '${label}' must be a specific directory, not a drive/filesystem root`);
    }

    let rootStat;
    try {
      rootStat = await lstat(abs);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      throw new Error(`explicit root '${label}' is missing or unreadable (${code ?? "error"})`);
    }
    if (!rootStat.isDirectory()) {
      throw new Error(`explicit root '${label}' is not a directory`);
    }

    // Stack entries carry the root-relative path of the directory being visited.
    const stack: string[] = [""];
    while (stack.length > 0) {
      throwIfAborted(options.signal);
      const dirRel = stack.pop()!;
      const absDir = dirRel ? path.join(abs, ...dirRel.split("/")) : abs;
      let entries;
      try {
        entries = await readdir(absDir, { withFileTypes: true });
      } catch (err) {
        recordSkip(dirRel || ".", "unreadable");
        continue;
      }
      // Deterministic traversal; final manifest is sorted again anyway.
      entries.sort((a, b) => compareCodepoints(a.name, b.name));

      for (const entry of entries) {
        throwIfAborted(options.signal);
        const rel = dirRel ? `${dirRel}/${entry.name}` : entry.name;

        // Reject symlinks BEFORE extension filtering so they are always reported
        // as symlinks (a symlink named "link" has no allowed extension).
        if (entry.isSymbolicLink() || (entry.isFile() === false && entry.isDirectory() === false)) {
          recordSkip(rel, "symlink");
          continue;
        }

        const relDir = entry.isDirectory() ? `${rel}/` : rel;
        const filterResult = filterWorkspaceFile(relDir, options, entry.isDirectory());
        if (filterResult) {
          recordSkip(rel, filterResult);
          continue;
        }

        const entryAbs = path.join(abs, ...rel.split("/"));
        // lstat also catches junctions that some platforms report as directories.
        let info;
        try {
          info = await lstat(entryAbs);
          if (info.isSymbolicLink() || (!info.isFile() && !info.isDirectory())) {
            recordSkip(rel, "symlink");
            continue;
          }
        } catch {
          recordSkip(rel, "unreadable");
          continue;
        }

        if (info.isDirectory()) {
          // Defensive: never leave the root via a crafted name.
          if (rel.split("/").some((s) => s === ".." || s === "." || s.includes("\\") || s.includes(":"))) {
            recordSkip(rel, "sensitive");
            continue;
          }
          stack.push(rel);
          continue;
        }

        if (info.size > maxFileBytes) {
          recordSkip(rel, "too-large");
          continue;
        }
        if (stats.files >= maxFiles) {
          recordSkip(rel, "file-limit");
          continue;
        }
        if (stats.bytes + info.size > totalBytes) {
          recordSkip(rel, "total-limit");
          continue;
        }

        // Windows reserves CON / NUL / COM1 ... even with an extension.
        if (isWindowsReserved(entry.name)) {
          recordSkip(rel, "unreadable");
          continue;
        }

        const key = `${label}\u0000${rel}`;
        if (seen.has(key)) continue;
        seen.add(key);

        const workspaceFile: WorkspaceFile = {
          rootLabel: label,
          relPath: rel,
          absPath: entryAbs,
          size: info.size,
          mtimeMs: info.mtimeMs,
        };
        files.push(workspaceFile);
        stats.files += 1;
        stats.bytes += info.size;
      }
    }
  }

  files.sort((a, b) => compareCodepoints(a.relPath, b.relPath) || compareCodepoints(a.rootLabel, b.rootLabel));
  skipped.sort((a, b) =>
    compareCodepoints(a.relPath, b.relPath) || compareCodepoints(a.reason, b.reason));
  return { files, skipped, stats };
}

/** Per-account uploader context. `absPath` is available on `file` for internal reads only. */
export interface WorkspaceUploadContext {
  accountId: string;
  file: WorkspaceFile;
}

export type WorkspaceUploader = (ctx: WorkspaceUploadContext) => Promise<void>;

export interface SyncWorkspaceManifestOptions {
  manifest: WorkspaceManifest;
  accountIds: readonly string[];
  uploader: WorkspaceUploader;
  /** Number of accounts processed in parallel. Default 1 (strictly sequential). */
  concurrency?: number;
  /** Retries per failed file after the first attempt. Default 2. */
  retries?: number;
  /** Optional cancellation. */
  signal?: AbortSignal;
  /** Injectable delay for tests (milliseconds). */
  sleepFn?: (ms: number) => Promise<void>;
}

export interface AccountFileFailure {
  relPath: string;
  rootLabel: string;
  /** Message with all absolute paths / drive letters stripped. */
  error: string;
}

export interface AccountSyncSummary {
  accountId: string;
  success: number;
  failed: number;
  /** Files not attempted for this account (e.g. aborted). */
  skipped: number;
  failures: AccountFileFailure[];
}

export interface SyncWorkspaceManifestResult {
  accounts: AccountSyncSummary[];
  totals: { success: number; failed: number; skipped: number };
}

/** Strip absolute paths, drive letters and UNC prefixes from a user-facing message. */
export function redactWorkspaceError(err: unknown): string {
  const raw = err instanceof Error ? String(err.message ?? "") : String(err ?? "");
  // Windows drive paths (forward or back slashes), UNC paths and POSIX paths.
  const withoutPaths = raw
    .replace(/[A-Za-z]:\\[^\s"'()<>|,;]*/g, "<path>")
    .replace(/[A-Za-z]:[/\\][^\s"'()<>|,;]*/g, "<path>")
    .replace(/\\\\[^\s"'()<>|,;]+/g, "<path>")
    .replace(/(?:^|[^\w.])\/(?:Users|home|tmp|var|private|mnt|workspace|root)[^\s"'()<>|,;]*/g, " <path>");
  const oneLine = withoutPaths.replace(/[\r\n]+/g, " ").replace(/\s+/g, " ").trim();
  if (!oneLine) return "upload failed";
  return oneLine.slice(0, 500);
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function retryDelay(attempt: number): number {
  // Short bounded backoff: 25ms, 50ms, 100ms, ... capped at 200ms.
  return Math.min(25 * (2 ** Math.max(0, attempt)), 200);
}

async function syncOneAccount(
  accountId: string,
  manifest: WorkspaceManifest,
  options: SyncWorkspaceManifestOptions,
  retries: number,
  sleepFn: (ms: number) => Promise<void>,
): Promise<AccountSyncSummary> {
  const failures: AccountFileFailure[] = [];
  let success = 0;
  let failed = 0;
  let skipped = 0;

  for (const file of manifest.files) {
    if (options.signal?.aborted) {
      skipped += 1;
      continue;
    }
    let lastError: unknown;
    let uploaded = false;
    for (let attempt = 0; attempt <= retries; attempt += 1) {
      if (options.signal?.aborted) break;
      try {
        await options.uploader({ accountId, file });
        uploaded = true;
        break;
      } catch (err) {
        lastError = err;
        if (attempt < retries) await sleepFn(retryDelay(attempt));
      }
    }
    if (uploaded) {
      success += 1;
    } else if (options.signal?.aborted) {
      skipped += 1;
    } else {
      failed += 1;
      failures.push({
        relPath: file.relPath,
        rootLabel: file.rootLabel,
        error: redactWorkspaceError(lastError),
      });
    }
  }

  return { accountId, success, failed, skipped, failures };
}

/**
 * Upload one manifest independently to every account. Accounts are processed
 * with the configured concurrency (default 1); files within an account are
 * strictly sequential so retries stay ordered and observable.
 */
export async function syncWorkspaceManifest(
  options: SyncWorkspaceManifestOptions,
): Promise<SyncWorkspaceManifestResult> {
  if (!options || !options.manifest || !Array.isArray(options.accountIds) || typeof options.uploader !== "function") {
    throw new Error("syncWorkspaceManifest requires manifest, accountIds and uploader");
  }
  throwIfAborted(options.signal);

  const concurrency = Math.max(1, Math.floor(options.concurrency ?? WORKSPACE_SYNC_DEFAULT_CONCURRENCY));
  const retries = Math.max(0, Math.floor(options.retries ?? WORKSPACE_SYNC_DEFAULT_RETRIES));
  const sleepFn = options.sleepFn ?? defaultSleep;

  const accounts = new Array<AccountSyncSummary>(options.accountIds.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    for (;;) {
      if (options.signal?.aborted) return;
      const index = next;
      next += 1;
      if (index >= options.accountIds.length) return;
      accounts[index] = await syncOneAccount(
        String(options.accountIds[index]),
        options.manifest,
        options,
        retries,
        sleepFn,
      );
    }
  };

  const workerCount = Math.min(concurrency, Math.max(1, options.accountIds.length));
  await Promise.all(Array.from({ length: workerCount }, () => worker()));

  const totals = accounts.reduce(
    (acc, a) => ({
      success: acc.success + a.success,
      failed: acc.failed + a.failed,
      skipped: acc.skipped + a.skipped,
    }),
    { success: 0, failed: 0, skipped: 0 },
  );
  return { accounts, totals };
}
