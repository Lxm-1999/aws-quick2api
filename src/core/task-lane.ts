import crypto from "node:crypto";
import type { OAuthCredential } from "../aws-quick/oauth-client.js";
import { parseQuickCredential } from "../aws-quick/outpost-singleton.js";
import {
  TASK_LANE_ANCHOR_PROMPT,
  ensureScheduledAnchor,
  flushScheduledPurges,
  forgetScheduledAnchor,
  retireOAuthTaskSessionAsync,
  softDeleteOAuthSession,
  sweepOrphanAnchorRunsAsync,
} from "../aws-quick/scheduled-anchor.js";
import type {
  ExecutionLanePrepareInput,
  ExecutionLaneRuntimeConfig,
  ExecutionLaneStrategy,
  ExecutionLaneTurnCompletedMeta,
  ExecutionLaneTurnHandle,
} from "./execution-lanes.js";
import type { ThreadAttachmentRef } from "./stream/cloud-tool-guard.js";
import { buildWarmTaskToolIndexReminder } from "./tool-bridge.js";
import type { ToolChoiceMode } from "./types.js";
import { isLikelySoftRefusal, stripCodeAndQuotesForRefusalCheck } from "./upstream-errors.js";
import { normalizeSystemPromptForHash } from "../utils/hash.js";

export { normalizeSystemPromptForHash };

/**
 * Task-lane thread derivation (`quick-opus55` over the existing WebSocket transport).
 *
 * Overview
 * --------
 * Routes opt-in task-lane requests (`TASK_LANE_ENABLED=true`) through AWS Quick's `task_stream`
 * conversation scope (`thread_id = "scheduled-<agent-id>--<suffix>"`), which upstream currently
 * tends to route to `us.anthropic.claude-opus-5-5` under `agent_mode: "smart"` (actual served
 * model is determined by AWS Quick server-side routing policy).
 *
 * Security & Concurrency Invariants
 * ---------------------------------
 * 1. Incremental reuse requires BOTH exact `priorAssistantTurns` AND cryptographic `priorPrefixHash`
 *    match (computed from full prior history + previous assistant turn via `extendHashWithAssistantTurn`),
 *    preventing cross-session or cross-user memory leakage when two conversations share a first message.
 * 2. In-flight protection: if a key already has an active request, concurrent callers receive a
 *    one-shot ephemeral thread that never mutates state and retires in `onTurnFinally`.
 * 3. Deferred retirement: retiring a thread that is still streaming is deferred until its in-flight
 *    refcount drops to zero, preventing mid-stream soft-delete errors or orphan threads.
 * 4. Generation fencing: global `retireAll()`/`reset()` bumps `generation`, while single-account
 *    `invalidateByAccountKey()` bumps only that account's generation so healthy accounts keep warm reuse.
 */

export const TASK_LANE_ANCHOR_PREFIX = "scheduled-";

/** Rotate a conversation onto a fresh upstream thread after this many completed assistant turns. */
const MAX_TURNS_PER_THREAD = 200;
const DEFAULT_MAX_ENTRIES = 4096;
const DEFAULT_IDLE_TTL_MS = 30 * 60_000;
const DEFAULT_TOOL_SPEC_EVERY = 6;

export interface RetiredTaskThread {
  key: string;
  threadId: string;
  accountKey?: string;
  retireMeta?: unknown;
  reason: "rotated" | "expired" | "evicted" | "invalidated" | "shutdown";
}

export interface TaskLanePlan {
  /** Registry key (per account + client scope + conversation). */
  key: string;
  /** Full upstream `thread_id`, e.g. `scheduled-task-abc123--9f8e7d6c5b4a3210`. */
  threadId: string;
  /** True => send only the newest user turn (history already upstream and prefix-hash verified). */
  incremental: boolean;
  /** True => one-shot thread (incognito or concurrent collision); never stored in registry, retire on finish. */
  ephemeral: boolean;
  /** True => active tool list matches the previous turn on this thread (skip resending full customPrompt). */
  toolSignatureUnchanged: boolean;
  /** True => re-inject full `<caller_context>` tool spec on this turn (cold, signature changed, periodic cadence, or prior turn drifted). */
  needsToolSpecRefresh: boolean;
  /** How many assistant turns the upstream thread is expected to hold after this turn. */
  expectedNextPriorTurns: number;
  /** Registry global generation captured at plan time (fences late `markCompleted` after global reset/retireAll). */
  generation: number;
  /** Per-account generation captured at plan time (fences late `markCompleted` after single-account clear-cloud-sessions without penalizing other accounts). */
  accountGeneration: number;
  /** True => warm turn whose previous turn drifted (e.g. stripped system prompt on a hijack retry); resend full customPrompt even without client tools. */
  driftResync?: boolean;
  /** Previous thread id replaced by this cold replay (if any). */
  retiredThreadId?: string;
  /** Verified attachment references from earlier completed turns on this stateful thread. */
  threadAttachments?: ThreadAttachmentRef[];
}

interface ThreadState {
  threadId: string;
  expectedNextPriorTurns: number;
  expectedPrefixHashes?: ReadonlySet<string>;
  toolSignature?: string;
  turnsSinceToolSpec: number;
  drifted?: boolean;
  updatedAt: number;
  accountKey?: string;
  retireMeta?: unknown;
  /** priorAssistantTurns at the cold replay that created this thread; per-thread cap compares against `priorTurns - baseTurns`. */
  baseTurns?: number;
  attachmentRefs?: ThreadAttachmentRef[];
}

export interface TaskLanePlanParams {
  anchorAgentId: string;
  /** Deterministic conversation key from session affinity (header / first-turn anchor hash). */
  conversationKey?: string;
  /** Client identity (sub-key id or master) so two clients never share upstream history. */
  scope?: string;
  /** `ParsedProtocolTurn.priorAssistantTurns` — completed assistant turns the client already has. */
  priorAssistantTurns: number;
  /** Cryptographic hash of prior conversation history (must match `expectedPrefixHashes` for incremental). */
  priorPrefixHash?: string;
  /** Hash of the effective `customPrompt` (since task_stream inlines system prompts into Turn 1). */
  systemPromptHash?: string;
  /** Sorted active client tool-name signature (detects mid-conversation tool list changes). */
  toolSignature?: string;
  /** Incognito/stateless mode: never reuse a thread, never send incremental. */
  incognito: boolean;
  /** Force a fresh thread & cold replay (e.g. hijack/refusal retry). */
  forceColdReplay?: boolean;
  /** Account identifier (e.g. `wsHost::clientId`) for bulk invalidation on clear-cloud-sessions. */
  accountKey?: string;
  /** Opaque context passed back to `onRetire` when this thread is retired/evicted/expired. */
  retireMeta?: unknown;
  /** Optional clock override for deterministic unit tests. */
  now?: number;
  /** Optional idle TTL override (ms). Defaults to `getTaskLaneIdleTtlMs()`. */
  idleTtlMs?: number;
  /** Optional override for periodic full tool-spec refresh cadence (turns). Defaults to `getTaskLaneToolSpecEvery()`. */
  toolSpecEvery?: number;
}

/** Re-inject full tool schemas on stateful task-lane threads every N turns (`0` disables periodic refresh). Default: 6. */
export function getTaskLaneToolSpecEvery(): number {
  const raw = process.env.TASK_LANE_TOOL_SPEC_EVERY;
  if (!raw || !raw.trim()) return DEFAULT_TOOL_SPEC_EVERY;
  const parsed = Number.parseInt(raw.trim(), 10);
  if (!Number.isFinite(parsed)) return DEFAULT_TOOL_SPEC_EVERY;
  if (parsed <= 0) return 0;
  return Math.max(1, Math.min(50, parsed));
}

/** Whether the task lane reuses `scheduled-*` threads independently of global `INCOGNITO`. Default: true. */
export function isTaskLaneStateful(): boolean {
  return (process.env.TASK_LANE_STATEFUL ?? "true").trim().toLowerCase() !== "false";
}

/** Whether retired/incognito `scheduled-*` threads are soft-deleted and hard-purged automatically. Default: true. */
export function isTaskLaneAutoCleanupEnabled(): boolean {
  return (process.env.TASK_LANE_AUTO_CLEANUP ?? "true").trim().toLowerCase() !== "false";
}

/**
 * Whether task-lane turns get a per-effort reasoning-length directive. Default: true.
 * Upstream `task_stream` does not scale hidden reasoning with `thinking_effort` (measured: low..max all ~35k think chars),
 * so the gateway makes the effort tier effective by adding a short directive beside the user's latest turn.
 * `TASK_LANE_EFFORT_DIRECTIVE=false` restores the unmodified upstream behavior.
 */
export function isTaskLaneEffortDirectiveEnabled(): boolean {
  return (process.env.TASK_LANE_EFFORT_DIRECTIVE ?? "true").trim().toLowerCase() !== "false";
}

/**
 * Whether non-task-lane turns at `thinking_effort=max` get the max-tier reasoning directive appended to `custom_prompt`.
 * Default: true. Measured: plain-lane `-max` turns (e.g. `claude-sonnet-5-5-max`) reasoned only ~2.5k-5k chars and
 * repeated the same wrong answer, because the cross-check directive was only ever injected on the task lane.
 * `MAX_EFFORT_DIRECTIVE=false` restores the previous behavior. Other tiers are never touched.
 */
export function isMaxEffortDirectiveEnabled(): boolean {
  return (process.env.MAX_EFFORT_DIRECTIVE ?? "true").trim().toLowerCase() !== "false";
}

/** Appends the max-tier directive to a plain-lane `custom_prompt` (tail position survives `custom_prompt` overflow splitting). */
export function applyMaxEffortDirective(customPrompt: string | null, effort: string | undefined): string | null {
  if (effort !== "max" || !isMaxEffortDirectiveEnabled()) return customPrompt;
  if (!buildTaskLaneEffortDirective("max")) return customPrompt;
  // A prompt that already forbids cloud tools must not receive the conflicting "cross-check with another
  // method or exhaustive hand calculation" wording, which upstream satisfies by calling `run_python`.
  const directive = promptForbidsCloudTools(customPrompt)
    ? buildMaxEffortDirectiveWithoutTools()
    : buildTaskLaneEffortDirective("max");
  if (customPrompt && customPrompt.includes(directive)) return customPrompt;
  return customPrompt && customPrompt.trim() ? `${customPrompt}\n\n${directive}` : directive;
}

/** True when `customPrompt` already carries a "no Python / code execution / workspace tools" note. */
function promptForbidsCloudTools(customPrompt: string | null): boolean {
  if (!customPrompt) return false;
  return /do not call run_python|without running Python|without invoking Python|Python, code execution/i.test(
    customPrompt,
  );
}

/**
 * The same directive for a turn that already carries the "no cloud tools" note.
 *
 * The note says "do not call run_python / code execution"; the plain `max` directive says "cross-check
 * with another method or by exhaustive hand calculation". Both are appended to `custom_prompt`, and the
 * later one wins in practice: measured live, an `-max` plain-chat turn answered the cross-check
 * instruction by calling `run_python`, got blocked, and failed the whole task with
 * `403 cloud_tool_blocked` after its retry budget. Here the cross-check stays — it is why `max` exists —
 * but it is explicitly confined to thinking, with no tools.
 */
export function buildMaxEffortDirectiveWithoutTools(): string {
  return (
    "推理要求：最高强度。请充分深入地思考：先列出所有约束和可能的解法，至少比较两种不同思路；" +
    "对每个关键步骤独立复核；最终答案给出前，在思考中换一种思路重新推导一次做交叉验证，发现矛盾就重新推导。" +
    "本次会话没有可用的代码执行或工具环境，交叉验证必须完全在思考中完成，不要调用任何工具。"
  );
}

/** Reasoning-length directive for an effort tier. `off` / unknown => no directive (empty string). */
export function buildTaskLaneEffortDirective(effort: string | undefined): string {
  switch (effort) {
    case "max":
      return "推理要求：最高强度。请充分深入地思考：先列出所有约束和可能的解法，至少比较两种不同思路；对每个关键步骤独立复核；最终答案给出前，在思考中用另一种方法或穷举手算交叉验证一次，发现矛盾就重新推导。";
    case "low":
      return "推理要求：思考极简，直接给出结论和答案，不要展开多方案比较，不要反复验证。";
    case "medium":
      return "推理保持简短：先快速定结论，再直接写答案，不要反复验证。";
    case "high":
      return "推理要求：先把问题和约束想清楚、确定方案再动手；关键步骤认真推导，给出最终答案前核对一次关键结论；避免与问题无关的发散论证；核对过程不必写进最终答案。";
    default:
      return "";
  }
}

/**
 * Task-lane effort directive for a turn. Same as `buildTaskLaneEffortDirective`, except that at `max` the
 * tool-free variant is used when the turn has no active client tools or the prompt already forbids cloud
 * tools: the plain `max` wording ("cross-check by exhaustive hand calculation") is what makes upstream reach
 * for the blocked cloud `run_python` (measured: opus-5-5-max count probe, 1/6 aborted with cloud_tool_blocked).
 * With active client tools the plain wording is kept, since "call no tools" would be wrong there.
 */
export function resolveTaskLaneEffortDirective(
  effort: string | undefined,
  opts: { hasActiveClientTools?: boolean; customPrompt?: string | null },
): string {
  if (effort === "max" && buildTaskLaneEffortDirective("max")) {
    if (!opts.hasActiveClientTools || promptForbidsCloudTools(opts.customPrompt ?? null)) {
      return buildMaxEffortDirectiveWithoutTools();
    }
  }
  return buildTaskLaneEffortDirective(effort);
}

/** Idle TTL (ms) after which an inactive stateful task-lane thread is retired and cleaned up. Default: 30m. */
export function getTaskLaneIdleTtlMs(): number {
  const raw = process.env.TASK_LANE_IDLE_TTL_MS;
  if (!raw || !raw.trim()) return DEFAULT_IDLE_TTL_MS;
  const parsed = Number(raw.trim());
  if (!Number.isFinite(parsed)) return DEFAULT_IDLE_TTL_MS;
  if (parsed <= 0) return 0;
  return Math.max(60_000, Math.trunc(parsed));
}

function randomSuffix(): string {
  return crypto.randomBytes(8).toString("hex");
}

function buildThreadId(anchorAgentId: string, suffix: string): string {
  return `${TASK_LANE_ANCHOR_PREFIX}${anchorAgentId}--${suffix}`;
}

export class TaskLaneRegistry {
  private readonly states = new Map<string, ThreadState>();
  private readonly threadIdCounts = new Map<string, number>();
  private readonly accountGenerations = new Map<string, number>();
  private readonly inflightKeys = new Map<string, string>();
  private readonly inflightThreads = new Map<string, number>();
  private readonly deferredRetires = new Map<string, RetiredTaskThread>();
  private readonly maxEntries: number;
  private readonly onRetire?: (retired: RetiredTaskThread) => void;
  private generation = 0;

  constructor(maxEntries: number = DEFAULT_MAX_ENTRIES, onRetire?: (retired: RetiredTaskThread) => void) {
    this.maxEntries = maxEntries;
    this.onRetire = onRetire;
  }

  get size(): number {
    return this.states.size;
  }

  get currentGeneration(): number {
    return this.generation;
  }

  private getAccountGeneration(accountKey?: string): number {
    return accountKey ? (this.accountGenerations.get(accountKey) ?? 0) : 0;
  }

  private setState(key: string, state: ThreadState): void {
    const prev = this.states.get(key);
    if (prev) {
      this.decrementThreadIdCount(prev.threadId);
      this.states.delete(key);
    }
    this.states.set(key, state);
    this.threadIdCounts.set(state.threadId, (this.threadIdCounts.get(state.threadId) ?? 0) + 1);
  }

  private deleteState(key: string): ThreadState | undefined {
    const prev = this.states.get(key);
    if (!prev) return undefined;
    this.states.delete(key);
    this.decrementThreadIdCount(prev.threadId);
    return prev;
  }

  private clearStates(): void {
    this.states.clear();
    this.threadIdCounts.clear();
  }

  private decrementThreadIdCount(threadId: string): void {
    const prev = this.threadIdCounts.get(threadId) ?? 0;
    if (prev <= 1) {
      this.threadIdCounts.delete(threadId);
    } else {
      this.threadIdCounts.set(threadId, prev - 1);
    }
  }

  private keyOf(
    anchorAgentId: string,
    scope: string | undefined,
    conversationKey: string | undefined,
    systemPromptHash?: string,
    toolSignature?: string,
  ): string {
    return `${anchorAgentId}|${scope || "-"}|${conversationKey || "anon"}|${systemPromptHash || "-"}|${hashToolListForKey(toolSignature)}`;
  }

  private acquireInflight(key: string, threadId: string, trackKey: boolean): void {
    if (trackKey) {
      this.inflightKeys.set(key, threadId);
    }
    this.inflightThreads.set(threadId, (this.inflightThreads.get(threadId) ?? 0) + 1);
  }

  /** Releases in-flight lease on a thread; triggers any deferred retirement once refcount hits 0. */
  releaseInflight(key: string, threadId: string): void {
    if (this.inflightKeys.get(key) === threadId) {
      this.inflightKeys.delete(key);
    }
    const prev = this.inflightThreads.get(threadId) ?? 0;
    if (prev <= 1) {
      this.inflightThreads.delete(threadId);
      const deferred = this.deferredRetires.get(threadId);
      if (deferred) {
        this.deferredRetires.delete(threadId);
        this.onRetire?.(deferred);
      }
    } else {
      this.inflightThreads.set(threadId, prev - 1);
    }
  }

  private emitRetire(key: string, state: ThreadState, reason: RetiredTaskThread["reason"]): void {
    const retired: RetiredTaskThread = {
      key,
      threadId: state.threadId,
      accountKey: state.accountKey,
      retireMeta: state.retireMeta,
      reason,
    };
    if ((this.inflightThreads.get(state.threadId) ?? 0) > 0) {
      // Never soft-delete a thread while another request is still streaming on it.
      this.deferredRetires.set(state.threadId, retired);
      return;
    }
    this.onRetire?.(retired);
  }

  /**
   * Decides the thread for this request. Never throws; always returns a usable plan.
   *
   * Incremental is ONLY allowed when:
   * - not incognito / not `forceColdReplay`
   * - no concurrent request is currently in-flight for this key
   * - `priorAssistantTurns` matches `expectedNextPriorTurns` and is under `MAX_TURNS_PER_THREAD`
   * - `priorPrefixHash` is present and matches `expectedPrefixHashes` (cryptographic history check)
   * - entry has not exceeded `idleTtlMs`
   */
  plan(params: TaskLanePlanParams): TaskLanePlan {
    const key = this.keyOf(
      params.anchorAgentId,
      params.scope,
      params.conversationKey,
      params.systemPromptHash,
      params.toolSignature,
    );
    const priorTurns = Number.isFinite(params.priorAssistantTurns) ? Math.max(0, Math.trunc(params.priorAssistantTurns)) : 0;
    const now = params.now ?? Date.now();
    const idleTtlMs = params.idleTtlMs !== undefined ? params.idleTtlMs : getTaskLaneIdleTtlMs();
    const gen = this.generation;
    const acctGen = this.getAccountGeneration(params.accountKey);

    // Incognito, missing conversationKey (e.g. image/file-only turns with no text anchor), OR
    // concurrent collision on the same key: allocate a one-shot ephemeral thread so two callers
    // can never share or clobber an "anon" or in-flight thread state.
    if (params.incognito || !params.conversationKey?.trim() || this.inflightKeys.has(key)) {
      console.info(
        JSON.stringify({
          event: "task_lane_ephemeral",
          reason: params.incognito
            ? "incognito"
            : !params.conversationKey?.trim()
              ? "noConversationKey"
              : "inflightCollision",
          priorTurns,
        }),
      );
      const threadId = buildThreadId(params.anchorAgentId, randomSuffix());
      return {
        key,
        threadId,
        incremental: false,
        ephemeral: true,
        toolSignatureUnchanged: false,
        needsToolSpecRefresh: true,
        expectedNextPriorTurns: priorTurns + 1,
        generation: gen,
        accountGeneration: acctGen,
      };
    }

    const state = this.states.get(key);
    const expired = Boolean(state && idleTtlMs > 0 && now - state.updatedAt >= idleTtlMs);
    const prefixHashMatched = Boolean(
      state &&
      params.priorPrefixHash &&
      state.expectedPrefixHashes?.has(params.priorPrefixHash),
    );
    if (
      state &&
      !expired &&
      !params.forceColdReplay &&
      priorTurns > 0 &&
      state.expectedNextPriorTurns === priorTurns &&
      priorTurns - (state.baseTurns ?? 0) < MAX_TURNS_PER_THREAD &&
      prefixHashMatched
    ) {
      // Refresh LRU position via Map delete + set (O(1)).
      state.updatedAt = now;
      if (params.accountKey !== undefined) state.accountKey = params.accountKey;
      if (params.retireMeta !== undefined) state.retireMeta = params.retireMeta;
      this.setState(key, state);
      this.acquireInflight(key, state.threadId, true);
      const toolSignatureUnchanged =
        params.toolSignature !== undefined &&
        state.toolSignature !== undefined &&
        params.toolSignature === state.toolSignature;
      const specEvery = params.toolSpecEvery ?? getTaskLaneToolSpecEvery();
      const needsToolSpecRefresh =
        !toolSignatureUnchanged ||
        Boolean(state.drifted) ||
        (specEvery > 0 && state.turnsSinceToolSpec >= specEvery);
      return {
        key,
        threadId: state.threadId,
        incremental: true,
        ephemeral: false,
        toolSignatureUnchanged,
        needsToolSpecRefresh,
        expectedNextPriorTurns: priorTurns + 1,
        generation: gen,
        accountGeneration: this.getAccountGeneration(state.accountKey),
        ...(state.drifted ? { driftResync: true } : {}),
        ...(state.attachmentRefs && state.attachmentRefs.length > 0 ? { threadAttachments: state.attachmentRefs } : {}),
      };
    }

    console.info(
      JSON.stringify({
        event: "task_lane_cold_replay",
        reasons: [
          !state && "noState",
          expired && "expired",
          params.forceColdReplay && "forceColdReplay",
          priorTurns <= 0 && "firstTurn",
          state && state.expectedNextPriorTurns !== priorTurns && "turnCountMismatch",
          state && priorTurns - (state.baseTurns ?? 0) >= MAX_TURNS_PER_THREAD && "maxTurns",
          state && !prefixHashMatched && "prefixHashMismatch",
        ].filter(Boolean),
        priorTurns,
        expectedNextPriorTurns: state?.expectedNextPriorTurns,
        hasExpectedHashes: Boolean(state?.expectedPrefixHashes),
        hasPriorPrefixHash: Boolean(params.priorPrefixHash),
        idleMs: state ? now - state.updatedAt : undefined,
      }),
    );
    let retiredThreadId: string | undefined;
    if (state) {
      retiredThreadId = state.threadId;
      this.deleteState(key);
      this.emitRetire(key, state, expired ? "expired" : "rotated");
    }

    // Cold replay: always rotate onto a fresh suffix. Leave `expectedPrefixHashes` undefined
    // until `markCompleted()` records the verified assistant reply hash.
    const threadId = buildThreadId(params.anchorAgentId, randomSuffix());
    this.setState(key, {
      threadId,
      expectedNextPriorTurns: priorTurns + 1,
      baseTurns: priorTurns,
      toolSignature: params.toolSignature,
      turnsSinceToolSpec: 0,
      drifted: false,
      updatedAt: now,
      accountKey: params.accountKey,
      retireMeta: params.retireMeta,
    });
    this.acquireInflight(key, threadId, true);
    this.prune();
    return {
      key,
      threadId,
      incremental: false,
      ephemeral: false,
      toolSignatureUnchanged: false,
      needsToolSpecRefresh: true,
      expectedNextPriorTurns: priorTurns + 1,
      generation: gen,
      accountGeneration: acctGen,
      ...(retiredThreadId ? { retiredThreadId } : {}),
    };
  }

  /**
   * Records that the upstream thread completed cleanly with verified `nextPrefixHashes`.
   * Fenced by global `generation`, per-account `accountGeneration`, and `state.threadId === threadId`
   * so stale/ephemeral turns never overwrite newer mappings or resurrect purged threads.
   */
  markCompleted(
    key: string,
    threadId: string,
    priorAssistantTurns: number,
    nextPrefixHashes: readonly string[],
    expectedGeneration: number,
    toolSignature?: string,
    now = Date.now(),
    expectedAccountGeneration?: number,
    toolSpecMeta?: { sentFullToolSpec?: boolean; drifted?: boolean; attachmentRefs?: ThreadAttachmentRef[] },
  ): boolean {
    if (expectedGeneration !== this.generation) return false;
    if (!nextPrefixHashes.length) return false;
    const prev = this.states.get(key);
    if (!prev || prev.threadId !== threadId) return false;
    if (
      expectedAccountGeneration !== undefined &&
      expectedAccountGeneration !== this.getAccountGeneration(prev.accountKey)
    ) {
      return false;
    }
    const priorTurns = Number.isFinite(priorAssistantTurns) ? Math.max(0, Math.trunc(priorAssistantTurns)) : 0;
    const nextTurnsSinceToolSpec = toolSpecMeta?.sentFullToolSpec
      ? 1
      : (prev.turnsSinceToolSpec ?? 0) + 1;
    const nextAttachmentRefs =
      toolSpecMeta?.attachmentRefs && toolSpecMeta.attachmentRefs.length > 0
        ? toolSpecMeta.attachmentRefs
        : prev.attachmentRefs;
    const updated: ThreadState = {
      threadId,
      expectedNextPriorTurns: priorTurns + 1,
      expectedPrefixHashes: new Set(nextPrefixHashes),
      toolSignature: toolSignature ?? prev.toolSignature,
      turnsSinceToolSpec: nextTurnsSinceToolSpec,
      drifted: Boolean(toolSpecMeta?.drifted),
      updatedAt: now,
      accountKey: prev.accountKey,
      retireMeta: prev.retireMeta,
      baseTurns: prev.baseTurns,
      ...(nextAttachmentRefs && nextAttachmentRefs.length > 0 ? { attachmentRefs: nextAttachmentRefs } : {}),
    };
    this.setState(key, updated);
    this.prune();
    return true;
  }

  /** Drops the conversation so the next request cold-replays onto a fresh thread. */
  invalidate(key: string, opts?: { emitRetire?: boolean; expectedThreadId?: string }): string | undefined {
    const state = this.states.get(key);
    if (!state) return undefined;
    if (opts?.expectedThreadId && state.threadId !== opts.expectedThreadId) return undefined;
    this.deleteState(key);
    if (opts?.emitRetire) {
      this.emitRetire(key, state, "invalidated");
    }
    return state.threadId;
  }

  /** Drops all cached threads for a single account (e.g. after `clear-cloud-sessions`) without invalidating other accounts. */
  invalidateByAccountKey(accountKey: string): number {
    this.accountGenerations.set(accountKey, (this.accountGenerations.get(accountKey) ?? 0) + 1);
    let removed = 0;
    for (const [key, state] of [...this.states.entries()]) {
      if (state.accountKey === accountKey) {
        this.deleteState(key);
        if ((this.inflightThreads.get(state.threadId) ?? 0) > 0) {
          // Thread was skipped by manual clear while streaming; schedule deferred cloud retirement on completion.
          this.emitRetire(key, state, "invalidated");
        }
        removed += 1;
      }
    }
    return removed;
  }

  /** Retires all entries idle for at least `idleTtlMs` (skipping actively streaming threads). */
  sweepExpired(now = Date.now(), idleTtlMs = getTaskLaneIdleTtlMs()): RetiredTaskThread[] {
    if (idleTtlMs <= 0) return [];
    const retired: RetiredTaskThread[] = [];
    for (const [key, state] of [...this.states.entries()]) {
      if ((this.inflightThreads.get(state.threadId) ?? 0) > 0) continue;
      if (now - state.updatedAt >= idleTtlMs) {
        this.deleteState(key);
        const item: RetiredTaskThread = {
          key,
          threadId: state.threadId,
          accountKey: state.accountKey,
          retireMeta: state.retireMeta,
          reason: "expired",
        };
        retired.push(item);
        this.onRetire?.(item);
      }
    }
    return retired;
  }

  /** Retires and removes all cached threads (e.g. on runtime hot-disable), respecting in-flight deferral. */
  retireAll(reason: RetiredTaskThread["reason"] = "invalidated"): number {
    this.generation += 1;
    const entries = [...this.states.entries()];
    this.clearStates();
    for (const [key, state] of entries) {
      this.emitRetire(key, state, reason);
    }
    return entries.length;
  }

  /** Drains all remaining cached and deferred-retire threads for shutdown without firing async background retires. */
  drainAllForShutdown(): RetiredTaskThread[] {
    this.generation += 1;
    const retired: RetiredTaskThread[] = [];
    const seen = new Set<string>();
    const entries = [...this.states.entries()];
    this.clearStates();
    for (const [key, state] of entries) {
      seen.add(state.threadId);
      retired.push({
        key,
        threadId: state.threadId,
        accountKey: state.accountKey,
        retireMeta: state.retireMeta,
        reason: "shutdown",
      });
    }
    for (const [tid, item] of this.deferredRetires.entries()) {
      if (!seen.has(tid)) {
        seen.add(tid);
        retired.push({ ...item, reason: "shutdown" });
      }
    }
    this.deferredRetires.clear();
    return retired;
  }

  reset(): void {
    this.generation += 1;
    this.clearStates();
  }

  /** O(1) check whether `threadId` is currently tracked as an active stateful, in-flight, or pending-retire thread. */
  hasThreadId(threadId: string): boolean {
    return (
      (this.threadIdCounts.get(threadId) ?? 0) > 0 ||
      (this.inflightThreads.get(threadId) ?? 0) > 0 ||
      this.deferredRetires.has(threadId)
    );
  }

  /** O(1) check whether `threadId` currently has an active streaming turn in flight. */
  isThreadInFlight(threadId: string): boolean {
    return (this.inflightThreads.get(threadId) ?? 0) > 0;
  }

  private prune(): void {
    if (this.states.size <= this.maxEntries) return;
    let overflow = this.states.size - this.maxEntries;
    // Map preserves insertion/refresh order: oldest entries are at the head (O(overflow)).
    for (const [key, state] of [...this.states.entries()]) {
      if (overflow <= 0) break;
      if ((this.inflightThreads.get(state.threadId) ?? 0) > 0) continue;
      this.deleteState(key);
      this.emitRetire(key, state, "evicted");
      overflow -= 1;
    }
  }
}

function normalizeToolChoiceForSignature(toolChoice?: ToolChoiceMode): string {
  if (!toolChoice || toolChoice === "auto") return "auto";
  if (toolChoice === "none" || toolChoice === "required") return toolChoice;
  return `tool:${toolChoice.name.trim()}`;
}

function buildToolSignature(
  tools: readonly { name: string; deferLoading?: boolean }[],
  toolChoice?: ToolChoiceMode,
  disableParallelToolUse?: boolean,
): string {
  if (!tools.length) return "";
  const namesPart = tools
    .map((t) => {
      const n = t.name.trim();
      return n ? (t.deferLoading ? `${n}:d` : n) : "";
    })
    .filter(Boolean)
    .sort()
    .join(",");
  if (!namesPart) return "";
  const choicePart = normalizeToolChoiceForSignature(toolChoice);
  const parallelPart = disableParallelToolUse ? "single" : "multi";
  return `${namesPart}|choice=${choicePart}|parallel=${parallelPart}`;
}

/**
 * Hashes the declared active tool-name set (stripping `:d` defer flags and trailing `|choice=...` metadata) so:
 * - tool-less side requests (`tools: []` title/summary/completion checks) get `"none"` and never evict the main warm thread;
 * - sub-agents with distinct declared tool sets get their own isolated thread;
 * - `ToolSearch` activations (`deferLoading: true -> false`) and `toolChoice`/`disableParallelToolUse` switches keep the SAME thread key and trigger `needsToolSpecRefresh = true`.
 *
 * Acknowledgment: Thanks to community PR #22 discussions on multi-turn warm-cache stability;
 * implemented independently here alongside our `PromptPipeline` sanitization and generation-fenced registry.
 */
function hashToolListForKey(toolSignature?: string): string {
  const trimmed = (toolSignature || "").trim();
  if (!trimmed) return "none";
  const metaIdx = trimmed.indexOf("|choice=");
  const toolListPart = (metaIdx >= 0 ? trimmed.slice(0, metaIdx) : trimmed).trim();
  if (!toolListPart) return "none";
  const canonicalNames = toolListPart
    .split(",")
    .map((entry) => entry.trim().replace(/:d$/, ""))
    .filter(Boolean)
    .sort()
    .join(",");
  if (!canonicalNames) return "none";
  return crypto.createHash("sha256").update(canonicalNames).digest("hex").slice(0, 16);
}

/**
 * Self-contained pluggable strategy for the Opus 5.5 `task_stream` lane.
 * Unregistering this strategy (or setting `taskLaneEnabled=false` at runtime) cleanly
 * reverts the gateway to the standard `cloud` lane with zero side effects.
 */
export class TaskLaneStrategy implements ExecutionLaneStrategy {
  readonly id = "task" as const;
  private readonly registry: TaskLaneRegistry;
  private readonly activeEphemerals = new Map<string, { cred: OAuthCredential; proxyUrl?: string }>();
  private readonly orphanSweepAt = new Map<string, number>();
  private readonly orphanTimers = new Set<NodeJS.Timeout>();
  private activeOrphanSweeps = 0;
  private readonly maxConcurrentOrphanSweeps = 5;
  private sweepTimer?: NodeJS.Timeout;
  private disposed = false;

  constructor(maxEntries: number = DEFAULT_MAX_ENTRIES) {
    this.registry = new TaskLaneRegistry(maxEntries, (retired) => this.handleRetired(retired));
  }

  isEnabled(runtimeConfig?: ExecutionLaneRuntimeConfig): boolean {
    if (typeof runtimeConfig?.taskLaneEnabled === "boolean") {
      return runtimeConfig.taskLaneEnabled;
    }
    return (process.env.TASK_LANE_ENABLED ?? "false").trim().toLowerCase() === "true";
  }

  private resolveStateful(runtimeConfig?: ExecutionLaneRuntimeConfig): boolean {
    if (typeof runtimeConfig?.taskLaneStateful === "boolean") {
      return runtimeConfig.taskLaneStateful;
    }
    return isTaskLaneStateful();
  }

  private handleRetired(retired: RetiredTaskThread): void {
    if (!isTaskLaneAutoCleanupEnabled()) return;
    const meta = retired.retireMeta as { cred?: OAuthCredential; proxyUrl?: string } | undefined;
    if (!meta?.cred) return;
    retireOAuthTaskSessionAsync(meta.cred, retired.threadId, meta.proxyUrl);
  }

  private ensureSweepTimer(): void {
    if (this.sweepTimer || this.disposed) return;
    const timer = setInterval(() => {
      if (this.disposed) return;
      this.registry.sweepExpired();
    }, 5 * 60_000);
    timer.unref?.();
    this.sweepTimer = timer;
  }

  /**
   * Schedules a lazy, off-hot-path orphan sweep at most once per hour per account.
   * Zero latency impact on requests; jittered + concurrency-capped so large pools never stampede upstream;
   * never touches live stateful/ephemeral threads or runs < 30m old.
   */
  private scheduleOrphanSweep(
    accountKey: string,
    cred: OAuthCredential,
    anchorAgentId: string,
    proxyUrl?: string,
  ): void {
    if (this.disposed || !isTaskLaneAutoCleanupEnabled()) return;
    const now = Date.now();
    const lastSweep = this.orphanSweepAt.get(accountKey) ?? 0;
    if (now - lastSweep < 60 * 60_000) return;
    this.orphanSweepAt.set(accountKey, now);
    const delayMs = 5_000 + Math.floor(Math.random() * 25_000);
    const timer = setTimeout(() => {
      this.orphanTimers.delete(timer);
      if (this.disposed || !isTaskLaneAutoCleanupEnabled()) return;
      if (this.activeOrphanSweeps >= this.maxConcurrentOrphanSweeps) {
        // Defer cleanly so the next request on this account retries without spawning unbounded timers.
        this.orphanSweepAt.delete(accountKey);
        return;
      }
      this.activeOrphanSweeps += 1;
      const minAgeMs = Math.max(getTaskLaneIdleTtlMs(), 30 * 60_000);
      void sweepOrphanAnchorRunsAsync(cred, anchorAgentId, {
        proxyUrl,
        minAgeMs,
        maxDelete: 20,
        isTracked: (tid) => this.registry.hasThreadId(tid) || this.activeEphemerals.has(tid),
      }).finally(() => {
        this.activeOrphanSweeps = Math.max(0, this.activeOrphanSweeps - 1);
      });
    }, delayMs);
    timer.unref?.();
    this.orphanTimers.add(timer);
  }

  async prepareTurn(input: ExecutionLanePrepareInput): Promise<ExecutionLaneTurnHandle | null> {
    if (!input.isOAuthAccount || !input.oauthCred) return null;
    const oauthCred = input.oauthCred;
    let plannedStateful: { key: string; threadId: string } | null = null;
    try {
      this.ensureSweepTimer();
      const anchor = await ensureScheduledAnchor(oauthCred, input.effectiveProxy, {
        ...(input.runtimeConfig
          ? { promptOverride: input.runtimeConfig.taskLaneAnchorPrompt?.trim() || TASK_LANE_ANCHOR_PROMPT }
          : {}),
      });
      const accountKey = `${oauthCred.wsHost}::${oauthCred.clientId}`;
      this.scheduleOrphanSweep(accountKey, oauthCred, anchor.agentId, input.effectiveProxy);
      const stateless = !this.resolveStateful(input.runtimeConfig);
      const rawTc =
        input.turn.rawBody?.tool_choice && typeof input.turn.rawBody.tool_choice === "object"
          ? (input.turn.rawBody.tool_choice as { disable_parallel_tool_use?: unknown })
          : undefined;
      const disableParallelToolUse =
        input.turn.rawBody?.parallel_tool_calls === false || rawTc?.disable_parallel_tool_use === true;
      const toolSignature = input.hasActiveClientTools
        ? buildToolSignature(input.turn.tools, input.turn.toolChoice, disableParallelToolUse)
        : "";
      const hashSource =
        input.systemPromptForHash !== undefined ? input.systemPromptForHash : (input.customPrompt || "");
      const systemPromptHash = hashSource
        ? crypto
            .createHash("sha256")
            .update(normalizeSystemPromptForHash(hashSource))
            .digest("hex")
            .slice(0, 16)
        : "";
      const plan = this.registry.plan({
        anchorAgentId: anchor.agentId,
        conversationKey: input.turn.conversationKey,
        scope: input.turn.scope,
        priorAssistantTurns: input.turn.priorAssistantTurns ?? 0,
        priorPrefixHash: input.turn.priorPrefixHash,
        systemPromptHash,
        toolSignature,
        incognito: stateless,
        forceColdReplay: Boolean(input.forceColdReplay),
        accountKey: `${oauthCred.wsHost}::${oauthCred.clientId}`,
        retireMeta: { cred: oauthCred, proxyUrl: input.effectiveProxy },
        ...(typeof input.runtimeConfig?.taskLaneToolSpecEvery === "number"
          ? { toolSpecEvery: input.runtimeConfig.taskLaneToolSpecEvery }
          : {}),
      });
      if (!plan.ephemeral) {
        plannedStateful = { key: plan.key, threadId: plan.threadId };
      } else {
        this.activeEphemerals.set(plan.threadId, { cred: oauthCred, proxyUrl: input.effectiveProxy });
      }

      // Upstream ignores `custom_prompt` in task_stream scope. Instead of prepending it onto
      // `overridePromptText` (which would cause >140KB OOB `.txt` offloading or multi-chunk
      // splitting to bury `<caller_context>` + `Schemas:` inside chunk 0 or an archive file!),
      // pass it as `customPrompt` with `inlineCustomPromptMode` so `finalizePromptChunksAndOutOfBandText`
      // reserves exact byte headroom and folds it directly into the FINAL WS message frame right
      // beside the user's latest turn.
      let laneCustomPrompt: string | null = null;
      let inlineCustomPromptMode: "caller_context" | "raw" | undefined;
      let sentFullToolSpec = false;
      const perTurnNotice = input.perTurnSystemPrompt?.trim() || "";
      if (
        input.customPrompt &&
        (!plan.incremental || ((input.hasActiveClientTools || plan.driftResync) && plan.needsToolSpecRefresh))
      ) {
        laneCustomPrompt = input.customPrompt;
        inlineCustomPromptMode = "caller_context";
        sentFullToolSpec = true;
      } else if (plan.incremental) {
        const compactReminder = input.hasActiveClientTools
          ? buildWarmTaskToolIndexReminder(input.turn.tools)
          : "";
        if (perTurnNotice && compactReminder) {
          laneCustomPrompt = `<caller_context>\n${perTurnNotice}\n</caller_context>\n\n${compactReminder}`;
          inlineCustomPromptMode = "raw";
        } else if (perTurnNotice) {
          laneCustomPrompt = perTurnNotice;
          inlineCustomPromptMode = "caller_context";
        } else if (compactReminder) {
          laneCustomPrompt = compactReminder;
          inlineCustomPromptMode = "raw";
        }
      }

      // Make the effort tier effective: upstream ignores `thinking_effort` for reasoning length, so append a
      // per-tier directive (every turn, incl. incremental) beside the user's latest turn. `off`/unknown add nothing.
      const effortDirective =
        !input.skipEffortDirective && isTaskLaneEffortDirectiveEnabled()
          ? resolveTaskLaneEffortDirective(input.selection.thinkingEffort, {
              hasActiveClientTools: input.hasActiveClientTools,
              customPrompt: input.customPrompt,
            })
          : "";
      if (effortDirective) {
        if (!laneCustomPrompt) {
          laneCustomPrompt = effortDirective;
          inlineCustomPromptMode = "caller_context";
        } else if (inlineCustomPromptMode === "raw") {
          laneCustomPrompt = `${laneCustomPrompt}\n\n<caller_context>\n${effortDirective}\n</caller_context>`;
        } else {
          laneCustomPrompt = `${laneCustomPrompt}\n\n${effortDirective}`;
        }
      }

      let released = false;
      let completed = false;
      return {
        laneId: this.id,
        threadId: plan.threadId,
        incremental: plan.incremental,
        allowTaskStreamScope: true,
        customPrompt: laneCustomPrompt,
        ...(plan.threadAttachments && plan.threadAttachments.length > 0 ? { threadAttachments: plan.threadAttachments } : {}),
        ...(inlineCustomPromptMode ? { inlineCustomPromptMode } : {}),
        overridePromptText: input.overridePromptText,
        ...(effortDirective ? { effortDirectiveApplied: true } : {}),
        onTurnCompleted: (nextPrefixHashes, meta?: ExecutionLaneTurnCompletedMeta) => {
          if (!plan.ephemeral) {
            const emittedCount = meta?.emittedToolCallsCount ?? 0;
            const respText = meta?.responseText || "";
            // Strip fenced code blocks (` ``` ` / `~~~`), blockquotes, AND inline backticks (`<tool_call>`)
            // before checking raw `<tool_call>` mentions so technical explanations never falsely mark a turn as drifted.
            const proseRespText = stripCodeAndQuotesForRefusalCheck(respText).replace(/`[^`\n]*`/g, " ");
            // Only mark drifted on genuine tool-protocol breakdown (talking about `<tool_call>`
            // without emitting one, or emitting a soft refusal). A normal final text answer after
            // `[TOOL_RESULT]` is expected task completion, NOT drift.
            // A hijack retry sent a stripped system prompt on this thread: mark it drifted so the next warm turn
            // re-sends the full system prompt + tool spec once (same key, so the thread stays incremental).
            const drifted =
              Boolean(input.systemPromptStripped) ||
              (input.hasActiveClientTools &&
                emittedCount === 0 &&
                (/<tool_call>|client_tool_call/i.test(proseRespText) || isLikelySoftRefusal(respText)));
            completed = this.registry.markCompleted(
              plan.key,
              plan.threadId,
              input.turn.priorAssistantTurns ?? 0,
              nextPrefixHashes,
              plan.generation,
              toolSignature,
              undefined,
              plan.accountGeneration,
              {
                sentFullToolSpec,
                drifted,
                ...(meta?.attachmentRefs && meta.attachmentRefs.length > 0 ? { attachmentRefs: meta.attachmentRefs } : {}),
              },
            );
          } else {
            completed = true;
          }
        },
        onTurnError: (err) => {
          if (!plan.ephemeral) {
            this.registry.invalidate(plan.key, { emitRetire: true, expectedThreadId: plan.threadId });
          }
          const msg = err instanceof Error ? err.message : String(err);
          if (/no longer exists/i.test(msg)) {
            forgetScheduledAnchor(oauthCred);
          }
        },
        onTurnFinally: () => {
          if (released) return;
          released = true;
          if (!plan.ephemeral) {
            // N2: If ANY stateful run (cold or incremental) aborted/ended without completing, invalidate and
            // retire the thread so it never lingers as a stuck active warm entry or orphan upstream run.
            if (!completed) {
              this.registry.invalidate(plan.key, { emitRetire: true, expectedThreadId: plan.threadId });
            }
            this.registry.releaseInflight(plan.key, plan.threadId);
          } else {
            this.activeEphemerals.delete(plan.threadId);
            if (isTaskLaneAutoCleanupEnabled()) {
              retireOAuthTaskSessionAsync(oauthCred, plan.threadId, input.effectiveProxy);
            }
          }
        },
      };
    } catch (err) {
      // N3: Invalidate & release inflight reservation if anything threw after `plan()` succeeded.
      if (plannedStateful) {
        this.registry.invalidate(plannedStateful.key, { emitRetire: true, expectedThreadId: plannedStateful.threadId });
        this.registry.releaseInflight(plannedStateful.key, plannedStateful.threadId);
      }
      // Never fail the request because of the lane: degrade to the normal cloud lane.
      console.warn(
        JSON.stringify({
          event: "task_lane_anchor_unavailable",
          message: err instanceof Error ? err.message.slice(0, 200) : String(err).slice(0, 200),
        }),
      );
      return null;
    }
  }

  invalidateAccount(rawKey: string): number {
    const cred = parseQuickCredential(rawKey);
    if (cred.mode === "oauth" && cred.oauth) {
      return this.registry.invalidateByAccountKey(`${cred.oauth.wsHost}::${cred.oauth.clientId}`);
    }
    return 0;
  }

  /** O(1) check whether a task-lane thread currently has an active streaming turn in flight. */
  isInFlightThread(threadId: string): boolean {
    return this.registry.isThreadInFlight(threadId) || this.activeEphemerals.has(threadId);
  }

  /** Retires all cached task-lane mappings (e.g. when runtime lane settings are toggled). */
  invalidateAll(): void {
    this.registry.retireAll("invalidated");
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    if (this.sweepTimer) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = undefined;
    }
    for (const t of this.orphanTimers) {
      clearTimeout(t);
    }
    this.orphanTimers.clear();
    const drained = this.registry.drainAllForShutdown();
    const ephemerals = [...this.activeEphemerals.entries()];
    this.activeEphemerals.clear();
    if (!isTaskLaneAutoCleanupEnabled()) {
      await flushScheduledPurges(undefined, 2_000);
      return;
    }
    const toDelete: Array<{ threadId: string; cred: OAuthCredential; proxyUrl?: string }> = [];
    const seenIds = new Set<string>();
    for (const item of drained) {
      const meta = item.retireMeta as { cred?: OAuthCredential; proxyUrl?: string } | undefined;
      if (meta?.cred && !seenIds.has(item.threadId)) {
        seenIds.add(item.threadId);
        toDelete.push({ threadId: item.threadId, cred: meta.cred, proxyUrl: meta.proxyUrl });
      }
    }
    for (const [threadId, meta] of ephemerals) {
      if (!seenIds.has(threadId)) {
        seenIds.add(threadId);
        toDelete.push({ threadId, cred: meta.cred, proxyUrl: meta.proxyUrl });
      }
    }
    if (toDelete.length > 0) {
      let delTimer: NodeJS.Timeout | undefined;
      let cursor = 0;
      const workerCount = Math.min(6, toDelete.length);
      const boundedDelete = Promise.all(
        Array.from({ length: workerCount }, async () => {
          while (cursor < toDelete.length) {
            const d = toDelete[cursor++]!;
            await softDeleteOAuthSession(d.cred, d.threadId, d.proxyUrl).catch(() => undefined);
          }
        }),
      );
      try {
        await Promise.race([
          boundedDelete,
          new Promise<void>((resolve) => {
            delTimer = setTimeout(resolve, 3_000);
            delTimer.unref?.();
          }),
        ]);
      } finally {
        if (delTimer) clearTimeout(delTimer);
      }
    }
    await flushScheduledPurges(
      toDelete.map((d) => ({ cred: d.cred, proxyUrl: d.proxyUrl })),
      2_500,
    );
  }
}

/** Exposed for unit tests / diagnostics. */
export function _taskLaneThreadIdForTest(anchorAgentId: string, suffix: string): string {
  return buildThreadId(anchorAgentId, suffix);
}
