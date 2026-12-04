import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  collectToolCallsFromEvents,
  formatToolResultBlock,
  sanitizeErrorText,
  serializeToolResult,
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
    // The live round must carry the same single `[ASSISTANT]` turn that the ledger replay produces,
    // otherwise the model reads the bare [TOOL_RESULT] as user-pasted content and disowns the numbers.
    assert.match(secondTranscript, /\[ASSISTANT\]:\n\[call_id=c1\]/);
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
    // P2-7: a DATA-level attribution line rides with the feedback so the next turn's upstream knows
    // the bare [TOOL_RESULT] blocks are the assistant's own executions, not user-pasted content.
    assert.match(feedback.text, /真实输出，不是用户粘贴或提供的内容/);
    // The `[ASSISTANT]:` marker is added only to the model's transcript, never to a text block
    // emitted to the client — an internal role header in the user's chat bubble looks like a bug.
    assert.doesNotMatch(feedback.text, /\[ASSISTANT\]:/);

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
    // The ceiling is announced to the USER in plain language. The internal diagnostic
    // ("[Gateway] Local tool round limit reached …") must never be streamed as the answer: it leaks
    // implementation detail into the conversation and says nothing the user can act on.
    assert.ok(
      textContents.some((t) => /用满 2 轮工具调用/.test(t)),
      "the user is told the work stopped partway, in words that mean something",
    );
    // P1-6: the notice must tell the user how to actually proceed, never promise a magic
    // "接着来" continue phrase that no code path implements.
    assert.ok(
      textContents.some((t) => /请重新发起该任务|未完成的部分单独说明后重试/.test(t)),
      "the user is given an honest way forward",
    );
    assert.equal(
      textContents.some((t) => /接着来/.test(t)),
      false,
      "must not promise a continue phrase the gateway does not implement",
    );
    assert.equal(
      textContents.some((t) => /\[Gateway\]|round limit reached/i.test(t)),
      false,
      "internal diagnostics must never reach the client",
    );
    const done = events.find((e) => e.type === "done") as Extract<GatewayStreamEvent, { type: "done" }>;
    assert.ok(done, "final done must be preserved");
    assert.notEqual(done.stopReason, "tool_calls", "must not leak tool_calls stop reason");
    assert.equal(events.some((e) => e.type === "tool_calls" || e.type === "tool_call_end"), false, "no tool calls may be forwarded");
  });
});

describe("local-tool-loop termination", () => {
  it("stops a chain that keeps repeating the same call instead of burning every round", async () => {
    // Measured live 2026-12-04: one request issued the identical `Get-CimInstance … node.exe` call in
    // rounds 1/3/5/7/8/10, spent all 12 rounds in six minutes and never answered. The chain has to be
    // cut, and the user must be told why in terms they can act on.
    let rounds = 0;
    let executeCount = 0;
    const events = await collect(wrapWithLocalToolLoop(
      { fullTranscriptText: "go" } as FakeTurn,
      {
        enabled: true,
        maxRounds: 12,
        isOutpostTool: (n) => n === "run_powershell",
        execute: () => {
          executeCount += 1;
          return "same output every time";
        },
        createEvents: () => (async function* () {
          rounds += 1;
          yield {
            type: "tool_calls",
            calls: [call("run_powershell", `id${rounds}`, '{"command":"Get-Date"}')],
          } as GatewayStreamEvent;
          yield { type: "done", stopReason: "tool_calls" } as GatewayStreamEvent;
        })(),
      },
    ));
    // Round 1 is new, rounds 2 and 3 repeat it; the stop fires on the third consecutive all-repeat round.
    assert.equal(rounds, 3, "must stop early instead of exhausting all 12 rounds");
    assert.equal(executeCount, 3, "a repeat is still executed — its output may legitimately have changed");
    const text = events
      .filter((e) => e.type === "text")
      .map((e) => (e as Extract<GatewayStreamEvent, { type: "text" }>).text)
      .join("\n");
    assert.match(text, /重复执行同样的操作/, "the user is told the real reason");
    assert.doesNotMatch(text, /\[Gateway\]|round limit/i, "internal diagnostics stay internal");
    const done = events.at(-1) as Extract<GatewayStreamEvent, { type: "done" }>;
    assert.equal(done.type, "done");
    assert.equal(done.stopReason, "stop", "a deliberate stop must never look like a truncation");
  });

  it("does not cut a chain that keeps producing new calls", async () => {
    let rounds = 0;
    const events = await collect(wrapWithLocalToolLoop(
      { fullTranscriptText: "go" } as FakeTurn,
      {
        enabled: true,
        maxRounds: 5,
        isOutpostTool: () => true,
        execute: () => "ok",
        createEvents: () => (async function* () {
          rounds += 1;
          yield {
            type: "tool_calls",
            calls: [call("folder_list", `id${rounds}`, JSON.stringify({ path: `dir${rounds}` }))],
          } as GatewayStreamEvent;
        })(),
      },
    ));
    assert.equal(rounds, 5, "distinct calls are allowed to use the whole budget");
    const text = events
      .filter((e) => e.type === "text")
      .map((e) => (e as Extract<GatewayStreamEvent, { type: "text" }>).text)
      .join("\n");
    assert.doesNotMatch(text, /重复执行同样的操作/);
  });

  it("marks a repeated call's result so the model does not read it as new evidence", async () => {
    let rounds = 0;
    const transcripts: string[] = [];
    await collect(wrapWithLocalToolLoop(
      { fullTranscriptText: "go" } as FakeTurn,
      {
        enabled: true,
        maxRounds: 3,
        isOutpostTool: () => true,
        execute: () => "the answer is 42",
        createEvents: (t) => {
          transcripts.push(t.fullTranscriptText);
          rounds += 1;
          const n = rounds;
          return (async function* () {
            // Round 2 issues the SAME call as round 1; round 3 gives up so the chain ends normally.
            yield n <= 2
              ? ({ type: "tool_calls", calls: [call("folder_list", `id${n}`, '{"path":"C:\\\\proj"}')] } as GatewayStreamEvent)
              : ({ type: "text", text: "final" } as GatewayStreamEvent);
          })();
        },
      },
    ));
    assert.equal(rounds, 3);
    assert.match(
      transcripts[2]!,
      /identical call already executed in round 1/,
      "the repeat note must reach the model before it answers",
    );
    // The note must not replace the output: the model still needs the actual result text.
    assert.match(transcripts[2]!, /the answer is 42/);
  });

  it("synthesizes a length-limited done when the final tool round has no done event", async () => {
    const events = await collect(wrapWithLocalToolLoop(
      { fullTranscriptText: "go" },
      {
        enabled: true,
        maxRounds: 1,
        isOutpostTool: () => true,
        execute: () => { throw new Error("must not execute at the limit"); },
        createEvents: () => (async function* () {
          yield { type: "tool_call_end", index: 0, call: call("folder_list") } as GatewayStreamEvent;
        })(),
      },
    ));
    // A deliberate round-ceiling stop must be `stop`, not `length`: `length` maps to
    // `max_tokens`/`incomplete` on the wire, which makes clients auto-continue and re-run the same
    // work (observed live: the ceiling notice appeared twice and the turn took 7m36s).
    assert.deepEqual(events.at(-1), { type: "done", stopReason: "stop" });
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

  it("sanitizeErrorText redacts JSON credentials and paths containing spaces", () => {
    const jsonError = sanitizeErrorText('failed: {"password":"hunter2","apiKey":"abc123"}');
    assert.doesNotMatch(jsonError, /hunter2|abc123/);
    assert.match(jsonError, /REDACTED/);
    const spaced = sanitizeErrorText("cannot open C:\\Program Files\\Amazon Quick\\session\\token.json");
    assert.doesNotMatch(spaced, /Program Files|Amazon Quick/);
    assert.match(spaced, /<path>/);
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

  it("serializeToolResult caps oversized output and says how much was dropped", () => {
    // A single folder_list / file read can return far more than one upstream frame holds (64KB).
    // Silent truncation is worse than none: the model answers as if it had seen everything.
    const huge = "x".repeat(50_000);
    const out = serializeToolResult(huge);
    assert.ok(out.length < 20_000, `result must be capped, got ${out.length}`);
    assert.match(out, /gateway: \d+ chars truncated/);
    assert.match(out, /narrow the query|smaller range/i);
  });

  it("serializeToolResult leaves small results untouched (no note added)", () => {
    assert.equal(serializeToolResult("ok"), "ok");
    assert.equal(serializeToolResult({ a: 1 }), '{"a":1}');
    assert.equal(serializeToolResult([1, 2, 3]), "[1,2,3]");
  });

  it("round feedback stays bounded when several results are large", async () => {
    // Per-result capping alone is not enough: many large results in one round accumulate in
    // fullTranscriptText and can push the next upstream frame over its hard limit.
    const big = "y".repeat(16_000);
    let round = 0;
    const seen: string[] = [];
    const gen = wrapWithLocalToolLoop<FakeTurn>(
      { fullTranscriptText: "hello" },
      {
        enabled: true,
        isOutpostTool: (n) => n === "big",
        maxRounds: 3,
        createEvents(turn) {
          seen.push(turn.fullTranscriptText);
          round += 1;
          if (round === 1) {
            return (async function* () {
              yield { type: "tool_calls", calls: [
                { id: "a", name: "big", argumentsJson: "{}" },
                { id: "b", name: "big", argumentsJson: "{}" },
                { id: "c", name: "big", argumentsJson: "{}" },
              ] } as GatewayStreamEvent;
              yield { type: "done", stopReason: "tool_calls" } as GatewayStreamEvent;
            })();
          }
          return (async function* () {
            yield { type: "text", text: "final" } as GatewayStreamEvent;
            yield { type: "done", stopReason: "stop" } as GatewayStreamEvent;
          })();
        },
        execute: () => big,
      },
    );
    for await (const _ev of gen) { /* drain */ }
    const secondRound = seen[1] || "";
    assert.ok(secondRound.length < 30_000, `feedback must stay bounded, got ${secondRound.length}`);
    assert.match(secondRound, /tool result\(s\) omitted/, "dropped results must be announced");
  });

  it("round feedback respects the exact maxChars cap even with an omitted-results note", async () => {
    // P2-8: `omittedNote` is appended AFTER the results, so budgeting only against `head` let the
    // total reach maxChars + note.length. The feedback appended to fullTranscriptText must never
    // exceed the caller's cap — the next upstream frame is hard-capped at 64KB.
    const maxChars = 1000;
    let round = 0;
    let feedback = "";
    const gen = wrapWithLocalToolLoop<FakeTurn>(
      { fullTranscriptText: "hello" },
      {
        enabled: true,
        isOutpostTool: (n) => n === "big",
        maxRounds: 2,
        toolFeedbackChars: maxChars,
        onRoundFeedback: (text) => { feedback = text; },
        createEvents() {
          round += 1;
          if (round === 1) {
            const calls = Array.from({ length: 10 }, (_, i) => call("big", `a${i}`));
            return (async function* () {
              yield { type: "tool_calls", calls } as GatewayStreamEvent;
              yield { type: "done", stopReason: "tool_calls" } as GatewayStreamEvent;
            })();
          }
          return (async function* () {
            yield { type: "text", text: "final" } as GatewayStreamEvent;
            yield { type: "done", stopReason: "stop" } as GatewayStreamEvent;
          })();
        },
        execute: () => "x".repeat(53),
      },
    );
    for await (const _ev of gen) { /* drain */ }
    assert.ok(feedback, "onRoundFeedback must fire with the exact appended block");
    assert.ok(
      feedback.length <= maxChars,
      `feedback must respect the exact ${maxChars}-char cap, got ${feedback.length}`,
    );
    assert.match(feedback, /tool result\(s\) omitted/, "dropped results must still be announced");
    assert.match(feedback, /narrower arguments if still needed/, "the omitted note must stay intact");
  });

  it("announces truncation even when the feedback budget is smaller than the call block", async () => {
    // A tiny toolFeedbackChars makes the call block alone exceed the budget. A silent clamp here
    // reads like a complete transcript; the model then asserts numbers it never saw.
    let round = 0;
    const seen: string[] = [];
    const gen = wrapWithLocalToolLoop<FakeTurn>(
      { fullTranscriptText: "hello" },
      {
        enabled: true,
        isOutpostTool: (n) => n === "x",
        maxRounds: 2,
        toolFeedbackChars: 40,
        createEvents(turn) {
          seen.push(turn.fullTranscriptText);
          round += 1;
          if (round === 1) {
            return (async function* () {
              yield { type: "tool_calls", calls: [
                { id: "a", name: "x", argumentsJson: '{"path":"a-very-long-argument"}' },
              ] } as GatewayStreamEvent;
              yield { type: "done", stopReason: "tool_calls" } as GatewayStreamEvent;
            })();
          }
          return (async function* () {
            yield { type: "text", text: "final" } as GatewayStreamEvent;
            yield { type: "done", stopReason: "stop" } as GatewayStreamEvent;
          })();
        },
        execute: () => "result",
      },
    );
    for await (const _ev of gen) { /* drain */ }
    assert.match(seen[1] || "", /round feedback exceeded/, "the truncation notice must survive the clamp");
  });

  it("reports each executed outpost round so the ledger can persist it", async () => {
    // Without this hook the ledger stored the question and the final answer but never the tool call
    // or its result, so a conversation moved to another account re-ran the same lookups from scratch.
    const turn: FakeTurn = { fullTranscriptText: "[USER]:\n列出桌面" };
    const recorded: string[] = [];
    let round = 0;
    const gen = wrapWithLocalToolLoop(turn, {
      enabled: true,
      isOutpostTool: (name) => name === "folder_list",
      createEvents: () => {
        round += 1;
        if (round === 1) {
          return (async function* () {
            yield { type: "tool_calls", calls: [call("folder_list", "c1")] } as GatewayStreamEvent;
            yield { type: "done", stopReason: "tool_calls" } as GatewayStreamEvent;
          })();
        }
        return (async function* () {
          yield { type: "text", text: "桌面上有 3 个文件" } as GatewayStreamEvent;
          yield { type: "done", stopReason: "stop" } as GatewayStreamEvent;
        })();
      },
      execute: () => ["a.txt", "b.txt", "c.txt"],
      onRoundFeedback: (feedback) => recorded.push(feedback),
    });
    for await (const _ev of gen) { /* drain */ }

    assert.equal(recorded.length, 1, "exactly one outpost round is reported");
    assert.match(recorded[0]!, /<tool_call>/, "the call itself is recorded");
    assert.match(recorded[0]!, /\[TOOL_RESULT id=c1 name=folder_list\]/, "the result is recorded");
    assert.match(recorded[0]!, /a\.txt/, "the result payload is recorded");
    // Ledger turns are bare payload by contract — `transcript()` re-adds the role marker. Storing a
    // marked block here would double-mark every replay (`[ASSISTANT]:\n[ASSISTANT]:\n...`).
    assert.doesNotMatch(recorded[0]!, /\[ASSISTANT\]:/);
  });

  it("reports the ROUND's conversationKey, not the caller's (KEY MISS RECOVERY)", async () => {
    // The engine rewrites `conversationKey` in place when a reopened window's fresh `anc_` key is
    // recovered by a ledger content match. The hook used to read the caller's object, so the round was
    // filed under the ORPHAN window key while the matched conversation gained nothing — measured live
    // before the fix: `anc_brandNewWindow` got the tool round, `anc_realConv` did not.
    const ORPHAN = "gk_t:anc_brandNewWindow";
    const MATCHED = "gk_t:anc_realConv";
    const turn = { fullTranscriptText: "[USER]:\n用 folder_list 列目录", conversationKey: ORPHAN };
    const keys: Array<string | undefined> = [];
    let round = 0;
    const gen = wrapWithLocalToolLoop(turn, {
      enabled: true,
      isOutpostTool: (name) => name === "folder_list",
      createEvents: (t) => {
        round += 1;
        if (round === 1) {
          // Simulate the engine's recovery: mutate the round's own turn in place.
          (t as { conversationKey?: string }).conversationKey = MATCHED;
          return (async function* () {
            yield { type: "tool_calls", calls: [call("folder_list", "c1")] } as GatewayStreamEvent;
            yield { type: "done", stopReason: "tool_calls" } as GatewayStreamEvent;
          })();
        }
        return (async function* () {
          yield { type: "text", text: "done" } as GatewayStreamEvent;
          yield { type: "done", stopReason: "stop" } as GatewayStreamEvent;
        })();
      },
      execute: () => ["a.txt"],
      onRoundFeedback: (_feedback, _calls, key) => keys.push(key),
    });
    for await (const _ev of gen) { /* drain */ }

    assert.deepEqual(keys, [MATCHED], "the recovered key must be used, not the orphan one");
    assert.equal(turn.conversationKey, ORPHAN, "the caller's object is never mutated");
  });

  it("a throwing onRoundFeedback hook never breaks the turn", async () => {
    const turn: FakeTurn = { fullTranscriptText: "x" };
    let round = 0;
    const gen = wrapWithLocalToolLoop(turn, {
      enabled: true,
      isOutpostTool: (name) => name === "folder_list",
      createEvents: () => {
        round += 1;
        if (round === 1) {
          return (async function* () {
            yield { type: "tool_calls", calls: [call("folder_list", "c1")] } as GatewayStreamEvent;
            yield { type: "done", stopReason: "tool_calls" } as GatewayStreamEvent;
          })();
        }
        return (async function* () {
          yield { type: "text", text: "ok" } as GatewayStreamEvent;
          yield { type: "done", stopReason: "stop" } as GatewayStreamEvent;
        })();
      },
      execute: () => "result",
      onRoundFeedback: () => { throw new Error("ledger exploded"); },
    });
    const events = await collect(gen);
    assert.ok(events.some((e) => e.type === "text"), "the client still gets its answer");
    assert.equal(events.at(-1)!.type, "done");
  });

  it("a client-only round does not report feedback", async () => {
    const turn: FakeTurn = { fullTranscriptText: "x" };
    let reported = 0;
    const gen = wrapWithLocalToolLoop(turn, {
      enabled: true,
      isOutpostTool: () => false,
      createEvents: () => (async function* () {
        yield { type: "tool_calls", calls: [call("client_tool", "c1")] } as GatewayStreamEvent;
        yield { type: "done", stopReason: "tool_calls" } as GatewayStreamEvent;
      })(),
      execute: () => "unused",
      onRoundFeedback: () => { reported += 1; },
    });
    for await (const _ev of gen) { /* drain */ }
    assert.equal(reported, 0, "the client owns this round; the gateway must not record it");
  });
});

describe("gateway-run tool announcement", () => {
  it("identifies the outpost tools the gateway executes", async () => {
    // The prompt lists client and gateway tools side by side. Without telling the model which names
    // actually reach the machine, it reaches for a familiar client one (), which cannot see the
    // user's disk, and then reports — correctly but uselessly — that it cannot reach the file while the
    // gateway's own tools were working.
    const { resolveBridgeTools, outpostToolNames } = await import("../src/core/tool-bridge.js");
    const turnTools = [{ name: "bash", description: "client", inputSchema: { type: "object" } }];
    const outpost = [{ name: "folder_list", description: "list a folder", inputSchema: { type: "object" } }];
    let captured: readonly import("../src/core/types.js").NormalizedTool[] = [];
    await resolveBridgeTools(true, turnTools, async () => outpost, (tools) => { captured = tools; });
    assert.deepEqual([...outpostToolNames(captured, turnTools)], ["folder_list"]);
  });

  it("announces them in one prompt line instead of per-description prefixes", async () => {
    // A per-description prefix costs bytes inside a schema block squeezed against a hard wire ceiling;
    // 41 prefixes pushed a 60-tool set 41 bytes over the compaction contract. The names go in the body.
    const { buildToolBridgePrompt } = await import("../src/core/tool-bridge.js");
    const tools = [{ name: "folder_list", description: "list a folder", inputSchema: { type: "object" } }];
    const withNames = buildToolBridgePrompt(tools, "auto", { gatewayRunTools: ["folder_list"] });
    assert.match(withNames, /[TOOL_RESULT]/);
    assert.match(withNames, /folder_list/);
    const withoutNames = buildToolBridgePrompt(tools, "auto", {});
    assert.equal(withoutNames.includes("Executed on my machine by my script"), false);
  });

  it("a plain client-only prompt keeps the old shape", async () => {
    const { buildToolBridgePrompt } = await import("../src/core/tool-bridge.js");
    const out = buildToolBridgePrompt(
      [{ name: "Read", description: "read file", inputSchema: { type: "object" } }],
      "auto",
      {},
    );
    assert.match(out, /Output format preference:/);
    assert.equal(out.includes("Executed on my machine by my script"), false);
  });
});

describe("client tools win, outpost tools fill the gaps", () => {
  it("client tools still win a name collision", async () => {
    // Reversing this was tempting, but it is harmful: the 41 outpost schemas squeezed to the front
    // hit the compaction gate (bare names -> model refuses to call), and an outpost schema applied
    // to a client call fails with "unexpected keyword argument". Listing order stays client-first.
    const { mergeOutpostBridgeTools } = await import("../src/core/tool-bridge.js");
    const merged = mergeOutpostBridgeTools(
      [{ name: "bash", description: "client", inputSchema: { type: "object" } }],
      [{ name: "bash", description: "outpost", inputSchema: { type: "object" } },
       { name: "folder_list", description: "list", inputSchema: { type: "object" } }],
    );
    assert.equal(merged.length, 2);
    assert.equal(merged.find((t) => t.name === "bash")!.description, "client", "client wins the name");
    assert.ok(merged.some((t) => t.name === "folder_list"), "non-colliding outpost tool is still offered");
  });

  it("announces only non-colliding outpost names", async () => {
    // `bash` collides, so the gateway does NOT execute it — announcing it would be a false promise.
    const { outpostToolNames } = await import("../src/core/tool-bridge.js");
    const turnTools = [{ name: "bash", description: "client", inputSchema: { type: "object" } }];
    const outpost = [
      { name: "bash", description: "outpost", inputSchema: { type: "object" } },
      { name: "folder_list", description: "list", inputSchema: { type: "object" } },
    ];
    assert.deepEqual([...outpostToolNames(outpost, turnTools)], ["folder_list"]);
  });
});

describe("sanitizeErrorText: JSON credentials (2026-12-05)", () => {
  // A tool that echoes its own config used to leak credentials straight back to the model.
  const clean = (s: string) => sanitizeErrorText(new Error(s));

  it("redacts credential values under any credential-shaped key", () => {
    const out = clean(
      '{"dbPassword":"p@ss","authToken":"t0k","clientSecret":"x1","PASSWORD":"p2","Api-Key":"k9",' +
        '"AWS_SECRET_ACCESS_KEY":"s3","access_token":"at","refreshToken":"rt","idToken":"it","id_token":"it2",' +
        '"private_key":"pk","apikey":"ak","token":"tk","my_custom_token":"v","user-token":"v2",' +
        '"sessionToken":"v3","csrf_token":"v4","secret":"s9","credential":"c1","credentials":"c2"}',
    );
    for (const secret of ["p@ss", "t0k", "x1", "p2", "k9", "s3", "at", "rt", "it", "it2", "pk", "ak", "tk", "v", "v2", "v3", "v4", "s9", "c1", "c2"]) {
      assert.ok(!out.includes(`"${secret}"`), `value of a credential key leaked: ${secret}`);
    }
  });

  it("keeps metadata and usage counters readable (over-redaction would hide what the model needs)", () => {
    const out = clean(
      '{"secretary":"Bob","passwordHint":"mother maiden name","credentialCount":7,"keyName":"prod-eu",' +
        '"tokenType":"Bearer","tokenExpiresAt":1700000000,"apiKeyVersion":2,"maxTokens":4096,' +
        '"tokenCount":123,"tokensUsed":456,"input_tokens":10,"outputTokens":20,"total_tokens":30}',
    );
    assert.ok(!out.includes("REDACTED"), `nothing here is a credential; got: ${out}`);
    assert.ok(out.includes('"secretary":"Bob"'));
    assert.ok(out.includes('"passwordHint":"mother maiden name"'));
    assert.ok(out.includes('"keyName":"prod-eu"'));
    assert.ok(out.includes('"maxTokens":4096'));
    assert.ok(out.includes('"tokenCount":123'));
    assert.ok(out.includes('"tokensUsed":456'));
    assert.ok(out.includes('"total_tokens":30'));
  });

  it("covers string, numeric and boolean values; leaves null alone", () => {
    const out = clean('{"token": 12345, "password": null, "apiKey": "", "pin": true}');
    assert.ok(!out.includes("12345"));
    assert.ok(!out.includes('""'));
    assert.ok(out.includes('"password": null'), "a null value carries nothing and keeps the JSON readable");
  });

  it("covers a string value that contains escaped quotes", () => {
    const out = clean('{"password":"has \\"escaped\\" quote"} trailing');
    assert.ok(!out.includes("escaped"));
    assert.ok(out.includes("trailing"), "text after the pair must survive");
  });

  // The input is assembled from character codes on purpose: a template literal written through a
  // shell turned `\t` into a TAB and made this very path look like it leaked.
  const SPACED_WINDOWS_PATH = [
    "cannot open C:", "Program Files", "Amazon Quick", "session", "token.json",
  ].join("\\");

  it("a Windows path containing spaces is hidden as a whole", () => {
    const out = clean(SPACED_WINDOWS_PATH);
    assert.equal(out, "cannot open <path>");
    for (const fragment of ["Program Files", "Amazon Quick", "session", "token.json"]) {
      assert.ok(!out.includes(fragment), `path fragment leaked: ${fragment}`);
    }
  });

  it("text with no JSON in it is left alone", () => {
    assert.equal(clean("plain error without any json"), "plain error without any json");
  });
});
