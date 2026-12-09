import type { OAuthCredential } from "../aws-quick/oauth-client.js";
import type { GatewayLane, ModelSelection } from "../aws-quick/types.js";
import type { ThreadAttachmentRef } from "./stream/cloud-tool-guard.js";
import type { ParsedProtocolTurn } from "./types.js";

/**
 * Runtime switches for pluggable execution lanes (hot-reloadable via Dashboard Settings).
 */
export interface ExecutionLaneRuntimeConfig {
  taskLaneEnabled?: boolean;
  taskLaneStateful?: boolean;
  taskLaneAnchorPrompt?: string;
  taskLaneToolSpecEvery?: number;
}

export interface ExecutionLanePrepareInput {
  selection: ModelSelection;
  isOAuthAccount: boolean;
  oauthCred?: OAuthCredential;
  effectiveProxy?: string;
  turn: ParsedProtocolTurn;
  customPrompt: string | null;
  /** Client system prompt + structured-output rule WITHOUT `toolBridgePrompt` so dynamic tool changes reuse the warm thread via `needsToolSpecRefresh`. */
  systemPromptForHash?: string;
  /** Sanitized new mid-conversation `system`/`developer` notices from the current turn (delivered on incremental Task Lane continuations). */
  perTurnSystemPrompt?: string;
  hasActiveClientTools: boolean;
  overridePromptText?: string;
  forceColdReplay?: boolean;
  /** This attempt sent a stripped system prompt (hijack retry); the next warm turn re-sends the full prompt once. */
  systemPromptStripped?: boolean;
  /** Content-filter retry: leave out the gateway-appended per-effort reasoning directive. */
  skipEffortDirective?: boolean;
  runtimeConfig?: ExecutionLaneRuntimeConfig;
}

export interface ExecutionLaneTurnCompletedMeta {
  emittedToolCallsCount?: number;
  responseText?: string;
  attachmentRefs?: ThreadAttachmentRef[];
}

/**
 * Per-turn lifecycle handle returned by an `ExecutionLaneStrategy`.
 * Keeps `QuickExecutionEngine` completely agnostic of lane-specific internals.
 */
export interface ExecutionLaneTurnHandle {
  readonly laneId: GatewayLane;
  readonly threadId: string;
  readonly incremental: boolean;
  readonly allowTaskStreamScope: boolean;
  readonly customPrompt: string | null;
  /** Verified attachment references uploaded on earlier turn(s) of this warm lane thread. */
  readonly threadAttachments?: ThreadAttachmentRef[];
  /**
   * When set, `finalizePromptChunksAndOutOfBandText` folds `effectiveCustomPrompt` into the final
   * WS message chunk (after OOB `.txt` offloading & multi-chunk splitting) and clears `effectiveCustomPrompt`
   * so lanes that ignore native `custom_prompt` never lose tool schemas inside OOB archives or early chunks.
   */
  readonly inlineCustomPromptMode?: "caller_context" | "raw";
  readonly overridePromptText?: string;
  /** True when this lane appended a gateway effort directive to customPrompt for this turn. */
  readonly effortDirectiveApplied?: boolean;
  onResolvedModel?(modelId: string): void;
  onTurnCompleted?(nextPrefixHashes: string[], meta?: ExecutionLaneTurnCompletedMeta): void;
  onTurnError?(err: unknown): void;
  onTurnFinally?(): void;
}

/**
 * Pluggable strategy contract for alternative upstream execution lanes (mirrors
 * `SystemPromptStrategy` / `ClientProfileRegistry`). Registering or removing a strategy
 * in `ExecutionLaneRegistry` cleanly enables or uninstalls the lane without modifying
 * core engine streaming/transport logic.
 */
export interface ExecutionLaneStrategy {
  readonly id: GatewayLane;
  isEnabled(runtimeConfig?: ExecutionLaneRuntimeConfig): boolean;
  prepareTurn(input: ExecutionLanePrepareInput): Promise<ExecutionLaneTurnHandle | null>;
  invalidateAccount?(rawKey: string): number;
  sweepExpired?(): void;
  dispose?(): void | Promise<void>;
}

export class ExecutionLaneRegistry {
  private readonly strategies = new Map<GatewayLane, ExecutionLaneStrategy>();

  register(strategy: ExecutionLaneStrategy): this {
    this.strategies.set(strategy.id, strategy);
    return this;
  }

  unregister(id: GatewayLane): boolean {
    const existing = this.strategies.get(id);
    existing?.dispose?.();
    return this.strategies.delete(id);
  }

  get(id: GatewayLane): ExecutionLaneStrategy | undefined {
    return this.strategies.get(id);
  }

  isLaneEnabled(id: GatewayLane, runtimeConfig?: ExecutionLaneRuntimeConfig): boolean {
    const strategy = this.strategies.get(id);
    if (!strategy) return false;
    return strategy.isEnabled(runtimeConfig);
  }

  async prepareTurn(
    lane: GatewayLane | undefined,
    input: ExecutionLanePrepareInput,
  ): Promise<ExecutionLaneTurnHandle | null> {
    if (!lane || lane === "cloud") return null;
    const strategy = this.strategies.get(lane);
    if (!strategy || !strategy.isEnabled(input.runtimeConfig)) return null;
    return strategy.prepareTurn(input);
  }

  invalidateAccountAll(rawKey: string): number {
    let total = 0;
    for (const strategy of this.strategies.values()) {
      total += strategy.invalidateAccount?.(rawKey) ?? 0;
    }
    return total;
  }

  sweepAll(): void {
    for (const strategy of this.strategies.values()) {
      strategy.sweepExpired?.();
    }
  }

  async disposeAll(): Promise<void> {
    const tasks: Array<Promise<void>> = [];
    for (const strategy of this.strategies.values()) {
      const res = strategy.dispose?.();
      if (res && typeof (res as Promise<void>).then === "function") {
        tasks.push(res as Promise<void>);
      }
    }
    if (tasks.length > 0) {
      await Promise.allSettled(tasks);
    }
  }
}
