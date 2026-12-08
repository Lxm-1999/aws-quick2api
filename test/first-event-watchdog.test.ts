import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { describe, it } from "node:test";

import { classifyUpstreamError } from "../src/core/upstream-errors.js";
import { GatewayError } from "../src/core/types.js";

const encodeMockServerOut = async (ev: Record<string, unknown>) => {
  const { encodeEventStream } = await import("../src/aws-quick/event-stream-cbor.js");
  const b64 = Buffer.from(JSON.stringify(ev), "utf8").toString("base64");
  return encodeEventStream(
    { ":event-type": "rawOutputEvent", ":content-type": "application/json", ":message-type": "event" },
    Buffer.from(JSON.stringify({ payload: b64 }), "utf8"),
  );
};

/** Mock WS: 1st send (session_connect) -> session_established; 2nd send (chat frame) -> `onChatFrame` or silence. */
async function makeWs(onChatFrame?: (ws: EventEmitter) => void) {
  const ws = new EventEmitter() as unknown as import("ws").WebSocket & { sentCount: number };
  (ws as { readyState: number }).readyState = 1;
  ws.sentCount = 0;
  (ws as { ping: () => void }).ping = () => {};
  (ws as { close: () => void }).close = () => {
    (ws as { readyState: number }).readyState = 3;
  };
  (ws as { terminate: () => void }).terminate = () => {
    (ws as { readyState: number }).readyState = 3;
  };
  const established = await encodeMockServerOut({ type: "session_established", payload: {} });
  (ws as unknown as { send: () => void }).send = () => {
    ws.sentCount += 1;
    if (ws.sentCount === 1) setImmediate(() => ws.emit("message", established));
    else if (ws.sentCount === 2 && onChatFrame) onChatFrame(ws as unknown as EventEmitter);
  };
  return ws;
}

async function drive(ws: import("ws").WebSocket, opts: { taskLane: boolean; idleMs: number }) {
  const { runTurnStream } = await import("../src/core/turn-stream-runner.js");
  const { UsageTracker } = await import("../src/services/usage-tracker.js");
  const { StreamingUiTagSanitizer } = await import("../src/core/ui-tag-sanitizer.js");
  const { WarmSessionPool } = await import("../src/core/warm-session-pool.js");
  const { encodeCloudInputFrame, decodeCloudOutputFrame } = await import("../src/aws-quick/event-stream-cbor.js");
  const t0 = Date.now();
  let error: unknown = null;
  try {
    for await (const _ev of runTurnStream({
      ws,
      isReusedOpenWs: false,
      encodeFrame: encodeCloudInputFrame,
      decodeFrame: decodeCloudOutputFrame,
      isWeb: false,
      surfaceType: "DESKTOP",
      appVersion: "1.0.0",
      surfaceName: "desktop",
      outpostId: "op-1",
      turn: {
        requestedModel: "quick-opus55",
        rawBody: { messages: [{ role: "user", content: "hi" }] },
        fullTranscriptText: "hi",
        images: [],
        tools: [],
        toolChoice: "auto",
        trailingToolResults: [],
        stream: true,
        estimatedInputTokens: 5,
      },
      apiKey: "oauth:test",
      slotId: "slot-fe",
      execMode: "incognito",
      selection: { model: "quick-opus55", agentMode: "smart", thinkingEffort: "high" },
      chunks: ["hi"],
      effectiveCustomPrompt: null,
      attachments: [],
      toolFilter: null,
      uiTagSanitizer: new StreamingUiTagSanitizer(),
      threadId: "thr-fe-1",
      effectiveRootThreadId: "thr-fe-1",
      isIncognito: true,
      isWarmIncremental: false,
      isInternalHelperCall: false,
      webSearchEnabled: false,
      showRoutedModelInThinking: false,
      runIdleTimeoutMs: opts.idleMs,
      runMaxTimeoutMs: 30_000,
      allowTaskStreamScope: opts.taskLane,
      usageTracker: new UsageTracker(),
      warmPool: new WarmSessionPool({ maxWarmSessions: 2, warmSessionTtlMs: 60_000 }),
    })) {
      // drain
    }
  } catch (e) {
    error = e;
  }
  return { error, elapsedMs: Date.now() - t0 };
}

describe("task-lane first-event watchdog", () => {
  it("fails a silent upstream with a failover-eligible 502 long before the idle timeout", async () => {
    const prev = process.env.TASK_LANE_FIRST_EVENT_TIMEOUT_MS;
    process.env.TASK_LANE_FIRST_EVENT_TIMEOUT_MS = "300";
    try {
      const ws = await makeWs();
      const { error, elapsedMs } = await drive(ws, { taskLane: true, idleMs: 20_000 });
      assert.ok(error instanceof GatewayError, `expected GatewayError, got ${String(error)}`);
      assert.equal(error.status, 502);
      assert.match(error.message, /no event within/);
      assert.ok(elapsedMs < 5_000, `watchdog must fire well before idle timeout (took ${elapsedMs}ms)`);
      const cls = classifyUpstreamError(error);
      assert.equal(cls.isProxyOrConnErr, true, "watchdog error must be classified as failover-eligible");
    } finally {
      if (prev === undefined) delete process.env.TASK_LANE_FIRST_EVENT_TIMEOUT_MS;
      else process.env.TASK_LANE_FIRST_EVENT_TIMEOUT_MS = prev;
    }
  });

  it("does not fire once any content event has arrived", async () => {
    const prev = process.env.TASK_LANE_FIRST_EVENT_TIMEOUT_MS;
    process.env.TASK_LANE_FIRST_EVENT_TIMEOUT_MS = "400";
    try {
      const thinking = await encodeMockServerOut({ type: "thinking_delta", payload: { delta: "hmm" } });
      const ws = await makeWs((w) => {
        setTimeout(() => w.emit("message", thinking), 50);
      });
      const { error } = await drive(ws, { taskLane: true, idleMs: 1_500 });
      // After the first event the 400ms watchdog is cleared; only the 1.5s idle timeout (504) may end the turn.
      assert.ok(error instanceof GatewayError, `expected GatewayError, got ${String(error)}`);
      assert.doesNotMatch(error.message, /no event within/);
      assert.equal(error.status, 504);
    } finally {
      if (prev === undefined) delete process.env.TASK_LANE_FIRST_EVENT_TIMEOUT_MS;
      else process.env.TASK_LANE_FIRST_EVENT_TIMEOUT_MS = prev;
    }
  });

  it("is not disarmed by metadata-only frames (tree_sync / message_start / task_wait_progress)", async () => {
    const prev = process.env.TASK_LANE_FIRST_EVENT_TIMEOUT_MS;
    process.env.TASK_LANE_FIRST_EVENT_TIMEOUT_MS = "400";
    try {
      const frames = [
        await encodeMockServerOut({ type: "tree_sync", payload: {} }),
        await encodeMockServerOut({ type: "message_start", payload: {} }),
        await encodeMockServerOut({ type: "task_wait_progress", payload: {} }),
      ];
      const ws = await makeWs((w) => {
        setTimeout(() => {
          for (const f of frames) w.emit("message", f);
        }, 50);
      });
      const { error, elapsedMs } = await drive(ws, { taskLane: true, idleMs: 20_000 });
      assert.ok(error instanceof GatewayError, `expected GatewayError, got ${String(error)}`);
      assert.equal(error.status, 502);
      assert.match(error.message, /no event within/);
      assert.ok(elapsedMs < 5_000, `watchdog must still fire despite metadata frames (took ${elapsedMs}ms)`);
    } finally {
      if (prev === undefined) delete process.env.TASK_LANE_FIRST_EVENT_TIMEOUT_MS;
      else process.env.TASK_LANE_FIRST_EVENT_TIMEOUT_MS = prev;
    }
  });

  it("is not disarmed by task lifecycle frames (task_created / task_list_update / runs_updated)", async () => {
    const prev = process.env.TASK_LANE_FIRST_EVENT_TIMEOUT_MS;
    process.env.TASK_LANE_FIRST_EVENT_TIMEOUT_MS = "400";
    try {
      const frames = [
        await encodeMockServerOut({ type: "task_created", payload: {} }),
        await encodeMockServerOut({ type: "task_list_update", payload: {} }),
        await encodeMockServerOut({ type: "runs_updated", payload: {} }),
      ];
      const ws = await makeWs((w) => {
        setTimeout(() => {
          for (const f of frames) w.emit("message", f);
        }, 50);
      });
      const { error, elapsedMs } = await drive(ws, { taskLane: true, idleMs: 20_000 });
      assert.ok(error instanceof GatewayError, `expected GatewayError, got ${String(error)}`);
      assert.equal(error.status, 502);
      assert.match(error.message, /no event within/);
      assert.ok(elapsedMs < 5_000, `watchdog must still fire despite lifecycle frames (took ${elapsedMs}ms)`);
    } finally {
      if (prev === undefined) delete process.env.TASK_LANE_FIRST_EVENT_TIMEOUT_MS;
      else process.env.TASK_LANE_FIRST_EVENT_TIMEOUT_MS = prev;
    }
  });

  it("is inactive outside the task lane", async () => {
    const prev = process.env.TASK_LANE_FIRST_EVENT_TIMEOUT_MS;
    process.env.TASK_LANE_FIRST_EVENT_TIMEOUT_MS = "300";
    try {
      const ws = await makeWs();
      const { error } = await drive(ws, { taskLane: false, idleMs: 1_500 });
      assert.ok(error instanceof GatewayError, `expected GatewayError, got ${String(error)}`);
      assert.doesNotMatch(error.message, /no event within/);
      assert.equal(error.status, 504);
    } finally {
      if (prev === undefined) delete process.env.TASK_LANE_FIRST_EVENT_TIMEOUT_MS;
      else process.env.TASK_LANE_FIRST_EVENT_TIMEOUT_MS = prev;
    }
  });
});
