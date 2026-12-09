import { isLikelyCloudToolHijackReply } from "../tool-bridge.js";
import {
  isLikelySoftRefusal,
  isPseudo200ContentFilterPrefix,
  isPseudo200ContentFilterText,
  isPseudo200UsageLimitPrefix,
  isPseudo200UsageLimitText,
  stripToolBridgeMetaPreambleParagraphs,
} from "../upstream-errors.js";

export const HIJACK_GUARD_MAX_BUFFER_CHARS = 600;
export const SOFT_REFUSAL_GUARD_MAX_BUFFER_CHARS = 560;
export const STRUCTURED_OUTPUT_PREAMBLE_MAX_BUFFER_CHARS = 600;

export const EARLY_RELEASE_GUARD_SIGNAL_RE =
  /\b(?:i\s+(?:cannot|can't|won't|am\s+unable|don't\s+have\s+access)|sorry,?\s+i\s+(?:cannot|can't|won't|don't)|apolog|refuse|prompt\s+injection|untrusted|impersonat|pretend|disclaimer|harness|workflow\s+client|running\s+in\s+the\s+cloud|cloud\s+session|aws\s+quick|amazon\s+quick|no\s+(?:local\s+|connected\s+)?devices?|unknown\s+tool|list_outposts|folder_list|file_matches|file_read|file_write|file_edit|file_search|ripgrep|shell_exec|web_search|tool_call|function_calls|outposts?)\b|<\/?(?:tool_call|invoke|antml:invoke|function_calls|antml:function_calls)\b|抱歉|我无法|我不能|我是云端助手|无法访问|无法直接|无法执行|无法使用|无法调用|无法读取|无法操作|访问不了|读取不了|调用不了|执行不了|操作不了|拒绝|安全限制|没有权限|无权限|指令注入|桌面端|本地设备|本地文件夹|本地工具|本地环境|本地命令|云端会话|云端运行|运行在云端|在云端运行|处于云端|位于云端|部署在云端|云端环境|云端模型|云端代理|云端沙盒|系统偏好/i;

export function weightedGuardLen(text: string): number {
  let len = 0;
  for (let i = 0; i < text.length; i += 1) {
    const c = text.charCodeAt(i);
    const isCjk =
      (c >= 0x3000 && c <= 0x303f) ||
      (c >= 0x3400 && c <= 0x9fff) ||
      (c >= 0xf900 && c <= 0xfaff) ||
      (c >= 0xff00 && c <= 0xffef);
    len += isCjk ? 3 : 1;
  }
  return len;
}

export type LeadGuardTextResult =
  | { kind: "buffered" }
  | { kind: "emit"; text: string }
  | { kind: "abort_cloud_tool_hijack"; reason: string }
  | { kind: "abort_soft_refusal"; reason: string };

export type LeadGuardPrefixEofResult =
  | { kind: "abort_quota_limit" }
  | { kind: "abort_content_filter" }
  | { kind: "ok"; emitText?: string; shouldFlushRoutedThinking: boolean };

export type LeadGuardPostEofResult =
  | { kind: "abort_cloud_tool_hijack"; reason: string }
  | { kind: "abort_soft_refusal"; reason: string }
  | { kind: "flush"; bufferedChunks: string[] };

export interface LeadGuardToolCallDrain {
  chunks: string[];
  droppedMetaPreamble: boolean;
}

export interface StreamLeadGuardOptions {
  guardFastCloudToolHijack?: boolean;
  guardSoftRefusal?: boolean;
  guardStructuredOutputToolPreamble?: boolean;
}

/**
 * Pure, timer-free, WS-free lead buffering state machine:
 * 1. Pseudo-200 usage-limit prefix detection (`<= 160` chars)
 * 2. Pseudo-200 built-in content-filter prefix detection (`<= 240` chars)
 * 3. Fast-mode cloud-tool hijack lead guard (`HIJACK_GUARD_MAX_BUFFER_CHARS`)
 * 4. Soft-refusal lead guard (`SOFT_REFUSAL_GUARD_MAX_BUFFER_CHARS`)
 * 5. Structured-output (`json_schema`/`json_object`) pre-cloud-tool conversational preamble guard
 */
export class StreamLeadGuard {
  private usageLimitPrefixBuf = "";
  private usageLimitChecked = false;
  private contentFilterPrefixBuf = "";
  private contentFilterPrefixChecked = false;
  private hijackGuardActive: boolean;
  private hijackGuardBuf = "";
  private softRefusalGuardActive: boolean;
  private softRefusalGuardBuf = "";
  private structuredPreambleGuardActive: boolean;
  private structuredPreambleBuf = "";
  private droppedStructuredPreamble = false;

  constructor(options: StreamLeadGuardOptions) {
    this.hijackGuardActive = Boolean(options.guardFastCloudToolHijack);
    this.softRefusalGuardActive = Boolean(options.guardSoftRefusal && !options.guardFastCloudToolHijack);
    this.structuredPreambleGuardActive = Boolean(options.guardStructuredOutputToolPreamble);
  }

  shouldDeferRoutedThinking(): boolean {
    return (
      !this.usageLimitChecked ||
      this.hijackGuardActive ||
      this.softRefusalGuardActive ||
      this.structuredPreambleGuardActive
    );
  }

  isHijackGuardActive(): boolean {
    return this.hijackGuardActive;
  }

  isPostGuardActive(): boolean {
    return this.hijackGuardActive || this.softRefusalGuardActive;
  }

  getBufferedLength(): number {
    return (
      this.usageLimitPrefixBuf.length +
      this.contentFilterPrefixBuf.length +
      this.hijackGuardBuf.length +
      this.softRefusalGuardBuf.length +
      this.structuredPreambleBuf.length
    );
  }

  hasBufferedText(): boolean {
    return (
      this.usageLimitPrefixBuf.length > 0 ||
      this.contentFilterPrefixBuf.length > 0 ||
      this.hijackGuardBuf.length > 0 ||
      this.softRefusalGuardBuf.length > 0 ||
      this.structuredPreambleBuf.length > 0
    );
  }

  /**
   * When a `json_schema`/`json_object` turn invokes an approved cloud tool (e.g. `file_read_image`
   * or `file_read_pdf`), drop any short conversational filler emitted beforehand (such as
   * `"Let me look at the image."`) so downstream `JSON.parse()` receives pure JSON instead of
   * `"Let me look at the image.{\"color\":\"blue\"}"`.
   */
  discardStructuredOutputPreambleOnCloudTool(): boolean {
    if (!this.structuredPreambleGuardActive) return false;
    const combined =
      this.usageLimitPrefixBuf +
      this.contentFilterPrefixBuf +
      this.hijackGuardBuf +
      this.softRefusalGuardBuf +
      this.structuredPreambleBuf;
    const trimmed = combined.trimStart();
    if (!trimmed) return false;
    if (trimmed.startsWith("{") || trimmed.startsWith("[") || trimmed.startsWith("```")) {
      return false;
    }
    this.usageLimitPrefixBuf = "";
    this.contentFilterPrefixBuf = "";
    this.hijackGuardBuf = "";
    this.softRefusalGuardBuf = "";
    this.structuredPreambleBuf = "";
    this.droppedStructuredPreamble = true;
    return true;
  }

  private feedPostGuard(textPart: string): LeadGuardTextResult {
    if (!textPart) return { kind: "buffered" };
    if (this.hijackGuardActive) {
      this.hijackGuardBuf += textPart;
      if (weightedGuardLen(this.hijackGuardBuf) >= HIJACK_GUARD_MAX_BUFFER_CHARS) {
        if (isLikelyCloudToolHijackReply(this.hijackGuardBuf)) {
          return {
            kind: "abort_cloud_tool_hijack",
            reason: "AWS Quick fast mode emitted cloud-tool hijack refusal instead of client <tool_call>.",
          };
        }
        if (isLikelySoftRefusal(this.hijackGuardBuf)) {
          return {
            kind: "abort_soft_refusal",
            reason: "AWS Quick emitted local-device/identity soft refusal instead of client <tool_call>.",
          };
        }
        this.hijackGuardActive = false;
        const flushed = this.hijackGuardBuf;
        this.hijackGuardBuf = "";
        return flushed ? { kind: "emit", text: flushed } : { kind: "buffered" };
      }
      const trimmedWeighted = weightedGuardLen(this.hijackGuardBuf.trim());
      if (
        (trimmedWeighted >= 160 || (/\n/.test(this.hijackGuardBuf) && trimmedWeighted >= 90)) &&
        (!/[`~]{3}/.test(this.hijackGuardBuf) || trimmedWeighted >= 220) &&
        !isLikelyCloudToolHijackReply(this.hijackGuardBuf) &&
        !isLikelySoftRefusal(this.hijackGuardBuf) &&
        !EARLY_RELEASE_GUARD_SIGNAL_RE.test(this.hijackGuardBuf)
      ) {
        this.hijackGuardActive = false;
        const flushed = this.hijackGuardBuf;
        this.hijackGuardBuf = "";
        return flushed ? { kind: "emit", text: flushed } : { kind: "buffered" };
      }
      return { kind: "buffered" };
    }
    if (this.softRefusalGuardActive) {
      this.softRefusalGuardBuf += textPart;
      if (weightedGuardLen(this.softRefusalGuardBuf) >= SOFT_REFUSAL_GUARD_MAX_BUFFER_CHARS) {
        if (isLikelySoftRefusal(this.softRefusalGuardBuf)) {
          return {
            kind: "abort_soft_refusal",
            reason: "AWS Quick emitted local-device/identity soft refusal instead of client <tool_call>.",
          };
        }
        this.softRefusalGuardActive = false;
        const flushed = this.softRefusalGuardBuf;
        this.softRefusalGuardBuf = "";
        return flushed ? { kind: "emit", text: flushed } : { kind: "buffered" };
      }
      // Fast TTFT release once weighted prose clears threshold (>=160 weighted units, or >=90 with a newline
      // anywhere in the buffered text; fenced code blocks release at >=220 weighted units), with zero refusal/cloud-tool/tool-tag cues.
      const trimmedWeighted = weightedGuardLen(this.softRefusalGuardBuf.trim());
      if (
        (trimmedWeighted >= 160 || (/\n/.test(this.softRefusalGuardBuf) && trimmedWeighted >= 90)) &&
        (!/[`~]{3}/.test(this.softRefusalGuardBuf) || trimmedWeighted >= 220) &&
        !isLikelySoftRefusal(this.softRefusalGuardBuf) &&
        !EARLY_RELEASE_GUARD_SIGNAL_RE.test(this.softRefusalGuardBuf)
      ) {
        this.softRefusalGuardActive = false;
        const flushed = this.softRefusalGuardBuf;
        this.softRefusalGuardBuf = "";
        return flushed ? { kind: "emit", text: flushed } : { kind: "buffered" };
      }
      return { kind: "buffered" };
    }
    if (this.structuredPreambleGuardActive) {
      this.structuredPreambleBuf += textPart;
      const trimmed = this.structuredPreambleBuf.trimStart();
      if (
        trimmed.startsWith("{") ||
        trimmed.startsWith("[") ||
        trimmed.startsWith("```") ||
        this.structuredPreambleBuf.length >= STRUCTURED_OUTPUT_PREAMBLE_MAX_BUFFER_CHARS
      ) {
        this.structuredPreambleGuardActive = false;
        const flushed = this.droppedStructuredPreamble ? trimmed : this.structuredPreambleBuf;
        this.structuredPreambleBuf = "";
        this.droppedStructuredPreamble = false;
        return { kind: "emit", text: flushed };
      }
      return { kind: "buffered" };
    }
    return { kind: "emit", text: textPart };
  }

  private feedContentFilterStage(textPart: string): LeadGuardTextResult {
    if (!textPart) return { kind: "buffered" };
    if (!this.contentFilterPrefixChecked) {
      this.contentFilterPrefixBuf += textPart;
      const mightBeBuiltInFilter =
        this.contentFilterPrefixBuf.length <= 240 &&
        (isPseudo200ContentFilterPrefix(this.contentFilterPrefixBuf) ||
          isPseudo200ContentFilterText(this.contentFilterPrefixBuf));
      if (mightBeBuiltInFilter) return { kind: "buffered" };
      this.contentFilterPrefixChecked = true;
      const flushed = this.contentFilterPrefixBuf;
      this.contentFilterPrefixBuf = "";
      return this.feedPostGuard(flushed);
    }
    return this.feedPostGuard(textPart);
  }

  feedText(chunk: string): LeadGuardTextResult {
    if (!chunk) return { kind: "buffered" };
    if (!this.usageLimitChecked) {
      this.usageLimitPrefixBuf += chunk;
      const mightBePseudoLimit =
        this.usageLimitPrefixBuf.length <= 160 &&
        (isPseudo200UsageLimitPrefix(this.usageLimitPrefixBuf) ||
          isPseudo200UsageLimitText(this.usageLimitPrefixBuf));
      if (mightBePseudoLimit) return { kind: "buffered" };
      this.usageLimitChecked = true;
      const flushed = this.usageLimitPrefixBuf;
      this.usageLimitPrefixBuf = "";
      return this.feedContentFilterStage(flushed);
    }
    return this.feedContentFilterStage(chunk);
  }

  markUsageLimitChecked(): void {
    this.usageLimitChecked = true;
  }

  /**
   * Drains usage-limit + content-filter prefix buffers when real `thinking_delta` arrives.
   * Always clears both prefix buffers (even if whitespace-only), while ONLY setting
   * `contentFilterPrefixChecked = true` and invoking post-guard if `flushed.trim()` is non-empty.
   */
  drainPrefixesOnThinking(): LeadGuardTextResult {
    if (!this.usageLimitPrefixBuf && !this.contentFilterPrefixBuf) {
      return { kind: "buffered" };
    }
    const flushed = this.usageLimitPrefixBuf + this.contentFilterPrefixBuf;
    this.usageLimitPrefixBuf = "";
    this.contentFilterPrefixBuf = "";
    if (!flushed.trim()) {
      return { kind: "buffered" };
    }
    this.contentFilterPrefixChecked = true;
    return this.feedPostGuard(flushed);
  }

  drainBeforeToolCall(): LeadGuardToolCallDrain {
    const chunks: string[] = [];
    let droppedMetaPreamble = false;
    if (this.hijackGuardActive || this.hijackGuardBuf) {
      if (this.hijackGuardBuf) {
        const filtered = stripToolBridgeMetaPreambleParagraphs(this.hijackGuardBuf);
        this.hijackGuardActive = false;
        if (filtered.droppedAny) {
          this.hijackGuardBuf = "";
          droppedMetaPreamble = true;
          if (filtered.text) chunks.push(filtered.text);
        } else {
          const flushed = this.hijackGuardBuf;
          this.hijackGuardBuf = "";
          chunks.push(flushed);
        }
      } else {
        this.hijackGuardActive = false;
      }
    }
    if (this.softRefusalGuardActive || this.softRefusalGuardBuf) {
      if (this.softRefusalGuardBuf) {
        const filtered = stripToolBridgeMetaPreambleParagraphs(this.softRefusalGuardBuf);
        this.softRefusalGuardActive = false;
        if (filtered.droppedAny) {
          this.softRefusalGuardBuf = "";
          droppedMetaPreamble = true;
          if (filtered.text) chunks.push(filtered.text);
        } else {
          const flushed = this.softRefusalGuardBuf;
          this.softRefusalGuardBuf = "";
          chunks.push(flushed);
        }
      } else {
        this.softRefusalGuardActive = false;
      }
    }
    if (this.structuredPreambleGuardActive || this.structuredPreambleBuf) {
      this.structuredPreambleGuardActive = false;
      if (this.structuredPreambleBuf) {
        chunks.push(this.droppedStructuredPreamble ? this.structuredPreambleBuf.trimStart() : this.structuredPreambleBuf);
        this.structuredPreambleBuf = "";
        this.droppedStructuredPreamble = false;
      }
    }
    if (this.usageLimitPrefixBuf || this.contentFilterPrefixBuf) {
      this.usageLimitChecked = true;
      this.contentFilterPrefixChecked = true;
      const rawFlushed = this.usageLimitPrefixBuf + this.contentFilterPrefixBuf;
      this.usageLimitPrefixBuf = "";
      this.contentFilterPrefixBuf = "";
      const filtered = stripToolBridgeMetaPreambleParagraphs(
        droppedMetaPreamble ? rawFlushed.trimStart() : rawFlushed,
      );
      if (filtered.text) chunks.push(filtered.text);
    } else {
      this.usageLimitChecked = true;
      this.contentFilterPrefixChecked = true;
    }
    return { chunks, droppedMetaPreamble };
  }

  finalizePrefixesAtEof(opts: { sawRealThinking: boolean; hasEmittedToolCall: boolean }): LeadGuardPrefixEofResult {
    if (this.usageLimitPrefixBuf) {
      if (!opts.sawRealThinking && !opts.hasEmittedToolCall && isPseudo200UsageLimitText(this.usageLimitPrefixBuf)) {
        this.usageLimitPrefixBuf = "";
        return { kind: "abort_quota_limit" };
      }
      this.usageLimitChecked = true;
      const flushed = this.usageLimitPrefixBuf;
      this.usageLimitPrefixBuf = "";
      this.contentFilterPrefixBuf = flushed + this.contentFilterPrefixBuf;
    } else {
      this.usageLimitChecked = true;
    }
    if (this.contentFilterPrefixBuf) {
      if (!opts.hasEmittedToolCall && isPseudo200ContentFilterText(this.contentFilterPrefixBuf)) {
        this.contentFilterPrefixBuf = "";
        return { kind: "abort_content_filter" };
      }
      this.contentFilterPrefixChecked = true;
      const flushed = this.contentFilterPrefixBuf;
      this.contentFilterPrefixBuf = "";
      if (this.hijackGuardActive) {
        this.hijackGuardBuf += flushed;
        return { kind: "ok", shouldFlushRoutedThinking: false };
      }
      if (this.softRefusalGuardActive) {
        this.softRefusalGuardBuf += flushed;
        return { kind: "ok", shouldFlushRoutedThinking: false };
      }
      return { kind: "ok", emitText: flushed, shouldFlushRoutedThinking: true };
    }
    this.contentFilterPrefixChecked = true;
    return {
      kind: "ok",
      shouldFlushRoutedThinking: !this.hijackGuardActive && !this.softRefusalGuardActive,
    };
  }

  finalizePostGuardWithTail(deferredTail: string): LeadGuardPostEofResult {
    const combinedGuarded = (this.hijackGuardActive ? this.hijackGuardBuf : this.softRefusalGuardBuf) + deferredTail;
    if (this.hijackGuardActive && isLikelyCloudToolHijackReply(combinedGuarded)) {
      return {
        kind: "abort_cloud_tool_hijack",
        reason: "AWS Quick fast mode emitted cloud-tool hijack refusal instead of client <tool_call>.",
      };
    }
    if (isLikelySoftRefusal(combinedGuarded)) {
      return {
        kind: "abort_soft_refusal",
        reason: "AWS Quick emitted local-device/identity soft refusal instead of client <tool_call>.",
      };
    }
    return { kind: "flush", bufferedChunks: this.flushPostGuardBuffers() };
  }

  flushPostGuardBuffers(): string[] {
    const flushed: string[] = [];
    if (this.hijackGuardActive || this.hijackGuardBuf) {
      this.hijackGuardActive = false;
      if (this.hijackGuardBuf) {
        flushed.push(this.hijackGuardBuf);
        this.hijackGuardBuf = "";
      }
    }
    if (this.softRefusalGuardActive || this.softRefusalGuardBuf) {
      this.softRefusalGuardActive = false;
      if (this.softRefusalGuardBuf) {
        flushed.push(this.softRefusalGuardBuf);
        this.softRefusalGuardBuf = "";
      }
    }
    if (this.structuredPreambleGuardActive || this.structuredPreambleBuf) {
      this.structuredPreambleGuardActive = false;
      if (this.structuredPreambleBuf) {
        flushed.push(this.droppedStructuredPreamble ? this.structuredPreambleBuf.trimStart() : this.structuredPreambleBuf);
        this.structuredPreambleBuf = "";
        this.droppedStructuredPreamble = false;
      }
    }
    return flushed;
  }

  clearContentFilterBuffer(): void {
    this.contentFilterPrefixBuf = "";
  }

  resetAll(): void {
    this.hijackGuardActive = false;
    this.hijackGuardBuf = "";
    this.softRefusalGuardActive = false;
    this.softRefusalGuardBuf = "";
    this.structuredPreambleGuardActive = false;
    this.structuredPreambleBuf = "";
    this.droppedStructuredPreamble = false;
    this.usageLimitPrefixBuf = "";
    this.contentFilterPrefixBuf = "";
  }
}
