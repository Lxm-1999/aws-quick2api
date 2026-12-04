import { shortHash } from "../utils/hash.js";
import { parseWorkspaceRoots } from "./workspace-roots.js";

/**
 * Project-scoped session identity.
 *
 * A project root (for example a local folder named `666`) is configured explicitly. When a
 * request mentions that root in its cwd/environment/transcript, the gateway uses a stable
 * project scope for the session ledger, so a reopened window or a rotated client key still finds
 * the same conversation. Upstream accounts only carry traffic; they never own that scope.
 */

export interface WorkspaceProjectRoot {
  label: string;
  absPath: string;
}

/** Parse `WORKSPACE_SYNC_ROOTS_JSON`; invalid or empty configuration means no project scoping. */
export function parseWorkspaceProjectRoots(raw: string | undefined): WorkspaceProjectRoot[] {
  // Shares all validation (and de-duplication) with the workspace-sync hook so the session-scope
  // layer and the upload layer always agree on which roots are configured.
  return parseWorkspaceRoots(raw);
}

function normalizeForMatch(raw: string): string {
  return raw.replace(/\\/g, "/").replace(/\/{2,}/g, "/").replace(/\/+$/, "").toLowerCase();
}

/**
 * Pulls the client's working directory out of the SYSTEM PROMPT, with no configuration.
 *
 * Upstream upgrades and third-party clients inject the working directory in a handful of stable shapes:
 *
 *   Working directory: C:\Users\me\proj        (Claude Code / ZCode)
 *   Current working directory: /home/me/proj
 *   Primary working directory: ...
 *   <cwd>C:\Users\me\proj</cwd>                (XML-wrapped variants)
 *   cwd: /home/me/proj
 *   <env>... working_directory=/home/me/proj ...</env>
 *
 * Requiring `WORKSPACE_SYNC_ROOTS_JSON` to be filled by hand meant the project anchor was OFF unless the
 * operator listed every project in advance: with an empty root list not a single stored conversation
 * carried a `proj_` suffix, so "reopening a window" had no stable anchor at all. This makes the anchor
 * work out of the box for any client that states its cwd.
 *
 * Returns the RAW path (not a hash) so the caller can validate it before deriving an id.
 */
export function extractWorkingDirectory(systemPrompt: string | undefined): string | undefined {
  if (!systemPrompt) return undefined;
  const text = systemPrompt.replace(/\r\n/g, "\n");
  // Labeled forms. Anchored at line start (per-line scan) so a mention mid-paragraph is ignored.
  const labeled =
    /^[ \t]*(?:primary[ \t]+working[ \t]+directory|current[ \t]+working[ \t]+directory|working[ \t]+directory|working_directory|cwd)[ \t]*[:=][ \t]*(.+)$/im.exec(
      text,
    );
  if (labeled?.[1]) {
    const cleaned = cleanPathCandidate(labeled[1]);
    if (cleaned) return cleaned;
  }
  // XML-wrapped forms.
  const xmlCwd = /<cwd>\s*([^<\n]+?)\s*<\/cwd>/i.exec(text);
  if (xmlCwd?.[1]) {
    const cleaned = cleanPathCandidate(xmlCwd[1]);
    if (cleaned) return cleaned;
  }
  const xmlEnv = /<env>[\s\S]{0,2000}?<\/env>/i.exec(text);
  if (xmlEnv?.[0]) {
    const envCwd = /(?:working_directory|cwd)[ \t]*[:=][ \t]*([^\n<]+)/i.exec(xmlEnv[0]);
    if (envCwd?.[1]) {
      const cleaned = cleanPathCandidate(envCwd[1]);
      if (cleaned) return cleaned;
    }
  }
  return undefined;
}

/** Trims quotes/backticks/trailing prose from a captured path and rejects obvious non-paths. */
function cleanPathCandidate(raw: string): string | undefined {
  let value = raw.trim();
  // Drop a trailing parenthetical/description: "C:\proj (git repo)" -> "C:\proj".
  value = value.replace(/\s+\((?:[^)]*)\)\s*$/, "").trim();
  value = value.replace(/^[`"']+|[`"']+$/g, "").trim();
  // UNC / namespace roots and bare backslash paths are never valid project roots. This matches
  // `isForbiddenOrRelativeRoot` in workspace-roots.ts: an auto-detected UNC root must be reproducible
  // via explicit configuration, so both paths must reject it identically.
  if (value.startsWith("\\")) return undefined;
  // Windows drive path or POSIX absolute path. Anything else is not a cwd.
  const isWin = /^[A-Za-z]:[\\/]/.test(value);
  const isPosix = value.startsWith("/") && !value.startsWith("//");
  if (!isWin && !isPosix) return undefined;
  // A drive/filesystem root is not a project: anchoring on C:\ would merge every project on the disk.
  const normalized = value.replace(/\\/g, "/").replace(/\/{2,}/g, "/");
  if (/^[A-Za-z]:\/?$/.test(normalized) || normalized === "/") return undefined;
  if (normalized.length > 512 || /[\n\r]/.test(normalized)) return undefined;
  return value;
}

/**
 * Stable project id for a discovered working directory.
 *
 * MUST hash exactly what `deriveProjectId` hashes (`\0<normalized-path>`, label excluded), or the
 * same project gets TWO different scopes depending on whether it was configured explicitly or
 * detected from the system prompt — which splits that project's history in half. The label is only a
 * display name and never participates in identity, so an auto-detected path needs no label to match.
 */
export function deriveProjectIdFromPath(absPath: string): string {
  const normalized = normalizeForMatch(absPath);
  if (!normalized) return "";
  return `proj_${shortHash(`\0${normalized}`, 12)}`;
}

/**
 * Canonical project id for a CONFIGURED root, consistent with `deriveProjectIdFromPath`.
 *
 * The label used to be part of the hash, so `{label:"666", absPath:"C:/work/666"}` and the same path
 * detected from a system prompt hashed differently. The label is cosmetic (it is only a display name),
 * so it must not participate in identity: `proj_` ids are now purely path-derived.
 */
export function canonicalProjectId(root: Pick<WorkspaceProjectRoot, "absPath">): string {
  return deriveProjectIdFromPath(root.absPath);
}

/**
 * Stable, non-reversible project id. No absolute path is exposed.
 *
 * Identity is the PATH ONLY. The label is a display name and used to be hashed in, which meant the same
 * project produced a different id when it was configured (`{label:"666"}`) versus auto-detected from a
 * system prompt (no label) — splitting that project's history into two scopes.
 */
export function deriveProjectId(root: Pick<WorkspaceProjectRoot, "label" | "absPath">): string {
  return canonicalProjectId(root);
}

/**
 * Pick the project root to register automatically from a request's cwd.
 *
 * A real turn already derives its scope from this cwd (see `resolveProjectScope` step 2). Registering
 * the same path simply makes that scope visible in the console and persists it across restarts — it
 * never changes the current turn's scope. Existing roots win: an already registered project, or a
 * broader configured root covering this cwd, is left alone so ongoing conversations never split.
 */
export function discoveredProjectRoot(
  cwd: string | undefined,
  existingRoots: readonly WorkspaceProjectRoot[],
): WorkspaceProjectRoot | undefined {
  const candidate = cleanPathCandidate(cwd || "");
  if (!candidate) return undefined;
  const id = deriveProjectIdFromPath(candidate);
  if (!id) return undefined;
  const normalized = normalizeForMatch(candidate);
  for (const root of existingRoots) {
    const rootPath = normalizeForMatch(root.absPath);
    if (!rootPath) continue;
    if (deriveProjectId(root) === id) return undefined;
    if (normalized.startsWith(`${rootPath}/`)) return undefined;
  }
  const label = candidate.replace(/\\/g, "/").split("/").filter(Boolean).pop() || candidate;
  return { label, absPath: candidate };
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
 * Resolve the request's project scope (the session ledger's anchor).
 *
 * Order:
 *   1. longest matching CONFIGURED root wins, so nested projects stay isolated
 *   2. otherwise the working directory detected in the system prompt
 *   3. otherwise the client-key-only scope
 *
 * Step 2 is what makes "reopen the window and keep the context" work without the operator listing every
 * project in `WORKSPACE_SYNC_ROOTS_JSON`: before it existed, an empty root list meant no conversation
 * ever carried a `proj_` suffix, so a reopened window had no stable anchor.
 */
export function resolveProjectScope(input: ResolveProjectScopeInput): string {
  const base = input.baseScope.trim() || "master";
  const haystack = normalizeForMatch(
    [input.systemPrompt || "", input.fullTranscriptText || "", bodyHints(input.rawBody)].join("\n"),
  );

  if (input.roots.length > 0 && haystack) {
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
    if (best) return `${base}:${canonicalProjectId(best)}`;
  }

  // Auto-detected working directory: no configuration required.
  const detected = extractWorkingDirectory(input.systemPrompt);
  if (detected) {
    const id = deriveProjectIdFromPath(detected);
    if (id) return `${base}:${id}`;
  }
  return base;
}

