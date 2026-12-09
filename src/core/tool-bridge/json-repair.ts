import { logToolCallParseFailure } from "./parse-failure-log.js";
import crypto from "node:crypto";
import { defaultToolCallNormalizer } from "../tool-call-normalizer.js";
import type { NormalizedToolCall } from "../types.js";
import {
  type FenceState,
  isInsideOpenFence,
  TOOL_CALL_CLOSE,
  TOOL_CALL_OPEN,
  updateFenceStateForSegment,
} from "./shared.js";

const MAX_JSON_KEY_SCAN_CHARS = 8_192;
const STREAM_JSON_KEY_HOLD_CAP = 1_536;
const POST_JSON_CLOSE_XML_PREFIXES = [
  "</tool_call>",
  "<tool_call>",
  "</parameter>",
  "</invoke>",
  "</antml:parameter>",
  "</antml:invoke>",
  "<invoke",
  "<antml:invoke",
  "</function_calls>",
  "</antml:function_calls>",
] as const;

function checkPostCloseXmlBoundary(
  lookahead: string,
  pos: number,
  isEndOfStream: boolean,
): "close" | "escape" | "need_more" {
  const remLower = lookahead.slice(pos, pos + 28).toLowerCase();
  for (const tag of POST_JSON_CLOSE_XML_PREFIXES) {
    if (remLower.startsWith(tag)) return "close";
  }
  if (/^<\/(?:tool_call|(?:antml:)?(?:parameter|invoke|function_calls))\s*>/.test(remLower)) {
    return "close";
  }
  if (!isEndOfStream) {
    for (const tag of POST_JSON_CLOSE_XML_PREFIXES) {
      if (tag.startsWith(remLower)) return "need_more";
    }
  }
  return "escape";
}

function checkJsonValueStart(
  lookahead: string,
  startIdx: number,
  isEndOfStream: boolean,
): "close" | "escape" | "need_more" {
  let v = startIdx;
  while (v < lookahead.length && /\s/.test(lookahead[v]!)) v += 1;
  if (v >= lookahead.length) {
    return isEndOfStream ? "escape" : "need_more";
  }
  const c = lookahead[v]!;
  if (c === "\"" || c === "{" || c === "[" || c === "-" || (c >= "0" && c <= "9")) {
    return "close";
  }
  for (const kw of ["true", "false", "null"] as const) {
    if (c !== kw[0]) continue;
    const rem = lookahead.slice(v, v + kw.length + 1);
    if (rem.length < kw.length) {
      return kw.startsWith(rem) ? (isEndOfStream ? "escape" : "need_more") : "escape";
    }
    if (!rem.startsWith(kw)) return "escape";
    if (rem.length === kw.length) {
      return isEndOfStream ? "close" : "need_more";
    }
    return /[A-Za-z0-9_$]/.test(rem[kw.length]!) ? "escape" : "close";
  }
  return "escape";
}

function scanCandidateJsonKeyAndValue(
  lookahead: string,
  quoteIdx: number,
  isEndOfStream: boolean,
): "close" | "escape" | "need_more" {
  let m = quoteIdx + 1;
  let keyEsc = false;
  const limit = Math.min(lookahead.length, quoteIdx + MAX_JSON_KEY_SCAN_CHARS);
  while (m < limit) {
    const kc = lookahead[m]!;
    if (keyEsc) {
      keyEsc = false;
    } else if (kc === "\\") {
      keyEsc = true;
    } else if (kc === "\n" || kc === "\r") {
      return "escape";
    } else if (kc === "\"") {
      let n = m + 1;
      while (n < lookahead.length && /\s/.test(lookahead[n]!)) n += 1;
      if (n >= lookahead.length) {
        if (isEndOfStream) return "escape";
        return lookahead.length <= STREAM_JSON_KEY_HOLD_CAP ? "need_more" : "escape";
      }
      if (lookahead[n] !== ":") return "escape";
      return checkJsonValueStart(lookahead, n + 1, isEndOfStream);
    }
    m += 1;
  }
  if (m >= quoteIdx + MAX_JSON_KEY_SCAN_CHARS) return "escape";
  if (isEndOfStream) return "escape";
  return lookahead.length <= STREAM_JSON_KEY_HOLD_CAP ? "need_more" : "escape";
}

/**
 * Decide whether an unescaped `"` encountered inside a JSON string is a legitimate closing quote
 * or an unescaped inner double quote (e.g. Chinese prose `所谓"工作窃取", "协程调度": 核心原理`,
 * embedded unescaped JSON `{"content":"{"key": "val"}","file_path":"a.json"}`, or long >96-char keys).
 * Used identically by both the batch JSON repairer and real-time `StreamingToolCallFilter`.
 */
export function classifyJsonStringQuoteLookahead(
  lookahead: string,
  ctx: {
    expectingKey: boolean;
    topBracket: "{" | "[";
    bracketStack?: readonly ("{" | "[")[];
    hasOuterWrapperBrace?: boolean;
    isEndOfStream: boolean;
  },
): "close" | "escape" | "need_more" {
  let j = 0;
  while (j < lookahead.length && /\s/.test(lookahead[j]!)) j += 1;
  if (j >= lookahead.length) {
    return ctx.isEndOfStream ? "close" : "need_more";
  }
  const ch = lookahead[j]!;
  if (ctx.expectingKey) {
    return ch === ":" ? "close" : "escape";
  }

  if (ch === "}" || ch === "]") {
    const stack = ctx.bracketStack && ctx.bracketStack.length > 0 ? ctx.bracketStack : [ctx.topBracket];
    let stackIdx = stack.length - 1;
    if (ch === "]" && ctx.topBracket !== "[") {
      return "escape";
    }
    if (ch === "}" && ctx.topBracket !== "{") {
      // Malformed string array before `}`: either `]` was omitted (`{"items":["a","b"}`)
      // or `}` was emitted as a typo for `]` (`{"items":["a","b"}}` or `{"items":["a","b"},"next":"ok"}`).
      while (stackIdx >= 0 && stack[stackIdx] === "[") {
        stackIdx -= 1;
      }
      if (stackIdx < 0 || stack[stackIdx] !== "{") {
        return "escape";
      }
      let nextNonWs = j + 1;
      while (nextNonWs < lookahead.length && /\s/.test(lookahead[nextNonWs]!)) nextNonWs += 1;
      if (nextNonWs >= lookahead.length && !ctx.isEndOfStream) {
        return "need_more";
      }
      let openBracesInStack = 0;
      for (let si = 0; si <= stackIdx; si += 1) {
        if (stack[si] === "{") openBracesInStack += 1;
      }
      const maxExpectedBraces = openBracesInStack + (ctx.hasOuterWrapperBrace ? 1 : 0);
      let consecutiveBraces = 1;
      let scanB = nextNonWs;
      while (scanB < lookahead.length && lookahead[scanB] === "}") {
        consecutiveBraces += 1;
        scanB += 1;
        while (scanB < lookahead.length && /\s/.test(lookahead[scanB]!)) scanB += 1;
      }
      if (scanB >= lookahead.length && !ctx.isEndOfStream && consecutiveBraces <= maxExpectedBraces) {
        return "need_more";
      }
      const hasCommaAhead = nextNonWs < lookahead.length && lookahead[nextNonWs] === ",";
      let isBracketTypoBeforeComma = false;
      if (hasCommaAhead) {
        if (stackIdx === 0) {
          isBracketTypoBeforeComma = true;
        } else {
          const restAfterComma = lookahead.slice(nextNonWs);
          const closeIdxInLookahead = restAfterComma.toLowerCase().indexOf(TOOL_CALL_CLOSE.toLowerCase());
          const braceSlice = closeIdxInLookahead >= 0 ? restAfterComma.slice(0, closeIdxInLookahead) : restAfterComma;
          const netBracesAhead = countNetUnquotedClosingBraces(braceSlice);
          if (netBracesAhead >= maxExpectedBraces) {
            isBracketTypoBeforeComma = true;
          } else if (!ctx.isEndOfStream && closeIdxInLookahead < 0 && lookahead.length < STREAM_JSON_KEY_HOLD_CAP) {
            return "need_more";
          }
        }
      }
      const isBracketTypoBeforeExtraBrace = consecutiveBraces > maxExpectedBraces;
      if (!isBracketTypoBeforeComma && !isBracketTypoBeforeExtraBrace) {
        stackIdx -= 1; // `}` also closes the enclosing `{`
      }
    } else {
      stackIdx -= 1; // `ch` at `j` matches the popped bracket
    }
    let consumedOuterWrapper = false;
    let p = j + 1;
    while (p < lookahead.length && /\s/.test(lookahead[p]!)) p += 1;

    while (p < lookahead.length && (lookahead[p] === "}" || lookahead[p] === "]")) {
      const bc = lookahead[p]!;
      if (stackIdx >= 0) {
        if (bc === "}" && stack[stackIdx] === "[") {
          while (stackIdx >= 0 && stack[stackIdx] === "[") {
            stackIdx -= 1;
          }
          if (stackIdx < 0) {
            if (ctx.hasOuterWrapperBrace && !consumedOuterWrapper) {
              consumedOuterWrapper = true;
              p += 1;
              while (p < lookahead.length && /\s/.test(lookahead[p]!)) p += 1;
              break;
            }
            return "escape";
          }
        }
        const expected = stack[stackIdx] === "{" ? "}" : "]";
        if (bc !== expected) return "escape";
        stackIdx -= 1;
        p += 1;
        while (p < lookahead.length && /\s/.test(lookahead[p]!)) p += 1;
      } else if (ctx.hasOuterWrapperBrace && !consumedOuterWrapper && bc === "}") {
        consumedOuterWrapper = true;
        p += 1;
        while (p < lookahead.length && /\s/.test(lookahead[p]!)) p += 1;
        break;
      } else {
        break;
      }
    }

    if (p >= lookahead.length) {
      return ctx.isEndOfStream ? "close" : "need_more";
    }

    const afterClose = lookahead[p]!;
    if (consumedOuterWrapper) {
      if (
        afterClose === "\"" ||
        afterClose === ":" ||
        afterClose === "," ||
        afterClose === "}" ||
        afterClose === "]"
      ) {
        return "escape";
      }
      if (afterClose === "<") {
        return checkPostCloseXmlBoundary(lookahead, p, ctx.isEndOfStream);
      }
      return "close";
    }

    if (afterClose === ",") {
      let k = p + 1;
      while (k < lookahead.length && /\s/.test(lookahead[k]!)) k += 1;
      if (k >= lookahead.length) {
        return ctx.isEndOfStream ? (stackIdx >= 0 ? "close" : "escape") : "need_more";
      }
      if (stackIdx >= 0) {
        const enclosing = stack[stackIdx]!;
        if (enclosing === "{") {
          if (lookahead[k] === "\"") {
            return scanCandidateJsonKeyAndValue(lookahead, k, ctx.isEndOfStream);
          }
          if (lookahead[k] === "}") {
            let p2 = k + 1;
            while (p2 < lookahead.length && /\s/.test(lookahead[p2]!)) p2 += 1;
            if (p2 >= lookahead.length) return ctx.isEndOfStream ? "close" : "need_more";
            return lookahead[p2] === "\"" || lookahead[p2] === ":" ? "escape" : "close";
          }
          return "escape";
        }
        if (lookahead[k] === "]") {
          let p2 = k + 1;
          while (p2 < lookahead.length && /\s/.test(lookahead[p2]!)) p2 += 1;
          if (p2 >= lookahead.length) return ctx.isEndOfStream ? "close" : "need_more";
          return lookahead[p2] === "\"" || lookahead[p2] === ":" ? "escape" : "close";
        }
        return checkJsonValueStart(lookahead, k, ctx.isEndOfStream);
      }
      if (ctx.hasOuterWrapperBrace && lookahead[k] === "\"") {
        return scanCandidateJsonKeyAndValue(lookahead, k, ctx.isEndOfStream);
      }
      return "escape";
    }

    if (afterClose === "<") {
      return checkPostCloseXmlBoundary(lookahead, p, ctx.isEndOfStream);
    }

    return "escape";
  }

  if (ch === ",") {
    let k = j + 1;
    while (k < lookahead.length && /\s/.test(lookahead[k]!)) k += 1;
    if (k >= lookahead.length) {
      return ctx.isEndOfStream ? "close" : "need_more";
    }
    const afterComma = lookahead[k]!;
    if (ctx.topBracket === "{") {
      if (afterComma === "}") {
        let p2 = k + 1;
        while (p2 < lookahead.length && /\s/.test(lookahead[p2]!)) p2 += 1;
        if (p2 >= lookahead.length) return ctx.isEndOfStream ? "close" : "need_more";
        return lookahead[p2] === "\"" || lookahead[p2] === ":" ? "escape" : "close";
      }
      if (afterComma !== "\"") return "escape";
      return scanCandidateJsonKeyAndValue(lookahead, k, ctx.isEndOfStream);
    }
    // Inside a JSON array `[...]`: next token after `,` must start a valid JSON value or close `]`.
    if (afterComma === "]") {
      let p2 = k + 1;
      while (p2 < lookahead.length && /\s/.test(lookahead[p2]!)) p2 += 1;
      if (p2 >= lookahead.length) return ctx.isEndOfStream ? "close" : "need_more";
      return lookahead[p2] === "\"" || lookahead[p2] === ":" ? "escape" : "close";
    }
    return checkJsonValueStart(lookahead, k, ctx.isEndOfStream);
  }
  return "escape";
}

export function countNetUnquotedClosingBraces(slice: string): number {
  let inStr = false;
  let esc = false;
  let netClose = 0;
  for (let k = 0; k < slice.length; k += 1) {
    const c = slice[k]!;
    if (inStr) {
      if (esc) esc = false;
      else if (c === "\\") esc = true;
      else if (c === "\"") inStr = false;
      continue;
    }
    if (c === "\"") inStr = true;
    else if (c === "{") netClose -= 1;
    else if (c === "}") netClose += 1;
  }
  return netClose;
}

function repairJsonOutsideStrings(input: string): string {
  // Single pass: (1) escape literal \n/\r/\t and unescaped inner `"` inside JSON strings;
  // (2) strip trailing commas before `}` or `]` strictly OUTSIDE JSON strings so user code is never mutated.
  let escapedOut = "";
  let inString = false;
  let escaped = false;
  const bracketStack: Array<"{" | "["> = [];
  const expectingKeyStack: boolean[] = [];

  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i]!;
    if (!inString) {
      if (ch === "\"") {
        inString = true;
      } else if (ch === "{") {
        bracketStack.push("{");
        expectingKeyStack.push(true);
      } else if (ch === "[") {
        bracketStack.push("[");
        expectingKeyStack.push(false);
      } else if (ch === "]") {
        if (bracketStack.length > 0 && bracketStack[bracketStack.length - 1] === "[") {
          bracketStack.pop();
          expectingKeyStack.pop();
        }
      } else if (ch === "}") {
        const hadTopArray = bracketStack.length > 0 && bracketStack[bracketStack.length - 1] === "[";
        while (bracketStack.length > 0 && bracketStack[bracketStack.length - 1] === "[") {
          bracketStack.pop();
          expectingKeyStack.pop();
          escapedOut += "]";
        }
        const openBracesInStack = bracketStack.reduce((acc, b) => acc + (b === "{" ? 1 : 0), 0);
        if (hadTopArray && openBracesInStack > 0 && openBracesInStack <= countNetUnquotedClosingBraces(input.slice(i + 1))) {
          // `}` was emitted as a typo for `]` (every `{` on stack already has its own matching `}` ahead): emit only `]`.
          continue;
        }
        if (bracketStack.length > 0 && bracketStack[bracketStack.length - 1] === "{") {
          bracketStack.pop();
          expectingKeyStack.pop();
        }
      } else if (ch === ":") {
        if (expectingKeyStack.length > 0 && bracketStack[bracketStack.length - 1] === "{") {
          expectingKeyStack[expectingKeyStack.length - 1] = false;
        }
      } else if (ch === ",") {
        if (expectingKeyStack.length > 0 && bracketStack[bracketStack.length - 1] === "{") {
          expectingKeyStack[expectingKeyStack.length - 1] = true;
        }
      }
      escapedOut += ch;
      continue;
    }
    if (escaped) {
      escapedOut += defaultToolCallNormalizer.formatJsonBackslashEscape(ch, input.slice(i + 1, i + 5));
      escaped = false;
      continue;
    }
    if (ch === "\\") {
      escaped = true;
      continue;
    }
    if (ch === "\"") {
      const topBracket = bracketStack[bracketStack.length - 1] ?? "{";
      const expectingKey = expectingKeyStack[expectingKeyStack.length - 1] ?? false;
      const lookEnd = Math.min(input.length, i + 1 + MAX_JSON_KEY_SCAN_CHARS + 128);
      const verdict = classifyJsonStringQuoteLookahead(input.slice(i + 1, lookEnd), {
        expectingKey,
        topBracket,
        bracketStack,
        hasOuterWrapperBrace: false,
        isEndOfStream: lookEnd >= input.length,
      });
      if (verdict === "escape") {
        escapedOut += "\\\"";
      } else {
        inString = false;
        escapedOut += ch;
      }
      continue;
    }
    if (ch === "\n") escapedOut += "\\n";
    else if (ch === "\r") escapedOut += "\\r";
    else if (ch === "\t") escapedOut += "\\t";
    else {
      const code = ch.charCodeAt(0);
      if (code < 0x20) escapedOut += `\\u${code.toString(16).padStart(4, "0")}`;
      else escapedOut += ch;
    }
  }
  if (inString && escaped) {
    escapedOut += "\\\\";
  }

  // Second pass: remove trailing commas strictly outside string literals.
  let finalOut = "";
  inString = false;
  escaped = false;
  for (let i = 0; i < escapedOut.length; i += 1) {
    const ch = escapedOut[i]!;
    if (inString) {
      finalOut += ch;
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === "\"") inString = false;
      continue;
    }
    if (ch === "\"") {
      inString = true;
      finalOut += ch;
      continue;
    }
    if (ch === ",") {
      let j = i + 1;
      while (j < escapedOut.length && /\s/.test(escapedOut[j]!)) j += 1;
      if (j < escapedOut.length && (escapedOut[j] === "}" || escapedOut[j] === "]")) {
        continue; // drop trailing comma outside strings
      }
    }
    finalOut += ch;
  }
  return finalOut;
}

export function tryParseJsonObject(raw: string): Record<string, unknown> | null {
  let unfenced = raw.trim().replace(/^```(?:json)?\s*/i, "");
  if (unfenced.endsWith("```")) {
    unfenced = unfenced.slice(0, -3).trimEnd();
  }
  unfenced = unfenced.trim();
  if (!unfenced) return null;

  const tryDirect = (s: string): Record<string, unknown> | null => {
    try {
      const parsed = JSON.parse(s);
      return parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : null;
    } catch {
      return null;
    }
  };

  const direct = tryDirect(unfenced);
  if (direct) return direct;

  // Repair pass: isolate outermost {...}, escape literal newlines inside strings, strip trailing commas OUTSIDE strings.
  const firstBrace = unfenced.indexOf("{");
  if (firstBrace === -1) return null;
  const lastBrace = unfenced.lastIndexOf("}");
  const sliced = lastBrace > firstBrace ? unfenced.slice(firstBrace, lastBrace + 1) : unfenced.slice(firstBrace);
  const repaired = repairJsonOutsideStrings(sliced);
  const fromRepaired = tryDirect(repaired);
  if (fromRepaired) return fromRepaired;

  // Last resort: recover 1-2 missing closing braces/brackets on truncated tail objects.
  const openStack: string[] = [];
  let inStr = false;
  let esc = false;
  for (let i = 0; i < repaired.length; i += 1) {
    const ch = repaired[i]!;
    if (inStr) {
      if (esc) esc = false;
      else if (ch === "\\") esc = true;
      else if (ch === "\"") inStr = false;
    } else {
      if (ch === "\"") inStr = true;
      else if (ch === "{") openStack.push("}");
      else if (ch === "[") openStack.push("]");
      else if (ch === "}" || ch === "]") {
        if (openStack.length > 0 && openStack[openStack.length - 1] === ch) {
          openStack.pop();
        }
      }
    }
  }
  if (!inStr && openStack.length > 0 && openStack.length <= 2) {
    return tryDirect(repaired + openStack.reverse().join(""));
  }
  return null;
}

export function buildNormalizedToolCall(
  parsed: Record<string, unknown>,
  allowedToolNames?: ReadonlySet<string>,
  customToolNames?: ReadonlySet<string>,
  allDeclaredToolNames?: ReadonlySet<string>,
): NormalizedToolCall | null {
  const rawName = typeof parsed.name === "string" ? parsed.name.trim() : "";
  if (!rawName) return null;
  const name = defaultToolCallNormalizer.resolveAllowedToolName(rawName, allowedToolNames, allDeclaredToolNames);
  if (!name) return null;
  const rawArgs = parsed.arguments ?? parsed.input;
  let argsObject: Record<string, unknown>;
  if (rawArgs === undefined || rawArgs === null) {
    argsObject = {};
  } else if (typeof rawArgs === "string") {
    if (!rawArgs.trim()) {
      argsObject = {};
    } else {
      const parsedArgs = tryParseJsonObject(rawArgs);
      if (parsedArgs) {
        argsObject = parsedArgs;
      } else if (customToolNames?.has(name)) {
        // Free-form custom tools (e.g. Codex CLI `apply_patch`) may emit raw patch/text strings directly.
        argsObject = { input: rawArgs };
      } else {
        return null;
      }
    }
  } else if (typeof rawArgs === "object" && !Array.isArray(rawArgs)) {
    argsObject = rawArgs as Record<string, unknown>;
  } else {
    return null;
  }
  const explicitId = typeof parsed.id === "string" && parsed.id.trim() ? parsed.id.trim() : "";
  return {
    id: explicitId || `call_${crypto.randomBytes(8).toString("hex")}`,
    name,
    argumentsJson: JSON.stringify(argsObject),
    argsObject,
  };
}

/**
 * Finds the matching `</tool_call>` closing tag starting from `contentStart`,
 * skipping any `</tool_call>` that occurs inside a JSON double-quoted string literal
 * so editing source files containing `</tool_call>` never prematurely truncates tool arguments.
 */
export function findToolCallCloseOutsideJsonStrings(
  text: string,
  contentStart: number,
  allowUnclosedStringFallback = true,
): number {
  const lower = text.toLowerCase();
  const closeLower = TOOL_CALL_CLOSE.toLowerCase();
  const openLower = TOOL_CALL_OPEN.toLowerCase();
  const closeLen = closeLower.length;
  let inString = false;
  let escaped = false;
  for (let i = contentStart; i < text.length; i += 1) {
    const ch = text[i]!;
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === "\"") {
        inString = false;
      }
      continue;
    }
    if (ch === "\"") {
      inString = true;
      continue;
    }
    if (ch === "<") {
      if (lower.startsWith(closeLower, i)) {
        return i;
      }
      if (lower.startsWith(openLower, i)) {
        // An unescaped `<tool_call>` opening tag outside JSON strings before `</tool_call>`
        // indicates the first call omitted its closing tag; return -1 so balanced-JSON recovery splits both calls cleanly.
        return -1;
      }
    }
  }
  if (!allowUnclosedStringFallback) {
    return -1;
  }
  // Fallback: if JSON string was unclosed/malformed, locate the closing tag so recovery still works
  // (unless an earlier `<tool_call>` opening tag preceded it outside strings).
  const fallback = lower.indexOf(closeLower, contentStart);
  if (fallback >= 0 && fallback + closeLen <= text.length) {
    const earlierOpen = lower.indexOf(openLower, contentStart);
    if (earlierOpen !== -1 && earlierOpen < fallback && !inString) {
      return -1;
    }
    return fallback;
  }
  return -1;
}

const XML_STRING_ONLY_PARAMS = new Set([
  "content",
  "text",
  "code",
  "patch",
  "input",
  "command",
  "cmd",
  "file_path",
  "filepath",
  "path",
  "old_string",
  "new_string",
  "pattern",
  "query",
  "message",
  "body",
  "source",
  "target",
]);

const XML_TRIM_STRING_PARAMS = new Set(["file_path", "filepath", "path"]);

export const XML_INVOKE_OPEN_RE = /<(?:antml:)?invoke\s+name\s*=\s*(?:"([^"]+)"|'([^']+)')(?:\s+[^>]*)?>/i;
export const XML_INVOKE_CLOSE_RE = /<\/(?:antml:)?invoke\s*>/i;
const XML_PARAM_RE = /<(?:antml:)?parameter\s+name\s*=\s*(?:"([^"]+)"|'([^']+)')(?:\s+[^>]*)?>([\s\S]*?)<\/(?:antml:)?parameter\s*>/gi;
const XML_PARAM_UNCLOSED_TAIL_RE = /<(?:antml:)?parameter\s+name\s*=\s*(?:"([^"]+)"|'([^']+)')(?:\s+[^>]*)?>([\s\S]*)$/i;
export const XML_STRAY_CLOSING_PREFIX_RE = /^\s*(?:<\/(?:antml:)?(?:parameter|invoke|function_calls)\s*>\s*)+/i;
const XML_FUNC_CALLS_OPEN_PREFIX_RE = /(?:^|\n)[ \t]*<(?:antml:)?function_calls\s*>[ \t]*\r?\n?$/i;
export const XML_FUNC_CALLS_CLOSE_PREFIX_RE = /^\s*<\/(?:antml:)?function_calls\s*>/i;
export const XML_VALID_TOOL_NAME_RE = /^[A-Za-z_][A-Za-z0-9_.:-]*$/;

function coerceXmlParameterValue(paramName: string, rawValue: string): unknown {
  const lowerName = paramName.toLowerCase();
  if (XML_TRIM_STRING_PARAMS.has(lowerName)) {
    return rawValue.trim();
  }
  if (!XML_STRING_ONLY_PARAMS.has(lowerName)) {
    const trimmed = rawValue.trim();
    if (trimmed === "true") return true;
    if (trimmed === "false") return false;
    if (trimmed === "null") return null;
    if (/^-?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(trimmed)) {
      const n = Number(trimmed);
      if (Number.isFinite(n)) return n;
    }
    if ((trimmed.startsWith("{") && trimmed.endsWith("}")) || (trimmed.startsWith("[") && trimmed.endsWith("]"))) {
      try {
        return JSON.parse(trimmed);
      } catch {
        // Keep verbatim string when not valid JSON
      }
    }
  }
  return rawValue;
}

export function parseXmlInvokeBlock(
  nameRaw: string,
  innerBody: string,
  allowedToolNames?: ReadonlySet<string>,
  customToolNames?: ReadonlySet<string>,
  allowTruncatedTail = false,
  allDeclaredToolNames?: ReadonlySet<string>,
): NormalizedToolCall | null {
  const rawName = nameRaw.trim();
  if (!rawName || !XML_VALID_TOOL_NAME_RE.test(rawName)) return null;
  const name = defaultToolCallNormalizer.resolveAllowedToolName(rawName, allowedToolNames, allDeclaredToolNames);
  if (!name) {
    return null;
  }

  const argsObject: Record<string, unknown> = {};
  let paramCount = 0;
  let lastParamEnd = 0;
  XML_PARAM_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = XML_PARAM_RE.exec(innerBody)) !== null) {
    const paramName = (m[1] ?? m[2] ?? "").trim();
    if (paramName) {
      argsObject[paramName] = coerceXmlParameterValue(paramName, m[3] ?? "");
      paramCount += 1;
    }
    lastParamEnd = m.index + m[0].length;
  }

  if (allowTruncatedTail && lastParamEnd < innerBody.length) {
    const tail = innerBody.slice(lastParamEnd);
    const tailMatch = XML_PARAM_UNCLOSED_TAIL_RE.exec(tail);
    if (tailMatch) {
      const paramName = (tailMatch[1] ?? tailMatch[2] ?? "").trim();
      if (paramName) {
        argsObject[paramName] = coerceXmlParameterValue(paramName, tailMatch[3] ?? "");
        paramCount += 1;
      }
    }
  }

  if (paramCount === 0) {
    const leftover = innerBody.trim();
    if (leftover) {
      if (customToolNames?.has(name)) {
        argsObject.input = leftover;
      } else {
        return null;
      }
    } else if (!allowedToolNames || allowedToolNames.size === 0) {
      // Without an explicit whitelist, require at least one `<parameter>` so empty XML tags are never hijacked.
      return null;
    }
  }

  return buildNormalizedToolCall({ name, arguments: argsObject }, allowedToolNames, customToolNames, allDeclaredToolNames);
}

/**
 * Finds the exclusive end index of the first balanced JSON object `{...}` starting at or after `from`,
 * respecting JSON double-quoted strings and escapes. Returns `-1` if no complete object is found.
 */
export function findBalancedJsonObjectEnd(text: string, from: number): number {
  const start = text.indexOf("{", from);
  if (start === -1) return -1;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < text.length; i += 1) {
    const ch = text[i]!;
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === "\"") inString = false;
      continue;
    }
    if (ch === "\"") {
      inString = true;
    } else if (ch === "{") {
      depth += 1;
    } else if (ch === "}") {
      depth -= 1;
      if (depth === 0) return i + 1;
    }
  }
  return -1;
}

export function findNextXmlInvokeStart(text: string, from: number): { index: number; length: number; name: string } | null {
  const slice = text.slice(from);
  const m = XML_INVOKE_OPEN_RE.exec(slice);
  if (!m) return null;
  return {
    index: from + m.index,
    length: m[0].length,
    name: (m[1] ?? m[2] ?? "").trim(),
  };
}

/**
 * Parse `<tool_call>{...}</tool_call>` blocks (and hybrid/drifted Anthropic XML `<invoke name="..."><parameter ...>`
 * blocks emitted by Claude models during long multi-turn parallel tool sessions) from model output text,
 * respecting Markdown fenced code blocks, inline backticks, and JSON string literals
 * (so `</tool_call>` inside a tool argument string never truncates the call),
 * with automatic recovery for minor JSON malformations and unclosed trailing tags.
 * When `allowedToolNames` is provided, undeclared tool names (e.g. documentation examples)
 * are preserved as plain text instead of being emitted as real tool calls.
 */
const CALL_ID_PREFIX_RE = /(^|\n)[ \t]*\[call_id=[^\]\r\n]+\][ \t]*\r?\n?$/;

export function parseToolCallsFromText(
  text: string,
  allowedToolNames?: ReadonlySet<string>,
  customToolNames?: ReadonlySet<string>,
  allDeclaredToolNames?: ReadonlySet<string>,
): {
  cleanText: string;
  toolCalls: NormalizedToolCall[];
} {
  const toolCalls: NormalizedToolCall[] = [];
  const textParts: string[] = [];
  const lower = text.toLowerCase();
  const openLower = TOOL_CALL_OPEN.toLowerCase();
  const closeLen = TOOL_CALL_CLOSE.length;

  const fence: FenceState = { char: null, len: 0, linePrefix: "" };
  let cursor = 0;
  let scanFrom = 0;

  while (scanFrom < text.length) {
    const tcIdx = lower.indexOf(openLower, scanFrom);
    const xmlMatch = findNextXmlInvokeStart(text, scanFrom);
    const xmlIdx = xmlMatch ? xmlMatch.index : -1;

    if (tcIdx === -1 && xmlIdx === -1) break;
    const isXmlNext = xmlIdx !== -1 && (tcIdx === -1 || xmlIdx < tcIdx);
    const idx = isXmlNext ? xmlIdx : tcIdx;

    updateFenceStateForSegment(fence, text.slice(scanFrom, idx));
    // Also check if the current incomplete line itself opens a fence right before the tag (e.g. ```` ```xml<tool_call> ````)
    const inlineFenceCheck = /^\s*(`{3,}|~{3,})/.test(fence.linePrefix);
    const isInlineCode = idx > 0 && text[idx - 1] === "`";
    if (isInsideOpenFence(fence) || inlineFenceCheck || isInlineCode) {
      const skipLen = isXmlNext ? xmlMatch!.length : openLower.length;
      updateFenceStateForSegment(fence, text.slice(idx, idx + skipLen));
      scanFrom = idx + skipLen;
      continue;
    }

    if (isXmlNext) {
      const bodyStart = idx + xmlMatch!.length;
      const closeMatch = XML_INVOKE_CLOSE_RE.exec(text.slice(bodyStart));
      const innerBody = closeMatch ? text.slice(bodyStart, bodyStart + closeMatch.index) : text.slice(bodyStart);
      const tc = parseXmlInvokeBlock(xmlMatch!.name, innerBody, allowedToolNames, customToolNames, !closeMatch, allDeclaredToolNames);
      const blockEnd = closeMatch ? bodyStart + closeMatch.index + closeMatch[0].length : text.length;
      if (tc) {
        let beforeBlock = text.slice(cursor, idx);
        beforeBlock = beforeBlock
          .replace(XML_FUNC_CALLS_OPEN_PREFIX_RE, "")
          .replace(CALL_ID_PREFIX_RE, "$1");
        textParts.push(beforeBlock);
        toolCalls.push(tc);
        let nextPos = blockEnd;
        const closeWrapper = XML_FUNC_CALLS_CLOSE_PREFIX_RE.exec(text.slice(nextPos));
        if (closeWrapper) nextPos += closeWrapper[0].length;
        cursor = nextPos;
        scanFrom = nextPos;
        fence.linePrefix = "";
      } else {
        updateFenceStateForSegment(fence, text.slice(idx, bodyStart));
        scanFrom = bodyStart;
      }
      continue;
    }

    const contentStart = idx + openLower.length;
    const closeIdx = findToolCallCloseOutsideJsonStrings(text, contentStart);
    if (closeIdx !== -1) {
      const rawBlock = text.slice(contentStart, closeIdx).trim();
      const parsed = tryParseJsonObject(rawBlock);
      const tc = parsed ? buildNormalizedToolCall(parsed, allowedToolNames, customToolNames, allDeclaredToolNames) : null;
      const beforeBlock = text.slice(cursor, idx);
      const blockEnd = closeIdx + closeLen;
      if (tc) {
        // Strip model-echoed `[call_id=...]` prefixes imitated from cold-replay history right before `<tool_call>`.
        textParts.push(beforeBlock.replace(CALL_ID_PREFIX_RE, "$1"));
        toolCalls.push(tc);
      } else {
        // Unrecoverable malformed JSON or undeclared tool name: preserve raw block as text.
        logToolCallParseFailure("batch", rawBlock, parsed);
        textParts.push(beforeBlock);
        textParts.push(text.slice(idx, blockEnd));
      }
      cursor = blockEnd;
      scanFrom = blockEnd;
      fence.linePrefix = "";
    } else {
      // Unclosed `<tool_call>...`: first check if a complete JSON object ended before drifted XML
      // (e.g. `<tool_call>{"name":"Write","arguments":{...}}</parameter></invoke><invoke name="Write">...`)
      // or before a second `<tool_call>`.
      const balancedEnd = findBalancedJsonObjectEnd(text, contentStart);
      if (balancedEnd !== -1 && balancedEnd < text.length) {
        const balancedSlice = text.slice(contentStart, balancedEnd).trim();
        const parsedBalanced = tryParseJsonObject(balancedSlice);
        const tcBalanced = parsedBalanced
          ? buildNormalizedToolCall(parsedBalanced, allowedToolNames, customToolNames, allDeclaredToolNames)
          : null;
        if (tcBalanced) {
          textParts.push(
            text.slice(cursor, idx).replace(CALL_ID_PREFIX_RE, "$1"),
          );
          toolCalls.push(tcBalanced);
          let nextPos = balancedEnd;
          const strayClose = XML_STRAY_CLOSING_PREFIX_RE.exec(text.slice(nextPos));
          if (strayClose) nextPos += strayClose[0].length;
          cursor = nextPos;
          scanFrom = nextPos;
          fence.linePrefix = "";
          continue;
        }
      }

      // Otherwise attempt whole-tail recovery for truncated final `<tool_call>`.
      const rawTail = text.slice(contentStart);
      const parsed = tryParseJsonObject(rawTail);
      const tc = parsed ? buildNormalizedToolCall(parsed, allowedToolNames, customToolNames, allDeclaredToolNames) : null;
      if (tc) {
        textParts.push(
          text.slice(cursor, idx).replace(/(^|\n)[ \t]*\[call_id=[^\]\r\n]+\][ \t]*\r?\n?$/, "$1"),
        );
        toolCalls.push(tc);
        cursor = text.length;
      }
      break;
    }
  }

  if (cursor < text.length) {
    textParts.push(text.slice(cursor));
  }

  let cleanText = textParts.join("").trim();
  // Conservative recovery when a model wrapped its ONLY trailing tool call(s) inside a bare
  // unlabeled code fence (````\n<tool_call>...</tool_call>\n````) at the very end of the turn
  // with at most a short status preamble (never hijacking documentation/examples explaining `<tool_call>`).
  if (toolCalls.length === 0 && allowedToolNames && allowedToolNames.size > 0) {
    const bareFenceRe = /(?:^|\n)([`~]{3,})[ \t]*\n([ \t]*<tool_call>[\s\S]*?<\/tool_call>[ \t]*)\n\1[ \t]*$/i;
    const m = bareFenceRe.exec(cleanText);
    if (m) {
      const preamble = cleanText.slice(0, m.index).trim();
      const looksLikeDocExample =
        preamble.length > 160 ||
        /<tool_call|\b(?:example|for instance|syntax|format is|looks like)\b|示例|例如|格式如下/i.test(preamble);
      if (!looksLikeDocExample) {
        const inner = m[2]!.trim();
        const innerParsed = parseToolCallsFromText(inner, allowedToolNames, customToolNames, allDeclaredToolNames);
        if (innerParsed.toolCalls.length > 0 && innerParsed.cleanText === "") {
          toolCalls.push(...innerParsed.toolCalls);
          cleanText = preamble;
        }
      }
    }
  }

  return {
    cleanText,
    toolCalls,
  };
}
