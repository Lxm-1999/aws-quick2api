import assert from "node:assert/strict";
import net from "node:net";
import { describe, it } from "node:test";
import { OutpostHandle } from "../src/aws-quick/outpost-client.js";
import { createOutpostLocalToolCache } from "../src/aws-quick/outpost-singleton.js";
import type { NormalizedTool } from "../src/core/types.js";

/**
 * Regressions for the 2026-12-04 "every request got slower when the outpost agent was not startable".
 *
 * The agent authenticates each gateway process with its own `instanceToken`, so an agent owned by
 * ANOTHER process can never be reused, and a second spawn on the busy fixed port is doomed. It used
 * to find that out only after loading its Python module graph: 6-9s per attempt, paid again on every
 * request because a failed discovery was not cached. One transient upstream retry measured 16s.
 */

function fakeTools(): NormalizedTool[] {
  return [{ name: "folder_list", description: "list", inputSchema: { type: "object" } }];
}

/** Reserve a loopback port for the duration of `fn` so "port is busy" is a real condition. */
async function withBusyPort<T>(fn: (port: number) => Promise<T>): Promise<T> {
  const server = net.createServer((socket) => socket.destroy());
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const { port } = server.address() as net.AddressInfo;
  try {
    return await fn(port);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

describe("outpost discovery: a busy port fails fast instead of booting a doomed agent", () => {
  it("rejects within a few hundred ms when another process owns the port (no agent is spawned)", async () => {
    await withBusyPort(async (port) => {
      const t0 = Date.now();
      await assert.rejects(
        OutpostHandle.start({ port, timeoutMs: 20_000 }),
        /already in use by another process/,
      );
      // The old path took 6-9s here (Python module graph, then exit code 1).
      assert.ok(Date.now() - t0 < 1_000, `busy-port failure must be immediate, took ${Date.now() - t0}ms`);
    });
  });
});

describe("outpost discovery cache remembers a failure briefly", () => {
  it("a failed load is re-raised instantly for the callers behind it, without re-running the loader", async () => {
    let loads = 0;
    const cache = createOutpostLocalToolCache(async () => {
      loads += 1;
      await new Promise((r) => setTimeout(r, 30));
      throw new Error("agent down");
    }, 5_000, 60_000);
    await assert.rejects(cache.get(), /agent down/);
    const t0 = Date.now();
    await assert.rejects(cache.get(), /agent down/);
    await assert.rejects(cache.get(), /agent down/);
    assert.equal(loads, 1, "the failure must not trigger another spawn per request");
    assert.ok(Date.now() - t0 < 20, "a remembered failure must not wait on the loader again");
  });

  it("forceRefresh (console re-discover) bypasses the remembered failure and can recover", async () => {
    let attempts = 0;
    const cache = createOutpostLocalToolCache(async () => {
      attempts += 1;
      if (attempts === 1) throw new Error("agent down");
      return fakeTools();
    }, 5_000, 60_000);
    await assert.rejects(cache.get(), /agent down/);
    const tools = await cache.get({ forceRefresh: true });
    assert.equal(tools[0]?.name, "folder_list");
    assert.equal(attempts, 2);
  });

  it("invalidate() clears the remembered failure too", async () => {
    let attempts = 0;
    const cache = createOutpostLocalToolCache(async () => {
      attempts += 1;
      if (attempts === 1) throw new Error("agent down");
      return fakeTools();
    }, 5_000, 60_000);
    await assert.rejects(cache.get(), /agent down/);
    cache.invalidate();
    assert.equal((await cache.get())[0]?.name, "folder_list");
    assert.equal(attempts, 2);
  });

  it("a remembered failure expires on its own", async () => {
    let attempts = 0;
    const cache = createOutpostLocalToolCache(async () => {
      attempts += 1;
      if (attempts === 1) throw new Error("agent down");
      return fakeTools();
    }, 5_000, 20);
    await assert.rejects(cache.get(), /agent down/);
    await new Promise((r) => setTimeout(r, 40));
    assert.equal((await cache.get())[0]?.name, "folder_list");
    assert.equal(attempts, 2);
  });

  it("without a failure TTL the cache keeps the original never-cache-a-rejection behaviour", async () => {
    let attempts = 0;
    const cache = createOutpostLocalToolCache(async () => {
      attempts += 1;
      throw new Error("agent down");
    });
    await assert.rejects(cache.get(), /agent down/);
    await assert.rejects(cache.get(), /agent down/);
    assert.equal(attempts, 2, "default contract: every caller retries the loader");
  });

  it("a successful load clears a remembered failure, so the cache serves it afterwards", async () => {
    let attempts = 0;
    const cache = createOutpostLocalToolCache(async () => {
      attempts += 1;
      if (attempts === 1) throw new Error("agent down");
      return fakeTools();
    }, 5_000, 60_000);
    await assert.rejects(cache.get(), /agent down/);
    // The operator fixed the agent and hit "re-discover".
    await cache.get({ forceRefresh: true });
    // Within the success TTL the cached value is served: no third load.
    assert.equal((await cache.get())[0]?.name, "folder_list");
    assert.equal(attempts, 2, "a recovered agent must not be re-probed on every request");
  });
});
