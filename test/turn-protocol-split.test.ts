import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { TurnProtocolTracker } from "../src/core/turn-protocol-state.js";

describe("TurnProtocolTracker message_split", () => {
  it("follows payload.new_message_id so stop_generation carries the post-split id", () => {
    const tracker = new TurnProtocolTracker();
    tracker.observeTransport({ type: "message_start", message_id: "m1" });
    assert.equal(tracker.getAssistantMessageId(), "m1");
    tracker.observeTransport({ type: "message_split", payload: { old_message_id: "m1", new_message_id: "m2" } });
    assert.equal(tracker.getAssistantMessageId(), "m2");
    tracker.observeTransport({ type: "message_split", payload: { old_message_id: "m2", new_message_id: " m3 " } });
    assert.equal(tracker.getAssistantMessageId(), "m3");
  });

  it("keeps the current id when message_split has no usable new_message_id", () => {
    const tracker = new TurnProtocolTracker();
    tracker.observeTransport({ type: "message_start", message_id: "m1" });
    tracker.observeTransport({ type: "message_split" });
    tracker.observeTransport({ type: "message_split", payload: {} });
    tracker.observeTransport({ type: "message_split", payload: { new_message_id: "   " } });
    tracker.observeTransport({ type: "message_split", payload: { new_message_id: 42 } });
    tracker.observeTransport({ type: "message_split", payload: ["m9"] });
    assert.equal(tracker.getAssistantMessageId(), "m1");
  });
});
