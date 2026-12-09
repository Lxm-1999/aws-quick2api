import type { OutboundEditBranch } from "../turn-frame-builder.js";
import { TurnProtocolTracker } from "../turn-protocol-state.js";

/**
 * Turn-scoped S2C frame types that MUST carry an explicit thread/root anchor once
 * upstream has tagged the active turn with a matching `thread_id`.
 * Prevents threadless frames from another multiplexed session bleeding into or
 * terminating the current turn on a shared WebSocket.
 */
export const THREAD_SCOPED_TURN_EVENTS: ReadonlySet<string> = new Set([
  "text_delta",
  "thinking_delta",
  "tool_start",
  "tool_arguments",
  "tool_call",
  "tool_result",
  "tool_error",
  "tool_progress",
  "turn_usage",
  "message_complete",
  "stream_ended",
  "session_end",
  "turn_aborted",
  "permission_request",
  "approval_requested",
  "auto_install_request",
  "graph_auth_request",
]);

export interface ExtractedFrameThreadIds {
  evThreadId: string;
  payloadRootId: string;
}

export function extractFrameThreadIds(
  evObj: Record<string, unknown>,
  evPayload: Record<string, unknown>,
): ExtractedFrameThreadIds {
  const pick = (v: unknown): string => (typeof v === "string" ? v.trim() : "");
  const evThreadId =
    pick(evObj.thread_id) ||
    pick(evPayload.thread_id) ||
    pick(evPayload.kernel_thread_id) ||
    pick(evPayload.session_id) ||
    pick(evPayload.conversation_id);
  const payloadRootId = pick(evPayload.root_session_id);
  return { evThreadId, payloadRootId };
}

export interface WsFrameGuardOptions {
  threadId: string;
  effectiveRootThreadId: string;
  editBranch?: Pick<OutboundEditBranch, "rootSessionId" | "threadId">;
  isReusedOpenWs: boolean;
  allowTaskStreamScope?: boolean;
}

/**
 * Pure, WS-free and timer-free per-turn S2C frame isolation state machine (V4/V5/V6).
 *
 * Enforces:
 * - Foreign `scope: "task_stream"` frame rejection unless explicitly opted in.
 * - Hard `payload.root_session_id` isolation across shared WebSockets.
 * - Root-anchored (or single non-reused WS) `edit_message` branch adoption (no wildcard `branch-*`).
 * - Threadless turn-event rejection once a matching `thread_id` has been observed.
 * - Strict terminal-frame verification for Primary Shared WS abort draining.
 */
export class WsFrameGuard {
  private readonly threadId: string;
  private effectiveRootThreadId: string;
  private activeKernelThreadId: string;
  private adoptedEditBranchId: string | undefined;
  private hasObservedMatchingThreadId = false;
  private readonly editBranch: Pick<OutboundEditBranch, "rootSessionId" | "threadId"> | undefined;
  private readonly isReusedOpenWs: boolean;
  private readonly allowTaskStreamScope: boolean;

  constructor(options: WsFrameGuardOptions) {
    this.threadId = options.threadId;
    this.effectiveRootThreadId = options.effectiveRootThreadId;
    this.activeKernelThreadId = options.threadId;
    this.editBranch = options.editBranch;
    this.isReusedOpenWs = options.isReusedOpenWs;
    this.allowTaskStreamScope = Boolean(options.allowTaskStreamScope);
  }

  isKnownRootId(id: string): boolean {
    return id === this.effectiveRootThreadId || id === this.threadId || id === this.editBranch?.rootSessionId;
  }

  isKnownThreadId(id: string): boolean {
    return (
      id === this.threadId ||
      id === this.activeKernelThreadId ||
      id === this.effectiveRootThreadId ||
      id === this.editBranch?.threadId
    );
  }

  getActiveKernelThreadId(): string {
    return this.activeKernelThreadId || this.threadId;
  }

  getEffectiveRootThreadId(): string {
    return this.effectiveRootThreadId;
  }

  getEffectiveFinishThreadId(realThreadId: string): string {
    return this.activeKernelThreadId || realThreadId;
  }

  isForeignTaskStreamScope(ev: Record<string, unknown>): boolean {
    const evScope = typeof ev.scope === "string" ? ev.scope.trim() : "";
    return evScope === "task_stream" && !this.allowTaskStreamScope;
  }

  /**
   * Evaluates root/thread isolation and `editBranch` adoption for an inbound turn frame.
   * When returning `false`, callers MUST only observe `{ _transport: ev._transport }`
   * (never the full frame) and skip further frame processing.
   */
  shouldAcceptTurnFrame(evType: string, evThreadId: string, payloadRootId: string): boolean {
    // Hard root_session_id isolation: drop any frame (including threadless or `branch-*` frames)
    // whose explicit `payload.root_session_id` points to a different session tree.
    if (payloadRootId && !this.isKnownRootId(payloadRootId)) {
      return false;
    }

    // Adopt new branch IDs emitted during `edit_message` branching ONLY when anchored to our own root
    // (or once before branch lock on a dedicated non-shared WS).
    if (
      this.editBranch &&
      evThreadId &&
      evThreadId.startsWith("branch-") &&
      (evType === "runs_updated" || evType === "tree_delta" || evType === "tree_sync" || evType === "message_start")
    ) {
      const rootExplicitlyMatched = Boolean(payloadRootId && this.isKnownRootId(payloadRootId));
      const canAdoptWithoutRoot =
        !payloadRootId &&
        !this.adoptedEditBranchId &&
        !this.isReusedOpenWs &&
        (evType === "runs_updated" || evType === "message_start");
      if (rootExplicitlyMatched || canAdoptWithoutRoot) {
        this.adoptedEditBranchId = evThreadId;
        this.activeKernelThreadId = evThreadId;
      }
    }

    // Strict per-thread S2C isolation: ignore any stale/late frames from another thread_id
    // (no wildcard `branch-*` pass-through, and once an edit branch is adopted, reject sibling branches
    // even when sharing the same root_session_id) and reject threadless content/terminal/error frames
    // once the upstream has tagged this turn with a matching thread_id.
    if (evThreadId) {
      if (this.adoptedEditBranchId && evThreadId.startsWith("branch-") && evThreadId !== this.adoptedEditBranchId) {
        return false;
      }
      if (!this.isKnownThreadId(evThreadId) && !(payloadRootId && this.isKnownRootId(payloadRootId))) {
        return false;
      }
      this.hasObservedMatchingThreadId = true;
    } else if (this.hasObservedMatchingThreadId && !payloadRootId && THREAD_SCOPED_TURN_EVENTS.has(evType)) {
      return false;
    }

    return true;
  }

  /**
   * Applies an inbound `tree_sync` / `tree_delta` payload.
   * Returns `false` when the payload belongs to a foreign `root_session_id`
   * (callers MUST continue without resetting the idle timer).
   */
  applyTreeSync(payload: Record<string, unknown>, evThreadId: string): boolean {
    const syncInfo = TurnProtocolTracker.parseTreeSync(payload);
    if (syncInfo.rootSessionId && !this.isKnownRootId(syncInfo.rootSessionId)) {
      return false;
    }
    const treeAnchoredToUs =
      Boolean(syncInfo.rootSessionId && this.isKnownRootId(syncInfo.rootSessionId)) ||
      Boolean(evThreadId && this.isKnownThreadId(evThreadId));
    if (treeAnchoredToUs) {
      if (syncInfo.activeBranchId) {
        if (this.editBranch && syncInfo.activeBranchId.startsWith("branch-")) {
          this.adoptedEditBranchId = syncInfo.activeBranchId;
        }
        this.activeKernelThreadId = syncInfo.activeBranchId;
      }
      if (syncInfo.rootSessionId && !this.effectiveRootThreadId) {
        this.effectiveRootThreadId = syncInfo.rootSessionId;
      }
    }
    return true;
  }

  adoptPayloadKernelThreadId(payload: Record<string, unknown>): void {
    if (typeof payload.kernel_thread_id === "string" && payload.kernel_thread_id.trim()) {
      this.activeKernelThreadId = payload.kernel_thread_id.trim();
    }
  }

  /**
   * Checks whether a decoded frame received during Primary Shared WS abort drain
   * is an explicit, thread/root-anchored terminal confirmation for THIS turn.
   */
  isDrainTerminalFrame(ev: Record<string, unknown>): boolean {
    const et = String(ev.type || "").toLowerCase();
    if (this.isForeignTaskStreamScope(ev)) return false;
    const evPayload = (ev.payload && typeof ev.payload === "object" ? ev.payload : {}) as Record<string, unknown>;
    const { evThreadId: evTid, payloadRootId: evRootId } = extractFrameThreadIds(ev, evPayload);
    if (evRootId && !this.isKnownRootId(evRootId)) return false;
    if (evTid && !this.isKnownThreadId(evTid)) return false;
    // Require explicit thread/root confirmation during shared-WS drain so threadless
    // background frames cannot prematurely reclaim a socket whose aborted turn is still streaming.
    if (!evTid && !evRootId) return false;
    if (et === "message_complete" && evPayload.continuation_expected === true) return false;
    return et === "turn_aborted" || et === "message_complete" || et === "stream_ended";
  }
}
