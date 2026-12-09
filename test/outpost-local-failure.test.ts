import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import http from "node:http";
import type net from "node:net";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { OutpostHandle } from "../src/aws-quick/outpost-client.js";
import { invalidateOutpostLocalToolCache, stopSharedOutpost } from "../src/aws-quick/outpost-singleton.js";
import { loadConfigFromEnv } from "../src/core/config.js";
import type { GatewayStreamEvent, ParsedProtocolTurn } from "../src/core/types.js";
import { createGatewayServer, type GatewayServerInstance } from "../src/server.js";

/**
 * Failure-mode proof for the outpost `local_*` path, driven through the REAL HTTP server
 * (`createGatewayServer`, `/v1/chat/completions`) and the REAL gateway tool loop / outpost client code.
 *
 * Test doubles (nothing here listens on 3456 or 18780):
 *  - the gateway itself listens on port 0;
 *  - the quickwork-agent is a fake HTTP server on port 0, reached through a REAL `OutpostHandle`
 *    constructed around a fake child process; `OutpostHandle.start` is stubbed so no agent is spawned
 *    (QUICKWORK_AGENT_PATH additionally points at a missing file as a belt-and-braces guard);
 *  - the upstream engine round (`executeTurnWithPool`) is a scripted stub, as in converse-http.test.ts;
 *  - `AbortSignal.timeout` is wrapped so the hard-coded 15s / 120s outpost timeouts can be scaled down
 *    while still recording which limit the production code asked for.
 */

const GATEWAY_TOKEN = "sk-outpost-failure-test-0001";
const AGENT_TOKEN = "inst-token-failure-test-0001";
const LIST_TIMEOUT_MS = 15_000;
const INVOKE_TIMEOUT_MS = 120_000;

const CLIENT_TOOLS = [
  {
    type: "function",
    function: {
      name: "Read",
      description: "Read a file",
      parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
    },
  },
];

const DEFAULT_TOOLS = [
  { name: "file_read", description: "read a local file", input_schema: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } },
  { name: "url_fetch", description: "fetch a url on this machine", input_schema: { type: "object", properties: { url: { type: "string" } }, required: ["url"] } },
  { name: "folder_list", description: "list a folder", input_schema: { type: "object", properties: { path: { type: "string" } } } },
];

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function waitFor(cond: () => boolean, ms: number, label: string): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error(`timed out waiting for: ${label}`);
    await sleep(10);
  }
}

function deadline<T>(p: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const guard = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`HANG: ${label} did not finish within ${ms}ms`)), ms);
  });
  return Promise.race([p, guard]).finally(() => clearTimeout(timer));
}

async function closedPort(): Promise<number> {
  const s = http.createServer();
  await new Promise<void>((resolve) => s.listen(0, "127.0.0.1", resolve));
  const port = (s.address() as net.AddressInfo).port;
  await new Promise<void>((resolve) => s.close(() => resolve()));
  return port;
}

// ---------------------------------------------------------------- fake agent

interface InvokeCall {
  tool: string;
  args: Record<string, unknown>;
  startedAt: number;
}
type ListHandler = (res: http.ServerResponse) => void | Promise<void>;
type InvokeHandler = (call: InvokeCall, res: http.ServerResponse) => void | Promise<void>;

interface FakeAgent {
  port: number;
  listCalls: number;
  invokeCalls: InvokeCall[];
  /** Requests currently open on the agent side (released when the client aborts or the response ends). */
  inflight: number;
  /** Requests whose connection closed before the agent finished its response. */
  aborted: number;
  badAuth: number;
  onList: ListHandler;
  onInvoke: InvokeHandler;
  close: () => Promise<void>;
}

function sendText(res: http.ServerResponse, status: number, body: string, type = "text/plain"): void {
  res.writeHead(status, { "content-type": type });
  res.end(body);
}

async function startFakeAgent(token: string): Promise<FakeAgent> {
  const sockets = new Set<net.Socket>();
  const agent: FakeAgent = {
    port: 0,
    listCalls: 0,
    invokeCalls: [],
    inflight: 0,
    aborted: 0,
    badAuth: 0,
    onList: (res) => sendText(res, 200, JSON.stringify({ tools: DEFAULT_TOOLS }), "application/json"),
    onInvoke: (call, res) => sendText(res, 200, `RESULT-for:${String(call.args.path ?? call.args.url ?? "")}`),
    close: async () => undefined,
  };
  const server = http.createServer((req, res) => {
    if (req.headers.authorization !== `Bearer ${token}`) {
      agent.badAuth += 1;
      res.writeHead(401);
      res.end();
      return;
    }
    agent.inflight += 1;
    res.on("close", () => {
      agent.inflight -= 1;
      if (!res.writableFinished) agent.aborted += 1;
    });
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      void (async () => {
        try {
          if (req.method === "GET" && req.url === "/local/list_tools") {
            agent.listCalls += 1;
            await agent.onList(res);
            return;
          }
          if (req.method === "POST" && req.url === "/local/invoke_tool") {
            const body = JSON.parse(raw) as { tool_name: string; arguments: Record<string, unknown> };
            const call: InvokeCall = { tool: body.tool_name, args: body.arguments, startedAt: Date.now() };
            agent.invokeCalls.push(call);
            await agent.onInvoke(call, res);
            return;
          }
          res.writeHead(404);
          res.end();
        } catch {
          if (!res.writableEnded && !res.destroyed) sendText(res, 500, "fake agent internal error");
        }
      })();
    });
  });
  server.on("connection", (s: net.Socket) => {
    sockets.add(s);
    s.on("close", () => sockets.delete(s));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  agent.port = (server.address() as net.AddressInfo).port;
  assert.ok(agent.port !== 18780 && agent.port !== 3456, "fake agent must never sit on a real service port");
  agent.close = async () => {
    for (const s of sockets) s.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  };
  return agent;
}

class FakeChild extends EventEmitter {
  exitCode: number | null = null;
  signalCode: string | null = null;
  killed = false;
  kill(): boolean {
    this.killed = true;
    this.emit("exit", null, "SIGTERM");
    return true;
  }
}

function makeHandle(port: number, token: string): { handle: OutpostHandle; child: FakeChild } {
  const child = new FakeChild();
  const Ctor = OutpostHandle as unknown as new (c: unknown, p: number, t: string) => OutpostHandle;
  return { handle: new Ctor(child, port, token), child };
}

// ---------------------------------------------------------------- scripted engine + scenario plumbing

type Ev = GatewayStreamEvent;
type Script = (turn: ParsedProtocolTurn) => Ev[] | Promise<Ev[]>;

let script: Script = () => finalText();
let startImpl: () => Promise<OutpostHandle> = async () => {
  throw new Error("startImpl not configured");
};
let startCalls = 0;
const seen: ParsedProtocolTurn[] = [];
const timeoutRequests: number[] = [];
let timeoutScale: ((ms: number) => number) | null = null;

const finalText = (t = "FINAL"): Ev[] => [
  { type: "text", text: t },
  { type: "done", stopReason: "stop" },
];

function callEvents(calls: Array<{ id: string; name: string; args: Record<string, unknown> }>): Ev[] {
  return [
    {
      type: "tool_calls",
      calls: calls.map((c) => ({ id: c.id, name: c.name, argumentsJson: JSON.stringify(c.args), argsObject: c.args })),
    },
    { type: "done", stopReason: "tool_calls" },
  ];
}

const hasFeedback = (turn: ParsedProtocolTurn): boolean => turn.fullTranscriptText.includes("[TOOL_RESULT id=");

interface ResultBlock {
  id: string;
  name: string;
  isError: boolean;
  body: string;
}

function parseResultBlocks(text: string): ResultBlock[] {
  const re = /\[TOOL_RESULT id=(\S+) name=(\S+?)( error=true)?\]:\n([\s\S]*?)\n\[\/TOOL_RESULT\]/g;
  const out: ResultBlock[] = [];
  for (const m of text.matchAll(re)) out.push({ id: m[1]!, name: m[2]!, isError: Boolean(m[3]), body: m[4]! });
  return out;
}

/** The turn the model was re-asked with after the gateway ran its tools (last round of the chain). */
function feedbackTurn(): ParsedProtocolTurn {
  const turn = [...seen].reverse().find(hasFeedback);
  assert.ok(turn, "the loop must have re-asked the model with the tool results");
  return turn;
}

let gw: GatewayServerInstance;
let base = "";
let tmpDir = "";
let origStart: unknown;
let origTimeout: ((ms: number) => AbortSignal) | undefined;
const AS = AbortSignal as unknown as { timeout: (ms: number) => AbortSignal };

interface Ctx {
  agent: FakeAgent;
  handle: OutpostHandle;
  child: FakeChild;
  logs: string[];
  seen: ParsedProtocolTurn[];
  timeoutRequests: number[];
  startCalls: () => number;
  setStart: (fn: () => Promise<OutpostHandle>) => void;
  events: (name: string) => Array<Record<string, unknown>>;
}

interface ScenarioOpts {
  env?: Record<string, string | undefined>;
  timeouts?: { list?: number; invoke?: number };
}

const ENV_KEYS = [
  "OUTPOST_LOCAL_TOOLS_ENABLED",
  "OUTPOST_LOCAL_TOOLS_EXECUTE",
  "OUTPOST_LOCAL_TOOLS_INCLUDE",
  "GATEWAY_PYTHON_ENABLED",
  "QUICKWORK_AGENT_PATH",
  "QUICKWORK_OUTPOST_PORT",
];

async function withScenario(opts: ScenarioOpts, fn: (ctx: Ctx) => Promise<void>): Promise<void> {
  const saved = new Map(ENV_KEYS.map((k) => [k, process.env[k]] as const));
  const env: Record<string, string | undefined> = {
    OUTPOST_LOCAL_TOOLS_ENABLED: "true",
    OUTPOST_LOCAL_TOOLS_EXECUTE: undefined,
    OUTPOST_LOCAL_TOOLS_INCLUDE: undefined,
    GATEWAY_PYTHON_ENABLED: "false",
    // Guard: even if the start stub were bypassed, no real agent can be spawned.
    QUICKWORK_AGENT_PATH: path.join(os.tmpdir(), "aq-failure-test-no-such-agent", "quickwork-agent.exe"),
    QUICKWORK_OUTPOST_PORT: "1",
    ...opts.env,
  };
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  stopSharedOutpost();
  invalidateOutpostLocalToolCache();

  const agent = await startFakeAgent(AGENT_TOKEN);
  const { handle, child } = makeHandle(agent.port, AGENT_TOKEN);
  startCalls = 0;
  startImpl = async () => handle;
  seen.length = 0;
  timeoutRequests.length = 0;
  script = () => finalText();
  timeoutScale = (ms) =>
    ms === LIST_TIMEOUT_MS ? (opts.timeouts?.list ?? ms) : ms === INVOKE_TIMEOUT_MS ? (opts.timeouts?.invoke ?? ms) : ms;

  const logs: string[] = [];
  const consoleRef = console as unknown as Record<string, (...a: unknown[]) => void>;
  const originals = new Map<string, (...a: unknown[]) => void>();
  for (const k of ["warn", "info", "log", "error"]) {
    originals.set(k, consoleRef[k]!);
    consoleRef[k] = (...a: unknown[]) => {
      logs.push(a.map((x) => (typeof x === "string" ? x : String(x))).join(" "));
    };
  }
  const restoreConsole = () => {
    for (const [k, f] of originals) consoleRef[k] = f;
  };
  const ctx: Ctx = {
    agent,
    handle,
    child,
    logs,
    seen,
    timeoutRequests,
    startCalls: () => startCalls,
    setStart: (f) => {
      startImpl = f;
    },
    events: (name) =>
      logs.flatMap((l) => {
        try {
          const o = JSON.parse(l) as Record<string, unknown>;
          return o && o.event === name ? [o] : [];
        } catch {
          return [];
        }
      }),
  };
  try {
    await fn(ctx);
  } catch (err) {
    restoreConsole();
    console.error("--- last gateway log lines ---\n" + logs.slice(-25).map((l) => l.slice(0, 300)).join("\n"));
    throw err;
  } finally {
    restoreConsole();
    timeoutScale = null;
    await agent.close();
    stopSharedOutpost();
    invalidateOutpostLocalToolCache();
    for (const [k, v] of saved) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

async function chat(text: string, opts?: { signal?: AbortSignal }) {
  const res = await fetch(`${base}/v1/chat/completions`, {
    method: "POST",
    headers: { Authorization: `Bearer ${GATEWAY_TOKEN}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      model: "quick-smart",
      stream: false,
      messages: [{ role: "user", content: text }],
      tools: CLIENT_TOOLS,
    }),
    ...(opts?.signal ? { signal: opts.signal } : {}),
  });
  const raw = await res.text();
  let json: { choices?: Array<{ message?: { content?: string; tool_calls?: Array<{ function?: { name?: string } }> } }> } | undefined;
  try {
    json = JSON.parse(raw);
  } catch {
    json = undefined;
  }
  return { status: res.status, raw, json, content: json?.choices?.[0]?.message?.content };
}

const toolNames = (turn: ParsedProtocolTurn | undefined): string[] | undefined => turn?.outpostLocalTools?.map((t) => t.name);

// ---------------------------------------------------------------- tests

describe("outpost local tools: failure modes through the real gateway server", () => {
  before(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "q2a-outpost-failure-"));
    const cfg = loadConfigFromEnv({
      HOST: "127.0.0.1",
      PORT: "0",
      DATA_DIR: tmpDir,
      GATEWAY_TOKEN: GATEWAY_TOKEN,
      QUICK_TOKENS: "cell.example.com|aoa-test-token-1",
      AUTO_ENSURE_CODING_AGENT: "false",
      ENABLE_STANDBY_WS_POOL: "false",
    });
    gw = createGatewayServer({ config: cfg });
    (gw.engine as unknown as { executeTurnWithPool: typeof gw.engine.executeTurnWithPool }).executeTurnWithPool =
      async function* (turn, _pool, onExecMeta) {
        seen.push(turn);
        onExecMeta?.({ slotId: "mock-slot", maskedKey: "token:mock***", execMode: "incognito" });
        for (const ev of await script(turn)) yield ev;
      };
    await new Promise<void>((resolve) => gw.server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${(gw.server.address() as net.AddressInfo).port}`;

    const statics = OutpostHandle as unknown as { start: unknown };
    origStart = statics.start;
    statics.start = async () => {
      startCalls += 1;
      return startImpl();
    };
    origTimeout = AS.timeout.bind(AbortSignal);
    AS.timeout = (ms: number) => {
      timeoutRequests.push(ms);
      return origTimeout!(timeoutScale ? timeoutScale(ms) : ms);
    };
  });

  after(async () => {
    (OutpostHandle as unknown as { start: unknown }).start = origStart;
    if (origTimeout) AS.timeout = origTimeout;
    stopSharedOutpost();
    invalidateOutpostLocalToolCache();
    await gw.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  // ---------------------------------------------------------------- (a) outpost unavailable

  it("(a1) agent cannot start: request still completes 200 without local tools, failure is negatively cached, discovery recovers when the agent is back", { timeout: 30_000 }, async () => {
    await withScenario({}, async (c) => {
      script = () => finalText("NO-TOOLS");
      c.setStart(async () => {
        throw new Error("quickwork-agent exited early with code 1");
      });
      const t0 = Date.now();
      const r1 = await deadline(chat("a1-first"), 10_000, "request with dead agent");
      assert.equal(r1.status, 200, r1.raw);
      assert.equal(r1.content, "NO-TOOLS");
      assert.ok(Date.now() - t0 < 5_000, "a dead agent must not delay the request noticeably");
      assert.equal(c.seen.length, 1);
      assert.equal(c.seen[0]!.outpostLocalTools, undefined, "no local tools are injected");
      assert.equal(c.startCalls(), 1);
      const failed = c.events("outpost_local_tools_discovery_failed");
      assert.equal(failed.length, 1, "discovery failure is logged");
      assert.match(String(failed[0]!.message), /exited early/);

      const r2 = await deadline(chat("a1-second"), 10_000, "second request with dead agent");
      assert.equal(r2.status, 200, r2.raw);
      assert.equal(c.startCalls(), 1, "the failed spawn is negatively cached: the next request does not re-spawn");

      // The agent comes back; once the negative cache is dropped the tools are injected again.
      invalidateOutpostLocalToolCache();
      c.setStart(async () => c.handle);
      const r3 = await deadline(chat("a1-third"), 10_000, "request after recovery");
      assert.equal(r3.status, 200, r3.raw);
      assert.deepEqual(toolNames(c.seen.at(-1)), ["local_file_read", "local_url_fetch", "local_folder_list"]);
      assert.equal(c.startCalls(), 2);
      assert.equal(c.agent.listCalls, 1);
    });
  });

  it("(a2) connection refused on the agent port: 200 without local tools, error logged, nothing hangs", { timeout: 30_000 }, async () => {
    await withScenario({}, async (c) => {
      const dead = await closedPort();
      const dh = makeHandle(dead, AGENT_TOKEN).handle;
      c.setStart(async () => dh);
      script = () => finalText("NO-TOOLS");
      const t0 = Date.now();
      const r = await deadline(chat("a2"), 10_000, "request with refused connection");
      assert.equal(r.status, 200, r.raw);
      assert.equal(r.content, "NO-TOOLS");
      assert.ok(Date.now() - t0 < 5_000);
      assert.equal(c.seen[0]!.outpostLocalTools, undefined);
      const failed = c.events("outpost_local_tools_discovery_failed");
      assert.equal(failed.length, 1);
      assert.match(String(failed[0]!.message), /Outpost \/local\/list_tools request failed/);
      assert.equal(c.agent.listCalls, 0, "the real fake agent was never reached");
    });
  });

  it("(a3) discovery answers with an error status or garbage: request degrades to no local tools (or declares only usable ones)", { timeout: 30_000 }, async () => {
    await withScenario({}, async (c) => {
      const cases: Array<{ label: string; reply: ListHandler; expectNames: string[] | undefined; warn?: RegExp }> = [
        { label: "HTTP 500", reply: (res) => sendText(res, 500, "boom"), expectNames: undefined, warn: /failed \(500\)/ },
        { label: "non-JSON body", reply: (res) => sendText(res, 200, "<html>not json</html>"), expectNames: undefined },
        { label: "tools is not an array", reply: (res) => sendText(res, 200, '{"tools":"nope"}', "application/json"), expectNames: undefined },
        { label: "only unusable entries", reply: (res) => sendText(res, 200, '{"tools":[{"name":""},null,42]}', "application/json"), expectNames: undefined },
        {
          label: "tool with a bogus schema",
          reply: (res) => sendText(res, 200, '{"tools":[{"name":"bad_schema","input_schema":"nope"}]}', "application/json"),
          expectNames: ["local_bad_schema"],
        },
      ];
      for (const tc of cases) {
        invalidateOutpostLocalToolCache();
        c.agent.onList = tc.reply;
        c.seen.length = 0;
        const before = c.events("outpost_local_tools_discovery_failed").length;
        const r = await deadline(chat(`a3-${tc.label}`), 10_000, `a3 ${tc.label}`);
        assert.equal(r.status, 200, `${tc.label}: ${r.raw}`);
        assert.equal(r.content, "FINAL", tc.label);
        assert.deepEqual(toolNames(c.seen[0]), tc.expectNames, tc.label);
        if (tc.expectNames) assert.deepEqual(c.seen[0]!.outpostLocalTools![0]!.inputSchema, {}, "bogus schema becomes an empty object schema");
        const after = c.events("outpost_local_tools_discovery_failed").length;
        if (tc.warn) {
          assert.equal(after - before, 1, `${tc.label}: failure logged`);
          assert.match(String(c.events("outpost_local_tools_discovery_failed").at(-1)!.message), tc.warn);
        }
      }
    });
  });

  it("(a4) discovery hangs: bounded by the 15s list timeout (scaled here), request completes without local tools and the agent-side request is released", { timeout: 30_000 }, async () => {
    await withScenario({ timeouts: { list: 300 } }, async (c) => {
      c.agent.onList = () => undefined; // never answers
      script = () => finalText("NO-TOOLS");
      const t0 = Date.now();
      const r = await deadline(chat("a4"), 10_000, "request while the agent hangs on list_tools");
      const elapsed = Date.now() - t0;
      assert.equal(r.status, 200, r.raw);
      assert.equal(r.content, "NO-TOOLS");
      assert.ok(elapsed < 5_000, `request took ${elapsed}ms`);
      assert.equal(c.seen[0]!.outpostLocalTools, undefined);
      assert.ok(c.timeoutRequests.includes(LIST_TIMEOUT_MS), "discovery is bounded by the 15s list timeout");
      assert.match(String(c.events("outpost_local_tools_discovery_failed")[0]?.message), /request failed/);
      await waitFor(() => c.agent.inflight === 0, 3_000, "agent-side list request released");
      assert.equal(c.agent.aborted, 1);
    });
  });

  it("(a5) agent dies after discovery: the call fails fast with an error result fed back to the model", { timeout: 30_000 }, async () => {
    await withScenario({}, async (c) => {
      script = (turn) => {
        if (hasFeedback(turn)) return finalText("AFTER-ERROR");
        // The agent process dies while the model is still answering.
        c.child.exitCode = 1;
        c.setStart(async () => {
          throw new Error("quickwork-agent exited early with code 1");
        });
        return callEvents([{ id: "dead-1", name: "local_file_read", args: { path: "/x/a.txt" } }]);
      };
      const r = await deadline(chat("a5"), 10_000, "request when the agent dies mid-request");
      assert.equal(r.status, 200, r.raw);
      assert.equal(r.content, "AFTER-ERROR");
      const blocks = parseResultBlocks(feedbackTurn().fullTranscriptText);
      assert.equal(blocks.length, 1);
      assert.equal(blocks[0]!.id, "dead-1");
      assert.equal(blocks[0]!.isError, true);
      assert.match(blocks[0]!.body, /exited early/);
      assert.equal(c.startCalls(), 2, "one discovery start + one failed re-start on invoke");
      assert.equal(c.agent.invokeCalls.length, 0);
      assert.equal(c.events("gateway_tool_executed").some((e) => e.tool === "local_file_read" && e.ok === false), true);
    });
  });

  // ---------------------------------------------------------------- (b) timeout

  it("(b1) local tool call hangs: returns an error result within the limit (120s limit scaled here) and the agent-side request is released", { timeout: 30_000 }, async () => {
    await withScenario({ timeouts: { invoke: 400 } }, async (c) => {
      c.agent.onInvoke = () => undefined; // never answers
      script = (turn) =>
        hasFeedback(turn) ? finalText("AFTER-TIMEOUT") : callEvents([{ id: "hang-1", name: "local_file_read", args: { path: "/hang" } }]);
      const t0 = Date.now();
      const r = await deadline(chat("b1"), 10_000, "request with a hanging local tool");
      const elapsed = Date.now() - t0;
      assert.equal(r.status, 200, r.raw);
      assert.equal(r.content, "AFTER-TIMEOUT");
      assert.ok(elapsed < 5_000, `request took ${elapsed}ms`);
      assert.ok(c.timeoutRequests.includes(INVOKE_TIMEOUT_MS), "invoke is bounded by the 120s timeout");
      const blocks = parseResultBlocks(feedbackTurn().fullTranscriptText);
      assert.equal(blocks.length, 1);
      assert.equal(blocks[0]!.isError, true);
      assert.match(blocks[0]!.body, /Outpost \/local\/invoke_tool request failed/);
      assert.match(blocks[0]!.body, /timeout|aborted/i);
      await waitFor(() => c.agent.inflight === 0, 3_000, "agent-side invoke request released");
      assert.equal(c.agent.aborted, 1);
      const ev = c.events("gateway_tool_executed").find((e) => e.tool === "local_file_read");
      assert.ok(ev && ev.ok === false && Number(ev.durationMs) < 3_000, "failure is logged with its duration");
    });
  });

  it("(b2) client disconnects while a local tool call is in flight: the agent-side call is cancelled promptly instead of running to the full timeout", { timeout: 30_000 }, async () => {
    await withScenario({ timeouts: { invoke: 4_000 } }, async (c) => {
      c.agent.onInvoke = () => undefined; // never answers
      script = (turn) =>
        hasFeedback(turn) ? finalText("UNUSED") : callEvents([{ id: "abort-1", name: "local_file_read", args: { path: "/abort" } }]);
      const ac = new AbortController();
      const pending = chat("b2", { signal: ac.signal }).then(
        () => "done",
        () => "aborted",
      );
      await waitFor(() => c.agent.invokeCalls.length === 1, 5_000, "local invoke reached the agent");
      const t0 = Date.now();
      ac.abort();
      assert.equal(await pending, "aborted");
      await waitFor(() => c.agent.inflight === 0, 8_000, "agent-side invoke released");
      const releasedAfter = Date.now() - t0;
      await sleep(500); // let the loop finish so it cannot leak into the next scenario
      assert.ok(
        releasedAfter < 1_500,
        `the in-flight local call was only released ${releasedAfter}ms after the client left (i.e. when its own timeout fired)`,
      );
    });
  });

  // ---------------------------------------------------------------- (c) concurrency

  it("(c1) several local_* calls in one round: results map back in call order, with the right arguments and original tool names", { timeout: 30_000 }, async () => {
    await withScenario({}, async (c) => {
      const delays: Record<string, number> = { "/p/a": 200, "/p/b": 10, "/p/c": 100 };
      c.agent.onInvoke = async (call, res) => {
        const p = String(call.args.path);
        await sleep(delays[p] ?? 0);
        sendText(res, 200, `RESULT-for:${p}`);
      };
      script = (turn) =>
        hasFeedback(turn)
          ? finalText()
          : callEvents([
              { id: "call_a", name: "local_file_read", args: { path: "/p/a" } },
              { id: "call_b", name: "local_file_read", args: { path: "/p/b" } },
              { id: "call_c", name: "local_folder_list", args: { path: "/p/c" } },
            ]);
      const r = await deadline(chat("c1"), 10_000, "three local calls in one round");
      assert.equal(r.status, 200, r.raw);
      const text = feedbackTurn().fullTranscriptText;
      const blocks = parseResultBlocks(text);
      assert.deepEqual(blocks.map((b) => b.id), ["call_a", "call_b", "call_c"]);
      assert.deepEqual(blocks.map((b) => b.name), ["local_file_read", "local_file_read", "local_folder_list"]);
      assert.deepEqual(blocks.map((b) => b.body), ["RESULT-for:/p/a", "RESULT-for:/p/b", "RESULT-for:/p/c"]);
      assert.equal(blocks.some((b) => b.isError), false);
      assert.deepEqual(c.agent.invokeCalls.map((i) => [i.tool, i.args.path]), [
        ["file_read", "/p/a"],
        ["file_read", "/p/b"],
        ["folder_list", "/p/c"],
      ]);
      // The assistant-side replay lists the calls in the same order.
      const order = ["call_a", "call_b", "call_c"].map((id) => text.indexOf(`[call_id=${id}]`));
      assert.ok(order[0]! >= 0 && order[0]! < order[1]! && order[1]! < order[2]!);
    });
  });

  it("(c2) two overlapping requests with local calls do not see each other's results", { timeout: 30_000 }, async () => {
    await withScenario({}, async (c) => {
      const delays: Record<string, number> = { "/alpha/1": 120, "/alpha/2": 10, "/bravo/1": 20, "/bravo/2": 100 };
      c.agent.onInvoke = async (call, res) => {
        const p = String(call.args.path);
        await sleep(delays[p] ?? 0);
        sendText(res, 200, `RESULT-for:${p}`);
      };
      script = (turn) => {
        if (hasFeedback(turn)) return finalText();
        const tag = turn.fullTranscriptText.includes("REQ-alpha") ? "alpha" : "bravo";
        return callEvents([
          { id: `${tag}-1`, name: "local_file_read", args: { path: `/${tag}/1` } },
          { id: `${tag}-2`, name: "local_file_read", args: { path: `/${tag}/2` } },
        ]);
      };
      const [ra, rb] = await deadline(Promise.all([chat("REQ-alpha"), chat("REQ-bravo")]), 15_000, "two overlapping requests");
      assert.equal(ra.status, 200, ra.raw);
      assert.equal(rb.status, 200, rb.raw);
      for (const [tag, other] of [["alpha", "bravo"], ["bravo", "alpha"]] as const) {
        const turn = c.seen.find((t) => hasFeedback(t) && t.fullTranscriptText.includes(`REQ-${tag}`));
        assert.ok(turn, `${tag}: re-ask turn exists`);
        const blocks = parseResultBlocks(turn.fullTranscriptText);
        assert.deepEqual(blocks.map((b) => b.id), [`${tag}-1`, `${tag}-2`]);
        assert.deepEqual(blocks.map((b) => b.body), [`RESULT-for:/${tag}/1`, `RESULT-for:/${tag}/2`]);
        assert.equal(turn.fullTranscriptText.includes(other), false, `${tag}'s transcript must not mention ${other}`);
      }
      assert.equal(c.agent.invokeCalls.length, 4);
    });
  });

  it("(c3) cold start with several simultaneous requests: one agent start and one discovery are shared", { timeout: 30_000 }, async () => {
    await withScenario({}, async (c) => {
      c.setStart(async () => {
        await sleep(150);
        return c.handle;
      });
      const rs = await deadline(Promise.all([1, 2, 3, 4, 5].map((i) => chat(`c3-${i}`))), 15_000, "five simultaneous requests");
      for (const r of rs) assert.equal(r.status, 200, r.raw);
      assert.equal(c.startCalls(), 1, "a second spawn would die on the fixed agent port");
      assert.equal(c.agent.listCalls, 1);
      assert.equal(c.seen.length, 5);
      for (const t of c.seen) assert.equal(t.outpostLocalTools?.length, 3);
    });
  });

  // ---------------------------------------------------------------- (d) error / malformed results

  it("(d1) agent answers 500 with a huge body: error result, body truncated, instance token never leaks", { timeout: 30_000 }, async () => {
    await withScenario({}, async (c) => {
      c.agent.onInvoke = (_call, res) => sendText(res, 500, `${"X".repeat(2_000)}END`);
      script = (turn) =>
        hasFeedback(turn) ? finalText() : callEvents([{ id: "e500", name: "local_file_read", args: { path: "/e" } }]);
      const r = await deadline(chat("d1"), 10_000, "500 from agent");
      assert.equal(r.status, 200, r.raw);
      const text = feedbackTurn().fullTranscriptText;
      const blocks = parseResultBlocks(text);
      assert.equal(blocks.length, 1);
      assert.equal(blocks[0]!.isError, true);
      assert.match(blocks[0]!.body, /failed \(500\)/);
      assert.ok((blocks[0]!.body.match(/X/g) ?? []).length <= 500, "agent error body is cut to 500 chars");
      assert.equal(blocks[0]!.body.includes("END"), false);
      assert.equal(text.includes(AGENT_TOKEN), false, "instance token must not reach the model");
      assert.equal(c.logs.some((l) => l.includes(AGENT_TOKEN)), false, "instance token must not reach the logs");
      assert.equal(c.agent.badAuth, 0, "every request carried the instance token");
      assert.equal(c.events("gateway_tool_executed").some((e) => e.tool === "local_file_read" && e.ok === false), true);
    });
  });

  it("(d2) odd agent replies (plain text, empty, JSON error object, truncated JSON, dropped connection) each map to the right result block", { timeout: 30_000 }, async () => {
    await withScenario({}, async (c) => {
      c.agent.onInvoke = (call, res) => {
        const p = String(call.args.path);
        if (p.endsWith("/text")) return sendText(res, 200, "plain text result");
        if (p.endsWith("/empty")) {
          res.writeHead(200);
          return void res.end();
        }
        if (p.endsWith("/json-error")) return sendText(res, 200, '{"success":false,"error":"File not found"}', "application/json");
        if (p.endsWith("/crash")) return void res.socket?.destroy();
        if (p.endsWith("/truncated")) return sendText(res, 200, '{"a":');
        sendText(res, 404, "unknown");
      };
      const ids = ["text", "empty", "json-error", "crash", "truncated"];
      script = (turn) =>
        hasFeedback(turn)
          ? finalText()
          : callEvents(ids.map((id) => ({ id: `d2-${id}`, name: "local_file_read", args: { path: `/case/${id}` } })));
      const r = await deadline(chat("d2"), 10_000, "odd agent replies");
      assert.equal(r.status, 200, r.raw);
      const blocks = parseResultBlocks(feedbackTurn().fullTranscriptText);
      assert.deepEqual(blocks.map((b) => b.id), ids.map((id) => `d2-${id}`), "one block per call, in call order");
      const by = Object.fromEntries(blocks.map((b) => [b.id, b]));
      assert.deepEqual([by["d2-text"]!.isError, by["d2-text"]!.body], [false, "plain text result"]);
      assert.deepEqual([by["d2-empty"]!.isError, by["d2-empty"]!.body], [false, "[empty]"]);
      assert.deepEqual([by["d2-json-error"]!.isError, by["d2-json-error"]!.body], [false, '{"success":false,"error":"File not found"}']);
      assert.equal(by["d2-crash"]!.isError, true);
      assert.match(by["d2-crash"]!.body, /Outpost \/local\/invoke_tool request failed/);
      assert.deepEqual([by["d2-truncated"]!.isError, by["d2-truncated"]!.body], [false, '{"a":']);
    });
  });

  it("(d3) oversize results are truncated with an explicit notice and dropped results are announced, never silent", { timeout: 30_000 }, async () => {
    await withScenario({}, async (c) => {
      c.agent.onInvoke = (_call, res) => sendText(res, 200, "Y".repeat(100_000));
      script = (turn) =>
        hasFeedback(turn)
          ? finalText()
          : callEvents([
              { id: "big-1", name: "local_file_read", args: { path: "/big/1" } },
              { id: "big-2", name: "local_file_read", args: { path: "/big/2" } },
            ]);
      const r = await deadline(chat("d3"), 10_000, "oversize results");
      assert.equal(r.status, 200, r.raw);
      const text = feedbackTurn().fullTranscriptText;
      const blocks = parseResultBlocks(text);
      assert.equal(blocks.length, 1, "second result does not fit the round budget");
      assert.equal(blocks[0]!.id, "big-1");
      assert.match(blocks[0]!.body, /chars truncated/);
      assert.match(text, /tool result\(s\) omitted/);
    });
  });

  it("(d4) local_url_fetch to non-public addresses is blocked before reaching the agent; a public URL goes through", { timeout: 30_000 }, async () => {
    await withScenario({}, async (c) => {
      const cases: Array<{ id: string; args: Record<string, unknown>; blocked: boolean }> = [
        { id: "loopback", args: { url: "http://127.0.0.1:9/admin" }, blocked: true },
        { id: "decimal-ip", args: { url: "http://2130706433/" }, blocked: true },
        { id: "mapped-v6", args: { url: "http://[::ffff:127.0.0.1]/" }, blocked: true },
        { id: "metadata", args: { uri: "http://169.254.169.254/latest/meta-data/" }, blocked: true },
        { id: "urls-array", args: { urls: ["https://example.com/ok", "http://10.0.0.5/"] }, blocked: true },
        { id: "public", args: { url: "https://example.com/" }, blocked: false },
      ];
      script = (turn) =>
        hasFeedback(turn)
          ? finalText()
          : callEvents(cases.map((tc) => ({ id: `d4-${tc.id}`, name: "local_url_fetch", args: tc.args })));
      const r = await deadline(chat("d4"), 10_000, "url safety");
      assert.equal(r.status, 200, r.raw);
      const blocks = parseResultBlocks(feedbackTurn().fullTranscriptText);
      assert.deepEqual(blocks.map((b) => b.id), cases.map((tc) => `d4-${tc.id}`));
      for (const [i, tc] of cases.entries()) {
        assert.equal(blocks[i]!.isError, tc.blocked, tc.id);
        if (tc.blocked) assert.match(blocks[i]!.body, /Blocked local_url_fetch/, tc.id);
      }
      assert.equal(c.agent.invokeCalls.length, 1, "only the public URL reached the agent");
      assert.equal(c.agent.invokeCalls[0]!.args.url, "https://example.com/");
    });
  });

  it("(d5) a call without an arguments object is invoked with {} instead of crashing the loop", { timeout: 30_000 }, async () => {
    await withScenario({}, async (c) => {
      script = (turn) =>
        hasFeedback(turn)
          ? finalText()
          : [
              {
                type: "tool_calls",
                calls: [
                  { id: "noargs", name: "local_folder_list", argumentsJson: "", argsObject: undefined as unknown as Record<string, unknown> },
                ],
              },
              { type: "done", stopReason: "tool_calls" },
            ];
      const r = await deadline(chat("d5"), 10_000, "call without args");
      assert.equal(r.status, 200, r.raw);
      assert.deepEqual(c.agent.invokeCalls.map((i) => [i.tool, i.args]), [["folder_list", {}]]);
      const blocks = parseResultBlocks(feedbackTurn().fullTranscriptText);
      assert.equal(blocks.length, 1);
      assert.equal(blocks[0]!.isError, false);
    });
  });

  // ---------------------------------------------------------------- (e) EXECUTE flag

  it("(e) with ENABLED unset, EXECUTE=false, or ENABLED=false: nothing is discovered, nothing is executed on the agent", { timeout: 30_000 }, async () => {
    const matrix: Array<{ label: string; env: Record<string, string | undefined> }> = [
      { label: "ENABLED unset", env: { OUTPOST_LOCAL_TOOLS_ENABLED: undefined } },
      { label: "ENABLED=true EXECUTE=false", env: { OUTPOST_LOCAL_TOOLS_ENABLED: "true", OUTPOST_LOCAL_TOOLS_EXECUTE: "false" } },
      { label: "ENABLED=false EXECUTE=true", env: { OUTPOST_LOCAL_TOOLS_ENABLED: "false", OUTPOST_LOCAL_TOOLS_EXECUTE: "true" } },
    ];
    for (const m of matrix) {
      await withScenario({ env: m.env }, async (c) => {
        // Even if the model emits a local_* call, the gateway must not run it on the agent.
        script = () => callEvents([{ id: "e-1", name: "local_file_read", args: { path: "/e" } }]);
        const r = await deadline(chat(`e-${m.label}`), 10_000, `request (${m.label})`);
        assert.equal(r.status, 200, `${m.label}: ${r.raw}`);
        assert.equal(c.startCalls(), 0, `${m.label}: agent never started`);
        assert.equal(c.agent.listCalls, 0, `${m.label}: no discovery`);
        assert.equal(c.agent.invokeCalls.length, 0, `${m.label}: no local execution`);
        assert.equal(c.seen.length, 1, `${m.label}: the gateway did not run a tool round`);
        assert.equal(c.seen[0]!.outpostLocalTools, undefined, `${m.label}: no local tools declared`);
        assert.equal(c.seen.some(hasFeedback), false, `${m.label}: no tool result fed back`);
      });
    }
  });
});
