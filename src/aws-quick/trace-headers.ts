import crypto from "node:crypto";

/**
 * Single source for AWS Quick's internal trace-id header value.
 *
 * Every AWS client used to inline `crypto.randomUUID()` for the `x-amzn-qs-internal-trace-id`
 * header in eight places (oauth-client ×4, outpost-client ×2, ws-transport ×2). Behaviour is
 * unchanged — this is still a fresh UUID v4 per call — but routing the value through one helper
 * means a new client cannot forget the header or drift its spelling, and the format has one place
 * to change if upstream ever tightens it.
 */
export function newInternalTraceId(): string {
  return crypto.randomUUID();
}
