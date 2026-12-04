/**
 * Shared parser for `WORKSPACE_SYNC_ROOTS_JSON`.
 *
 * Both the project-scope layer (session ledger anchor) and the workspace-sync hook need the same
 * explicit, validated list of local project roots. Keeping one implementation avoids the two
 * copies drifting apart on validation rules (drive roots, filesystem roots, UNC, relative paths)
 * and on de-duplication.
 *
 * This module is pure: no I/O, no logging, no absolute path in an error message.
 */

export interface WorkspaceRootEntry {
  label: string;
  absPath: string;
}

/**
 * Reject empty strings, drive roots (`C:`, `C:/`), filesystem roots (`/`, `//`),
 * UNC paths and relative paths. Relative paths are rejected so a misconfigured
 * value can never silently make the gateway scan its cwd.
 */
export function isForbiddenOrRelativeRoot(rawPath: string): boolean {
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

/** Parse the explicit roots JSON array. Invalid / empty input yields []. */
export function parseWorkspaceRoots(raw: string | undefined): WorkspaceRootEntry[] {
  if (typeof raw !== "string" || !raw.trim()) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];

  const roots: WorkspaceRootEntry[] = [];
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
