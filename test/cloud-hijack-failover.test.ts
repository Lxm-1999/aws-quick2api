import assert from "node:assert/strict";
import { describe, it } from "node:test";

type Outcome = {
  texts: string[];
  calls: number;
  errCode?: string;
  leaseKeys: string[];
  seenOpts: Array<Record<string, unknown> | undefined>;
};

/**
 * The first leased account is "bad": every attempt on it is hijacked by a cloud tool. Any other account answers.
 * The fixture reports the gateway effort directive as used on every attempt that does not skip it, like the real lane.
 */
async function runScenario(opts: { accounts: number; tools: boolean; failoversEnv?: string }): Promise<Outcome> {
  const { executeTurnWithPoolCore } = await import("../src/core/engine/turn-failover.js");
  const { UpstreamKeyPool } = await import("../src/core/key-pool.js");
  const { WarmSessionPool } = await import("../src/core/warm-session-pool.js");
  const { GatewayError } = await import("../src/core/types.js");

  const prevEnv = process.env.CLOUD_TOOL_HIJACK_FAILOVERS;
  if (opts.failoversEnv === undefined) delete process.env.CLOUD_TOOL_HIJACK_FAILOVERS;
  else process.env.CLOUD_TOOL_HIJACK_FAILOVERS = opts.failoversEnv;
  try {
    const quickTokens = Array.from(
      { length: opts.accounts },
      (_, i) => `web:unit-test-web-id-${i}|mbtc-fake-cookie-unit-${i}|aws-ds-access-token=unit-tok-${i}`,
    );
    const pool = new UpstreamKeyPool({
      quickTokens,
      disabledQuickTokens: [],
      keyLabels: {},
      keyProxies: {},
      keyAddedAt: {},
      keyAutoDisabled: {},
      keyCooldownMs: 30_000,
      lbStrategy: "quota-aware",
      sessionAffinityEnabled: true,
      sessionAffinityTtlMs: 3_600_000,
      autoDisableExhaustedKeys: true,
      incognitoMode: true,
      autoEnsureCodingAgent: false,
    } as unknown as ConstructorParameters<typeof UpstreamKeyPool>[0]);
    const out: Outcome = { texts: [], calls: 0, leaseKeys: [], seenOpts: [] };
    let badKey: string | undefined;
    const turn = {
      requestedModel: "quick-smart",
      stream: true,
      systemPrompt: "",
      fullTranscriptText: "Count the primes below 100.",
      incrementalUserText: "Count the primes below 100.",
      tools: opts.tools
        ? [{ name: "Read", description: "Read a file", parameters: { type: "object", properties: { file_path: { type: "string" } }, required: ["file_path"] } }]
        : [],
      toolChoice: "auto" as const,
      trailingToolResults: [],
      estimatedInputTokens: 16,
      rawBody: {},
    };
    const deps = {
      warmPool: new WarmSessionPool({}),
      autoEnsureCodingAgent: false,
      getAutoEnsureFailure: () => undefined,
      ensureCodingAgentForKey: async () => undefined,
      scheduleStandbyWarmup: () => {},
      executeTurnWithLease: async function* (
        _t: unknown, lease: { apiKey: string }, _inc: unknown, _onExecMeta: unknown, _agentId: unknown, _kp: unknown,
        attemptOpts?: Record<string, unknown> & { onEffortDirectiveUsed?: () => void },
      ) {
        out.calls += 1;
        out.leaseKeys.push(lease.apiKey);
        out.seenOpts.push(attemptOpts ? { ...attemptOpts } : undefined);
        if (!attemptOpts?.skipEffortDirective) attemptOpts?.onEffortDirectiveUsed?.();
        if (badKey === undefined) badKey = lease.apiKey;
        if (lease.apiKey === badKey) {
          throw new GatewayError(
            "AWS Quick smart mode invoked cloud tool 'recall_memories' instead of client <tool_call>.",
            502,
            "cloud_tool_hijack",
          );
        }
        yield { type: "text", text: "FAILOVER_OK" };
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
        if ((ev as { type: string }).type === "text") out.texts.push((ev as { text: string }).text);
      }
    } catch (e) {
      out.errCode = (e as { code?: string }).code;
    }
    return out;
  } finally {
    if (prevEnv === undefined) delete process.env.CLOUD_TOOL_HIJACK_FAILOVERS;
    else process.env.CLOUD_TOOL_HIJACK_FAILOVERS = prevEnv;
  }
}

describe("cloud_tool_hijack account failover", () => {
  it("client-tool turn: same-account retries are spent, then a fresh account answers (the reported failure)", async () => {
    const r = await runScenario({ accounts: 2, tools: true });
    assert.equal(r.errCode, undefined, "a hijack that survives the same-slot retries must not surface to the client");
    assert.deepEqual(r.texts, ["FAILOVER_OK"]);
    // bad account: initial + Stage 3 + Stage 3c; then the fresh account answers first time.
    assert.equal(r.calls, 4);
    assert.notEqual(r.leaseKeys[3], r.leaseKeys[0], "the last attempt must run on a different account");
  });

  it("the gateway effort directive is dropped from the first hijack retry onward, same model and effort", async () => {
    const r = await runScenario({ accounts: 2, tools: true });
    assert.equal(r.seenOpts[0]?.skipEffortDirective, undefined, "attempt 1 keeps the requested effort directive");
    for (const o of r.seenOpts.slice(1)) {
      assert.equal(o?.skipEffortDirective, true, "retries and the failover attempt must not carry the directive");
      assert.equal(o?.overrideThinkingEffort, undefined, "thinking effort must never be downgraded");
    }
  });

  it("plain-chat turn: Stage 3 retry only, then failover (3 attempts)", async () => {
    const r = await runScenario({ accounts: 2, tools: false });
    assert.equal(r.errCode, undefined);
    assert.deepEqual(r.texts, ["FAILOVER_OK"]);
    assert.equal(r.calls, 3);
    assert.notEqual(r.leaseKeys[2], r.leaseKeys[0]);
  });

  it("CLOUD_TOOL_HIJACK_FAILOVERS=0 restores the previous behavior: the hijack is thrown", async () => {
    const r = await runScenario({ accounts: 2, tools: true, failoversEnv: "0" });
    assert.equal(r.errCode, "cloud_tool_hijack");
    assert.equal(r.calls, 3);
  });

  it("a single-account pool has nothing to fail over to: the hijack is thrown after the same-slot retries", async () => {
    const r = await runScenario({ accounts: 1, tools: true });
    assert.equal(r.errCode, "cloud_tool_hijack");
    assert.equal(r.calls, 3);
  });
});
