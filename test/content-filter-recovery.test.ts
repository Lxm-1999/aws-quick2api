import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { GatewayError } from "../src/core/types.js";
import { recoveryMetricsSnapshot, resetRecoveryMetrics } from "../src/services/recovery-metrics.js";

/**
 * `stochastic_filter_retry` (same slot) and `stochastic_filter_failover` (another account) are the two
 * ways a stochastic content-filter / soft refusal is recovered without the user ever seeing a 400.
 *
 * Both are gated by `CONTENT_FILTER_RECOVERY=true` and must never fire for a *hard* guardrail, a DLP
 * policy rejection, or after text has already been streamed (that would duplicate the answer).
 */
type Outcome = {
  texts: string[];
  calls: number;
  keys: string[];
  errCode?: string;
  recoveryEvents: string[];
  seenOpts: Array<Record<string, unknown> | undefined>;
};

// Distinct web ids: the pool deduplicates credentials that share one account id, so reusing the id
// would silently leave a single account and turn the failover assertion into a no-op.
const KEY_A = "web:unit-test-web-id-a|mbtc-fake-cookie-unit-a|aws-ds-access-token=unit-tok-a";
const KEY_B = "web:unit-test-web-id-b|mbtc-fake-cookie-unit-b|aws-ds-access-token=unit-tok-b";

async function runFilterScenario(opts: {
  /** Failures before the request is allowed to succeed. */
  failures: number;
  /** Which accounts exist. One account = same-slot retry; two = failover. */
  accounts?: "one" | "two";
  recovery?: "true" | "false" | undefined;
  /** The error the stubbed attempt throws. */
  makeError?: (n: number) => unknown;
  tools?: boolean;
  /** The request carries a gateway-appended effort directive (unless the attempt opts say skip it). */
  directive?: boolean;
  /** The first attempt reports `warm_incremental`; any retry that forces a cold replay (or moves account) reports `cloud`. */
  warm?: boolean;
  /**
   * `CONTENT_FILTER_SOFT_FAIL`: undefined = product default (on) — a pool-exhausted rejection becomes a
   * normal assistant message that says the reply was blocked; "false" = the old hard 400 surfaces.
   */
  softFail?: "true" | "false" | undefined;
}): Promise<Outcome> {
  const { executeTurnWithPoolCore } = await import("../src/core/engine/turn-failover.js");
  const { UpstreamKeyPool } = await import("../src/core/key-pool.js");
  const { WarmSessionPool } = await import("../src/core/warm-session-pool.js");
  const { GatewayError } = await import("../src/core/types.js");

  const prevEnv = process.env.CONTENT_FILTER_RECOVERY;
  const prevSoftFail = process.env.CONTENT_FILTER_SOFT_FAIL;
  if (opts.recovery === undefined) delete process.env.CONTENT_FILTER_RECOVERY;
  else process.env.CONTENT_FILTER_RECOVERY = opts.recovery;
  if (opts.softFail === undefined) delete process.env.CONTENT_FILTER_SOFT_FAIL;
  else process.env.CONTENT_FILTER_SOFT_FAIL = opts.softFail;
  try {
    const pool = new UpstreamKeyPool({
      quickTokens: opts.accounts === "two" ? [KEY_A, KEY_B] : [KEY_A],
      disabledQuickTokens: [],
      keyLabels: {},
      keyProxies: {},
      keyAddedAt: {},
      keyAutoDisabled: {},
      keyCooldownMs: 30_000,
      lbStrategy: "quota-aware",
      sessionAffinityEnabled: false,
      sessionAffinityTtlMs: 3_600_000,
      autoDisableExhaustedKeys: true,
      incognitoMode: true,
      autoEnsureCodingAgent: false,
    } as unknown as ConstructorParameters<typeof UpstreamKeyPool>[0]);

    const out: Outcome = { texts: [], calls: 0, keys: [], recoveryEvents: [], seenOpts: [] };
    const turn = {
      requestedModel: "quick-balanced",
      stream: true,
      systemPrompt: "",
      fullTranscriptText: "Write a short poem about spring.",
      incrementalUserText: "Write a short poem about spring.",
      tools: opts.tools
        ? [{ name: "Read", description: "Read a file", parameters: { type: "object", properties: { file_path: { type: "string" } }, required: ["file_path"] } }]
        : [],
      toolChoice: "auto" as const,
      trailingToolResults: [],
      estimatedInputTokens: 12,
      rawBody: {},
    };
    const deps = {
      warmPool: new WarmSessionPool({}),
      autoEnsureCodingAgent: false,
      getAutoEnsureFailure: () => undefined,
      ensureCodingAgentForKey: async () => undefined,
      scheduleStandbyWarmup: () => {},
      executeTurnWithLease: async function* (
        _t: unknown,
        lease: { apiKey: string },
        _inc: unknown,
        _onExecMeta: unknown,
        _agentId: unknown,
        _kp: unknown,
        attemptOpts?: Record<string, unknown>,
      ) {
        out.calls += 1;
        out.keys.push(lease.apiKey);
        out.seenOpts.push(attemptOpts ? { ...attemptOpts } : undefined);
        (_onExecMeta as ((m: unknown) => void) | undefined)?.({
          execMode: opts.warm && out.calls === 1 && !attemptOpts?.forceColdReplay ? "warm_incremental" : "cloud",
        });
        if (opts.directive && !attemptOpts?.skipEffortDirective) {
          (attemptOpts?.onEffortDirectiveUsed as (() => void) | undefined)?.();
        }
        if (out.calls <= opts.failures) {
          throw (opts.makeError ?? (() => new GatewayError("blocked by content filter", 400, "content_filter")))(out.calls);
        }
        yield { type: "text", text: "SPRING" };
        yield { type: "done", stopReason: "stop" };
      },
    };

    try {
      for await (const ev of executeTurnWithPoolCore(
        deps as unknown as Parameters<typeof executeTurnWithPoolCore>[0],
        turn as unknown as Parameters<typeof executeTurnWithPoolCore>[1],
        pool,
        () => {},
      )) {
        const e = ev as { type: string; text?: string };
        if (e.type === "text" && typeof e.text === "string") out.texts.push(e.text);
      }
    } catch (e) {
      out.errCode = (e as { code?: string }).code;
    }
    return out;
  } finally {
    if (prevEnv === undefined) delete process.env.CONTENT_FILTER_RECOVERY;
    else process.env.CONTENT_FILTER_RECOVERY = prevEnv;
    if (prevSoftFail === undefined) delete process.env.CONTENT_FILTER_SOFT_FAIL;
    else process.env.CONTENT_FILTER_SOFT_FAIL = prevSoftFail;
  }
}

describe("stochastic content-filter recovery", () => {
  it("single account: retries the same slot once and succeeds without surfacing an error", async () => {
    const r = await runFilterScenario({ failures: 1, accounts: "one", recovery: "true" });
    assert.equal(r.errCode, undefined);
    assert.deepEqual(r.texts, ["SPRING"]);
    assert.equal(r.calls, 2, "one retry on the same slot");
    assert.equal(new Set(r.keys).size, 1, "the retry stays on the account that failed");
  });

  it("same-slot retry comes first: one filtered attempt is retried on the account that failed", async () => {
    const r = await runFilterScenario({ failures: 1, accounts: "two", recovery: "true" });
    assert.equal(r.errCode, undefined);
    assert.deepEqual(r.texts, ["SPRING"]);
    assert.equal(r.calls, 2);
    assert.equal(r.keys[0], r.keys[1], "the cheap same-slot retry runs before spending another account");
  });

  it("two accounts: a repeatedly filtered account is abandoned for the other one", async () => {
    // Two failures: the same-slot retry is exhausted, so recovery has to switch accounts.
    const r = await runFilterScenario({ failures: 2, accounts: "two", recovery: "true" });
    assert.equal(r.errCode, undefined);
    assert.deepEqual(r.texts, ["SPRING"]);
    assert.equal(r.calls, 3);
    assert.equal(r.keys[0] === r.keys[2], false, "a stochastic filter must eventually switch accounts");
  });

  it("is off by default: without CONTENT_FILTER_RECOVERY=true the 400 surfaces immediately", async () => {
    const r = await runFilterScenario({ failures: 1, accounts: "two" });
    assert.equal(r.errCode, "content_filter");
    assert.equal(r.calls, 1, "no retry, no failover");
  });

  it("CONTENT_FILTER_RECOVERY=false behaves exactly like unset", async () => {
    const r = await runFilterScenario({ failures: 1, accounts: "one", recovery: "false" });
    assert.equal(r.errCode, "content_filter");
    assert.equal(r.calls, 1);
  });

  it("a hard guardrail is never retried, even with recovery on", async () => {
    const r = await runFilterScenario({
      failures: 5,
      accounts: "two",
      recovery: "true",
      makeError: () => {
        const err = new GatewayError("blocked by guardrail", 400, "content_filter") as
          GatewayError & { isHardGuardrail?: boolean };
        err.isHardGuardrail = true;
        return err;
      },
    });
    assert.equal(r.errCode, "content_filter");
    assert.equal(r.calls, 1, "a deterministic guardrail block must not burn attempts");
  });

  it("a DLP policy rejection on attachments is never retried", async () => {
    const r = await runFilterScenario({
      failures: 5,
      accounts: "two",
      recovery: "true",
      makeError: () => new GatewayError("Rejected: DLP policy on attachment", 400, "content_filter"),
    });
    assert.equal(r.errCode, "content_filter");
    assert.equal(r.calls, 1, "DLP is deterministic, so retrying only costs latency");
  });

  // Default (`CONTENT_FILTER_SOFT_FAIL` unset): after the pool is exhausted the turn must NOT surface a
  // hard 400 — the client renders that as `retryable=false` and kills the whole conversation. It becomes a
  // normal assistant message that states the reply was blocked upstream and that the chat can continue.
  it("bounds failover, then soft-fails with a truthful notice instead of a 400", async () => {
    const r = await runFilterScenario({ failures: 99, accounts: "two", recovery: "true" });
    assert.equal(r.errCode, undefined, "pool-exhausted rejection must not abort the conversation");
    assert.ok(r.texts.length === 1, `expected exactly one notice, got ${JSON.stringify(r.texts)}`);
    assert.match(r.texts[0]!, /\[gateway\] Upstream content safety check blocked this reply/);
    assert.match(r.texts[0]!, /内容安全审核/);
    assert.ok(!r.texts[0]!.includes("SPRING"), "the notice must never carry generated content");
    assert.ok(r.calls <= 3, `bounded attempts, got ${r.calls}`);
  });

  it("CONTENT_FILTER_SOFT_FAIL=false restores the hard 400", async () => {
    const r = await runFilterScenario({ failures: 99, accounts: "two", recovery: "true", softFail: "false" });
    assert.equal(r.errCode, "content_filter");
    assert.ok(r.calls <= 3, `bounded attempts, got ${r.calls}`);
  });

  it("a hard guardrail never becomes a soft-fail notice", async () => {
    const r = await runFilterScenario({
      failures: 5,
      accounts: "one",
      recovery: "true",
      makeError: () => {
        const err = new GatewayError("blocked by BUILT_IN guardrail", 400, "content_filter") as
          GatewayError & { isHardGuardrail?: boolean };
        err.isHardGuardrail = true;
        return err;
      },
    });
    assert.equal(r.errCode, "content_filter", "deterministic guardrails still surface as errors");
  });
});

/**
 * A `warm_incremental` request only carries the incremental text on a reused upstream thread. A stochastic
 * filter on it used to skip every recovery stage and surface a 400 at once; it must now cold-replay on the
 * same account first, then fail over, exactly like a cold request.
 */
describe("content-filter recovery on a warm_incremental request", () => {
  it("single account: retries the same slot once as a cold replay and answers", async () => {
    const r = await runFilterScenario({ failures: 1, accounts: "one", recovery: "true", warm: true });
    assert.equal(r.errCode, undefined);
    assert.deepEqual(r.texts, ["SPRING"]);
    assert.equal(r.calls, 2);
    assert.equal(r.keys[0], r.keys[1], "the retry stays on the filtered account");
    assert.equal(r.seenOpts[0]?.forceColdReplay, undefined, "first attempt is the warm one");
    assert.equal(r.seenOpts[1]?.forceColdReplay, true, "the retry replays the full transcript, not the increment");
  });

  it("two accounts: a repeatedly filtered warm request is moved to the other account", async () => {
    const r = await runFilterScenario({ failures: 2, accounts: "two", recovery: "true", warm: true });
    assert.equal(r.errCode, undefined);
    assert.deepEqual(r.texts, ["SPRING"]);
    assert.equal(r.calls, 3);
    assert.equal(r.keys[0] === r.keys[2], false, "the warm request must eventually switch accounts");
  });

  it("recovery off: a filtered warm request still surfaces the 400 immediately", async () => {
    const r = await runFilterScenario({ failures: 1, accounts: "two", warm: true });
    assert.equal(r.errCode, "content_filter");
    assert.equal(r.calls, 1);
  });

  it("a hard guardrail on a warm request is never retried", async () => {
    const r = await runFilterScenario({
      failures: 5,
      accounts: "two",
      recovery: "true",
      warm: true,
      makeError: () => {
        const err = new GatewayError("blocked by guardrail", 400, "content_filter") as
          GatewayError & { isHardGuardrail?: boolean };
        err.isHardGuardrail = true;
        return err;
      },
    });
    assert.equal(r.errCode, "content_filter");
    assert.equal(r.calls, 1);
  });

  it("the gateway directive is stripped on a cold replay of a warm request", async () => {
    const r = await runFilterScenario({ failures: 1, accounts: "one", directive: true, warm: true });
    assert.equal(r.errCode, undefined);
    assert.equal(r.calls, 2);
    assert.equal(r.seenOpts[1]?.skipEffortDirective, true);
    assert.equal(r.seenOpts[1]?.forceColdReplay, true);
  });
});

/**
 * `soft_refusal_retry` covers the other half of "the model refused": a 0-tool local-device / identity
 * refusal ("running in the cloud with no connected devices"), which arrives as prose rather than a filter
 * error. The same-slot correction strips the conflicting system prompt; when that also gets refused the
 * only retry that can still change the outcome is another account.
 */
describe("soft-refusal recovery", () => {
  const softRefusalError = () =>
    Object.assign(new GatewayError("running in the cloud with no connected devices", 502, "soft_refusal_retry"), {});

  it("retries the same slot first, with the system prompt stripped", async () => {
    const r = await runFilterScenario({ failures: 1, accounts: "one", recovery: "true", makeError: softRefusalError });
    assert.equal(r.errCode, undefined);
    assert.deepEqual(r.texts, ["SPRING"]);
    assert.equal(r.calls, 2);
    assert.equal(r.keys[0], r.keys[1], "the cheap same-slot correction comes first");
    const retryOpts = r.seenOpts[1]!;
    assert.equal(retryOpts.isSoftRefusalRetry, true, "marked as a soft-refusal correction");
    assert.equal(retryOpts.forceStripSystemPrompt, true, "the conflicting product prompt is stripped");
  });

  it("switches accounts when the same-slot correction is refused again", async () => {
    const r = await runFilterScenario({ failures: 2, accounts: "two", recovery: "true", makeError: softRefusalError });
    assert.equal(r.errCode, undefined);
    assert.deepEqual(r.texts, ["SPRING"]);
    assert.equal(r.calls, 3);
    assert.equal(r.keys[2] === r.keys[1], false, "the second refusal must move to another account");
  });

  it("never switches accounts when recovery is off", async () => {
    const r = await runFilterScenario({ failures: 2, accounts: "two", makeError: softRefusalError });
    assert.equal(r.errCode, "soft_refusal_retry");
    assert.equal(r.calls, 2, "same-slot correction only; no failover without CONTENT_FILTER_RECOVERY");
    assert.equal(new Set(r.keys).size, 1);
  });

  it("never switches accounts when there is no other account to switch to", async () => {
    const r = await runFilterScenario({ failures: 2, accounts: "one", recovery: "true", makeError: softRefusalError });
    assert.equal(r.errCode, "soft_refusal_retry");
    assert.equal(new Set(r.keys).size, 1, "re-leasing the only account would only burn latency");
  });
});

/**
 * `directive_strip_retry`: the gateway appends its own reasoning directive (`-max` / task-lane effort tiers).
 * If the filter rejects a request that carried it, the first recovery is to resend the SAME request without
 * that gateway-added text (thinking effort unchanged). It is not gated by `CONTENT_FILTER_RECOVERY`, and it
 * only fires when a directive was actually on the request.
 */
describe("gateway-directive strip recovery", () => {
  it("retries once without the gateway directive on the same account, even with recovery off", async () => {
    resetRecoveryMetrics();
    const r = await runFilterScenario({ failures: 1, accounts: "one", directive: true });
    assert.equal(r.errCode, undefined);
    assert.deepEqual(r.texts, ["SPRING"]);
    assert.equal(r.calls, 2);
    assert.equal(r.keys[0], r.keys[1], "the strip retry stays on the account that was filtered");
    assert.equal(r.seenOpts[0]?.skipEffortDirective, undefined, "first attempt carries the directive");
    assert.equal(r.seenOpts[1]?.skipEffortDirective, true, "the retry drops the gateway directive");
    const m = recoveryMetricsSnapshot();
    assert.equal(m.byEvent.directive_strip_retry, 1, "the strip retry is counted exactly once");
    assert.ok(Object.keys(m.bySlot).length >= 1, "and attributed to the slot it ran on");
  });

  it("does not retry when the request carried no gateway directive", async () => {
    const r = await runFilterScenario({ failures: 1, accounts: "one" });
    assert.equal(r.errCode, "content_filter");
    assert.equal(r.calls, 1, "nothing to strip, so a retry would only burn an upstream call");
  });

  it("never retries a hard guardrail, even when a directive was present", async () => {
    const r = await runFilterScenario({
      failures: 5,
      accounts: "two",
      recovery: "true",
      directive: true,
      makeError: () => {
        const err = new GatewayError("blocked by guardrail", 400, "content_filter") as
          GatewayError & { isHardGuardrail?: boolean };
        err.isHardGuardrail = true;
        return err;
      },
    });
    assert.equal(r.errCode, "content_filter");
    assert.equal(r.calls, 1);
  });

  it("keeps the directive off for later attempts, including an account failover", async () => {
    resetRecoveryMetrics();
    const r = await runFilterScenario({ failures: 3, accounts: "two", recovery: "true", directive: true });
    assert.equal(r.errCode, undefined);
    assert.deepEqual(r.texts, ["SPRING"]);
    assert.equal(r.calls, 4);
    assert.equal(r.keys[3] === r.keys[0], false, "the last attempt moved to the other account");
    const m = recoveryMetricsSnapshot();
    assert.equal(m.byEvent.directive_strip_retry, 1);
    assert.ok((m.byEvent.stochastic_filter_failover ?? 0) >= 1, "the account failover is counted");
    for (const o of r.seenOpts.slice(1)) {
      assert.equal(o?.skipEffortDirective, true, "every retry after the first filter hit omits the directive");
    }
  });
});

/**
 * `thinking_only_retry`: the upstream burned its reasoning budget and stopped before answering. The in-gateway
 * continuation must not re-attach the gateway's effort directive (it contradicts the "answer now" hint and made
 * every `-max` retry cost another 60-100s), but the first attempt keeps it.
 */
describe("thinking-only continuation drops the gateway effort directive", () => {
  const thinkingOnly = () => new GatewayError("AWS Quick stopped after thinking without producing text or tool calls.", 502, "thinking_only_retry");

  it("first attempt carries the directive, the continuation retry omits it, and the turn still answers", async () => {
    resetRecoveryMetrics();
    const r = await runFilterScenario({ failures: 1, accounts: "one", directive: true, makeError: thinkingOnly });
    assert.equal(r.errCode, undefined);
    assert.deepEqual(r.texts, ["SPRING"]);
    assert.equal(r.calls, 2);
    assert.equal(r.keys[0], r.keys[1], "the continuation stays on the same account");
    assert.equal(r.seenOpts[0]?.skipEffortDirective, undefined, "first attempt keeps the requested effort directive");
    assert.equal(r.seenOpts[1]?.skipEffortDirective, true, "the continuation drops it");
    assert.equal(recoveryMetricsSnapshot().byEvent.thinking_only_retry, 1);
  });

  it("the second continuation retry also omits the directive", async () => {
    resetRecoveryMetrics();
    const r = await runFilterScenario({ failures: 2, accounts: "one", directive: true, makeError: thinkingOnly });
    assert.equal(r.errCode, undefined);
    assert.deepEqual(r.texts, ["SPRING"]);
    assert.equal(r.calls, 3);
    assert.equal(r.seenOpts[0]?.skipEffortDirective, undefined);
    assert.equal(r.seenOpts[1]?.skipEffortDirective, true);
    assert.equal(r.seenOpts[2]?.skipEffortDirective, true);
    assert.equal(recoveryMetricsSnapshot().byEvent.thinking_only_retry, 2);
  });
});

describe("blocked cloud sandbox tool: fresh-account failover before the soft-fail", () => {
  it("moves to another account once the same-slot retries are spent, and answers normally", async () => {
    const { createCloudToolBlockedError } = await import("../src/core/stream/cloud-tool-guard.js");
    const r = await runFilterScenario({
      failures: 3,
      accounts: "two",
      makeError: () =>
        createCloudToolBlockedError({ toolName: "run_python", reason: "blocked", reasonKind: "sandbox_tool", retryablePlainChat: true }),
    });
    assert.equal(r.errCode, undefined);
    assert.deepEqual(r.texts, ["SPRING"]);
    assert.equal(r.calls, 4, "3 blocked attempts on the first account, then 1 answered attempt on a fresh one");
    assert.notEqual(r.keys[3], r.keys[0], "the final attempt must land on another account");
  });

  it("CLOUD_TOOL_BLOCK_FAILOVERS=0 skips the extra account and soft-fails right away", async () => {
    const { createCloudToolBlockedError } = await import("../src/core/stream/cloud-tool-guard.js");
    const prev = process.env.CLOUD_TOOL_BLOCK_FAILOVERS;
    process.env.CLOUD_TOOL_BLOCK_FAILOVERS = "0";
    try {
      const r = await runFilterScenario({
        failures: 99,
        accounts: "two",
        makeError: () =>
          createCloudToolBlockedError({ toolName: "run_python", reason: "blocked", reasonKind: "sandbox_tool", retryablePlainChat: true }),
      });
      assert.equal(r.errCode, undefined);
      assert.equal(r.calls, 3);
      assert.match(r.texts[0] ?? "", /\[gateway\]/);
    } finally {
      if (prev === undefined) delete process.env.CLOUD_TOOL_BLOCK_FAILOVERS;
      else process.env.CLOUD_TOOL_BLOCK_FAILOVERS = prev;
    }
  });
});

describe("slot content-filter strikes (health score)", () => {
  async function makePool() {
    const { UpstreamKeyPool } = await import("../src/core/key-pool.js");
    return new UpstreamKeyPool({
      quickTokens: [KEY_A],
      disabledQuickTokens: [],
      keyLabels: {},
      keyProxies: {},
      keyAddedAt: {},
      keyAutoDisabled: {},
      keyCooldownMs: 30_000,
      lbStrategy: "quota-aware",
      sessionAffinityEnabled: false,
      sessionAffinityTtlMs: 3_600_000,
      autoDisableExhaustedKeys: true,
      incognitoMode: true,
      autoEnsureCodingAgent: false,
    } as unknown as ConstructorParameters<typeof UpstreamKeyPool>[0]);
  }

  it("cools the slot only once the strike threshold is reached, and never disables it", async () => {
    const pool = await makePool();
    assert.equal(pool.reportContentFilterStrike(KEY_A, 3, 60_000), false);
    assert.equal(pool.reportContentFilterStrike(KEY_A, 3, 60_000), false);
    assert.equal(pool.statusSnapshot()[0]?.cooldownRemainingMs, 0, "below the threshold the slot stays fully available");
    assert.equal(pool.reportContentFilterStrike(KEY_A, 3, 60_000), true);
    const snap = pool.statusSnapshot()[0];
    assert.ok((snap?.cooldownRemainingMs ?? 0) > 30_000, "threshold reached -> short cooldown");
    assert.equal(snap?.enabled, true, "a filter streak must never disable the account");
  });

  it("a successful turn clears the strike streak", async () => {
    const pool = await makePool();
    pool.reportContentFilterStrike(KEY_A, 2, 60_000);
    const lease = pool.leaseSpecificKey(KEY_A, false) as { markSuccess: () => void; release: () => void } | undefined;
    assert.ok(lease, "lease must be available");
    lease.markSuccess();
    lease.release();
    assert.equal(pool.reportContentFilterStrike(KEY_A, 2, 60_000), false, "streak restarted from zero after the success");
  });
});
