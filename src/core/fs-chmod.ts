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
