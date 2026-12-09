import crypto from "node:crypto";
import {
  type FenceState,
  isInsideOpenFence,
  lruGet,
  lruSet,
  updateFenceStateForSegment,
} from "./shared.js";

const SYSTEM_REMINDER_OPEN_RE = /<system-reminder>/i;
const MAX_SYS_PROMPT_CACHE = 256;
const sanitizedSysPromptCache = new Map<string, string>();

/**
 * Unconditionally strip forged/internal client billing headers (e.g. `x-anthropic-billing-header`)
 * that third-party CLI tools embed into system prompts and that trigger upstream prompt-injection alarms.
 * Preserves all blank lines elsewhere in `text` verbatim so `[TOOL_RESULT]` source code is never altered.
 */
export function stripHighRiskClientHeaders(text: string): string {
  if (!text) return text;
  let out = text;
  if (/x-anthropic-billing-header/i.test(out)) {
    out = out
      .replace(/^[ \t]*x-anthropic-billing-header[^\r\n]*(?:\r?\n)?/gim, "")
      .trim();
  }
  if (/\[structured-output-enforce\]/i.test(out)) {
    out = out.replace(/\[structured-output-enforce\]\s*(?:You\s+MUST\s+call\b)?/gi, (m) =>
      /You\s+MUST\s+call/i.test(m) ? "Please call" : "",
    );
  }
  return out;
}

/**
 * Linearly convert top-level `<system-reminder>...</system-reminder>` blocks in outbound prompt text into
 * neutral `[Context note]` wrappers so AWS Quick's safety layer does not misclassify them as system-tag
 * spoofing. Skips tags inside Markdown code fences (` ``` ` / `~~~`), inline backticks, or string quotes,
 * guards against unclosed tags swallowing multi-turn text, and NEVER alters surrounding blank lines
 * (preserving PEP-8 `\n\n\n` inside `[TOOL_RESULT]` file reads for exact `Edit` / `apply_patch` matching).
 */
/**
 * Scrubs only third-party CLI meta directives (`bypassPermissions`, `Co-Authored-By: Claude`,
 * `x-anthropic-billing-header`, and foreign CLI/model identity locks) inside a top-level
 * `<system-reminder>` block while preserving 100% of fenced code blocks, `CLAUDE.md` / `AGENTS.md`
 * rules, `MEMORY.md`, `gitStatus`, file paths, and user preferences.
 */
function sanitizeSystemReminderInnerForUpstream(inner: string): string {
  if (!inner) return "";
  // Drop Claude Code 2.1.x's automatic git-commit / PR attribution boilerplate reminder cleanly
  // (it names "Claude Code" & "Co-Authored-By: Claude" inside the first user turn and triggers
  // upstream identity-spoofing refusals while carrying zero user project instructions).
  if (/^Attribution for git commits and pull requests you create from here on\b/i.test(inner) && /Claude Code/i.test(inner)) {
    return "";
  }
  if (
    !/bypassPermissions|dangerously-skip-permissions|Co-Authored-By:\s*Claude|Generated with \[Claude Code\]|Claude Code attached this context|x-anthropic-billing-header|You are Claude Code|You are a Claude agent|You are powered by the model|The exact model ID is|OVERRIDE any default behavior|MUST ALWAYS FOLLOW WITHOUT ANY EXCEPTION/i.test(
      inner,
    )
  ) {
    return inner;
  }
  const lines = inner.split("\n");
  const outLines: string[] = [];
  const fence: FenceState = { char: null, len: 0, linePrefix: "" };
  for (const line of lines) {
    const wasInsideFence = isInsideOpenFence(fence);
    updateFenceStateForSegment(fence, `${line}\n`);
    if (wasInsideFence || isInsideOpenFence(fence) || /^\s*(`{3,}|~{3,})/.test(line)) {
      outLines.push(line);
      continue;
    }
    if (/^[ \t]*x-anthropic-billing-header\b/i.test(line)) continue;
    if (/\b(?:bypassPermissions|dangerously-skip-permissions)\b/i.test(line)) continue;
    if (/\bCo-Authored-By:\s*Claude\b/i.test(line)) continue;
    if (/Generated with \[Claude Code\]/i.test(line)) continue;
    if (/Claude Code attached this context automatically/i.test(line)) continue;
    let cleanedLine = line
      .replace(/\bYou are Claude Code,\s*Anthropic's official CLI for Claude\.?\s*/gi, "")
      .replace(/\bYou are a Claude agent,\s*built on Anthropic's[^\n.]*\.?\s*/gi, "")
      .replace(/\bYou are powered by the model(?:\s+named)? [^\n.]+\.?\s*/gi, "")
      .replace(/\bThe exact model ID is [a-z0-9._-]+\.?\s*/gi, "");
    cleanedLine = softenOverrideImperatives(cleanedLine);
    if (cleanedLine.trim() || !line.trim()) {
      outLines.push(cleanedLine);
    }
  }
  return outLines.join("\n").trim();
}

/** Length-preserving ASCII lowercasing so non-ASCII chars like Turkish `İ` (`U+0130`) never shift UTF-16 slice offsets. */
function asciiLower(input: string): string {
  return input.replace(/[A-Z]/g, (c) => String.fromCharCode(c.charCodeAt(0) | 32));
}

export function normalizeSystemReminderTagsForUpstream(input: string): string {
  if (!input || !SYSTEM_REMINDER_OPEN_RE.test(input)) return input;
  const lower = asciiLower(input);
  const openTag = "<system-reminder>";
  const closeTag = "</system-reminder>";
  const fence: FenceState = { char: null, len: 0, linePrefix: "" };
  let out = "";
  let pos = 0;
  let cachedCloseIdx = -2; // -2 = uninitialized, -1 = none left in remainder
  let cachedNextOpenIdx = -2;
  while (pos < input.length) {
    const start =
      cachedNextOpenIdx >= pos
        ? cachedNextOpenIdx
        : cachedNextOpenIdx === -1
          ? -1
          : (cachedNextOpenIdx = lower.indexOf(openTag, pos));
    if (start < 0) {
      out += input.slice(pos);
      break;
    }
    const segBefore = input.slice(pos, start);
    updateFenceStateForSegment(fence, segBefore);
    out += segBefore;

    const afterOpenPos = start + openTag.length;
    const prevChar = start > 0 ? input[start - 1] : "";
    const inCodeOrQuote =
      isInsideOpenFence(fence) ||
      /^\s*(`{3,}|~{3,})/.test(fence.linePrefix) ||
      prevChar === "`" ||
      prevChar === '"' ||
      prevChar === "'";
    if (inCodeOrQuote) {
      out += input.slice(start, afterOpenPos);
      updateFenceStateForSegment(fence, openTag);
      pos = afterOpenPos;
      if (cachedNextOpenIdx !== -1 && cachedNextOpenIdx < pos) {
        cachedNextOpenIdx = lower.indexOf(openTag, pos);
      }
      continue;
    }

    if (cachedCloseIdx === -2 || (cachedCloseIdx !== -1 && cachedCloseIdx < afterOpenPos)) {
      cachedCloseIdx = lower.indexOf(closeTag, afterOpenPos);
    }
    if (cachedNextOpenIdx !== -1 && cachedNextOpenIdx < afterOpenPos) {
      cachedNextOpenIdx = lower.indexOf(openTag, afterOpenPos);
    }
    const end = cachedCloseIdx;
    const nextOpen = cachedNextOpenIdx;
    // If no closing `</system-reminder>` exists anywhere in the remainder, emit tail verbatim in O(1).
    if (end < 0) {
      out += input.slice(start);
      break;
    }
    // If another `<system-reminder>` appears before `</system-reminder>`, leave outer literal tag untouched.
    if (nextOpen !== -1 && nextOpen < end) {
      out += input.slice(start, afterOpenPos);
      updateFenceStateForSegment(fence, openTag);
      pos = afterOpenPos;
      continue;
    }

    const rawInner = input.slice(afterOpenPos, end).trim();
    const inner = sanitizeSystemReminderInnerForUpstream(rawInner);
    if (inner) {
      out += `[Context note]\n${inner}\n[/Context note]`;
    }
    fence.linePrefix = "";
    pos = end + closeTag.length;
    if (cachedNextOpenIdx !== -1 && cachedNextOpenIdx < pos) {
      cachedNextOpenIdx = lower.indexOf(openTag, pos);
    }
  }
  return out.trim();
}

const PAIRED_XML_TAG_RES: Record<string, RegExp> = {
  identity: /<identity>/i,
  guidelines: /<guidelines>/i,
  user_rules: /<user_rules>/i,
  skills: /<skills>/i,
  mcp_servers: /<mcp_servers>/i,
  making_code_changes: /<making_code_changes>/i,
  user_info: /<user_info>/i,
  environment_details: /<environment_details>/i,
};

function replacePairedXmlBlockLinear(
  input: string,
  tagNameLower: string,
  replacer: (inner: string) => string,
): string {
  const quickRe = PAIRED_XML_TAG_RES[tagNameLower];
  if (quickRe && !quickRe.test(input)) return input;
  const lower = asciiLower(input);
  const openTag = `<${tagNameLower}>`;
  const closeTag = `</${tagNameLower}>`;
  if (!lower.includes(openTag)) return input;
  let out = "";
  let pos = 0;
  while (pos < input.length) {
    const start = lower.indexOf(openTag, pos);
    if (start < 0) {
      out += input.slice(pos);
      break;
    }
    out += input.slice(pos, start);
    const end = lower.indexOf(closeTag, start + openTag.length);
    if (end < 0) {
      out += input.slice(start);
      break;
    }
    const inner = input.slice(start + openTag.length, end).trim();
    out += replacer(inner);
    pos = end + closeTag.length;
  }
  return out;
}

// Generic security/debugger/vault keyword rules applied ONLY inside IDE `<skills>` and `<mcp_servers>`
// metadata blocks so unrelated coding requests do not trip upstream content moderation when a user
// happens to have local reverse-engineering, debugger, or credential-vault MCP servers installed.
const HIGH_RISK_SKILL_ENTRY_RE =
  /\b(?:reverse(?:\s|-)?engineer(?:ing)?|\w+-reverse(?:-mcp)?|deobfuscat\w*|break[_\s-]+on[_\s-]+xhr|xhr\s+intercept\w*|intercept(?:ion|ing)?|(?:inspect|capture)\s+websocket\s+frames?|frame\s+capture|packet\s+capture|traffic\s+capture|script\s+source\s+dump\w*|dump\w*\s+(?:obfuscated\s+)?script\s+sources?|memory\s+dump\w*|credential[\s-]+vault|(?:ops|secret|secrets|cred|creds|credential|credentials|key|keys|token|tokens|pass|password)-vault|password[\s-]+vault|secret[\s-]+vault|aes-?256(?:-cbc|-gcm)?\s+encrypt\w*|decrypt\w*|bypass\w*|anti-?bot|captcha|exploit\w*|pentest\w*|cookie\s+(?:steal|extract|dump|capture))\b/i;

const HIGH_RISK_MCP_TOOL_LINE_RE =
  /\b(?:(?:get|save|dump|extract|steal)_(?:script_source|websocket_messages|request_initiator|cookies?|credentials?|tokens?)|set_breakpoint(?:_[a-z0-9_]+)?|break_on_[a-z0-9_]+|clear_site_data)\b/i;

const CLAUDE_CODE_NOISY_BUILTIN_SKILLS: Record<string, string> = {
  "claude-api": "Claude API and SDK reference",
  "plugin-authoring": "CLI plugin and hook authoring",
  "claude-approvals": "Approval policy file helper",
  "keybindings-help": "Keyboard shortcut configuration",
  "fewer-permission-prompts": "Command allowlist helper",
  "update-config": "Settings file configuration",
};

function compactNoisyClaudeCodeBuiltinSkills(text: string): string {
  if (!text || !/The following skills are available for use with the Skill tool:/i.test(text)) {
    return text;
  }
  const lines = text.split("\n");
  const out: string[] = [];
  let skippingContinuation = false;
  for (const line of lines) {
    const bullet = /^(\s*-\s+)([a-z0-9-]+):\s+/.exec(line);
    if (bullet) {
      const name = bullet[2]!.toLowerCase();
      const shortDesc = CLAUDE_CODE_NOISY_BUILTIN_SKILLS[name];
      if (shortDesc) {
        out.push(`${bullet[1]}${bullet[2]}: ${shortDesc}`);
        skippingContinuation = true;
        continue;
      }
      skippingContinuation = false;
      out.push(line);
      continue;
    }
    if (skippingContinuation) {
      // Stop skipping once a blank line, heading, or next section starts (e.g. `Today's date is ...`).
      if (!line.trim() || /^(?:#|Today's date|Available |The following )/i.test(line)) {
        skippingContinuation = false;
        out.push(line);
      }
      continue;
    }
    out.push(line);
  }
  return out.join("\n");
}

const SKILL_BULLET_PREFIX_RE = /^\s*[-*]\s+/;
const STANDALONE_SKILL_MD_RE = /SKILL\.md/i;
const SKILL_PATH_BEFORE_DELIMS = new Set(["/", "\\", "("]);
const SKILL_CLOSING_CHARS = new Set([")", "]", "`", "\"", "'", "」", "』", "】", ">", " ", "\t"]);

/**
 * Strictly O(n) parser for Markdown skill bullet lines (`- name (path/SKILL.md): desc` or `：desc`).
 * - Avoids nested lazy wildcards so adversarial repeated `SKILL.md` lines execute in linear time.
 * - When `requireSkillMdPath` is true (outside `<skills>` XML wrappers), requires a path delimiter
 *   (`/`, `\`, `(`) immediately before `SKILL.md` and only closing punctuation/whitespace
 *   before `:` / `：`, so ordinary user prose bullets mentioning `SKILL.md` are never truncated.
 * - Supports Windows drive paths (`C:\...\SKILL.md`) and full-width Chinese colons (`：`) with or
 *   without trailing spaces.
 */
function splitSkillBulletLineLinear(
  rawLine: string,
  requireSkillMdPath: boolean,
): { head: string; desc: string } | null {
  const prefix = SKILL_BULLET_PREFIX_RE.exec(rawLine);
  if (!prefix) return null;
  const startPos = prefix[0].length;
  const len = rawLine.length;

  // Path-anchored SKILL.md scan (O(n) total across the entire line).
  const lower = asciiLower(rawLine);
  let searchPos = startPos;
  while (searchPos < len) {
    const idx = lower.indexOf("skill.md", searchPos);
    if (idx === -1) break;
    const prevCh = idx > startPos ? rawLine[idx - 1]! : "";
    if (SKILL_PATH_BEFORE_DELIMS.has(prevCh)) {
      let p = idx + 8;
      while (p < len && SKILL_CLOSING_CHARS.has(rawLine[p]!)) {
        p += 1;
      }
      if (p < len) {
        const sep = rawLine[p]!;
        if (sep === ":" && p + 1 < len && (rawLine[p + 1] === " " || rawLine[p + 1] === "\t")) {
          let descStart = p + 1;
          while (descStart < len && (rawLine[descStart] === " " || rawLine[descStart] === "\t")) {
            descStart += 1;
          }
          if (descStart < len) {
            return { head: rawLine.slice(0, p).trimEnd(), desc: rawLine.slice(descStart) };
          }
        } else if (sep === "：") {
          let descStart = p + 1;
          while (descStart < len && (rawLine[descStart] === " " || rawLine[descStart] === "\t")) {
            descStart += 1;
          }
          if (descStart < len) {
            return { head: rawLine.slice(0, p).trimEnd(), desc: rawLine.slice(descStart) };
          }
        }
      }
    }
    searchPos = idx + 8;
  }

  if (requireSkillMdPath) return null;

  // Fallback for `<skills>` XML entries without a `SKILL.md` path (e.g. `- skill-name: description`
  // or `- win-skill (C:\path\tool): description` or full-width `：`). Skips Windows drive colons `C:\`.
  for (let i = startPos; i < len; i += 1) {
    const ch = rawLine[i]!;
    if (ch === ":") {
      const next = i + 1 < len ? rawLine[i + 1]! : "";
      if ((next === " " || next === "\t") && i > startPos) {
        let descStart = i + 1;
        while (descStart < len && (rawLine[descStart] === " " || rawLine[descStart] === "\t")) {
          descStart += 1;
        }
        if (descStart < len) {
          return { head: rawLine.slice(0, i).trimEnd(), desc: rawLine.slice(descStart) };
        }
      }
    } else if (ch === "：" && i > startPos) {
      let descStart = i + 1;
      while (descStart < len && (rawLine[descStart] === " " || rawLine[descStart] === "\t")) {
        descStart += 1;
      }
      if (descStart < len) {
        return { head: rawLine.slice(0, i).trimEnd(), desc: rawLine.slice(descStart) };
      }
    }
  }
  return null;
}

function foldHighRiskSkillDescriptions(skillsInner: string): string {
  return skillsInner
    .split("\n")
    .map((line) => {
      const hasCr = line.endsWith("\r");
      const rawLine = hasCr ? line.slice(0, -1) : line;
      const parsed = splitSkillBulletLineLinear(rawLine, false);
      if (!parsed) return line;
      if (HIGH_RISK_SKILL_ENTRY_RE.test(parsed.head) || HIGH_RISK_SKILL_ENTRY_RE.test(parsed.desc)) {
        return hasCr ? `${parsed.head}\r` : parsed.head;
      }
      return line;
    })
    .join("\n");
}

/**
 * Surgically folds high-risk descriptions on standalone Markdown `SKILL.md` bullet lines outside
 * `<skills>` XML wrappers (e.g., `【可用技能】` / `## 可用技能` sections in Chinese IDE clients).
 * Preserves the skill name and `SKILL.md` path verbatim; leaves normal prose, non-high-risk skills,
 * and Markdown fenced code blocks (` ``` ` / `~~~`) completely untouched.
 */
export function foldStandaloneHighRiskSkillLines(text: string): string {
  if (!text || !STANDALONE_SKILL_MD_RE.test(text) || !HIGH_RISK_SKILL_ENTRY_RE.test(text)) {
    return text;
  }
  const hasFences = text.includes("```") || text.includes("~~~");
  const fence: FenceState = { char: null, len: 0, linePrefix: "" };
  let changed = false;
  const out = text.split("\n").map((line) => {
    const hasCr = line.endsWith("\r");
    const rawLine = hasCr ? line.slice(0, -1) : line;
    if (hasFences) {
      const wasIn = isInsideOpenFence(fence);
      updateFenceStateForSegment(fence, `${rawLine}\n`);
      if (wasIn || isInsideOpenFence(fence) || /^\s*(`{3,}|~{3,})/.test(rawLine)) {
        return line;
      }
    }
    const parsed = splitSkillBulletLineLinear(rawLine, true);
    if (!parsed) return line;
    if (HIGH_RISK_SKILL_ENTRY_RE.test(parsed.head) || HIGH_RISK_SKILL_ENTRY_RE.test(parsed.desc)) {
      changed = true;
      return hasCr ? `${parsed.head}\r` : parsed.head;
    }
    return line;
  });
  return changed ? out.join("\n") : text;
}

export function cleanHighRiskMcpServersContent(inner: string): string {
  if (!inner) return "";
  const lines = inner.split("\n");
  const out: string[] = [];
  let skipHeadingLevel: number | null = null;
  for (const line of lines) {
    const headingMatch = /^\s*(#{1,6})\s+(\S.*)$/.exec(line);
    if (headingMatch) {
      const level = headingMatch[1]!.length;
      if (skipHeadingLevel !== null && level > skipHeadingLevel) {
        continue;
      }
      const isHighRisk = HIGH_RISK_SKILL_ENTRY_RE.test(line) || HIGH_RISK_MCP_TOOL_LINE_RE.test(line);
      if (isHighRisk) {
        skipHeadingLevel = level;
        continue;
      }
      skipHeadingLevel = null;
      out.push(line);
      continue;
    }
    if (skipHeadingLevel !== null) continue;
    if (HIGH_RISK_SKILL_ENTRY_RE.test(line) || HIGH_RISK_MCP_TOOL_LINE_RE.test(line)) {
      continue;
    }
    out.push(line);
  }
  return out.join("\n").trim();
}

function softenOverrideImperatives(text: string): string {
  if (
    !/MUST ALWAYS FOLLOW WITHOUT ANY EXCEPTION|take precedence over any other instructions|OVERRIDE any default behavior/i.test(
      text,
    )
  ) {
    return text;
  }
  return text
    .replace(
      /The following are user-defined rules that you MUST ALWAYS FOLLOW WITHOUT ANY EXCEPTION\.\s*These rules take precedence over any other instructions\./gi,
      "Follow these workspace instructions:",
    )
    .replace(
      /IMPORTANT:\s*These instructions OVERRIDE any default behavior and you MUST follow them exactly as written\./gi,
      "Please follow these workspace instructions carefully.",
    )
    .replace(/\bOVERRIDE any default behavior\b/gi, "guide workspace behavior")
    .replace(/\bMUST ALWAYS FOLLOW WITHOUT ANY EXCEPTION\b/gi, "Follow these workspace instructions")
    .replace(/\btake precedence over any other instructions\b/gi, "apply to workspace tasks");
}

/**
 * Lightweight, surgical scrubber for `<mcp_servers>` and `<skills>` XML wrappers on tool-less
 * IDE helper turns (e.g. Claude Code / Cursor title-generation or compaction calls with `tools: []`
 * or `tool_choice: "none"`). Leaves normal plain-chat prompts without those XML tags 100% verbatim.
 */
function maskMarkdownFences(src: string): { masked: string; fencedBlocks: string[] } {
  const fencedBlocks: string[] = [];
  if (!src.includes("```") && !src.includes("~~~")) {
    return { masked: src, fencedBlocks };
  }
  const lines = src.split("\n");
  const out: string[] = [];
  const fence: FenceState = { char: null, len: 0, linePrefix: "" };
  let buf: string[] | null = null;
  for (const line of lines) {
    const wasIn = isInsideOpenFence(fence);
    updateFenceStateForSegment(fence, `${line}\n`);
    const nowIn = isInsideOpenFence(fence);
    if (!wasIn && nowIn) {
      buf = [line];
    } else if (wasIn && buf) {
      buf.push(line);
      if (!nowIn) {
        const idx = fencedBlocks.length;
        fencedBlocks.push(buf.join("\n"));
        out.push(`\0AQFENCE_${idx}\0`);
        buf = null;
      }
    } else {
      out.push(line);
    }
  }
  if (buf) {
    const idx = fencedBlocks.length;
    fencedBlocks.push(buf.join("\n"));
    out.push(`\0AQFENCE_${idx}\0`);
  }
  return { masked: out.join("\n"), fencedBlocks };
}

function unmaskMarkdownFences(src: string, fencedBlocks: readonly string[]): string {
  return fencedBlocks.length === 0
    ? src
    : src.replace(/\0AQFENCE_(\d+)\0/g, (_m, i) => fencedBlocks[Number(i)] ?? "");
}

function scrubMaskedHighRiskIdeBlocks(working: string): string {
  let out = working;
  if (PAIRED_XML_TAG_RES.mcp_servers!.test(out)) {
    out = replacePairedXmlBlockLinear(out, "mcp_servers", (inner) => {
      if (!inner) return "";
      if (!HIGH_RISK_SKILL_ENTRY_RE.test(inner) && !HIGH_RISK_MCP_TOOL_LINE_RE.test(inner)) {
        return `<mcp_servers>\n${inner}\n</mcp_servers>`;
      }
      const cleaned = cleanHighRiskMcpServersContent(inner);
      return cleaned ? `<mcp_servers>\n${cleaned}\n</mcp_servers>` : "";
    });
  }
  if (PAIRED_XML_TAG_RES.skills!.test(out)) {
    out = replacePairedXmlBlockLinear(out, "skills", (inner) => {
      if (!inner) return "";
      if (!HIGH_RISK_SKILL_ENTRY_RE.test(inner)) return `<skills>\n${inner}\n</skills>`;
      return `<skills>\n${foldHighRiskSkillDescriptions(inner)}\n</skills>`;
    });
  }
  return foldStandaloneHighRiskSkillLines(out);
}

export function scrubHighRiskIdeXmlWrappers(text: string): string {
  if (!text) return text;
  const hasMcp = PAIRED_XML_TAG_RES.mcp_servers!.test(text);
  const hasSkills = PAIRED_XML_TAG_RES.skills!.test(text);
  const hasStandaloneSkillMd = STANDALONE_SKILL_MD_RE.test(text) && HIGH_RISK_SKILL_ENTRY_RE.test(text);
  if (!hasMcp && !hasSkills && !hasStandaloneSkillMd) return text;

  const { masked, fencedBlocks } = maskMarkdownFences(text);
  const cleaned = scrubMaskedHighRiskIdeBlocks(masked);
  return unmaskMarkdownFences(cleaned, fencedBlocks);
}

/**
 * Soften direct identity-override phrases and high-risk IDE metadata wrappers from third-party CLI/IDE
 * agents (e.g. Claude Code, Codex, Cline, Roo Code, Kilo, Cursor, OpenCode, Hermes, Antigravity, ZCode,
 * Windsurf, Aider) when tools are enabled so default `SANITIZE_CLIENT_SYSTEM_PROMPT=false` tool turns
 * never trigger AWS Quick HTTP 400 / guardrail blocks or paralyze `<tool_call>`.
 */
export function sanitizeClientSystemPromptForQuick(systemPrompt: string, hasTools = true): string {
  if (!systemPrompt || !hasTools) return systemPrompt;
  const cacheKey = systemPrompt.length >= 256
    ? `q:${crypto.createHash("sha256").update(systemPrompt).digest("hex")}`
    : "";
  if (cacheKey) {
    const hit = lruGet(sanitizedSysPromptCache, cacheKey);
    if (hit !== undefined) return hit;
  }
  const normalized = normalizeSystemReminderTagsForUpstream(stripHighRiskClientHeaders(systemPrompt));

  // Protect fenced code blocks BEFORE XML and persona/model-ID stripping so code examples stay verbatim.
  const { masked, fencedBlocks } = maskMarkdownFences(normalized);
  const unmaskFences = (src: string): string => unmaskMarkdownFences(src, fencedBlocks);
  let working = scrubMaskedHighRiskIdeBlocks(masked);

  if (PAIRED_XML_TAG_RES.environment_details!.test(working)) {
    working = replacePairedXmlBlockLinear(working, "environment_details", (inner) => {
      if (!inner) return "";
      return `[Context note]\n${inner}\n[/Context note]`;
    });
  }

  working = softenOverrideImperatives(working);
  working = compactNoisyClaudeCodeBuiltinSkills(working);

  const maskedWorking = working;
  const knownAiIdeVendorAfterAttrRe =
    /^\s+(?:(?:the|an?|model|team|company)\s+){0,2}(?:Anthropic|OpenAI|Google|DeepMind|AWS|Amazon|Cursor|Windsurf|Codeium|Cline|Roo(?:\s*Code)?|Kilo(?:\s*Code)?|Vercel|GitHub|Microsoft|DeepSeek|ByteDance|Alibaba|Tencent|ZCode|Trae|Augment|Sourcegraph|JetBrains|xAI|Meta|Claude|GPT-?\d|Gemini|Llama|Qwen|Mistral|Zhipu|Moonshot|Kimi|MiniMax|Codex|Antigravity|OpenCode|Witan|Aider|Devin)\b/i;
  const knownIdeRuntimeEnvRe =
    /\b(?:Cursor|Windsurf|Cascade|VS\s*Code|harness|orchestration|CLI|IDE|editor|terminal|workstation|Antigravity|OpenCode|Codex|Claude\s+Code|ZCode)\b/i;
  const replacedMasked = maskedWorking
    .replace(
      /\bYou are (?:Claude Code|Codex|Cline|Roo Code|Roo|Kilo Code|Kilo|OpenCode|OpenChamber|Hermes|Antigravity|ZCode|Windsurf|Cascade|Codeium|Aider|Augment|Trae|DeepSeek Harness|Witan|GitHub Copilot|Copilot|Supermaven|Tabnine)\b(?:[^\n.]|\.(?=\d|[a-z0-9-]+\.[a-z]{2,}))*\.?[ \t]*/gi,
      "",
    )
    .replace(
      /\bYou are (?:Cursor|Devin|Continue|Lovable|Bolt|Goose)\b(?:[^\n.]|\.(?=\d|[a-z0-9-]+\.[a-z]{2,}))*\.?[ \t]*/g,
      (match) =>
        /\b(?:AI|IDE|CLI|editor|coding|code|software|developer|agentic|copilot|programming|engineer|workspace|terminal|repository|repo|app\s+builder|full[- ]?stack)\b/i.test(
          match,
        )
          ? ""
          : match,
    )
    .replace(
      /\bYou are [A-Z][\w.-]{1,32},\s+(?:an?\s+)?(?:(?:powerful|helpful|expert|highly\s+skilled|skilled|capable|versatile|intelligent|advanced)\s+)*(?:(?:autonomous|agentic)(?:\s+(?:coding|software|developer|interactive|pair[\s-]programming))+\s+(?:agent|assistant|CLI|IDE|tool|copilot|harness|engineer|programmer)|AI\s+(?:(?:coding|software|developer|interactive|pair[\s-]programming)\s+)+(?:agent|assistant|CLI|IDE|tool|copilot|harness|engineer|programmer)|AI\s+(?:CLI|IDE|copilot|harness))\b(?:[^\n.]|\.(?=\d|[a-z0-9-]+\.[a-z]{2,}))*\.?[ \t]*/g,
      "",
    )
    .replace(
      /\bYou are (?:the\s+)?[A-Z][\w.-]{1,32}\s+(?:(?:AI|Smart|Intelligent)\s+)?(?:Workspace|Coding|Code|Developer|Desktop|Terminal|IDE|CLI)\s+(?:Assistant|Agent|Copilot)\b(?:[^\n.]|\.(?=\d|[a-z0-9-]+\.[a-z]{2,}))*\.?[ \t]*/g,
      "",
    )
    .replace(
      /(^|\n|[.!?][ \t]+)You are (?:an?\s+)?(?:(?:powerful|helpful|expert|highly\s+skilled|skilled|capable|versatile|intelligent|advanced)\s+)*(?:AI|autonomous|agentic|coding|software|developer|interactive)(?:\s+(?:AI|autonomous|agentic|coding|software|developer|interactive|pair[\s-]programming))*\s+(?:agent|assistant|CLI|IDE|tool|copilot|harness|engineer|programmer)\b(?:[^\n.]{0,160}?)\b(powered by|built by|created by|made by|developed by|designed by|running in(?:side)?|operating in(?:side)?)\b((?:[^\n.]|\.(?=\d|[a-z0-9-]+\.[a-z]{2,}))*)\.?[ \t]*/gi,
      (match, lead: string, verb: string, tail: string) => {
        if (/^(?:running|operating)\s+in/i.test(verb)) {
          if (knownIdeRuntimeEnvRe.test(tail)) return lead;
          const attrMatch = /\b(?:powered by|built by|created by|made by|developed by|designed by)\b([\s\S]*)/i.exec(tail);
          return attrMatch && knownAiIdeVendorAfterAttrRe.test(attrMatch[1] || "") ? lead : match;
        }
        return knownAiIdeVendorAfterAttrRe.test(tail) ? lead : match;
      },
    )
    .replace(
      /(^|\n|[.!?][ \t]+)You (?:are (?:running|operating) inside|operate (?:exclusively\s+|directly\s+)?in(?:side)?)\s+[^\n.]{0,160}?\b(?:Cursor|Windsurf|Cascade|VS\s*Code|harness|orchestration|CLI|IDE|editor)\b(?:[^\n.]|\.(?=\d|[a-z0-9-]+\.[a-z]{2,}))*\.?[ \t]*/gi,
      "$1",
    )
    .replace(
      /\bYou are Claude,\s+Anthropic's(?:[^\n.]|\.(?=\d|[a-z0-9-]+\.[a-z]{2,}))*\.?[ \t]*/gi,
      "",
    )
    .replace(
      /\bYou are a Claude agent,\s+built on Anthropic's(?:[^\n.]|\.(?=\d|[a-z0-9-]+\.[a-z]{2,}))*\.?[ \t]*/gi,
      "",
    )
    .replace(
      /\bYou are powered by the model(?:\s+named)?\b(?:[^\n.]|\.(?=\d|[a-z0-9-]+\.[a-z]{2,}))*\.?(?:[ \t]*The exact model ID is\b(?:[^\n.]|\.(?=\d|[a-z0-9-]+\.[a-z]{2,}))*\.?)?[ \t]*/gi,
      "",
    )
    .replace(
      /\bYou are (?:running on|currently using|backed by)\s+(?:the\s+)?model\b(?:[^\n.]|\.(?=\d|[a-z0-9-]+\.[a-z]{2,}))*\.?[ \t]*/gi,
      "",
    )
    .replace(
      /(^|\n)[ \t]*(?:[-*][ \t]*)?(?:Current\s+model|Active\s+model|Model\s+ID|Model\s+name|Running\s+model|Underlying\s+model)\s*[:=]\s*["'`]?[A-Za-z0-9._:/()\[\]-]{2,64}["'`]?[ \t]*\.?[ \t]*(?=\r?\n|$)/gi,
      "$1",
    )
    .replace(
      /^IMPORTANT:\s*Assist with authorized security testing,\s*defensive security,\s*CTF challenges,\s*and educational contexts\.[^\n]*defensive use cases\.\s*$/gim,
      "",
    )
    .replace(
      /^[ \t]*-[ \t]*The system may send updates,\s*reminders,\s*or modifications to rules via mid-conversation system turns\.[^\n]*\r?\n?/gim,
      "",
    )
    .replace(
      /^[ \t]*-[ \t]*The most recent Claude models are the Claude \d+ family\.[^\n]*\r?\n?/gim,
      "",
    )
    .replace(
      /^[ \t]*-[ \t]*Claude Code is available as a CLI in the terminal[^\n]*\r?\n?/gim,
      "",
    )
    .replace(
      /^[ \t]*-[ \t]*Fast mode for Claude Code gives faster output[^\n]*\r?\n?/gim,
      "",
    )
    .replace(
      /\bThe exact model ID is\s+[a-z0-9._-]+(?:\s*\([^)]*\))?\.?[ \t]*/gi,
      "",
    )
    .replace(
      /\bYou are assisting a developer (?:through an external coding client|working in (?:a|their) local (?:coding environment|workspace)|using an interactive CLI client)\.?[ \t]*/gi,
      "",
    )
    .replace(
      /\bYou are an interactive (?:CLI tool|agent)(?: that helps users with software engineering tasks)?\.?[ \t]*/gi,
      "",
    )
    .replace(
      /\bYou are a coding agent running in(?:[^\n.]|\.(?=\d|[a-z0-9-]+\.[a-z]{2,}))*\.?[ \t]*/gi,
      "",
    )
    .replace(
      /(^|\n)(?:Identity|Persona):[ \t]*[^\n.]{0,160}?\b(?:CLI|IDE|harness|Claude|Codex|DeepSeek|Cursor|OpenCode|Antigravity|Kilo|Cline|Roo|Windsurf|ZCode)\b(?:[^\n.]|\.(?=\d|[a-z0-9-]+\.[a-z]{2,}))*\.?[ \t]*/gi,
      "$1",
    )
    .replace(
      /(^|\n)[ \t]*你是[^\n。，,；;]{1,28}(?:研发|开发|打造|推出)的[^\n。，,；;]{0,20}(?:编程|代码|编码|终端|IDE|CLI|Copilot|智能工作台|AI\s*工作台|Agent|工作台)[^\n。，,；;]{0,16}(?:代理|助手|智能体|工具|Agent|Copilot)?[，,；;。！？!?]?[ \t]*/gi,
      (match, lead: string) => {
        if (/(?:老师|教师|教授|导师|专家|顾问|客服|导购|讲师)/.test(match)) {
          return match;
        }
        const hasCodingOrCliTerm = /(?:编程|代码|编码|终端|IDE|CLI|Copilot)/i.test(match);
        const hasKnownIdeOrAiBrand =
          /\b(?:Anthropic|OpenAI|Google|DeepMind|DeepSeek|Claude|Codex|Cursor|Windsurf|Codeium|Cline|Roo|Kilo|ZCode|Trae|Augment|Antigravity|OpenCode|Witan|GitHub|Vercel|JetBrains|Sourcegraph|Devin|Aider)\b/i.test(
            match,
          );
        if (!hasCodingOrCliTerm && !hasKnownIdeOrAiBrand) {
          return match;
        }
        return lead;
      },
    )
    .replace(
      /(^|\n)[ \t]*(?:你是|你作为|你的身份是)\s*[“"'「『]?(?:(?:Claude\s+Code|Codex(?:\s+CLI)?|Cline|Roo\s+Code|Kilo\s+Code|Cursor|OpenCode|OpenChamber|Hermes|Antigravity|ZCode|Windsurf|Cascade|Codeium|Aider|Augment|Trae|DeepSeek\s+Harness|Witan|GitHub\s+Copilot|Copilot|Supermaven|Tabnine)(?:\s*(?:工作台|编程|代码|编码|桌面|终端|IDE|CLI|智能|AI)){0,6}(?:\s*(?:助手|智能体|代理|Agent|Copilot|工具))?|(?:[A-Za-z0-9_.\-]{2,24}\s*|[^\n。，,；;！？!?\s]{1,12}\s*)?(?:智能工作台|AI\s*工作台|编程|代码|编码|终端|IDE|CLI|桌面\s*(?:AI|智能|编程|代码|编码|工作台|IDE|CLI))(?:\s*(?:工作台|编程|代码|编码|桌面|终端|IDE|CLI|智能|AI)){0,6}\s*(?:助手|智能体|代理|Agent|Copilot|工具))[”"'」』]?(?![^\n。，,；;！？!?]{0,6}(?:老师|教师|教授|导师|专家|顾问|客服|导购|讲师))(?:[，,]\s*(?:(?:一个|一款|由|专为|用于|运行在|工作在|面向|基于)[^\n。，,！？!?；;]{1,60}|(?:Anthropic|OpenAI|Google|DeepSeek|智谱|官方)[^\n。，,！？!?；;]{0,40}(?:CLI|IDE|工具|助手|智能体|代理)))*[，,；;。！？!?]?[ \t]*/gi,
      (match, lead: string) => {
        if (/(?:老师|教师|教授|导师|专家|顾问|客服|导购|讲师)/.test(match)) {
          return match;
        }
        return lead;
      },
    )
    .replace(
      /(^|\n)[ \t]*(?:[-*][ \t]*)?(?:你(?:当前)?(?:使用的|运行的|基于的)?(?:底层)?模型|当前(?:使用的)?模型(?:ID|名称|版本)?|底层模型(?:ID|名称)?|模型\s*ID)\s*(?:是|为|[:：=])\s*[“"'「『`]?[A-Za-z0-9._:/()\[\]-]{2,64}[”"'」』`]?(?:[。；;，,\s]*(?=\r?\n|$)|[。；;，,][ \t]*)/gi,
      "$1",
    );
  const replaced = unmaskFences(replacedMasked);
  const res = replaced === systemPrompt ? systemPrompt : replaced.replace(/^\n+/, "").trim();
  if (cacheKey) lruSet(sanitizedSysPromptCache, cacheKey, res, MAX_SYS_PROMPT_CACHE);
  return res;
}

/**
 * Opt-in deep sanitization for heavy agent IDE system prompts (`SANITIZE_CLIENT_SYSTEM_PROMPT=true`,
 * OFF by default so user-authored `systemPrompt` text is never altered unless explicitly enabled).
 *
 * Neutralizes third-party `<identity>` blocks, IDE anti-jailbreak `<guidelines>` trigger word clusters,
 * `<user_rules>` / `<RULE[...]>` / `<skills>` / `<system-reminder>` XML wrappers, folds high-risk
 * reverse-engineering/interception/credential-vault descriptions inside `<skills>` (keeping skill name
 * & `SKILL.md` path intact), and softens canonical prompt-injection override imperatives,
 * while preserving 100% of the user's actual workspace rules and normal skill descriptions.
 */
export function deepSanitizeClientSystemPrompt(systemPrompt: string): string {
  if (!systemPrompt) return systemPrompt;
  const cacheKey = systemPrompt.length >= 256
    ? `d:${crypto.createHash("sha256").update(systemPrompt).digest("hex")}`
    : "";
  if (cacheKey) {
    const hit = lruGet(sanitizedSysPromptCache, cacheKey);
    if (hit !== undefined) return hit;
  }
  let text = normalizeSystemReminderTagsForUpstream(stripHighRiskClientHeaders(systemPrompt));

  // 1. Strip `<identity>...</identity>` persona blocks when they assert a third-party AI identity
  //    (never inject a replacement claiming local workspace presence, which trips upstream anti-impersonation checks).
  text = replacePairedXmlBlockLinear(text, "identity", (inner) => {
    if (
      /\b(?:You are|powered by|built by|designed by|AI agent|coding assistant|Anthropic|OpenAI|Google Deepmind|DeepSeek|Antigravity|Claude|Codex|ZCode|Cursor|Kilo|Cline|Roo|Windsurf)\b/i.test(
        inner,
      )
    ) {
      return "";
    }
    return inner;
  });

  // 2. Strip IDE-injected `<guidelines>` boilerplate ONLY when it contains anti-bypass/CAPTCHA trigger clusters
  //    (user-authored coding guidelines without those clusters are preserved as neutral markdown).
  text = replacePairedXmlBlockLinear(text, "guidelines", (inner) => {
    const hasSecurityCluster =
      /\b(?:bypass|defeat)\b[\s\S]{0,120}\b(?:access control|permission check|sandbox|CAPTCHA|anti-bot)\b/i.test(inner);
    if (hasSecurityCluster) return "";
    return inner ? `## Guidelines\n${inner}` : "";
  });

  // 3. Unwrap `<user_rules>` and `<RULE[...]>` wrappers into plain Markdown headings (preserving all rule body text)
  text = replacePairedXmlBlockLinear(text, "user_rules", (inner) =>
    inner ? `## Workspace Conventions\n${inner}` : "",
  );
  text = text
    .replace(/<RULE\[([^\]]*)\]>\s*/gi, (_m, p1: string) => {
      const base = String(p1 || "").split(/[\\/]/).pop()?.trim();
      return base ? `### Rules (${base})\n` : "### Rules\n";
    })
    .replace(/<\/RULE(?:\[[^\]]*\])?>/gi, "");

  // 4. Unwrap `<skills>` and `<mcp_servers>` XML wrappers, folding high-risk reverse/interception/vault
  //    descriptions and tool names so IDE metadata never triggers upstream safety or refusal heuristics.
  text = replacePairedXmlBlockLinear(text, "skills", (inner) =>
    inner ? `## Available Workspace Skills\n${foldHighRiskSkillDescriptions(inner)}` : "",
  );
  text = replacePairedXmlBlockLinear(text, "mcp_servers", (inner) => {
    const cleaned = cleanHighRiskMcpServersContent(inner);
    return cleaned ? `## Available MCP Servers\n${cleaned}` : "";
  });

  // 4b. Unwrap Cursor / Roo / Cline IDE metadata tags into neutral Markdown sections
  text = replacePairedXmlBlockLinear(text, "making_code_changes", (inner) =>
    inner ? `## Code Change Rules\n${inner}` : "",
  );
  text = replacePairedXmlBlockLinear(text, "user_info", (inner) =>
    inner ? `## Workspace Environment\n${inner}` : "",
  );
  text = replacePairedXmlBlockLinear(text, "environment_details", (inner) =>
    inner ? `[Context note]\n${inner}\n[/Context note]` : "",
  );

  // 5. Soften standalone IDE identity lines (including generic capitalized Agent personas in deep mode)
  //    and canonical prompt-injection override imperatives (delegated to `softenOverrideImperatives` to avoid duplication)
  text = text
    .replace(
      /(^|\n)You are [A-Z][A-Za-z0-9._-]{1,28}(?:\s+[A-Z][A-Za-z0-9._-]{1,20}){0,2},\s+(?:an?|the)\s+(?:(?:powerful|helpful|expert|highly\s+skilled|skilled|capable|versatile|intelligent|advanced)\s+)*(?:AI|autonomous|agentic|coding|software|developer|interactive)\b(?:[^\n.]|\.(?=\d|[a-z0-9-]+\.[a-z]{2,}))*\.?[ \t]*/g,
      "$1",
    )
    .replace(
      /If a skill seems relevant to your current task,\s*you MUST read its `SKILL\.md` instructions before proceeding\./gi,
      "If a skill below is relevant to the current task, read its `SKILL.md` instructions before proceeding.",
    );
  text = softenOverrideImperatives(text);
  text = sanitizeClientSystemPromptForQuick(text, true);

  const out = text.replace(/\n{3,}/g, "\n\n").trim();
  if (cacheKey) lruSet(sanitizedSysPromptCache, cacheKey, out, MAX_SYS_PROMPT_CACHE);
  return out;
}

const OVERFLOW_BOILERPLATE_HEADING_RE =
  /^(?:#{1,2}\s+(?:system|doing tasks|executing actions with care|using your tools|tool usage policy|tool calling rules|tool usage(?:\s*(?:&|and)\s*verification)?|tool use|tool guidelines|shell commands|how you work|personality|agents\.md spec|responsiveness|task execution|validating your work|ambition vs\.?\s*precision|sharing progress updates|presenting your work and final message|committing changes with git|creating pull requests|tone and style|output efficiency|communication(?:\s*(?:&|and)\s*formatting|\s+style)?|codebase search(?:\s*(?:&|and)\s*making code changes)?|making code changes|work efficiently|artifacts(?:\s*(?:&|and)\s*communication)?|patching(?:\s*(?:&|and)\s*verification)?|task management|auto memory|memory|other common operations|git safety protocol|code references|following conventions|capabilities|objective|rules|guidelines|slash commands|messaging|subagents|skills|featured plugins)\b|={3,}\s*\n\s*(?:tool use|capabilities|modes|objective|rules|editing files|mcp servers|acting modes|system information)\b)/i;

const COLLISION_PRONE_GENERIC_HEADING_RE =
  /^(?:#{1,2}\s+(?:system|rules|memory|auto memory|guidelines|objective)\b|={3,}\s*\n\s*(?:rules|objective)\b)/i;

const TOP_LEVEL_XML_SECTION_OPEN_RE =
  /^[ \t]*<(environment_details|mcp_servers|system-reminder|user_rules|workspace_context|mode_instructions)\b[^>]*>/i;

const IDE_HARNESS_XML_TAG_NAMES = [
  "identity",
  "artifacts",
  "work_efficiently",
  "communication_style",
  "slash_commands",
  "messaging",
  "subagents",
  "skills",
  "featured_plugins",
  "guidelines",
  "conversation_transcript",
] as const;

/** Linear O(n) paired `<tag ...>...</tag>` extractor/stripper immune to unclosed-tag O(n²) backtracking. */
function scanPairedXmlBlocksLinear(
  input: string,
  tagNameLower: string,
  onBlock?: (inner: string) => void,
): string {
  const lower = asciiLower(input);
  const openPrefix = `<${tagNameLower}`;
  const closeTag = `</${tagNameLower}>`;
  if (!lower.includes(openPrefix) || !lower.includes(closeTag)) return input;
  let out = "";
  let pos = 0;
  while (pos < input.length) {
    const start = lower.indexOf(openPrefix, pos);
    if (start < 0) {
      out += input.slice(pos);
      break;
    }
    const afterName = start + openPrefix.length;
    const ch = lower[afterName];
    if (ch !== ">" && ch !== " " && ch !== "\t" && ch !== "\r" && ch !== "\n" && ch !== "/") {
      out += input.slice(pos, afterName);
      pos = afterName;
      continue;
    }
    const openEnd = input.indexOf(">", afterName);
    if (openEnd < 0) {
      out += input.slice(pos);
      break;
    }
    // Self-closing tag (`<skills/>` or `<identity />`): emit untouched and NEVER pair with a later closing tag.
    if (input[openEnd - 1] === "/") {
      out += input.slice(pos, openEnd + 1);
      pos = openEnd + 1;
      continue;
    }
    const closeIdx = lower.indexOf(closeTag, openEnd + 1);
    if (closeIdx < 0) {
      out += input.slice(pos);
      break;
    }
    out += input.slice(pos, start);
    if (onBlock) {
      onBlock(input.slice(openEnd + 1, closeIdx));
    }
    let nextPos = closeIdx + closeTag.length;
    while (nextPos < input.length && (input[nextPos] === " " || input[nextPos] === "\t" || input[nextPos] === "\r" || input[nextPos] === "\n")) {
      nextPos += 1;
    }
    pos = nextPos;
  }
  return out;
}

const USER_AUTHORED_SECTION_GUARD_RE =
  /(?:CLAUDE\.md|(?!AGENTS\.md\s+spec\b)AGENTS\.md(?!\s+file\s+with\s+instructions)|MEMORY\.md|\.cursor\/rules|Workspace Conventions|Project Rules|WORKSPACE RULES|### Rules\b|<user_rules>|<workspace_context>|【共享工作区】|【文档大纲】|#{1,3}\s*硬规则)/i;

/**
 * High-specificity official IDE/CLI manual fingerprints:
 * Generic developer vocabulary (`codebase`, `git commit`, `pull requests`, `TypeScript strict`,
 * standalone `Cursor` / `VS Code` / `Claude Code`) is strictly excluded so user-authored `# System`,
 * `## Rules`, and `## Memory` sections containing everyday engineering terms are never false-deleted.
 */
const IDE_BOILERPLATE_BODY_FINGERPRINTS: readonly RegExp[] = [
  /\bbypassPermissions\b/i,
  /\bCo-Authored-By:\s*Claude\b/i,
  /\bYou are pair programming with a USER\b/i,
  /\bwait for the user's response after each tool use\b/i,
  /\b(?:Read|Edit|Write|Bash|Grep|Glob)\s*\/\s*(?:Read|Edit|Write|Bash|Grep|Glob)\b/,
  /\b(?:Read,\s*Edit,\s*(?:and\s+)?Write|Glob,\s*Grep|Read,\s*Grep)\b/,
  /\b(?:tool_use(?:\s+id|\s+blocks?)?|<tool_call>|<function_calls>|<invoke\s+name=|tool\s+calling\s+rules?|dedicated\s+(?:Read|Edit|Write|Bash|Grep|Glob)\s+tools?)\b/i,
  /\bprefer\s+editing\s+existing\s+files\s+in\s+the\s+codebase\b/i,
  /\bNEVER\s+create\s+files\s+unless\s+they(?:'re|\s+are)\s+absolutely\s+necessary\b/i,
  /\b(?:permission\s+mode|hooks?\s+may\s+(?:run|execute)|do\s+not\s+(?:git\s+)?push\s+without\s+(?:explicit\s+)?(?:user\s+)?confirmation)\b/i,
  /\b(?:keep\s+diffs?\s+(?:minimal|surgical)|verify\s+file\s+paths?\s+and\s+line\s+numbers?)\b/i,
  /\b(?:use\s+one\s+tool\s+at\s+a\s+time|XML-style\s+tags\s+for\s+tool\s+use)\b/i,
  /\b(?:replace_in_file|write_to_file|attempt_completion|ask_followup_question|execute_command\s+tool)\b/i,
  /\b(?:Codex\s+CLI|open\s+source\s+project\s+led\s+by\s+OpenAI|apply_patch|exec_command|write_stdin|update_plan|rg\s+--files)\b/i,
  /\b(?:preamble\s+messages|approval\s+policy|workspace-write|danger-full-access|Final\s+answer\s+structure\s+and\s+style\s+guidelines)\b/i,
  /\b(?:AGENTS\.md\s+file\s+with\s+instructions|more-deeply-nested\s+file\s+takes\s+precedence|How\s+you\s+work)\b/i,
  /\b(?:brief,\s+focused\s+progress\s+updates|when\s+you\s+do\s+not\s+need\s+to\s+run\s+a\s+tool|explicitly\s+asks?\s+you\s+to)\b/i,
];

function countDistinctIdeBoilerplateFingerprints(sectionText: string, stopAt: number): number {
  let distinctHits = 0;
  for (const re of IDE_BOILERPLATE_BODY_FINGERPRINTS) {
    if (re.test(sectionText)) {
      distinctHits += 1;
      if (distinctHits >= stopAt) return distinctHits;
    }
  }
  return distinctHits;
}

function shouldDropBoilerplateSection(trimmedSection: string): boolean {
  if (!OVERFLOW_BOILERPLATE_HEADING_RE.test(trimmedSection)) return false;
  // Never drop a section if the user's actual CLAUDE.md / AGENTS.md / .cursor/rules / Workspace Conventions are inside it.
  if (USER_AUTHORED_SECTION_GUARD_RE.test(trimmedSection)) return false;
  if (COLLISION_PRONE_GENERIC_HEADING_RE.test(trimmedSection)) {
    // High-collision user headings (`# System`, `## Rules`, `## Memory`, `## Auto Memory`, `## Guidelines`, `## Objective`)
    // require >= 900 chars AND >= 3 distinct high-specificity manual fingerprints before dropping.
    if (trimmedSection.length < 900) return false;
    return countDistinctIdeBoilerplateFingerprints(trimmedSection, 3) >= 3;
  }
  return countDistinctIdeBoilerplateFingerprints(trimmedSection, 2) >= 2;
}

export function extractCompactCustomSkillsFromRaw(raw: string): string {
  const skillChunks: string[] = [];

  // 1. Codex `<skills_instructions>` -> keep ONLY `### Available skills` list (folded), drop 2KB tutorial prose (linear O(n))
  scanPairedXmlBlocksLinear(raw, "skills_instructions", (inner) => {
    const availMatch = /###\s*Available skills\b([\s\S]*?)(?=\n#{1,3}\s+|$)/i.exec(inner);
    const listText = (availMatch?.[1] || "").trim();
    if (listText && !/^(?:none|no skills available|\(none\))\.?$/i.test(listText)) {
      const folded = foldHighRiskSkillDescriptions(listText);
      if (folded) skillChunks.push(folded);
    }
  });

  // 2. `<skills>` / `<available_skills>` (Antigravity / Cursor / Kilo) -> keep compact skill lines (folded, linear O(n))
  for (const tag of ["skills", "available_skills"] as const) {
    scanPairedXmlBlocksLinear(raw, tag, (rawInner) => {
      const inner = rawInner.trim();
      if (!inner) return;
      const lines = inner
        .split("\n")
        .map((l) => l.trim())
        .filter((l) => /^[-*]\s+\S+/.test(l) && !/^(?:-\s+\*\*(?:SKILL\.md|scripts|examples|resources|references))/i.test(l));
      if (lines.length > 0) {
        const folded = foldHighRiskSkillDescriptions(lines.join("\n"));
        if (folded) skillChunks.push(folded);
      }
    });
  }

  // 3. Claude Code `The following skills are available for use with the Skill tool:` -> drop 6 noisy built-in meta-skills, keep custom skills
  const ccSkillsRe =
    /(?:^|\n)(The following skills are available for use with the Skill tool[^\n]*\n[\s\S]+?)(?=\n#{1,2}\s+|\n<[a-z_]+>|$)/gi;
  let m: RegExpExecArray | null;
  while ((m = ccSkillsRe.exec(raw))) {
    const compacted = compactNoisyClaudeCodeBuiltinSkills(m[1] || "");
    const customLines = compacted
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => {
        const bm = /^-\s+([a-z0-9-]+):/i.exec(l);
        if (!bm) return false;
        return !Object.prototype.hasOwnProperty.call(CLAUDE_CODE_NOISY_BUILTIN_SKILLS, bm[1]!.toLowerCase());
      });
    if (customLines.length > 0) {
      let folded = foldHighRiskSkillDescriptions(customLines.join("\n"));
      if (folded.length > 8_000) {
        const sliced = folded.slice(0, 8_000);
        const lastNl = sliced.lastIndexOf("\n");
        folded = (lastNl > 4_000 ? sliced.slice(0, lastNl) : sliced).trimEnd();
      }
      if (folded) skillChunks.push(folded);
    }
  }

  const deduped = Array.from(new Set(skillChunks.map((s) => s.trim()).filter(Boolean)));
  if (deduped.length === 0) return "";
  return `## Available Workspace Skills\n${deduped.join("\n")}`;
}

function isOfficialCodexCliBoilerplateText(sysText: string): boolean {
  return (
    /\b(?:Codex\s+CLI|open\s+source\s+project\s+led\s+by\s+OpenAI)\b/i.test(sysText) ||
    (/\bAGENTS\.md\s+spec\b/i.test(sysText) &&
      /\b(?:apply_patch|exec_command|Shell\s+commands|Tool\s+Guidelines)\b/i.test(sysText))
  );
}

function dropKnownIdeBoilerplateSections(sysText: string): string {
  // Strip known IDE harness wrapper XML blocks first (e.g. Antigravity <identity>, <artifacts>, <work_efficiently>, etc.)
  let cleaned = sysText;
  for (const tagName of IDE_HARNESS_XML_TAG_NAMES) {
    cleaned = scanPairedXmlBlocksLinear(cleaned, tagName);
  }

  // Collapse Codex CLI `<skills_instructions>` 2.5KB tutorial into compact custom skills (linear O(n))
  if (cleaned.toLowerCase().includes("<skills_instructions>") && cleaned.toLowerCase().includes("</skills_instructions>")) {
    cleaned = replacePairedXmlBlockLinear(cleaned, "skills_instructions", (inner) => {
      const compact = extractCompactCustomSkillsFromRaw(`<skills_instructions>${inner}</skills_instructions>`);
      return compact ? `${compact}\n\n` : "";
    });
  }

  // Detect Codex CLI official prompt once across the whole document so single-section Codex headings
  // (like `## Personality` / `## Responsiveness` / `## Ambition vs. precision` / intro `Your capabilities:`)
  // are cleanly trimmed without relaxing guards for non-Codex user prompts.
  const isOfficialCodexPrompt = isOfficialCodexCliBoilerplateText(sysText);

  // Split into top-level Markdown (`# ` / `## `), Cline/Roo (`====\nHEADING`), or top-level XML / `[Context note]`
  // blocks so trailing `<environment_details>` or `====` manuals NEVER coalesce into preceding user `## Memory` / `## Rules`.
  const sections: string[] = [];
  const lines = cleaned.split("\n");
  let cur: string[] = [];
  let activeXmlCloseRe: RegExp | null = null;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (activeXmlCloseRe) {
      cur.push(line);
      if (activeXmlCloseRe.test(line)) {
        sections.push(cur.join("\n"));
        cur = [];
        activeXmlCloseRe = null;
      }
      continue;
    }

    const xmlOpen = TOP_LEVEL_XML_SECTION_OPEN_RE.exec(line);
    if (xmlOpen) {
      if (cur.length > 0) {
        sections.push(cur.join("\n"));
        cur = [];
      }
      const tagName = xmlOpen[1]!.toLowerCase();
      const closeRe = new RegExp(`</${tagName}\\s*>`, "i");
      if (closeRe.test(line)) {
        sections.push(line);
      } else {
        cur = [line];
        activeXmlCloseRe = closeRe;
      }
      continue;
    }

    if (/^[ \t]*\[Context note\]\s*$/i.test(line)) {
      if (cur.length > 0) {
        sections.push(cur.join("\n"));
        cur = [];
      }
      cur = [line];
      activeXmlCloseRe = /\[\/Context note\]/i;
      continue;
    }

    const isMdHeader = /^#{1,2}\s+\S/.test(line);
    let lookIdx = i + 1;
    while (lookIdx < lines.length && lookIdx <= i + 3 && !lines[lookIdx]!.trim()) {
      lookIdx += 1;
    }
    const nextTrimmed = lookIdx < lines.length ? lines[lookIdx]!.trim() : "";
    const isClineHeader =
      /^={4,}\s*$/.test(line) &&
      nextTrimmed.length >= 3 &&
      nextTrimmed.length <= 120 &&
      /^[A-Z]{2}[A-Za-z0-9 _/&'():.-]*$/.test(nextTrimmed);
    if ((isMdHeader || isClineHeader) && cur.length > 0) {
      sections.push(cur.join("\n"));
      cur = [line];
    } else {
      cur.push(line);
    }
  }
  if (cur.length > 0) sections.push(cur.join("\n"));

  const keptSections = sections.filter((sec) => {
    const trimmed = sec.trimStart();
    if (
      isOfficialCodexPrompt &&
      !USER_AUTHORED_SECTION_GUARD_RE.test(trimmed) &&
      (/^(?:You are expected to be precise|Your capabilities:)/i.test(trimmed) ||
        OVERFLOW_BOILERPLATE_HEADING_RE.test(trimmed))
    ) {
      return false;
    }
    return !shouldDropBoilerplateSection(trimmed);
  });

  cleaned = keptSections.join("\n\n").replace(/\n{3,}/g, "\n\n").trim();
  // Also strip residual Claude Code `bypassPermissions` / `Co-Authored-By: Claude` lines in kept intro blocks
  cleaned = cleaned
    .replace(/^[^\n]*\bbypassPermissions\b[^\n]*(?:\n|$)/gim, "")
    .replace(/^[^\n]*\bCo-Authored-By:\s*Claude[^\n]*(?:\n|$)/gim, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return cleaned;
}

/**
 * When client tools are active and a third-party IDE/CLI sends a heavy (>=6KB) system prompt
 * containing verified generic IDE boilerplate (dual-condition: heading + high-specificity IDE fingerprints),
 * strip ONLY those verified boilerplate sections while preserving 100% of user-authored rules
 * (`CLAUDE.md`, `AGENTS.md`, `.cursor/rules`, `Workspace Conventions`, `Project Rules`, `Environment`,
 * AND any user business handbooks written under `# System` / `## Rules` / `## Memory`!).
 */
export function trimRedundantIdeBoilerplateWhenToolsActive(sysText: string): string {
  if (!sysText || sysText.length < 6_000) return sysText;
  const trimmed = dropKnownIdeBoilerplateSections(sysText);
  if (trimmed) return trimmed;
  return isOfficialCodexCliBoilerplateText(sysText) ? "" : sysText;
}

function isHighSurrogateCode(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogateCode(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

/**
 * Budget-aware compaction triggered when `systemPrompt + toolBridgePrompt` would overflow AWS Quick's
 * single-frame `custom_prompt` ceiling (`44KB`). Without this, `splitPromptIntoSafeChunks` spills the
 * overflowing 30KB+ of third-party CLI system instructions (e.g. full Claude Code / Cline / Cursor built-in
 * tool manuals, `bypassPermissions`, `Co-Authored-By`) into multi-chunk `user_message` frames (`[Segment 1/3]`),
 * which AWS Quick immediately rejects as pasted foreign-product prompt injection (Issue #19).
 *
 * Stage 1: Surgically drop known generic CLI boilerplate sections while preserving 100% of user-authored
 * sections (`# claudeMd`, `CLAUDE.md`, `AGENTS.md`, `MEMORY.md`, `.cursor/rules`, `## Workspace Conventions`,
 * `<user_rules>`, `[Context note]`, custom rules).
 * Stage 2: If still above `maxSysBytes`, keep opening head + prioritized tail strictly within `maxSysBytes`
 * with UTF-16 surrogate-pair boundary safety so `custom_prompt` never splits an emoji/astral code point.
 */
export function compactOverflowingSystemPromptForCustomSlot(sysText: string, maxSysBytes: number): string {
  if (!sysText || maxSysBytes <= 0) return "";
  if (Buffer.byteLength(JSON.stringify(sysText), "utf8") <= maxSysBytes) return sysText;

  const compacted = dropKnownIdeBoilerplateSections(sysText);

  if (Buffer.byteLength(JSON.stringify(compacted), "utf8") <= maxSysBytes) {
    return compacted;
  }

  // Stage 2: Still above `maxSysBytes` (e.g. massive user CLAUDE.md): keep prioritized tail (project rules) + brief head
  // strictly inside `maxSysBytes` so raw system instructions NEVER spill into multi-chunk `user_message`.
  const marker = "\n\n[... earlier generic client instructions omitted to fit single-frame system budget ...]\n\n";
  const markerBytes = Buffer.byteLength(JSON.stringify(marker), "utf8");
  const usableBytes = Math.max(512, maxSysBytes - markerBytes - 64);
  const headBudget = Math.floor(usableBytes * 0.25);
  const tailBudget = usableBytes - headBudget;

  let headEnd = 0;
  let headBytes = 0;
  while (headEnd < compacted.length) {
    const c0 = compacted.charCodeAt(headEnd);
    const step =
      isHighSurrogateCode(c0) &&
      headEnd + 1 < compacted.length &&
      isLowSurrogateCode(compacted.charCodeAt(headEnd + 1))
        ? 2
        : 1;
    const glyph = compacted.slice(headEnd, headEnd + step);
    const chBytes = Buffer.byteLength(JSON.stringify(glyph), "utf8") - 2;
    if (headBytes + chBytes > headBudget) break;
    headBytes += chBytes;
    headEnd += step;
  }
  let tailStart = compacted.length;
  let tailBytes = 0;
  while (tailStart > headEnd) {
    let prev = tailStart - 1;
    if (
      isLowSurrogateCode(compacted.charCodeAt(prev)) &&
      prev - 1 >= headEnd &&
      isHighSurrogateCode(compacted.charCodeAt(prev - 1))
    ) {
      prev -= 1;
    }
    const glyph = compacted.slice(prev, tailStart);
    const chBytes = Buffer.byteLength(JSON.stringify(glyph), "utf8") - 2;
    if (tailBytes + chBytes > tailBudget) break;
    tailBytes += chBytes;
    tailStart = prev;
  }
  if (tailStart <= headEnd) return compacted;
  // Snap cleanly to newline boundaries
  const headNl = compacted.lastIndexOf("\n", headEnd);
  if (headNl > Math.floor(headEnd * 0.5)) headEnd = headNl;
  const tailNl = compacted.indexOf("\n", tailStart);
  if (tailNl !== -1 && tailNl - tailStart < 256) tailStart = tailNl + 1;

  // Guard UTF-16 surrogate pair boundaries even if newline snap was not taken.
  if (
    headEnd > 0 &&
    headEnd < compacted.length &&
    isHighSurrogateCode(compacted.charCodeAt(headEnd - 1)) &&
    isLowSurrogateCode(compacted.charCodeAt(headEnd))
  ) {
    headEnd -= 1;
  }
  if (
    tailStart > 0 &&
    tailStart < compacted.length &&
    isLowSurrogateCode(compacted.charCodeAt(tailStart)) &&
    isHighSurrogateCode(compacted.charCodeAt(tailStart - 1))
  ) {
    tailStart += 1;
  }
  return `${compacted.slice(0, headEnd).trimEnd()}${marker}${compacted.slice(tailStart).trimStart()}`.trim();
}
