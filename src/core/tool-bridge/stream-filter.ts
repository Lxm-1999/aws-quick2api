import { logToolCallParseFailure } from "./parse-failure-log.js";
import crypto from "node:crypto";
import { defaultToolCallNormalizer, type ToolNameCanonicalizer } from "../tool-call-normalizer.js";
import type { NormalizedToolCall } from "../types.js";
import {
  buildNormalizedToolCall,
  classifyJsonStringQuoteLookahead,
  countNetUnquotedClosingBraces,
  findBalancedJsonObjectEnd,
  findNextXmlInvokeStart,
  findToolCallCloseOutsideJsonStrings,
  parseToolCallsFromText,
  parseXmlInvokeBlock,
  tryParseJsonObject,
  XML_FUNC_CALLS_CLOSE_PREFIX_RE,
  XML_INVOKE_CLOSE_RE,
  XML_INVOKE_OPEN_RE,
  XML_STRAY_CLOSING_PREFIX_RE,
  XML_VALID_TOOL_NAME_RE,
} from "./json-repair.js";
import { CLOUD_SANDBOX_NON_SALVAGEABLE_TOOLS } from "./schema-budget.js";
import {
  type FenceState,
  isInsideOpenFence,
  TOOL_CALL_CLOSE,
  TOOL_CALL_OPEN,
  updateFenceStateForSegment,
} from "./shared.js";

export type StreamingToolCallEvent =
  | { kind: "tool_call_start"; index: number; id: string; name: string }
  | { kind: "tool_call_delta"; index: number; id: string; argumentsDelta: string }
  | { kind: "tool_call_end"; index: number; call: NormalizedToolCall };

export type StreamingToolCallOrderedItem =
  | { kind: "text"; text: string }
  | StreamingToolCallEvent;

export interface StreamingToolCallFilterOptions {
  allDeclaredToolNames?: ReadonlySet<string>;
  suppressDisallowedTools?: boolean;
  customToolNames?: ReadonlySet<string>;
}

interface ActiveStreamingCall {
  index: number;
  id: string;
  name: string;
  argsDepth: number;
  bracketStack: Array<"{" | "[">;
  expectingKeyStack: boolean[];
  inString: boolean;
  escaped: boolean;
  /** Non-null after seeing `\u` inside a JSON string while buffering up to 4 hex digits to distinguish valid `\uXXXX` from invalid `\users` / `\utils`. */
  pendingUnicodeBuf: string | null;
  /** Non-null when an unescaped `"` inside a JSON string is awaiting 1+ chars of lookahead to distinguish closing vs inner quote. */
  pendingQuoteLookahead: string | null;
  pendingCommaWs: string;
  streamedArgs: string;
  rawArgs: string;
}

const STREAM_HEADER_RE = /^\s*\{\s*"name"\s*:\s*"((?:[^"\\]|\\.)*)"\s*,\s*"(?:arguments|input)"\s*:\s*(\S)/s;
const ECHOED_CALL_ID_PREFIX_RE = /(^|\n)[ \t]*\[call_id=[^\]\r\n]{1,96}\][ \t]*\r?\n?$/;
const PARTIAL_CALL_ID_HOLD_RE = /(?:^|\n)([ \t]*\[(?:c(?:a(?:l(?:l(?:_(?:i(?:d(?:=[^\]\r\n]{0,96}(?:\][ \t]*\r?\n?)?)?)?)?)?)?)?)?)?)$/i;
const STREAM_TRIGGER_PREFIXES = [
  "<tool_call>",
  "<invoke",
  "<antml:invoke",
  "<function_calls>",
  "<antml:function_calls>",
] as const;
const XML_FUNC_CALLS_CLOSE_TAGS = ["</function_calls>", "</antml:function_calls>"] as const;
const XML_FUNC_CALLS_OPEN_TAG_RE = /^<(?:antml:)?function_calls\s*>/i;

function computeStreamingTagHoldLen(lower: string, allowXmlCloseTag: boolean): number {
  let holdLen = 0;
  for (const tag of STREAM_TRIGGER_PREFIXES) {
    const maxCheck = Math.min(lower.length, tag.endsWith(">") ? tag.length - 1 : tag.length);
    for (let len = maxCheck; len > holdLen; len -= 1) {
      if (tag.startsWith(lower.slice(lower.length - len))) {
        holdLen = len;
        break;
      }
    }
  }
  if (allowXmlCloseTag) {
    for (const tag of XML_FUNC_CALLS_CLOSE_TAGS) {
      const maxCheck = Math.min(lower.length, tag.length - 1);
      for (let len = maxCheck; len > holdLen; len -= 1) {
        if (tag.startsWith(lower.slice(lower.length - len))) {
          holdLen = len;
          break;
        }
      }
    }
  }
  return holdLen;
}

function isReadonlyStringSet(val: unknown): val is ReadonlySet<string> {
  return Boolean(val) && typeof (val as ReadonlySet<string>).has === "function";
}

/**
 * Streaming helper that emits normal text immediately AND streams `<tool_call>` JSON arguments
 * incrementally as tokens arrive (eliminating 5-60s blank-screen stalls on large write/edit calls).
 * Also recovers Claude's hybrid/drifted Anthropic XML `<invoke name="..."><parameter ...>` blocks
 * and strips stray `</parameter></invoke>` closing tags after closed `<tool_call>` blocks.
 * Keeps legacy `feed()` / `flush()` intact for backward compatibility alongside `feedIncremental()` / `flushIncremental()`.
 */
export class StreamingToolCallFilter {
  private readonly allowedToolNames?: ReadonlySet<string>;
  private readonly toolNameResolver: ToolNameCanonicalizer;
  private readonly customToolNames?: ReadonlySet<string>;
  private readonly allDeclaredToolNames?: ReadonlySet<string>;
  private readonly suppressDisallowedTools: boolean;
  private pending = "";
  private capturing = false;
  private captured = "";
  private readonly fence: FenceState = { char: null, len: 0, linePrefix: "" };
  private inlineCodeTicks = 0;
  private trailingTicks = 0;
  private prevInlineCodeTicksBeforeRun = 0;
  private sawTrailingNewline = false;

  // Incremental streaming state machine fields
  private mode: "text" | "header" | "stream_args" | "post_args" | "buffered_block" | "xml_invoke" = "text";
  private blockBuf = "";
  private bufferedChunks: string[] = [];
  private bufferedScanWindow = "";
  private bufferedWindowStartOffset = 0;
  private bufferedInString = false;
  private bufferedEscaped = false;
  private bufferedJsonStart = -1;
  private bufferedBraceDepth = 0;
  private bufferedBalancedEnd = -1;
  private bufferedFoundCloseIdx = -1;
  private bufferedFirstOpenOutsideStrIdx = -1;
  private xmlResolvedHeader: {
    invokeName: string;
    isAllowedXml: boolean;
    isKnownDisallowedTool: boolean;
    prefixRaw: string;
  } | null = null;
  private xmlBodyChunks: string[] = [];
  private xmlTailWindow = "";
  private xmlBodyLen = 0;
  private postArgsChunks: string[] = [];
  private postArgsTailWindow = "";
  private postArgsLen = 0;
  private nextToolIndex = 0;
  private activeCall: ActiveStreamingCall | null = null;
  private justParsedXmlInvoke = false;

  constructor(
    allowedToolNames?: ReadonlySet<string>,
    customToolNamesOrOpts?: ReadonlySet<string> | StreamingToolCallFilterOptions,
    opts?: StreamingToolCallFilterOptions,
  ) {
    this.allowedToolNames = allowedToolNames;
    let resolvedOpts: StreamingToolCallFilterOptions | undefined;
    if (isReadonlyStringSet(customToolNamesOrOpts)) {
      this.customToolNames = customToolNamesOrOpts;
      resolvedOpts = opts;
    } else {
      resolvedOpts = customToolNamesOrOpts ?? opts;
      this.customToolNames = resolvedOpts?.customToolNames;
    }
    this.allDeclaredToolNames = resolvedOpts?.allDeclaredToolNames;
    this.toolNameResolver = defaultToolCallNormalizer.createFastResolver(
      allowedToolNames,
      this.allDeclaredToolNames,
    );
    this.suppressDisallowedTools = resolvedOpts?.suppressDisallowedTools === true;
  }

  private resolveAllowedToolName(name: string): string | null {
    const trimmed = name.trim();
    if (!trimmed) return null;
    if (this.allowedToolNames) {
      if (this.allowedToolNames.size > 0) {
        return this.toolNameResolver.resolve(trimmed);
      }
      if (
        this.suppressDisallowedTools ||
        (this.allDeclaredToolNames && this.allDeclaredToolNames.size > 0)
      ) {
        return null;
      }
      return this.toolNameResolver.resolve(trimmed);
    }
    if (this.suppressDisallowedTools) {
      return null;
    }
    return this.toolNameResolver.resolve(trimmed);
  }

  private isToolAllowed(name: string): boolean {
    return this.resolveAllowedToolName(name) !== null;
  }

  private resetBufferedBlockScan(): void {
    this.bufferedChunks = [];
    this.bufferedScanWindow = "";
    this.bufferedWindowStartOffset = 0;
    this.bufferedInString = false;
    this.bufferedEscaped = false;
    this.bufferedJsonStart = -1;
    this.bufferedBraceDepth = 0;
    this.bufferedBalancedEnd = -1;
    this.bufferedFoundCloseIdx = -1;
    this.bufferedFirstOpenOutsideStrIdx = -1;
  }

  private resetXmlInvokeScan(): void {
    this.xmlResolvedHeader = null;
    this.xmlBodyChunks = [];
    this.xmlTailWindow = "";
    this.xmlBodyLen = 0;
  }

  private resetPostArgsScan(): void {
    this.postArgsChunks = [];
    this.postArgsTailWindow = "";
    this.postArgsLen = 0;
  }

  private resetInlineCodeState(): void {
    this.inlineCodeTicks = 0;
    this.trailingTicks = 0;
    this.prevInlineCodeTicksBeforeRun = 0;
    this.sawTrailingNewline = false;
  }

  private updateMarkdownState(segment: string): void {
    if (!segment) return;
    if (!segment.includes("`") && !segment.includes("\n") && !segment.includes("~")) {
      updateFenceStateForSegment(this.fence, segment);
      this.trailingTicks = 0;
      for (let i = 0; i < segment.length; i += 1) {
        if (segment.charCodeAt(i) !== 13) {
          this.sawTrailingNewline = false;
          break;
        }
      }
      return;
    }
    let lineStart = 0;
    while (lineStart < segment.length) {
      const nlIdx = segment.indexOf("\n", lineStart);
      const chunkEnd = nlIdx === -1 ? segment.length : nlIdx + 1;
      const part = segment.slice(lineStart, chunkEnd);
      const wasInFence = isInsideOpenFence(this.fence);
      if (!wasInFence) {
        const scanEnd = nlIdx === -1 ? part.length : part.length - 1;
        for (let i = 0; i < scanEnd; i += 1) {
          const ch = part[i]!;
          if (ch === "\r") continue;
          this.sawTrailingNewline = false;
          if (ch === "`") {
            if (this.trailingTicks === 0) {
              this.prevInlineCodeTicksBeforeRun = this.inlineCodeTicks;
            }
            this.trailingTicks += 1;
            if (this.prevInlineCodeTicksBeforeRun === 0) {
              this.inlineCodeTicks = this.trailingTicks;
            } else {
              this.inlineCodeTicks =
                this.trailingTicks === this.prevInlineCodeTicksBeforeRun
                  ? 0
                  : this.prevInlineCodeTicksBeforeRun;
            }
          } else {
            this.trailingTicks = 0;
          }
        }
      }
      updateFenceStateForSegment(this.fence, part);
      const nowInFence = isInsideOpenFence(this.fence);
      if (nowInFence) {
        this.resetInlineCodeState();
      } else if (nlIdx !== -1) {
        this.trailingTicks = 0;
        if (wasInFence) {
          this.resetInlineCodeState();
        } else if (this.sawTrailingNewline) {
          // Paragraph break (`\n\n` / `\r\n\r\n`): reset unclosed stray backtick span.
          this.inlineCodeTicks = 0;
          this.prevInlineCodeTicksBeforeRun = 0;
        } else {
          this.sawTrailingNewline = true;
        }
      }
      lineStart = chunkEnd;
    }
  }

  /**
   * Flushes any held partial text tail while in `"text"` mode (used before native `tool_arguments`
   * salvage so preceding text and `stop_sequence` checks settle before emitting the salvaged call).
   */
  flushPendingText(): string {
    if (this.mode !== "text" || !this.pending) return "";
    const out = this.pending;
    this.pending = "";
    this.updateMarkdownState(out);
    return out;
  }

  /**
   * Returns true when `rawName` matches an explicitly declared client tool and is NOT one of
   * AWS Quick's built-in cloud/outpost sandbox tools (`folder_list`, `file_read`, `run_python`, etc.).
   */
  canSalvageNativeTool(rawName: string | undefined): boolean {
    const trimmed = (rawName || "").trim();
    if (!trimmed || !this.allowedToolNames || this.allowedToolNames.size === 0) return false;
    if (CLOUD_SANDBOX_NON_SALVAGEABLE_TOOLS.has(trimmed.toLowerCase())) {
      return false;
    }
    return this.isToolAllowed(trimmed);
  }

  /**
   * Converts an upstream native `tool_arguments` event targeting a client-declared tool
   * into normalized streaming tool events (`tool_call_start`, `tool_call_delta`, `tool_call_end`).
   * Returns `null` if `rawName` is not an allowed client tool or `rawArguments` is malformed.
   */
  salvageNativeToolCall(
    rawName: string,
    rawArguments: unknown,
    rawId?: string,
  ): StreamingToolCallEvent[] | null {
    const trimmedName = rawName.trim();
    if (!this.canSalvageNativeTool(trimmedName)) return null;
    let argsObj: Record<string, unknown> | null = null;
    if (rawArguments === undefined || rawArguments === null) {
      // Never synthesize empty `{}` from an empty/fragmented `tool_arguments` frame and prematurely abort upstream.
      return null;
    } else if (typeof rawArguments === "object" && !Array.isArray(rawArguments)) {
      argsObj = rawArguments as Record<string, unknown>;
    } else if (typeof rawArguments === "string") {
      if (!rawArguments.trim()) {
        return null;
      } else {
        argsObj = tryParseJsonObject(rawArguments);
        if (!argsObj) {
          const canonical = this.resolveAllowedToolName(trimmedName);
          if (canonical && this.customToolNames?.has(canonical)) {
            argsObj = { input: rawArguments };
          }
        }
      }
    }
    if (!argsObj) return null;
    const tc = buildNormalizedToolCall(
      {
        ...(rawId && rawId.trim() ? { id: rawId.trim() } : {}),
        name: trimmedName,
        arguments: argsObj,
      },
      this.allowedToolNames,
      this.customToolNames,
      this.allDeclaredToolNames,
    );
    if (!tc) return null;
    const out: StreamingToolCallEvent[] = [];
    this.emitBufferedToolCall(tc, out);
    return out;
  }

  private shouldSuppressDisallowedParsedBlock(parsed: Record<string, unknown> | null): boolean {
    if (!this.suppressDisallowedTools || !parsed) return false;
    const name = typeof parsed.name === "string" ? parsed.name.trim() : "";
    if (!name) return false;
    const hasStandardShape =
      "arguments" in parsed ||
      "input" in parsed ||
      Object.keys(parsed).every((k) => k === "name");
    if (!hasStandardShape) return false;
    return !this.isToolAllowed(name);
  }

  private stripDisallowedBlocksFromText(text: string): string {
    if (!text || !this.suppressDisallowedTools) return text;
    if (!text.toLowerCase().includes(TOOL_CALL_OPEN.toLowerCase())) return text;
    const lower = text.toLowerCase();
    const openLower = TOOL_CALL_OPEN.toLowerCase();
    let out = "";
    let pos = 0;
    while (pos < text.length) {
      const idx = lower.indexOf(openLower, pos);
      if (idx === -1) {
        out += text.slice(pos);
        break;
      }
      out += text.slice(pos, idx);
      const contentStart = idx + openLower.length;
      const closeIdx = findToolCallCloseOutsideJsonStrings(text, contentStart);
      if (closeIdx !== -1) {
        const rawInner = text.slice(contentStart, closeIdx).trim();
        const parsed = tryParseJsonObject(rawInner);
        const blockEnd = closeIdx + TOOL_CALL_CLOSE.length;
        if (!this.shouldSuppressDisallowedParsedBlock(parsed)) {
          out += text.slice(idx, blockEnd);
        }
        pos = blockEnd;
      } else {
        const rawTail = text.slice(contentStart).trim();
        const parsed = tryParseJsonObject(rawTail);
        if (!this.shouldSuppressDisallowedParsedBlock(parsed)) {
          out += text.slice(idx);
        }
        pos = text.length;
      }
    }
    return out;
  }

  private emitBufferedToolCall(
    tc: NormalizedToolCall,
    events: StreamingToolCallEvent[],
    ordered?: StreamingToolCallOrderedItem[],
  ): void {
    const index = this.nextToolIndex++;
    const startEv: StreamingToolCallEvent = { kind: "tool_call_start", index, id: tc.id, name: tc.name };
    events.push(startEv);
    ordered?.push(startEv);
    if (tc.argumentsJson) {
      const deltaEv: StreamingToolCallEvent = { kind: "tool_call_delta", index, id: tc.id, argumentsDelta: tc.argumentsJson };
      events.push(deltaEv);
      ordered?.push(deltaEv);
    }
    const endEv: StreamingToolCallEvent = { kind: "tool_call_end", index, call: tc };
    events.push(endEv);
    ordered?.push(endEv);
  }

  /**
   * Incremental streaming entry point: emits plain text AND real-time `tool_call_start` /
   * `tool_call_delta` / `tool_call_end` events as `<tool_call>` blocks stream from upstream.
   * `ordered` preserves exact chronological interleaving of text and tool events within a single chunk
   * so downstream SSE adapters never prematurely close an active `tool_use` block on trailing text/newlines.
   */
  feedIncremental(delta: string): { text: string; events: StreamingToolCallEvent[]; ordered: StreamingToolCallOrderedItem[] } {
    const events: StreamingToolCallEvent[] = [];
    const ordered: StreamingToolCallOrderedItem[] = [];
    if (!delta) return { text: "", events, ordered };
    let textOut = "";
    const pushText = (s: string) => {
      if (!s) return;
      textOut += s;
      ordered.push({ kind: "text", text: s });
    };
    const pushEvent = (ev: StreamingToolCallEvent) => {
      events.push(ev);
      ordered.push(ev);
    };
    let input = delta;
    const openLower = TOOL_CALL_OPEN.toLowerCase();
    const closeLower = TOOL_CALL_CLOSE.toLowerCase();

    while (input.length > 0) {
      if (this.mode === "text") {
        let combined = this.pending + input;
        input = "";
        if (this.justParsedXmlInvoke) {
          const closeWrap = XML_FUNC_CALLS_CLOSE_PREFIX_RE.exec(combined);
          if (closeWrap) {
            combined = combined.slice(closeWrap[0].length);
            this.justParsedXmlInvoke = false;
            if (!combined) {
              this.pending = "";
              break;
            }
          } else {
            const trimmedLower = combined.trimStart().toLowerCase();
            if (
              trimmedLower.length > 0 &&
              !XML_FUNC_CALLS_CLOSE_TAGS.some((tag) => tag.startsWith(trimmedLower))
            ) {
              this.justParsedXmlInvoke = false;
            }
          }
        }
        if (!combined.includes("<")) {
          const callIdHold = !isInsideOpenFence(this.fence) ? PARTIAL_CALL_ID_HOLD_RE.exec(combined) : null;
          if (callIdHold && callIdHold[1]) {
            const holdStr = callIdHold[1];
            const emitPart = combined.slice(0, combined.length - holdStr.length);
            this.updateMarkdownState(emitPart);
            if (emitPart.length > 0) {
              pushText(emitPart);
            }
            this.pending = holdStr;
            break;
          }
          this.updateMarkdownState(combined);
          if (combined.length > 0) {
            pushText(combined);
          }
          this.pending = "";
          break;
        }
        const lower = combined.toLowerCase();
        let searchFrom = 0;
        let enteredTool = false;
        while (searchFrom < combined.length) {
          const tcIdx = lower.indexOf(openLower, searchFrom);
          const invIdxA = lower.indexOf("<invoke", searchFrom);
          const invIdxB = lower.indexOf("<antml:invoke", searchFrom);
          const fcIdxA = lower.indexOf("<function_calls>", searchFrom);
          const fcIdxB = lower.indexOf("<antml:function_calls>", searchFrom);

          let idx = -1;
          let kind: "tool_call" | "xml_invoke" = "tool_call";
          let matchLen = openLower.length;
          for (const [candIdx, candKind, candLen] of [
            [tcIdx, "tool_call", openLower.length],
            [invIdxA, "xml_invoke", "<invoke".length],
            [invIdxB, "xml_invoke", "<antml:invoke".length],
            [fcIdxA, "xml_invoke", "<function_calls>".length],
            [fcIdxB, "xml_invoke", "<antml:function_calls>".length],
          ] as const) {
            if (candIdx !== -1 && (idx === -1 || candIdx < idx)) {
              idx = candIdx;
              kind = candKind;
              matchLen = candLen;
            }
          }
          if (idx === -1) break;

          // Ensure `<invoke` is followed by whitespace or `>` (not e.g. `<invoker>`), or still incomplete at chunk end.
          if (kind === "xml_invoke" && (idx === invIdxA || idx === invIdxB)) {
            const tagLen = idx === invIdxB ? "<antml:invoke".length : "<invoke".length;
            const afterChar = combined[idx + tagLen];
            if (afterChar === undefined) {
              // Incomplete at tail: let hold-back buffer it for next chunk
              break;
            }
            if (!/\s/.test(afterChar) && afterChar !== ">") {
              this.updateMarkdownState(combined.slice(searchFrom, idx + tagLen));
              searchFrom = idx + tagLen;
              continue;
            }
          }

          const prefix = combined.slice(searchFrom, idx);
          this.updateMarkdownState(prefix);
          const isInlineCode = this.inlineCodeTicks > 0;
          const inlineFenceLine = /^\s*(`{3,}|~{3,})/.test(this.fence.linePrefix);
          if (!isInsideOpenFence(this.fence) && !inlineFenceLine && !isInlineCode) {
            const before = combined.slice(0, idx).replace(ECHOED_CALL_ID_PREFIX_RE, "$1");
            // Suppress pure-whitespace separator (e.g. `\n`) strictly between parallel tool blocks
            // so downstream Anthropic/OpenAI streams do not emit spurious empty text blocks between tool_use blocks.
            const suppressInterToolWs = this.nextToolIndex > 0 && !/\S/.test(before);
            if (before.length > 0 && !suppressInterToolWs) {
              pushText(before);
            }
            this.pending = "";
            this.blockBuf = "";
            if (kind === "tool_call") {
              this.mode = "header";
              input = combined.slice(idx + TOOL_CALL_OPEN.length);
            } else {
              this.mode = "xml_invoke";
              this.resetXmlInvokeScan();
              input = combined.slice(idx);
            }
            enteredTool = true;
            break;
          }
          const skipLen = matchLen;
          this.updateMarkdownState(combined.slice(idx, idx + skipLen));
          searchFrom = idx + skipLen;
        }
        if (enteredTool) continue;

        const holdLen = computeStreamingTagHoldLen(lower, this.justParsedXmlInvoke);
        let emitEnd = holdLen > 0 ? combined.length - holdLen : combined.length;
        if (!isInsideOpenFence(this.fence)) {
          const preHold = combined.slice(0, emitEnd);
          const preCallId = PARTIAL_CALL_ID_HOLD_RE.exec(preHold);
          if (preCallId && preCallId[1]) {
            emitEnd -= preCallId[1].length;
          }
        }
        const emit = combined.slice(0, emitEnd);
        this.updateMarkdownState(emit.slice(Math.min(searchFrom, emit.length)));
        if (emit.length > 0) {
          pushText(emit);
        }
        this.pending = combined.slice(emitEnd);
        break;
      }

      if (this.mode === "header") {
        const prevLen = this.blockBuf.length;
        this.blockBuf += input;
        input = "";

        // Wait until we see a non-whitespace prefix; if fenced markdown, fall back to buffered block mode.
        const trimmedStart = this.blockBuf.trimStart();
        if (!trimmedStart) break;
        if (trimmedStart.startsWith("```")) {
          input = this.blockBuf;
          this.blockBuf = "";
          this.mode = "buffered_block";
          this.resetBufferedBlockScan();
          continue;
        }

        // Prioritize `STREAM_HEADER_RE` BEFORE `findToolCallCloseOutsideJsonStrings` so single-chunk and
        // multi-chunk streams enter `stream_args` identically (identical lookahead quote repair & EOF handling).
        const headerMatch = STREAM_HEADER_RE.exec(this.blockBuf);
        if (headerMatch) {
          let decodedName = "";
          try {
            decodedName = String(JSON.parse(`"${headerMatch[1]!}"`) || "").trim();
          } catch {
            decodedName = "";
          }
          const canonicalName = this.resolveAllowedToolName(decodedName);
          const firstValChar = headerMatch[2]!;
          if (canonicalName && firstValChar === "{") {
            const id = `call_${crypto.randomBytes(8).toString("hex")}`;
            const index = this.nextToolIndex++;
            this.activeCall = {
              index,
              id,
              name: canonicalName,
              argsDepth: 1,
              bracketStack: ["{"],
              expectingKeyStack: [true],
              inString: false,
              escaped: false,
              pendingUnicodeBuf: null,
              pendingQuoteLookahead: null,
              pendingCommaWs: "",
              streamedArgs: "{",
              rawArgs: "{",
            };
            pushEvent({ kind: "tool_call_start", index, id, name: canonicalName });
            pushEvent({ kind: "tool_call_delta", index, id, argumentsDelta: "{" });
            input = this.blockBuf.slice(headerMatch[0].length);
            this.blockBuf = "";
            this.mode = "stream_args";
            continue;
          }
          // Disallowed tool name or non-object arguments (e.g. custom raw patch string): buffer safely.
          input = this.blockBuf;
          this.blockBuf = "";
          this.mode = "buffered_block";
          this.resetBufferedBlockScan();
          continue;
        }

        // If header grew beyond 512 chars (e.g. `"arguments"` appeared before `"name"`), switch to O(n) buffered recovery
        // immediately before doing any full-buffer scans.
        if (this.blockBuf.length > 512) {
          input = this.blockBuf;
          this.blockBuf = "";
          this.mode = "buffered_block";
          this.resetBufferedBlockScan();
          continue;
        }

        // Non-streaming `<tool_call>` block (e.g. reversed key order or plain text inside tags):
        // O(1) tail pre-check prevents O(N^2) rescans before `</tool_call>` arrives.
        const tailMayClose = this.blockBuf
          .slice(Math.max(0, prevLen - (TOOL_CALL_CLOSE.length - 1)))
          .toLowerCase()
          .includes(closeLower);
        const closeIdx = tailMayClose
          ? findToolCallCloseOutsideJsonStrings(this.blockBuf, 0, true)
          : -1;
        if (closeIdx !== -1) {
          const rawBlock = this.blockBuf.slice(0, closeIdx).trim();
          const parsed = tryParseJsonObject(rawBlock);
          const isAllowedCall = Boolean(
            parsed && typeof parsed.name === "string" && this.isToolAllowed(parsed.name.trim()),
          );
          const tc =
            parsed && isAllowedCall
              ? buildNormalizedToolCall(parsed, this.allowedToolNames, this.customToolNames, this.allDeclaredToolNames)
              : null;
          if (tc || !rawBlock.toLowerCase().includes(openLower)) {
            const after = this.blockBuf.slice(closeIdx + TOOL_CALL_CLOSE.length);
            if (tc) {
              this.emitBufferedToolCall(tc, events, ordered);
            } else if (!this.shouldSuppressDisallowedParsedBlock(parsed)) {
              const rawText = `${TOOL_CALL_OPEN}${this.blockBuf.slice(0, closeIdx)}${TOOL_CALL_CLOSE}`;
              pushText(rawText);
            }
            this.blockBuf = "";
            this.fence.linePrefix = "";
            this.resetInlineCodeState();
            this.mode = "text";
            input = after;
            continue;
          }
        }

        // Nested `<tool_call>` inside non-JSON prose (e.g. `<tool_call>literal<tool_call>{...}`) or after a complete
        // JSON object (omitted `</tool_call>`): hand off immediately to `buffered_block` recovery.
        if (
          this.blockBuf.toLowerCase().includes(openLower) &&
          (!trimmedStart.startsWith("{") || findBalancedJsonObjectEnd(this.blockBuf, 0) !== -1)
        ) {
          input = this.blockBuf;
          this.blockBuf = "";
          this.mode = "buffered_block";
          this.resetBufferedBlockScan();
          continue;
        }
        break;
      }

      if (this.mode === "stream_args" && this.activeCall) {
        const call = this.activeCall;
        let deltaOut = "";
        let finishedAt = -1;
        let queue = input;
        let consumedUpTo = 0;
        let replayRemaining = 0;

        const appendInStringChar = (c: string) => {
          if (c === "\n") deltaOut += "\\n";
          else if (c === "\r") deltaOut += "\\r";
          else if (c === "\t") deltaOut += "\\t";
          else {
            const code = c.charCodeAt(0);
            if (code < 0x20) deltaOut += `\\u${code.toString(16).padStart(4, "0")}`;
            else deltaOut += c;
          }
        };

        let i = 0;
        while (i < queue.length) {
          if (call.pendingQuoteLookahead !== null) {
            const nextCh = queue[i]!;
            if (replayRemaining > 0) {
              replayRemaining -= 1;
            } else {
              call.rawArgs += nextCh;
            }
            call.pendingQuoteLookahead += nextCh;
            i += 1;
            const topBracket = call.bracketStack[call.bracketStack.length - 1] ?? "{";
            const expectingKey = call.expectingKeyStack[call.expectingKeyStack.length - 1] ?? false;
            const verdict = classifyJsonStringQuoteLookahead(call.pendingQuoteLookahead, {
              expectingKey,
              topBracket,
              bracketStack: call.bracketStack,
              hasOuterWrapperBrace: true,
              isEndOfStream: false,
            });
            if (verdict === "need_more") continue;
            const replay = call.pendingQuoteLookahead;
            call.pendingQuoteLookahead = null;
            replayRemaining += replay.length;
            if (verdict === "escape") {
              deltaOut += "\\\"";
              // Stay inString=true and re-process buffered lookahead chars inside the string!
              queue = replay + queue.slice(i);
              consumedUpTo = 0;
              i = 0;
              continue;
            }
            // Genuine closing quote: emit `"` and re-process lookahead outside the string.
            deltaOut += "\"";
            call.inString = false;
            queue = replay + queue.slice(i);
            consumedUpTo = 0;
            i = 0;
            continue;
          }

          const ch = queue[i]!;
          if (replayRemaining > 0) {
            replayRemaining -= 1;
          } else {
            call.rawArgs += ch;
          }
          i += 1;
          if (call.inString) {
            if (call.pendingUnicodeBuf !== null) {
              if (/^[0-9a-fA-F]$/.test(ch)) {
                call.pendingUnicodeBuf += ch;
                if (call.pendingUnicodeBuf.length === 4) {
                  deltaOut += `\\u${call.pendingUnicodeBuf}`;
                  call.pendingUnicodeBuf = null;
                }
                continue;
              }
              // Non-hex after `\u` (e.g. `C:\users\...`, `src\utils\...`): emit escaped `\\u` + buffered hex prefix,
              // then fall through to process `ch` normally inside the string.
              deltaOut += `\\\\u${call.pendingUnicodeBuf}`;
              call.pendingUnicodeBuf = null;
            }
            if (call.escaped) {
              if (ch === "u") {
                call.pendingUnicodeBuf = "";
                call.escaped = false;
              } else {
                deltaOut += defaultToolCallNormalizer.formatJsonBackslashEscape(ch);
                call.escaped = false;
              }
            } else if (ch === "\\") {
              call.escaped = true;
            } else if (ch === "\"") {
              call.pendingQuoteLookahead = "";
            } else {
              appendInStringChar(ch);
            }
            continue;
          }

          if (call.pendingCommaWs.length > 0) {
            if (/\s/.test(ch)) {
              call.pendingCommaWs += ch;
              continue;
            }
            if (ch === "}" || ch === "]") {
              // Drop invalid trailing comma outside strings; keep following whitespace if any.
              call.pendingCommaWs = "";
            } else {
              deltaOut += call.pendingCommaWs;
              call.pendingCommaWs = "";
            }
          }

          if (ch === ",") {
            call.pendingCommaWs = ",";
            if (call.expectingKeyStack.length > 0 && call.bracketStack[call.bracketStack.length - 1] === "{") {
              call.expectingKeyStack[call.expectingKeyStack.length - 1] = true;
            }
            continue;
          }
          if (ch === ":") {
            if (call.expectingKeyStack.length > 0 && call.bracketStack[call.bracketStack.length - 1] === "{") {
              call.expectingKeyStack[call.expectingKeyStack.length - 1] = false;
            }
            deltaOut += ch;
          } else if (ch === "\"") {
            call.inString = true;
            deltaOut += ch;
          } else if (ch === "{") {
            call.argsDepth += 1;
            call.bracketStack.push("{");
            call.expectingKeyStack.push(true);
            deltaOut += ch;
          } else if (ch === "[") {
            call.bracketStack.push("[");
            call.expectingKeyStack.push(false);
            deltaOut += ch;
          } else if (ch === "]") {
            if (call.bracketStack.length > 0 && call.bracketStack[call.bracketStack.length - 1] === "[") {
              call.bracketStack.pop();
              call.expectingKeyStack.pop();
            }
            deltaOut += ch;
          } else if (ch === "}") {
            const hadTopArray = call.bracketStack.length > 0 && call.bracketStack[call.bracketStack.length - 1] === "[";
            while (call.bracketStack.length > 0 && call.bracketStack[call.bracketStack.length - 1] === "[") {
              call.bracketStack.pop();
              call.expectingKeyStack.pop();
              deltaOut += "]";
            }
            if (hadTopArray && call.argsDepth >= 1) {
              const restTrimmed = queue.slice(i).trimStart();
              let leadingBraces = 0;
              let scanB = 0;
              while (scanB < restTrimmed.length && restTrimmed[scanB] === "}") {
                leadingBraces += 1;
                scanB += 1;
                while (scanB < restTrimmed.length && /\s/.test(restTrimmed[scanB]!)) scanB += 1;
              }
              // `}` was a typo for `]` either:
              // - before a sibling key at root `argsDepth === 1` (`{"items":["a","b"},"next":"ok"}`),
              // - before a sibling key at nested `argsDepth >= 2` ONLY when enough `}` remain ahead
              //   to close all open `argsDepth` objects + outer wrapper (`{"outer":{"items":["a","b"},"next":"ok"}}}`),
              //   NOT when `]` was simply omitted before closing the nested object (`{"nested":{"arr":[1},"after":"ok"}}`),
              // - or when enough consecutive `}` remain ahead to close all `argsDepth` + outer wrapper (`{"items":["a","b"}}}`).
              const isNestedCommaTypo =
                restTrimmed.startsWith(",") &&
                (call.argsDepth === 1 || countNetUnquotedClosingBraces(restTrimmed) >= call.argsDepth + 1);
              if (isNestedCommaTypo || leadingBraces >= call.argsDepth + 1) {
                continue;
              }
            }
            call.argsDepth -= 1;
            if (call.bracketStack.length > 0 && call.bracketStack[call.bracketStack.length - 1] === "{") {
              call.bracketStack.pop();
              call.expectingKeyStack.pop();
            }
            deltaOut += ch;
            if (call.argsDepth === 0) {
              finishedAt = i;
              consumedUpTo = i;
              break;
            }
          } else {
            deltaOut += ch;
          }
        }

        if (deltaOut.length > 0) {
          call.streamedArgs += deltaOut;
          pushEvent({ kind: "tool_call_delta", index: call.index, id: call.id, argumentsDelta: deltaOut });
        }

        if (finishedAt >= 0) {
          const parsedObj =
            tryParseJsonObject(call.streamedArgs) ??
            (call.rawArgs ? tryParseJsonObject(call.rawArgs) : null) ??
            {};
          const finalized: NormalizedToolCall = {
            id: call.id,
            name: call.name,
            argumentsJson: call.streamedArgs,
            argsObject: parsedObj,
          };
          pushEvent({ kind: "tool_call_end", index: call.index, call: finalized });
          this.activeCall = null;
          this.blockBuf = "";
          this.resetPostArgsScan();
          this.mode = "post_args";
          input = queue.slice(consumedUpTo);
          continue;
        }
        input = "";
        break;
      }

      if (this.mode === "post_args") {
        // Chunked O(chunk) tail scanner avoids V8 ConsString rope flattening on 400KB+ unclosed trailing prose.
        const prevTail = this.postArgsTailWindow;
        const scanBaseOffset = this.postArgsLen - prevTail.length;
        if (input) {
          this.postArgsChunks.push(input);
          this.postArgsLen += input.length;
        }
        const tailBuf = prevTail + input;
        input = "";
        const tailLower = tailBuf.toLowerCase();
        const relClose = tailLower.indexOf(closeLower);
        const closeIdx = relClose === -1 ? -1 : scanBaseOffset + relClose;
        const relNextOpen = tailLower.indexOf(openLower);
        const nextOpenIdx = relNextOpen === -1 ? -1 : scanBaseOffset + relNextOpen;
        const nextXmlMatch = findNextXmlInvokeStart(tailBuf, 0);
        const nextXmlIdx = nextXmlMatch ? scanBaseOffset + nextXmlMatch.index : -1;
        const relFcA = tailLower.indexOf("<function_calls>");
        const nextFcIdxA = relFcA === -1 ? -1 : scanBaseOffset + relFcA;
        const relFcB = tailLower.indexOf("<antml:function_calls>");
        const nextFcIdxB = relFcB === -1 ? -1 : scanBaseOffset + relFcB;
        let earliestXmlIdx = nextXmlIdx;
        for (const cand of [nextFcIdxA, nextFcIdxB]) {
          if (cand !== -1 && (earliestXmlIdx === -1 || cand < earliestXmlIdx)) earliestXmlIdx = cand;
        }

        if (
          closeIdx !== -1 &&
          (nextOpenIdx === -1 || closeIdx < nextOpenIdx) &&
          (earliestXmlIdx === -1 || closeIdx < earliestXmlIdx)
        ) {
          const fullPost = this.postArgsChunks.join("");
          const after = fullPost.slice(closeIdx + TOOL_CALL_CLOSE.length);
          this.blockBuf = "";
          this.resetPostArgsScan();
          this.fence.linePrefix = "";
          this.resetInlineCodeState();
          this.mode = "text";
          input = after;
          continue;
        }
        if (nextOpenIdx !== -1 && (earliestXmlIdx === -1 || nextOpenIdx < earliestXmlIdx)) {
          // Model omitted `</tool_call>` before starting a second `<tool_call>`: recover cleanly without swallowing it.
          const fullPost = this.postArgsChunks.join("");
          const after = fullPost.slice(nextOpenIdx);
          this.blockBuf = "";
          this.resetPostArgsScan();
          this.fence.linePrefix = "";
          this.resetInlineCodeState();
          this.mode = "text";
          input = after;
          continue;
        }
        if (earliestXmlIdx !== -1) {
          // Model closed `<tool_call>{...}` and drifted into Claude XML (`</parameter></invoke><invoke name="...">...`).
          const fullPost = this.postArgsChunks.join("");
          const after = fullPost.slice(earliestXmlIdx);
          this.blockBuf = "";
          this.resetPostArgsScan();
          this.fence.linePrefix = "";
          this.resetInlineCodeState();
          this.mode = "xml_invoke";
          this.resetXmlInvokeScan();
          input = after;
          continue;
        }
        this.postArgsTailWindow = tailBuf.length > 96 ? tailBuf.slice(-96) : tailBuf;
        break;
      }

      if (this.mode === "xml_invoke") {
        // Fast O(chunk) chunked accumulation once the `<invoke name="...">` opening header has been parsed:
        // avoids repeated `blockBuf += input` V8 ConsString flattening across 100KB-400KB streams.
        const feedXmlBodyChunk = (
          bodyChunk: string,
        ): { matched: boolean; afterInvoke: string; innerBody: string; matchedCloseTag: string } => {
          const prevTail = this.xmlTailWindow;
          const baseOffset = this.xmlBodyLen - prevTail.length;
          if (bodyChunk) {
            this.xmlBodyChunks.push(bodyChunk);
            this.xmlBodyLen += bodyChunk.length;
          }
          const combinedTail = prevTail + bodyChunk;
          const closeMatch = XML_INVOKE_CLOSE_RE.exec(combinedTail);
          if (!closeMatch) {
            this.xmlTailWindow = combinedTail.length > 24 ? combinedTail.slice(-24) : combinedTail;
            return { matched: false, afterInvoke: "", innerBody: "", matchedCloseTag: "" };
          }
          const absCloseIdx = baseOffset + closeMatch.index;
          const fullBody = this.xmlBodyChunks.join("");
          return {
            matched: true,
            innerBody: fullBody.slice(0, absCloseIdx),
            afterInvoke: fullBody.slice(absCloseIdx + closeMatch[0].length),
            matchedCloseTag: closeMatch[0],
          };
        };

        if (this.xmlResolvedHeader) {
          const chunk = input;
          input = "";
          const res = feedXmlBodyChunk(chunk);
          if (!res.matched) break;
          const hdr = this.xmlResolvedHeader;
          this.resetXmlInvokeScan();
          this.blockBuf = "";
          this.fence.linePrefix = "";
          this.resetInlineCodeState();
          this.mode = "text";
          if (!hdr.isAllowedXml && hdr.isKnownDisallowedTool) {
            this.justParsedXmlInvoke = true;
            input = res.afterInvoke;
            continue;
          }
          const tc = parseXmlInvokeBlock(
            hdr.invokeName,
            res.innerBody,
            this.allowedToolNames,
            this.customToolNames,
            false,
            this.allDeclaredToolNames,
          );
          if (tc) {
            this.emitBufferedToolCall(tc, events, ordered);
            this.justParsedXmlInvoke = true;
          } else {
            const rawText = `${hdr.prefixRaw}${res.innerBody}${res.matchedCloseTag}`;
            this.updateMarkdownState(rawText);
            if (rawText.length > 0) {
              pushText(rawText);
            }
          }
          input = res.afterInvoke;
          continue;
        }

        this.blockBuf += input;
        input = "";

        // Optional `<function_calls>` wrapper: wait until `<invoke>` arrives, or bail out to plain text on unexpected prose.
        let bodyWork = this.blockBuf;
        const fcWrap = XML_FUNC_CALLS_OPEN_TAG_RE.exec(bodyWork.slice(0, 64));
        if (fcWrap) {
          const afterWrap = bodyWork.slice(fcWrap[0].length);
          const trimmedAfter = afterWrap.trimStart();
          if (!trimmedAfter) break;
          const lowerAfter = trimmedAfter.slice(0, 32).toLowerCase();
          if (
            !lowerAfter.startsWith("<invoke") &&
            !lowerAfter.startsWith("<antml:invoke") &&
            !"<invoke".startsWith(lowerAfter) &&
            !"<antml:invoke".startsWith(lowerAfter)
          ) {
            const rejectedTag = this.blockBuf.slice(0, fcWrap[0].length);
            const remainder = this.blockBuf.slice(fcWrap[0].length);
            this.blockBuf = "";
            this.resetXmlInvokeScan();
            this.mode = "text";
            this.updateMarkdownState(rejectedTag);
            if (rejectedTag.length > 0) {
              pushText(rejectedTag);
            }
            input = remainder;
            continue;
          }
          bodyWork = trimmedAfter;
        }

        const bodyOffset = this.blockBuf.length - bodyWork.length;
        const headerSlice = bodyWork.length > 512 ? bodyWork.slice(0, 512) : bodyWork;
        const openMatch = XML_INVOKE_OPEN_RE.exec(headerSlice);
        if (!openMatch) {
          const gtIdx = headerSlice.indexOf(">");
          const nextLtIdx = headerSlice.indexOf("<", 1);
          if (nextLtIdx !== -1 && (gtIdx === -1 || nextLtIdx < gtIdx)) {
            const rejectEnd = bodyOffset + nextLtIdx;
            const rejectedTag = this.blockBuf.slice(0, rejectEnd);
            const remainder = this.blockBuf.slice(rejectEnd);
            this.blockBuf = "";
            this.resetXmlInvokeScan();
            this.mode = "text";
            this.updateMarkdownState(rejectedTag);
            if (rejectedTag.length > 0) {
              pushText(rejectedTag);
            }
            input = remainder;
            continue;
          }
          if (gtIdx !== -1 || bodyWork.length > 256) {
            const rejectEnd = gtIdx !== -1 ? bodyOffset + gtIdx + 1 : this.blockBuf.length;
            const rejectedTag = this.blockBuf.slice(0, rejectEnd);
            const remainder = this.blockBuf.slice(rejectEnd);
            this.blockBuf = "";
            this.resetXmlInvokeScan();
            this.mode = "text";
            this.updateMarkdownState(rejectedTag);
            if (rejectedTag.length > 0) {
              pushText(rejectedTag);
            }
            input = remainder;
            continue;
          }
          break;
        }

        const invokeName = (openMatch[1] ?? openMatch[2] ?? "").trim();
        const isAllowedXml =
          Boolean(invokeName) &&
          XML_VALID_TOOL_NAME_RE.test(invokeName) &&
          this.isToolAllowed(invokeName);
        const isKnownDisallowedTool =
          !isAllowedXml &&
          Boolean(invokeName) &&
          XML_VALID_TOOL_NAME_RE.test(invokeName) &&
          this.suppressDisallowedTools &&
          Boolean(this.allDeclaredToolNames?.has(invokeName));
        if (!isAllowedXml && !isKnownDisallowedTool) {
          const rejectEnd = bodyOffset + openMatch.index + openMatch[0].length;
          const rejectedTag = this.blockBuf.slice(0, rejectEnd);
          const remainder = this.blockBuf.slice(rejectEnd);
          this.blockBuf = "";
          this.resetXmlInvokeScan();
          this.mode = "text";
          this.updateMarkdownState(rejectedTag);
          if (rejectedTag.length > 0) {
            pushText(rejectedTag);
          }
          input = remainder;
          continue;
        }

        const absBodyStart = bodyOffset + openMatch.index + openMatch[0].length;
        const prefixRaw = this.blockBuf.slice(0, absBodyStart);
        const initialBody = this.blockBuf.slice(absBodyStart);
        this.blockBuf = "";
        this.xmlResolvedHeader = { invokeName, isAllowedXml, isKnownDisallowedTool, prefixRaw };
        this.xmlBodyChunks = [];
        this.xmlTailWindow = "";
        this.xmlBodyLen = 0;
        const initRes = feedXmlBodyChunk(initialBody);
        if (!initRes.matched) break;
        this.resetXmlInvokeScan();
        this.fence.linePrefix = "";
        this.resetInlineCodeState();
        this.mode = "text";
        if (!isAllowedXml && isKnownDisallowedTool) {
          this.justParsedXmlInvoke = true;
          input = initRes.afterInvoke;
          continue;
        }
        const tc = parseXmlInvokeBlock(
          invokeName,
          initRes.innerBody,
          this.allowedToolNames,
          this.customToolNames,
          false,
          this.allDeclaredToolNames,
        );
        if (tc) {
          this.emitBufferedToolCall(tc, events, ordered);
          this.justParsedXmlInvoke = true;
        } else {
          const rawText = `${prefixRaw}${initRes.innerBody}${initRes.matchedCloseTag}`;
          this.updateMarkdownState(rawText);
          if (rawText.length > 0) {
            pushText(rawText);
          }
        }
        input = initRes.afterInvoke;
        continue;
      }

      if (this.mode === "buffered_block") {
        // Strictly O(n) chunk-level incremental scanner across `bufferedChunks` (zero V8 ConsString
        // flattening and zero O(n^2) `findBalancedJsonObjectEnd` rescans on 200KB-400KB streams).
        if (input) {
          this.bufferedChunks.push(input);
          const scanStr = this.bufferedScanWindow + input;
          const scanBaseOffset = this.bufferedWindowStartOffset;
          input = "";
          const maxHoldTagLen = Math.max(TOOL_CALL_OPEN.length, TOOL_CALL_CLOSE.length);
          const safeScanLimit = Math.max(0, scanStr.length - (maxHoldTagLen - 1));
          let pos = 0;
          while (pos < scanStr.length && this.bufferedFoundCloseIdx === -1) {
            const absPos = scanBaseOffset + pos;
            const ch = scanStr[pos]!;
            if (this.bufferedInString) {
              if (this.bufferedEscaped) {
                this.bufferedEscaped = false;
              } else if (ch === "\\") {
                this.bufferedEscaped = true;
              } else if (ch === "\"") {
                this.bufferedInString = false;
              }
              pos += 1;
              continue;
            }
            if (ch === "<") {
              const remLower = scanStr.slice(pos, pos + maxHoldTagLen).toLowerCase();
              if (remLower.startsWith(closeLower)) {
                if (this.bufferedFirstOpenOutsideStrIdx === -1) {
                  this.bufferedFoundCloseIdx = absPos;
                }
                pos += 1;
                break;
              }
              if (remLower.startsWith(openLower)) {
                if (this.bufferedFirstOpenOutsideStrIdx === -1) {
                  this.bufferedFirstOpenOutsideStrIdx = absPos;
                }
                pos += TOOL_CALL_OPEN.length;
                break;
              }
              if (pos >= safeScanLimit) {
                // Incomplete `<...` prefix at chunk tail: hold in `bufferedScanWindow` for next chunk.
                break;
              }
            } else if (ch === "\"") {
              this.bufferedInString = true;
            } else if (this.bufferedJsonStart === -1) {
              if (!/\s/.test(ch)) {
                if (ch === "{") {
                  this.bufferedJsonStart = absPos;
                  this.bufferedBraceDepth = 1;
                } else {
                  this.bufferedJsonStart = -2;
                }
              }
            } else if (this.bufferedJsonStart >= 0 && this.bufferedBalancedEnd === -1) {
              if (ch === "{") {
                this.bufferedBraceDepth += 1;
              } else if (ch === "}") {
                this.bufferedBraceDepth -= 1;
                if (this.bufferedBraceDepth === 0) {
                  this.bufferedBalancedEnd = absPos + 1;
                }
              }
            }
            pos += 1;
          }
          this.bufferedScanWindow = scanStr.slice(pos);
          this.bufferedWindowStartOffset = scanBaseOffset + pos;
        }
        const closeIdx = this.bufferedFoundCloseIdx;
        if (closeIdx !== -1) {
          // `bufferedFoundCloseIdx` is only set when zero unquoted `<tool_call>` tags preceded `closeIdx`,
          // so any `<tool_call>` inside `rawBlock` is strictly inside a JSON string literal: always finalize
          // and reset `buffered_block` so invalid/undeclared blocks never stall subsequent prose until EOF.
          const fullBuf = this.bufferedChunks.join("");
          const rawBlock = fullBuf.slice(0, closeIdx).trim();
          const parsed = tryParseJsonObject(rawBlock);
          const isAllowedCall = Boolean(
            parsed && typeof parsed.name === "string" && this.isToolAllowed(parsed.name.trim()),
          );
          const tc =
            parsed && isAllowedCall
              ? buildNormalizedToolCall(parsed, this.allowedToolNames, this.customToolNames, this.allDeclaredToolNames)
              : null;
          const after = fullBuf.slice(closeIdx + TOOL_CALL_CLOSE.length);
          if (tc) {
            this.emitBufferedToolCall(tc, events, ordered);
          } else {
            logToolCallParseFailure("stream", rawBlock, parsed, isAllowedCall);
          }
          if (!tc && !this.shouldSuppressDisallowedParsedBlock(parsed)) {
            const rawText = `${TOOL_CALL_OPEN}${fullBuf.slice(0, closeIdx)}${TOOL_CALL_CLOSE}`;
            pushText(rawText);
          }
          this.blockBuf = "";
          this.resetBufferedBlockScan();
          this.fence.linePrefix = "";
          this.resetInlineCodeState();
          this.mode = "text";
          input = after;
          continue;
        }
        // Recover cleanly in O(1) when a model omitted `</tool_call>` after a complete balanced JSON object
        // before starting a second `<tool_call>` outside strings.
        if (
          this.bufferedFirstOpenOutsideStrIdx !== -1 &&
          this.bufferedBalancedEnd !== -1 &&
          this.bufferedFirstOpenOutsideStrIdx >= this.bufferedBalancedEnd
        ) {
          const fullBuf = this.bufferedChunks.join("");
          const balancedEnd = this.bufferedBalancedEnd;
          const balancedSlice = fullBuf.slice(0, balancedEnd).trim();
          const parsedBalanced = tryParseJsonObject(balancedSlice);
          const isAllowedBalanced = Boolean(
            parsedBalanced && typeof parsedBalanced.name === "string" && this.isToolAllowed(parsedBalanced.name.trim()),
          );
          const tcBalanced =
            parsedBalanced && isAllowedBalanced
              ? buildNormalizedToolCall(parsedBalanced, this.allowedToolNames, this.customToolNames, this.allDeclaredToolNames)
              : null;
          let nextPos = balancedEnd;
          const strayClose = XML_STRAY_CLOSING_PREFIX_RE.exec(fullBuf.slice(nextPos));
          if (strayClose) nextPos += strayClose[0].length;
          const after = fullBuf.slice(nextPos);
          if (tcBalanced) {
            this.emitBufferedToolCall(tcBalanced, events, ordered);
          } else if (!this.shouldSuppressDisallowedParsedBlock(parsedBalanced)) {
            const rawText = `${TOOL_CALL_OPEN}${fullBuf.slice(0, balancedEnd)}`;
            pushText(rawText);
          }
          this.blockBuf = "";
          this.resetBufferedBlockScan();
          this.fence.linePrefix = "";
          this.resetInlineCodeState();
          this.mode = "text";
          input = after;
          continue;
        }
        // Recover cleanly when an unclosed literal/non-JSON outer `<tool_call>` precedes a real inner
        // `<tool_call>` (e.g. `<tool_call>literal<tool_call>{"name":"Read",...}</tool_call>`): emit the
        // literal outer prefix up to the inner tag and restart parsing from the inner `<tool_call>` instead of stalling until EOF.
        if (this.bufferedFirstOpenOutsideStrIdx !== -1 && this.bufferedBalancedEnd === -1) {
          const fullBuf = this.bufferedChunks.join("");
          const innerOpenIdx = this.bufferedFirstOpenOutsideStrIdx;
          const rawPrefix = `${TOOL_CALL_OPEN}${fullBuf.slice(0, innerOpenIdx)}`;
          const after = fullBuf.slice(innerOpenIdx);
          pushText(rawPrefix);
          this.blockBuf = "";
          this.resetBufferedBlockScan();
          this.fence.linePrefix = "";
          this.resetInlineCodeState();
          this.mode = "text";
          input = after;
          continue;
        }
        break;
      }
    }

    return { text: textOut, events, ordered };
  }

  /**
   * Flushes any buffered tail at end-of-turn (closing truncated streaming arguments cleanly so
   * protocol adapters never leave an open `tool_use` / `function_call` block unclosed).
   */
  flushIncremental(): {
    remainingText: string;
    events: StreamingToolCallEvent[];
    ordered: StreamingToolCallOrderedItem[];
    truncated?: boolean;
    truncatedMidString?: boolean;
  } {
    const events: StreamingToolCallEvent[] = [];
    const ordered: StreamingToolCallOrderedItem[] = [];
    if (this.mode === "text") {
      const rem = this.pending;
      this.pending = "";
      this.resetInlineCodeState();
      if (rem) ordered.push({ kind: "text", text: rem });
      return { remainingText: rem, events, ordered };
    }
    if (this.mode === "stream_args" && this.activeCall) {
      const call = this.activeCall;
      this.activeCall = null;
      let tail = "";
      if (call.pendingQuoteLookahead !== null) {
        const remQuoteBuf = call.pendingQuoteLookahead;
        call.pendingQuoteLookahead = null;
        const topBracket = call.bracketStack[call.bracketStack.length - 1] ?? "{";
        const expectingKey = call.expectingKeyStack[call.expectingKeyStack.length - 1] ?? false;
        const verdict = classifyJsonStringQuoteLookahead(remQuoteBuf, {
          expectingKey,
          topBracket,
          bracketStack: call.bracketStack,
          hasOuterWrapperBrace: true,
          isEndOfStream: true,
        });
        if (verdict === "close") {
          tail += "\"";
          call.inString = false;
          // Replay lookahead characters that followed the closing quote (e.g. `,"b":true`) through the
          // JSON structural tracker so fields buffered during lookahead are never silently dropped at EOF.
          let replayInString = false;
          let replayEscaped = false;
          for (let ri = 0; ri < remQuoteBuf.length; ri += 1) {
            const rc = remQuoteBuf[ri]!;
            if (call.bracketStack.length === 0) {
              // Arguments object already closed; ignore trailing outer wrapper `}` / `</tool_call>`.
              break;
            }
            if (replayInString) {
              if (replayEscaped) {
                tail += defaultToolCallNormalizer.formatJsonBackslashEscape(rc, remQuoteBuf.slice(ri + 1, ri + 5));
                replayEscaped = false;
              } else if (rc === "\\") {
                replayEscaped = true;
              } else if (rc === "\"") {
                tail += rc;
                replayInString = false;
              } else if (rc === "\n") {
                tail += "\\n";
              } else if (rc === "\r") {
                tail += "\\r";
              } else if (rc === "\t") {
                tail += "\\t";
              } else {
                const code = rc.charCodeAt(0);
                tail += code < 0x20 ? `\\u${code.toString(16).padStart(4, "0")}` : rc;
              }
              continue;
            }
            if (call.pendingCommaWs.length > 0) {
              if (/\s/.test(rc)) {
                call.pendingCommaWs += rc;
                continue;
              }
              if (rc === "}" || rc === "]") {
                call.pendingCommaWs = "";
              } else {
                tail += call.pendingCommaWs;
                call.pendingCommaWs = "";
              }
            }
            if (rc === ",") {
              call.pendingCommaWs = ",";
              if (call.expectingKeyStack.length > 0 && call.bracketStack[call.bracketStack.length - 1] === "{") {
                call.expectingKeyStack[call.expectingKeyStack.length - 1] = true;
              }
              continue;
            }
            if (rc === "\"") {
              replayInString = true;
              tail += rc;
            } else if (rc === "{") {
              call.argsDepth += 1;
              call.bracketStack.push("{");
              call.expectingKeyStack.push(true);
              tail += rc;
            } else if (rc === "[") {
              call.bracketStack.push("[");
              call.expectingKeyStack.push(false);
              tail += rc;
            } else if (rc === "]") {
              if (call.bracketStack[call.bracketStack.length - 1] === "[") {
                call.bracketStack.pop();
                call.expectingKeyStack.pop();
                tail += rc;
              }
            } else if (rc === "}") {
              while (call.bracketStack.length > 0 && call.bracketStack[call.bracketStack.length - 1] === "[") {
                call.bracketStack.pop();
                call.expectingKeyStack.pop();
                tail += "]";
              }
              if (call.bracketStack[call.bracketStack.length - 1] === "{") {
                call.argsDepth = Math.max(0, call.argsDepth - 1);
                call.bracketStack.pop();
                call.expectingKeyStack.pop();
                tail += rc;
              }
            } else if (rc === ":") {
              if (call.expectingKeyStack.length > 0 && call.bracketStack[call.bracketStack.length - 1] === "{") {
                call.expectingKeyStack[call.expectingKeyStack.length - 1] = false;
              }
              tail += rc;
            } else {
              tail += rc;
            }
          }
          if (replayInString) {
            call.inString = true;
            call.escaped = replayEscaped;
          }
        } else {
          tail += "\\\"";
          for (const rc of remQuoteBuf) {
            if (rc === "\"") tail += "\\\"";
            else if (rc === "\\") tail += "\\\\";
            else if (rc === "\n") tail += "\\n";
            else if (rc === "\r") tail += "\\r";
            else if (rc === "\t") tail += "\\t";
            else tail += rc;
          }
        }
      }
      const wasTruncatedMidString = Boolean(call.inString);
      const wasTruncated = Boolean(call.inString || call.bracketStack.length > 0 || call.argsDepth > 0);
      if (call.inString) {
        if (call.pendingUnicodeBuf !== null) {
          tail += `\\\\u${call.pendingUnicodeBuf}`;
          call.pendingUnicodeBuf = null;
        }
        if (call.escaped) tail += "\\\\";
        tail += "\"";
      }
      if (call.bracketStack.length > 0) {
        for (let bi = call.bracketStack.length - 1; bi >= 0; bi -= 1) {
          tail += call.bracketStack[bi] === "[" ? "]" : "}";
        }
      } else if (call.argsDepth > 0) {
        tail += "}".repeat(call.argsDepth);
      }
      if (tail) {
        call.streamedArgs += tail;
        const deltaEv: StreamingToolCallEvent = { kind: "tool_call_delta", index: call.index, id: call.id, argumentsDelta: tail };
        events.push(deltaEv);
        ordered.push(deltaEv);
      }
      const parsedObj =
        tryParseJsonObject(call.streamedArgs) ??
        (call.rawArgs ? tryParseJsonObject(call.rawArgs) : null) ??
        {};
      const endEv: StreamingToolCallEvent = {
        kind: "tool_call_end",
        index: call.index,
        call: {
          id: call.id,
          name: call.name,
          argumentsJson: call.streamedArgs,
          argsObject: parsedObj,
        },
      };
      events.push(endEv);
      ordered.push(endEv);
      this.blockBuf = "";
      this.resetInlineCodeState();
      this.mode = "text";
      return {
        remainingText: "",
        events,
        ordered,
        ...(wasTruncated ? { truncated: true } : {}),
        ...(wasTruncatedMidString ? { truncatedMidString: true } : {}),
      };
    }
    if (this.mode === "post_args") {
      // Ignore trailing outer `}` + stray Claude XML closing tags (`</parameter></invoke></function_calls>`)
      // from the already-closed tool call; recover any trailing tool calls and keep genuine prose.
      const fullPost = this.postArgsChunks.length > 0 ? this.postArgsChunks.join("") : this.blockBuf;
      const rem = fullPost
        .replace(/^\s*\}\s*/, "")
        .replace(XML_STRAY_CLOSING_PREFIX_RE, "")
        .trim();
      this.blockBuf = "";
      this.resetPostArgsScan();
      this.resetInlineCodeState();
      this.mode = "text";
      if (rem) {
        const parsedTail = parseToolCallsFromText(rem, this.allowedToolNames, this.customToolNames, this.allDeclaredToolNames);
        const filteredTailText = this.stripDisallowedBlocksFromText(parsedTail.cleanText).trim();
        if (filteredTailText) ordered.push({ kind: "text", text: filteredTailText });
        for (const tc of parsedTail.toolCalls) {
          if (this.isToolAllowed(tc.name)) {
            this.emitBufferedToolCall(tc, events, ordered);
          }
        }
        return { remainingText: filteredTailText, events, ordered };
      }
      return { remainingText: "", events, ordered };
    }
    if (this.mode === "xml_invoke") {
      const rawXml = this.xmlResolvedHeader
        ? `${this.xmlResolvedHeader.prefixRaw}${this.xmlBodyChunks.join("")}`
        : this.blockBuf;
      this.blockBuf = "";
      this.resetXmlInvokeScan();
      this.resetInlineCodeState();
      this.mode = "text";
      const truncatedInsideParam = /<parameter\b[^>]*>(?![\s\S]*<\/parameter>)/i.test(rawXml);
      if (truncatedInsideParam) {
        return { remainingText: "", events, ordered, truncated: true, truncatedMidString: true };
      }
      const parsedXml = parseToolCallsFromText(rawXml, this.allowedToolNames, this.customToolNames, this.allDeclaredToolNames);
      const filteredXmlText = this.stripDisallowedBlocksFromText(parsedXml.cleanText);
      if (filteredXmlText) ordered.push({ kind: "text", text: filteredXmlText });
      for (const tc of parsedXml.toolCalls) {
        if (this.isToolAllowed(tc.name)) {
          this.emitBufferedToolCall(tc, events, ordered);
        }
      }
      return { remainingText: filteredXmlText, events, ordered, truncated: true };
    }
    // `header` or `buffered_block` truncated without `</tool_call>`
    const rawBuffered =
      this.mode === "buffered_block" && this.bufferedChunks.length > 0
        ? this.bufferedChunks.join("")
        : this.blockBuf;
    let bufInString = false;
    let bufEscaped = false;
    let bufBraceDepth = 0;
    let bufSawBrace = false;
    for (let i = 0; i < rawBuffered.length; i += 1) {
      const ch = rawBuffered[i]!;
      if (bufInString) {
        if (bufEscaped) {
          bufEscaped = false;
        } else if (ch === "\\") {
          bufEscaped = true;
        } else if (ch === "\"") {
          bufInString = false;
        }
      } else if (ch === "\"") {
        bufInString = true;
      } else if (ch === "{") {
        bufSawBrace = true;
        bufBraceDepth += 1;
      } else if (ch === "}" && bufBraceDepth > 0) {
        bufBraceDepth -= 1;
      }
    }
    const bufTruncatedMidString = bufSawBrace && bufInString;
    const bufIncompleteObject = bufSawBrace && bufBraceDepth > 0;
    this.blockBuf = "";
    this.resetBufferedBlockScan();
    this.resetInlineCodeState();
    this.mode = "text";
    if (bufTruncatedMidString) {
      return { remainingText: "", events, ordered, truncated: true, truncatedMidString: true };
    }
    const { cleanText, toolCalls } = parseToolCallsFromText(
      `${TOOL_CALL_OPEN}${rawBuffered}`,
      this.allowedToolNames,
      this.customToolNames,
      this.allDeclaredToolNames,
    );
    const filteredCleanText = this.stripDisallowedBlocksFromText(cleanText).trim();
    if (filteredCleanText) ordered.push({ kind: "text", text: filteredCleanText });
    for (const tc of toolCalls) {
      if (this.isToolAllowed(tc.name)) {
        this.emitBufferedToolCall(tc, events, ordered);
      }
    }
    return {
      remainingText: filteredCleanText,
      events,
      ordered,
      ...(bufIncompleteObject ? { truncated: true } : {}),
    };
  }

  feed(delta: string): string {
    if (!delta) return "";
    if (this.capturing) {
      this.captured += delta;
      return "";
    }
    const combined = this.pending + delta;
    const lower = combined.toLowerCase();
    const openLower = TOOL_CALL_OPEN.toLowerCase();

    // Scan combined while tracking Markdown code fences (``` and ~~~) and inline backticks
    // so `<tool_call>` inside documentation/code examples is never mistaken for a real tool invocation.
    let searchFrom = 0;
    while (searchFrom < combined.length) {
      const idx = lower.indexOf(openLower, searchFrom);
      if (idx === -1) break;
      const prefix = combined.slice(searchFrom, idx);
      this.updateMarkdownState(prefix);
      const isInlineCode = this.inlineCodeTicks > 0;
      const inlineFenceLine = /^\s*(`{3,}|~{3,})/.test(this.fence.linePrefix);
      if (!isInsideOpenFence(this.fence) && !inlineFenceLine && !isInlineCode) {
        const before = combined.slice(0, idx);
        this.capturing = true;
        this.captured = combined.slice(idx);
        this.pending = "";
        return before;
      }
      const skipLen = openLower.length;
      this.updateMarkdownState(combined.slice(idx, idx + skipLen));
      searchFrom = idx + skipLen;
    }

    // Hold back a potential partial prefix of `<tool_call>` (case-insensitive) at the tail of the chunk.
    let holdLen = 0;
    const maxCheck = Math.min(combined.length, openLower.length - 1);
    for (let len = maxCheck; len >= 1; len--) {
      if (openLower.startsWith(lower.slice(lower.length - len))) {
        holdLen = len;
        break;
      }
    }
    const emit = holdLen > 0 ? combined.slice(0, combined.length - holdLen) : combined;
    this.updateMarkdownState(emit.slice(Math.min(searchFrom, emit.length)));
    this.pending = holdLen > 0 ? combined.slice(combined.length - holdLen) : "";
    return emit;
  }

  flush(): { remainingText: string; toolCalls: NormalizedToolCall[] } {
    if (!this.capturing) {
      const rem = this.pending;
      this.pending = "";
      this.resetInlineCodeState();
      return { remainingText: rem, toolCalls: [] };
    }
    const { cleanText, toolCalls } = parseToolCallsFromText(this.captured, this.allowedToolNames, this.customToolNames, this.allDeclaredToolNames);
    this.captured = "";
    this.capturing = false;
    this.resetInlineCodeState();
    return { remainingText: cleanText, toolCalls };
  }
}
