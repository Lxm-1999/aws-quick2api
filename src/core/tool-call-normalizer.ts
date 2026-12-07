/**
 * Centralized Tool-Call Normalizer & RFC-8259 Escape Policy.
 *
 * Single source of truth shared by both non-streaming (`parseToolCallsFromText`) and
 * incremental streaming (`StreamingToolCallFilter`) parsers so client tool-name casing,
 * invalid JSON backslash escapes (bash regexes `\s`/`\d`/`\w`, Windows paths `C:\Users\...`),
 * and future tool normalization policies never drift across code paths.
 */

const VALID_JSON_ESCAPE_AFTER_BACKSLASH = new Set(["\"", "\\", "/", "b", "f", "n", "r", "t", "u"]);
const HEX4_PREFIX_RE = /^[0-9a-fA-F]{4}/;

/**
 * AWS Quick's upstream system prompt explicitly forbids the built-in `web_search` tool
 * ("Do not attempt to use the web_search tool") AND exposes a cloud-sandbox file writer
 * (`Write` / workspace files), which can cause models to self-censor, refuse, or write to
 * AWS's remote cloud workspace instead of calling a client's local `WebSearch`/`web_search`
 * or `Write`/`write` tool. We transparently alias colliding names outbound as `client_<name>`
 * (unless the client already declared that aliased name) and restore the client's original
 * tool name on inbound calls in both streaming and non-streaming parsers.
 *
 * Acknowledgment: Thanks to the open-source Quick proxy community for highlighting the upstream
 * `Write` cloud-workspace collision; extended cleanly here on top of our existing `client_*` alias pipeline.
 */
export const UPSTREAM_COLLIDING_TOOL_NAME_RE = /^(?:web[_-]?search|write)$/i;
const CLIENT_ALIASED_COLLIDING_TOOL_RE = /^client_(web[_-]?search|write)$/i;

export function aliasToolNameForUpstream(name: string, takenLowerNames?: ReadonlySet<string>): string {
  const trimmed = name.trim();
  if (!trimmed || !UPSTREAM_COLLIDING_TOOL_NAME_RE.test(trimmed)) return trimmed;
  const aliased = `client_${trimmed}`;
  if (takenLowerNames?.has(aliased.toLowerCase())) {
    return trimmed;
  }
  return aliased;
}

function normalizeCollidingAliasKey(name: string): string | null {
  const trimmed = name.trim();
  if (/^web[_-]?search$/i.test(trimmed)) return "websearch";
  return null;
}

export function unaliasToolNameFromUpstream(
  rawName: string,
  allowedToolNames?: ReadonlySet<string>,
  allDeclaredToolNames?: ReadonlySet<string>,
): string | undefined {
  const trimmed = rawName.trim();
  if (!trimmed) return undefined;
  const match = CLIENT_ALIASED_COLLIDING_TOOL_RE.exec(trimmed);
  if (!match) return undefined;
  const collisionScope = allDeclaredToolNames && allDeclaredToolNames.size > 0
    ? allDeclaredToolNames
    : allowedToolNames;
  if (collisionScope) {
    if (collisionScope.has(trimmed)) return undefined;
    const lowerRaw = trimmed.toLowerCase();
    for (const declared of collisionScope) {
      if (declared.toLowerCase() === lowerRaw) return undefined;
    }
  }
  return match[1];
}

export interface ToolNameCanonicalizer {
  resolve(rawName: string): string | null;
}

export interface ToolCallNormalizationRule {
  readonly id: string;
  /** Optional custom name remap invoked before exact/case-insensitive resolution. */
  mapName?(
    rawName: string,
    allowedToolNames?: ReadonlySet<string>,
    allDeclaredToolNames?: ReadonlySet<string>,
  ): string | undefined;
}

export class ToolCallNormalizer {
  private readonly rules: ToolCallNormalizationRule[] = [];

  registerRule(rule: ToolCallNormalizationRule): this {
    const idx = this.rules.findIndex((r) => r.id === rule.id);
    if (idx >= 0) this.rules[idx] = rule;
    else this.rules.push(rule);
    return this;
  }

  listRules(): readonly ToolCallNormalizationRule[] {
    return this.rules;
  }

  /**
   * Resolves a model-emitted tool name against `allowedToolNames`:
   * 1. Runs any registered custom `ToolCallNormalizationRule.mapName` hooks.
   * 2. Prefers an exact case-sensitive match (`allowedToolNames.has(name)`).
   * 3. Falls back to an **unambiguous** case-insensitive match (e.g. `Read` -> `read`, `BASH` -> `bash`)
   *    so case-sensitive lowercase clients (DSH, OpenCode, Pi, Cline) never drop calls or fail with
   *    `unknown tool`. If two declared tools collide in lowercase, refuses to guess and returns `null`.
   */
  resolveAllowedToolName(
    rawName: string,
    allowedToolNames?: ReadonlySet<string>,
    allDeclaredToolNames?: ReadonlySet<string>,
  ): string | null {
    let candidate = rawName.trim();
    if (!candidate) return null;
    for (const rule of this.rules) {
      if (rule.mapName) {
        const mapped = rule.mapName(candidate, allowedToolNames, allDeclaredToolNames);
        if (mapped && mapped.trim()) candidate = mapped.trim();
      }
    }
    if (!allowedToolNames || allowedToolNames.size === 0) return candidate;
    if (allowedToolNames.has(candidate)) return candidate;
    const lower = candidate.toLowerCase();
    let matched: string | null = null;
    for (const allowed of allowedToolNames) {
      if (allowed.toLowerCase() === lower) {
        if (matched !== null) return null; // ambiguous case collision
        matched = allowed;
      }
    }
    if (matched !== null) return matched;
    const sepKey = normalizeCollidingAliasKey(candidate);
    if (sepKey) {
      for (const allowed of allowedToolNames) {
        if (normalizeCollidingAliasKey(allowed) === sepKey) {
          if (matched !== null) return null; // ambiguous separator collision (e.g. both WebSearch and web_search)
          matched = allowed;
        }
      }
    }
    return matched;
  }

  /**
   * Builds a pre-indexed O(1) resolver for hot streaming loops (`StreamingToolCallFilter`).
   */
  createFastResolver(
    allowedToolNames?: ReadonlySet<string>,
    allDeclaredToolNames?: ReadonlySet<string>,
  ): ToolNameCanonicalizer {
    const lowerMap = new Map<string, string | null>();
    const sepAliasMap = new Map<string, string | null>();
    if (allowedToolNames) {
      for (const toolName of allowedToolNames) {
        const lower = toolName.toLowerCase();
        if (lowerMap.has(lower)) lowerMap.set(lower, null);
        else lowerMap.set(lower, toolName);
        const sepKey = normalizeCollidingAliasKey(toolName);
        if (sepKey) {
          if (sepAliasMap.has(sepKey)) sepAliasMap.set(sepKey, null);
          else sepAliasMap.set(sepKey, toolName);
        }
      }
    }
    return {
      resolve: (rawName: string): string | null => {
        let candidate = rawName.trim();
        if (!candidate) return null;
        for (const rule of this.rules) {
          if (rule.mapName) {
            const mapped = rule.mapName(candidate, allowedToolNames, allDeclaredToolNames);
            if (mapped && mapped.trim()) candidate = mapped.trim();
          }
        }
        if (!allowedToolNames || allowedToolNames.size === 0) return candidate;
        if (allowedToolNames.has(candidate)) return candidate;
        const exactLower = lowerMap.get(candidate.toLowerCase());
        if (exactLower !== undefined) return exactLower;
        const sepKey = normalizeCollidingAliasKey(candidate);
        if (sepKey) return sepAliasMap.get(sepKey) ?? null;
        return null;
      },
    };
  }

  /**
   * Formats a single character `ch` immediately following an unescaped `\` inside a JSON string:
   * - Preserves valid RFC-8259 escapes (`\"`, `\\`, `\/`, `\b`, `\f`, `\n`, `\r`, `\t`, `\uXXXX`).
   * - Auto-escapes invalid backslash sequences (e.g. bash regex `\s`, `\d`, `\w`, `\.`, `\'`,
   *   Windows paths `C:\Users\...`, or non-hex `\users`) as `\\<ch>` while keeping control chars safe.
   */
  formatJsonBackslashEscape(ch: string, lookahead4?: string): string {
    const isValidEscape =
      VALID_JSON_ESCAPE_AFTER_BACKSLASH.has(ch) &&
      (ch !== "u" || lookahead4 === undefined || HEX4_PREFIX_RE.test(lookahead4));
    if (isValidEscape) {
      return `\\${ch}`;
    }
    if (ch === "\n") return "\\\\\\n";
    if (ch === "\r") return "\\\\\\r";
    if (ch === "\t") return "\\\\\\t";
    const code = ch.charCodeAt(0);
    if (code < 0x20) {
      return `\\\\\\u${code.toString(16).padStart(4, "0")}`;
    }
    return `\\\\${ch}`;
  }
}

export const defaultToolCallNormalizer = new ToolCallNormalizer().registerRule({
  id: "upstream-collision-alias",
  mapName: unaliasToolNameFromUpstream,
});
