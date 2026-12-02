import crypto from "node:crypto";

/**
 * Project-scoped gateway memory.
 *
 * A project root (for example a local folder named `666`) is configured explicitly. When a
 * request mentions that root in its cwd/environment/transcript, the gateway uses a stable
 * project scope for the local memory store and the session ledger. Upstream accounts only
 * carry traffic; they never own that scope.
 */

export interface WorkspaceProjectRoot {
  label: string;
  absPath: string;
}

/** Parse `WORKSPACE_SYNC_ROOTS_JSON`; invalid or empty configuration means no project scoping. */
export function parseWorkspaceProjectRoots(raw: string | undefined): WorkspaceProjectRoot[] {
  if (!raw?.trim()) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  const out: WorkspaceProjectRoot[] = [];
  for (const item of parsed) {
    if (!item || typeof item !== "object") continue;
    const rec = item as { label?: unknown; absPath?: unknown };
    const label = typeof rec.label === "string" ? rec.label.trim() : "";
    const absPath = typeof rec.absPath === "string" ? rec.absPath.trim() : "";
    if (!label || !absPath) continue;
    // Only explicit absolute project directories. Never let a misconfigured relative path
    // silently match cwd, and never treat a drive/filesystem/UNC root as a project.
    const normalized = absPath.replace(/\\/g, "/");
    if (normalized.startsWith("\\") || /^\/{2,}/.test(normalized) || normalized === "/") continue;
    if (/^[A-Za-z]:\/?$/.test(normalized)) continue;
    if (!/^[A-Za-z]:\//.test(normalized) && !normalized.startsWith("/")) continue;
    out.push({ label, absPath });
  }
  return out;
}

function normalizeForMatch(raw: string): string {
  return raw.replace(/\\/g, "/").replace(/\/{2,}/g, "/").replace(/\/+$/, "").toLowerCase();
}

/** Stable, non-reversible project id derived from an explicit root. No absolute path is exposed. */
export function deriveProjectId(root: Pick<WorkspaceProjectRoot, "label" | "absPath">): string {
  const normalized = normalizeForMatch(root.absPath);
  const label = root.label.trim().toLowerCase();
  return `proj_${crypto.createHash("sha256").update(`${label}\0${normalized}`).digest("hex").slice(0, 12)}`;
}

export interface ResolveProjectScopeInput {
  roots: readonly WorkspaceProjectRoot[];
  baseScope: string;
  systemPrompt?: string;
  fullTranscriptText?: string;
  rawBody?: Record<string, unknown>;
}

function bodyHints(rawBody: Record<string, unknown> | undefined): string {
  if (!rawBody) return "";
  const hints: string[] = [];
  for (const key of ["cwd", "project", "workspace", "workspacePath", "projectPath"]) {
    const value = rawBody[key];
    if (typeof value === "string") hints.push(value);
  }
  const meta = rawBody.metadata;
  if (meta && typeof meta === "object" && !Array.isArray(meta)) {
    for (const key of ["cwd", "project", "workspace", "workspacePath", "projectPath"]) {
      const value = (meta as Record<string, unknown>)[key];
      if (typeof value === "string") hints.push(value);
    }
  }
  return hints.join("\n");
}

/**
 * Resolve the request's gateway memory scope. Longest matching root wins so nested projects
 * stay isolated. No match falls back to the client-key-only scope for backward compatibility.
 */
export function resolveProjectScope(input: ResolveProjectScopeInput): string {
  const base = input.baseScope.trim() || "master";
  if (input.roots.length === 0) return base;
  const haystack = normalizeForMatch(
    [input.systemPrompt || "", input.fullTranscriptText || "", bodyHints(input.rawBody)].join("\n"),
  );
  if (!haystack) return base;

  let best: WorkspaceProjectRoot | undefined;
  let bestLength = -1;
  for (const root of input.roots) {
    const needle = normalizeForMatch(root.absPath);
    if (!needle || needle.length <= bestLength) continue;
    if (haystack.includes(needle)) {
      best = root;
      bestLength = needle.length;
    }
  }
  if (!best) return base;
  return `${base}:${deriveProjectId(best)}`;
}
