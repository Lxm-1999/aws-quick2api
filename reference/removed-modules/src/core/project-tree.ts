import { readdirSync, statSync } from "node:fs";
import path from "node:path";
import { filterWorkspaceFile } from "./workspace-sync.js";

/**
 * Session-level project file tree.
 *
 * The gateway turns a project root into a compact directory listing and injects it into the turn
 * so the model knows what exists before it spends tool calls discovering it. It is a PATH LISTING
 * ONLY — no file contents ever leave the machine through this module (reading a file is what the
 * outpost tools are for, one at a time, on demand).
 *
 * Sized for a conversation window that stays open for days. The upstream thread is stateful, so
 * whatever is injected accumulates on that thread for the life of the conversation; re-sending an
 * unchanged or full tree on every message is what turns a long session into a slow one. Each
 * conversation therefore tracks the fingerprint of the listing it last received:
 *   - first turn of a conversation (cold or warm)  -> full tree, once
 *   - tree unchanged                                -> nothing
 *   - tree changed                                  -> only the added / removed paths
 *   - diff too large to be cheaper than a full tree -> full tree, replacing the old one
 */

export const PROJECT_TREE_BLOCK_OPEN = "[PROJECT FILE TREE]";
export const PROJECT_TREE_BLOCK_CLOSE = "[/PROJECT FILE TREE]";

/**
 * Two-level budget. The skeleton (every directory, shallow) is small and stable, so it is cheap to
 * re-send; the leaves (files) are what balloon. `maxChars` is the hard ceiling of a rendered block.
 * Measured on this repository: 513 paths, 80 directories — a full listing is ~14KB, directories only ~2KB.
 */
export const DEFAULT_PROJECT_TREE_MAX_CHARS = 8_000;
/** Ceiling on entries collected per project root, so a huge repo cannot stall the request path. */
export const MAX_PROJECT_TREE_ENTRIES = 4_000;
/** Deepest directory level listed relative to the project root (root children are level 1). */
const MAX_DEPTH = 8;
/**
 * A diff is only worth sending while it is clearly smaller than the tree it replaces. Near parity a
 * change list is both as long as a full listing and harder to read, so the tree is replaced instead.
 * This has to stay HIGH: on a small project changing two of four files is already half the tree, and
 * those are exactly the edits a diff exists for.
 */
const MAX_DIFF_OVER_FULL_RATIO = 0.9;

export interface ProjectTreeEntry {
  /** Root-relative POSIX path; directories end with `/`. */
  rel: string;
  isDir: boolean;
}

export interface ProjectTreeSnapshot {
  /** Stable digest of the ordered path list; equal fingerprints mean an identical listing. */
  fingerprint: string;
  entries: ProjectTreeEntry[];
  /** Entries left out because a cap was hit. The listing is then partial, and the block says so. */
  truncated: number;
}

export interface ProjectTreeDiff {
  added: ProjectTreeEntry[];
  removed: ProjectTreeEntry[];
}

function stableHash(text: string): string {
  // FNV-1a over two lanes. Not security-relevant; it only has to be stable within a process.
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < text.length; i += 1) {
    const c = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ ((c + 0x9e3779b9 + i) & 0xffff), 0x85ebca6b) >>> 0;
  }
  h1 ^= h1 >>> 16;
  h2 ^= h2 >>> 13;
  return (h1 >>> 0).toString(16).padStart(8, "0") + (h2 >>> 0).toString(16).padStart(8, "0");
}

function compareCodepoints(a: string, b: string): number {
  // `localeCompare` varies by locale; the listing order must be reproducible for the fingerprint.
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Synchronous, bounded, breadth-first listing of a project root. Returns `undefined` when the root
 * is missing or is not a directory, so a stale `WORKSPACE_SYNC_ROOTS_JSON` entry can never throw.
 *
 * Skips the same material `workspace-sync` refuses to upload (credentials, `.git`, `node_modules`,
 * binaries, ...) through the shared `filterWorkspaceFile`, so one rulebook governs both paths.
 */
export function scanProjectTreeSync(absPath: string): ProjectTreeSnapshot | undefined {
  let rootIsDir = false;
  try {
    rootIsDir = statSync(absPath).isDirectory();
  } catch {
    return undefined;
  }
  if (!rootIsDir) return undefined;

  const root = path.resolve(absPath);
  const entries: ProjectTreeEntry[] = [];
  let truncated = 0;

  // Breadth-first. A depth-first walk fills the budget with the alphabetically first subtree and can
  // drop a whole top-level directory (`src/`) from the listing; breadth-first keeps every top-level
  // directory visible and truncates only the deepest levels.
  let frontier: Array<{ abs: string; rel: string }> = [{ abs: root, rel: "" }];
  for (let depth = 1; frontier.length > 0; depth += 1) {
    const next: Array<{ abs: string; rel: string }> = [];
    for (const dir of frontier) {
      let dirents;
      try {
        dirents = readdirSync(dir.abs, { withFileTypes: true });
      } catch {
        continue;
      }
      // Directories before files inside each folder, each group alphabetical. Combined with the
      // breadth-first order this puts the skeleton of the project ahead of its leaves, so when the
      // rendered block hits its cap it is the leaves that fall off, never a whole folder.
      dirents.sort((a, b) => {
        const dirDelta = Number(b.isDirectory()) - Number(a.isDirectory());
        return dirDelta !== 0 ? dirDelta : compareCodepoints(a.name, b.name);
      });
      for (const dirent of dirents) {
        const childRel = dir.rel ? `${dir.rel}/${dirent.name}` : dirent.name;
        // A symlinked directory could lead the walk outside the project root, so symlinks are never listed.
        if (dirent.isSymbolicLink()) continue;
        const isDir = dirent.isDirectory();
        if (filterWorkspaceFile(childRel, {}, isDir) !== null) continue;
        if (entries.length >= MAX_PROJECT_TREE_ENTRIES) {
          truncated += 1;
          continue;
        }
        if (isDir) {
          entries.push({ rel: `${childRel}/`, isDir: true });
          next.push({ abs: path.join(dir.abs, dirent.name), rel: childRel });
        } else {
          entries.push({ rel: childRel, isDir: false });
        }
      }
    }
    // Listing every child of a directory but none of its grandchildren would read as "this folder is
    // empty", so hitting the entry ceiling stops the walk instead of reporting a misleading partial tree.
    if (entries.length >= MAX_PROJECT_TREE_ENTRIES) {
      truncated += next.length;
      break;
    }
    frontier = depth < MAX_DEPTH ? next : [];
    if (depth === MAX_DEPTH && next.length > 0) truncated += next.length;
  }
  return {
    fingerprint: stableHash(entries.map((e) => e.rel).join("\n")),
    entries,
    truncated,
  };
}

/** Paths in `next` that are not in `prev`, and paths in `prev` that are not in `next`. */
export function diffProjectTrees(prev: ProjectTreeSnapshot, next: ProjectTreeSnapshot): ProjectTreeDiff {
  const prevSet = new Set(prev.entries.map((e) => e.rel));
  const nextSet = new Set(next.entries.map((e) => e.rel));
  const added = next.entries.filter((e) => !prevSet.has(e.rel));
  const removed: ProjectTreeEntry[] = [];
  for (const e of prev.entries) if (!nextSet.has(e.rel)) removed.push(e);
  return { added, removed };
}

function line(e: ProjectTreeEntry): string {
  return `${e.isDir ? "d " : "f "}${e.rel}`;
}

/** Render at most `maxChars` of body; returns the kept lines and how many were left out. */
function fitLines(lines: string[], maxChars: number): { kept: string[]; omitted: number } {
  const kept: string[] = [];
  let used = 0;
  for (const line of lines) {
    if (used + line.length + 1 > maxChars) break;
    kept.push(line);
    used += line.length + 1;
  }
  return { kept, omitted: lines.length - kept.length };
}

function wrap(notes: string[], body: string): string {
  return `${PROJECT_TREE_BLOCK_OPEN}\n${notes.map((n) => `[${n}]\n`).join("")}${body}\n${PROJECT_TREE_BLOCK_CLOSE}\n\n`;
}

/** Characters `wrap` adds around a body when it carries no notes: the two markers and their newlines. */
function wrapOverhead(): number {
  return wrap([], "").length;
}

export interface RenderedProjectTree {
  block: string;
  /** `diff` carries only the paths that changed since this conversation's last update; `full` the whole tree. */
  kind: "full" | "diff";
}

/**
 * Decide what this conversation needs to see. `prev` is the snapshot the conversation last received
 * (or `undefined` on its first turn). A diff that approaches the size of the full tree is replaced by
 * the full tree, because at that point the diff is both larger and harder to follow.
 *
 * `maxChars` bounds the WHOLE rendered block — markers, notes and prefixes included — so the
 * caller's budget is what the model actually receives.
 *
 * A diff is never truncated. Listing only part of a set of changes is worse than sending none: the
 * model would read the missing changes as "did not happen", and nothing later would correct it. When
 * a diff does not fit, the full tree is sent instead and truncated instead — a truncated tree is
 * merely incomplete (and says so), it does not assert anything false.
 */
export function renderProjectTreeUpdate(
  prev: ProjectTreeSnapshot | undefined,
  next: ProjectTreeSnapshot,
  maxChars = DEFAULT_PROJECT_TREE_MAX_CHARS,
): RenderedProjectTree | undefined {
  if (prev && prev.fingerprint === next.fingerprint) return undefined;

  const nextLines = next.entries.map(line);
  const size = (lines: string[]) => lines.reduce((sum, l) => sum + l.length + 1, 0);
  const asNote = (text: string) => `[${text}]\n`;
  // The omitted count is not known until the lines are fitted, so budget for its widest possible
  // rendering (a 7-digit count) and keep any leftover; never the other way round.
  const PARTIAL_NOTE = "partial listing: 0000000 more entries not shown; use directory_tree / folder_list on a subfolder to see them";

  const fullTree = (notes: string[]): RenderedProjectTree => {
    const baseNotes = notes.map(asNote).join("");
    // Everything that is not a listing line: both markers, the notes, and the note a truncated
    // listing will need. Subtracted exactly, so the finished block cannot exceed `maxChars`.
    const fixed = wrapOverhead() + baseNotes.length + asNote(PARTIAL_NOTE).length;
    const { kept, omitted } = fitLines(nextLines, maxChars - fixed);
    const allNotes = [...notes];
    const left = omitted + next.truncated;
    if (left > 0) {
      allNotes.push(
        `partial listing: ${left} more entries not shown; use directory_tree / folder_list on a subfolder to see them`,
      );
    }
    return { block: wrap(allNotes, kept.join("\n")), kind: "full" };
  };

  if (!prev) return fullTree([]);

  const diff = diffProjectTrees(prev, next);
  const addedLines = diff.added.map(line);
  // Removed paths first, then added ones, all out of ONE budget: giving each list its own would let a
  // diff reach twice the cap.
  const diffLines = [...diff.removed.map((e) => `- ${e.rel}`), ...addedLines];
  const diffChars = size(diffLines);
  const fullChars = size(nextLines);
  const DIFF_NOTE = "changes since the project tree last shown in this conversation";
  const diffFits = wrapOverhead() + asNote(DIFF_NOTE).length + diffChars <= maxChars;
  const diffWorthIt = fullChars === 0 || diffChars / fullChars <= MAX_DIFF_OVER_FULL_RATIO;
  if (diffWorthIt && diffFits) {
    return { block: wrap([DIFF_NOTE], diffLines.join("\n")), kind: "diff" };
  }
  return fullTree([
    diffWorthIt
      ? "full listing refreshed: too many paths changed to list them individually"
      : "full listing refreshed: the project tree changed substantially since the last one",
  ]);
}

/**
 * Per-conversation record of the project tree that conversation has already been shown, plus a
 * short-lived cache of the scan itself.
 *
 * Both maps are bounded (oldest entries evicted) so a gateway that runs for weeks cannot grow them
 * without limit. Nothing here is persisted: after a restart the next turn of each conversation is a
 * cold replay, which sends a full tree anyway.
 */
export class ProjectTreeTracker {
  private readonly scans = new Map<string, { at: number; snapshot: ProjectTreeSnapshot | undefined }>();
  // The FULL previous snapshot is kept, not just its fingerprint: rendering a real diff needs the
  // previous entry list to compare against.
  private readonly seen = new Map<string, { snapshot: ProjectTreeSnapshot; at: number }>();
  private readonly scanTtlMs: number;
  private readonly maxConversations: number;

  constructor(opts: { scanTtlMs?: number; maxConversations?: number } = {}) {
    this.scanTtlMs = opts.scanTtlMs ?? 2_000;
    this.maxConversations = opts.maxConversations ?? 2_000;
  }

  /** Cached scan of `absPath`. A scan failure is cached too, so a missing root is not re-probed per request. */
  snapshot(absPath: string): ProjectTreeSnapshot | undefined {
    const now = Date.now();
    const hit = this.scans.get(absPath);
    if (hit && now - hit.at < this.scanTtlMs) return hit.snapshot;
    const snapshot = scanProjectTreeSync(absPath);
    this.scans.set(absPath, { at: now, snapshot });
    return snapshot;
  }

  /** Drop the cached scan so the next request re-reads the directory (used after a tool changes files). */
  invalidate(absPath?: string): void {
    if (absPath) this.scans.delete(absPath);
    else this.scans.clear();
  }

  /**
   * Render whatever `conversationKey` has not seen yet of `next`, and record it as seen. Returns
   * `undefined` when nothing needs to be sent.
   */
  update(conversationKey: string, next: ProjectTreeSnapshot, maxChars?: number): RenderedProjectTree | undefined {
    const prev = this.seen.get(conversationKey)?.snapshot;
    const rendered = renderProjectTreeUpdate(prev, next, maxChars);
    // Conversations on the same project share the cached snapshot instance, so this is one reference,
    // not a copy of the entry list per conversation.
    this.seen.set(conversationKey, { snapshot: next, at: Date.now() });
    if (this.seen.size > this.maxConversations) this.evictOldest(this.seen);
    return rendered;
  }

  /** Forget a conversation's record (it ended, or switched to a different project). */
  forget(conversationKey: string): void {
    this.seen.delete(conversationKey);
  }

  private evictOldest(map: Map<string, { at: number }>): void {
    // Evict in batches: sorting on every insert is wasteful, and the bound only has to hold roughly.
    const excess = Math.max(1, Math.floor(map.size * 0.1));
    const oldest = [...map.entries()].sort((a, b) => a[1].at - b[1].at).slice(0, excess);
    for (const [key] of oldest) map.delete(key);
  }
}
