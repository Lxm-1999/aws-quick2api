import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
  buildInvokeLocalToolBody,
  isAgentBundleTruncated,
  normalizeOutpostToolDefinitions,
  resolveAgentPath,
} from "../src/aws-quick/outpost-client.js";
import {
  createOutpostLocalToolCache,
  isOutpostLocalToolsEnabled,
  isOutpostLocalToolsExecuteEnabled,
} from "../src/aws-quick/outpost-singleton.js";
import type { NormalizedTool } from "../src/core/types.js";

const tools = (...names: string[]): NormalizedTool[] => names.map((name) => ({ name, inputSchema: {} }));

/** A promise settled from outside, so a test can hold a load in flight. */
function deferred<T>(): { promise: Promise<T>; resolve: (v: T) => void; reject: (e: unknown) => void } {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("outpost-client: tool definition mapping and invoke body", () => {
  it("maps input_schema / inputSchema / description and skips unusable entries", () => {
    const out = normalizeOutpostToolDefinitions([
      { name: " url_fetch ", description: "d", input_schema: { type: "object", properties: { url: {} } } },
      { name: "file_read", inputSchema: { type: "object" } },
      { name: "bad_schema", input_schema: "nope" },
      { name: "array_schema", input_schema: [] },
      { name: "" },
      { description: "no name" },
      null,
      "str",
    ]);
    assert.deepEqual(out.map((t) => t.name), ["url_fetch", "file_read", "bad_schema", "array_schema"]);
    assert.equal(out[0].description, "d");
    assert.deepEqual(out[0].inputSchema, { type: "object", properties: { url: {} } });
    assert.deepEqual(out[1].inputSchema, { type: "object" });
    assert.deepEqual(out[2].inputSchema, {});
    assert.deepEqual(out[3].inputSchema, {});
    assert.equal("description" in out[1], false);
  });

  it("never throws on non-array input", () => {
    assert.deepEqual(normalizeOutpostToolDefinitions(undefined), []);
    assert.deepEqual(normalizeOutpostToolDefinitions({ tools: [] }), []);
  });

  it("builds the exact /local/invoke_tool body", () => {
    assert.deepEqual(buildInvokeLocalToolBody("file_read", { path: "C:\\a" }), {
      tool_name: "file_read",
      arguments: { path: "C:\\a" },
    });
  });
});

describe("outpost-client: resolveAgentPath", () => {
  it("an explicit path always wins and is trimmed", () => {
    assert.equal(resolveAgentPath("  D:\\x\\agent.exe "), "D:\\x\\agent.exe");
  });

  const win = { skip: process.platform !== "win32" };

  it("windows: probes %LOCALAPPDATA%\\quickwork before %LOCALAPPDATA%\\shared", win, () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "aq-agent-"));
    const prevLocal = process.env.LOCALAPPDATA;
    const prevPf = process.env.PROGRAMFILES;
    try {
      process.env.LOCALAPPDATA = root;
      process.env.PROGRAMFILES = path.join(root, "pf-none");
      const shared = path.join(root, "shared", "agent", "quickwork-agent.exe");
      const quickwork = path.join(root, "quickwork", "agent", "quickwork-agent.exe");
      fs.mkdirSync(path.dirname(shared), { recursive: true });
      fs.writeFileSync(shared, "");
      assert.equal(resolveAgentPath(), shared, "falls through to shared when quickwork is absent");
      fs.mkdirSync(path.dirname(quickwork), { recursive: true });
      fs.writeFileSync(quickwork, "");
      assert.equal(resolveAgentPath(), quickwork, "quickwork is probed first");
    } finally {
      if (prevLocal === undefined) delete process.env.LOCALAPPDATA;
      else process.env.LOCALAPPDATA = prevLocal;
      if (prevPf === undefined) delete process.env.PROGRAMFILES;
      else process.env.PROGRAMFILES = prevPf;
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("windows: throws an actionable error when no agent is installed", win, () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "aq-agent-"));
    const prevLocal = process.env.LOCALAPPDATA;
    const prevPf = process.env.PROGRAMFILES;
    try {
      process.env.LOCALAPPDATA = root;
      process.env.PROGRAMFILES = root;
      assert.throws(() => resolveAgentPath(), /quickwork-agent not found[\s\S]*QUICKWORK_AGENT_PATH/);
    } finally {
      if (prevLocal === undefined) delete process.env.LOCALAPPDATA;
      else process.env.LOCALAPPDATA = prevLocal;
      if (prevPf === undefined) delete process.env.PROGRAMFILES;
      else process.env.PROGRAMFILES = prevPf;
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("windows: skips a truncated install whose _internal/tzdata is missing or empty", win, () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "aq-agent-"));
    const prevLocal = process.env.LOCALAPPDATA;
    const prevPf = process.env.PROGRAMFILES;
    try {
      process.env.LOCALAPPDATA = root;
      process.env.PROGRAMFILES = path.join(root, "pf-none");
      const quickwork = path.join(root, "quickwork", "agent", "quickwork-agent.exe");
      const shared = path.join(root, "shared", "agent", "quickwork-agent.exe");
      fs.mkdirSync(path.dirname(quickwork), { recursive: true });
      fs.writeFileSync(quickwork, "");
      // An interrupted Amazon Quick update can leave `_internal` without `tzdata` at all.
      fs.mkdirSync(path.join(path.dirname(quickwork), "_internal"), { recursive: true });
      fs.mkdirSync(path.dirname(shared), { recursive: true });
      fs.writeFileSync(shared, "");
      fs.mkdirSync(path.join(path.dirname(shared), "_internal", "tzdata", "zoneinfo"), { recursive: true });
      fs.writeFileSync(path.join(path.dirname(shared), "_internal", "tzdata", "zoneinfo", "UTC"), "");

      assert.equal(isAgentBundleTruncated(quickwork), true);
      assert.equal(isAgentBundleTruncated(shared), false);
      assert.equal(resolveAgentPath(), shared, "an intact install wins over a truncated one");

      // The other observed shape: tzdata present but its zoneinfo directory empty.
      const emptyZoneinfo = path.join(path.dirname(quickwork), "_internal", "tzdata", "zoneinfo");
      fs.mkdirSync(emptyZoneinfo, { recursive: true });
      assert.equal(isAgentBundleTruncated(quickwork), true);
      assert.equal(resolveAgentPath(), shared);
    } finally {
      if (prevLocal === undefined) delete process.env.LOCALAPPDATA;
      else process.env.LOCALAPPDATA = prevLocal;
      if (prevPf === undefined) delete process.env.PROGRAMFILES;
      else process.env.PROGRAMFILES = prevPf;
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("windows: reports an incomplete install instead of a bare not-found", win, () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "aq-agent-"));
    const prevLocal = process.env.LOCALAPPDATA;
    const prevPf = process.env.PROGRAMFILES;
    try {
      process.env.LOCALAPPDATA = root;
      process.env.PROGRAMFILES = path.join(root, "pf-none");
      const quickwork = path.join(root, "quickwork", "agent", "quickwork-agent.exe");
      fs.mkdirSync(path.dirname(quickwork), { recursive: true });
      fs.writeFileSync(quickwork, "");
      fs.mkdirSync(path.join(path.dirname(quickwork), "_internal"), { recursive: true });
      assert.throws(() => resolveAgentPath(), /install is incomplete[\s\S]*QUICKWORK_AGENT_PATH/);
    } finally {
      if (prevLocal === undefined) delete process.env.LOCALAPPDATA;
      else process.env.LOCALAPPDATA = prevLocal;
      if (prevPf === undefined) delete process.env.PROGRAMFILES;
      else process.env.PROGRAMFILES = prevPf;
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("outpost-singleton: feature flags", () => {
  it("are off unless OUTPOST_LOCAL_TOOLS_ENABLED is set", () => {
    assert.equal(isOutpostLocalToolsEnabled({}), false);
    assert.equal(isOutpostLocalToolsExecuteEnabled({}), false);
    assert.equal(isOutpostLocalToolsExecuteEnabled({ OUTPOST_LOCAL_TOOLS_EXECUTE: "true" }), false, "EXECUTE alone does nothing");
  });

  it("EXECUTE defaults on with ENABLED and can be switched off", () => {
    assert.equal(isOutpostLocalToolsEnabled({ OUTPOST_LOCAL_TOOLS_ENABLED: "true" }), true);
    assert.equal(isOutpostLocalToolsExecuteEnabled({ OUTPOST_LOCAL_TOOLS_ENABLED: "1" }), true);
    assert.equal(
      isOutpostLocalToolsExecuteEnabled({ OUTPOST_LOCAL_TOOLS_ENABLED: "true", OUTPOST_LOCAL_TOOLS_EXECUTE: "false" }),
      false,
    );
  });
});

describe("outpost-singleton: createOutpostLocalToolCache", () => {
  it("serves a second read from the cache within the ttl", async () => {
    let calls = 0;
    const cache = createOutpostLocalToolCache(async () => {
      calls += 1;
      return tools("a");
    }, 60_000);
    assert.deepEqual((await cache.get()).map((t) => t.name), ["a"]);
    await cache.get();
    assert.equal(calls, 1);
    assert.equal(cache.loadCount(), 1);
  });

  it("concurrent reads share one load, and forceRefresh never starts a second concurrent load", async () => {
    const gate = deferred<NormalizedTool[]>();
    let calls = 0;
    const cache = createOutpostLocalToolCache(() => {
      calls += 1;
      return gate.promise;
    }, 60_000);
    const p1 = cache.get();
    const p2 = cache.get();
    const p3 = cache.get({ forceRefresh: true });
    gate.resolve(tools("x"));
    const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
    assert.equal(calls, 1, "a second spawn would die on the fixed agent port");
    assert.equal(r1[0].name, "x");
    assert.equal(r2[0].name, "x");
    assert.equal(r3[0].name, "x");
  });

  it("forceRefresh after completion reloads", async () => {
    let calls = 0;
    const cache = createOutpostLocalToolCache(async () => {
      calls += 1;
      return tools(`v${calls}`);
    }, 60_000);
    await cache.get();
    const fresh = await cache.get({ forceRefresh: true });
    assert.equal(calls, 2);
    assert.equal(fresh[0].name, "v2");
  });

  it("expires after the ttl", async () => {
    let calls = 0;
    const cache = createOutpostLocalToolCache(async () => {
      calls += 1;
      return tools("a");
    }, 1);
    await cache.get();
    await new Promise((r) => setTimeout(r, 15));
    await cache.get();
    assert.equal(calls, 2);
  });

  it("negatively caches a failure for failureTtlMs, rethrowing without reloading; forceRefresh retries", async () => {
    let calls = 0;
    const cache = createOutpostLocalToolCache(
      async () => {
        calls += 1;
        if (calls === 1) throw new Error("agent down");
        return tools("ok");
      },
      60_000,
      60_000,
    );
    await assert.rejects(cache.get(), /agent down/);
    await assert.rejects(cache.get(), /agent down/);
    assert.equal(calls, 1, "the second read did not re-pay the failed load");
    const recovered = await cache.get({ forceRefresh: true });
    assert.equal(calls, 2);
    assert.equal(recovered[0].name, "ok");
  });

  it("with failureTtlMs=0 a failure is retried on the next read", async () => {
    let calls = 0;
    const cache = createOutpostLocalToolCache(async () => {
      calls += 1;
      if (calls === 1) throw new Error("boom");
      return tools("ok");
    });
    await assert.rejects(cache.get(), /boom/);
    assert.equal((await cache.get())[0].name, "ok");
    assert.equal(calls, 2);
  });

  it("invalidate drops the cache and a cached failure", async () => {
    let calls = 0;
    const cache = createOutpostLocalToolCache(async () => {
      calls += 1;
      return tools("a");
    }, 60_000);
    await cache.get();
    cache.invalidate();
    await cache.get();
    assert.equal(calls, 2);
  });
});
