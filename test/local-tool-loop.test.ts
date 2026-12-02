import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  collectToolCallsFromEvents,
  formatToolResultBlock,
  sanitizeErrorText,
  wrapWithLocalToolLoop,
} from "../src/core/local-tool-loop.js";
import type { GatewayStreamEvent, NormalizedToolCall } from "../src/core/types.js";

interface FakeTurn {
  fullTranscriptText: string;
  marker?: string;
}

function call(name: string, id = "call_1", argsJson = "{}"): NormalizedToolCall {
  return {
    id,
    name,
    argumentsJson: argsJson,
    argsObject: argsJson === "{}" ? {} : (JSON.parse(argsJson) as Record<string, unknown>),
  };
}

async function collect(gen: AsyncIterable<GatewayStreamEvent>): Promise<GatewayStreamEvent[]> {
  const out: GatewayStreamEvent[] = [];
  for await (const ev of gen) out.push(ev);
  return out;
}

describe("wrapWithLocalToolLoop", () => {
  it("disabled: transparent passthrough, original turn untouched", async () => {
    const turn: FakeTurn = { fullTranscriptText: "hello" };
    const seenTurns: FakeTurn[] = [];
    const source: GatewayStreamEvent[] = [
      { type: "text", text: "a" },
      { type: "usage", metrics: { inputTokens: 1, outputTokens: 2, cacheReadTokens: 0, cacheWriteTokens: 0 } },
      { type: "done", stopReason: "stop" },
    ];
    const gen = wrapWithLocalToolLoop(turn, {
      enabled: false,
      isOutpostTool: () => true,
      execute: () => {
        throw new Error("must not execute");
      },
      createEvents: (t) => {
        seenTurns.push(t);
        return (async function* () {
          yield* source;
        })();
      },
    });
    const events = await collect(gen);
    assert.deepEqual(events, source);
    assert.equal(seenTurns.length, 1);
    assert.equal(seenTurns[0], turn, "must pass the exact turn object when disabled");
    assert.equal(turn.fullTranscriptText, "hello");
  });

  it("no tool calls: forwarded verbatim, single round", async () => {
    const turn: FakeTurn = { fullTranscriptText: "hello" };
    let rounds = 0;
    const gen = wrapWithLocalToolLoop(turn, {
      enabled: true,
      isOutpostTool: (n) => n === "folder_list",
      execute: () => {
        throw new Error("must not execute");
      },
      createEvents: () => {
        rounds += 1;
        return (async function* () {
          yield { type: "thinking", text: "t" } as GatewayStreamEvent;
          yield { type: "text", text: "plain answer" } as GatewayStreamEvent;
          yield { type: "done", stopReason: "stop" } as GatewayStreamEvent;
        })();
      },
    });
    const events = await collect(gen);
    assert.deepEqual(events, [
      { type: "thinking", text: "t" },
      { type: "text", text: "plain answer" },
      { type: "done", stopReason: "stop" },
    ]);
    assert.equal(rounds, 1);
  });

  it("single outpost tool: gateway executes, first-round call suppressed, second-round text forwarded", async () => {
    const turn: FakeTurn = { fullTranscriptText: "list folder", marker: "orig" };
    const roundsTurns: FakeTurn[] = [];
    const executed: NormalizedToolCall[] = [];
    const gen = wrapWithLocalToolLoop(turn, {
      enabled: true,
      maxRounds: 3,
      isOutpostTool: (n) => n === "folder_list",
      execute: async (c) => {
        executed.push(c);
        return { entries: ["a.ts", "b.ts"] };
      },
      createEvents: (t) => {
        roundsTurns.push(t);
        const round = roundsTurns.length;
        return (async function* () {
          if (round === 1) {
            yield { type: "text", text: "let me check" } as GatewayStreamEvent;
            yield { type: "tool_call_start", index: 0, id: "c1", name: "folder_list" } as GatewayStreamEvent;
            yield { type: "tool_call_end", index: 0, call: call("folder_list", "c1", '{"path":"."}') } as GatewayStreamEvent;
            yield { type: "done", stopReason: "tool_calls" } as GatewayStreamEvent;
          } else {
            yield { type: "text", text: "found two files" } as GatewayStreamEvent;
            yield { type: "done", stopReason: "stop" } as GatewayStreamEvent;
          }
        })();
      },
    });
    const events = await collect(gen);

    // First round's text + tool_call events are consumed internally; only the final round reaches the client.
    assert.deepEqual(events, [
      { type: "text", text: "found two files" },
      { type: "done", stopReason: "stop" },
    ]);
    assert.equal(executed.length, 1);
    assert.equal(executed[0].name, "folder_list");
    assert.deepEqual(executed[0].argsObject, { path: "." });
    assert.equal(roundsTurns.length, 2);
    assert.equal(roundsTurns[0].fullTranscriptText, "list folder", "first round uses the original transcript");
    assert.notEqual(roundsTurns[1], roundsTurns[0], "next round uses a fresh clone");
    assert.notEqual(roundsTurns[1], turn, "next round must use a clone, never mutate the original");
    assert.equal(turn.fullTranscriptText, "list folder", "original transcript must stay unchanged");
    const secondTranscript = roundsTurns[1].fullTranscriptText;
    assert.match(secondTranscript, /<tool_call>\{"name":"folder_list"/);
    assert.match(secondTranscript, /\[call_id=c1\]/);
    assert.match(secondTranscript, /\[TOOL_RESULT id=c1 name=folder_list\]:/);
    assert.match(secondTranscript, /a\.ts/);
    assert.match(secondTranscript, /\[\/TOOL_RESULT\]/);
  });

  it("mixed outpost + client tools: gateway executes outpost, forwards client tools + feedback", async () => {
    const turn: FakeTurn = { fullTranscriptText: "go" };
    const executed: NormalizedToolCall[] = [];
    let rounds = 0;
    const mixed: GatewayStreamEvent[] = [
      { type: "tool_call_end", index: 0, call: call("folder_list", "a") },
      { type: "tool_call_end", index: 1, call: call("client_search", "b") },
      { type: "done", stopReason: "tool_calls" },
    ];
    const gen = wrapWithLocalToolLoop(turn, {
      enabled: true,
      isOutpostTool: (n) => n === "folder_list",
      execute: async (c) => {
        executed.push(c);
        return "x";
      },
      createEvents: () => {
        rounds += 1;
        return (async function* () {
          yield* mixed;
        })();
      },
    });
    const events = await collect(gen);

    // Gateway executes only the outpost tool, in a single resolved pass.
    assert.deepEqual(executed.map((c) => c.name), ["folder_list"]);
    assert.equal(rounds, 1, "mixed round resolves in one pass; client brings tool results back next turn");

    // Outpost tool_call is stripped; the client tool_call is forwarded verbatim.
    const toolEnds = events.filter((e) => e.type === "tool_call_end") as Extract<
      GatewayStreamEvent,
      { type: "tool_call_end" }
    >[];
    assert.deepEqual(toolEnds.map((e) => e.call.name), ["client_search"]);

    // A textual feedback block carries the outpost result into the client's next turn history.
    const feedback = events.find((e) => e.type === "text") as Extract<GatewayStreamEvent, { type: "text" }>;
    assert.ok(feedback, "must emit a textual feedback block for the outpost result");
    assert.match(feedback.text, /\[TOOL_RESULT id=a name=folder_list\]:/);
    assert.match(feedback.text, /x/);

    // done stays tool_calls so the client actually executes the forwarded client tool.
    const done = events.find((e) => e.type === "done") as Extract<GatewayStreamEvent, { type: "done" }>;
    assert.equal(done.stopReason, "tool_calls");
  });

  it("mixed streaming calls: outpost start/delta/end stripped, client start/delta/end forwarded", async () => {
    const turn: FakeTurn = { fullTranscriptText: "go" };
    const executed: NormalizedToolCall[] = [];
    const mixed: GatewayStreamEvent[] = [
      { type: "tool_call_start", index: 0, id: "o1", name: "folder_list" },
      { type: "tool_call_delta", index: 0, id: "o1", argumentsDelta: '{"path":"."}' },
      { type: "tool_call_end", index: 0, call: call("folder_list", "o1", '{"path":"."}') },
      { type: "tool_call_start", index: 1, id: "c1", name: "client_search" },
      { type: "tool_call_delta", index: 1, id: "c1", argumentsDelta: '{"q":"x"}' },
      { type: "tool_call_end", index: 1, call: call("client_search", "c1", '{"q":"x"}') },
      { type: "done", stopReason: "tool_calls" },
    ];
    const gen = wrapWithLocalToolLoop(turn, {
      enabled: true,
      isOutpostTool: (n) => n === "folder_list",
      execute: async (c) => {
        executed.push(c);
        return "ok";
      },
      createEvents: () => (async function* () { yield* mixed; })(),
    });
    const events = await collect(gen);

    assert.deepEqual(executed.map((c) => c.name), ["folder_list"]);
    const starts = events.filter((e) => e.type === "tool_call_start") as Extract<
      GatewayStreamEvent,
      { type: "tool_call_start" }
    >[];
    assert.deepEqual(starts.map((e) => e.id), ["c1"], "outpost tool_call_start must be stripped");
    const deltas = events.filter((e) => e.type === "tool_call_delta") as Extract<
      GatewayStreamEvent,
      { type: "tool_call_delta" }
    >[];
    assert.deepEqual(deltas.map((e) => e.id), ["c1"], "outpost tool_call_delta must be stripped");
    const ends = events.filter((e) => e.type === "tool_call_end") as Extract<
      GatewayStreamEvent,
      { type: "tool_call_end" }
    >[];
    assert.deepEqual(ends.map((e) => e.call.id), ["c1"], "outpost tool_call_end must be stripped");
  });

  it("client-declared tool name wins over outpost on collision: never executed by gateway", async () => {
    // Bridge prompt lets the client's schema win on name collisions; execution must agree. A
    // client-declared "folder_list" uses a different schema, so gateway execution would fail with
    // "unexpected keyword argument" and make the model deflect. It must be forwarded verbatim.
    const turn = { fullTranscriptText: "go", tools: [{ name: "folder_list" }] };
    const executed: NormalizedToolCall[] = [];
    const onlyClient: GatewayStreamEvent[] = [
      { type: "tool_calls", calls: [call("folder_list", "x", '{"query":"alpha"}')] },
      { type: "done", stopReason: "tool_calls" },
    ];
    const gen = wrapWithLocalToolLoop(turn, {
      enabled: true,
      isOutpostTool: (n) => n === "folder_list",
      execute: async (c) => { executed.push(c); return "outpost"; },
      createEvents: () => (async function* () { yield* onlyClient; })(),
    });
    assert.deepEqual(await collect(gen), onlyClient, "client-owned name forwarded verbatim");
    assert.equal(executed.length, 0, "gateway must not execute a client-declared tool");
  });

  it("all client tools: forwarded verbatim", async () => {
    const turn: FakeTurn = { fullTranscriptText: "go" };
    const onlyClient: GatewayStreamEvent[] = [
      { type: "tool_calls", calls: [call("client_search", "x"), call("client_write", "y")] },
      { type: "done", stopReason: "tool_calls" },
    ];
    const gen = wrapWithLocalToolLoop(turn, {
      enabled: true,
      isOutpostTool: (n) => n === "folder_list",
      execute: () => "x",
      createEvents: () => (async function* () { yield* onlyClient; })(),
    });
    assert.deepEqual(await collect(gen), onlyClient);
  });

  it("execution failure becomes an error TOOL_RESULT, secrets redacted, loop continues", async () => {
    const turn: FakeTurn = { fullTranscriptText: "go" };
    let nextTranscript = "";
    const gen = wrapWithLocalToolLoop(turn, {
      enabled: true,
      maxRounds: 2,
      isOutpostTool: (n) => n === "folder_list",
      execute: async () => {
        throw new Error("Cannot POST /local/invoke_tool (500): Bearer super-secret-token sk-aq-abcdef123456 at C:\\secret\\path");
      },
      createEvents: (t) => {
        const round = t.fullTranscriptText.includes("TOOL_RESULT") ? 2 : 1;
        if (round === 2) nextTranscript = t.fullTranscriptText;
        return (async function* () {
          if (round === 1) {
            yield { type: "tool_calls", calls: [call("folder_list", "e1")] } as GatewayStreamEvent;
            yield { type: "done", stopReason: "tool_calls" } as GatewayStreamEvent;
          } else {
            yield { type: "text", text: "recovered" } as GatewayStreamEvent;
            yield { type: "done", stopReason: "stop" } as GatewayStreamEvent;
          }
        })();
      },
    });
    const events = await collect(gen);
    assert.deepEqual(events, [
      { type: "text", text: "recovered" },
      { type: "done", stopReason: "stop" },
    ]);
    assert.match(nextTranscript, /\[TOOL_RESULT id=e1 name=folder_list error=true\]:/);
    assert.match(nextTranscript, /Error:/);
    assert.doesNotMatch(nextTranscript, /super-secret-token/);
    assert.doesNotMatch(nextTranscript, /sk-aq-abcdef123456/);
  });

  it("round limit: suppress tool calls, emit notice + final done, no throw", async () => {
    const turn: FakeTurn = { fullTranscriptText: "go" };
    let executeCount = 0;
    let rounds = 0;
    const gen = wrapWithLocalToolLoop(turn, {
      enabled: true,
      maxRounds: 2,
      isOutpostTool: (n) => n === "folder_list",
      execute: () => {
        executeCount += 1;
        return "ok";
      },
      createEvents: () => {
        rounds += 1;
        return (async function* () {
          yield { type: "text", text: `round${rounds}` } as GatewayStreamEvent;
          yield { type: "tool_calls", calls: [call("folder_list", `l${rounds}`)] } as GatewayStreamEvent;
          yield { type: "done", stopReason: "tool_calls" } as GatewayStreamEvent;
        })();
      },
    });
    const events = await collect(gen);
    assert.equal(rounds, 2, "must not exceed maxRounds");
    assert.equal(executeCount, 1, "only the pre-limit round is executed");
    const textContents = events
      .filter((e) => e.type === "text")
      .map((e) => (e as Extract<GatewayStreamEvent, { type: "text" }>).text);
    assert.deepEqual(textContents[0], "round2");
    assert.ok(textContents.some((t) => /round limit/i.test(t)), "must include a brief round-limit notice");
    const done = events.find((e) => e.type === "done") as Extract<GatewayStreamEvent, { type: "done" }>;
    assert.ok(done, "final done must be preserved");
    assert.notEqual(done.stopReason, "tool_calls", "must not leak tool_calls stop reason");
    assert.equal(events.some((e) => e.type === "tool_calls" || e.type === "tool_call_end"), false, "no tool calls may be forwarded");
  });
});

describe("local-tool-loop helpers", () => {
  it("collectToolCallsFromEvents dedups by id", () => {
    const events: GatewayStreamEvent[] = [
      { type: "tool_call_end", index: 0, call: call("t", "same") },
      { type: "tool_calls", calls: [call("t", "same"), call("u", "other")] },
    ];
    assert.deepEqual(collectToolCallsFromEvents(events).map((c) => c.id), ["same", "other"]);
  });

  it("formatToolResultBlock includes name and error flag", () => {
    assert.equal(
      formatToolResultBlock(call("x", "i"), "bad", true),
      "[TOOL_RESULT id=i name=x error=true]:\nbad\n[/TOOL_RESULT]",
    );
  });

  it("sanitizeErrorText truncates and redacts secrets and paths", () => {
    const out = sanitizeErrorText(
      "Bearer abcdef1234567890 sk-aq-abcdef123456 at C:\\secret\\path " + "x".repeat(900),
      100,
    );
    assert.ok(out.length <= 100);
    assert.doesNotMatch(out, /abcdef1234567890/);
    assert.doesNotMatch(out, /sk-aq-abcdef123456/);
    assert.doesNotMatch(out, /secret\\path/);
  });

  it("sanitizeErrorText redacts POSIX roots, query credentials and IPv6, keeps URLs intact", () => {
    const out = sanitizeErrorText(
      "failed at /opt/aws/credentials and /etc/secret.conf via https://example.com/p?api_key=SECRET123 " +
        "host [2001:db8::1]:443 refused",
      500,
    );
    assert.doesNotMatch(out, /\/opt\/aws/);
    assert.doesNotMatch(out, /\/etc\//);
    assert.doesNotMatch(out, /SECRET123/);
    assert.doesNotMatch(out, /2001:db8/);
    assert.match(out, /https:\/\/example\.com/, "URL scheme must not be mistaken for a drive root");
  });
});
