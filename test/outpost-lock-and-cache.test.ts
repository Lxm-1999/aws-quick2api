import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { createOutpostLocalToolCache } from "../src/aws-quick/outpost-singleton.js";
import { wrapWithLocalToolLoop } from "../src/core/local-tool-loop.js";
import { MAX_OUTPOST_LOCAL_TOOL_ROUNDS } from "../src/core/config.js";
import type { GatewayStreamEvent, NormalizedTool } from "../src/core/types.js";

/**
 * Regressions for two measured defects (2026-12-03):
 *
 * 1. Every local-tool call queued behind one global mutex. A single `run_python` with a 4s sleep held
 *    it for 10.9s and made two concurrent `list_tools` wait 10.59s each. That mutex guards
 *    `setImportedToken()`, which local tool traffic never reads, so local calls must not use it.
 *    Asserted structurally: the local-tool exports hold no lock.
 * 2. One chat turn resolved the tool schema twice (`server.ts` whitelist + `engine.resolveBridgeTools`),
 *    hitting the outpost twice for identical data. Asserted against the real cache implementation.
 *
 * Neither test spawns the outpost agent: the cache takes an injected loader, and the lock property is
 * checked by reading the module source rather than by timing a real mutex.
 */

function fakeTools(suffix = ""): NormalizedTool[] {
  return [{ name: `folder_list${suffix}`, description: "list", inputSchema: { type: "object" } }];
}

describe("outpost tool discovery cache", () => {
  it("collapses concurrent misses into a single load", async () => {
    let loads = 0;
    const cache = createOutpostLocalToolCache(async () => {
      loads += 1;
      await new Promise((r) => setTimeout(r, 20));
      return fakeTools();
    });
    const [a, b, c] = await Promise.all([cache.get(), cache.get(), cache.get()]);
    assert.equal(loads, 1, "three parallel callers must share one outpost probe");
    assert.equal(cache.loadCount(), 1);
    assert.deepEqual(a, b);
    assert.deepEqual(b, c);
  });

  it("serves the cached value within the TTL instead of re-probing", async () => {
    let loads = 0;
    const cache = createOutpostLocalToolCache(async () => {
      loads += 1;
      return fakeTools(String(loads));
    }, 60_000);
    const first = await cache.get();
    const second = await cache.get();
    assert.equal(loads, 1, "a second call inside the TTL must not hit the outpost");
    assert.deepEqual(first, second);
  });

  it("re-probes after invalidate so a restarted outpost is never served stale schemas", async () => {
    let loads = 0;
    const cache = createOutpostLocalToolCache(async () => {
      loads += 1;
      return fakeTools(String(loads));
    }, 60_000);
    await cache.get();
    cache.invalidate();
    const after = await cache.get();
    assert.equal(loads, 2, "invalidate must force a fresh probe");
    assert.equal(after[0]!.name, "folder_list2");
  });

  it("forceRefresh bypasses a warm cache (admin 列出工具 button)", async () => {
    let loads = 0;
    const cache = createOutpostLocalToolCache(async () => {
      loads += 1;
      return fakeTools(String(loads));
    }, 60_000);
    await cache.get();
    const forced = await cache.get({ forceRefresh: true });
    assert.equal(loads, 2);
    assert.equal(forced[0]!.name, "folder_list2");
  });

  it("never caches a rejected load", async () => {
    let attempt = 0;
    const cache = createOutpostLocalToolCache(async () => {
      attempt += 1;
      if (attempt === 1) throw new Error("outpost down");
      return fakeTools();
    });
    await assert.rejects(cache.get(), /outpost down/);
    const ok = await cache.get();
    assert.equal(attempt, 2, "the failure must not poison the next caller");
    assert.equal(ok[0]!.name, "folder_list");
  });

  it("expires the cached value once the TTL elapses", async () => {
    let loads = 0;
    const cache = createOutpostLocalToolCache(async () => {
      loads += 1;
      return fakeTools(String(loads));
    }, 10);
    await cache.get();
    await new Promise((r) => setTimeout(r, 25));
    await cache.get();
    assert.equal(loads, 2, "an expired entry must be reloaded");
  });
});

describe("local-tool path is not behind the credential mutex", () => {
  /**
   * The mutex exists only to serialize `setImportedToken()` + `getSncsSession()`. A local tool call
   * authenticates with the outpost's own `instanceToken`, so wrapping it in the lock reintroduces the
   * 10.6s stall. This asserts the wiring rather than timing a real lock.
   */
  it("invoke/list/allowed-folder exports do not call withSharedOutpostLock", async () => {
    const src = await import("../src/aws-quick/outpost-singleton.js").then((m) => m);
    assert.equal(typeof src.invokeOutpostLocalTool, "function");
    assert.equal(typeof src.getOutpostAllowedFolders, "function");
    assert.equal(typeof src.allowOutpostFolder, "function");
    // Function.prototype.toString() exposes the actual body, so a reintroduced lock fails here.
    for (const [name, fn] of [
      ["invokeOutpostLocalTool", src.invokeOutpostLocalTool],
      ["getOutpostAllowedFolders", src.getOutpostAllowedFolders],
      ["allowOutpostFolder", src.allowOutpostFolder],
    ] as const) {
      assert.doesNotMatch(
        fn.toString(),
        /withSharedOutpostLock/,
        `${name} must stay lock-free: the mutex guards imported credentials, not local tools`,
      );
    }
  });

  it("withSharedOutpostLock is still used where credentials are swapped", async () => {
    // Guard against over-rotation: removing the lock from the credential path would mix accounts.
    const fs = await import("node:fs");
    const path = await import("node:path");
    const root = process.cwd();
    for (const rel of ["src/aws-quick/ws-transport.ts", "src/services/quota-service.ts"]) {
      const body = fs.readFileSync(path.join(root, rel), "utf8");
      assert.match(body, /withSharedOutpostLock/, `${rel} must keep the credential lock`);
    }
  });
});

describe("local tool loop honours the configured round budget", () => {
  type Turn = { fullTranscriptText: string; tools?: readonly { name?: string }[] };

  /** Emits one outpost tool call every round; only the budget can stop it. */
  function makeLoop(maxRounds: number | undefined) {
    let rounds = 0;
    const options = {
      enabled: true,
      ...(maxRounds === undefined ? {} : { maxRounds }),
      isOutpostTool: (name: string) => name === "folder_list",
      execute: async () => ({ ok: true }),
      createEvents: async function* (): AsyncIterable<GatewayStreamEvent> {
        rounds += 1;
        // A DISTINCT path each round: these cases exercise the ROUND BUDGET, and the loop stops early
        // when every call is a verbatim repeat of an earlier one (real 2026-12-04 stall: the same
        // `Get-CimInstance node.exe` six times, 12 rounds burned, no answer produced). Repeating
        // `{"path":"."}` here measured the stuck detector instead of the budget.
        yield {
          type: "tool_call_end",
          call: { id: `c${rounds}`, name: "folder_list", argumentsJson: `{"path":"dir${rounds}"}` },
        } as GatewayStreamEvent;
        yield { type: "done", stopReason: "tool_calls" } as GatewayStreamEvent;
      },
    };
    return { events: wrapWithLocalToolLoop<Turn>({ fullTranscriptText: "hello", tools: [] }, options), getRounds: () => rounds };
  }

  it("runs exactly maxRounds engine rounds, not a hardcoded 3", async () => {
    for (const maxRounds of [1, 2, 5, MAX_OUTPOST_LOCAL_TOOL_ROUNDS]) {
      const { events, getRounds } = makeLoop(maxRounds);
      const seen: GatewayStreamEvent[] = [];
      for await (const ev of events) seen.push(ev);
      assert.equal(getRounds(), maxRounds, `maxRounds=${maxRounds} must be honoured exactly`);
      const done = seen.filter((ev) => ev.type === "done");
      assert.equal(done.length, 1, "must emit exactly one done event");
      assert.equal(
        (done[0] as Extract<GatewayStreamEvent, { type: "done" }>).stopReason,
        "stop",
        "hitting the round budget is a deliberate complete stop — `length` maps to max_tokens/incomplete and makes clients auto-continue (duplicate notice + 7m36s runtime, measured live)",
      );
    }
  });

  it("falls back to 3 rounds when the budget is unset", async () => {
    const { events, getRounds } = makeLoop(undefined);
    for await (const _ev of events) void _ev;
    assert.equal(getRounds(), 3);
  });

  it("tells the MODEL the exact budget, and the USER something usable", async () => {
    // Two audiences: the model needs the precise ceiling in its transcript (it decides whether to keep
    // going), while the user needs plain language. Streaming the model's notice was a leak — a live
    // client transcript literally ended with "[Gateway] Local tool round limit reached (3)".
    const recorded: string[] = [];
    let rounds = 0;
    const events = wrapWithLocalToolLoop<Turn>(
      { fullTranscriptText: "hello", tools: [] },
      {
        enabled: true,
        maxRounds: 4,
        isOutpostTool: (name: string) => name === "folder_list",
        execute: async () => ({ ok: true }),
        onRoundFeedback: (feedback: string) => { recorded.push(feedback); },
        createEvents: async function* (): AsyncIterable<GatewayStreamEvent> {
          rounds += 1;
          // Distinct arguments per round so the stuck detector does not end the chain early; this case
          // is about the CEILING message, not about repetition.
          yield {
            type: "tool_call_end",
            call: { id: `c${rounds}`, name: "folder_list", argumentsJson: `{"path":"dir${rounds}"}` },
          } as GatewayStreamEvent;
          yield { type: "done", stopReason: "tool_calls" } as GatewayStreamEvent;
        },
      },
    );
    const texts: string[] = [];
    for await (const ev of events) {
      if (ev.type === "text") texts.push(ev.text);
    }
    assert.match(recorded.join(""), /round limit reached \(4\)/, "the model learns the exact budget");
    const userText = texts.join("");
    assert.match(userText, /用满 4 轮工具调用/, "the user is told, in plain language");
    assert.doesNotMatch(userText, /\[Gateway\]|round limit/i, "no internal diagnostic reaches the client");
  });

  it("disabled wrapper stays a transparent passthrough and never executes", async () => {
    let touched = 0;
    const events = wrapWithLocalToolLoop<Turn>(
      { fullTranscriptText: "x" },
      {
        enabled: false,
        maxRounds: 7,
        isOutpostTool: () => true,
        execute: async () => {
          touched += 1;
          return null;
        },
        createEvents: async function* (): AsyncIterable<GatewayStreamEvent> {
          yield { type: "text", text: "passthrough" } as GatewayStreamEvent;
          yield { type: "done", stopReason: "stop" } as GatewayStreamEvent;
        },
      },
    );
    const seen: GatewayStreamEvent[] = [];
    for await (const ev of events) seen.push(ev);
    assert.equal(touched, 0, "disabled wrapper must never execute tools");
    assert.equal(seen.length, 2, "disabled wrapper is a transparent passthrough");
  });
});
