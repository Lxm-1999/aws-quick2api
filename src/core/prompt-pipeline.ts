import {
  jsonStringUtf8Bytes,
  MIN_FINAL_TEXT_ROOM_BYTES,
  MAX_INLINE_CUSTOM_PROMPT_BYTES,
} from "./media-utils.js";
import {
  defaultSystemPromptStrategyRegistry,
  runIdeBoilerplateTrim,
  type SystemPromptStrategyRegistry,
} from "./system-prompt-strategies.js";
import {
  buildFastClientToolPromptReminder,
  compactOverflowingSystemPromptForCustomSlot,
  normalizeSystemReminderTagsForUpstream,
  stripHighRiskClientHeaders,
} from "./tool-bridge.js";
import type { NormalizedTool, SanitizeClientSystemPromptMode } from "./types.js";

/**
 * Pluggable, deterministically ordered prompt-processing pipeline.
 *
 * Inspired by clean gateway/strategy separation:
 * - Every transformation is an explicit, named, toggleable stage with fail-fast registration validation.
 * - Default Attempt-1 user prompts (`user_message.text`) are NEVER mutated; transient retry notes
 *   are strictly non-stacking and applied only after an actual upstream hijack/refusal trigger.
 */
export interface PromptPipelineContext {
  readonly rawSystemPrompt: string;
  /** Mutable working structured-output rule (may be compacted under single-frame budget pressure). */
  structuredOutputPrompt: string;
  readonly toolBridgePrompt: string;
  readonly sanitizeMode: SanitizeClientSystemPromptMode;
  readonly hasActiveClientTools: boolean;
  readonly forceStripSystemPrompt: boolean;
  readonly slotId?: string;
  /** Mutable working system prompt text transformed across stages. */
  sysText: string;
  /** Trace of stages that actually modified `sysText` or `structuredOutputPrompt`, for observability & telemetry. */
  appliedStages: string[];
  /** Runtime stage failures/timeouts, always recorded instead of silently swallowed. */
  stageFailures: PromptStageFailure[];
  /** Non-empty when compaction reduced an overflowing/bloated system prompt. */
  compactionEvent?: {
    reason: "ide_boilerplate_trimmed" | "whitelist_ide_diet" | "single_frame_budget";
    beforeBytes: number;
    afterBytes: number;
    maxSysBytes?: number;
  };
}

function compactStructuredOutputPromptToBudget(structRule: string, maxBytes: number): string {
  if (!structRule || maxBytes <= 0) return "";
  if (jsonStringUtf8Bytes(structRule) <= maxBytes) return structRule;

  // Step 1: Minify any embedded pretty-printed JSON schema object and strip redundant indentation/blank lines.
  let minified = structRule;
  const firstBrace = minified.indexOf("{");
  const lastBrace = minified.lastIndexOf("}");
  if (firstBrace !== -1 && lastBrace > firstBrace) {
    const candidate = minified.slice(firstBrace, lastBrace + 1);
    try {
      const parsed = JSON.parse(candidate);
      minified = `${minified.slice(0, firstBrace)}${JSON.stringify(parsed)}${minified.slice(lastBrace + 1)}`;
    } catch {
      // Not a standalone JSON block; fall through to whitespace compaction
    }
  }
  minified = minified
    .replace(/\r\n/g, "\n")
    .replace(/\n[ \t]+/g, "\n")
    .replace(/[ \t]{2,}/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

  if (jsonStringUtf8Bytes(minified) <= maxBytes) return minified;

  // Step 2: Still above budget — truncate safely while preserving a clear JSON-output directive.
  const suffix =
    "\n[... JSON schema truncated to fit single-frame budget; output a single strictly valid JSON value matching the fields above ...]";
  const suffixBytes = jsonStringUtf8Bytes(suffix);
  const headBudget = maxBytes - suffixBytes - 32;
  if (headBudget <= 64) {
    const fallbackNote = "Output ONLY a single strictly valid JSON value matching the requested schema.";
    return jsonStringUtf8Bytes(fallbackNote) <= maxBytes ? fallbackNote : fallbackNote.slice(0, Math.max(0, maxBytes));
  }

  let end = 0;
  let bytes = 0;
  while (end < minified.length) {
    const c0 = minified.charCodeAt(end);
    const step =
      c0 >= 0xd800 &&
      c0 <= 0xdbff &&
      end + 1 < minified.length &&
      minified.charCodeAt(end + 1) >= 0xdc00 &&
      minified.charCodeAt(end + 1) <= 0xdfff
        ? 2
        : 1;
    const glyph = minified.slice(end, end + step);
    const chBytes = jsonStringUtf8Bytes(glyph) - 2;
    if (bytes + chBytes > headBudget) break;
    bytes += chBytes;
    end += step;
  }
  return `${minified.slice(0, end).trimEnd()}${suffix}`;
}

function applySingleFrameBudgetToContext(ctx: PromptPipelineContext): void {
  const measureTotal = () =>
    jsonStringUtf8Bytes(
      [ctx.sysText, ctx.structuredOutputPrompt, ctx.toolBridgePrompt].filter(Boolean).join("\n\n"),
    );

  // NOTE: the ceiling is not a constant. A real ZCode session ships 44,429B of system prompt plus
  // 9,700B of tool bridge = 54,129B, which is over the 44KB constant but comfortably inside a single
  // 62KB frame. Using the constant clamped the prompt on EVERY request (5 consecutive
  // `system_prompt_overflow_compacted` events in one turn batch) and cut skill/rule text the model
  // needed. `resolveInlineCustomPromptCap` returns the relaxed ceiling only when the client actually
  // sends a prompt that large, so ordinary callers keep the conservative limit.
  const beforeTotalBytes = measureTotal();
  const capBytes = MAX_INLINE_CUSTOM_PROMPT_BYTES;
  if (beforeTotalBytes <= capBytes) return;

  const beforeSysBytes = ctx.sysText ? jsonStringUtf8Bytes(ctx.sysText) : 0;
  let compactedSys = false;
  let maxSysBytesUsed: number | undefined;

  if (ctx.sysText) {
    const reservedNonSysBytes =
      jsonStringUtf8Bytes([ctx.structuredOutputPrompt, ctx.toolBridgePrompt].filter(Boolean).join("\n\n")) + 128;
    const maxSysBytes = Math.max(2_048, capBytes - MIN_FINAL_TEXT_ROOM_BYTES - reservedNonSysBytes);
    const compacted = compactOverflowingSystemPromptForCustomSlot(ctx.sysText, maxSysBytes);
    if (compacted !== ctx.sysText) {
      ctx.sysText = compacted;
      compactedSys = true;
      maxSysBytesUsed = maxSysBytes;
    }
  }

  let compactedStruct = false;
  if (measureTotal() > capBytes && ctx.structuredOutputPrompt) {
    const otherBytes = jsonStringUtf8Bytes([ctx.sysText, ctx.toolBridgePrompt].filter(Boolean).join("\n\n")) + 128;
    const structBudget = Math.max(512, capBytes - MIN_FINAL_TEXT_ROOM_BYTES - otherBytes);
    const compacted = compactStructuredOutputPromptToBudget(ctx.structuredOutputPrompt, structBudget);
    if (compacted !== ctx.structuredOutputPrompt) {
      ctx.structuredOutputPrompt = compacted;
      compactedStruct = true;
    }
  }

  // If sysText still pushes total above the ceiling (e.g. non-sys parts were large so maxSysBytes
  // floored at 2048), tighten sysText down to the remaining headroom. Use the SAME `capBytes` as the
  // first gate: a fixed 44KB here used to re-compress a prompt the relaxed cap (57KB) had already
  // admitted, cutting 50KB system prompts down to ~41KB on every request.
  if (measureTotal() > capBytes && ctx.sysText) {
    const nonSysBytes = jsonStringUtf8Bytes([ctx.structuredOutputPrompt, ctx.toolBridgePrompt].filter(Boolean).join("\n\n")) + 128;
    const tightSysBudget = Math.max(512, capBytes - nonSysBytes);
    const tighter = compactOverflowingSystemPromptForCustomSlot(ctx.sysText, tightSysBudget);
    if (tighter !== ctx.sysText) {
      ctx.sysText = tighter;
      compactedSys = true;
      maxSysBytesUsed = tightSysBudget;
    }
  }

  if (compactedStruct) {
    ctx.compactionEvent = {
      reason: "single_frame_budget",
      beforeBytes: beforeTotalBytes,
      afterBytes: measureTotal(),
      ...(maxSysBytesUsed !== undefined ? { maxSysBytes: maxSysBytesUsed } : {}),
    };
  } else if (compactedSys) {
    ctx.compactionEvent = {
      reason: "single_frame_budget",
      beforeBytes: beforeSysBytes,
      afterBytes: jsonStringUtf8Bytes(ctx.sysText),
      ...(maxSysBytesUsed !== undefined ? { maxSysBytes: maxSysBytesUsed } : {}),
    };
  }
}

/**
 * `enhancement` stages are best-effort: a throw/timeout is traced and skipped so one bad stage
 * never takes down the request. `safety` stages are mandatory: a failure rejects the request
 * rather than sending unprocessed text upstream.
 */
export type PromptStageFailurePolicy = "enhancement" | "safety";

export interface PromptPipelineStage {
  readonly name: string;
  readonly phase: "pre_sanitize" | "sanitize" | "budget";
  readonly enabled: (ctx: PromptPipelineContext) => boolean;
  readonly apply: (ctx: PromptPipelineContext) => void;
  /** Defaults to `enhancement`; safety-critical stages must opt into `safety`. */
  readonly failurePolicy?: PromptStageFailurePolicy;
}

export interface PromptStageFailure {
  readonly stage: string;
  readonly policy: PromptStageFailurePolicy;
  readonly reason: "threw" | "timeout";
  readonly message: string;
  readonly durationMs: number;
}

export interface PromptPipelineResult {
  customPrompt: string | null;
  effectiveSystemPromptChars: number;
  appliedStages: string[];
  stageFailures: PromptStageFailure[];
  compactionEvent?: PromptPipelineContext["compactionEvent"];
}

/** Default wall-clock cap per stage; a stage that exceeds it is treated as a failure. */
export const DEFAULT_PROMPT_STAGE_TIMEOUT_MS = 50;

function nowMs(): number {
  return typeof performance !== "undefined" && typeof performance.now === "function"
    ? performance.now()
    : Date.now();
}

export class PromptPipeline {
  private readonly stages: PromptPipelineStage[] = [];
  private readonly stageNames = new Set<string>();
  private readonly strategyRegistry: SystemPromptStrategyRegistry;
  private readonly stageTimeoutMs: number;

  constructor(
    strategyRegistry: SystemPromptStrategyRegistry = defaultSystemPromptStrategyRegistry,
    opts: { stageTimeoutMs?: number } = {},
  ) {
    this.strategyRegistry = strategyRegistry;
    this.stageTimeoutMs = Number.isFinite(opts.stageTimeoutMs) && opts.stageTimeoutMs! > 0
      ? opts.stageTimeoutMs!
      : DEFAULT_PROMPT_STAGE_TIMEOUT_MS;
  }

  /**
   * Apply one stage with full snapshot rollback. Enhancement failures are traced and skipped;
   * safety failures abort the pipeline so nothing unprocessed reaches the upstream.
   * Synchronous stages cannot be pre-empted mid-call, so a slow stage is detected after it returns
   * and recorded as a timeout rather than silently accepted.
   */
  private applyStage(stage: PromptPipelineStage, ctx: PromptPipelineContext): void {
    const policy = stage.failurePolicy ?? "enhancement";
    const snapSys = ctx.sysText;
    const snapStruct = ctx.structuredOutputPrompt;
    const snapCompaction = ctx.compactionEvent;
    const started = nowMs();
    try {
      stage.apply(ctx);
      const durationMs = nowMs() - started;
      // Budget stages (compaction) are CORRECTNESS-critical and are deliberately NOT timed:
      // squeezing a 196KB prompt into the 44KB custom_prompt slot routinely takes longer than the
      // 50ms enhancement budget, and rolling a completed compaction back leaves the prompt over
      // budget (measured: 196KB Auto-Mode prompt stayed at 54728B instead of compacting).
      const timed = stage.phase !== "budget";
      if (timed && durationMs > this.stageTimeoutMs) {
        ctx.sysText = snapSys;
        ctx.structuredOutputPrompt = snapStruct;
        ctx.compactionEvent = snapCompaction;
        ctx.stageFailures.push({
          stage: stage.name,
          policy,
          reason: "timeout",
          message: `stage exceeded ${this.stageTimeoutMs}ms`,
          durationMs,
        });
        if (policy === "safety") throw new Error(`PromptPipeline safety stage '${stage.name}' timed out.`);
      }
    } catch (err) {
      ctx.sysText = snapSys;
      ctx.structuredOutputPrompt = snapStruct;
      ctx.compactionEvent = snapCompaction;
      if (!ctx.stageFailures.some((f) => f.stage === stage.name && f.reason === "timeout")) {
        ctx.stageFailures.push({
          stage: stage.name,
          policy,
          reason: "threw",
          message: err instanceof Error ? err.message : String(err),
          durationMs: nowMs() - started,
        });
      }
      if (policy === "safety") {
        throw Object.assign(
          new Error(`PromptPipeline safety stage '${stage.name}' failed: ${err instanceof Error ? err.message : String(err)}`),
          { stageFailure: ctx.stageFailures[ctx.stageFailures.length - 1] },
        );
      }
    }
  }

  registerStage(stage: PromptPipelineStage): this {
    const name = stage?.name?.trim();
    if (!name) {
      throw new Error("PromptPipeline stage requires a non-empty `name`.");
    }
    if (this.stageNames.has(name)) {
      throw new Error(`PromptPipeline duplicate stage name '${name}'.`);
    }
    if (typeof stage.enabled !== "function" || typeof stage.apply !== "function") {
      throw new Error(`PromptPipeline stage '${name}' must provide callable enabled() and apply() hooks.`);
    }
    this.stageNames.add(name);
    this.stages.push({ ...stage, name });
    return this;
  }

  registeredStageNames(): string[] {
    return this.stages.map((s) => s.name);
  }

  run(input: {
    rawSystemPrompt?: string;
    structuredOutputPrompt?: string;
    toolBridgePrompt?: string;
    sanitizeMode: SanitizeClientSystemPromptMode;
    hasActiveClientTools: boolean;
    forceStripSystemPrompt?: boolean;
    slotId?: string;
    disabledStages?: ReadonlySet<string>;
  }): PromptPipelineResult {
    const structRule = input.structuredOutputPrompt?.trim() || "";
    const toolBridgePrompt = input.toolBridgePrompt || "";

    if (input.sanitizeMode === "strip" || input.forceStripSystemPrompt) {
      const stripStrategy = this.strategyRegistry.resolve("strip");
      const stripped = stripStrategy.transform({
        sysText: input.rawSystemPrompt?.trim() || "",
        rawSystemPrompt: input.rawSystemPrompt || "",
        hasTools: input.hasActiveClientTools,
        preserveDeferredToolSearch: Boolean(input.forceStripSystemPrompt && input.sanitizeMode !== "strip"),
      });
      const stripCtx: PromptPipelineContext = {
        rawSystemPrompt: input.rawSystemPrompt?.trim() || "",
        structuredOutputPrompt: structRule,
        toolBridgePrompt,
        sanitizeMode: input.sanitizeMode,
        hasActiveClientTools: input.hasActiveClientTools,
        forceStripSystemPrompt: Boolean(input.forceStripSystemPrompt),
        slotId: input.slotId,
        sysText: stripped.sysText,
        appliedStages: ["strip_system_prompt"],
        stageFailures: [],
      };
      if (!input.disabledStages?.has("single_frame_budget_compact")) {
        const beforeSys = stripCtx.sysText;
        const beforeStruct = stripCtx.structuredOutputPrompt;
        this.applyStage(
          { name: "single_frame_budget_compact", phase: "budget", enabled: () => true, apply: applySingleFrameBudgetToContext },
          stripCtx,
        );
        if (stripCtx.sysText !== beforeSys || stripCtx.structuredOutputPrompt !== beforeStruct) {
          stripCtx.appliedStages.push("single_frame_budget_compact");
        }
      }
      const parts: string[] = [];
      let effectiveSystemPromptChars = 0;
      if (stripCtx.sysText) {
        effectiveSystemPromptChars += stripCtx.sysText.length;
        parts.push(stripCtx.sysText);
      }
      if (stripCtx.structuredOutputPrompt) {
        effectiveSystemPromptChars += stripCtx.structuredOutputPrompt.length;
        parts.push(stripCtx.structuredOutputPrompt);
      }
      if (toolBridgePrompt) parts.push(toolBridgePrompt);
      return {
        customPrompt: parts.length > 0 ? parts.join("\n\n") : null,
        effectiveSystemPromptChars,
        appliedStages: stripCtx.appliedStages,
        stageFailures: stripCtx.stageFailures,
        ...(stripCtx.compactionEvent ? { compactionEvent: stripCtx.compactionEvent } : {}),
      };
    }

    const rawSys = input.rawSystemPrompt?.trim() || "";
    const ctx: PromptPipelineContext = {
      rawSystemPrompt: rawSys,
      structuredOutputPrompt: structRule,
      toolBridgePrompt,
      sanitizeMode: input.sanitizeMode,
      hasActiveClientTools: input.hasActiveClientTools,
      forceStripSystemPrompt: Boolean(input.forceStripSystemPrompt),
      slotId: input.slotId,
      sysText: rawSys,
      appliedStages: [],
      stageFailures: [],
    };

    if (ctx.sysText || ctx.structuredOutputPrompt || ctx.toolBridgePrompt) {
      for (const stage of this.stages) {
        if (input.disabledStages?.has(stage.name)) continue;
        if (!stage.enabled(ctx)) continue;
        const beforeSys = ctx.sysText;
        const beforeStruct = ctx.structuredOutputPrompt;
        this.applyStage(stage, ctx);
        if (ctx.sysText !== beforeSys || ctx.structuredOutputPrompt !== beforeStruct) {
          ctx.appliedStages.push(stage.name);
        }
      }
    }

    const parts: string[] = [];
    let effectiveSystemPromptChars = 0;
    if (ctx.sysText) {
      effectiveSystemPromptChars += ctx.sysText.length;
      parts.push(ctx.sysText);
    }
    if (ctx.structuredOutputPrompt) {
      effectiveSystemPromptChars += ctx.structuredOutputPrompt.length;
      parts.push(ctx.structuredOutputPrompt);
    }
    if (toolBridgePrompt) parts.push(toolBridgePrompt);

    return {
      customPrompt: parts.length > 0 ? parts.join("\n\n") : null,
      effectiveSystemPromptChars,
      appliedStages: ctx.appliedStages,
      stageFailures: ctx.stageFailures,
      ...(ctx.compactionEvent ? { compactionEvent: ctx.compactionEvent } : {}),
    };
  }
}

export function createDefaultPromptPipeline(
  strategyRegistry: SystemPromptStrategyRegistry = defaultSystemPromptStrategyRegistry,
): PromptPipeline {
  const pipeline = new PromptPipeline(strategyRegistry);

  pipeline
    .registerStage({
      name: "strip_billing_headers",
      phase: "pre_sanitize",
      enabled: (ctx) => Boolean(ctx.sysText),
      apply: (ctx) => {
        ctx.sysText = stripHighRiskClientHeaders(ctx.sysText);
      },
    })
    .registerStage({
      name: "neutralize_plain_chat_reminders",
      phase: "sanitize",
      enabled: (ctx) =>
        Boolean(ctx.sysText) &&
        !ctx.hasActiveClientTools &&
        ctx.sanitizeMode !== "true",
      apply: (ctx) => {
        ctx.sysText = normalizeSystemReminderTagsForUpstream(ctx.sysText);
      },
    })
    .registerStage({
      name: "whitelist_ide_system_prompt",
      phase: "sanitize",
      enabled: (ctx) =>
        Boolean(ctx.sysText) &&
        ctx.sanitizeMode === "whitelist" &&
        ctx.hasActiveClientTools,
      apply: (ctx) => {
        const res = strategyRegistry.resolve("whitelist").transform({
          sysText: ctx.sysText,
          rawSystemPrompt: ctx.rawSystemPrompt,
          hasTools: true,
        });
        ctx.sysText = res.sysText;
        if (res.compactionEvent) ctx.compactionEvent = res.compactionEvent;
      },
    })
    .registerStage({
      name: "deep_sanitize_or_soften_identity",
      phase: "sanitize",
      enabled: (ctx) =>
        Boolean(ctx.sysText) &&
        ctx.sanitizeMode !== "whitelist" &&
        (ctx.sanitizeMode === "true" || ctx.hasActiveClientTools),
      apply: (ctx) => {
        const strategy = strategyRegistry.resolve(ctx.sanitizeMode === "true" ? "true" : "false");
        const res = strategy.transform({
          sysText: ctx.sysText,
          rawSystemPrompt: ctx.rawSystemPrompt,
          hasTools: ctx.hasActiveClientTools,
        });
        ctx.sysText = res.sysText;
        if (res.compactionEvent) ctx.compactionEvent = res.compactionEvent;
      },
    })
    .registerStage({
      name: "fingerprint_trim_ide_boilerplate",
      phase: "budget",
      enabled: (ctx) =>
        Boolean(ctx.sysText) &&
        ctx.sanitizeMode !== "whitelist" &&
        ctx.hasActiveClientTools &&
        ctx.sysText.length >= 6_000,
      apply: (ctx) => {
        const res = runIdeBoilerplateTrim(ctx.sysText);
        ctx.sysText = res.sysText;
        if (res.compactionEvent) ctx.compactionEvent = res.compactionEvent;
      },
    })
    .registerStage({
      name: "single_frame_budget_compact",
      phase: "budget",
      enabled: (ctx) => {
        const total = jsonStringUtf8Bytes(
          [ctx.sysText, ctx.structuredOutputPrompt, ctx.toolBridgePrompt].filter(Boolean).join("\n\n"),
        );
        return total > MAX_INLINE_CUSTOM_PROMPT_BYTES;
      },
      apply: (ctx) => {
        applySingleFrameBudgetToContext(ctx);
      },
    });

  return pipeline;
}

export const defaultPromptPipeline = createDefaultPromptPipeline();

const TRANSIENT_RETRY_HINT_RE =
  /\n{0,2}\[(?:Client tool formatting note|Workspace tool formatting note):[\s\S]*?\]\s*$/;

/**
 * Strip any previously appended transient retry hint so retry notes NEVER stack across attempts
 * or leak across account/slot failovers.
 */
export function stripTransientRetryHint(prompt: string): string {
  if (!prompt) return prompt;
  return prompt.replace(TRANSIENT_RETRY_HINT_RE, "");
}

/**
 * Zero-mutation Attempt-1 policy (empirically proven in PK-3: 16/16 = 100%, 99.68/100):
 * - On normal Attempt 1 (`isHijackRetry === false`), returns `basePrompt` 100% verbatim.
 * - ONLY when Layer 2 actually intercepted a real `cloud_tool_hijack` (`isHijackRetry === true`),
 *   slices back to baseline via `stripTransientRetryHint` and attaches one pure-positive formatting note.
 */
export function applyTransientFastRetryHint(
  basePrompt: string,
  tools: readonly NormalizedTool[],
  opts: {
    agentMode: string;
    hasActiveClientTools: boolean;
    isInternalHelperCall: boolean;
    isHijackRetry: boolean;
    /** Names the gateway executes itself; repeated in the retry note so an "environment unavailable" deflection is corrected with facts. */
    gatewayRunTools?: readonly string[];
  },
): string {
  if (!basePrompt || !opts.isHijackRetry) return basePrompt;
  // NOTE: this used to be `fast`-only. The same hijack-retry path now also covers environment
  // deflection on `smart`/`balanced` (see `flushHijackGuardBuffer`), and a retry that carries no
  // corrective text would just reproduce the same answer. The reminder is appended to the
  // outbound prompt AFTER prefix hashing, so warm cache hits are unaffected.
  //
  // `!hasActiveClientTools` no longer bails out: with the outpost channel the model still has tools
  // to call (gateway-executed), so a deflection on such a turn is corrected the same way. The note
  // is built from `tools`, which already contains turn tools + merged outpost tools.
  if (opts.isInternalHelperCall || tools.length === 0) {
    return basePrompt;
  }
  const cleanBase = stripTransientRetryHint(basePrompt);
  const note = buildFastClientToolPromptReminder(tools, true, opts.gatewayRunTools);
  return note ? `${cleanBase}\n\n${note}` : cleanBase;
}
