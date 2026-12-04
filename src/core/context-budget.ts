/**
 * Single source of truth for how much context a request may spend, and where it goes.
 *
 * WHY THIS EXISTS
 * ---------------
 * Every budget in this gateway used to be a private constant in a different module:
 *
 *   tool-bridge.ts   MAX_INLINE_CUSTOM_PROMPT_BYTES = 44_000   (system prompt + tool schemas)
 *   local-tool-loop  MAX_TOOL_RESULT_CHARS          = 16_000   (one tool result)
 *   local-tool-loop  MAX_FEEDBACK_CHARS             = 24_000   (one tool round)
 *   context-compactor DEFAULT_CONTEXT_COMPACT_TRIGGER_CHARS = 1_200_000
 *
 * Measured on a real request: `system + tools` alone consumed 15_019 of the 44_000-byte
 * custom_prompt budget — 34 % — before a single turn of history was added. Nothing enforced a
 * relationship between those numbers, so raising one silently starved another (a 44-byte-per-tool
 * marker once pushed a 60-tool set 41 bytes over the schema ceiling and broke compaction).
 *
 * WHAT IS AND IS NOT A CONSTRAINT (measured 2026-12-03, live gateway)
 * -------------------------------------------------------------------
 * · The 64KB single `user_message` frame is NOT the practical ceiling for history: the gateway
 *   splits long transcripts into `[Context segment i/N]` frames and upstream accumulates them. A
 *   2.21MB / 1_201-message history completed in 10.1s and the model answered correctly, so the
 *   compactor's 1.2M trigger is a genuine backstop rather than a broken setting.
 * · The REAL constraint is `custom_prompt`, which carries the system prompt plus every tool schema
 *   in one 44KB slot. That is the scarce resource, and it is what this ledger protects first.
 *
 * The ledger therefore models the request as a fixed total, subtracts what is non-negotiable
 * (system prompt + tool schemas), and hands the remainder to the parts that can flex: history and
 * tool feedback. Each consumer asks for its share instead of hardcoding one.
 */

/** Bytes of UTF-8 a JS string occupies on the wire. */
export function utf8Bytes(text: string): number {
  return Buffer.byteLength(text, "utf8");
}

/**
 * The `custom_prompt` slot: system prompt + tool schemas + bridge wrapper.
 *
 * SINGLE SOURCE OF TRUTH for the 44,000-byte tight ceiling. `media-utils` re-exports this value as
 * `MAX_INLINE_CUSTOM_PROMPT_BYTES` instead of defining a second copy, so the inline-prompt pipeline
 * and this ledger can never drift apart. The relaxed 57_000 path in media-utils applies only when
 * the caller explicitly asks for a larger inline prompt, and this ledger deliberately plans against
 * the tight value so a request never depends on that upgrade.
 */
export const CUSTOM_PROMPT_BUDGET_BYTES = 44_000;

/** Floor for tool schemas: below this the names are bare and the model stops calling them. */
export const MIN_TOOL_SCHEMA_BYTES = 6_000;

/** Floor for one tool round's feedback so a single huge result cannot starve reasoning. */
export const MIN_TOOL_FEEDBACK_CHARS = 4_000;

export interface ContextBudget {
  /** Total custom_prompt slot for this request. */
  readonly customPromptBytes: number;
  /** Bytes already claimed by the caller's system prompt (post-strategy). */
  readonly systemPromptBytes: number;
  /** Bytes left for tool schemas before the slot is full. */
  readonly toolSchemaBytes: number;
  /** Characters this request may append to the transcript (history + tool feedback). */
  readonly transcriptChars: number;
  /**
   * Transcript size at which the compactor may start deleting blocks.
   *
   * Deliberately far above `transcriptChars`. Measured: a 4.87MB history completed in 17s and a
   * 9.74MB history in 16s, both answering correctly via segmented frames — so size alone is not a
   * reason to drop anything. Compaction here is a guard against pathological growth, and every block
   * it removes is information the upstream would have accepted.
   */
  readonly compactionTriggerChars: number;
  /** Maximum characters for one tool round's feedback (calls + results). */
  readonly toolFeedbackChars: number;
  /** Maximum characters for a single tool result. */
  readonly toolResultChars: number;
}

export interface ContextBudgetInput {
  /** Wire bytes of the caller's system prompt after the sanitize strategy. 0 when absent. */
  systemPromptBytes?: number;
  /** Operator overrides — each is clamped to the ledger's own ceiling, never trusted blindly. */
  toolFeedbackChars?: number;
  toolResultChars?: number;
}

const DEFAULT_TOOL_FEEDBACK_CHARS = 24_000;
const DEFAULT_TOOL_RESULT_CHARS = 16_000;

/**
 * Split the request budget into the parts that actually consume it.
 *
 * Tool feedback gets its share first and the transcript keeps the remainder. That order is
 * deliberate: a tool round is small and bounded, whereas the transcript can always be segmented
 * across frames.
 */
export function planContextBudget(input: ContextBudgetInput = {}): ContextBudget {
  const systemPromptBytes = Math.max(0, Math.floor(input.systemPromptBytes ?? 0));
  const customPromptBytes = CUSTOM_PROMPT_BUDGET_BYTES;

  // Tool schemas get whatever the system prompt does not claim, with a floor so a huge system
  // prompt cannot reduce the schema block to bare names (that made the model refuse to call tools).
  const afterSystem = customPromptBytes - systemPromptBytes;
  const toolSchemaBytes = Math.max(MIN_TOOL_SCHEMA_BYTES, afterSystem);

  // A prompt that already overflows the slot leaves no room to flex: every consumer gets its floor
  // and the prompt pipeline is expected to compact the system prompt itself.
  const overBudget = afterSystem < MIN_TOOL_SCHEMA_BYTES;

  const clamp = (value: number | undefined, fallback: number, min: number): number => {
    const n = typeof value === "number" && Number.isFinite(value) ? Math.floor(value) : fallback;
    return Math.max(min, n);
  };

  const toolFeedbackChars = clamp(input.toolFeedbackChars, DEFAULT_TOOL_FEEDBACK_CHARS, MIN_TOOL_FEEDBACK_CHARS);
  // One result must fit inside one round, or the round's own cap would silently drop it.
  const toolResultChars = Math.min(
    clamp(input.toolResultChars, DEFAULT_TOOL_RESULT_CHARS, 1_000),
    Math.max(1_000, toolFeedbackChars - 2_000),
  );

  // The transcript is the flex term. Upstream accepts multi-megabyte histories through segmented
  // frames, so this is a comfort margin rather than a hard wall — keep it generous and let the
  // compactor act as the backstop it was always meant to be.
  const transcriptChars = overBudget ? 120_000 : 900_000;
  // Backstop only: see the field doc. Kept a multiple of the comfort margin so a genuinely runaway
  // session still gets bounded, while an ordinary long one is never touched.
  const compactionTriggerChars = Math.max(1_200_000, transcriptChars * 4);

  return {
    customPromptBytes,
    systemPromptBytes,
    toolSchemaBytes,
    transcriptChars,
    compactionTriggerChars,
    toolFeedbackChars,
    toolResultChars,
  };
}

/**
 * One-line summary for logs and diagnostics.
 *
 * Every "why did my context get cut" question starts with not knowing which share was binding, so
 * the numbers are emitted together instead of being inferred from three different modules.
 */
export function describeBudget(b: ContextBudget): string {
  const used = b.systemPromptBytes + b.toolSchemaBytes;
  const pct = b.customPromptBytes > 0 ? Math.round((used / b.customPromptBytes) * 100) : 0;
  return (
    `custom_prompt ${used}/${b.customPromptBytes}B (${pct}%): ` +
    `system=${b.systemPromptBytes}B schemas=${b.toolSchemaBytes}B | ` +
    `transcript=${b.transcriptChars}(compact@${b.compactionTriggerChars}) ` +
    `feedback=${b.toolFeedbackChars} result=${b.toolResultChars}`
  );
}
