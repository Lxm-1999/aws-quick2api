import assert from "node:assert/strict";
import { describe, it } from "node:test";

type Outcome = { texts: string[]; calls: number; errCode?: string; seenOpts: Array<Record<string, unknown> | undefined> };

async function runScenario(blocksBeforeSuccess: number, opts: { retryable?: boolean; env?: string; reasonKind?: string; tools?: boolean; firstHijack?: boolean; softFail?: string; preamble?: "text" | "tool_call" } = {}): Promise<Outcome> {
  const { executeTurnWithPoolCore } = await import("../src/core/engine/turn-failover.js");
  const { UpstreamKeyPool } = await import("../src/core/key-pool.js");
  const { WarmSessionPool } = await import("../src/core/warm-session-pool.js");
  const { createCloudToolBlockedError } = await import("../src/core/stream/cloud-tool-guard.js");
  const { GatewayError } = await import("../src/core/types.js");

  const prevEnv = process.env.CLOUD_SANDBOX_PLAIN_CHAT_RETRIES;
  if (opts.env === undefined) delete process.env.CLOUD_SANDBOX_PLAIN_CHAT_RETRIES;
  else process.env.CLOUD_SANDBOX_PLAIN_CHAT_RETRIES = opts.env;
  const prevSoft = process.env.CLOUD_TOOL_BLOCK_SOFT_FAIL;
  if (opts.softFail === undefined) delete process.env.CLOUD_TOOL_BLOCK_SOFT_FAIL;
  else process.env.CLOUD_TOOL_BLOCK_SOFT_FAIL = opts.softFail;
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
      tools: opts.tools
        ? [{ name: "Read", description: "Read a file", parameters: { type: "object", properties: { file_path: { type: "string" } }, required: ["file_path"] } }]
        : [],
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
        if (opts.firstHijack && out.calls === 1) {
          throw new GatewayError("AWS Quick smart mode invoked cloud tool 'run_python' instead of client <tool_call>.", 502, "cloud_tool_hijack");
        }
        if (out.calls <= blocksBeforeSuccess) {
          // Streamed output that reached the client BEFORE the upstream cloud tool was blocked.
          if (opts.preamble === "text") yield { type: "text", text: "PREAMBLE" };
          if (opts.preamble === "tool_call") yield { type: "tool_call_start", index: 0, id: "call_x", name: "Read" };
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
    if (prevSoft === undefined) delete process.env.CLOUD_TOOL_BLOCK_SOFT_FAIL;
    else process.env.CLOUD_TOOL_BLOCK_SOFT_FAIL = prevSoft;
  }
}

/** Retries spent on a blocked sandbox tool: the turn ends normally with a gateway notice instead of a hard 403. */
function assertSoftFailed(r: Outcome, calls: number): void {
  assert.equal(r.errCode, undefined, "exhausted sandbox-tool blocks must end the turn normally, not abort with 403");
  assert.equal(r.texts.length, 1);
  assert.match(r.texts[0] ?? "", /\[gateway\][\s\S]*'run_python'/);
  assert.equal(r.calls, calls);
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

  it("default: after 2 retries the turn soft-fails with a gateway notice instead of a 403", async () => {
    const r = await runScenario(99);
    assertSoftFailed(r, 3);
  });

  it("CLOUD_TOOL_BLOCK_SOFT_FAIL=false restores the hard 403 once retries are spent", async () => {
    const r = await runScenario(99, { softFail: "false" });
    assert.equal(r.errCode, "cloud_tool_blocked");
    assert.deepEqual(r.texts, []);
    assert.equal(r.calls, 3);
  });

  it("CLOUD_SANDBOX_PLAIN_CHAT_RETRIES=1 restores the previous single-retry behavior", async () => {
    const r = await runScenario(2, { env: "1" });
    assertSoftFailed(r, 2);
  });

  it("CLOUD_SANDBOX_PLAIN_CHAT_RETRIES=0 disables the retry", async () => {
    const r = await runScenario(1, { env: "0" });
    assertSoftFailed(r, 1);
  });

  it("non-retryable blocks (path violations) never retry", async () => {
    const r = await runScenario(1, { retryable: false, reasonKind: "path_violation" });
    assert.equal(r.errCode, "cloud_tool_blocked");
    assert.equal(r.calls, 1);
  });
});

describe("Stage 3c cloud sandbox retry on client-tool turns", () => {
  it("recovers after two blocks with hijack-retry wiring, never the no-tools note", async () => {
    const r = await runScenario(2, { tools: true });
    assert.equal(r.errCode, undefined);
    assert.deepEqual(r.texts, ["RETRY_OK"]);
    assert.equal(r.calls, 3);
    for (const o of r.seenOpts.slice(1)) {
      assert.equal(o?.isHijackRetry, true);
      assert.equal(o?.forceDisableCloudToolsNote, undefined);
      assert.equal(o?.forceStripSystemPrompt, undefined, "no strip unless Stage 3 stripped");
    }
  });

  it("hijack retry blocked again (the reported failure) is recovered and keeps Stage 3 strip choice", async () => {
    const r = await runScenario(2, { tools: true, firstHijack: true });
    assert.equal(r.errCode, undefined);
    assert.deepEqual(r.texts, ["RETRY_OK"]);
    assert.equal(r.calls, 3);
    assert.equal(r.seenOpts[2]?.isHijackRetry, true);
    assert.equal(r.seenOpts[2]?.forceStripSystemPrompt, true);
  });

  it("after the shared budget the turn soft-fails with a gateway notice instead of a 403", async () => {
    const r = await runScenario(99, { tools: true });
    assertSoftFailed(r, 3);
  });

  it("CLOUD_TOOL_BLOCK_SOFT_FAIL=false restores the hard 403 on tool turns", async () => {
    const r = await runScenario(99, { tools: true, softFail: "false" });
    assert.equal(r.errCode, "cloud_tool_blocked");
    assert.equal(r.calls, 3);
  });

  it("CLOUD_SANDBOX_PLAIN_CHAT_RETRIES=0 disables it", async () => {
    const r = await runScenario(1, { tools: true, env: "0" });
    assertSoftFailed(r, 1);
  });

  it("Stage 3 hijack retry counts against the budget: persistent blocks stop at 3 attempts", async () => {
    const r = await runScenario(99, { tools: true, firstHijack: true });
    assertSoftFailed(r, 3);
  });

  it("CLOUD_SANDBOX_PLAIN_CHAT_RETRIES=1 keeps only the Stage 3 hijack retry on tool turns", async () => {
    const r = await runScenario(99, { tools: true, firstHijack: true, env: "1" });
    assertSoftFailed(r, 2);
  });

  it("non-retryable blocks never retry on tool turns", async () => {
    const r = await runScenario(1, { tools: true, retryable: false, reasonKind: "path_violation" });
    assert.equal(r.errCode, "cloud_tool_blocked");
    assert.equal(r.calls, 1);
  });
});

describe("cloud sandbox block after streamed preamble text (req_6d39923bb8)", () => {
  it("tool turn: preamble text streamed before the block does not disable the retry", async () => {
    const r = await runScenario(2, { tools: true, preamble: "text" });
    assert.equal(r.errCode, undefined, "preamble text alone must not turn a recoverable block into a 403");
    assert.equal(r.calls, 3);
    assert.equal(r.texts[r.texts.length - 1], "RETRY_OK");
    // Streaming cannot retract sent text: every retry must start after a paragraph boundary, never glued on.
    const joined = r.texts.join("");
    assert.ok(!/PREAMBLEPREAMBLE/.test(joined) && !joined.includes("PREAMBLERETRY_OK"), `retried output glued to preamble: ${JSON.stringify(joined)}`);
    assert.ok(joined.endsWith("PREAMBLE\n\nRETRY_OK"), `missing boundary before retry output: ${JSON.stringify(joined)}`);
  });

  it("plain chat: preamble text streamed before the block does not disable the retry", async () => {
    const r = await runScenario(2, { preamble: "text" });
    assert.equal(r.errCode, undefined);
    assert.equal(r.calls, 3);
    assert.equal(r.texts[r.texts.length - 1], "RETRY_OK");
    const joined = r.texts.join("");
    assert.ok(!/PREAMBLEPREAMBLE/.test(joined) && !joined.includes("PREAMBLERETRY_OK"), `retried output glued to preamble: ${JSON.stringify(joined)}`);
    assert.ok(joined.endsWith("PREAMBLE\n\nRETRY_OK"), `missing boundary before retry output: ${JSON.stringify(joined)}`);
  });

  it("tool turn: exhausted retries after preamble text soft-fail instead of a 403", async () => {
    const r = await runScenario(99, { tools: true, preamble: "text" });
    assert.equal(r.errCode, undefined, "must soft-fail, not abort the client's task loop");
    assert.equal(r.calls, 3);
    assert.match(r.texts[r.texts.length - 1] ?? "", /\[gateway\][\s\S]*'run_python'/);
  });

  it("tool turn: once a client tool call was streamed the block stays a hard 403 (no half-delivered tool call)", async () => {
    const r = await runScenario(1, { tools: true, preamble: "tool_call" });
    assert.equal(r.errCode, "cloud_tool_blocked");
    assert.equal(r.calls, 1, "no retry may follow a streamed client tool call");
  });
});
