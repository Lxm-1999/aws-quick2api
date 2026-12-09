import assert from "node:assert/strict";
import { describe, it } from "node:test";

type Outcome = { texts: string[]; calls: number; errCode?: string; seenOpts: Array<Record<string, unknown> | undefined> };

async function runScenario(blocksBeforeSuccess: number, opts: { retryable?: boolean; env?: string; reasonKind?: string } = {}): Promise<Outcome> {
  const { executeTurnWithPoolCore } = await import("../src/core/engine/turn-failover.js");
  const { UpstreamKeyPool } = await import("../src/core/key-pool.js");
  const { WarmSessionPool } = await import("../src/core/warm-session-pool.js");
  const { createCloudToolBlockedError } = await import("../src/core/stream/cloud-tool-guard.js");

  const prevEnv = process.env.CLOUD_SANDBOX_PLAIN_CHAT_RETRIES;
  if (opts.env === undefined) delete process.env.CLOUD_SANDBOX_PLAIN_CHAT_RETRIES;
  else process.env.CLOUD_SANDBOX_PLAIN_CHAT_RETRIES = opts.env;
  try {
    const pool = new UpstreamKeyPool({
      quickTokens: ["web:unit-test-web-id|mbtc-fake-cookie-unit|aws-ds-access-token=unit-tok"],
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
    const out: Outcome = { texts: [], calls: 0, seenOpts: [] };
    const turn = {
      requestedModel: "quick-balanced",
      stream: true,
      systemPrompt: "",
      fullTranscriptText: "For how many positive integers n <= 1000 is n^2 + n + 41 composite?",
      incrementalUserText: "For how many positive integers n <= 1000 is n^2 + n + 41 composite?",
      tools: [],
      toolChoice: "auto" as const,
      trailingToolResults: [],
      estimatedInputTokens: 32,
      rawBody: {},
    };
    const deps = {
      warmPool: new WarmSessionPool({}),
      autoEnsureCodingAgent: false,
      getAutoEnsureFailure: () => undefined,
      ensureCodingAgentForKey: async () => undefined,
      scheduleStandbyWarmup: () => {},
      executeTurnWithLease: async function* (
        _t: unknown, _lease: unknown, _inc: unknown, _onExecMeta: unknown, _agentId: unknown, _kp: unknown,
        attemptOpts?: Record<string, unknown>,
      ) {
        out.calls += 1;
        out.seenOpts.push(attemptOpts ? { ...attemptOpts } : undefined);
        if (out.calls <= blocksBeforeSuccess) {
          throw createCloudToolBlockedError({
            toolName: "run_python",
            reason: "blocked",
            reasonKind: (opts.reasonKind ?? "sandbox_tool") as "sandbox_tool",
            retryablePlainChat: opts.retryable ?? true,
          });
        }
        yield { type: "text", text: "RETRY_OK" };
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
    if (prevEnv === undefined) delete process.env.CLOUD_SANDBOX_PLAIN_CHAT_RETRIES;
    else process.env.CLOUD_SANDBOX_PLAIN_CHAT_RETRIES = prevEnv;
  }
}

describe("Stage 3b cloud sandbox plain-chat retry", () => {
  it("default: recovers after two consecutive run_python blocks (3 attempts total)", async () => {
    const r = await runScenario(2);
    assert.equal(r.errCode, undefined);
    assert.deepEqual(r.texts, ["RETRY_OK"]);
    assert.equal(r.calls, 3);
    for (const o of r.seenOpts.slice(1)) {
      assert.equal(o?.forceDisableCloudToolsNote, true, "retries must carry the no-tools note");
      assert.equal(o?.overrideThinkingEffort, undefined, "retries must keep the caller's thinking effort");
      assert.equal(o?.overridePromptText, undefined, "retries must not rewrite the prompt");
    }
  });

  it("default: gives up after 2 retries and surfaces cloud_tool_blocked", async () => {
    const r = await runScenario(99);
    assert.equal(r.errCode, "cloud_tool_blocked");
    assert.equal(r.calls, 3);
  });

  it("CLOUD_SANDBOX_PLAIN_CHAT_RETRIES=1 restores the previous single-retry behavior", async () => {
    const r = await runScenario(2, { env: "1" });
    assert.equal(r.errCode, "cloud_tool_blocked");
    assert.equal(r.calls, 2);
  });

  it("CLOUD_SANDBOX_PLAIN_CHAT_RETRIES=0 disables the retry", async () => {
    const r = await runScenario(1, { env: "0" });
    assert.equal(r.errCode, "cloud_tool_blocked");
    assert.equal(r.calls, 1);
  });

  it("non-retryable blocks (path violations) never retry", async () => {
    const r = await runScenario(1, { retryable: false, reasonKind: "path_violation" });
    assert.equal(r.errCode, "cloud_tool_blocked");
    assert.equal(r.calls, 1);
  });
});
