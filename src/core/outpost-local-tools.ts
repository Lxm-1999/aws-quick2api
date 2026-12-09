/**
 * Outpost local tools exposed to the model through the gateway tool loop (local customization).
 *
 * The cloud's built-in `url_fetch` / `file_read` / `folder_list` ... share names with the agent's
 * local tools and are blocked by `CloudToolGuard`. Local tools are therefore exposed under a
 * `local_` prefix: the model can tell them apart from the blocked cloud ones, the bridge whitelist
 * accepts them (they are declared like `run_python`), and the gateway runs them on the user's own
 * machine through the agent's `/local/invoke_tool`.
 *
 * CLIENT TOOLS WIN ON NAME CONFLICTS: a name the client declared is never claimed by the gateway.
 */
import { isSafePublicFetchUrl } from "./stream/cloud-tool-guard.js";
import type { NormalizedTool } from "./types.js";

export const OUTPOST_LOCAL_TOOL_PREFIX = "local_";

export interface OutpostLocalToolPlan {
  /** Prefixed tool schemas to declare to the model. */
  tools: NormalizedTool[];
  /** Exposed (prefixed) name -> the agent's original tool name. */
  originalByExposed: Map<string, string>;
}

export function emptyOutpostLocalToolPlan(): OutpostLocalToolPlan {
  return { tools: [], originalByExposed: new Map() };
}

/** `OUTPOST_LOCAL_TOOLS_INCLUDE=url_fetch,file_read` -> set; unset/blank -> undefined (= all tools). */
export function parseOutpostIncludeList(raw: string | undefined): Set<string> | undefined {
  const names = (raw || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  return names.length > 0 ? new Set(names) : undefined;
}

export function exposedOutpostToolName(original: string): string {
  return original.startsWith(OUTPOST_LOCAL_TOOL_PREFIX) ? original : `${OUTPOST_LOCAL_TOOL_PREFIX}${original}`;
}

/** Decides which agent tools are declared, under which names. Inputs are never mutated. */
export function planOutpostLocalTools(
  defs: readonly NormalizedTool[],
  clientTools: readonly NormalizedTool[],
  include?: ReadonlySet<string>,
): OutpostLocalToolPlan {
  const taken = new Set<string>();
  for (const t of clientTools) {
    if (t.name) taken.add(t.name);
    if (t.wireName) taken.add(t.wireName);
  }
  const plan = emptyOutpostLocalToolPlan();
  for (const def of defs) {
    const original = def.name?.trim();
    if (!original) continue;
    const exposed = exposedOutpostToolName(original);
    if (include && !include.has(original) && !include.has(exposed)) continue;
    if (taken.has(exposed) || plan.originalByExposed.has(exposed)) continue;
    plan.originalByExposed.set(exposed, original);
    plan.tools.push({
      name: exposed,
      ...(def.description ? { description: def.description } : {}),
      inputSchema: { ...(def.inputSchema ?? { type: "object", properties: {} }) },
    });
  }
  return plan;
}

/** Best-effort working directory announced in the client's system prompt (Claude Code / ZCode style). */
export function extractWorkingDirectory(systemPrompt: string | undefined): string | undefined {
  if (!systemPrompt) return undefined;
  const m = /(?:Primary working directory|Working directory|Current working directory)\s*:\s*([^\r\n]+)/i.exec(systemPrompt);
  const dir = m?.[1]?.trim().replace(/^[`'"]+|[`'"]+$/g, "").trim();
  return dir || undefined;
}

const PATH_ARG_KEYS: ReadonlySet<string> = new Set([
  "path",
  "file_path",
  "source",
  "destination",
  "src",
  "dest",
  "folder_path",
  "directory",
  "cwd",
]);

/** Array-valued path arguments (`local_ripgrep` / `local_fdfind` take `paths: string[]`); each item is resolved. */
const PATH_ARRAY_ARG_KEYS: ReadonlySet<string> = new Set(["paths"]);

/** The rewritten path, or `undefined` when `value` is not a `.` / `./x` form (or is a `..` form). */
function resolveRelativePath(value: string, base: string): string | undefined {
  if (value === "." || value === "./" || value === ".\\") return base;
  if (/^\.\.[\\/]/.test(value) || value === "..") return undefined;
  if (/^\.[\\/]/.test(value)) return `${base}/${value.slice(2)}`;
  return undefined;
}

/**
 * Resolves `.` / `./x` path arguments against the CLIENT's working directory. Left alone, the agent
 * resolves them against its own workspace (`~/.quickwork/sessions/home/workspace`) and reads the
 * wrong tree. `..` is never resolved: it would escape a directory the caller did not name.
 */
export function resolveRelativeToolPaths(args: Record<string, unknown>, workingDirectory: string | undefined): Record<string, unknown> {
  const cwd = workingDirectory?.trim();
  if (!cwd) return args;
  const base = cwd.replace(/[\\/]+$/, "");
  const next: Record<string, unknown> = { ...args };
  const rewritten: string[] = [];
  for (const [key, value] of Object.entries(args)) {
    if (typeof value === "string" && PATH_ARG_KEYS.has(key)) {
      const resolved = resolveRelativePath(value, base);
      if (resolved === undefined) continue;
      next[key] = resolved;
    } else if (Array.isArray(value) && PATH_ARRAY_ARG_KEYS.has(key)) {
      let changed = false;
      const mapped = value.map((item: unknown) => {
        const resolved = typeof item === "string" ? resolveRelativePath(item, base) : undefined;
        if (resolved === undefined) return item;
        changed = true;
        return resolved;
      });
      if (!changed) continue;
      next[key] = mapped;
    } else {
      continue;
    }
    rewritten.push(key);
  }
  if (rewritten.length === 0) return args;
  // Logged (keys only): the rewrite is invisible to the model, the trace is the only way to see it.
  console.warn(JSON.stringify({ event: "outpost_relative_path_resolved", keys: rewritten }));
  return next;
}

/** Agent tools that fetch a caller-supplied URL from the user's own machine. */
const URL_ARG_TOOLS: ReadonlySet<string> = new Set(["url_fetch", "download_file"]);
const URL_ARG_KEYS: readonly string[] = ["url", "uri", "href", "link"];

/**
 * Gateway-side pre-screen for outpost tools that run on the user's machine. A URL-fetching tool there
 * could reach localhost, the LAN or cloud metadata endpoints, so every URL argument must pass the same
 * public-URL check the gateway's own `url_fetch` uses. Throws (the tool loop turns that into an error
 * result for the model); other tools and calls without a URL argument pass through untouched.
 */
export function assertOutpostToolArgsAllowed(original: string, args: Record<string, unknown>): void {
  if (!URL_ARG_TOOLS.has(original)) return;
  const candidates: unknown[] = URL_ARG_KEYS.map((key) => args[key]);
  if (Array.isArray(args.urls)) candidates.push(...args.urls);
  for (const value of candidates) {
    if (typeof value === "string" && value.trim() && !isSafePublicFetchUrl(value)) {
      throw new Error(
        `Blocked ${exposedOutpostToolName(original)}: only public http(s) URLs are allowed (no localhost, private or reserved addresses).`,
      );
    }
  }
}

export function formatOutpostToolResult(result: unknown): string {
  if (typeof result === "string") return result;
  if (result === undefined || result === null) return "";
  try {
    return JSON.stringify(result);
  } catch {
    return String(result);
  }
}
