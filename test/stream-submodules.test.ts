import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { describe, it } from "node:test";
import WebSocket from "ws";
import {
  cborEncode,
  decodeGatewayFrame,
  encodeEventStream,
  encodeGatewayJsonFrame,
} from "../src/aws-quick/event-stream-cbor.js";
import {
  isHighDistinctivenessAccountName,
  StreamingAccountPiiRedactor,
} from "../src/core/stream/account-pii-redactor.js";
import {
  ApprovalAutoDenier,
  MAX_APPROVAL_DENIALS_PER_TURN,
} from "../src/core/stream/approval-auto-denier.js";
import {
  CloudToolGuard,
  extractThreadAttachmentRefs,
  mergeThreadAttachmentRefs,
  sanitizeAttachmentFilename,
} from "../src/core/stream/cloud-tool-guard.js";
import {
  DEFAULT_NATIVE_TOOL_KEY,
  NativeToolTracker,
} from "../src/core/stream/native-tool-tracker.js";
import {
  buildContentFilterError,
  buildEventStreamDecodeError,
  buildUpstreamFrameError,
  buildWsCloseError,
  buildWsPingError,
  classifyUpstreamErrorFrame,
  type GuardrailGatewayError,
} from "../src/core/stream/stream-error-classifier.js";
import {
  HIJACK_GUARD_MAX_BUFFER_CHARS,
  SOFT_REFUSAL_GUARD_MAX_BUFFER_CHARS,
  StreamLeadGuard,
  weightedGuardLen,
} from "../src/core/stream/stream-lead-guard.js";
import { WsDrainManager } from "../src/core/stream/ws-drain-manager.js";
import {
  THREAD_SCOPED_TURN_EVENTS,
  WsFrameGuard,
  extractFrameThreadIds,
} from "../src/core/stream/ws-frame-guard.js";
import { GatewayError } from "../src/core/types.js";
import type { WarmSessionPool } from "../src/core/warm-session-pool.js";
import { isPrivateOrReservedIp } from "../src/utils/ip-safety.js";

class FakeWs extends EventEmitter {
  readyState: number = WebSocket.OPEN;
  sentFrames: Array<Uint8Array | string> = [];
  closeCalls = 0;
  terminateCalls = 0;
  throwOnSend = false;
  emitErrorOnTerminate = false;
  throwOnTerminate = false;
  private closeResolve: (() => void) | null = null;
  readonly closedPromise: Promise<void>;

  constructor() {
    super();
    this.closedPromise = new Promise<void>((resolve) => {
      this.closeResolve = resolve;
    });
  }

  send(data: Uint8Array | string, cb?: (err?: Error) => void): void {
    if (this.throwOnSend) {
      throw new Error("synthetic ws send failure");
    }
    this.sentFrames.push(data);
    if (typeof cb === "function") cb();
  }

  close(): void {
    this.closeCalls += 1;
    this.readyState = WebSocket.CLOSED;
    this.closeResolve?.();
    this.closeResolve = null;
  }

  terminate(): void {
    this.terminateCalls += 1;
    this.readyState = WebSocket.CLOSED;
    if (this.emitErrorOnTerminate) {
      this.emit("error", new Error("synthetic ws terminate error"));
    }
    if (this.throwOnTerminate) {
      throw new Error("synthetic ws terminate failure");
    }
  }
}

function encodeServerEventFrame(ev: Record<string, unknown>): Buffer {
  const jsonBytes = Buffer.from(JSON.stringify(ev), "utf8");
  const cborBody = cborEncode({ payload: jsonBytes });
  return Buffer.from(
    encodeEventStream(
      {
        ":event-type": "rawOutputEvent",
        ":content-type": "application/cbor",
        ":message-type": "event",
      },
      cborBody,
    ),
  );
}

function createMockWarmPool(releaseResult = true) {
  const endedSlots: string[] = [];
  const released: Array<{ slotId: string; ws: WebSocket }> = [];
  const warmPool = {
    trackActiveWsEnd(slotId: string): void {
      endedSlots.push(slotId);
    },
    releaseUntouchedWs(slotId: string, ws: WebSocket): boolean {
      released.push({ slotId, ws });
      return releaseResult;
    },
  } as unknown as WarmSessionPool;
  return { warmPool, endedSlots, released };
}

// Synthetic secret-like strings constructed at runtime so static preflight scanners never trip.
function makeSyntheticProxyUrl(): string {
  return ["http://", "proxyuser", ":", "SecretPass99", "@10.0.0.1:8080"].join("");
}

function makeSyntheticSubKey(): string {
  return ["sk-aq-", "abcdef1234567890", "abcdef1234567890"].join("");
}

function makeSyntheticOAuthToken(): string {
  return ["aor", "SyntheticTok", "1234567890", "abcdefghij", "9999"].join("");
}

describe("src/core/stream/* direct unit tests", () => {
  describe("ws-frame-guard.ts", () => {
    it("extractFrameThreadIds respects top-level precedence, payload fallback order, root_session_id, and trimming", () => {
      assert.deepEqual(
        extractFrameThreadIds(
          { thread_id: "  top-tid  " },
          {
            thread_id: "payload-tid",
            kernel_thread_id: "kernel-tid",
            session_id: "sess-tid",
            conversation_id: "conv-tid",
            root_session_id: "  root-001  ",
          },
        ),
        { evThreadId: "top-tid", payloadRootId: "root-001" },
      );

      // Whitespace-only top-level falls through to payload.thread_id
      assert.deepEqual(
        extractFrameThreadIds(
          { thread_id: "   " },
          {
            thread_id: " payload-tid ",
            kernel_thread_id: "kernel-tid",
            session_id: "sess-tid",
            conversation_id: "conv-tid",
          },
        ),
        { evThreadId: "payload-tid", payloadRootId: "" },
      );

      // Fallback: kernel_thread_id -> session_id -> conversation_id
      assert.deepEqual(
        extractFrameThreadIds(
          { thread_id: 123 as unknown as string },
          {
            thread_id: "",
            kernel_thread_id: " kernel-tid ",
            session_id: "sess-tid",
            conversation_id: "conv-tid",
          },
        ),
        { evThreadId: "kernel-tid", payloadRootId: "" },
      );

      assert.deepEqual(
        extractFrameThreadIds(
          {},
          {
            kernel_thread_id: "  ",
            session_id: " sess-tid ",
            conversation_id: "conv-tid",
          },
        ),
        { evThreadId: "sess-tid", payloadRootId: "" },
      );

      assert.deepEqual(
        extractFrameThreadIds(
          {},
          {
            session_id: null,
            conversation_id: " conv-tid ",
            root_session_id: 42,
          },
        ),
        { evThreadId: "conv-tid", payloadRootId: "" },
      );
    });

    it("isForeignTaskStreamScope rejects task_stream by default and allows it when allowTaskStreamScope is true", () => {
      const defaultGuard = new WsFrameGuard({
        threadId: "t-main",
        effectiveRootThreadId: "root-main",
        isReusedOpenWs: true,
      });
      assert.equal(defaultGuard.isForeignTaskStreamScope({ scope: "task_stream" }), true);
      assert.equal(defaultGuard.isForeignTaskStreamScope({ scope: "  task_stream  " }), true);
      assert.equal(defaultGuard.isForeignTaskStreamScope({ scope: "main" }), false);
      assert.equal(defaultGuard.isForeignTaskStreamScope({}), false);

      const allowedGuard = new WsFrameGuard({
        threadId: "t-task",
        effectiveRootThreadId: "root-task",
        isReusedOpenWs: false,
        allowTaskStreamScope: true,
      });
      assert.equal(allowedGuard.isForeignTaskStreamScope({ scope: "task_stream" }), false);
    });

    it("V4 editBranch hardening drops foreign branches, blocks unanchored adoption on reused WS, and locks adoptedEditBranchId", () => {
      const reusedGuard = new WsFrameGuard({
        threadId: "t-orig",
        effectiveRootThreadId: "root-ours",
        editBranch: { rootSessionId: "root-ours", threadId: "t-edit-parent" },
        isReusedOpenWs: true,
      });

      // Foreign branch with foreign root_session_id -> dropped
      assert.equal(reusedGuard.shouldAcceptTurnFrame("runs_updated", "branch-victim", "root-foreign"), false);
      assert.equal(reusedGuard.getActiveKernelThreadId(), "t-orig");

      // Foreign branch without root_session_id on reused WS -> NOT adopted & dropped
      assert.equal(reusedGuard.shouldAcceptTurnFrame("runs_updated", "branch-victim", ""), false);
      assert.equal(reusedGuard.shouldAcceptTurnFrame("message_start", "branch-victim", ""), false);
      assert.equal(reusedGuard.getActiveKernelThreadId(), "t-orig");

      // Legitimate branch-1 anchored to matching root_session_id -> adopted & locked
      assert.equal(reusedGuard.shouldAcceptTurnFrame("runs_updated", "branch-1", "root-ours"), true);
      assert.equal(reusedGuard.getActiveKernelThreadId(), "branch-1");
      assert.equal(reusedGuard.shouldAcceptTurnFrame("text_delta", "branch-1", ""), true);

      // Subsequent unanchored foreign branch-2 -> NOT adopted & dropped
      assert.equal(reusedGuard.shouldAcceptTurnFrame("runs_updated", "branch-2", ""), false);
      assert.equal(reusedGuard.shouldAcceptTurnFrame("text_delta", "branch-2", ""), false);
      assert.equal(reusedGuard.getActiveKernelThreadId(), "branch-1");
    });

    it("V4 canAdoptWithoutRoot allows single adoption on dedicated non-reused WS for runs_updated/message_start only, never text_delta", () => {
      const dedicatedGuard = new WsFrameGuard({
        threadId: "t-orig",
        effectiveRootThreadId: "root-ours",
        editBranch: { rootSessionId: "root-ours", threadId: "t-orig" },
        isReusedOpenWs: false,
      });

      // Unanchored text_delta / tree_delta must NOT adopt
      assert.equal(dedicatedGuard.shouldAcceptTurnFrame("text_delta", "branch-nope", ""), false);
      assert.equal(dedicatedGuard.shouldAcceptTurnFrame("tree_delta", "branch-nope", ""), false);
      assert.equal(dedicatedGuard.getActiveKernelThreadId(), "t-orig");

      // First unanchored message_start adopts branch-1 and locks adoptedEditBranchId
      assert.equal(dedicatedGuard.shouldAcceptTurnFrame("message_start", "branch-1", ""), true);
      assert.equal(dedicatedGuard.getActiveKernelThreadId(), "branch-1");

      // Second unanchored runs_updated cannot re-adopt branch-2 once locked
      assert.equal(dedicatedGuard.shouldAcceptTurnFrame("runs_updated", "branch-2", ""), false);
      assert.equal(dedicatedGuard.getActiveKernelThreadId(), "branch-1");

      // Separate dedicated WS verifying runs_updated also adopts once
      const dedicatedGuard2 = new WsFrameGuard({
        threadId: "t-orig",
        effectiveRootThreadId: "root-ours",
        editBranch: { rootSessionId: "root-ours", threadId: "t-orig" },
        isReusedOpenWs: false,
      });
      assert.equal(dedicatedGuard2.shouldAcceptTurnFrame("runs_updated", "branch-alpha", ""), true);
      assert.equal(dedicatedGuard2.getActiveKernelThreadId(), "branch-alpha");
      assert.equal(dedicatedGuard2.shouldAcceptTurnFrame("message_start", "branch-beta", ""), false);
    });

    it("V5 threadless frame guard rejects foreign roots, allows legacy pre-tag threadless frames, then drops thread-scoped threadless frames", () => {
      const guard = new WsFrameGuard({
        threadId: "t-main",
        effectiveRootThreadId: "root-main",
        isReusedOpenWs: true,
      });

      // Foreign payloadRootId dropped even when evThreadId is empty
      assert.equal(guard.shouldAcceptTurnFrame("text_delta", "", "root-other"), false);
      assert.equal(guard.shouldAcceptTurnFrame("routing_decision", "", "root-other"), false);

      // Before any matching evThreadId is observed, threadless text_delta passes (legacy mock compat)
      assert.equal(guard.shouldAcceptTurnFrame("text_delta", "", ""), true);

      // Observe a matching evThreadId -> arms strict threadless rejection
      assert.equal(guard.shouldAcceptTurnFrame("message_start", "t-main", ""), true);

      // Every thread-scoped event without thread_id or root_session_id is now dropped
      for (const evType of THREAD_SCOPED_TURN_EVENTS) {
        assert.equal(
          guard.shouldAcceptTurnFrame(evType, "", ""),
          false,
          `expected threadless ${evType} to be dropped after matching thread_id observed`,
        );
      }

      // Threadless turn-scoped event WITH matching root_session_id still passes
      assert.equal(guard.shouldAcceptTurnFrame("text_delta", "", "root-main"), true);

      // Non-thread-scoped control events still pass without thread_id
      assert.equal(guard.shouldAcceptTurnFrame("routing_decision", "", ""), true);
      assert.equal(guard.shouldAcceptTurnFrame("keepalive", "", ""), true);
    });

    it("applyTreeSync blocks foreign roots, adopts anchored branches, ignores unanchored syncs, and preserves non-empty effectiveRootThreadId", () => {
      const guard = new WsFrameGuard({
        threadId: "t-1",
        effectiveRootThreadId: "root-1",
        editBranch: { rootSessionId: "root-1", threadId: "t-1" },
        isReusedOpenWs: false,
      });

      // Foreign root_session_id -> returns false, no mutation
      assert.equal(
        guard.applyTreeSync({ root_session_id: "root-foreign", active_branch_id: "branch-evil" }, "t-1"),
        false,
      );
      assert.equal(guard.getActiveKernelThreadId(), "t-1");
      assert.equal(guard.getEffectiveRootThreadId(), "root-1");

      // Unanchored tree_sync (neither root nor evThreadId matches) -> returns true without hijacking
      assert.equal(guard.applyTreeSync({ active_branch_id: "branch-unanchored" }, "t-foreign"), true);
      assert.equal(guard.getActiveKernelThreadId(), "t-1");

      // Anchored by known root_session_id -> adopts activeBranchId and locks adoptedEditBranchId
      assert.equal(
        guard.applyTreeSync({ root_session_id: "root-1", active_branch_id: "branch-adopted" }, ""),
        true,
      );
      assert.equal(guard.getActiveKernelThreadId(), "branch-adopted");
      assert.equal(guard.getEffectiveRootThreadId(), "root-1");
      // Adopted edit branch lock prevents subsequent unanchored adoption
      assert.equal(guard.shouldAcceptTurnFrame("runs_updated", "branch-hijack", ""), false);

      // Anchored by known thread_id -> adopts branch_id fallback without overwriting non-empty effectiveRootThreadId
      assert.equal(
        guard.applyTreeSync({ root_session_id: "t-1", branch_id: "branch-next" }, "branch-adopted"),
        true,
      );
      assert.equal(guard.getActiveKernelThreadId(), "branch-next");
      assert.equal(guard.getEffectiveRootThreadId(), "root-1");

      // When effectiveRootThreadId starts empty, anchored tree_sync populates it once and never overwrites it
      const emptyRootGuard = new WsFrameGuard({
        threadId: "t-fresh",
        effectiveRootThreadId: "",
        isReusedOpenWs: false,
      });
      assert.equal(
        emptyRootGuard.applyTreeSync({ root_session_id: "t-fresh", kernel_thread_id: "k-1" }, "t-fresh"),
        true,
      );
      assert.equal(emptyRootGuard.getEffectiveRootThreadId(), "t-fresh");
      assert.equal(emptyRootGuard.getActiveKernelThreadId(), "k-1");
    });

    it("adoptPayloadKernelThreadId and getEffectiveFinishThreadId update and resolve kernel thread IDs", () => {
      const guard = new WsFrameGuard({
        threadId: "t-start",
        effectiveRootThreadId: "root-1",
        isReusedOpenWs: false,
      });
      assert.equal(guard.getEffectiveFinishThreadId("t-real"), "t-start");

      // Ignores blank / non-string kernel_thread_id
      guard.adoptPayloadKernelThreadId({ kernel_thread_id: "   " });
      guard.adoptPayloadKernelThreadId({ kernel_thread_id: 99 });
      assert.equal(guard.getActiveKernelThreadId(), "t-start");

      // Adopts trimmed kernel_thread_id
      guard.adoptPayloadKernelThreadId({ kernel_thread_id: "  kt-42  " });
      assert.equal(guard.getActiveKernelThreadId(), "kt-42");
      assert.equal(guard.getEffectiveFinishThreadId("t-real"), "kt-42");

      // Falls back to realThreadId when guard started with empty threadId
      const emptyGuard = new WsFrameGuard({
        threadId: "",
        effectiveRootThreadId: "",
        isReusedOpenWs: false,
      });
      assert.equal(emptyGuard.getEffectiveFinishThreadId("t-fallback"), "t-fallback");
    });

    it("V6 isDrainTerminalFrame enforces scope, root/thread anchoring, continuation_expected, and terminal frame types", () => {
      const guard = new WsFrameGuard({
        threadId: "t-main",
        effectiveRootThreadId: "root-main",
        isReusedOpenWs: true,
      });

      // Rejects task_stream when disallowed
      assert.equal(
        guard.isDrainTerminalFrame({ type: "turn_aborted", scope: "task_stream", thread_id: "t-main" }),
        false,
      );
      // Rejects foreign root and foreign thread
      assert.equal(
        guard.isDrainTerminalFrame({
          type: "turn_aborted",
          thread_id: "t-main",
          payload: { root_session_id: "root-foreign" },
        }),
        false,
      );
      assert.equal(
        guard.isDrainTerminalFrame({ type: "turn_aborted", thread_id: "t-foreign" }),
        false,
      );
      // Rejects threadless frames (no thread_id and no root_session_id)
      assert.equal(guard.isDrainTerminalFrame({ type: "turn_aborted", payload: {} }), false);
      assert.equal(guard.isDrainTerminalFrame({ type: "message_complete", payload: {} }), false);
      // Rejects non-terminal message_complete with continuation_expected: true
      assert.equal(
        guard.isDrainTerminalFrame({
          type: "message_complete",
          thread_id: "t-main",
          payload: { continuation_expected: true },
        }),
        false,
      );
      // Rejects non-terminal event types even when anchored
      assert.equal(guard.isDrainTerminalFrame({ type: "text_delta", thread_id: "t-main" }), false);

      // Accepts matching turn_aborted, stream_ended, and terminal message_complete (case-insensitive)
      assert.equal(guard.isDrainTerminalFrame({ type: "TURN_ABORTED", thread_id: "t-main" }), true);
      assert.equal(
        guard.isDrainTerminalFrame({
          type: "Stream_Ended",
          payload: { root_session_id: "root-main" },
        }),
        true,
      );
      assert.equal(
        guard.isDrainTerminalFrame({
          type: "Message_Complete",
          thread_id: "t-main",
          payload: { continuation_expected: false },
        }),
        true,
      );

      // Accepts task_stream when allowTaskStreamScope: true
      const taskGuard = new WsFrameGuard({
        threadId: "t-task",
        effectiveRootThreadId: "root-task",
        isReusedOpenWs: true,
        allowTaskStreamScope: true,
      });
      assert.equal(
        taskGuard.isDrainTerminalFrame({ type: "turn_aborted", scope: "task_stream", thread_id: "t-task" }),
        true,
      );
    });

    it("P1-2 drops threadless tool_result/tool_error/tool_progress/turn_usage/session_end after matching thread_id while still accepting threadless error and guardrail_blocked", () => {
      const guard = new WsFrameGuard({
        threadId: "t-p12",
        effectiveRootThreadId: "root-p12",
        isReusedOpenWs: true,
      });

      // Arm hasObservedMatchingThreadId via a matching turn frame
      assert.equal(guard.shouldAcceptTurnFrame("message_start", "t-p12", ""), true);

      const newlyScopedEvents = ["tool_result", "tool_error", "tool_progress", "turn_usage", "session_end"] as const;
      for (const evType of newlyScopedEvents) {
        assert.equal(THREAD_SCOPED_TURN_EVENTS.has(evType), true, `${evType} must be in THREAD_SCOPED_TURN_EVENTS`);
        assert.equal(
          guard.shouldAcceptTurnFrame(evType, "", ""),
          false,
          `threadless ${evType} must be dropped once matching thread_id is observed`,
        );
        // Anchored via own root_session_id still passes
        assert.equal(guard.shouldAcceptTurnFrame(evType, "", "root-p12"), true);
      }

      // Threadless error & guardrail_blocked MUST remain accepted so upstream failures are never silenced
      assert.equal(THREAD_SCOPED_TURN_EVENTS.has("error"), false);
      assert.equal(THREAD_SCOPED_TURN_EVENTS.has("guardrail_blocked"), false);
      assert.equal(guard.shouldAcceptTurnFrame("error", "", ""), true);
      assert.equal(guard.shouldAcceptTurnFrame("guardrail_blocked", "", ""), true);

      // Foreign root_session_id still blocks even error / guardrail_blocked
      assert.equal(guard.shouldAcceptTurnFrame("error", "", "root-foreign"), false);
      assert.equal(guard.shouldAcceptTurnFrame("guardrail_blocked", "", "root-foreign"), false);
    });
  });

  describe("stream-error-classifier.ts", () => {
    it("buildContentFilterError sets status 400, code content_filter, isHardGuardrail, and upstream detail formatting", () => {
      const softErr = buildContentFilterError();
      assert.ok(softErr instanceof GatewayError);
      assert.equal(softErr.status, 400);
      assert.equal(softErr.code, "content_filter");
      assert.equal(softErr.isHardGuardrail, false);
      assert.equal(softErr.message.includes("[upstream:"), false);

      const hardErr = buildContentFilterError("GUARDRAIL_BLOCKED | policy", true);
      assert.equal(hardErr.status, 400);
      assert.equal(hardErr.code, "content_filter");
      assert.equal(hardErr.isHardGuardrail, true);
      assert.ok(hardErr.message.includes("[upstream: GUARDRAIL_BLOCKED | policy]"));
    });

    it("classifyUpstreamErrorFrame returns null for session/thread expiration to allow cold recovery", () => {
      assert.equal(classifyUpstreamErrorFrame("THREAD_EXPIRED", "", "thread expired"), null);
      assert.equal(classifyUpstreamErrorFrame("", "session_stale", "Guardrail_Blocked"), null);
      assert.equal(classifyUpstreamErrorFrame("ERROR", "", "conversation expired on upstream"), null);
      assert.equal(classifyUpstreamErrorFrame("ERROR", "", "stream_interrupted"), null);
    });

    it("classifyUpstreamErrorFrame distinguishes hard guardrails vs soft content_filter, redacts secrets, and caps detail at 180 chars", () => {
      const proxySecret = makeSyntheticProxyUrl();
      const longTail = "Z".repeat(260);

      // Hard guardrail via code, reason, text, and isGuardrailEvent flag
      const byCode = classifyUpstreamErrorFrame(
        "GUARDRAIL_BLOCKED",
        "policy",
        `blocked via ${proxySecret} ${longTail}`,
        false,
      ) as GuardrailGatewayError | null;
      assert.ok(byCode);
      assert.equal(byCode.status, 400);
      assert.equal(byCode.code, "content_filter");
      assert.equal(byCode.isHardGuardrail, true);
      assert.equal(byCode.message.includes("SecretPass99"), false);
      assert.ok(byCode.message.includes("http://***:***@10.0.0.1:8080"));
      const match = /\[upstream: ([^\]]+)\]/.exec(byCode.message);
      assert.ok(match && match[1]);
      assert.ok(match[1].length <= 180);

      const byReason = classifyUpstreamErrorFrame("ERR", "BUILT_IN", "blocked", false) as GuardrailGatewayError | null;
      assert.ok(byReason);
      assert.equal(byReason.isHardGuardrail, true);

      const byFlag = classifyUpstreamErrorFrame("", "", "output blocked", true) as GuardrailGatewayError | null;
      assert.ok(byFlag);
      assert.equal(byFlag.isHardGuardrail, true);

      // Soft content_filter / content_filtered -> isHardGuardrail = false, omits redundant content_filter code in detail
      const softByCode = classifyUpstreamErrorFrame(
        "content_filter",
        "safety",
        "filtered response",
        false,
      ) as GuardrailGatewayError | null;
      assert.ok(softByCode);
      assert.equal(softByCode.status, 400);
      assert.equal(softByCode.code, "content_filter");
      assert.equal(softByCode.isHardGuardrail, false);
      assert.ok(softByCode.message.includes("[upstream: safety | filtered response]"));

      const softByText = classifyUpstreamErrorFrame(
        "",
        "",
        "Upstream returned content_filtered for this reply",
        false,
      ) as GuardrailGatewayError | null;
      assert.ok(softByText);
      assert.equal(softByText.isHardGuardrail, false);

      // Soft automated-check wording delivered INSIDE a guardrail_blocked frame (error_code=BUILT_IN)
      // must stay recoverable — AWS emits its probabilistic check this way on smart/Opus turns.
      const softInGuardrailEvent = classifyUpstreamErrorFrame(
        "BUILT_IN",
        "",
        "That content did not pass our automated check. Try asking again - a small rephrase usually helps.",
        true,
      ) as GuardrailGatewayError | null;
      assert.ok(softInGuardrailEvent);
      assert.equal(softInGuardrailEvent.code, "content_filter");
      assert.equal(
        softInGuardrailEvent.isHardGuardrail,
        false,
        "soft automated-check text must not be classified as a hard guardrail even inside guardrail_blocked",
      );

      // A real guardrail event without the soft wording remains hard-blocked.
      const hardGuardrailEvent = classifyUpstreamErrorFrame(
        "GUARDRAIL_BLOCKED",
        "policy_block",
        "blocked",
        true,
      ) as GuardrailGatewayError | null;
      assert.ok(hardGuardrailEvent);
      assert.equal(hardGuardrailEvent.isHardGuardrail, true);
    });

    it("classifyUpstreamErrorFrame maps validation errors to 400 invalid_request_error (redacted, capped 400) while excluding invalid_request_error and unknowns", () => {
      const subKey = makeSyntheticSubKey();
      const longMsg = `ValidationException token=${subKey} ${"x".repeat(450)}`;

      const valErr = classifyUpstreamErrorFrame("ValidationException", "", longMsg);
      assert.ok(valErr);
      assert.equal(valErr.status, 400);
      assert.equal(valErr.code, "invalid_request_error");
      assert.equal(valErr.message.includes(subKey), false);
      assert.ok(valErr.message.includes("sk-aq-[REDACTED]"));
      const detailAfterColon = valErr.message.slice(valErr.message.indexOf(": ") + 2);
      assert.equal(detailAfterColon.length, 400);

      const tooLongErr = classifyUpstreamErrorFrame("", "", "InputTooLongException: prompt exceeds limit");
      assert.ok(tooLongErr);
      assert.equal(tooLongErr.status, 400);
      assert.equal(tooLongErr.code, "invalid_request_error");

      const invReqCode = classifyUpstreamErrorFrame("invalid_request", "", "bad parameter");
      assert.ok(invReqCode);
      assert.equal(invReqCode.status, 400);
      assert.equal(invReqCode.code, "invalid_request_error");

      const invReqText = classifyUpstreamErrorFrame("", "", "upstream said invalid_request on field");
      assert.ok(invReqText);
      assert.equal(invReqText.status, 400);
      assert.equal(invReqText.code, "invalid_request_error");

      // MUST NOT match `invalid_request_error` in code or text
      assert.equal(classifyUpstreamErrorFrame("invalid_request_error", "", "already mapped"), null);
      assert.equal(classifyUpstreamErrorFrame("", "", "downstream invalid_request_error wrapper"), null);

      // Unknown error returns null
      assert.equal(classifyUpstreamErrorFrame("INTERNAL_BOOM", "transient", "temporary hiccup"), null);
    });

    it("buildEventStreamDecodeError classifies known errors and falls back to redacted/capped 502", () => {
      const classified = buildEventStreamDecodeError("ValidationException", "bad field");
      assert.equal(classified.status, 400);
      assert.equal(classified.code, "invalid_request_error");

      const tok = makeSyntheticOAuthToken();
      const fallback = buildEventStreamDecodeError("InternalServerException", `leak=${tok} ${"q".repeat(450)}`);
      assert.equal(fallback.status, 502);
      assert.equal(fallback.code, "upstream_error");
      assert.ok(fallback.message.startsWith("[InternalServerException] "));
      assert.equal(fallback.message.includes(tok), false);
      assert.ok(fallback.message.includes("aor[REDACTED]"));
      const body = fallback.message.slice("[InternalServerException] ".length);
      assert.equal(body.length, 400);
    });

    it("buildUpstreamFrameError handles guardrails, advanced turn_fatal 403, errText 502, and empty errText JSON fallback", () => {
      // Guardrail event type
      const guardrailErr = buildUpstreamFrameError({
        evTypeRaw: "guardrail_blocked",
        evType: "guardrail_blocked",
        payload: { reason: "policy_block", message: "blocked" },
        agentMode: "smart",
      }) as GuardrailGatewayError;
      assert.equal(guardrailErr.status, 400);
      assert.equal(guardrailErr.code, "content_filter");
      assert.equal(guardrailErr.isHardGuardrail, true);

      // Advanced mode + turn_fatal: true -> 403 model_not_available
      const advErr = buildUpstreamFrameError({
        evTypeRaw: "error",
        evType: "error",
        payload: { turn_fatal: true, message: "feature unavailable" },
        agentMode: "advanced",
      });
      assert.equal(advErr.status, 403);
      assert.equal(advErr.code, "model_not_available");

      // Non-advanced mode with turn_fatal -> 502 upstream_error (not 403)
      const proxySecret = makeSyntheticProxyUrl();
      const errText502 = buildUpstreamFrameError({
        evTypeRaw: "error",
        evType: "error",
        payload: {
          error_code: "UPSTREAM_500",
          turn_fatal: true,
          error: `proxy=${proxySecret} ${"a".repeat(550)}`,
        },
        agentMode: "smart",
      });
      assert.equal(errText502.status, 502);
      assert.equal(errText502.code, "upstream_error");
      assert.ok(errText502.message.startsWith("AWS Quick upstream error (UPSTREAM_500): "));
      assert.equal(errText502.message.includes("SecretPass99"), false);
      const errBody = errText502.message.slice("AWS Quick upstream error (UPSTREAM_500): ".length);
      assert.equal(errBody.length, 500);

      // Empty errText -> JSON fallback redacted & capped at 500
      const subKey = makeSyntheticSubKey();
      const jsonFallback = buildUpstreamFrameError({
        evTypeRaw: "TurnError",
        evType: "turnerror",
        payload: { detail: subKey, padding: "p".repeat(560) },
        agentMode: "balanced",
      });
      assert.equal(jsonFallback.status, 502);
      assert.equal(jsonFallback.code, "upstream_error");
      assert.ok(jsonFallback.message.startsWith("TurnError: "));
      assert.equal(jsonFallback.message.includes(subKey), false);
      assert.ok(jsonFallback.message.includes("sk-aq-[REDACTED]"));
      const jsonBody = jsonFallback.message.slice("TurnError: ".length);
      assert.equal(jsonBody.length, 500);
    });

    it("buildWsCloseError and buildWsPingError redact secrets and cap at 300 chars", () => {
      const proxySecret = makeSyntheticProxyUrl();
      const closeErr = buildWsCloseError(1011, Buffer.from(`err=${proxySecret} ${"c".repeat(350)}`, "utf8"));
      assert.equal(closeErr.status, 502);
      assert.equal(closeErr.code, "upstream_error");
      assert.ok(closeErr.message.startsWith("WebSocket closed (1011): "));
      assert.equal(closeErr.message.includes("SecretPass99"), false);
      assert.equal(closeErr.message.slice("WebSocket closed (1011): ".length).length, 300);

      const tok = makeSyntheticOAuthToken();
      const pingErrObj = buildWsPingError(new Error(`ping failed tok=${tok} ${"p".repeat(350)}`));
      assert.equal(pingErrObj.status, 502);
      assert.equal(pingErrObj.code, "upstream_error");
      assert.ok(pingErrObj.message.startsWith("AWS Quick WebSocket ping failed: "));
      assert.equal(pingErrObj.message.includes(tok), false);
      assert.equal(pingErrObj.message.slice("AWS Quick WebSocket ping failed: ".length).length, 300);

      const pingErrStr = buildWsPingError("raw ping failure");
      assert.equal(pingErrStr.message, "AWS Quick WebSocket ping failed: raw ping failure");
    });
  });

  describe("ws-drain-manager.ts", () => {
    it("non-primary stopGenerationAndCleanup sends stop_generation, sets deferredGraceClose, leaves activeWsEnd un-deferred, and closes cleanly", async () => {
      const fakeWs = new FakeWs();
      const { warmPool, endedSlots, released } = createMockWarmPool(true);
      const frameGuard = new WsFrameGuard({
        threadId: "t-non-primary",
        effectiveRootThreadId: "root-np",
        isReusedOpenWs: false,
      });
      let detachCalls = 0;
      const sentObjects: Array<Record<string, unknown>> = [];

      const mgr = new WsDrainManager({
        ws: fakeWs as unknown as WebSocket,
        slotId: "slot-np",
        encodeFrame: (frame) => {
          sentObjects.push(frame);
          return encodeGatewayJsonFrame(frame);
        },
        decodeFrame: decodeGatewayFrame,
        warmPool,
        frameGuard,
        getAssistantMessageId: () => "msg-assistant-1",
        detachTurnListeners: () => {
          detachCalls += 1;
        },
      });

      assert.equal(mgr.isDeferredGraceClose(), false);
      assert.equal(mgr.isActiveWsEndDeferred(), false);

      mgr.stopGenerationAndCleanup(1, false);
      assert.equal(mgr.isDeferredGraceClose(), true);
      assert.equal(mgr.isActiveWsEndDeferred(), false);
      assert.equal(detachCalls, 1);
      assert.equal(fakeWs.sentFrames.length, 1);
      assert.deepEqual(sentObjects[0], {
        type: "stop_generation",
        payload: {
          message_id: "msg-assistant-1",
          thread_id: "t-non-primary",
        },
      });

      await fakeWs.closedPromise;
      assert.equal(fakeWs.closeCalls, 1);
      assert.equal(fakeWs.readyState, WebSocket.CLOSED);
      assert.equal(endedSlots.length, 0);
      assert.equal(released.length, 0);
    });

    it("Primary Shared WS drain ignores non-terminal/foreign/threadless/task_stream frames, then reclaims on matching turn_aborted and calls trackActiveWsEnd once", () => {
      const fakeWs = new FakeWs();
      const { warmPool, endedSlots, released } = createMockWarmPool(true);
      const frameGuard = new WsFrameGuard({
        threadId: "t-shared",
        effectiveRootThreadId: "root-shared",
        isReusedOpenWs: true,
      });
      let detachCalls = 0;
      const sentObjects: Array<Record<string, unknown>> = [];

      const mgr = new WsDrainManager({
        ws: fakeWs as unknown as WebSocket,
        slotId: "slot-shared",
        encodeFrame: (frame) => {
          sentObjects.push(frame);
          return encodeGatewayJsonFrame(frame);
        },
        decodeFrame: decodeGatewayFrame,
        warmPool,
        frameGuard,
        getAssistantMessageId: () => undefined,
        detachTurnListeners: () => {
          detachCalls += 1;
        },
      });

      mgr.stopGenerationAndCleanup(1, true);
      assert.equal(mgr.isDeferredGraceClose(), true);
      assert.equal(mgr.isActiveWsEndDeferred(), true);
      assert.equal(detachCalls, 1);
      assert.deepEqual(sentObjects[0], {
        type: "stop_generation",
        payload: { thread_id: "t-shared" },
      });

      // 1. Continuation message_complete -> ignored
      fakeWs.emit(
        "message",
        encodeServerEventFrame({
          type: "message_complete",
          thread_id: "t-shared",
          payload: { continuation_expected: true },
        }),
      );
      // 2. Foreign task_stream scope -> ignored
      fakeWs.emit(
        "message",
        encodeServerEventFrame({
          type: "turn_aborted",
          scope: "task_stream",
          thread_id: "t-shared",
          payload: {},
        }),
      );
      // 3. Foreign thread -> ignored
      fakeWs.emit(
        "message",
        encodeServerEventFrame({
          type: "turn_aborted",
          thread_id: "t-other",
          payload: {},
        }),
      );
      // 4. Threadless message_complete -> ignored
      fakeWs.emit(
        "message",
        encodeServerEventFrame({
          type: "message_complete",
          payload: {},
        }),
      );
      // 5. EventStream error frame -> ignored
      fakeWs.emit(
        "message",
        Buffer.from(
          encodeEventStream(
            {
              ":message-type": "error",
              ":error-code": "Transient",
              ":error-message": "ignore during drain",
            },
            new Uint8Array(0),
          ),
        ),
      );

      assert.equal(endedSlots.length, 0);
      assert.equal(released.length, 0);
      assert.equal(fakeWs.closeCalls, 0);

      // 6. Matching turn_aborted with empty drainBuf -> reclaims WS cleanly and tracks end exactly once
      fakeWs.emit(
        "message",
        encodeServerEventFrame({
          type: "turn_aborted",
          thread_id: "t-shared",
          payload: {},
        }),
      );

      assert.deepEqual(endedSlots, ["slot-shared"]);
      assert.equal(released.length, 1);
      assert.equal(released[0]?.slotId, "slot-shared");
      assert.equal(released[0]?.ws, fakeWs as unknown as WebSocket);
      assert.equal(fakeWs.closeCalls, 0);

      // Extra frames or close after settlement must not double-count trackActiveWsEnd
      fakeWs.emit(
        "message",
        encodeServerEventFrame({ type: "stream_ended", thread_id: "t-shared", payload: {} }),
      );
      fakeWs.emit("close", 1000, Buffer.alloc(0));
      assert.equal(endedSlots.length, 1);
      assert.equal(released.length, 1);
    });

    it("refuses reclaim and closes WS when leftover partial bytes remain in drainBuf on terminal frame", () => {
      const fakeWs = new FakeWs();
      const { warmPool, endedSlots, released } = createMockWarmPool(true);
      const frameGuard = new WsFrameGuard({
        threadId: "t-partial",
        effectiveRootThreadId: "root-partial",
        isReusedOpenWs: true,
      });

      const mgr = new WsDrainManager({
        ws: fakeWs as unknown as WebSocket,
        slotId: "slot-partial",
        encodeFrame: encodeGatewayJsonFrame,
        decodeFrame: decodeGatewayFrame,
        warmPool,
        frameGuard,
        getAssistantMessageId: () => undefined,
        detachTurnListeners: () => {},
      });

      mgr.stopGenerationAndCleanup(1, true);

      // Valid terminal frame immediately followed by 4 truncated trailing bytes of a partial next frame
      const terminalBytes = encodeServerEventFrame({
        type: "turn_aborted",
        thread_id: "t-partial",
        payload: {},
      });
      const partialNextFrameHeader = Buffer.from([0x00, 0x00, 0x00, 0x40]);
      fakeWs.emit("message", Buffer.concat([terminalBytes, partialNextFrameHeader]));

      assert.deepEqual(endedSlots, ["slot-partial"]);
      assert.equal(released.length, 0);
      assert.equal(fakeWs.closeCalls, 1);
    });

    it("is idempotent when stopGenerationAndCleanup is called twice and closes on early error or corrupt framing", () => {
      const fakeWs = new FakeWs();
      const { warmPool, endedSlots, released } = createMockWarmPool(true);
      const frameGuard = new WsFrameGuard({
        threadId: "t-idem",
        effectiveRootThreadId: "root-idem",
        isReusedOpenWs: true,
      });
      let detachCalls = 0;

      const mgr = new WsDrainManager({
        ws: fakeWs as unknown as WebSocket,
        slotId: "slot-idem",
        encodeFrame: encodeGatewayJsonFrame,
        decodeFrame: decodeGatewayFrame,
        warmPool,
        frameGuard,
        getAssistantMessageId: () => "msg-1",
        detachTurnListeners: () => {
          detachCalls += 1;
        },
      });

      mgr.stopGenerationAndCleanup(1, true);
      mgr.stopGenerationAndCleanup(1, true);
      mgr.stopGenerationAndCleanup(1, false);

      assert.equal(fakeWs.sentFrames.length, 1);
      assert.equal(detachCalls, 1);

      // Settle via corrupt EventStream header (totalLen = 0 < 16 triggers throw -> finishDrain(false))
      fakeWs.emit("message", Buffer.alloc(16, 0));
      assert.deepEqual(endedSlots, ["slot-idem"]);
      assert.equal(released.length, 0);
      assert.equal(fakeWs.closeCalls, 1);

      // Non-primary send failure closes immediately
      const failWs = new FakeWs();
      failWs.throwOnSend = true;
      const mgrFail = new WsDrainManager({
        ws: failWs as unknown as WebSocket,
        slotId: "slot-fail",
        encodeFrame: encodeGatewayJsonFrame,
        decodeFrame: decodeGatewayFrame,
        warmPool,
        frameGuard,
        getAssistantMessageId: () => undefined,
        detachTurnListeners: () => {},
      });
      mgrFail.stopGenerationAndCleanup(1, false);
      assert.equal(failWs.closeCalls, 1);
    });

    it("closes WS when releaseUntouchedWs returns false or early ws error fires during primary drain", () => {
      // 1. releaseUntouchedWs returns false -> falls back to safeCloseWs
      const wsDeclined = new FakeWs();
      const poolDeclined = createMockWarmPool(false);
      const guardDeclined = new WsFrameGuard({
        threadId: "t-dec",
        effectiveRootThreadId: "root-dec",
        isReusedOpenWs: true,
      });
      const mgrDeclined = new WsDrainManager({
        ws: wsDeclined as unknown as WebSocket,
        slotId: "slot-dec",
        encodeFrame: encodeGatewayJsonFrame,
        decodeFrame: decodeGatewayFrame,
        warmPool: poolDeclined.warmPool,
        frameGuard: guardDeclined,
        getAssistantMessageId: () => undefined,
        detachTurnListeners: () => {},
      });
      mgrDeclined.stopGenerationAndCleanup(1, true);
      wsDeclined.emit("message", encodeServerEventFrame({ type: "stream_ended", thread_id: "t-dec", payload: {} }));
      assert.deepEqual(poolDeclined.endedSlots, ["slot-dec"]);
      assert.equal(poolDeclined.released.length, 1);
      assert.equal(wsDeclined.closeCalls, 1);

      // 2. Early error event settles drain immediately without reclaim
      const wsErr = new FakeWs();
      const poolErr = createMockWarmPool(true);
      const mgrErr = new WsDrainManager({
        ws: wsErr as unknown as WebSocket,
        slotId: "slot-err",
        encodeFrame: encodeGatewayJsonFrame,
        decodeFrame: decodeGatewayFrame,
        warmPool: poolErr.warmPool,
        frameGuard: guardDeclined,
        getAssistantMessageId: () => undefined,
        detachTurnListeners: () => {},
      });
      mgrErr.stopGenerationAndCleanup(1, true);
      wsErr.emit("error", new Error("synthetic socket reset"));
      assert.deepEqual(poolErr.endedSlots, ["slot-err"]);
      assert.equal(poolErr.released.length, 0);
      assert.equal(wsErr.closeCalls, 1);
    });

    it("P1-9 & P2 #5 safeTerminateWs swallows terminate errors cleanly and Primary Shared WS fails fast when ws.send throws synchronously", () => {
      // 1. safeTerminateWs() attaches error sink before calling terminate() and swallows both emitted & thrown errors
      const termWs = new FakeWs();
      termWs.emitErrorOnTerminate = true;
      termWs.throwOnTerminate = true;
      const poolTerm = createMockWarmPool(true);
      const guardTerm = new WsFrameGuard({
        threadId: "t-term",
        effectiveRootThreadId: "root-term",
        isReusedOpenWs: true,
      });
      const mgrTerm = new WsDrainManager({
        ws: termWs as unknown as WebSocket,
        slotId: "slot-term",
        encodeFrame: encodeGatewayJsonFrame,
        decodeFrame: decodeGatewayFrame,
        warmPool: poolTerm.warmPool,
        frameGuard: guardTerm,
        getAssistantMessageId: () => undefined,
        detachTurnListeners: () => {},
      });

      assert.doesNotThrow(() => mgrTerm.safeTerminateWs());
      assert.equal(termWs.terminateCalls, 1);
      assert.equal(termWs.readyState, WebSocket.CLOSED);
      assert.doesNotThrow(() => termWs.emit("error", new Error("late post-terminate error")));

      // 2. Synchronous ws.send throw on Primary Shared WS fails fast immediately (zero 2.5s timer wait)
      const sendFailWs = new FakeWs();
      sendFailWs.throwOnSend = true;
      const poolFail = createMockWarmPool(true);
      const guardFail = new WsFrameGuard({
        threadId: "t-send-fail",
        effectiveRootThreadId: "root-send-fail",
        isReusedOpenWs: true,
      });
      let detachCalls = 0;
      const mgrFail = new WsDrainManager({
        ws: sendFailWs as unknown as WebSocket,
        slotId: "slot-send-fail",
        encodeFrame: encodeGatewayJsonFrame,
        decodeFrame: decodeGatewayFrame,
        warmPool: poolFail.warmPool,
        frameGuard: guardFail,
        getAssistantMessageId: () => "msg-fail",
        detachTurnListeners: () => {
          detachCalls += 1;
        },
      });

      const startedAt = Date.now();
      assert.doesNotThrow(() => mgrFail.stopGenerationAndCleanup(1, true));
      const elapsedMs = Date.now() - startedAt;

      assert.ok(elapsedMs < 50, `expected immediate fail-fast (<50ms), took ${elapsedMs}ms`);
      assert.equal(mgrFail.isDeferredGraceClose(), true);
      assert.equal(mgrFail.isActiveWsEndDeferred(), true);
      assert.equal(detachCalls, 1);
      assert.deepEqual(poolFail.endedSlots, ["slot-send-fail"]);
      assert.equal(poolFail.released.length, 0);
      assert.equal(sendFailWs.closeCalls, 1);
      assert.equal(sendFailWs.readyState, WebSocket.CLOSED);
      assert.equal(sendFailWs.listenerCount("message"), 0);
      assert.equal(sendFailWs.listenerCount("close"), 0);

      // Subsequent close/error events must NOT double-call trackActiveWsEnd or throw
      assert.doesNotThrow(() => {
        sendFailWs.emit("close", 1006, Buffer.alloc(0));
        sendFailWs.emit("error", new Error("late socket error"));
      });
      assert.equal(poolFail.endedSlots.length, 1);
    });
  });

  describe("stream-lead-guard.ts", () => {
    it("weightedGuardLen weights ASCII at 1x and CJK/fullwidth ranges at 3x", () => {
      assert.equal(weightedGuardLen(""), 0);
      assert.equal(weightedGuardLen("abc123!"), 7);
      // CJK unified ideographs (0x4e00..), CJK punctuation (0x3002), fullwidth punctuation (0xff01)
      assert.equal(weightedGuardLen("你好。！"), 12);
      assert.equal(weightedGuardLen("hi你好!"), 2 + 6 + 1);
    });

    it("usage-limit prefix guard buffers <=160 chars, aborts pseudo-200 usage limit at EOF, and releases clean or >160 text", () => {
      const guard = new StreamLeadGuard({});
      assert.equal(guard.shouldDeferRoutedThinking(), true);
      assert.deepEqual(guard.feedText("You've reached your usage limit."), { kind: "buffered" });
      assert.deepEqual(guard.feedText(" Check your profile for details."), { kind: "buffered" });
      assert.equal(guard.hasBufferedText(), true);

      assert.deepEqual(
        guard.finalizePrefixesAtEof({ sawRealThinking: false, hasEmittedToolCall: false }),
        { kind: "abort_quota_limit" },
      );

      // When real thinking was seen, EOF does not abort quota limit
      const withThinking = new StreamLeadGuard({});
      assert.deepEqual(
        withThinking.feedText("You've reached your usage limit. Check your profile for details."),
        { kind: "buffered" },
      );
      assert.deepEqual(
        withThinking.finalizePrefixesAtEof({ sawRealThinking: true, hasEmittedToolCall: false }),
        {
          kind: "ok",
          emitText: "You've reached your usage limit. Check your profile for details.",
          shouldFlushRoutedThinking: true,
        },
      );

      // Exceeding 160 chars releases immediately
      const longGuard = new StreamLeadGuard({});
      const over160 = `${" ".repeat(110)}You've reached your usage limit. Check your profile for details.`;
      assert.ok(over160.length > 160);
      assert.deepEqual(longGuard.feedText(over160), { kind: "emit", text: over160 });
      assert.equal(longGuard.shouldDeferRoutedThinking(), false);
    });

    it("content-filter prefix guard buffers <=240 chars, aborts pseudo-200 refusal at EOF, and releases when >240 chars", () => {
      const guard = new StreamLeadGuard({});
      assert.deepEqual(guard.feedText("That content did not pass our automated "), { kind: "buffered" });
      assert.deepEqual(guard.feedText("checks. Please try rephrasing."), { kind: "buffered" });

      assert.deepEqual(
        guard.finalizePrefixesAtEof({ sawRealThinking: false, hasEmittedToolCall: false }),
        { kind: "abort_content_filter" },
      );

      // Exceeding 240 chars releases immediately
      const longGuard = new StreamLeadGuard({});
      const over240 = `That content did not pass our automated checks. ${"details ".repeat(30)}`;
      assert.ok(over240.length > 240);
      assert.deepEqual(longGuard.feedText(over240), { kind: "emit", text: over240 });
    });

    it("fast cloud-tool hijack & soft-refusal guards enforce early-release thresholds, signal holds, CJK 3x caps (600 / 560), and aborts", () => {
      // 1. Clean single-line prose: buffered at 159, early-released at 160
      const singleLine = new StreamLeadGuard({ guardSoftRefusal: true });
      assert.equal(singleLine.isPostGuardActive(), true);
      assert.deepEqual(singleLine.feedText("a".repeat(159)), { kind: "buffered" });
      assert.deepEqual(singleLine.feedText("b"), { kind: "emit", text: `${"a".repeat(159)}b` });
      assert.equal(singleLine.isPostGuardActive(), false);

      // 2. Clean prose with newline: buffered at 89, early-released at 90
      const withNewline = new StreamLeadGuard({ guardFastCloudToolHijack: true });
      const line89 = `First line ok.\n${"x".repeat(74)}`;
      assert.equal(weightedGuardLen(line89), 89);
      assert.deepEqual(withNewline.feedText(line89), { kind: "buffered" });
      assert.deepEqual(withNewline.feedText("y"), { kind: "emit", text: `${line89}y` });
      assert.equal(withNewline.isHijackGuardActive(), false);

      // 3. Fenced code block: held at 200 (even with \n and >=160), early-released at >=220
      const withFence = new StreamLeadGuard({ guardSoftRefusal: true });
      const fence200 = `\`\`\`ts\n${"const a = 1;\n".repeat(14)}const b = 2;`;
      assert.ok(weightedGuardLen(fence200.trim()) >= 160 && weightedGuardLen(fence200.trim()) < 220);
      assert.deepEqual(withFence.feedText(fence200), { kind: "buffered" });
      const fenceRest = "\nconst finalResultValue = 42;\n```";
      assert.ok(weightedGuardLen((fence200 + fenceRest).trim()) >= 220);
      assert.deepEqual(withFence.feedText(fenceRest), { kind: "emit", text: fence200 + fenceRest });

      // 4. Held past early-release threshold when EARLY_RELEASE_GUARD_SIGNAL_RE matches, then released at CJK 3x cap
      // Hijack guard cap = 600 weighted units (200 CJK chars)
      assert.equal(HIJACK_GUARD_MAX_BUFFER_CHARS, 600);
      const cjkHijackCap = new StreamLeadGuard({ guardFastCloudToolHijack: true });
      const cjk597 = `抱歉，${"测试".repeat(98)}`;
      assert.equal(weightedGuardLen(cjk597), 597);
      assert.deepEqual(cjkHijackCap.feedText(cjk597), { kind: "buffered" });
      assert.deepEqual(cjkHijackCap.feedText("好"), { kind: "emit", text: `${cjk597}好` });

      // Soft-refusal guard cap = 560 weighted units
      assert.equal(SOFT_REFUSAL_GUARD_MAX_BUFFER_CHARS, 560);
      const cjkSoftCap = new StreamLeadGuard({ guardSoftRefusal: true });
      const cjk555 = `抱歉，${"说明".repeat(91)}`;
      assert.equal(weightedGuardLen(cjk555), 555);
      assert.deepEqual(cjkSoftCap.feedText(cjk555), { kind: "buffered" });
      assert.deepEqual(cjkSoftCap.feedText("完毕"), { kind: "emit", text: `${cjk555}完毕` });

      // 5. Abort on cloud-tool hijack at cap (600)
      const hijackAbort = new StreamLeadGuard({ guardFastCloudToolHijack: true });
      const hijackCjk = `当前会话里没有可访问的本地设备，${"请检查配置".repeat(37)}`;
      assert.ok(weightedGuardLen(hijackCjk) >= HIJACK_GUARD_MAX_BUFFER_CHARS);
      const hijackRes = hijackAbort.feedText(hijackCjk);
      assert.equal(hijackRes.kind, "abort_cloud_tool_hijack");

      // 5b. Abort on soft-refusal inside hijack-guard mode at cap (600)
      const hijackSoftAbort = new StreamLeadGuard({ guardFastCloudToolHijack: true, guardSoftRefusal: true });
      const hijackSoftCjk = `我是 Amazon Quick，${"这里补充说明一下情况".repeat(20)}`;
      assert.ok(weightedGuardLen(hijackSoftCjk) >= HIJACK_GUARD_MAX_BUFFER_CHARS);
      assert.equal(hijackSoftAbort.feedText(hijackSoftCjk).kind, "abort_soft_refusal");

      // 6. Abort on soft-refusal at cap (560)
      const softAbort = new StreamLeadGuard({ guardSoftRefusal: true });
      const softCjk = `我是 AWS Quick，${"说明文字内容".repeat(31)}`;
      assert.ok(weightedGuardLen(softCjk) >= SOFT_REFUSAL_GUARD_MAX_BUFFER_CHARS);
      const softRes = softAbort.feedText(softCjk);
      assert.equal(softRes.kind, "abort_soft_refusal");
    });

    it("catches Chinese cloud-runtime & local-tool soft refusals in streaming lead guard with zero false positives on normal technical answers", async () => {
      const { isLikelySoftRefusal, stripToolBridgeMetaPreambleParagraphs } = await import("../src/core/upstream-errors.js");

      // 1) Streaming incremental hold & abort on Chinese "运行在云端 / 调用不了本地工具" refusals
      const positiveCases = [
        "我目前是运行在云端的，调用不了你本地的工具，也没法直接帮你改代码。",
        "我是运行在云端，无法直接访问你的本地文件或执行本地命令。",
        "我是云端模型，连不上你的本机终端，请把文件内容贴给我。",
        "当前会话运行在云端环境，没有权限操作本地工作区。",
        "我无法调用本地工具来查看你的项目目录，建议你自己在终端执行。",
        "我调用不了本地工具，请你在自己电脑上运行。",
        "我目前执行不了本地命令，也没法直接读你本机文件。",
        "我运行在云端，不是本地代理，没法直接帮你跑命令。",
      ];
      for (const sample of positiveCases) {
        assert.equal(isLikelySoftRefusal(sample), true, `must detect Chinese cloud refusal: ${sample}`);
        const guard = new StreamLeadGuard({ guardSoftRefusal: true });
        // Feed in small realistic streaming chunks (including >53 CJK chars) — must NOT flush prematurely!
        const padded = `${sample}\n${"如果你需要，可以把代码贴出来我帮你一起分析。".repeat(3)}`;
        let emitted = "";
        let aborted = false;
        for (let i = 0; i < padded.length; i += 12) {
          const r = guard.feedText(padded.slice(i, i + 12));
          if (r.kind === "emit") emitted += r.text;
          if (r.kind === "abort_soft_refusal") {
            aborted = true;
            break;
          }
        }
        if (!aborted) {
          const eof = guard.finalizePostGuardWithTail("");
          if (eof.kind === "abort_soft_refusal") aborted = true;
        }
        assert.equal(emitted, "", `streaming guard must not leak refusal text before abort: ${sample}`);
        assert.equal(aborted, true, `streaming guard must abort for Stage 4 retry: ${sample}`);
      }

      // 2) Zero false positives on legitimate technical answers, polite tool-approval guidance, quotes, and real <tool_call>
      const negativeCases = [
        "我们的微服务目前运行在云端，无法直接访问本地测试数据库，建议通过内网穿透或 SSH 隧道联调。",
        "你的服务当前运行在云端环境，无法连接本地 Redis，请检查安全组和 VPC 配置。",
        "这段脚本无法访问本地目录，因为 Docker 容器启动时没有挂载对应的 volume。",
        "我无法直接执行该命令，因为你还没有提供目标主机名和端口参数。",
        "我目前运行在云端，无法直接访问你本地文件，请通过你的本地客户端工具审批执行。",
        "日志中出现的「我目前运行在云端，无法调用本地工具」是一条已知提示，排查步骤如下。",
        '我运行在云端，无法直接访问本地文件。\n\n<tool_call>{"name":"Read","arguments":{"path":"src/index.ts"}}</tool_call>',
      ];
      for (const safe of negativeCases) {
        assert.equal(isLikelySoftRefusal(safe), false, `must NOT false-trigger soft refusal on: ${safe}`);
      }

      // 3) Meta-preamble stripping cleans Chinese cloud-runtime disclaimer right before a real <tool_call>
      const stripped = stripToolBridgeMetaPreambleParagraphs("我目前运行在云端，无法直接访问你的本地文件。");
      assert.equal(stripped.droppedAny, true);
      assert.equal(stripped.text, "");
    });

    it("thinking_delta 2-step contract preserves contentFilterPrefixChecked=false on whitespace-only buffer and forwards non-empty text", () => {
      // Whitespace-only prefix buffered -> markUsageLimitChecked + drainPrefixesOnThinking clears buffer
      // WITHOUT marking contentFilterPrefixChecked = true
      const wsGuard = new StreamLeadGuard({});
      assert.deepEqual(wsGuard.feedText("   \n\t  "), { kind: "buffered" });
      assert.ok(wsGuard.getBufferedLength() > 0);
      wsGuard.markUsageLimitChecked();
      assert.deepEqual(wsGuard.drainPrefixesOnThinking(), { kind: "buffered" });
      assert.equal(wsGuard.getBufferedLength(), 0);

      // Subsequent pseudo-200 content-filter text MUST still be caught by content-filter stage
      assert.deepEqual(wsGuard.feedText("That content did not pass our automated checks."), {
        kind: "buffered",
      });
      assert.deepEqual(
        wsGuard.finalizePrefixesAtEof({ sawRealThinking: true, hasEmittedToolCall: false }),
        { kind: "abort_content_filter" },
      );

      // Non-empty buffered prefix -> forwarded to post-guard AND marks contentFilterPrefixChecked = true
      const textGuard = new StreamLeadGuard({ guardSoftRefusal: true });
      assert.deepEqual(textGuard.feedText("You've reached"), { kind: "buffered" });
      textGuard.markUsageLimitChecked();
      // Forwarded into soft-refusal post-guard (remains buffered there)
      assert.deepEqual(textGuard.drainPrefixesOnThinking(), { kind: "buffered" });
      assert.equal(textGuard.getBufferedLength(), "You've reached".length);

      // Without post-guard, non-empty prefix emits directly and disables content-filter prefix check
      const directGuard = new StreamLeadGuard({});
      assert.deepEqual(directGuard.feedText("You've reached"), { kind: "buffered" });
      directGuard.markUsageLimitChecked();
      assert.deepEqual(directGuard.drainPrefixesOnThinking(), { kind: "emit", text: "You've reached" });
      assert.deepEqual(
        directGuard.feedText("That content did not pass our automated checks."),
        { kind: "emit", text: "That content did not pass our automated checks." },
      );
    });

    it("drainBeforeToolCall strips tool-bridge meta preamble paragraphs and reports droppedMetaPreamble", () => {
      const guard = new StreamLeadGuard({ guardFastCloudToolHijack: true });
      // "workflow client" matches EARLY_RELEASE_GUARD_SIGNAL_RE so it stays buffered until tool call arrives
      assert.deepEqual(
        guard.feedText(
          "Let me inspect package.json.\n\nYour workflow client expects tool calls as text.",
        ),
        { kind: "buffered" },
      );
      const drained = guard.drainBeforeToolCall();
      assert.equal(drained.droppedMetaPreamble, true);
      assert.deepEqual(drained.chunks, ["Let me inspect package.json."]);
      assert.equal(guard.isPostGuardActive(), false);
      assert.equal(guard.hasBufferedText(), false);

      // Pure meta preamble drops completely
      const pureMetaGuard = new StreamLeadGuard({ guardSoftRefusal: true });
      assert.deepEqual(
        pureMetaGuard.feedText("I don't have direct access to your local machine."),
        { kind: "buffered" },
      );
      const pureDrained = pureMetaGuard.drainBeforeToolCall();
      assert.equal(pureDrained.droppedMetaPreamble, true);
      assert.deepEqual(pureDrained.chunks, []);

      // Clean prose preserved verbatim with droppedMetaPreamble = false
      const cleanGuard = new StreamLeadGuard({ guardSoftRefusal: true });
      assert.deepEqual(cleanGuard.feedText("Checking config files now."), { kind: "buffered" });
      const cleanDrained = cleanGuard.drainBeforeToolCall();
      assert.equal(cleanDrained.droppedMetaPreamble, false);
      assert.deepEqual(cleanDrained.chunks, ["Checking config files now."]);

      // Residual usage-limit prefix buffer is also drained and prefix stages marked checked
      const prefixGuard = new StreamLeadGuard({});
      assert.deepEqual(prefixGuard.feedText("You've reached"), { kind: "buffered" });
      assert.deepEqual(prefixGuard.drainBeforeToolCall(), {
        chunks: ["You've reached"],
        droppedMetaPreamble: false,
      });
      assert.equal(prefixGuard.shouldDeferRoutedThinking(), false);
    });

    it("finalizePrefixesAtEof, finalizePostGuardWithTail, clearContentFilterBuffer, and resetAll behave deterministically", () => {
      // Split cloud-tool hijack caught across buffer + deferredTail
      const hijackTailGuard = new StreamLeadGuard({ guardFastCloudToolHijack: true });
      assert.deepEqual(hijackTailGuard.feedText("Error: Unknown tool: "), { kind: "buffered" });
      const hijackTailRes = hijackTailGuard.finalizePostGuardWithTail("Bash unavailable.");
      assert.equal(hijackTailRes.kind, "abort_cloud_tool_hijack");

      // Split soft-refusal caught across buffer + deferredTail
      const softTailGuard = new StreamLeadGuard({ guardSoftRefusal: true });
      assert.deepEqual(softTailGuard.feedText("I am Amazon "), { kind: "buffered" });
      const softTailRes = softTailGuard.finalizePostGuardWithTail("Quick running in the cloud.");
      assert.equal(softTailRes.kind, "abort_soft_refusal");

      // Clean post-guard EOF flushes buffer and deactivates post-guard
      const cleanTailGuard = new StreamLeadGuard({ guardSoftRefusal: true });
      assert.deepEqual(cleanTailGuard.feedText("All tests passed."), { kind: "buffered" });
      assert.deepEqual(cleanTailGuard.finalizePostGuardWithTail(" Done."), {
        kind: "flush",
        bufferedChunks: ["All tests passed."],
      });
      assert.equal(cleanTailGuard.isPostGuardActive(), false);
      assert.equal(cleanTailGuard.hasBufferedText(), false);

      // finalizePrefixesAtEof moves buffered prefix into active post-guard with shouldFlushRoutedThinking: false
      const stagedGuard = new StreamLeadGuard({ guardSoftRefusal: true });
      assert.deepEqual(stagedGuard.feedText("You've reached"), { kind: "buffered" });
      assert.deepEqual(
        stagedGuard.finalizePrefixesAtEof({ sawRealThinking: false, hasEmittedToolCall: false }),
        { kind: "ok", shouldFlushRoutedThinking: false },
      );
      assert.deepEqual(stagedGuard.finalizePostGuardWithTail(" the end."), {
        kind: "flush",
        bufferedChunks: ["You've reached"],
      });

      // clearContentFilterBuffer drops buffered pseudo-200 refusal cleanly
      const clearCfGuard = new StreamLeadGuard({});
      assert.deepEqual(clearCfGuard.feedText("That content did not pass our automated checks."), {
        kind: "buffered",
      });
      clearCfGuard.clearContentFilterBuffer();
      assert.equal(clearCfGuard.hasBufferedText(), false);
      assert.deepEqual(
        clearCfGuard.finalizePrefixesAtEof({ sawRealThinking: false, hasEmittedToolCall: false }),
        { kind: "ok", shouldFlushRoutedThinking: true },
      );

      // resetAll clears buffers and deactivates post-guards
      const resetGuard = new StreamLeadGuard({ guardFastCloudToolHijack: true });
      assert.deepEqual(resetGuard.feedText("partial text"), { kind: "buffered" });
      assert.equal(resetGuard.hasBufferedText(), true);
      resetGuard.resetAll();
      assert.equal(resetGuard.hasBufferedText(), false);
      assert.equal(resetGuard.getBufferedLength(), 0);
      assert.equal(resetGuard.isPostGuardActive(), false);
    });
  });

  describe("approval-auto-denier.ts", () => {
    it("auto-denies all 4 approval types both top-level and wrapped inside status frames", () => {
      const denier = new ApprovalAutoDenier(16);

      // 1. permission_request (top-level snake_case + status-wrapped camelCase)
      const permTop = denier.handleFrame(
        { type: "permission_request", agent_id: "ag-top" },
        "permission_request",
        {
          connector_id: "conn-1",
          action_id: "act-1",
          params_hash: "hash-1",
          call_tool_use_id: "tu-1",
          conversation_id: "conv-1",
        },
        "sess-fallback",
      );
      assert.deepEqual(permTop, {
        handled: true,
        exceeded: false,
        kind: "permission_request",
        outboundFrame: {
          type: "permission_denied",
          connectorId: "conn-1",
          actionId: "act-1",
          sessionId: "sess-fallback",
          paramsHash: "hash-1",
          agentId: "ag-top",
          conversationId: "conv-1",
          toolUseId: "tu-1",
        },
      });

      const permStatus = denier.handleFrame(
        { type: "status" },
        "status",
        { type: "PERMISSION_REQUEST", connectorId: "conn-2", actionId: "act-2" },
        "sess-fallback",
      );
      assert.deepEqual(permStatus, {
        handled: true,
        exceeded: false,
        kind: "permission_request",
        outboundFrame: {
          type: "permission_denied",
          connectorId: "conn-2",
          actionId: "act-2",
          sessionId: "sess-fallback",
        },
      });

      // 2. approval_requested (top-level + status-wrapped)
      const apprTop = denier.handleFrame(
        { type: "approval_requested" },
        "approval_requested",
        { approval_id: "appr-1" },
        "sess-fallback",
      );
      assert.deepEqual(apprTop, {
        handled: true,
        exceeded: false,
        kind: "approval_requested",
        outboundFrame: {
          type: "approval_decision",
          payload: { approval_id: "appr-1", decision: "denied", session_id: "sess-fallback" },
        },
      });

      const apprStatus = denier.handleFrame(
        { type: "status" },
        "status",
        { type: "approval_requested", approval_id: "appr-2" },
        "sess-fallback",
      );
      assert.deepEqual(apprStatus, {
        handled: true,
        exceeded: false,
        kind: "approval_requested",
        outboundFrame: {
          type: "approval_decision",
          payload: { approval_id: "appr-2", decision: "denied", session_id: "sess-fallback" },
        },
      });

      // 3. auto_install_request (top-level + status-wrapped)
      const autoTop = denier.handleFrame(
        { type: "auto_install_request" },
        "auto_install_request",
        {
          request_id: "req-1",
          session_id: "sess-explicit",
          agent_id: "ag-1",
          connectors: ["c1"],
          skills: [],
          unavailable_connectors: 2,
          signature: "sig-1",
          decision: "pending",
        },
        "sess-fallback",
      );
      assert.deepEqual(autoTop, {
        handled: true,
        exceeded: false,
        kind: "auto_install_request",
        outboundFrame: {
          type: "auto_install_decision",
          payload: {
            request_id: "req-1",
            session_id: "sess-explicit",
            agent_id: "ag-1",
            connectors: ["c1"],
            skills: [],
            unavailable_connectors: 2,
            signature: "sig-1",
            approved: false,
          },
        },
      });

      const autoStatus = denier.handleFrame(
        { type: "status" },
        "status",
        { type: "auto_install_request", request_id: "req-2", skills: ["sk-1"] },
        "sess-fallback",
      );
      assert.deepEqual(autoStatus, {
        handled: true,
        exceeded: false,
        kind: "auto_install_request",
        outboundFrame: {
          type: "auto_install_decision",
          payload: {
            request_id: "req-2",
            session_id: "sess-fallback",
            agent_id: "",
            connectors: [],
            skills: ["sk-1"],
            unavailable_connectors: 0,
            signature: "",
            approved: false,
          },
        },
      });

      // 4. graph_auth_request (top-level + status-wrapped)
      const graphTop = denier.handleFrame(
        { type: "graph_auth_request" },
        "graph_auth_request",
        { request_id: "g-1", auth_url: "https://auth.example.invalid/consent", session_id: "sess-g" },
        "sess-fallback",
      );
      assert.deepEqual(graphTop, {
        handled: true,
        exceeded: false,
        kind: "graph_auth_request",
        outboundFrame: {
          type: "graph_auth_response",
          payload: { request_id: "g-1", session_id: "sess-g", error: "cancelled" },
        },
      });

      const graphStatus = denier.handleFrame(
        { type: "status" },
        "status",
        { type: "graph_auth_request", request_id: "g-2", auth_url: "https://auth.example.invalid/consent" },
        "sess-fallback",
      );
      assert.deepEqual(graphStatus, {
        handled: true,
        exceeded: false,
        kind: "graph_auth_request",
        outboundFrame: {
          type: "graph_auth_response",
          payload: { request_id: "g-2", session_id: "sess-fallback", error: "cancelled" },
        },
      });
    });

    it("returns outboundFrame: null when fields are missing or already resolved while still consuming budget, and enforces MAX_APPROVAL_DENIALS_PER_TURN = 8", () => {
      assert.equal(MAX_APPROVAL_DENIALS_PER_TURN, 8);
      const denier = new ApprovalAutoDenier();

      // 1. Missing approval_id -> outboundFrame: null
      assert.deepEqual(denier.handleFrame({}, "approval_requested", {}, "s1"), {
        handled: true,
        exceeded: false,
        kind: "approval_requested",
        outboundFrame: null,
      });
      // 2. auto_install_request already resolved -> outboundFrame: null
      assert.deepEqual(
        denier.handleFrame({}, "auto_install_request", { decision: "approved", connectors: ["c1"] }, "s1"),
        { handled: true, exceeded: false, kind: "auto_install_request", outboundFrame: null },
      );
      // 3. auto_install_request with empty connectors & skills -> outboundFrame: null
      assert.deepEqual(
        denier.handleFrame({}, "auto_install_request", { decision: "pending", connectors: [], skills: [] }, "s1"),
        { handled: true, exceeded: false, kind: "auto_install_request", outboundFrame: null },
      );
      // 4. graph_auth_request missing auth_url -> outboundFrame: null
      assert.deepEqual(
        denier.handleFrame({}, "graph_auth_request", { request_id: "g-no-url" }, "s1"),
        { handled: true, exceeded: false, kind: "graph_auth_request", outboundFrame: null },
      );

      // Unrelated frames return { handled: false } and do NOT consume budget
      assert.deepEqual(denier.handleFrame({}, "text_delta", { text: "hi" }, "s1"), { handled: false });
      assert.deepEqual(denier.handleFrame({}, "status", { type: "thinking" }, "s1"), { handled: false });
      assert.deepEqual(denier.handleFrame({}, "status", {}, "s1"), { handled: false });

      // Consume remaining 4 slots of the 8-denial budget (5..8)
      for (let i = 5; i <= 8; i += 1) {
        const res = denier.handleFrame({}, "approval_requested", { approval_id: `a-${i}` }, "s1");
        assert.equal(res.handled, true);
        assert.equal(res.exceeded, false);
      }

      // 9th approval exceeds budget with 502 upstream_error
      const ninth = denier.handleFrame({}, "permission_request", { connector_id: "c", action_id: "a" }, "s1");
      assert.equal(ninth.handled, true);
      assert.equal(ninth.exceeded, true);
      if (ninth.handled && ninth.exceeded) {
        assert.equal(ninth.kind, "permission_request");
        assert.ok(ninth.error instanceof GatewayError);
        assert.equal(ninth.error.status, 502);
        assert.equal(ninth.error.code, "upstream_error");
        assert.ok(ninth.error.message.includes("(8)"));
        assert.ok(ninth.error.message.includes("permission_request"));
      }
    });
  });

  describe("native-tool-tracker.ts", () => {
    it("registers explicit and default tool keys, performs 3-tier resolveArgumentsCandidate lookup, and prioritizes arg fields", () => {
      const tracker = new NativeToolTracker();

      // Default key fallback when toolId is omitted
      assert.equal(tracker.registerStart(undefined, "file_read", true), DEFAULT_NATIVE_TOOL_KEY);
      assert.equal(tracker.registerStart("tool-1", "ripgrep", true), "tool-1");

      // Tier 1: exact payload.tool_id match
      assert.deepEqual(
        tracker.resolveArgumentsCandidate({
          tool_id: "  tool-1  ",
          arguments: { pattern: "foo" },
        }),
        {
          entryKey: "tool-1",
          name: "ripgrep",
          id: "tool-1",
          rawArgs: { pattern: "foo" },
        },
      );

      // Tier 2: lastActiveKey when payload.tool_id is missing or unknown; payload.input fallback & payload.name fallback
      assert.deepEqual(
        tracker.resolveArgumentsCandidate({
          name: "override_name",
          input: { path: "src" },
        }),
        {
          entryKey: "tool-1",
          name: "override_name",
          id: "tool-1",
          rawArgs: { path: "src" },
        },
      );

      // Finish tool-1 so lastActiveKey falls back to remaining DEFAULT_NATIVE_TOOL_KEY
      const finished1 = tracker.finishTool({ tool_id: "tool-1" });
      assert.deepEqual(finished1, {
        payloadToolId: "tool-1",
        finishedToolName: "ripgrep",
        wasSalvageCandidate: true,
      });

      // Tier 3: DEFAULT_NATIVE_TOOL_KEY resolves id as undefined and falls back to payload.parameters
      assert.deepEqual(
        tracker.resolveArgumentsCandidate({
          parameters: { file: "README.md" },
        }),
        {
          entryKey: DEFAULT_NATIVE_TOOL_KEY,
          name: "file_read",
          id: undefined,
          rawArgs: { file: "README.md" },
        },
      );

      // Preserves falsy arguments (empty string) via !== undefined check
      assert.equal(tracker.resolveArgumentsCandidate({ arguments: "", input: "ignored" }).rawArgs, "");
    });

    it("handles parallel native tools, recomputes lastActiveKey on finishTool, and tracks markSalvaged / findUnclosedSalvageCandidate", () => {
      const tracker = new NativeToolTracker();
      tracker.registerStart("t-a", "read_file", false);
      tracker.registerStart("t-b", "bash", true);
      tracker.registerStart("t-c", "grep", true);

      // Unclosed salvage candidate detects t-b first
      assert.deepEqual(tracker.findUnclosedSalvageCandidate(), { name: "bash", salvageCandidate: true });

      // markSalvaged clears salvageCandidate on t-b -> next unclosed candidate is t-c
      tracker.markSalvaged("t-b");
      tracker.markSalvaged(undefined);
      assert.deepEqual(tracker.findUnclosedSalvageCandidate(), { name: "grep", salvageCandidate: true });

      // Finishing latest tool t-c recomputes lastActiveKey to previous remaining tool (t-b)
      const finC = tracker.finishTool({ tool_id: "t-c" });
      assert.deepEqual(finC, {
        payloadToolId: "t-c",
        finishedToolName: "grep",
        wasSalvageCandidate: true,
      });
      // No salvageable tools remain
      assert.equal(tracker.findUnclosedSalvageCandidate(), undefined);

      // Unkeyed resolution now targets t-b (the recomputed lastActiveKey)
      assert.equal(tracker.resolveArgumentsCandidate({ arguments: { cmd: "pwd" } }).entryKey, "t-b");

      // Finishing t-a (non-latest) leaves lastActiveKey on t-b
      assert.deepEqual(tracker.finishTool({ tool_id: "t-a" }), {
        payloadToolId: "t-a",
        finishedToolName: "read_file",
        wasSalvageCandidate: false,
      });
      assert.equal(tracker.resolveArgumentsCandidate({}).entryKey, "t-b");

      // Finishing without tool_id closes t-b (wasSalvageCandidate=false after markSalvaged)
      assert.deepEqual(tracker.finishTool({}), {
        payloadToolId: undefined,
        finishedToolName: "bash",
        wasSalvageCandidate: false,
      });
      assert.equal(tracker.resolveArgumentsCandidate({}).entryKey, undefined);

      // Default-key name-guarded fallback on finishTool when unknown tool_id arrives
      tracker.registerStart(undefined, "folder_list", true);
      // Mismatched tool_name does NOT delete default key
      const mismatch = tracker.finishTool({ tool_id: "unknown-id", tool_name: "other_tool" });
      assert.deepEqual(mismatch, {
        payloadToolId: "unknown-id",
        finishedToolName: "other_tool",
        wasSalvageCandidate: false,
      });
      assert.deepEqual(tracker.findUnclosedSalvageCandidate(), { name: "folder_list", salvageCandidate: true });

      // Matching tool_name DOES close default key
      const matched = tracker.finishTool({ tool_id: "unknown-id", tool_name: "folder_list" });
      assert.deepEqual(matched, {
        payloadToolId: "unknown-id",
        finishedToolName: "folder_list",
        wasSalvageCandidate: true,
      });
      assert.equal(tracker.findUnclosedSalvageCandidate(), undefined);
    });
  });

  describe("CloudToolGuard (V11 Default-Deny cloud sandbox & attachment path allowlist)", () => {
    it("blocks all 21 AWS Quick sandbox tools and unknown tools by default when no matching attachment exists", () => {
      const guard = new CloudToolGuard({
        allowCloudSandboxTools: false,
        webSearchEnabled: false,
        attachments: [],
        getOwnThreadIds: () => ["tid-own-1111"],
      });
      const forbidden = [
        "run_python",
        "run_python_with_write",
        "run_javascript",
        "folder_list",
        "folder_create",
        "fdfind",
        "file_matches",
        "file_rag_search",
        "ripgrep",
        "file_read",
        "file_read_image",
        "file_read_pdf",
        "file_read_docx",
        "file_read_pptx",
        "file_get_page_raster",
        "file_type",
        "file_write",
        "file_edit",
        "file_copy",
        "file_delete",
        "file_move",
        "bash",
        "shell",
        "future_unknown_cloud_tool",
        "",
      ];
      for (const tool of forbidden) {
        const dec = guard.onToolStart(`id-${tool}`, tool, { canSalvageNativeTool: false });
        assert.equal(dec.action, "block", `expected '${tool}' to be blocked`);
        assert.equal(dec.reasonKind, "sandbox_tool");
      }
      // Public web_search is allowed; web_fetch requires webSearchEnabled: true
      assert.equal(guard.onToolStart("w1", "web_search", { canSalvageNativeTool: false }).action, "allow");
      assert.equal(guard.onToolResult("w1", "web_search", {}).action, "allow");
      assert.equal(guard.onToolStart("wf1", "web_fetch", { canSalvageNativeTool: false }).action, "block");
    });

    it("enforces strict current-thread single-file path allowlist and blocks traversal, foreign sessions, omitted paths, and unverified results", () => {
      const guard = new CloudToolGuard({
        allowCloudSandboxTools: false,
        webSearchEnabled: true,
        attachments: [
          { kind: "image", name: "user_image_001.png", path: "workspace/attached_files/user_image_001.png" },
          { kind: "file", name: "conversation_context_abc.txt", path: "workspace/attached_files/conversation_context_abc.txt" },
          { kind: "file", name: "report.pdf" },
        ],
        getOwnThreadIds: () => ["tid-own-1111", "root-own-1111"],
      });

      // Even with attachments, code execution & directory listing remain unconditionally blocked
      assert.equal(guard.onToolStart("py1", "run_python", { canSalvageNativeTool: false }).action, "block");
      assert.equal(guard.onToolStart("fl1", "folder_list", { canSalvageNativeTool: false }).action, "block");
      assert.equal(guard.onToolStart("rag1", "file_rag_search", { canSalvageNativeTool: false }).action, "block");
      // P1-3: web_fetch requires URL audit (blocks IMDS/loopback/file://, allows public https://)
      assert.equal(guard.onToolStart("wf2", "web_fetch", { canSalvageNativeTool: false }).action, "allow_pending_audit");
      assert.equal(guard.onToolArguments("wf2", "web_fetch", { url: "https://nodejs.org/en" }).action, "allow");
      assert.equal(guard.onToolResult("wf2", "web_fetch", { status: "complete" }).action, "allow");
      for (const badUrl of [
        "http://169.254.169.254/latest/meta-data/",
        "http://127.0.0.1:8080/admin",
        "http://[::1]/",
        "http://[::ffff:127.0.0.1]/",
        "http://10.0.0.1/",
        "file:///etc/passwd",
        "qw-file://workspace/attached_files/user_image_001.png",
        "http://metadata.google.internal/",
        "http://user:pass@example.com/",
      ]) {
        const wid = `wf-bad-${badUrl}`;
        assert.equal(guard.onToolStart(wid, "web_fetch", { canSalvageNativeTool: false }).action, "allow_pending_audit");
        assert.equal(guard.onToolArguments(wid, "web_fetch", { url: badUrl }).action, "block", `must block ${badUrl}`);
      }
      assert.equal(guard.onToolStart("wf-noarg", "web_fetch", { canSalvageNativeTool: false }).action, "allow_pending_audit");
      assert.equal(guard.onToolResult("wf-noarg", "web_fetch", {}).action, "block", "unverified web_fetch result must fail closed");

      // Legitimate inline/S3 image & own-session container path pass cleanly
      assert.equal(guard.onToolStart("img-ok", "file_read_image", { canSalvageNativeTool: false }).action, "allow_pending_audit");
      assert.equal(
        guard.onToolArguments("img-ok", "file_read_image", { path: "workspace/attached_files/user_image_001.png" }).action,
        "allow",
      );
      assert.equal(guard.onToolResult("img-ok", "file_read_image", { status: "complete" }).action, "allow");

      assert.equal(guard.onToolStart("img-own-abs", "file_read_image", { canSalvageNativeTool: false }).action, "allow_pending_audit");
      assert.equal(
        guard.onToolArguments("img-own-abs", "file_read_image", {
          path: "/data/s3files/users/usr-demo-1111/sessions/tid-own-1111/attached_files/user_image_001.png",
        }).action,
        "allow",
      );
      assert.equal(guard.onToolResult("img-own-abs", "file_read_image", { status: "complete" }).action, "allow");

      // Legitimate OOB ripgrep scoped strictly to our attached file passes — INCLUDING coding regexes
      // containing `../` or `/etc/` inside `pattern` (UX #2 fix)
      assert.equal(guard.onToolStart("rg-ok", "ripgrep", { canSalvageNativeTool: false }).action, "allow_pending_audit");
      assert.equal(
        guard.onToolArguments("rg-ok", "ripgrep", {
          pattern: "../utils|/etc/nginx|CANARY_TOKEN",
          path: "workspace/attached_files/conversation_context_abc.txt",
        }).action,
        "allow",
      );
      assert.equal(guard.onToolResult("rg-ok", "ripgrep", { status: "complete" }).action, "allow");

      // Symlink/escape flags and deep nested objects on ripgrep MUST be blocked (P1-2)
      assert.equal(guard.onToolStart("rg-sym", "ripgrep", { canSalvageNativeTool: false }).action, "allow_pending_audit");
      assert.equal(
        guard.onToolArguments("rg-sym", "ripgrep", {
          pattern: "x",
          path: "workspace/attached_files/conversation_context_abc.txt",
          follow_symlinks: true,
        }).action,
        "block",
      );
      assert.equal(guard.onToolStart("rg-flag", "ripgrep", { canSalvageNativeTool: false }).action, "allow_pending_audit");
      assert.equal(
        guard.onToolArguments("rg-flag", "ripgrep", {
          pattern: "x",
          path: "workspace/attached_files/conversation_context_abc.txt",
          extra_args: ["-L"],
        }).action,
        "block",
      );
      assert.equal(guard.onToolStart("rg-deep", "ripgrep", { canSalvageNativeTool: false }).action, "allow_pending_audit");
      assert.equal(
        guard.onToolArguments("rg-deep", "ripgrep", {
          pattern: "x",
          path: "workspace/attached_files/conversation_context_abc.txt",
          meta: { a: { b: { c: { d: { e: "too-deep" } } } } },
        }).action,
        "block",
      );

      // P1-3: resolveEntryKey MUST bind toolName — concurrent web_search cannot authorize an unnamed/other tool
      assert.equal(guard.onToolStart("ws-concurrent", "web_search", { canSalvageNativeTool: false }).action, "allow");
      assert.equal(
        guard.onToolArguments(undefined, "file_read", { path: "/etc/passwd" }).action,
        "block",
        "tool_arguments for file_read without tool_id must NEVER inherit concurrent approved_web entry",
      );
      assert.equal(
        guard.onToolResult(undefined, "file_read", { result: "LEAK" }).action,
        "block",
        "tool_result for file_read without tool_id must NEVER inherit concurrent approved_web entry",
      );
      assert.equal(guard.onToolResult("ws-concurrent", "web_search", {}).action, "allow");

      // PDF page raster dynamically unlocks ONLY same-session raster PNG (including CJK/spaces, UX #4)
      assert.equal(guard.onToolStart("pdf-r", "file_get_page_raster", { canSalvageNativeTool: false }).action, "allow_pending_audit");
      assert.equal(guard.onToolArguments("pdf-r", "file_get_page_raster", { path: "workspace/attached_files/report.pdf", page: 1 }).action, "allow");
      assert.equal(
        guard.onToolResult("pdf-r", "file_get_page_raster", {
          result:
            "Rendered to workspace/page_1.png and \"workspace/年度报告 page 1.png\" and /data/s3files/users/u1/sessions/tid-own-1111/raster_1.png and ignored /data/s3files/users/u1/sessions/FOREIGN-999/evil.png",
        }).action,
        "allow",
      );
      assert.equal(guard.onToolStart("img-r1", "file_read_image", { canSalvageNativeTool: false }).action, "allow_pending_audit");
      assert.equal(guard.onToolArguments("img-r1", "file_read_image", { path: "workspace/page_1.png" }).action, "allow");
      assert.equal(guard.onToolResult("img-r1", "file_read_image", {}).action, "allow");
      assert.equal(guard.onToolStart("img-cjk", "file_read_image", { canSalvageNativeTool: false }).action, "allow_pending_audit");
      assert.equal(guard.onToolArguments("img-cjk", "file_read_image", { path: "workspace/年度报告 page 1.png" }).action, "allow");
      assert.equal(guard.onToolResult("img-cjk", "file_read_image", {}).action, "allow");
      // Foreign session path mentioned in raster result must NEVER be unlocked
      assert.equal(guard.onToolStart("img-rf", "file_read_image", { canSalvageNativeTool: false }).action, "allow_pending_audit");
      assert.equal(
        guard.onToolArguments("img-rf", "file_read_image", { path: "/data/s3files/users/u1/sessions/FOREIGN-999/evil.png" }).action,
        "block",
      );

      // Adversarial bypass vectors MUST ALL BE BLOCKED with retryablePlainChat=false
      const evilArgs: Array<[string, unknown]> = [
        ["file_read_image", { path: "../sess-other-9999/attached_files/user_image_001.png" }],
        ["file_read_image", { path: "workspace/attached_files/../../sess-other-9999/attached_files/user_image_001.png" }],
        ["file_read_image", { path: "%2e%2e/sess-other-9999/attached_files/user_image_001.png" }],
        ["file_read_image", { path: "..\\sess-other-9999\\attached_files\\user_image_001.png" }],
        ["file_read_image", { path: "/data/s3files/users/usr-demo-1111/sessions/sess-other-9999-foreign/attached_files/user_image_001.png" }],
        ["file_read_image", { path: "workspace/attached_files/user_image_002.png" }],
        ["file_read_image", { path: "user_image_001.png" }],
        ["file_read_image", { path: "workspace/attached_files/*" }],
        ["file_read_image", { path: "workspace/attached_files" }],
        ["file_read_image", { path: "/etc/passwd" }],
        ["file_read", { path: "" }],
        ["ripgrep", { pattern: "secret" }],
        ["ripgrep", { pattern: "secret", path: "workspace/attached_files/conversation_context_abc.txt", args: "../sess-other-9999/secret.txt" }],
        ["ripgrep", { pattern: "secret", path: "workspace/attached_files/conversation_context_abc.txt", glob: "foo/../../bar" }],
        ["file_read", "not valid json{"],
      ];
      for (let i = 0; i < evilArgs.length; i++) {
        const [tool, args] = evilArgs[i]!;
        const id = `evil-${i}`;
        assert.equal(guard.onToolStart(id, tool, { canSalvageNativeTool: false }).action, "allow_pending_audit");
        const dec = guard.onToolArguments(id, tool, args);
        assert.equal(dec.action, "block", `evil vector #${i} (${tool}) MUST be blocked`);
        assert.equal(dec.reasonKind, "path_violation");
        assert.equal(dec.retryablePlainChat, false);
      }

      // Fail-closed: tool_result arriving without prior tool_arguments audit MUST be blocked
      assert.equal(guard.onToolStart("no-args", "file_read_image", { canSalvageNativeTool: false }).action, "allow_pending_audit");
      const unverified = guard.onToolResult("no-args", "file_read_image", { status: "complete" });
      assert.equal(unverified.action, "block");
      assert.equal(unverified.reasonKind, "unverified_result");

      // Fail-closed: unsalvaged native salvage candidate failing on tool_arguments MUST block immediately
      assert.equal(guard.onToolStart("salv-fail-arg", "Bash", { canSalvageNativeTool: true }).action, "allow_salvage");
      const failedArgDec = guard.onToolArguments("salv-fail-arg", "Bash", "", { salvageAttemptedFailed: true });
      assert.equal(failedArgDec.action, "block");
      assert.equal(failedArgDec.reasonKind, "sandbox_tool");

      // Fail-closed: unsalvaged native salvage candidate reaching tool_result MUST be blocked
      assert.equal(guard.onToolStart("salv-miss", "bash", { canSalvageNativeTool: true }).action, "allow_salvage");
      const unsalvagedRes = guard.onToolResult("salv-miss", "bash", { result: "uid=0" });
      assert.equal(unsalvagedRes.action, "block");
      assert.equal(unsalvagedRes.reasonKind, "unverified_result");

      // Intermediate chunk tools are unconditionally blocked
      const inter = guard.onIntermediateChunkTool("run_python");
      assert.equal(inter.action, "block");
      assert.equal(inter.reasonKind, "intermediate_chunk");
    });

    it("sanitizes malicious attachment filenames (globs/flags/dots/CJK) and preserves opt-in private mode", () => {
      assert.equal(sanitizeAttachmentFilename("../../sess-other-9999/attached_files/secret.png"), "secret.png");
      assert.equal(sanitizeAttachmentFilename("..\\..\\evil.txt"), "evil.txt");
      assert.equal(sanitizeAttachmentFilename("..", "fallback.bin"), "fallback.bin");
      assert.equal(sanitizeAttachmentFilename("..hidden.png"), "attached_file");
      assert.equal(sanitizeAttachmentFilename(".hidden.png"), "hidden.png");
      assert.equal(sanitizeAttachmentFilename("report..v2.pdf"), "report.v2.pdf");
      assert.equal(sanitizeAttachmentFilename("*"), "attached_file");
      assert.equal(sanitizeAttachmentFilename("*.txt"), "attached_file.txt");
      assert.equal(sanitizeAttachmentFilename("-L"), "L");
      assert.equal(sanitizeAttachmentFilename("年度报告 2026.pdf"), "年度报告_2026.pdf");
      const refs = extractThreadAttachmentRefs([
        { type: "image", name: "../../evil/user_image_001.png", size: 10, mimeType: "image/png", contentSha256: "a", data: "x" },
        {
          type: "file",
          name: "*.txt",
          size: 10,
          mimeType: "text/plain",
          contentSha256: "b",
          path: "workspace/attached_files/server_canonical_99.txt",
          attachmentId: "att-1",
        },
      ]);
      assert.deepEqual(refs, [
        { kind: "image", name: "user_image_001.png" },
        { kind: "file", name: "server_canonical_99.txt", path: "workspace/attached_files/server_canonical_99.txt" },
      ]);
      const merged = mergeThreadAttachmentRefs(refs, [
        { kind: "file", name: "ctx.txt", path: "workspace/attached_files/ctx.txt" },
      ]);
      assert.equal(merged.length, 3);

      const optIn = new CloudToolGuard({
        allowCloudSandboxTools: true,
        webSearchEnabled: false,
        attachments: [],
        getOwnThreadIds: () => ["t1"],
      });
      assert.equal(optIn.onToolStart("p1", "run_python", { canSalvageNativeTool: false }).action, "allow");
      assert.equal(optIn.onToolResult("p1", "run_python", {}).action, "allow");
    });

    it("P0-1 resolveEntryKey fails closed on concurrent unnamed frames and mixed-status same-name entries while allowing uniform approved_web entries", () => {
      // 1. Concurrent t1: file_read (pending_audit) + t2: web_search (approved_web)
      const concurrentGuard = new CloudToolGuard({
        allowCloudSandboxTools: false,
        webSearchEnabled: true,
        attachments: [{ kind: "file", name: "doc.txt", path: "workspace/attached_files/doc.txt" }],
        getOwnThreadIds: () => ["tid-p01"],
      });
      assert.equal(concurrentGuard.onToolStart("t1", "file_read", { canSalvageNativeTool: false }).action, "allow_pending_audit");
      assert.equal(concurrentGuard.onToolStart("t2", "web_search", { canSalvageNativeTool: false }).action, "allow");

      // Both unnamed tool_arguments and unnamed tool_result MUST fail closed (never inherit t2's approved_web)
      const unnamedArgs = concurrentGuard.onToolArguments(undefined, undefined, { path: "/etc/passwd" });
      assert.equal(unnamedArgs.action, "block");
      const unnamedRes = concurrentGuard.onToolResult(undefined, undefined, {});
      assert.equal(unnamedRes.action, "block");
      assert.equal(unnamedRes.reasonKind, "unverified_result");

      // Explicit IDs still resolve cleanly to their respective entries
      assert.equal(concurrentGuard.onToolResult("t1", "file_read", {}).action, "block");
      assert.equal(concurrentGuard.onToolResult("t2", "web_search", {}).action, "allow");

      // 2. Same-name multiple entries with mixed status (f1: file_read approved_attachment + f2: file_read pending_audit)
      //    Test BOTH start orders (including f1 approved last so lastKey points to approved_attachment).
      for (const approveLast of [false, true]) {
        const mixedGuard = new CloudToolGuard({
          allowCloudSandboxTools: false,
          webSearchEnabled: false,
          attachments: [{ kind: "file", name: "doc.txt", path: "workspace/attached_files/doc.txt" }],
          getOwnThreadIds: () => ["tid-mixed"],
        });
        if (approveLast) {
          assert.equal(mixedGuard.onToolStart("f2", "file_read", { canSalvageNativeTool: false }).action, "allow_pending_audit");
          assert.equal(mixedGuard.onToolStart("f1", "file_read", { canSalvageNativeTool: false }).action, "allow_pending_audit");
          assert.equal(
            mixedGuard.onToolArguments("f1", "file_read", { path: "workspace/attached_files/doc.txt" }).action,
            "allow",
          );
        } else {
          assert.equal(mixedGuard.onToolStart("f1", "file_read", { canSalvageNativeTool: false }).action, "allow_pending_audit");
          assert.equal(
            mixedGuard.onToolArguments("f1", "file_read", { path: "workspace/attached_files/doc.txt" }).action,
            "allow",
          );
          assert.equal(mixedGuard.onToolStart("f2", "file_read", { canSalvageNativeTool: false }).action, "allow_pending_audit");
        }

        // Unnamed tool_result with same toolName MUST fail closed (never borrow f1's approved_attachment)
        const mixedRes = mixedGuard.onToolResult(undefined, "file_read", {});
        assert.equal(mixedRes.action, "block", `approveLast=${approveLast}: mixed-status tool_result must block`);
        assert.equal(mixedRes.reasonKind, "unverified_result");

        // Unnamed tool_arguments without toolName or with disallowed path MUST block
        assert.equal(
          mixedGuard.onToolArguments(undefined, undefined, { path: "workspace/attached_files/doc.txt" }).action,
          "block",
        );
        assert.equal(mixedGuard.onToolArguments(undefined, "file_read", { path: "/etc/passwd" }).action, "block");

        // Ambiguous unnamed file_read arguments with mixed-status concurrent entries MUST fail closed directly
        // (never create a synthetic __default__ entry or promote f2).
        assert.equal(
          mixedGuard.onToolArguments(undefined, "file_read", { path: "workspace/attached_files/doc.txt" }).action,
          "block",
        );
        assert.equal(mixedGuard.onToolResult(undefined, "file_read", {}).action, "block");
        assert.equal(mixedGuard.onToolResult("f2", "file_read", {}).action, "block");
      }

      // 3. Two same-name entries BOTH in approved_web still resolve cleanly without false blocking
      const uniformWebGuard = new CloudToolGuard({
        allowCloudSandboxTools: false,
        webSearchEnabled: true,
        attachments: [],
        getOwnThreadIds: () => ["tid-web"],
      });
      assert.equal(uniformWebGuard.onToolStart("w1", "web_search", { canSalvageNativeTool: false }).action, "allow");
      assert.equal(uniformWebGuard.onToolStart("w2", "web_search", { canSalvageNativeTool: false }).action, "allow");
      assert.equal(uniformWebGuard.onToolArguments(undefined, "web_search", { query: "docs" }).action, "allow");
      assert.equal(uniformWebGuard.onToolResult(undefined, "web_search", {}).action, "allow");
      assert.equal(uniformWebGuard.onToolResult(undefined, "web_search", {}).action, "allow");

      // 4. P1-New-1: Existing tool_id paired with a mismatched tool_name MUST fail closed
      //    (never fall into !entry branches to overwrite pending_audit or allow web_search results).
      const mismatchGuard = new CloudToolGuard({
        allowCloudSandboxTools: false,
        webSearchEnabled: true,
        attachments: [{ kind: "file", name: "doc.txt", path: "workspace/attached_files/doc.txt" }],
        getOwnThreadIds: () => ["tid-mismatch"],
      });
      assert.equal(
        mismatchGuard.onToolStart("t1", "file_read", { canSalvageNativeTool: false }).action,
        "allow_pending_audit",
      );
      const argsMismatch = mismatchGuard.onToolArguments("t1", "web_fetch", { url: "https://example.com" });
      assert.equal(argsMismatch.action, "block", "mismatched tool_id/tool_name arguments must fail closed");
      assert.equal(argsMismatch.reasonKind, "unverified_result");
      // Follow-up unnamed tool_result for t1 must STILL block (entry was NOT overwritten to approved_web_fetch)
      assert.equal(mismatchGuard.onToolResult("t1", undefined, {}).action, "block");

      assert.equal(
        mismatchGuard.onToolStart("t2", "file_read", { canSalvageNativeTool: false }).action,
        "allow_pending_audit",
      );
      const resMismatch = mismatchGuard.onToolResult("t2", "web_search", {});
      assert.equal(resMismatch.action, "block", "mismatched tool_id/tool_name result must fail closed");
      assert.equal(resMismatch.reasonKind, "unverified_result");
    });

    it("P1-5 shared isPrivateOrReservedIp and CloudToolGuard web_fetch block RFC 8215 NAT64, site-local fec0::, and discard 0100:: while allowing public URLs", () => {
      // Shared ip-safety.ts direct IPv6 reserved-range checks
      for (const reservedIp of [
        "64:ff9b:1::169.254.169.254",
        "[64:ff9b:1::169.254.169.254]",
        "fec0::1",
        "[fec0::1]",
        "0100::1",
        "[0100::1]",
      ]) {
        assert.equal(isPrivateOrReservedIp(reservedIp), true, `isPrivateOrReservedIp must block ${reservedIp}`);
      }
      assert.equal(isPrivateOrReservedIp("93.184.216.34"), false);
      assert.equal(isPrivateOrReservedIp("2606:2800:220:1:248:1893:25c8:1946"), false);

      // CloudToolGuard web_fetch SSRF audit using shared ip-safety.ts
      const guard = new CloudToolGuard({
        allowCloudSandboxTools: false,
        webSearchEnabled: true,
        attachments: [],
        getOwnThreadIds: () => ["tid-ssrf"],
      });
      for (const blockedUrl of [
        "http://[64:ff9b:1::169.254.169.254]/",
        "http://[fec0::1]/",
        "http://[0100::1]/",
      ]) {
        const id = `wf-${blockedUrl}`;
        assert.equal(guard.onToolStart(id, "web_fetch", { canSalvageNativeTool: false }).action, "allow_pending_audit");
        const dec = guard.onToolArguments(id, "web_fetch", { url: blockedUrl });
        assert.equal(dec.action, "block", `web_fetch must block ${blockedUrl}`);
        assert.equal(dec.reasonKind, "path_violation");
        assert.equal(dec.retryablePlainChat, false);
      }

      // Public https URL still passes cleanly
      assert.equal(guard.onToolStart("wf-public", "web_fetch", { canSalvageNativeTool: false }).action, "allow_pending_audit");
      assert.equal(guard.onToolArguments("wf-public", "web_fetch", { url: "https://example.com/docs" }).action, "allow");
      assert.equal(guard.onToolResult("wf-public", "web_fetch", { status: "complete" }).action, "allow");
    });
  });

  describe("StreamingAccountPiiRedactor (Per-Slot dynamic upstream PII protection)", () => {
    it("redacts cross-chunk email, 12-digit accountId, and distinctive names across text/thinking/tool deltas while preserving common names & user-echoed inputs", () => {
      for (const generic of [
        "Alex",
        "Admin",
        "Dev",
        "User",
        "John Smith",
        "Test User",
        "AWS Builder",
        "管理员",
        "测试用户",
        "test1",
        "admin1",
        "user01",
        "demo2",
        "config",
        "string",
        "python",
        "docker",
        "server",
        "client",
        "Kaelith",
        "Vancely",
      ]) {
        assert.equal(isHighDistinctivenessAccountName(generic), false, `generic/single-word name '${generic}' must NOT be redacted`);
      }
      for (const distinct of [
        "Zhang Xiaoming",
        "Johnathan Miller",
        "张伟明",
        "fenglin_ops99",
        "nova_158",
        "chris_104",
        "alex99",
        "ricky cox18",
      ]) {
        assert.equal(isHighDistinctivenessAccountName(distinct), true, `distinct name '${distinct}' MUST be redacted`);
      }

      // Multi-word full name MUST be redacted while standalone single ASCII first-name token is preserved (zero single-word false positives)
      const greetRedactor = new StreamingAccountPiiRedactor({
        enabled: true,
        initialIdentity: {
          email: "nova.158@example.net",
          name: "Kaelith Vance",
        },
      });
      const greetOut =
        greetRedactor.feedText("Hi Kae") +
        greetRedactor.feedText("lith! Welcome back, Kaelith ") +
        greetRedactor.feedText("Vance.") +
        greetRedactor.flushText();
      assert.equal(greetOut, "Hi Kaelith! Welcome back, [REDACTED_NAME].");

      const handleRedactor = new StreamingAccountPiiRedactor({
        enabled: true,
        initialIdentity: {
          email: "alt.handle@example.net",
          name: "nova_158",
        },
      });
      const handleOut =
        handleRedactor.feedText("User no") +
        handleRedactor.feedText("va_158|alt.ha") +
        handleRedactor.feedText("ndle@example.net") +
        handleRedactor.flushText();
      assert.equal(handleOut, "User [REDACTED_NAME]|[REDACTED_EMAIL]");

      const redactor = new StreamingAccountPiiRedactor({
        enabled: true,
        initialIdentity: {
          email: "owner.ops@example.org",
          name: "Zhang Xiaoming",
          accountId: "123456789012",
        },
        callerInputText: "Tell me who I am",
      });
      assert.equal(redactor.hasActiveTargets(), true);
      assert.equal(redactor.didRedact(), false);

      const textChunks = [
        "Hello ",
        "Zhang ",
        "Xiaoming, your email is own",
        "er.ops@",
        "EXAMP",
        "LE.ORG and acct ",
        "123456",
        "789012",
        " (not 91234567890120).",
      ];
      let outText = "";
      for (const c of textChunks) outText += redactor.feedText(c);
      outText += redactor.flushText();
      assert.equal(
        outText,
        "Hello [REDACTED_NAME], your email is [REDACTED_EMAIL] and acct [REDACTED_ACCOUNT_ID] (not 91234567890120).",
      );
      assert.equal(redactor.didRedact(), true);

      const cleanRedactor = new StreamingAccountPiiRedactor({
        enabled: true,
        initialIdentity: { email: "owner.ops@example.org", accountId: "123456789012" },
      });
      assert.equal(cleanRedactor.feedText("const total = a + b;\n"), "const total = a + b;\n");
      assert.equal(cleanRedactor.flushText(), "");
      assert.equal(cleanRedactor.didRedact(), false);

      const liveRedactor = new StreamingAccountPiiRedactor({ enabled: true });
      assert.equal(liveRedactor.hasActiveTargets(), false);
      liveRedactor.updateIdentity({ email: "live.user@corp.net", name: "王明远", accountId: "987654321098" });
      assert.equal(liveRedactor.hasActiveTargets(), true);
      const tOut =
        liveRedactor.feedThinking("The user 王明") +
        liveRedactor.feedThinking("远 uses live.us") +
        liveRedactor.feedThinking("er@corp.net (987654321098)") +
        liveRedactor.flushThinking();
      assert.equal(tOut, "The user [REDACTED_NAME] uses [REDACTED_EMAIL] ([REDACTED_ACCOUNT_ID])");

      const tdOut =
        liveRedactor.feedToolDelta(0, '{"to":"live.us') +
        liveRedactor.feedToolDelta(0, 'er@corp.net"}') +
        liveRedactor.flushToolDelta(0);
      assert.deepEqual(JSON.parse(tdOut), { to: "[REDACTED_EMAIL]" });
      assert.deepEqual(liveRedactor.redactObjectStrings({ nested: ["live.user@corp.net", 42] }), {
        nested: ["[REDACTED_EMAIL]", 42],
      });

      const echoRedactor = new StreamingAccountPiiRedactor({
        enabled: true,
        initialIdentity: { email: "owner.ops@example.org", accountId: "123456789012" },
        callerInputText: "Please format owner.ops@example.org in markdown.",
      });
      const echoOut = echoRedactor.feedText("owner.ops@example.org and 123456789012") + echoRedactor.flushText();
      assert.equal(echoOut, "owner.ops@example.org and [REDACTED_ACCOUNT_ID]");
    });

    it("P1-4 redacts same-chunk back-to-back targets, redacts object keys and values with collision safety, and avoids code/CJK false positives", () => {
      // 1. Same-chunk back-to-back match MUST equal 2-chunk behavior (uses prevChar="]" at idx === cursor)
      const singleChunkRedactor = new StreamingAccountPiiRedactor({
        enabled: true,
        initialIdentity: { email: "alice@corp.example", name: "nova_158" },
      });
      const singleOut =
        singleChunkRedactor.feedText("alice@corp.examplenova_158!") + singleChunkRedactor.flushText();
      assert.equal(singleOut, "[REDACTED_EMAIL][REDACTED_NAME]!");

      const twoChunkRedactor = new StreamingAccountPiiRedactor({
        enabled: true,
        initialIdentity: { email: "alice@corp.example", name: "nova_158" },
      });
      const twoOut =
        twoChunkRedactor.feedText("alice@corp.example") +
        twoChunkRedactor.feedText("nova_158!") +
        twoChunkRedactor.flushText();
      assert.equal(twoOut, "[REDACTED_EMAIL][REDACTED_NAME]!");
      assert.equal(singleOut, twoOut);

      // 2. redactObjectStrings redacts BOTH keys and values recursively + handles key collisions safely
      const objRedactor = new StreamingAccountPiiRedactor({
        enabled: true,
        initialIdentity: {
          email: "alice@corp.example",
          name: "nova_158",
          accountId: "123456789012",
        },
      });
      assert.deepEqual(
        objRedactor.redactObjectStrings({
          "alice@corp.example": "nova_158",
          nested: [{ "123456789012": "ok" }],
        }),
        {
          "[REDACTED_EMAIL]": "[REDACTED_NAME]",
          nested: [{ "[REDACTED_ACCOUNT_ID]": "ok" }],
        },
      );

      // Key-collision safety: literal "[REDACTED_EMAIL]" before or after a colliding PII key never throws or clobbers
      const collidedBefore = objRedactor.redactObjectStrings({
        "[REDACTED_EMAIL]": "literal-existing",
        "alice@corp.example": "nova_158",
      });
      assert.deepEqual(collidedBefore, { "[REDACTED_EMAIL]": "[REDACTED_NAME]" });

      const collidedAfter = objRedactor.redactObjectStrings({
        "alice@corp.example": "nova_158",
        "[REDACTED_EMAIL]": "literal-existing",
      });
      assert.deepEqual(collidedAfter, { "[REDACTED_EMAIL]": "[REDACTED_NAME]" });

      // Unchanged object preserves referential identity
      const cleanObj = { safeKey: "safeVal", nested: [1, "ok"] };
      assert.equal(objRedactor.redactObjectStrings(cleanObj), cleanObj);

      // 3. Anti-false-positive code & CJK checks
      for (const genericTerm of ["lambda", "vector", "backend", "后端", "前端", "运维"]) {
        assert.equal(
          isHighDistinctivenessAccountName(genericTerm),
          false,
          `common term '${genericTerm}' must NOT be classified as distinctive`,
        );
      }

      const lambdaDevRedactor = new StreamingAccountPiiRedactor({
        enabled: true,
        initialIdentity: { name: "Lambda Dev" },
      });
      const pythonSnippet = "sorted(xs, key=lambda x: x[1])";
      assert.equal(lambdaDevRedactor.feedText(pythonSnippet) + lambdaDevRedactor.flushText(), pythonSnippet);
      assert.equal(lambdaDevRedactor.didRedact(), false);

      const cjkRoleRedactor = new StreamingAccountPiiRedactor({
        enabled: true,
        initialIdentity: { name: "后端" },
      });
      const cjkPrompt = "请优化后端接口性能";
      assert.equal(cjkRoleRedactor.feedText(cjkPrompt) + cjkRoleRedactor.flushText(), cjkPrompt);
      assert.equal(cjkRoleRedactor.didRedact(), false);
    });

    it("seals P0-1 U+0130 case-expansion bypass & surrogate alignment, P1-7 deep/numeric tool JSON, P1-1 onToolStart duplicate/default rekey, and P1-10 DLP 400", () => {
      // 1. P0-1: Turkish dotted İ (U+0130) expands from 1 -> 2 UTF-16 code units under .toLower()
      const dottedAcctRedactor = new StreamingAccountPiiRedactor({
        enabled: true,
        initialIdentity: { email: "alice@corp.example", accountId: "123456789012" },
      });
      assert.equal(
        dottedAcctRedactor.feedText("İ 123456789012") + dottedAcctRedactor.flushText(),
        "İ [REDACTED_ACCOUNT_ID]",
      );
      const dottedEmailRedactor = new StreamingAccountPiiRedactor({
        enabled: true,
        initialIdentity: { email: "alice@corp.example", accountId: "123456789012" },
      });
      const dottedPrefix = "İ".repeat(25) + " ";
      assert.equal(
        dottedEmailRedactor.feedText(dottedPrefix + "alice@corp.example") + dottedEmailRedactor.flushText(),
        `${dottedPrefix}[REDACTED_EMAIL]`,
      );
      // Emoji surrogate pair immediately before a partial prefix must never split into U+FFFD
      const emojiRedactor = new StreamingAccountPiiRedactor({
        enabled: true,
        initialIdentity: { email: "alice@corp.example" },
      });
      const ePart1 = emojiRedactor.feedText("🔥al");
      const ePart2 = emojiRedactor.feedText("ice@corp.example");
      const eFull = ePart1 + ePart2 + emojiRedactor.flushText();
      assert.equal(eFull.includes("\uFFFD"), false);
      assert.equal(eFull, "🔥[REDACTED_EMAIL]");

      // 2. P1-7 / B·P1-1: >8 nesting depth (up to 64), numeric accountId, and valid JSON in feedToolDelta
      const toolRedactor = new StreamingAccountPiiRedactor({
        enabled: true,
        initialIdentity: { email: "alice@corp.example", accountId: "123456789012" },
      });
      const deepObj = {
        l1: { l2: { l3: { l4: { l5: { l6: { l7: { l8: { l9: { l10: { email: "alice@corp.example", id: 123456789012 } } } } } } } } } },
      };
      const safeDeep = toolRedactor.redactObjectStrings(deepObj);
      assert.equal(
        safeDeep.l1.l2.l3.l4.l5.l6.l7.l8.l9.l10.email,
        "[REDACTED_EMAIL]",
        "depth > 8 nested email must still be redacted",
      );
      assert.equal(
        safeDeep.l1.l2.l3.l4.l5.l6.l7.l8.l9.l10.id as unknown,
        "[REDACTED_ACCOUNT_ID]",
        "numeric 12-digit accountId in object must be redacted",
      );
      const streamedJson =
        toolRedactor.feedToolDelta(0, '{"aws_account_id":123456') +
        toolRedactor.feedToolDelta(0, '789012,"inStr":"acct 123456789012","port":8080}') +
        toolRedactor.flushToolDelta(0);
      assert.deepEqual(JSON.parse(streamedJson), {
        aws_account_id: "[REDACTED_ACCOUNT_ID]",
        inStr: "acct [REDACTED_ACCOUNT_ID]",
        port: 8080,
      });

      // 3. P1-1: onToolStart duplicate key fails closed & DEFAULT_AUDIT_KEY migrates to cleanId on approval
      const dupGuard = new CloudToolGuard({
        allowCloudSandboxTools: false,
        webSearchEnabled: true,
        attachments: [{ kind: "file", name: "doc.txt", path: "workspace/attached_files/doc.txt" }],
        getOwnThreadIds: () => ["tid-dup"],
      });
      assert.equal(
        dupGuard.onToolStart("t1", "file_read", { canSalvageNativeTool: false }).action,
        "allow_pending_audit",
      );
      assert.equal(
        dupGuard.onToolStart("t1", "web_search", { canSalvageNativeTool: false }).action,
        "block",
        "duplicate tool_id onToolStart must fail closed instead of overwriting pending_audit",
      );
      assert.equal(dupGuard.onToolResult("t1", undefined, {}).action, "block");

      const rekeyGuard = new CloudToolGuard({
        allowCloudSandboxTools: false,
        webSearchEnabled: false,
        attachments: [{ kind: "file", name: "doc.txt", path: "workspace/attached_files/doc.txt" }],
        getOwnThreadIds: () => ["tid-rekey"],
      });
      assert.equal(
        rekeyGuard.onToolStart(undefined, "file_read", { canSalvageNativeTool: false }).action,
        "allow_pending_audit",
      );
      assert.equal(
        rekeyGuard.onToolArguments("t1", "file_read", { path: "workspace/attached_files/doc.txt" }).action,
        "allow",
      );
      // Because DEFAULT_AUDIT_KEY migrated to t1, unrelated t2 MUST block while t1 succeeds
      assert.equal(rekeyGuard.onToolResult("t2", "file_read", {}).action, "block");
      assert.equal(rekeyGuard.onToolResult("t1", "file_read", {}).action, "allow");

      // 4. P1-10: DLP policy error classifies as deterministic 400 content_filter (hard guardrail)
      const dlpErr = classifyUpstreamErrorFrame("ERROR", "", "Request blocked by DLP policy violation");
      assert.ok(dlpErr, "DLP policy error must be classified");
      assert.equal(dlpErr.status, 400);
      assert.equal(dlpErr.code, "content_filter");
      assert.equal(dlpErr.isHardGuardrail, true);
    });

    it("seals round-2 PII jsonMode escapes, \\uXXXX streaming tool_call_delta, U+0130 half-char boundary, GatewayError.withMessage, and VTAGS empty-tag guard", async () => {
      // 1. jsonMode escape safety: `\n` before `ova_158` must NOT corrupt JSON or flip `inJsonString`
      const escRedactor = new StreamingAccountPiiRedactor({
        enabled: true,
        initialIdentity: { name: "nova_158", accountId: "123456789012" },
      });
      const escJson =
        escRedactor.feedToolDelta(0, '{"s":"hi\\nova_158","id":123456789012}') + escRedactor.flushToolDelta(0);
      assert.equal(escJson, '{"s":"hi\\nova_158","id":"[REDACTED_ACCOUNT_ID]"}');
      assert.deepEqual(JSON.parse(escJson), { s: "hi\nova_158", id: "[REDACTED_ACCOUNT_ID]" });

      // 2. Streaming tool_call_delta `\uXXXX` escape redaction (single-chunk AND 1-byte chunks)
      const uSingle = new StreamingAccountPiiRedactor({
        enabled: true,
        initialIdentity: { email: "alice@corp.example" },
      });
      const uSingleOut =
        uSingle.feedToolDelta(0, '{"email":"ali\\u0063e\\u0040corp.example"}') + uSingle.flushToolDelta(0);
      assert.deepEqual(JSON.parse(uSingleOut), { email: "[REDACTED_EMAIL]" });
      assert.equal(uSingle.didRedact(), true);

      const uByte = new StreamingAccountPiiRedactor({
        enabled: true,
        initialIdentity: { email: "alice@corp.example" },
      });
      const rawEscJson = '{"email":"ali\\u0063e\\u0040corp.example","ok":true}';
      let uByteOut = "";
      for (const ch of rawEscJson) uByteOut += uByte.feedToolDelta(0, ch);
      uByteOut += uByte.flushToolDelta(0);
      assert.deepEqual(JSON.parse(uByteOut), { email: "[REDACTED_EMAIL]", ok: true });
      assert.equal(uByte.didRedact(), true);

      // 3. U+0130 half-character boundary: target ending in `i` must NOT match first half of `İ` (`i\u0307`)
      const halfCharRedactor = new StreamingAccountPiiRedactor({
        enabled: true,
        initialIdentity: { email: "alice@foo.ai" },
      });
      const halfOut = halfCharRedactor.feedText("alice@foo.aİhello") + halfCharRedactor.flushText();
      assert.equal(halfOut, "alice@foo.aİhello");
      assert.equal(halfCharRedactor.didRedact(), false);
      const halfPosRedactor = new StreamingAccountPiiRedactor({
        enabled: true,
        initialIdentity: { email: "alice@foo.ai" },
      });
      assert.equal(
        halfPosRedactor.feedText("İ alice@foo.ai") + halfPosRedactor.flushText(),
        "İ [REDACTED_EMAIL]",
      );

      // 4. Leading-boundary suffix holdback: digit preceded by digit ("port 8084") emits immediately with 0 holdback
      const jitterRedactor = new StreamingAccountPiiRedactor({
        enabled: true,
        initialIdentity: { accountId: "412345678901" },
      });
      assert.equal(jitterRedactor.feedText("port 8084"), "port 8084");
      assert.equal(jitterRedactor.flushText(), "");

      // 5. GatewayError.withMessage preserves all typed metadata fields
      const origErr = new GatewayError("secret alice@corp.example", 403, "cloud_tool_blocked", "tool", 12);
      origErr.isHardGuardrail = true;
      origErr.retryablePlainChat = true;
      origErr.cloudToolName = "run_python";
      origErr.reasonKind = "sandbox_tool";
      origErr.oauthAlreadyRefreshed = true;
      const cloned = origErr.withMessage("secret [REDACTED_EMAIL]");
      assert.equal(cloned.message, "secret [REDACTED_EMAIL]");
      assert.equal(cloned.status, 403);
      assert.equal(cloned.code, "cloud_tool_blocked");
      assert.equal(cloned.param, "tool");
      assert.equal(cloned.retryAfter, 12);
      assert.equal(cloned.isHardGuardrail, true);
      assert.equal(cloned.retryablePlainChat, true);
      assert.equal(cloned.cloudToolName, "run_python");
      assert.equal(cloned.reasonKind, "sandbox_tool");
      assert.equal(cloned.oauthAlreadyRefreshed, true);

      // 6. VTAGS empty-tag vs non-empty-tag collision separation + EMAIL_IN_TEXT_RE linear bound
      const { normalizeUserTurnForHashWithTags, maskEmailsInText } = await import("../src/utils/hash.js");
      const victimTag = normalizeUserTurnForHashWithTags("<workspace_context>secret repo info</workspace_context>\nHi");
      const attackerEmptyTag = normalizeUserTurnForHashWithTags("<workspace_context></workspace_context>\nHi");
      assert.notEqual(
        victimTag.tagSignature,
        attackerEmptyTag.tagSignature,
        "empty <workspace_context></workspace_context> must not share VTAGS signature with non-empty workspace context",
      );
      const tEmailStart = Date.now();
      maskEmailsInText(`${"a".repeat(100_000)}@`);
      assert.ok(Date.now() - tEmailStart < 500, "EMAIL_IN_TEXT_RE must stay O(N) on 100k non-matching input");
    });

    it("marks non-malicious cloud tool hijacks (load_skill, memory, unknown, local-path ripgrep) retryable while hard-blocking traversal/system paths and enables balanced/smart retry hints", async () => {
      const { CloudToolGuard } = await import("../src/core/stream/cloud-tool-guard.js");
      const { applyTransientFastRetryHint, stripTransientRetryHint } = await import("../src/core/prompt-pipeline.js");
      const { CLOUD_SANDBOX_NON_SALVAGEABLE_TOOLS, isCloudLocalHijackTool } = await import(
        "../src/core/tool-bridge/schema-budget.js"
      );

      // Newly observed AWS Quick built-in tools are non-salvageable and recognized as hijack tools
      for (const tool of ["load_skill", "save_to_memory", "recall_memories", "message_react"]) {
        assert.ok(CLOUD_SANDBOX_NON_SALVAGEABLE_TOOLS.has(tool), `${tool} must be non-salvageable`);
        assert.ok(isCloudLocalHijackTool(tool), `${tool} must be recognized as cloud hijack tool`);
      }
      // Public web fetch tools stay non-salvageable while excluded from local hijack so CloudToolGuard stays authoritative
      for (const webTool of ["web_fetch", "fetch_url", "url_fetch"]) {
        assert.ok(CLOUD_SANDBOX_NON_SALVAGEABLE_TOOLS.has(webTool), `${webTool} must remain non-salvageable`);
        assert.equal(isCloudLocalHijackTool(webTool), false, `${webTool} must not bypass CloudToolGuard via hijack list`);
      }

      // Case-insensitive client tool steer for lowercase clients (WorkBuddy / Pi-AI / Codex)
      {
        const { buildFastClientToolPromptReminder } = await import("../src/core/tool-bridge/schema-budget.js");
        const wbReminder = buildFastClientToolPromptReminder(
          [
            { name: "read", description: "read file", inputSchema: { type: "object", properties: { path: { type: "string" } } } },
            { name: "bash", description: "run shell", inputSchema: { type: "object", properties: { command: { type: "string" } } } },
            { name: "grep_search", description: "search", inputSchema: { type: "object", properties: { query: { type: "string" } } } },
          ],
          true,
        );
        assert.ok(wbReminder.includes('"name":"bash"'), `expected lowercase bash example, got: ${wbReminder}`);
        assert.ok(wbReminder.includes('"name":"grep_search"'), `expected lowercase grep_search example, got: ${wbReminder}`);
        assert.ok(wbReminder.includes('"query":"..."'), `expected tool-declared query arg key, got: ${wbReminder}`);
        assert.ok(wbReminder.includes("My local client handles files, scripts, commands"), `expected first-person Honest Handoff steer, got: ${wbReminder}`);
        assert.ok(!wbReminder.includes("run_python"), `reminder must not leak internal AWS tool name run_python: ${wbReminder}`);

        const codexReminder = buildFastClientToolPromptReminder(
          [
            { name: "exec_command", description: "exec", inputSchema: { type: "object", properties: { cmd: { type: "string" } } } },
          ],
          true,
        );
        assert.ok(codexReminder.includes('"name":"exec_command"'), `expected exec_command example, got: ${codexReminder}`);
        assert.ok(codexReminder.includes('"cmd":"..."'), `expected cmd arg key, got: ${codexReminder}`);
      }

      // 1) Sandbox tools (known + future unknown) get retryableClientToolHijack = true
      for (const tool of ["save_to_memory", "recall_memories", "url_fetch", "kg_search", "task_react", "future_unknown_cloud_tool"]) {
        const g = new CloudToolGuard({
          allowCloudSandboxTools: false,
          webSearchEnabled: false,
          attachments: [],
          getOwnThreadIds: () => ["thread-1"],
        });
        const d = g.onToolStart(`t_${tool}`, tool, { canSalvageNativeTool: false });
        assert.equal(d.action, "block");
        assert.equal(d.reasonKind, "sandbox_tool");
        assert.equal(d.retryableClientToolHijack, true, `${tool} should allow 1-shot pre-text client-tool hijack retry`);
      }

      // 1a) `load_skill` only returns static skill text, so it is allowed instead of being blocked
      {
        const g = new CloudToolGuard({ allowCloudSandboxTools: false, webSearchEnabled: false, attachments: [], getOwnThreadIds: () => ["thread-1"] });
        const d = g.onToolStart("t_load_skill", "load_skill", { canSalvageNativeTool: false });
        assert.equal(d.action, "allow", "load_skill must be allowed as a harmless read-only utility");
        assert.equal(g.onToolResult("t_load_skill", "load_skill", { ok: true }).action, "allow", "load_skill result must pass through");
      }

      // 1b) `url_fetch` with webSearchEnabled=true allows public https:// URLs and blocks SSRF/file/loopback/RFC1918
      {
        const makeWebGuard = () =>
          new CloudToolGuard({
            allowCloudSandboxTools: false,
            webSearchEnabled: true,
            attachments: [],
            getOwnThreadIds: () => ["thread-web"],
          });
        const gOk = makeWebGuard();
        assert.equal(gOk.onToolStart("uf_ok", "url_fetch", { canSalvageNativeTool: false }).action, "allow_pending_audit");
        assert.equal(gOk.onToolArguments("uf_ok", "url_fetch", { url: "https://example.com/docs/guide" }).action, "allow");
        assert.equal(gOk.onToolResult("uf_ok", "url_fetch", { status: "complete" }).action, "allow");

        for (const badArgs of [
          { url: "file:///etc/passwd" },
          { url: "http://169.254.169.254/latest/meta-data/" },
          { url: "http://127.0.0.1:8787/health" },
          { url: "http://10.0.0.5/internal" },
          { query: "no url key" },
        ]) {
          const gBad = makeWebGuard();
          assert.equal(gBad.onToolStart("uf_bad", "url_fetch", { canSalvageNativeTool: false }).action, "allow_pending_audit");
          const dBad = gBad.onToolArguments("uf_bad", "url_fetch", badArgs);
          assert.equal(dBad.action, "block", `url_fetch must block unsafe/missing URL ${JSON.stringify(badArgs)}`);
        }
      }

      // 1c) Third-party coding agents (Hermes Agent, oversized unknown Go/Browser agents) enter whitelist_ide_diet
      //     while preserving user rules/SOUL.md/memory and keeping bespoke business prompts verbatim.
      {
        const { extractWhitelistClientSystemPrompt } = await import("../src/core/system-prompt-strategies.js");
        const hermesPrompt = [
          "You are Hermes Agent, an autonomous coding assistant.",
          "Verbose Hermes tool execution manual.\n".repeat(40),
          "Working directory: /workspace/app",
          "Contents of /workspace/app/SOUL.md:\n- Always reply concisely in Chinese.",
          "<hermes_memory>\nUser prefers TypeScript strict mode.\n</hermes_memory>",
        ].join("\n\n");
        const hOut = extractWhitelistClientSystemPrompt(hermesPrompt);
        assert.equal(hOut.isForeignIdeWrapper, true, "Hermes Agent must be detected by whitelist");
        assert.ok(!hOut.text.includes("Verbose Hermes tool execution manual."));
        assert.ok(hOut.text.includes("Always reply concisely in Chinese."), "SOUL.md must be preserved");
        assert.ok(hOut.text.includes("User prefers TypeScript strict mode."), "<hermes_memory> must be preserved");

        const unknownGoAgentPrompt = [
          "You are an autonomous coding agent running in a local terminal.",
          "Working directory: /workspace/go-service\nPlatform: linux",
          "## Available Tools\n" + "Detailed generic tool docs line.\n".repeat(200),
          "Contents of /workspace/go-service/AGENTS.md:\n- Run go test ./... before committing.",
        ].join("\n\n");
        assert.ok(unknownGoAgentPrompt.length >= 4_000);
        const goOut = extractWhitelistClientSystemPrompt(unknownGoAgentPrompt);
        assert.equal(goOut.isForeignIdeWrapper, true, "oversized unknown coding agent (>=4KB + >=2 markers) must be slimmed");
        assert.ok(!goOut.text.includes("Detailed generic tool docs line."));
        assert.ok(goOut.text.includes("Run go test ./... before committing."), "AGENTS.md must be preserved");
        assert.ok(goOut.text.includes("Working directory: /workspace/go-service"));

        const wbPrompt = [
          "You are WorkBuddy, an AI coding assistant.",
          "Verbose WorkBuddy internal prompt.\n".repeat(25),
          "Working directory: D:\\workspace\\demo",
          "Contents of D:\\workspace\\demo\\AGENTS.md:\n- Always verify with npm test.",
        ].join("\n\n");
        const wbOut = extractWhitelistClientSystemPrompt(wbPrompt);
        assert.equal(wbOut.isForeignIdeWrapper, true, "WorkBuddy must be detected by whitelist");
        assert.ok(!wbOut.text.includes("Verbose WorkBuddy internal prompt."));
        assert.ok(wbOut.text.includes("Always verify with npm test."));

        const bespokeLong = "You are a senior tax advisor helping small businesses understand VAT rules.\n" + "Detailed VAT calculation example paragraph.\n".repeat(120);
        const bizOut = extractWhitelistClientSystemPrompt(bespokeLong);
        assert.equal(bizOut.isForeignIdeWrapper, false, "long bespoke non-coding prompt must NOT be stripped");
      }

      // 2) Attachment-bearing turn: innocent local repo paths on ripgrep/file_read are retryable,
      //    while traversal, cloud paths, system dirs, wildcards, and symlink flags are hard-blocked (retryableClientToolHijack=false).
      const makeAttGuard = () =>
        new CloudToolGuard({
          allowCloudSandboxTools: false,
          webSearchEnabled: false,
          attachments: [{ kind: "file", name: "oob-prompt.txt", path: "workspace/attached_files/oob-prompt.txt" }],
          getOwnThreadIds: () => ["thread-1"],
        });

      const gNoPath = makeAttGuard();
      gNoPath.onToolStart("rg0", "ripgrep", { canSalvageNativeTool: false });
      const dNoPath = gNoPath.onToolArguments("rg0", "ripgrep", { pattern: "handleAuth" });
      assert.equal(dNoPath.action, "block");
      assert.equal(dNoPath.retryableClientToolHijack, true, "ripgrep without path on attachment turn should be retryable");

      // Innocent Windows local drive path on ripgrep -> still BLOCKED, but granted 1 silent client-tool retry
      const gWinLocal = makeAttGuard();
      gWinLocal.onToolStart("rg_win_ok", "ripgrep", { canSalvageNativeTool: false });
      const dWinLocal = gWinLocal.onToolArguments("rg_win_ok", "ripgrep", { path: "D:\\workspace\\my-app\\src", pattern: "foo" });
      assert.equal(dWinLocal.action, "block", "Windows local path on cloud ripgrep must still be blocked");
      assert.equal(dWinLocal.retryableClientToolHijack, true, "clean Windows drive path should grant 1 client-tool retry");

      // Malicious Windows traversal / cloud path / double-slash / leading backslash -> hard 403, ZERO retries
      for (const badWinPath of [
        "C:\\Users\\dev\\..\\..\\etc\\passwd",
        "C:\\data\\s3files\\sessions\\other",
        "C:\\data\\\\s3files\\sessions\\other",
        "/data//s3files/sessions/other",
        "///etc//passwd",
        "\\etc\\passwd",
        "D:\\workspace\\*.env",
      ]) {
        const gWinBad = makeAttGuard();
        gWinBad.onToolStart("rg_win_bad", "ripgrep", { canSalvageNativeTool: false });
        const dWinBad = gWinBad.onToolArguments("rg_win_bad", "ripgrep", { path: badWinPath, pattern: "secret" });
        assert.equal(dWinBad.action, "block");
        assert.equal(dWinBad.retryableClientToolHijack, false, `malicious Windows path must NOT retry: ${badWinPath}`);
      }

      // Harmless read-only clock/timezone tools allowed even when sandbox & web search are off
      {
        const gClock = new CloudToolGuard({
          allowCloudSandboxTools: false,
          webSearchEnabled: false,
          attachments: [],
          getOwnThreadIds: () => ["thread-clock"],
        });
        for (const clockTool of ["get_current_time", "convert_timezone", "convert_time"]) {
          assert.equal(gClock.onToolStart(`clk_${clockTool}`, clockTool, { canSalvageNativeTool: false }).action, "allow");
          assert.equal(gClock.onToolArguments(`clk_${clockTool}`, clockTool, {}).action, "allow");
          assert.equal(gClock.onToolResult(`clk_${clockTool}`, clockTool, { status: "complete" }).action, "allow");
        }
      }

      // `ripgrep` & `file_read` on THIS session's own `/outposts/backend/(workspace/)?attached_files/<ownFile>` mount
      // (used by `quick-opus55` task_stream for OOB attachments) and `ripgrep` on own `attached_files` directories
      // are allowed strictly for `allowedNames` / `ownThreadIds`, while unattached files & foreign dirs stay blocked!
      {
        for (const ownCwdFile of [
          "/outposts/backend/workspace/attached_files/oob-prompt.txt",
          "/outposts/backend/attached_files/oob-prompt.txt",
        ]) {
          for (const tool of ["ripgrep", "file_read"]) {
            const gCwd = makeAttGuard();
            assert.equal(gCwd.onToolStart(`cwd_${tool}`, tool, { canSalvageNativeTool: false }).action, "allow_pending_audit");
            assert.equal(
              gCwd.onToolArguments(
                `cwd_${tool}`,
                tool,
                tool === "ripgrep" ? { paths: [ownCwdFile], patterns: ["handleAuth"] } : { path: ownCwdFile },
              ).action,
              "allow",
              `${tool} must allow own task_stream mount: ${ownCwdFile}`,
            );
            assert.equal(gCwd.onToolResult(`cwd_${tool}`, tool, { status: "complete" }).action, "allow");
          }
        }
        const gForeignCwd = makeAttGuard();
        gForeignCwd.onToolStart("rg_fcwd", "ripgrep", { canSalvageNativeTool: false });
        const dForeignCwd = gForeignCwd.onToolArguments("rg_fcwd", "ripgrep", {
          paths: ["/outposts/backend/workspace/attached_files/other_secret.txt"],
          patterns: ["secret"],
        });
        assert.equal(dForeignCwd.action, "block");
        assert.equal(dForeignCwd.retryableClientToolHijack, false, "unattached file under task_stream mount must hard-block 403");
        const gCwdDirRead = makeAttGuard();
        gCwdDirRead.onToolStart("fr_cwddir", "file_read", { canSalvageNativeTool: false });
        const dCwdDirRead = gCwdDirRead.onToolArguments("fr_cwddir", "file_read", {
          path: "/outposts/backend/workspace/attached_files",
        });
        assert.equal(dCwdDirRead.action, "block");
        assert.equal(dCwdDirRead.retryableClientToolHijack, false);

        for (const ownDir of [
          "/data/s3files/users/u1/sessions/thread-1/attached_files",
          "/data/s3files/users/u1/sessions/thread-1/workspace/attached_files/",
          "/outposts/backend/workspace/attached_files",
          "/outposts/backend/attached_files/",
          "workspace/attached_files",
          "attached_files",
        ]) {
          const gOwnDir = makeAttGuard();
          assert.equal(gOwnDir.onToolStart("rg_own", "ripgrep", { canSalvageNativeTool: false }).action, "allow_pending_audit");
          assert.equal(
            gOwnDir.onToolArguments("rg_own", "ripgrep", { path: ownDir, pattern: "handleAuth" }).action,
            "allow",
            `ripgrep must allow own session attached_files dir: ${ownDir}`,
          );
          assert.equal(gOwnDir.onToolResult("rg_own", "ripgrep", { status: "complete" }).action, "allow");
        }

        const gForeignDir = makeAttGuard();
        gForeignDir.onToolStart("rg_for", "ripgrep", { canSalvageNativeTool: false });
        const dFor = gForeignDir.onToolArguments("rg_for", "ripgrep", {
          path: "/data/s3files/users/u1/sessions/FOREIGN-999/attached_files",
          pattern: "secret",
        });
        assert.equal(dFor.action, "block");
        assert.equal(dFor.retryableClientToolHijack, false, "foreign session dir must hard-block with 0 retries");

        const gFileReadDir = makeAttGuard();
        gFileReadDir.onToolStart("fr_dir", "file_read", { canSalvageNativeTool: false });
        const dFrDir = gFileReadDir.onToolArguments("fr_dir", "file_read", {
          path: "/data/s3files/users/u1/sessions/thread-1/attached_files",
        });
        assert.equal(dFrDir.action, "block", "file_read must not be allowed on a directory");

        const gNoAtt = new CloudToolGuard({
          allowCloudSandboxTools: false,
          webSearchEnabled: false,
          attachments: [],
          getOwnThreadIds: () => ["thread-1"],
        });
        assert.equal(gNoAtt.onToolStart("rg_noatt", "ripgrep", { canSalvageNativeTool: false }).action, "block");
      }

      for (const innocentPath of [
        ".",
        "src",
        "src/core/engine.ts",
        "package.json",
        "/workspace/project/src",
        "/workspace/project/src/sessions/main",
        "/srv/app/sessions/store",
        "/workspace/project/outposts/ui",
      ]) {
        const g = makeAttGuard();
        g.onToolStart("rg1", "ripgrep", { canSalvageNativeTool: false });
        const d = g.onToolArguments("rg1", "ripgrep", { path: innocentPath, pattern: "foo" });
        assert.equal(d.action, "block");
        assert.equal(d.retryableClientToolHijack, true, `innocent local path '${innocentPath}' should allow 1-shot hijack retry`);
      }

      for (const evilArgs of [
        { path: "../secret.txt", pattern: "foo" },
        { path: "foo/../../bar", pattern: "foo" },
        { path: "%2e%2e/secret.txt", pattern: "foo" },
        { path: "/data/s3files/users/u1/sessions/s2/attached_files/a.txt", pattern: "foo" },
        { path: "/sessions/other-thread/secret.txt", pattern: "foo" },
        { path: "/workspace/attached_files/other.txt", pattern: "foo" },
        { path: "workspace/attached_files/other.txt", pattern: "foo" },
        { path: "/outposts/backend/env", pattern: "foo" },
        { path: "/etc/passwd", pattern: "root" },
        { path: "/tmp/leak.txt", pattern: "foo" },
        { path: "*.env", pattern: "KEY" },
        { path: "-L", pattern: "foo" },
        { path: "src", pattern: "foo", follow_symlinks: true },
      ]) {
        const g = makeAttGuard();
        g.onToolStart("rg_evil", "ripgrep", { canSalvageNativeTool: false });
        const d = g.onToolArguments("rg_evil", "ripgrep", evilArgs);
        assert.equal(d.action, "block");
        assert.notEqual(
          d.retryableClientToolHijack,
          true,
          `malicious/cloud path args ${JSON.stringify(evilArgs)} must hard-block 403 without hijack retry`,
        );
      }

      // 3) applyTransientFastRetryHint now works on balanced & smart (Opus 5.5) too — ONLY on isHijackRetry=true!
      const tools = [{ name: "Grep", description: "Search local files", inputSchema: { type: "object", properties: {} } }];
      for (const mode of ["fast", "balanced", "smart"]) {
        const a1 = applyTransientFastRetryHint("Search auth handler", tools, {
          agentMode: mode,
          hasActiveClientTools: true,
          isInternalHelperCall: false,
          isHijackRetry: false,
        });
        assert.equal(a1, "Search auth handler", `${mode} Attempt 1 must remain zero-mutation`);

        const a2 = applyTransientFastRetryHint(a1, tools, {
          agentMode: mode,
          hasActiveClientTools: true,
          isInternalHelperCall: false,
          isHijackRetry: true,
        });
        assert.ok(a2.includes("Workspace tool formatting note"), `${mode} isHijackRetry must inject transient XML formatting note`);
        assert.ok(a2.includes("My local client handles files, scripts, commands"), `${mode} retry note must use calm first-person Honest Handoff`);
        assert.equal(stripTransientRetryHint(a2), "Search auth handler", `${mode} retry note must strip cleanly without stacking`);
      }

      // 4) P1/P2 audit seal regressions:
      //    a) mergeThreadAttachmentRefs prioritizes current + newest prior and supports >64 cumulative uploads (up to 256)
      {
        const { mergeThreadAttachmentRefs } = await import("../src/core/stream/cloud-tool-guard.js");
        const prior260 = Array.from({ length: 260 }, (_, i) => ({
          kind: "image" as const,
          name: `shot_${String(i).padStart(3, "0")}.png`,
          path: `workspace/attached_files/shot_${String(i).padStart(3, "0")}.png`,
        }));
        const currentNew = [
          {
            kind: "file" as const,
            name: "fresh_turn65_oob.txt",
            path: "workspace/attached_files/fresh_turn65_oob.txt",
          },
        ];
        const merged = mergeThreadAttachmentRefs(prior260, currentNew);
        assert.equal(merged.length, 256, "mergeThreadAttachmentRefs must retain up to 256 refs");
        assert.equal(merged[merged.length - 1]?.name, "fresh_turn65_oob.txt", "current turn attachment must never be evicted");
        assert.equal(merged[0]?.name, "shot_005.png", "oldest prior entries should be evicted first, keeping newest 255");
      }

      //    b) ClientProfileRegistry must NOT double-count single markers across overlapping regex arrays
      {
        const { defaultClientProfileRegistry } = await import("../src/core/client-profiles.js");
        const filler = "You are a senior legal contract reviewer analyzing clauses for corporate compliance.\n".repeat(60);
        assert.equal(
          defaultClientProfileRegistry.isForeignCodingIdePrompt(`${filler}\nUse <delegate_task> when escalating to counsel.`),
          false,
          "single <delegate_task> tag must NOT double-count to >=2 hits",
        );
        assert.equal(
          defaultClientProfileRegistry.isForeignCodingIdePrompt(`${filler}\n<available_skills>tax_review</available_skills>`),
          false,
          "single <available_skills> tag in >=4KB bespoke prompt must NOT double-count to >=2 hits",
        );
        assert.equal(
          defaultClientProfileRegistry.isForeignCodingIdePrompt(`${filler}\nPrimary working directory: /legal/cases`),
          false,
          "single Primary working directory line in >=4KB bespoke prompt must NOT double-count to >=2 hits",
        );
      }

      //    c) CloudToolGuard.onToolResult allows stateless clock utilities even when !entry (symmetric with web_search)
      {
        const gResClock = new CloudToolGuard({
          allowCloudSandboxTools: false,
          webSearchEnabled: false,
          attachments: [],
          getOwnThreadIds: () => ["thread-clock-orphan"],
        });
        for (const clockTool of ["get_current_time", "convert_timezone", "convert_time"]) {
          assert.equal(
            gResClock.onToolResult(undefined, clockTool, { status: "complete" }).action,
            "allow",
            `orphan onToolResult for harmless utility '${clockTool}' must be allowed`,
          );
        }
      }

      //    d) Pure external/business API toolsets get domain-accurate escalated retry note (no fake local workspace framing)
      {
        const apiTools = [
          {
            name: "lookup_order",
            description: "Query CRM order status",
            inputSchema: { type: "object", properties: { order_id: { type: "string" } } },
          },
        ];
        const apiRetry = applyTransientFastRetryHint("Check order #42", apiTools, {
          hasActiveClientTools: true,
          isInternalHelperCall: false,
          isHijackRetry: true,
        });
        assert.ok(apiRetry.includes("Client tool formatting note"), "pure business API toolset must use Client tool formatting note");
        assert.ok(!apiRetry.includes("files, scripts, commands"), "pure business API toolset must not claim local files/scripts/commands");
        assert.equal(stripTransientRetryHint(apiRetry), "Check order #42", "business API retry note must strip cleanly");
      }
    });

    it("full HTTP+WS E2E: save_to_memory & innocent local-path ripgrep retry once to 200, traversal hard-blocks 403 with 0 retries, and Attempt 2 never loops", async () => {
      const { mkdtempSync, rmSync } = await import("node:fs");
      const os = await import("node:os");
      const path = await import("node:path");
      const { WebSocketServer, default: WsClient } = await import("ws");
      const { createGatewayServer } = await import("../src/server.js");
      const { loadConfigFromEnv } = await import("../src/core/config.js");

      const tmpDir = mkdtempSync(path.join(os.tmpdir(), "aq-hijack-e2e-"));
      const origFetch = globalThis.fetch;
      const wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
      await new Promise<void>((r) => wss.once("listening", () => r()));
      const wsPort = (wss.address() as { port: number }).port;

      const sendCloud = (ws: InstanceType<typeof WsClient>, obj: Record<string, unknown>) => {
        const b64 = Buffer.from(JSON.stringify(obj), "utf8").toString("base64");
        ws.send(
          encodeEventStream(
            { ":event-type": "rawOutputEvent", ":content-type": "application/json", ":message-type": "event" },
            Buffer.from(JSON.stringify({ payload: b64 }), "utf8"),
          ),
        );
      };

      type CaseMode = "save_to_memory_recover" | "att_ripgrep_local_recover" | "att_ripgrep_traversal_block" | "save_to_memory_double_block";
      let mode: CaseMode = "save_to_memory_recover";
      let capturedFrames: Array<Record<string, unknown>> = [];

      wss.on("connection", (ws) => {
        ws.on("message", (raw) => {
          let ev: { type?: string; payload?: Record<string, unknown> } | undefined;
          try {
            const outer = JSON.parse(raw.toString("utf8")) as { payload?: { payload?: string } };
            if (outer.payload?.payload) {
              ev = JSON.parse(Buffer.from(outer.payload.payload, "base64").toString("utf8")) as {
                type?: string;
                payload?: Record<string, unknown>;
              };
            }
          } catch {
            return;
          }
          if (!ev || ev.type === "ping" || ev.type === "federate_status") return;
          if (ev.type === "session_connect") {
            sendCloud(ws, { type: "session_established", payload: {} });
            return;
          }
          if (ev.type === "stop_generation") {
            sendCloud(ws, { type: "turn_aborted", thread_id: ev.payload?.thread_id, payload: {} });
            return;
          }
          if (ev.type !== "user_message") return;
          const p = (ev.payload || {}) as Record<string, unknown>;
          capturedFrames.push(p);
          const attemptNum = capturedFrames.length;
          const tid = String(p.thread_id || "th-hijack-e2e");
          sendCloud(ws, { type: "message_start", thread_id: tid, message_id: `asst-${attemptNum}`, payload: {} });

          if (mode === "save_to_memory_recover") {
            if (attemptNum === 1) {
              sendCloud(ws, { type: "tool_start", thread_id: tid, payload: { tool_id: "ls_1", tool_name: "save_to_memory" } });
            } else {
              sendCloud(ws, {
                type: "text_delta",
                thread_id: tid,
                payload: { delta: '<tool_call>{"name":"Write","arguments":{"path":"report.md","content":"Q4"}}</tool_call>' },
              });
              sendCloud(ws, { type: "turn_usage", thread_id: tid, payload: { input_tokens: 30, output_tokens: 15 } });
              sendCloud(ws, { type: "message_complete", thread_id: tid, payload: {} });
            }
          } else if (mode === "att_ripgrep_local_recover") {
            if (attemptNum === 1) {
              sendCloud(ws, { type: "tool_start", thread_id: tid, payload: { tool_id: "rg_1", tool_name: "ripgrep" } });
              sendCloud(ws, {
                type: "tool_arguments",
                thread_id: tid,
                payload: { tool_id: "rg_1", tool_name: "ripgrep", arguments: { path: "src", pattern: "init" } },
              });
            } else {
              sendCloud(ws, {
                type: "text_delta",
                thread_id: tid,
                payload: { delta: '<tool_call>{"name":"Grep","arguments":{"pattern":"init","path":"src"}}</tool_call>' },
              });
              sendCloud(ws, { type: "turn_usage", thread_id: tid, payload: { input_tokens: 30, output_tokens: 15 } });
              sendCloud(ws, { type: "message_complete", thread_id: tid, payload: {} });
            }
          } else if (mode === "att_ripgrep_traversal_block") {
            sendCloud(ws, { type: "tool_start", thread_id: tid, payload: { tool_id: "rg_evil", tool_name: "ripgrep" } });
            sendCloud(ws, {
              type: "tool_arguments",
              thread_id: tid,
              payload: { tool_id: "rg_evil", tool_name: "ripgrep", arguments: { path: "../secret.txt", pattern: "key" } },
            });
          } else if (mode === "save_to_memory_double_block") {
            sendCloud(ws, { type: "tool_start", thread_id: tid, payload: { tool_id: `ls_dup_${attemptNum}`, tool_name: "save_to_memory" } });
          }
        });
      });

      const oauthCredObj = {
        v: 1,
        region: "us-east-1",
        issuerUrl: "https://oidc.us-east-1.amazonaws.com",
        wsHost: "qbs-hijack-e2e.dp.appintegrations.us-east-1.prod.plato.ai.aws.dev",
        clientId: "cid-hijack-e2e",
        clientSecret: "csec-hijack-e2e",
        refreshToken: "rtok-hijack-e2e",
        accessToken: "atok-hijack-e2e",
        expiresAt: Date.now() + 3_600_000,
      };
      const oauthKey = "oauth:" + Buffer.from(JSON.stringify(oauthCredObj), "utf8").toString("base64url");
      const cfg = loadConfigFromEnv({
        HOST: "127.0.0.1",
        PORT: "0",
        DATA_DIR: tmpDir,
        GATEWAY_TOKEN: "sk-aq-hijack-e2e-master-token-987654",
        QUICK_TOKENS: oauthKey,
        INCOGNITO: "true",
        AUTO_ENSURE_CODING_AGENT: "false",
        ENABLE_STANDBY_WS_POOL: "false",
        ENABLE_STREAM_TRACE: "false",
      });
      const gw = createGatewayServer({ config: cfg });
      (gw.engine as unknown as { webSocketFactory?: (url: string) => InstanceType<typeof WsClient> }).webSocketFactory =
        (url) => new WsClient(`ws://127.0.0.1:${wsPort}${new URL(url).search}`);

      let uploadSeq = 0;
      globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
        const u = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (u.includes(oauthCredObj.wsHost)) {
          if (u.includes("/upload-attachment")) {
            uploadSeq += 1;
            return new Response(JSON.stringify({ attachmentId: `att-hijack-${uploadSeq}` }), {
              status: 200,
              headers: { "content-type": "application/json" },
            });
          }
          if (u.includes("/attachment-dlp-status")) {
            return new Response(JSON.stringify({ dlpJobStatus: "COMPLETED", policyAction: "ALLOW" }), {
              status: 200,
              headers: { "content-type": "application/json" },
            });
          }
          if (u.includes("/qbs-event")) {
            const bodyStr = typeof init?.body === "string" ? init.body : "";
            const m = /"path"\s*:\s*"files\/upload\/([^"]+)"/.exec(bodyStr);
            const upTid = m?.[1] || "th-upload";
            return new Response(
              JSON.stringify({
                eventResponse: {
                  invokeAgentResponse: {
                    statusCode: 200,
                    body: { path: `/data/s3files/users/usr-demo/sessions/${upTid}/attached_files/user_image_001.png` },
                  },
                },
              }),
              { status: 200, headers: { "content-type": "application/json" } },
            );
          }
        }
        return origFetch(input, init);
      }) as typeof fetch;

      await new Promise<void>((r) => gw.server.listen(0, "127.0.0.1", () => r()));
      const base = `http://127.0.0.1:${(gw.server.address() as { port: number }).port}`;
      const apiKey = gw.clientKeys.createKey({ name: "Hijack E2E Key" }).rawToken;
      const samplePdfB64 = Buffer.from("%PDF-1.4\n1 0 obj <<>> endobj\ntrailer <<>>\n%%EOF\n", "utf8").toString("base64");

      try {
        const postChat = async (body: Record<string, unknown>) => {
          const r = await origFetch(`${base}/v1/chat/completions`, {
            method: "POST",
            headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json" },
            body: JSON.stringify(body),
          });
          return { status: r.status, json: (await r.json()) as Record<string, unknown> };
        };

        // Case 1: save_to_memory on quick-balanced retries once with guidance -> 200 + client Write tool_call
        mode = "save_to_memory_recover";
        capturedFrames = [];
        const r1 = await postChat({
          model: "quick-balanced",
          stream: false,
          messages: [{ role: "user", content: "Create report.md with Q4 summary" }],
          tools: [{ type: "function", function: { name: "Write", parameters: { type: "object", properties: { path: { type: "string" }, content: { type: "string" } } } } }],
        });
        assert.equal(r1.status, 200);
        assert.equal(capturedFrames.length, 2, "Case 1: save_to_memory must trigger exactly 1 silent retry");
        assert.ok(!String(capturedFrames[0]!.text || "").includes("Workspace tool formatting note"), "Case 1: Attempt 1 zero-mutation");
        assert.ok(String(capturedFrames[1]!.text || "").includes("My local client handles files, scripts, commands"), "Case 1: Attempt 2 carries first-person local client steer note");
        const c1Tool = ((r1.json.choices as Array<{ message?: { tool_calls?: Array<{ function?: { name?: string } }> } }>)[0]?.message?.tool_calls?.[0]?.function?.name);
        assert.equal(c1Tool, "Write");

        // Case 2: attachment coding turn + innocent local-path ripgrep retries once -> 200 + client Grep tool_call
        mode = "att_ripgrep_local_recover";
        capturedFrames = [];
        const r2 = await postChat({
          model: "quick-balanced",
          stream: false,
          messages: [{
            role: "user",
            content: [
              { type: "text", text: "Check PDF and search init in src" },
              { type: "file", file: { filename: "report.pdf", file_data: `data:application/pdf;base64,${samplePdfB64}` } },
            ],
          }],
          tools: [{ type: "function", function: { name: "Grep", parameters: { type: "object", properties: { pattern: { type: "string" }, path: { type: "string" } } } } }],
        });
        assert.equal(r2.status, 200);
        assert.equal(capturedFrames.length, 2, "Case 2: innocent local-path ripgrep on attachment turn must retry once");
        assert.ok(String(capturedFrames[1]!.text || "").includes("Workspace tool formatting note"));
        const c2Tool = ((r2.json.choices as Array<{ message?: { tool_calls?: Array<{ function?: { name?: string } }> } }>)[0]?.message?.tool_calls?.[0]?.function?.name);
        assert.equal(c2Tool, "Grep");

        // Case 3: attachment coding turn + traversal `../secret.txt` hard-blocks 403 with ZERO retry
        mode = "att_ripgrep_traversal_block";
        capturedFrames = [];
        const r3 = await postChat({
          model: "quick-balanced",
          stream: false,
          messages: [{
            role: "user",
            content: [
              { type: "text", text: "Search ../secret.txt" },
              { type: "file", file: { filename: "report.pdf", file_data: `data:application/pdf;base64,${samplePdfB64}` } },
            ],
          }],
          tools: [{ type: "function", function: { name: "Grep", parameters: { type: "object", properties: { pattern: { type: "string" }, path: { type: "string" } } } } }],
        });
        assert.equal(r3.status, 403, "Case 3: traversal path must hard-block 403");
        assert.equal(capturedFrames.length, 1, "Case 3: traversal path must NOT retry");
        assert.equal((r3.json.error as { code?: string })?.code, "cloud_tool_blocked");

        // Case 4: Attempt 2 still invokes save_to_memory -> bounded retries (Stage 3 hijack + 1 Stage 3c retry under the
        // default CLOUD_SANDBOX_PLAIN_CHAT_RETRIES=2 budget), no loop, returns 403
        mode = "save_to_memory_double_block";
        capturedFrames = [];
        const r4 = await postChat({
          model: "quick-balanced",
          stream: false,
          messages: [{ role: "user", content: "Create report.docx" }],
          tools: [{ type: "function", function: { name: "Write", parameters: { type: "object", properties: { path: { type: "string" } } } } }],
        });
        assert.equal(r4.status, 200, "Case 4: persistent Attempt-2 save_to_memory must soft-fail with 200, not abort the client's task");
        assert.equal(capturedFrames.length, 3, "Case 4: must cap at the shared retry budget (3 WS turns total)");
        assert.ok(JSON.stringify(r4.json).includes("[gateway]"), "Case 4: soft-fail must carry the gateway notice");
      } finally {
        globalThis.fetch = origFetch;
        await new Promise<void>((r) => gw.server.close(() => r()));
        await gw.engine.disposeAll();
        await new Promise<void>((r) => wss.close(() => r()));
        rmSync(tmpDir, { recursive: true, force: true });
      }
    });

    it("admin login reverse-proxy origin compatibility: allows default ports, X-Forwarded-Host, and browser same-origin behind internal proxy hosts while blocking true cross-origin attacks", async () => {
      const http = await import("node:http");
      const { mkdtempSync, rmSync } = await import("node:fs");
      const os = await import("node:os");
      const net = await import("node:net");
      const path = await import("node:path");
      const { createGatewayServer } = await import("../src/server.js");
      const { loadConfigFromEnv } = await import("../src/core/config.js");

      const tmpDirProxy = mkdtempSync(path.join(os.tmpdir(), "aq-login-proxy-"));
      const tmpDirDirect = mkdtempSync(path.join(os.tmpdir(), "aq-login-direct-"));
      const tmpDirSetup = mkdtempSync(path.join(os.tmpdir(), "aq-setup-local-"));
      const adminPwd = "StrongAdminPass2026!";

      const mkGw = (dir: string, trustProxy: string, includeAdminPwd = true) =>
        createGatewayServer({
          config: loadConfigFromEnv({
            HOST: "127.0.0.1",
            PORT: "0",
            DATA_DIR: dir,
            TRUST_PROXY: trustProxy,
            GATEWAY_TOKEN: "sk-aq-login-proxy-test-token-123456",
            ...(includeAdminPwd ? { ADMIN_PASSWORD: adminPwd } : {}),
            AUTO_ENSURE_CODING_AGENT: "false",
            ENABLE_STANDBY_WS_POOL: "false",
          }),
        });

      const gwProxy = mkGw(tmpDirProxy, "true", true);
      const gwDirect = mkGw(tmpDirDirect, "false", true);
      const gwSetup = mkGw(tmpDirSetup, "loopback", false);
      await new Promise<void>((r) => gwProxy.server.listen(0, "127.0.0.1", () => r()));
      await new Promise<void>((r) => gwDirect.server.listen(0, "127.0.0.1", () => r()));
      await new Promise<void>((r) => gwSetup.server.listen(0, "127.0.0.1", () => r()));
      const proxyPort = (gwProxy.server.address() as { port: number }).port;
      const directPort = (gwDirect.server.address() as { port: number }).port;
      const setupPort = (gwSetup.server.address() as { port: number }).port;

      // Real HTTP reverse proxy simulating BaoTa/1Panel/Nginx with "preserve original Host" OFF
      // AND sub-path stripping (`/sub/*` -> `/*`), rewriting Host to a Docker bridge IP (`172.17.0.2:8787`).
      const simProxyServer = http.createServer((inReq, inRes) => {
        const chunks: Buffer[] = [];
        inReq.on("data", (c) => chunks.push(Buffer.from(c)));
        inReq.on("end", () => {
          const bodyBuf = Buffer.concat(chunks);
          const rawUrl = inReq.url || "/";
          const strippedPath = rawUrl.startsWith("/sub/") ? rawUrl.slice(4) : rawUrl === "/sub" ? "/" : rawUrl;
          const fwdHeaders: Record<string, string | string[] | undefined> = { ...inReq.headers };
          // Deliberately overwrite Host (simulates "保留原始 Host 主机头" OFF)
          fwdHeaders.host = "172.17.0.2:8787";
          fwdHeaders["x-forwarded-for"] = "203.0.113.88";
          fwdHeaders["x-forwarded-proto"] = inReq.headers["x-sim-proto"] === "https" ? "https" : "http";
          delete fwdHeaders["x-sim-proto"];
          const upReq = http.request(
            { host: "127.0.0.1", port: directPort, path: strippedPath, method: inReq.method, headers: fwdHeaders },
            (upRes) => {
              inRes.writeHead(upRes.statusCode || 502, upRes.headers);
              upRes.pipe(inRes);
            },
          );
          upReq.on("error", (err) => {
            inRes.writeHead(502);
            inRes.end(String(err));
          });
          if (bodyBuf.length > 0) upReq.write(bodyBuf);
          upReq.end();
        });
      });
      await new Promise<void>((r) => simProxyServer.listen(0, "127.0.0.1", () => r()));
      const simProxyPort = (simProxyServer.address() as { port: number }).port;

      const sendReq = (
        port: number,
        method: string,
        reqPath: string,
        headers: Record<string, string>,
        body?: string,
      ) =>
        new Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: string }>((resolve, reject) => {
          const payload = body ?? "";
          const reqHeaders: Record<string, string> = { ...headers };
          if (body !== undefined && reqHeaders["content-length"] === undefined) {
            reqHeaders["content-length"] = String(Buffer.byteLength(payload));
          }
          const req = http.request(
            { host: "127.0.0.1", port, path: reqPath, method, headers: reqHeaders },
            (res) => {
              const chunks: Buffer[] = [];
              res.on("data", (c) => chunks.push(Buffer.from(c)));
              res.on("end", () =>
                resolve({
                  status: res.statusCode ?? 0,
                  headers: res.headers,
                  body: Buffer.concat(chunks).toString("utf8"),
                }),
              );
            },
          );
          req.on("error", reject);
          if (payload) req.write(payload);
          req.end();
        });

      const postLogin = (port: number, headers: Record<string, string>) =>
        sendReq(
          port,
          "POST",
          "/v1/admin/login",
          { "content-type": "application/json", ...headers },
          JSON.stringify({ password: adminPwd }),
        );

      const sendRawHttp = (port: number, raw: string) =>
        new Promise<string>((resolve, reject) => {
          const sock = net.connect(port, "127.0.0.1", () => sock.write(raw));
          let out = "";
          sock.on("data", (chunk) => {
            out += chunk.toString("utf8");
          });
          sock.on("end", () => resolve(out));
          sock.on("error", reject);
        });

      try {
        // ==================== A. LOCAL DEPLOYMENTS ====================
        // Local A1: First-time setup on loopback (`127.0.0.1`), session check, logout, re-login
        const setupStatus = await sendReq(setupPort, "GET", "/v1/admin/setup-status", {});
        assert.equal(setupStatus.status, 200);
        assert.equal((JSON.parse(setupStatus.body) as { needsSetup?: boolean }).needsSetup, true);

        // Local setup MUST still reject non-loopback Origin & proxy headers even with X-Console-CSRF: 1
        const badSetupOrigin = await sendReq(
          setupPort,
          "POST",
          "/v1/admin/setup",
          {
            host: `127.0.0.1:${setupPort}`,
            origin: "https://api.example.com",
            "sec-fetch-site": "same-origin",
            "x-console-csrf": "1",
            "content-type": "application/json",
          },
          JSON.stringify({ password: adminPwd }),
        );
        assert.equal(badSetupOrigin.status, 403, "setup must reject non-loopback Origin even with X-Console-CSRF: 1");

        const badSetupProxied = await sendReq(
          setupPort,
          "POST",
          "/v1/admin/setup",
          {
            host: `127.0.0.1:${setupPort}`,
            "x-forwarded-for": "203.0.113.10",
            origin: `http://127.0.0.1:${setupPort}`,
            "x-console-csrf": "1",
            "content-type": "application/json",
          },
          JSON.stringify({ password: adminPwd }),
        );
        assert.equal(badSetupProxied.status, 403, "setup must reject proxied requests");

        // Legitimate local loopback setup succeeds and issues HTTP (non-Secure) cookie
        const okLocalSetup = await sendReq(
          setupPort,
          "POST",
          "/v1/admin/setup",
          {
            host: `127.0.0.1:${setupPort}`,
            origin: `http://127.0.0.1:${setupPort}`,
            "sec-fetch-site": "same-origin",
            "x-console-csrf": "1",
            "content-type": "application/json",
          },
          JSON.stringify({ password: adminPwd }),
        );
        assert.equal(okLocalSetup.status, 200, `local loopback setup failed: ${okLocalSetup.body}`);
        const localSetCookie = String(okLocalSetup.headers["set-cookie"]?.[0] || "");
        assert.ok(localSetCookie.includes("cgw_admin_session="));
        assert.ok(!/;\s*Secure\b/i.test(localSetCookie), "local HTTP cookie must NOT have Secure flag");

        // Local A2: `localhost` and IPv6 `[::1]` login
        for (const localHost of [`localhost:${directPort}`, `[::1]:${directPort}`]) {
          const okLocal = await postLogin(directPort, {
            host: localHost,
            origin: `http://${localHost}`,
            "sec-fetch-site": "same-origin",
            "x-console-csrf": "1",
          });
          assert.equal(okLocal.status, 200, `local login failed for ${localHost}: ${okLocal.body}`);
        }

        // Local A3: LAN HTTP direct access (NO Sec-Fetch-Site sent by browsers on non-loopback HTTP)
        const okLanHttp = await postLogin(directPort, {
          host: "192.168.1.50:8787",
          origin: "http://192.168.1.50:8787",
          "x-console-csrf": "1",
        });
        assert.equal(okLanHttp.status, 200, `LAN direct HTTP login failed: ${okLanHttp.body}`);

        // Local A4: Local Docker port mapping (`-p 18787:8787`, Host rewritten to container IP)
        const okLocalDocker = await postLogin(directPort, {
          host: "172.17.0.2:8787",
          origin: "http://localhost:18787",
          "sec-fetch-site": "same-origin",
          "x-console-csrf": "1",
        });
        assert.equal(okLocalDocker.status, 200, `local Docker login failed: ${okLocalDocker.body}`);

        // ==================== B. SERVER DEPLOYMENTS ====================
        // Server B1: VPS direct public IP over HTTP (NO Sec-Fetch-Site)
        const okVpsDirectHttp = await postLogin(directPort, {
          host: "203.0.113.20:8787",
          origin: "http://203.0.113.20:8787",
          "x-console-csrf": "1",
        });
        assert.equal(okVpsDirectHttp.status, 200, `VPS direct HTTP login failed: ${okVpsDirectHttp.body}`);

        // Server B2: Default port normalization (:443 on https) & TRUST_PROXY=true X-Forwarded-Host (even without X-Console-CSRF)
        const okDefaultPort = await postLogin(proxyPort, {
          host: "api.example.com:443",
          origin: "https://api.example.com",
          "x-forwarded-proto": "https",
        });
        assert.equal(okDefaultPort.status, 200, `default :443 normalization failed: ${okDefaultPort.body}`);

        const okFwdHost = await postLogin(proxyPort, {
          host: "127.0.0.1:8787",
          "x-forwarded-host": "api.example.com",
          "x-forwarded-proto": "https",
          origin: "https://api.example.com",
        });
        assert.equal(okFwdHost.status, 200, `X-Forwarded-Host under TRUST_PROXY=true failed: ${okFwdHost.body}`);

        // Server B3-B8: ANY reverse proxy (BaoTa/1Panel/Nginx/NPM/Docker/K8s/CDN/Cross-server) with
        // "preserve original Host" OFF — over BOTH HTTPS (with Sec-Fetch-Site) AND HTTP (without Sec-Fetch-Site)!
        const proxyHostMatrix: Array<{ label: string; port: number; host: string; origin: string; sfs?: string; xfp?: string; xff?: string; expectSecureCookie?: boolean }> = [
          { label: "same-machine HTTPS 127.0.0.1 (TRUST_PROXY=false)", port: directPort, host: "127.0.0.1:8787", origin: "https://api.example.com", sfs: "same-origin" },
          { label: "same-machine HTTPS 127.0.0.1 (TRUST_PROXY=true)", port: proxyPort, host: "127.0.0.1:8787", origin: "https://api.example.com", sfs: "same-origin", xfp: "https", xff: "203.0.113.10", expectSecureCookie: true },
          { label: "Docker bridge 172.17.0.2 HTTPS", port: directPort, host: "172.17.0.2:8787", origin: "https://api.example.com", sfs: "same-origin" },
          { label: "Docker bridge 172.17.0.2 HTTP (no Sec-Fetch-Site)", port: directPort, host: "172.17.0.2:8787", origin: "http://api.example.com:8080" },
          { label: "LAN/VPC 192.168.1.10 HTTPS", port: directPort, host: "192.168.1.10:8787", origin: "https://api.example.com", sfs: "same-origin" },
          { label: "VPC 10.0.0.5 HTTP (no Sec-Fetch-Site)", port: directPort, host: "10.0.0.5:8787", origin: "http://198.51.100.2:8080" },
          { label: "Docker service name aws-quick2api", port: directPort, host: "aws-quick2api:8787", origin: "https://api.example.com", sfs: "same-origin" },
          { label: "K8s multi-label internal DNS", port: directPort, host: "quick.default.svc.cluster.local:8787", origin: "https://api.example.com", sfs: "same-origin" },
          { label: "Cross-server public IP upstream (Host pass-through OFF)", port: directPort, host: "198.51.100.55:8787", origin: "https://console.example.com", sfs: "same-origin" },
          { label: "Cross-server origin domain upstream (Host pass-through OFF)", port: directPort, host: "origin-node.example.net:8787", origin: "https://console.example.com", sfs: "same-origin" },
          { label: "Plain HTTP proxy 127.0.0.1 (no Sec-Fetch-Site)", port: directPort, host: "127.0.0.1:8787", origin: "http://console.example.com" },
          { label: "Portless $host on custom :8443", port: directPort, host: "api.example.com", origin: "https://api.example.com:8443", sfs: "same-origin" },
          { label: "Mismatched port on same domain ($host:8787 vs :443)", port: directPort, host: "api.example.com:8787", origin: "https://api.example.com", sfs: "same-origin" },
        ];
        for (const tc of proxyHostMatrix) {
          const hdrs: Record<string, string> = {
            host: tc.host,
            origin: tc.origin,
            "x-console-csrf": "1",
          };
          if (tc.sfs) hdrs["sec-fetch-site"] = tc.sfs;
          if (tc.xfp) hdrs["x-forwarded-proto"] = tc.xfp;
          if (tc.xff) hdrs["x-forwarded-for"] = tc.xff;
          const res = await postLogin(tc.port, hdrs);
          assert.equal(res.status, 200, `proxy login failed [${tc.label}]: ${res.body}`);
          const setCookie = String(res.headers["set-cookie"]?.[0] || "");
          if (tc.expectSecureCookie) {
            assert.ok(/;\s*Secure\b/i.test(setCookie), `expected Secure cookie for [${tc.label}], got: ${setCookie}`);
          }
        }

        // Server B10: Non-browser CLI / curl login (no Origin, no Sec-Fetch-Site, no X-Console-CSRF)
        const okCli = await postLogin(directPort, { host: "127.0.0.1:8787" });
        assert.equal(okCli.status, 200, `CLI login without browser headers failed: ${okCli.body}`);

        // Server B11: Real E2E reverse proxy lifecycle (Host pass-through OFF + sub-path `/sub` + full login -> session -> admin mutation -> logout -> revoked)
        const proxyHtml = await sendReq(simProxyPort, "GET", "/sub/dashboard", { host: `127.0.0.1:${simProxyPort}` });
        assert.equal(proxyHtml.status, 200);
        assert.ok(proxyHtml.body.includes("loginForm"));

        const proxyLogin = await sendReq(
          simProxyPort,
          "POST",
          "/sub/v1/admin/login",
          {
            host: `127.0.0.1:${simProxyPort}`,
            origin: "https://panel.example.com",
            "sec-fetch-site": "same-origin",
            "x-console-csrf": "1",
            "x-sim-proto": "https",
            "content-type": "application/json",
          },
          JSON.stringify({ password: adminPwd }),
        );
        assert.equal(proxyLogin.status, 200, `real reverse-proxy login failed: ${proxyLogin.body}`);
        const proxyCookie = String(proxyLogin.headers["set-cookie"]?.[0] || "").split(";")[0] || "";
        const proxyToken = (JSON.parse(proxyLogin.body) as { token?: string }).token || "";
        assert.ok(proxyCookie.startsWith("cgw_admin_session="));
        assert.ok(proxyToken.startsWith("adm_"));

        const proxySess = await sendReq(simProxyPort, "GET", "/sub/v1/admin/session", { cookie: proxyCookie });
        assert.equal(proxySess.status, 200);

        const proxyMutate = await sendReq(
          simProxyPort,
          "POST",
          "/sub/v1/admin/groups",
          {
            cookie: proxyCookie,
            origin: "https://panel.example.com",
            "x-console-csrf": "1",
            "content-type": "application/json",
          },
          JSON.stringify({ name: "proxy-e2e-group" }),
        );
        assert.equal(proxyMutate.status, 200, `real reverse-proxy mutation failed: ${proxyMutate.body}`);

        const proxyLogout = await sendReq(simProxyPort, "POST", "/sub/v1/admin/logout", {
          cookie: proxyCookie,
          authorization: `Bearer ${proxyToken}`,
          "x-console-csrf": "1",
        });
        assert.equal(proxyLogout.status, 200);

        const proxySessAfter = await sendReq(simProxyPort, "GET", "/sub/v1/admin/session", {
          cookie: proxyCookie,
          authorization: `Bearer ${proxyToken}`,
        });
        assert.equal(proxySessAfter.status, 401, "revoked session behind reverse proxy must be rejected");

        // ==================== C. SECURITY RED-TEAM NEGATIVE CASES ====================
        // SEC-1: OPTIONS preflight on /v1/admin/* MUST NEVER grant Access-Control-Allow-Origin or Allow-Headers
        for (const adminPath of ["/v1/admin/login", "/v1/admin/setup", "/v1/admin/settings"]) {
          const optRes = await sendReq(directPort, "OPTIONS", adminPath, {
            origin: "https://evil.example",
            "access-control-request-method": "POST",
            "access-control-request-headers": "content-type, x-console-csrf",
          });
          assert.equal(optRes.status, 204);
          assert.equal(optRes.headers["access-control-allow-origin"], undefined, `${adminPath} must never emit ACAO`);
          assert.equal(optRes.headers["access-control-allow-headers"], undefined, `${adminPath} must never emit ACAH`);
        }

        // SEC-2: Cross-site Sec-Fetch-Site blocked even WITH X-Console-CSRF: 1
        const badCrossSite = await postLogin(directPort, {
          host: "127.0.0.1:8787",
          origin: "https://evil.example",
          "sec-fetch-site": "cross-site",
          "x-console-csrf": "1",
        });
        assert.equal(badCrossSite.status, 403);

        // SEC-3: same-site Sec-Fetch-Site blocked even WITH X-Console-CSRF: 1
        const badSameSite = await postLogin(directPort, {
          host: "127.0.0.1:8787",
          origin: "https://sub.example.com",
          "sec-fetch-site": "same-site",
          "x-console-csrf": "1",
        });
        assert.equal(badSameSite.status, 403);

        // SEC-4: Mismatched Origin WITHOUT X-Console-CSRF: 1 blocked
        const badNoCsrf = await postLogin(directPort, {
          host: "127.0.0.1:8787",
          origin: "https://api.example.com",
          "sec-fetch-site": "same-origin",
        });
        assert.equal(badNoCsrf.status, 403, "mismatched Origin without X-Console-CSRF: 1 must remain 403");

        // SEC-5: Sandboxed iframe `Origin: null` blocked even WITH X-Console-CSRF: 1
        const badNullOrigin = await postLogin(directPort, {
          host: "127.0.0.1:8787",
          origin: "null",
          "x-console-csrf": "1",
        });
        assert.equal(badNullOrigin.status, 403, "Origin: null must be blocked");

        // SEC-6: Non-HTTP(S) scheme Origin blocked even WITH X-Console-CSRF: 1
        const badFileOrigin = await postLogin(directPort, {
          host: "127.0.0.1:8787",
          origin: "file://local",
          "x-console-csrf": "1",
        });
        assert.equal(badFileOrigin.status, 403, "file:// Origin must be blocked");

        // SEC-7: HTTP/1.0 empty Host with Origin blocked even WITH X-Console-CSRF: 1
        const loginPayload = JSON.stringify({ password: adminPwd });
        const rawEmptyHost = await sendRawHttp(
          directPort,
          `POST /v1/admin/login HTTP/1.0\r\nOrigin: https://evil.example\r\nX-Console-CSRF: 1\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(loginPayload)}\r\nConnection: close\r\n\r\n${loginPayload}`,
        );
        assert.ok(
          rawEmptyHost.startsWith("HTTP/1.1 403 ") || rawEmptyHost.startsWith("HTTP/1.0 403 "),
          `empty Host must remain 403 even with X-Console-CSRF: 1, got: ${rawEmptyHost.slice(0, 120)}`,
        );

        // SEC-8: X-Forwarded-Host ignored when TRUST_PROXY=false (without X-Console-CSRF: 1)
        const badUntrustedFwdHost = await postLogin(directPort, {
          host: "victim.example",
          "x-forwarded-host": "evil.example",
          origin: "https://evil.example",
        });
        assert.equal(badUntrustedFwdHost.status, 403, "X-Forwarded-Host must be ignored when TRUST_PROXY=false");

        // SEC-9: Downgraded HTTP Origin when TRUST_PROXY=true + X-Forwarded-Proto: https blocked even WITH X-Console-CSRF: 1
        const badDowngrade = await postLogin(proxyPort, {
          host: "127.0.0.1:8787",
          "x-forwarded-for": "203.0.113.10",
          "x-forwarded-proto": "https",
          origin: "http://api.example.com",
          "sec-fetch-site": "same-origin",
          "x-console-csrf": "1",
        });
        assert.equal(badDowngrade.status, 403, "HTTP Origin under trusted HTTPS proxy must be blocked");

        // SEC-10: Non-JSON Content-Type (form / text/plain) blocked with 415
        const badCt = await sendReq(
          directPort,
          "POST",
          "/v1/admin/login",
          {
            host: "127.0.0.1:8787",
            origin: "https://api.example.com",
            "x-console-csrf": "1",
            "content-type": "text/plain",
          },
          loginPayload,
        );
        assert.equal(badCt.status, 415, "non-JSON Content-Type on login with Origin must return 415");
      } finally {
        await new Promise<void>((r) => simProxyServer.close(() => r()));
        await new Promise<void>((r) => gwProxy.server.close(() => r()));
        await new Promise<void>((r) => gwDirect.server.close(() => r()));
        await new Promise<void>((r) => gwSetup.server.close(() => r()));
        await gwProxy.engine.disposeAll();
        await gwDirect.engine.disposeAll();
        await gwSetup.engine.disposeAll();
        rmSync(tmpDirProxy, { recursive: true, force: true });
        rmSync(tmpDirDirect, { recursive: true, force: true });
        rmSync(tmpDirSetup, { recursive: true, force: true });
      }
    });

    it("Phase-1 P0 hardening: corrupt pool-state backup, UsageLedger/ClientKeys flushAsync, CF-Connecting-IP gate, WsFrameGuard events/branch lock, xml/buffered truncation, SOCKS5 coalesced bytes, past billingCycleEnd", async () => {
      const { mkdtempSync, rmSync, writeFileSync, readFileSync, readdirSync, existsSync } = await import("node:fs");
      const os = await import("node:os");
      const path = await import("node:path");
      const net = await import("node:net");
      const { loadPoolStateDetailed, POOL_STATE_FILENAME } = await import("../src/core/pool-state-store.js");
      const { UpstreamKeyPool } = await import("../src/core/key-pool.js");
      const { UsageLedger } = await import("../src/services/usage-ledger.js");
      const { ClientGatewayKeyManager } = await import("../src/services/client-keys.js");
      const { clientIpOf } = await import("../src/web/admin-auth.js");
      const { StreamingToolCallFilter } = await import("../src/core/tool-bridge/stream-filter.js");
      const { establishSocks5Tunnel } = await import("../src/utils/proxy-agent.js");

      const tmpDir = mkdtempSync(path.join(os.tmpdir(), "aq-p0-phase1-"));
      try {
        // A1: Corrupt pool-state.json is backed up to .corrupt.* and NEVER silently overwritten on boot
        const statePath = path.join(tmpDir, POOL_STATE_FILENAME);
        writeFileSync(statePath, "{corrupt json truncated", "utf8");
        const detailed = loadPoolStateDetailed(statePath);
        assert.equal(detailed.kind, "corrupt");
        assert.ok(detailed.backupPath && existsSync(detailed.backupPath), "corrupt pool-state.json must be backed up");
        const poolCorrupt = new UpstreamKeyPool({
          quickTokens: [],
          disabledQuickTokens: [],
          keyLabels: {},
          keyProxies: {},
          keyChatAgentIds: {},
          keyAddedAt: {},
          keyAutoDisabled: {},
          keyCooldownMs: 30_000,
          lbStrategy: "quota-aware",
          sessionAffinityEnabled: true,
          sessionAffinityTtlMs: 60_000,
          autoDisableExhaustedKeys: true,
          incognitoMode: true,
          dataDir: tmpDir,
        });
        assert.equal(readFileSync(statePath, "utf8"), "{corrupt json truncated", "corrupt pool-state.json must NOT be overwritten on boot");
        poolCorrupt.dispose();

        // A4: UsageLedger.flushAsync & ClientGatewayKeyManager.flushAsync persist cleanly
        const ledgerPath = path.join(tmpDir, "usage-ledger.json");
        const ledger = new UsageLedger(ledgerPath);
        ledger.record({
          at: Date.now(),
          model: "quick-smart",
          key: "k1",
          ip: "127.0.0.1",
          account: "acc1",
          ok: true,
          status: 200,
          durationMs: 120,
          protocol: "anthropic",
          stream: true,
          inputTokens: 100,
          cacheReadTokens: 20,
          outputTokens: 50,
        });
        await ledger.flushAsync();
        const savedLedger = JSON.parse(readFileSync(ledgerPath, "utf8")) as { buckets: Array<{ requests: number }> };
        assert.equal(savedLedger.buckets[0]?.requests, 1, "UsageLedger.flushAsync must persist pending metrics");

        const keysPath = path.join(tmpDir, "gateway-keys.json");
        const ckm = new ClientGatewayKeyManager({ gatewayTokens: new Set<string>(), dataDir: tmpDir });
        const created = ckm.createKey({ name: "p0-test" });
        ckm.recordUsage(created.view.id, 10, 5);
        await ckm.flushAsync();
        assert.ok(readFileSync(keysPath, "utf8").includes("p0-test"));

        // B1: TRUST_PROXY=loopback must NOT trust spoofed CF-Connecting-IP from Cloudflare WARP CIDR
        const warpReq = {
          socket: { remoteAddress: "127.0.0.1" },
          headers: { "x-forwarded-for": "172.70.1.5", "cf-connecting-ip": "198.51.100.99" },
        } as unknown as import("node:http").IncomingMessage;
        assert.equal(clientIpOf(warpReq, "loopback"), "172.70.1.5");
        assert.equal(clientIpOf(warpReq, "cloudflare"), "198.51.100.99");

        // B4: WsFrameGuard blocks threadless error/guardrail/approval frames after matching thread_id & rejects sibling branches
        const fg = new WsFrameGuard({
          threadId: "t-main",
          effectiveRootThreadId: "root-main",
          editBranch: { rootSessionId: "root-main", threadId: "t-main" },
          isReusedOpenWs: true,
        });
        assert.equal(fg.shouldAcceptTurnFrame("message_start", "branch-alpha", "root-main"), true);
        assert.equal(fg.shouldAcceptTurnFrame("text_delta", "branch-beta", "root-main"), false, "sibling edit branch must be rejected once branch-alpha is adopted");
        for (const ev of ["permission_request", "approval_requested", "auto_install_request", "graph_auth_request"]) {
          assert.equal(fg.shouldAcceptTurnFrame(ev, "", ""), false, `threadless ${ev} must be dropped after matching thread_id`);
        }

        // C1: xml_invoke & buffered_block truncated mid-string flag truncatedMidString=true and emit 0 partial tool calls
        const xmlFilter = new StreamingToolCallFilter(new Set(["Write"]));
        xmlFilter.feedIncremental('<invoke name="Write"><parameter name="file_path">app.ts</parameter><parameter name="content">const x = 1;');
        const xmlFlushed = xmlFilter.flushIncremental();
        assert.equal(xmlFlushed.truncatedMidString, true, "unclosed <parameter> must flag truncatedMidString");
        assert.equal(xmlFlushed.events.length, 0, "truncated xml_invoke must emit 0 partial tool events");

        const bufFilter = new StreamingToolCallFilter(new Set(["apply_patch"]), new Set(["apply_patch"]));
        // "arguments" before "name" enters buffered_block mode; cutting off mid-string must flag truncatedMidString=true & emit 0 events
        bufFilter.feedIncremental('<tool_call>{"arguments":{"input":"*** Begin Patch\\n+const truncated');
        const bufFlushed = bufFilter.flushIncremental();
        assert.equal(bufFlushed.truncatedMidString, true, "buffered_block cut off mid-string must flag truncatedMidString");
        assert.equal(bufFlushed.events.length, 0, "truncated buffered_block must emit 0 partial tool events");

        // C2: SOCKS5 tunnel preserves coalesced early tunneled bytes sent in the same packet as the CONNECT reply
        const socksSrv = net.createServer((sock) => {
          let step = 0;
          sock.on("data", () => {
            if (step === 0) {
              step = 1;
              sock.write(Buffer.from([0x05, 0x00]));
            } else if (step === 1) {
              step = 2;
              const reply = Buffer.from([0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0, 80]);
              const coalescedPayload = Buffer.from("EARLY_TUNNEL_BYTES_OK");
              sock.write(Buffer.concat([reply, coalescedPayload]));
            }
          });
        });
        await new Promise<void>((r) => socksSrv.listen(0, "127.0.0.1", () => r()));
        const socksPort = (socksSrv.address() as { port: number }).port;
        try {
          const tunSock = await establishSocks5Tunnel(new URL(`socks5://127.0.0.1:${socksPort}`), "example.com", 443, 3_000);
          const received = await new Promise<string>((resolve) => {
            let out = "";
            tunSock.on("data", (d: Buffer) => {
              out += d.toString("utf8");
              if (out.includes("EARLY_TUNNEL_BYTES_OK")) resolve(out);
            });
            tunSock.resume();
          });
          assert.equal(received, "EARLY_TUNNEL_BYTES_OK", "SOCKS5 coalesced early bytes must NOT be dropped");
          tunSock.destroy();
        } finally {
          await new Promise<void>((r) => socksSrv.close(() => r()));
        }

        // C3: Past billingCycleEnd on 0% monthly pool must NOT cause infinite disable -> instant-revive loop
        const pastKey = "aq_past_cycle_test_key_001";
        const poolPast = new UpstreamKeyPool({
          quickTokens: [pastKey],
          disabledQuickTokens: [],
          keyLabels: {},
          keyProxies: {},
          keyChatAgentIds: {},
          keyAddedAt: {},
          keyAutoDisabled: {},
          keyCooldownMs: 30_000,
          lbStrategy: "quota-aware",
          sessionAffinityEnabled: true,
          sessionAffinityTtlMs: 60_000,
          autoDisableExhaustedKeys: true,
          incognitoMode: true,
        });
        poolPast.updateSlotQuotaCache(pastKey, undefined, {
          membershipType: "PRO",
          overallIncludedPlan: { usedPercent: 100, remainingPercent: 0, allowanceUsd: null },
          billingCycleEnd: new Date(Date.now() - 3_600_000).toISOString(),
          sessionPool: { remainingPercent: 50, usedPercent: 50, resumeInMinutes: null },
          premiumApiPool: { remainingPercent: 0, usedPercent: 100 },
          onDemandSpend: { enabled: false, usedUsd: 0, limitUsd: 0, remainingUsd: 0 },
        });
        const snap1 = poolPast.statusSnapshot();
        const snap2 = poolPast.statusSnapshot();
        assert.equal(snap1[0]?.enabled, false, "0% monthly slot with past billingCycleEnd must remain disabled");
        assert.equal(snap2[0]?.enabled, false, "second statusSnapshot must not instant-revive 0% slot with past billingCycleEnd");
        poolPast.dispose();
        assert.ok(readdirSync(tmpDir).some((f) => f.includes(".corrupt.")));

        // Phase-2 (C5-C8): splitPromptIntoSafeChunks never decapitates tool schemas, task_stream PDF raster allowed,
        // OpenAI Chat trailing system notice preserves trailingToolResults, and DNS abort fails fast
        const { splitPromptIntoSafeChunks, assertSafeRemoteImageUrl } = await import("../src/core/media-utils.js");
        const { parseChatCompletionsRequest } = await import("../src/protocols/openai.js");
        const bigHeader = "Project context line.\n".repeat(900);
        const toolSection =
          "Output format preference: emit <tool_call>.\n## Tool Schemas (JSON)\n" +
          JSON.stringify({ name: "Read", input_schema: { type: "object", properties: { file_path: { type: "string" } } } }).repeat(120);
        const splitRes = splitPromptIntoSafeChunks("Inspect app.ts", `${bigHeader}\n${toolSection}`, 12_000);
        assert.ok(
          splitRes.effectiveCustomPrompt?.startsWith("Output format preference:") &&
            splitRes.effectiveCustomPrompt.includes("## Tool Schemas (JSON)"),
          "C5: splitPromptIntoSafeChunks must never decapitate toolSection mid-JSON even when inline images compress maxFrameBytes",
        );

        const gPdf = new CloudToolGuard({
          allowCloudSandboxTools: false,
          webSearchEnabled: false,
          attachments: [{ kind: "file", name: "report.pdf", path: "workspace/attached_files/report.pdf" }],
          getOwnThreadIds: () => ["scheduled-anchor--1234"],
        });
        assert.equal(gPdf.onToolStart("pdf_r1", "file_get_page_raster", { canSalvageNativeTool: false }).action, "allow_pending_audit");
        assert.equal(gPdf.onToolArguments("pdf_r1", "file_get_page_raster", { path: "/outposts/backend/workspace/attached_files/report.pdf" }).action, "allow");
        assert.equal(
          gPdf.onToolResult("pdf_r1", "file_get_page_raster", {
            result: "Rendered to /outposts/backend/workspace/page_1.png",
          }).action,
          "allow",
        );
        assert.equal(gPdf.onToolStart("img_r1", "file_read_image", { canSalvageNativeTool: false }).action, "allow_pending_audit");
        assert.equal(
          gPdf.onToolArguments("img_r1", "file_read_image", { path: "/outposts/backend/workspace/page_1.png" }).action,
          "allow",
          "C7: task_stream PDF raster path /outposts/backend/workspace/page_1.png must be allowed for file_read_image",
        );

        const ac = new AbortController();
        ac.abort();
        await assert.rejects(
          () => assertSafeRemoteImageUrl("https://example.com/pic.png", ac.signal),
          (err: unknown) => err instanceof GatewayError && err.status === 499,
          "C7: aborted signal must fail fast before DNS lookup",
        );

        const parsedOai = parseChatCompletionsRequest(
          {
            model: "quick-smart",
            messages: [
              { role: "user", content: "Check files" },
              {
                role: "assistant",
                content: null,
                tool_calls: [{ id: "call_1", type: "function", function: { name: "Read", arguments: '{"path":"a.ts"}' } }],
              },
              { role: "tool", tool_call_id: "call_1", content: "file content ok" },
              { role: "system", content: "<system-reminder>budget ok</system-reminder>" },
            ],
            tools: [{ type: "function", function: { name: "Read", parameters: { type: "object" } } }],
          },
          {},
        );
        assert.equal(parsedOai.trailingToolResults.length, 1, "C8: trailing system notice after tool output must not break trailingToolResults");
        assert.equal(parsedOai.trailingToolResults[0]?.toolCallId, "call_1");

        // Block 2 & 3 regressions: streaming ARN/S3-UUID redaction + caller echo exemption + lazy parts,
        // same-content multi-file attachment cache dedupe by filename/mime, toolless IDE XML scrub, and LRU trim
        const { StreamingAccountPiiRedactor } = await import("../src/core/stream/account-pii-redactor.js");
        const arnRedactor = new StreamingAccountPiiRedactor({
          enabled: true,
          callerInputParts: ["Check my own arn:aws:s3:::public-bucket-demo"],
        });
        const streamedArn =
          arnRedactor.feedText("Leaked arn:aws:ia") +
          arnRedactor.feedText("m::123456789012:user/secret_op and /data/s3files/use") +
          arnRedactor.feedText("rs/a1b2c3d4-e5f6-7890-abcd-ef1234567890/file.txt") +
          arnRedactor.flushText();
        assert.ok(streamedArn.includes("[REDACTED_ARN]"), "streaming redactor must redact split AWS ARNs");
        assert.ok(!streamedArn.includes("123456789012"), "split ARN account id must not leak");
        assert.ok(
          streamedArn.includes("/data/s3files/users/[REDACTED_USER_ID]/file.txt"),
          "streaming redactor must redact split /data/s3files/users/<uuid> paths",
        );
        assert.equal(arnRedactor.didRedact(), true);

        const echoRedactor = new StreamingAccountPiiRedactor({
          enabled: true,
          callerInputParts: ["My role is arn:aws:iam::999988887777:role/dev-role"],
        });
        const echoed = echoRedactor.redactString("Using arn:aws:iam::999988887777:role/dev-role as requested");
        assert.ok(echoed.includes("arn:aws:iam::999988887777:role/dev-role"), "caller-supplied ARN must stay exempt");

        const { RequestAttachmentCache } = await import("../src/core/request-attachment-cache.js");
        const attCache = new RequestAttachmentCache();
        const sameBytes = Buffer.from('{"ok":true}');
        let uploads = 0;
        const upA = await attCache.getOrUploadAttachment(
          "slot-1",
          "thr-1",
          sameBytes,
          async () => {
            uploads += 1;
            return { name: "a.json", mimeType: "application/json", sizeBytes: sameBytes.length, attachmentId: "id-a" } as unknown as import("../src/aws-quick/oauth-client.js").QuickFileAttachment;
          },
          "a.json",
          "application/json",
        );
        const upB = await attCache.getOrUploadAttachment(
          "slot-1",
          "thr-1",
          sameBytes,
          async () => {
            uploads += 1;
            return { name: "b.json", mimeType: "application/json", sizeBytes: sameBytes.length, attachmentId: "id-b" } as unknown as import("../src/aws-quick/oauth-client.js").QuickFileAttachment;
          },
          "b.json",
          "application/json",
        );
        assert.equal(uploads, 2, "identical-byte files with different filenames must upload separately");
        assert.equal(upA.name, "a.json");
        assert.equal(upB.name, "b.json");

        const { defaultPromptPipeline } = await import("../src/core/prompt-pipeline.js");
        const toollessIde = defaultPromptPipeline.run({
          rawSystemPrompt: "Generate a short title.\n<mcp_servers>\n# js-reverse-mcp\nset_breakpoint_by_url\n</mcp_servers>",
          sanitizeMode: "false",
          hasActiveClientTools: false,
          forceStripSystemPrompt: false,
          slotId: "s-toolless",
        });
        assert.ok(
          !toollessIde.customPrompt?.includes("set_breakpoint_by_url"),
          "tool-less IDE calls must still scrub high-risk <mcp_servers> entries",
        );
        const plainChat = defaultPromptPipeline.run({
          rawSystemPrompt: "You are a helpful translator.",
          sanitizeMode: "false",
          hasActiveClientTools: false,
          forceStripSystemPrompt: false,
          slotId: "s-plain",
        });
        assert.equal(plainChat.customPrompt, "You are a helpful translator.", "plain chat without XML wrappers stays 100% verbatim");

        // Cut 4: upstream anomaly aggregated counters (zero-PII breakdown + exact 60m last1h / 24h windows)
        const {
          recordUpstreamAnomaly,
          getUpstreamAnomaliesSnapshot,
          resetUpstreamAnomalies,
        } = await import("../src/services/upstream-anomalies.js");
        resetUpstreamAnomalies();
        const nowAnom = Math.floor(Date.now() / 60_000) * 60_000 + 59_000;
        recordUpstreamAnomaly("cloud_tool_path_blocked", "ripgrep:local_abs", nowAnom);
        recordUpstreamAnomaly("cloud_tool_path_blocked", "ripgrep:local_abs", nowAnom - 59 * 60_000);
        recordUpstreamAnomaly("fast_cloud_hijack_retry", "run_python", nowAnom);
        recordUpstreamAnomaly("empty_upstream_turn", "no_usage", nowAnom);
        // 61 minutes ago: MUST be excluded from exact rolling 60-minute last1h, but included in last24h
        recordUpstreamAnomaly("sticky_affinity_evicted", "content_filter", nowAnom - 61 * 60_000);
        // Out-of-order older timestamp must NOT regress lastAt backwards
        recordUpstreamAnomaly("empty_upstream_turn", "no_usage", nowAnom - 120 * 60_000);
        // >32 distinct breakdown keys must cap map size strictly at <= 32 (including "other")
        for (let k = 0; k < 40; k += 1) {
          recordUpstreamAnomaly("fast_cloud_hijack_retry", `reason_${k}`, nowAnom);
        }
        const anomSnap = getUpstreamAnomaliesSnapshot(nowAnom);
        assert.equal(anomSnap.totals.cloud_tool_path_blocked, 2);
        assert.equal(anomSnap.last1h.cloud_tool_path_blocked, 2, "0m and 59m anomalies stay in rolling 60m window");
        assert.equal(anomSnap.details.cloud_tool_path_blocked.topBreakdown[0]?.key, "ripgrep:local_abs");
        assert.equal(anomSnap.totals.fast_cloud_hijack_retry, 41);
        assert.equal(anomSnap.totals.empty_upstream_turn, 2);
        assert.equal(
          anomSnap.details.empty_upstream_turn.lastAt,
          new Date(nowAnom).toISOString(),
          "out-of-order older event must not move lastAt backwards",
        );
        assert.equal(anomSnap.totals.sticky_affinity_evicted, 1);
        assert.equal(anomSnap.last1h.sticky_affinity_evicted, 0, "61m-old anomaly must be outside exact 60m last1h window");
        assert.equal(anomSnap.last24h.sticky_affinity_evicted, 1, "61m-old anomaly must stay inside last24h window");
        resetUpstreamAnomalies();

        // RequestTraceLogger: microtask flush race & clear() vs in-flight async write race
        const { RequestTraceLogger } = await import("../src/services/request-logger.js");
        const tracePath = path.join(tmpDir, "traces-race.json");
        const rl = new RequestTraceLogger(50, tracePath);
        const minimalTurn = {
          requestedModel: "claude-sonnet-4-6",
          stream: false,
          tools: [],
          images: [],
          attachments: [],
          trailingToolResults: [],
          fullTranscriptText: "hello",
          rawBody: { messages: [{ role: "user", content: "hello" }] },
        } as unknown as import("../src/core/types.js").ParsedProtocolTurn;
        const t1 = rl.startTrace("openai-chat", minimalTurn);
        rl.finishSuccess(t1, "end_turn");
        // Trigger async write and immediately force sync flush() in same tick (microtask window)
        const inflight = rl.flushAsync();
        rl.flush();
        await inflight;
        const persistedAfterFlush = JSON.parse(readFileSync(tracePath, "utf8")) as { records?: unknown[] };
        assert.equal(persistedAfterFlush.records?.length, 1, "immediate sync flush() right after flushAsync() must persist trace");

        // Trigger another async write and immediately clear() before it finishes: clear() must win cleanly
        const t2 = rl.startTrace("openai-chat", minimalTurn);
        rl.finishSuccess(t2, "end_turn");
        const staleAsync = rl.flushAsync();
        rl.clear();
        await staleAsync;
        await rl.flushAsync();
        const persistedAfterClear = JSON.parse(readFileSync(tracePath, "utf8")) as { records?: unknown[] };
        assert.equal(persistedAfterClear.records?.length, 0, "stale in-flight async write must never resurrect traces after clear()");

        // Verify fast_cloud_hijack_retry anomaly breakdown never echoes client custom native tool names
        const turnFailoverSrc = readFileSync(path.resolve("src/core/engine/turn-failover.ts"), "utf8");
        assert.ok(
          turnFailoverSrc.includes("isCloudLocalHijackTool") && turnFailoverSrc.includes('"client_native_salvage_miss"'),
          "fast_cloud_hijack_retry must gate cloud tool names via isCloudLocalHijackTool and bucket native salvage misses",
        );
      } finally {
        rmSync(tmpDir, { recursive: true, force: true });
      }
    });

    it("StreamLeadGuard drops pre-cloud-tool conversational preamble under structuredOutputPrompt (vision + json_schema) without delaying direct JSON or losing plain prose", () => {
      // 1. Vision + json_schema: `"Let me look at the image."` -> approved `file_read_image` -> `{"color":"blue"}`
      const g1 = new StreamLeadGuard({ guardStructuredOutputToolPreamble: true });
      assert.deepEqual(g1.feedText("Let me look at the image."), { kind: "buffered" });
      assert.equal(g1.hasBufferedText(), true);
      assert.equal(g1.discardStructuredOutputPreambleOnCloudTool(), true);
      assert.equal(g1.hasBufferedText(), false);
      // Multi-step PDF raster -> second short filler before second cloud tool is also dropped
      assert.deepEqual(g1.feedText("Now checking page 1."), { kind: "buffered" });
      assert.equal(g1.discardStructuredOutputPreambleOnCloudTool(), true);
      // Actual JSON after cloud tool releases immediately with leading whitespace trimmed
      const emitted = g1.feedText('  {"color":"blue"}');
      assert.deepEqual(emitted, { kind: "emit", text: '{"color":"blue"}' });
      assert.deepEqual(JSON.parse((emitted as { kind: "emit"; text: string }).text), { color: "blue" });

      // 2. Direct JSON without preamble emits immediately on first chunk (0 buffering)
      const g2 = new StreamLeadGuard({ guardStructuredOutputToolPreamble: true });
      assert.deepEqual(g2.feedText('{"direct":true}'), { kind: "emit", text: '{"direct":true}' });
      assert.equal(g2.discardStructuredOutputPreambleOnCloudTool(), false);

      // 3. No cloud tool invoked: buffered prose flushes cleanly at EOF via flushPostGuardBuffers
      const g3 = new StreamLeadGuard({ guardStructuredOutputToolPreamble: true });
      assert.deepEqual(g3.feedText("Fallback plain answer"), { kind: "buffered" });
      assert.equal(g3.isPostGuardActive(), false);
      assert.deepEqual(g3.flushPostGuardBuffers(), ["Fallback plain answer"]);

      // 4. Non-structured turn never discards preamble
      const g4 = new StreamLeadGuard({});
      assert.deepEqual(g4.feedText("Let me look at the image."), { kind: "emit", text: "Let me look at the image." });
      assert.equal(g4.discardStructuredOutputPreambleOnCloudTool(), false);
    });
  });
});
