import { chmodSync } from "node:fs";
import { chmod } from "node:fs/promises";

/**
 * Permission tightening (0o600 on state files) is defence in depth, never a precondition for persisting data.
 * Windows only maps chmod onto the read-only attribute, and some mounts (FAT/exFAT, SMB, Docker bind mounts,
 * WSL drvfs) reject it outright with EPERM / ENOTSUP / ENOSYS / EINVAL. Those codes are swallowed; anything
 * else (e.g. ENOENT for a vanished temp file) is a real problem and still propagates.
 */
const UNSUPPORTED_CHMOD_CODES: ReadonlySet<string> = new Set([
  "EPERM",
  "EACCES",
  "ENOTSUP",
  "EOPNOTSUPP",
  "ENOSYS",
  "EINVAL",
  "EROFS",
]);

export function isChmodUnsupportedError(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  return typeof code === "string" && UNSUPPORTED_CHMOD_CODES.has(code);
}

/** Returns true when the mode was applied, false when the filesystem/platform does not support it. */
export function chmodBestEffortSync(
  target: string,
  mode: number,
  chmodFn: (target: string, mode: number) => void = chmodSync,
): boolean {
  try {
    chmodFn(target, mode);
    return true;
  } catch (err) {
    if (isChmodUnsupportedError(err)) return false;
    throw err;
  }
}

export async function chmodBestEffort(
  target: string,
  mode: number,
  chmodFn: (target: string, mode: number) => Promise<void> = chmod,
): Promise<boolean> {
  try {
    await chmodFn(target, mode);
    return true;
  } catch (err) {
    if (isChmodUnsupportedError(err)) return false;
    throw err;
  }
}

export function isSecretStatePath(filePath: string): boolean {
  const base = (filePath.split(/[\\/]/).pop() || "").toLowerCase();
  // `.env.example` / `.env.sample` are documentation, never secrets.
  if (/^\.env\.(?:example|sample|template|dist)$/.test(base)) return false;
  const NAMES = [
    ".env", "pool-state.json", "session-ledger.json", "gateway-keys.json",
    "client-keys.json", "account-identities.json", "admin-password.json",
    "admin-session.key", "model-access.json", "usage-ledger.json",
    "request-traces.json", "memory-store.json", "profiles.json",
  ];
  // Exact name, or the same name with a tmp/backup suffix (`.env.1234.ab.tmp`, `.env.bak-2026`).
  return NAMES.some((n) => base === n || base.startsWith(n + "."));
}

/**
 * Deny the sandbox group read access to a secret state file (Windows only; no-op elsewhere).
 *
 * Returns true when a deny rule was actually applied. Best-effort: a failure is swallowed, never
 * thrown, because a missing ACL must not block a configuration write.
 */
export function denyStateFileAclSync(filePath: string): boolean {
  if (process.platform !== "win32") return false;
  const group = (process.env.GATEWAY_SECRET_ACL_DENY_GROUP || "").trim();
  if (!group) return false;
  if (!isSecretStatePath(filePath)) return false;
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { execFileSync } = require("node:child_process") as typeof import("node:child_process");
    execFileSync("icacls", [filePath, "/deny", `${group}:(R)`], { stdio: "ignore" });
    return true;
  } catch {
    // Best-effort only.
    return false;
  }
}
