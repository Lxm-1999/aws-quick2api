import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { classifyUpstreamError } from "../src/core/upstream-errors.js";
import { GatewayError } from "../src/core/types.js";

function upstream(code: string): GatewayError {
  return new GatewayError(`AWS Quick upstream error (${code}): rejected`, 502, "upstream_error");
}

describe("official never-retry error codes", () => {
  it("classifies context_overflow / bad_request / conversation_format / INVALID_REQUEST as non-failover payload errors", () => {
    for (const code of ["context_overflow", "bad_request", "conversation_format", "INVALID_REQUEST"]) {
      const cls = classifyUpstreamError(upstream(code));
      assert.equal(cls.isPayloadOrContextSizeErr, true, `${code} must fail fast`);
      assert.equal(cls.isProxyOrConnErr, false, `${code} must not be treated as a transport fault`);
      assert.equal(cls.isQuotaErr, false, code);
      assert.equal(cls.isAuthErr, false, code);
    }
  });

  it("keeps officially retryable codes retryable", () => {
    for (const code of ["service_error", "service_overloaded", "timeout"]) {
      const cls = classifyUpstreamError(upstream(code));
      assert.equal(cls.isPayloadOrContextSizeErr, false, `${code} must stay retryable`);
      assert.equal(cls.isProxyOrConnErr, true, `${code} stays a transient fault`);
    }
    const stale = classifyUpstreamError(upstream("session_stale"));
    assert.equal(stale.isSessionLifecycleErr, true);
    assert.equal(stale.isPayloadOrContextSizeErr, false);
  });

  it("does not mistake the gateway's own invalid_request_error code text for an upstream INVALID_REQUEST", () => {
    const cls = classifyUpstreamError(new GatewayError("Throttling: slow down", 429, "rate_limit_exceeded"));
    assert.equal(cls.isPayloadOrContextSizeErr, false);
  });
});
