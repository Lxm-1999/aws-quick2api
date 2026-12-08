import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import {
  TASK_LANE_ANCHOR_DEFAULT_NAME,
  TASK_LANE_ANCHOR_PROMPT,
  clearAllScheduledAnchorCaches,
  ensureScheduledAnchor,
  listScheduledAgentsDetailed,
  resolveAnchorThinkingEffort,
} from "../src/aws-quick/scheduled-anchor.js";

const fakeCred = {
  issuerUrl: "https://oidc.us-east-1.amazonaws.com",
  clientId: "cid-anchor-effort",
  clientSecret: "cs-anchor-effort",
  refreshToken: "rt-anchor-effort",
  accessToken: "at-anchor-effort",
  expiresAt: Date.now() + 3_600_000,
  region: "us-east-1",
  wsHost: "chat.us-east-1.quick.aws.com",
};

interface RpcFrame {
  type: string;
  payload: Record<string, unknown>;
}

function frameResponse(frames: unknown[]): Response {
  return new Response(
    JSON.stringify({
      eventResponse: { invokeAgentResponse: { statusCode: 200, body: { frames } } },
    }),
    { status: 200, headers: { "content-type": "application/json" } },
  );
}

/** Stubs `globalThis.fetch` (no real network) and records every ws-rpc frame the code sends. */
function installRpcStub(existingAgents: Array<Record<string, unknown>>): { sent: RpcFrame[] } {
  const sent: RpcFrame[] = [];
  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    const outer = JSON.parse(String(init?.body ?? "{}")) as {
      eventBody?: { invokeAgent?: { body?: RpcFrame } };
    };
    const frame = outer.eventBody?.invokeAgent?.body as RpcFrame;
    sent.push(frame);
    if (frame.type === "get_agent_configs") {
      return frameResponse([{ type: "agent_configs", payload: { agents: existingAgents, has_more: false } }]);
    }
    if (frame.type === "create_agent") {
      return frameResponse([{ type: "agent_config_updated", payload: { success: true, agent: { id: "anchor-new" } } }]);
    }
    if (frame.type === "update_agent_config") {
      return frameResponse([{ type: "agent_config_updated", payload: { success: true } }]);
    }
    return frameResponse([]);
  }) as typeof fetch;
  return { sent };
}

function anchorAgent(thinkingEffort: string | undefined): Record<string, unknown> {
  return {
    id: "anchor-1",
    name: TASK_LANE_ANCHOR_DEFAULT_NAME,
    type: "scheduled",
    visible: true,
    enabled: true,
    prompt_override: TASK_LANE_ANCHOR_PROMPT,
    use_memory: false,
    tool_policy: { rules: [], default: "deny" },
    skill_mode: "none",
    ...(thinkingEffort === undefined ? {} : { thinking_effort: thinkingEffort }),
  };
}

describe("scheduled anchor thinking_effort sync (TASK_LANE_ANCHOR_EFFORT)", () => {
  const origFetch = globalThis.fetch;
  const savedEnv: Record<string, string | undefined> = {};
  const envKeys = ["TASK_LANE_ANCHOR_EFFORT", "TASK_LANE_ANCHOR_PROMPT", "TASK_LANE_ANCHOR_NAME"];

  beforeEach(() => {
    for (const k of envKeys) {
      savedEnv[k] = process.env[k];
      delete process.env[k];
    }
    clearAllScheduledAnchorCaches();
  });

  afterEach(() => {
    globalThis.fetch = origFetch;
    for (const k of envKeys) {
      if (savedEnv[k] === undefined) delete process.env[k];
      else process.env[k] = savedEnv[k];
    }
    clearAllScheduledAnchorCaches();
  });

  it("resolveAnchorThinkingEffort: default max; valid values sync; off/invalid disable sync", () => {
    assert.deepEqual(resolveAnchorThinkingEffort(), { effort: "max", sync: true });
    process.env.TASK_LANE_ANCHOR_EFFORT = "  ";
    assert.deepEqual(resolveAnchorThinkingEffort(), { effort: "max", sync: true });
    for (const v of ["low", "medium", "high", "max"]) {
      process.env.TASK_LANE_ANCHOR_EFFORT = v.toUpperCase();
      assert.deepEqual(resolveAnchorThinkingEffort(), { effort: v, sync: true });
    }
    process.env.TASK_LANE_ANCHOR_EFFORT = "off";
    assert.deepEqual(resolveAnchorThinkingEffort(), { effort: "off", sync: false });
    process.env.TASK_LANE_ANCHOR_EFFORT = "ultra";
    assert.deepEqual(resolveAnchorThinkingEffort(), { effort: "off", sync: false });
  });

  it("listScheduledAgentsDetailed reads server-side thinking_effort into thinkingEffort", async () => {
    installRpcStub([anchorAgent("High"), { id: "other", name: "x", type: "scheduled" }]);
    const { agents } = await listScheduledAgentsDetailed(fakeCred);
    assert.equal(agents[0]!.thinkingEffort, "high");
    assert.equal(agents[1]!.thinkingEffort, undefined);
  });

  it("creates the anchor with thinking_effort max by default", async () => {
    const { sent } = installRpcStub([]);
    const res = await ensureScheduledAnchor(fakeCred);
    assert.equal(res.created, true);
    const create = sent.find((f) => f.type === "create_agent");
    assert.ok(create, "create_agent must be sent");
    assert.equal(create.payload.thinking_effort, "max");
  });

  it("does not update when the existing anchor is already max", async () => {
    const { sent } = installRpcStub([anchorAgent("max")]);
    const res = await ensureScheduledAnchor(fakeCred);
    assert.deepEqual(res, { agentId: "anchor-1", name: TASK_LANE_ANCHOR_DEFAULT_NAME, created: false, repaired: false });
    assert.equal(sent.filter((f) => f.type === "update_agent_config").length, 0);
    assert.equal(sent.filter((f) => f.type === "create_agent").length, 0);
  });

  it("repairs a mismatched thinking_effort via update_agent_config and reports repaired=true", async () => {
    const { sent } = installRpcStub([anchorAgent("off")]);
    const res = await ensureScheduledAnchor(fakeCred);
    assert.deepEqual(res, { agentId: "anchor-1", name: TASK_LANE_ANCHOR_DEFAULT_NAME, created: false, repaired: true });
    const updates = sent.filter((f) => f.type === "update_agent_config");
    assert.equal(updates.length, 1);
    assert.deepEqual(updates[0]!.payload, { agent_id: "anchor-1", updates: { thinking_effort: "max" } });
  });

  it("honors a custom valid TASK_LANE_ANCHOR_EFFORT (create + repair)", async () => {
    process.env.TASK_LANE_ANCHOR_EFFORT = "high";
    const created = installRpcStub([]);
    await ensureScheduledAnchor(fakeCred);
    assert.equal(created.sent.find((f) => f.type === "create_agent")!.payload.thinking_effort, "high");

    clearAllScheduledAnchorCaches();
    const repaired = installRpcStub([anchorAgent("max")]);
    const res = await ensureScheduledAnchor(fakeCred);
    assert.equal(res.repaired, true);
    assert.deepEqual(repaired.sent.find((f) => f.type === "update_agent_config")!.payload, {
      agent_id: "anchor-1",
      updates: { thinking_effort: "high" },
    });
  });

  it("TASK_LANE_ANCHOR_EFFORT=off or invalid leaves an existing anchor untouched and creates with off", async () => {
    for (const value of ["off", "bogus"]) {
      process.env.TASK_LANE_ANCHOR_EFFORT = value;
      clearAllScheduledAnchorCaches();
      const existing = installRpcStub([anchorAgent("max")]);
      const res = await ensureScheduledAnchor(fakeCred);
      assert.equal(res.repaired, false, `value=${value}`);
      assert.equal(existing.sent.filter((f) => f.type === "update_agent_config").length, 0, `value=${value}`);

      clearAllScheduledAnchorCaches();
      const fresh = installRpcStub([]);
      await ensureScheduledAnchor(fakeCred);
      assert.equal(fresh.sent.find((f) => f.type === "create_agent")!.payload.thinking_effort, "off", `value=${value}`);
    }
  });
});
