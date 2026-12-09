import { isGatewayUrlFetchEnabled } from "../src/core/gateway-url-fetch.js";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { encodeEventStream } from "../src/aws-quick/event-stream-cbor.js";
import { serializeOAuthCredential } from "../src/aws-quick/oauth-client.js";
import { loadConfigFromEnv } from "../src/core/config.js";
import { QuickExecutionEngine } from "../src/core/engine.js";
import {
  formatPowerShellResult,
  GATEWAY_POWERSHELL_TOOL,
  GATEWAY_POWERSHELL_TOOL_NAME,
  isGatewayPowerShellEnabled,
  isGatewayPowerShellTool,
  resolveGatewayPowerShellTimeoutMs,
  runGatewayPowerShell,
} from "../src/core/gateway-powershell.js";
import { isGatewayPythonEnabled } from "../src/core/gateway-python.js";
import {
  capFeedback,
  collectToolCallsFromEvents,
  fenceGatewayFeedback,
  formatAssistantToolCallBlock,
  formatToolResultBlock,
  resolveGatewayToolLoop,
  unfenceGatewayFeedback,
  withUserRoleMarker,
  wrapWithGatewayToolLoop,
} from "../src/core/gateway-tool-loop.js";
import type { GatewayStreamEvent, NormalizedToolCall } from "../src/core/types.js";
import { UpstreamKeyPool } from "../src/core/key-pool.js";
import { buildToolBridgePrompt } from "../src/core/tool-bridge.js";
import { parseAnthropicMessagesRequest } from "../src/protocols/anthropic.js";
import { parseChatCompletionsRequest } from "../src/protocols/openai.js";
import { UsageTracker } from "../src/services/usage-tracker.js";

const psCall = (command: string, id = "call_ps_1"): NormalizedToolCall => ({
  id,
  name: GATEWAY_POWERSHELL_TOOL_NAME,
  argumentsJson: JSON.stringify({ command }),
  argsObject: { command },
});
const clientCall = (name: string, id = "call_c_1"): NormalizedToolCall => ({
  id,
  name,
  argumentsJson: "{}",
  argsObject: {},
});
const textThen = (text: string, stopReason: "stop" | "tool_calls" = "stop"): GatewayStreamEvent[] => [
  { type: "text", text },
  { type: "done", stopReason },
];
/** A round whose events end in the given calls (batched form, as the non-stream parser emits). */
const callsThen = (...calls: NormalizedToolCall[]): GatewayStreamEvent[] => [
  { type: "text", text: "" },
  { type: "tool_calls", calls },
  { type: "done", stopReason: "tool_calls" },
];
async function drain(gen: AsyncIterable<GatewayStreamEvent>): Promise<GatewayStreamEvent[]> {
  const out: GatewayStreamEvent[] = [];
  for await (const ev of gen) out.push(ev);
  return out;
}

describe("gateway-powershell: module", () => {
  it("advertises exactly one required `command` string and no other parameter", () => {
    assert.equal(GATEWAY_POWERSHELL_TOOL.name, "run_powershell");
    assert.deepEqual(GATEWAY_POWERSHELL_TOOL.inputSchema.required, ["command"]);
    assert.deepEqual(Object.keys(GATEWAY_POWERSHELL_TOOL.inputSchema.properties), ["command"]);
  });

  it("recognises only its own exact tool name", () => {
    assert.equal(isGatewayPowerShellTool("run_powershell"), true);
    assert.equal(isGatewayPowerShellTool("  run_powershell "), true);
    assert.equal(isGatewayPowerShellTool("Run_PowerShell"), false);
    assert.equal(isGatewayPowerShellTool("run_bash"), false);
    assert.equal(isGatewayPowerShellTool(undefined), false);
  });

  it("enabled by default; `GATEWAY_POWERSHELL_ENABLED=false` turns it off; other values stay on", () => {
    assert.equal(isGatewayPowerShellEnabled({}), process.platform === "win32");
    assert.equal(isGatewayPowerShellEnabled({ GATEWAY_POWERSHELL_ENABLED: "false" }), false);
    assert.equal(isGatewayPowerShellEnabled({ GATEWAY_POWERSHELL_ENABLED: " FALSE " }), false);
    assert.equal(isGatewayPowerShellEnabled({ GATEWAY_POWERSHELL_ENABLED: "true" }), process.platform === "win32");
    assert.equal(isGatewayPowerShellEnabled({ GATEWAY_POWERSHELL_ENABLED: "0" }), process.platform === "win32");
  });

  it("timeout: 120s default, env override honoured, junk falls back to the default, floor 1s", () => {
    assert.equal(resolveGatewayPowerShellTimeoutMs({}), 120_000);
    assert.equal(resolveGatewayPowerShellTimeoutMs({ GATEWAY_POWERSHELL_TIMEOUT_MS: "5000" }), 5_000);
    assert.equal(resolveGatewayPowerShellTimeoutMs({ GATEWAY_POWERSHELL_TIMEOUT_MS: "abc" }), 120_000);
    assert.equal(resolveGatewayPowerShellTimeoutMs({ GATEWAY_POWERSHELL_TIMEOUT_MS: "0" }), 120_000);
    assert.equal(resolveGatewayPowerShellTimeoutMs({ GATEWAY_POWERSHELL_TIMEOUT_MS: "500" }), 1_000);
  });

  it("formats stdout, stderr, exit code and the real timeout", () => {
    const base = { stdout: "hello\n", stderr: "", exitCode: 0, timedOut: false, timeoutMs: 5_000 };
    assert.equal(formatPowerShellResult(base), "hello\n[exitCode: 0]");
    assert.equal(formatPowerShellResult({ ...base, stderr: "warn\n" }), "stderr:\nwarn\nhello\n[exitCode: 0]");
    assert.equal(formatPowerShellResult({ ...base, stdout: "" }), "[no output]\n[exitCode: 0]");
    assert.equal(
      formatPowerShellResult({ ...base, timedOut: true, exitCode: null }),
      "[gateway: command timed out after 5000ms]\nhello\n[exitCode: n/a]",
    );
    // A timeout keeps whatever exit code was observed; the notice never rewrites it.
    assert.equal(
      formatPowerShellResult({ ...base, timedOut: true, exitCode: 0 }),
      "[gateway: command timed out after 5000ms]\nhello\n[exitCode: 0]",
    );
  });
});

describe("gateway-powershell: real execution on this host", { skip: process.platform !== "win32" }, () => {
  it("runs a command and returns real stdout with UTF-8 intact for non-ASCII output", async () => {
    const r = await runGatewayPowerShell("[Console]::WriteLine('中文-ok-' + (6*7))", 20_000);
    assert.equal(r.exitCode, 0, r.stderr);
    assert.equal(r.timedOut, false);
    assert.equal(r.stdout.trim(), "中文-ok-42");
  });

  it("reads a UTF-8 (no BOM) file without -Encoding, and what it writes reads back unchanged", async () => {
    // PowerShell 5.1 defaults these cmdlets to the ANSI code page (GBK here). The preamble must move
    // the read AND write defaults together, or a plain write-then-read round trip turns into mojibake.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gw-ps-enc-"));
    try {
      const file = path.join(dir, "样本.py");
      const line = "# 中文注释：失败。会话 —— 测试";
      fs.writeFileSync(file, `${line}\r\n`, { encoding: "utf8" }); // Node writes UTF-8 without a BOM
      const read = await runGatewayPowerShell(`Get-Content -LiteralPath '${file}'`, 20_000);
      assert.equal(read.exitCode, 0, read.stderr);
      assert.equal(read.stdout.trim(), line, read.stdout);
      // Decoded text survives a pipeline: `Get-Content | Select-String` with a Chinese pattern.
      const piped = await runGatewayPowerShell(
        `Get-Content -LiteralPath '${file}' | Select-String -Pattern '失败' | ForEach-Object { $_.Line }`,
        20_000,
      );
      assert.equal(piped.stdout.trim(), line, piped.stdout);
      const roundTrip = await runGatewayPowerShell(
        `'${line}' | Set-Content -LiteralPath '${file}'; Get-Content -LiteralPath '${file}'`,
        20_000,
      );
      assert.equal(roundTrip.stdout.trim(), line, roundTrip.stdout);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("passes `$` through untouched (no outer-shell expansion) and reports a failing exit code", async () => {
    const r = await runGatewayPowerShell("$x = 3; Write-Output ($x * 9); throw 'boom'", 20_000);
    assert.equal(r.stdout.trim(), "27");
    assert.notEqual(r.exitCode, 0);
    assert.equal(r.stderr.includes("boom"), true);
  });

  it("times out and kills the whole process tree when a child keeps a grandchild alive", async () => {
    // `powershell.exe` spawns a `cmd` that sleeps 30s. Killing only the parent would leave the pipe
    // open and this test would hang for the full 30s instead of returning at the timeout.
    const started = Date.now();
    const r = await runGatewayPowerShell("cmd /c ping -n 30 127.0.0.1 > $null", 2_000);
    const elapsed = Date.now() - started;
    assert.equal(r.timedOut, true);
    assert.ok(elapsed < 10_000, `returned after ${elapsed}ms`);
  });

  it("rejects an empty command without spawning", async () => {
    const r = await runGatewayPowerShell("   ");
    assert.equal(r.exitCode, null);
    assert.equal(r.stderr, "empty command");
  });
});

describe("gateway-tool-loop: helpers", () => {
  it("resolves the loop config: only a master switch, no round limit", () => {
    // Either local executor arms the loop; `isGatewayTool` decides which names it owns.
    const anyLocalExecutor = process.platform === "win32" || isGatewayPythonEnabled({}) || isGatewayUrlFetchEnabled({});
    assert.deepEqual(resolveGatewayToolLoop({}), { enabled: anyLocalExecutor });
    assert.equal(
      resolveGatewayToolLoop({
        GATEWAY_POWERSHELL_ENABLED: "false",
        GATEWAY_PYTHON_ENABLED: "false",
        GATEWAY_URL_FETCH_ENABLED: "false",
      }).enabled,
      false,
      "both executors off means no loop",
    );
    // A leftover GATEWAY_TOOL_MAX_ROUNDS in the environment is ignored, not read as a limit.
    assert.deepEqual(resolveGatewayToolLoop({ GATEWAY_TOOL_MAX_ROUNDS: "3" }), { enabled: anyLocalExecutor });
  });

  it("collects calls from batched and streamed events, deduplicated by id", () => {
    const a = psCall("a", "id-a");
    const b = clientCall("Read", "id-b");
    const events: GatewayStreamEvent[] = [
      { type: "tool_call_start", index: 0, id: "id-a", name: a.name },
      { type: "tool_call_delta", index: 0, id: "id-a", argumentsDelta: "{}" },
      { type: "tool_call_end", index: 0, call: a },
      { type: "tool_calls", calls: [a, b] },
    ];
    assert.deepEqual(collectToolCallsFromEvents(events).map((c) => c.id), ["id-a", "id-b"]);
  });

  it("keeps the feedback bounded and says so when results are dropped", () => {
    const small = capFeedback(["<tool_call/>"], ["r1", "r2"], 1_000);
    assert.equal(small.includes("r1") && small.includes("r2"), true);
    assert.equal(small.includes("omitted"), false);

    const big = "x".repeat(5_000);
    // Budget 12,000 minus the head fits two 5,000-char results; the third is dropped and said so.
    const capped = capFeedback(["<tool_call/>"], [big, big, big], 12_000);
    assert.ok(capped.length <= 12_000, `length ${capped.length}`);
    assert.equal(capped.includes("tool result(s) omitted"), true);
    assert.ok(capped.includes("1 tool result(s) omitted"), capped.slice(-200));
    assert.equal(capped.split(big).length - 1, 2, "exactly two results kept");
  });

  it("formats a result block with id, name and optional error flag", () => {
    const block = formatToolResultBlock(psCall("dir"), "out", true);
    assert.equal(block, "[TOOL_RESULT id=call_ps_1 name=run_powershell error=true]:\nout\n[/TOOL_RESULT]");
  });

  it("fences a feedback block for the client, and takes exactly that fence back off", () => {
    const id = "call_0123456789abcdef";
    const bare = capFeedback(
      [formatAssistantToolCallBlock(psCall("Get-Content app.py", id))],
      [formatToolResultBlock(psCall("Get-Content app.py", id), "# 失败。\n```rust\nfn main() {}\n```")],
    );
    const fenced = fenceGatewayFeedback(bare);
    // Starts on its own line (so the client opens a code block) and closes after the result.
    assert.equal(fenced.startsWith("\n\n```text\n[call_id=call_0123456789abcdef]\n<tool_call>"), true, fenced.slice(0, 70));
    assert.equal(fenced.endsWith("\n[/TOOL_RESULT]\n```"), true, fenced.slice(-40));

    // What the client sends back: the fenced block inside the assistant's turn. The model must get the
    // bare protocol block, with nothing else changed.
    const tail = "\n[call_id=call_c_1]\n<tool_call>{\"name\":\"Read\"}</tool_call>";
    const echoed = `[USER]:\n看看 app.py\n\n[ASSISTANT]:\n${fenced}${tail}`;
    const unfenced = unfenceGatewayFeedback(echoed);
    // The "[ASSISTANT]:" line break and the block's own lead-in are both kept: same bytes as the bare block.
    assert.equal(unfenced, `[USER]:\n看看 app.py\n\n[ASSISTANT]:\n${bare}${tail}`);
    assert.equal(unfenced.includes("```text"), false, "the fence never reaches the model");
    assert.equal(unfenced.includes("# 失败。\n```rust\nfn main() {}\n```"), true, "the command output is untouched");

    // Several blocks in one transcript, and a client that normalises newlines to CRLF.
    const two = unfenceGatewayFeedback(`[ASSISTANT]:\n${fenced}\n\n[ASSISTANT]:\n${fenced.replace(/\n/g, "\r\n")}`);
    assert.equal(two.split(`[call_id=${id}]`).length - 1, 2, "both blocks kept");
    assert.equal(two.includes("```text"), false, "both fences removed");

    // A ```text block the user or the model wrote itself is not a gateway block and stays as it is.
    const own = "```text\n[call_id=example]\njust an illustration\n```\n\n```python\n[call_id=example]\n<tool_call>{}</tool_call>\n[/TOOL_RESULT]\n```";
    assert.equal(unfenceGatewayFeedback(own), own);
    assert.equal(unfenceGatewayFeedback(""), "");
    // A client that trims the block's lead-in still gets the block separated from the text before it.
    assert.equal(unfenceGatewayFeedback(`prefix${fenced.replace(/^\n\n/, "")}`), `prefix${bare}`);
  });

  it("through the real protocol parsers: the model is shown exactly what it was shown before the fence", async () => {
    const id = "call_0123456789abcdef";
    const bare = capFeedback(
      [formatAssistantToolCallBlock(psCall("Get-Content app.py", id))],
      [formatToolResultBlock(psCall("Get-Content app.py", id), "# 失败。")],
    );
    const fenced = fenceGatewayFeedback(bare);
    const tools = [{ name: "Read", description: "Read a file", input_schema: { type: "object", properties: { path: { type: "string" } } } }];

    // The two requests differ ONLY in the text the gateway sent as the assistant's turn: the bare
    // block (before the fence existed) or the fenced block (now).
    const anthropicTurn = (assistantText: string) =>
      parseAnthropicMessagesRequest({
        model: "claude-opus-5-5",
        max_tokens: 1024,
        tools,
        messages: [
          { role: "user", content: "看看 app.py" },
          { role: "assistant", content: [{ type: "text", text: assistantText }, { type: "tool_use", id: "toolu_read", name: "Read", input: { path: "app.py" } }] },
          { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_read", content: "ok" }] },
        ],
      });
    const openAiTurn = (assistantText: string) =>
      parseChatCompletionsRequest({
        model: "claude-opus-5-5",
        stream: false,
        tools: tools.map((t) => ({ type: "function", function: { name: t.name, description: t.description, parameters: t.input_schema } })),
        messages: [
          { role: "user", content: "看看 app.py" },
          {
            role: "assistant",
            content: assistantText,
            tool_calls: [{ id: "toolu_read", type: "function", function: { name: "Read", arguments: '{"path":"app.py"}' } }],
          },
          { role: "tool", tool_call_id: "toolu_read", content: "ok" },
        ],
      });
    const parsers = [
      ["anthropic-messages", anthropicTurn],
      ["openai-chat", openAiTurn],
    ] as const;
    for (const [name, parse] of parsers) {
      const before = parse(bare).fullTranscriptText;
      const now = parse(fenced).fullTranscriptText;
      assert.equal(now.includes("```text\n[call_id="), true, `${name}: the client really echoes the fence back`);
      assert.notEqual(now, before, `${name}: unstripped, the fence WOULD change what the model sees`);
      assert.equal(unfenceGatewayFeedback(now), before, `${name}: stripped, identical to before`);
    }

    // And the wrapper hands exactly that to the engine.
    const expected = anthropicTurn(bare).fullTranscriptText;
    const seen: string[] = [];
    await drain(
      wrapWithGatewayToolLoop(anthropicTurn(fenced), {
        enabled: true,
        isGatewayTool: (n) => isGatewayPowerShellTool(n),
        execute: async () => "x",
        createEvents: async function* (t) {
          seen.push(t.fullTranscriptText);
          yield* textThen("done");
        },
      }),
    );
    assert.equal(seen[0], expected);
  });

  it("adds the [USER]: role marker only to a transcript that has none", () => {
    // Bare single-message transcript (what the adapters emit for one user turn) gets the marker.
    assert.equal(withUserRoleMarker("list the files"), "[USER]:\nlist the files");
    // Already-marked transcripts are returned unchanged, whatever the role.
    assert.equal(withUserRoleMarker("[USER]:\nhi"), "[USER]:\nhi");
    assert.equal(withUserRoleMarker("[ASSISTANT]:\nhi"), "[ASSISTANT]:\nhi");
    assert.equal(withUserRoleMarker("[CONTINUE_ASSISTANT_PREFILL]: x"), "[CONTINUE_ASSISTANT_PREFILL]: x");
    // The check is anchored at the start: a marker mentioned mid-text is not a role boundary.
    assert.equal(withUserRoleMarker("please explain [USER]: tags"), "[USER]:\nplease explain [USER]: tags");
    assert.equal(withUserRoleMarker(""), "[USER]:\n");
  });

  it("bridge prompt: omitting gatewayRunTools leaves it byte-identical; passing it appends one factual line", () => {
    const tools = [{ name: "Read", description: "Read a file", inputSchema: { type: "object", properties: { path: { type: "string" } } } }];
    const plain = buildToolBridgePrompt(tools, "auto");
    const withLine = buildToolBridgePrompt(tools, "auto", { gatewayRunTools: ["run_powershell"] });
    const emptyList = buildToolBridgePrompt(tools, "auto", { gatewayRunTools: [] });
    assert.equal(plain.includes("Gateway-run tools"), false);
    assert.equal(emptyList, plain, "an empty list is the same as omitting it");
    // Everything before the new line is unchanged: the new line is purely appended.
    assert.equal(withLine.startsWith(`${plain}\n`), true);
    const added = withLine.slice(plain.length + 1);
    assert.equal(added, "Gateway-run tools: run_powershell — the gateway executes these and returns their real output to you as the next message.");
    // The line states no claim about where the model runs and carries no negations.
    assert.equal(/never|not\b|do not/i.test(added), false);
  });
});

describe("gateway-tool-loop: wrapWithGatewayToolLoop", () => {
  const isGatewayTool = (name: string) => isGatewayPowerShellTool(name);
  const baseTurn = { tools: [{ name: "Read" }], fullTranscriptText: "USER: list the files" };

  it("disabled: exact passthrough — one engine round, nothing executed", async () => {
    let rounds = 0;
    const executed: string[] = [];
    const out = await drain(
      wrapWithGatewayToolLoop(baseTurn, {
        enabled: false,
        isGatewayTool,
        execute: async (c) => { executed.push(c.name); return "x"; },
        createEvents: async function* () {
          rounds += 1;
          yield* callsThen(psCall("dir"));
        },
      }),
    );
    assert.equal(rounds, 1);
    assert.deepEqual(executed, []);
    assert.equal(out.some((e) => e.type === "tool_calls"), true, "gateway call still reaches the client when disabled");
  });

  it("gateway-only round: executes, feeds the result back, and re-runs the engine", async () => {
    const seenTurns: string[] = [];
    let round = 0;
    const out = await drain(
      wrapWithGatewayToolLoop(baseTurn, {
        enabled: true,
        isGatewayTool,
        execute: async (c) => `ECHO:${(c.argsObject as { command: string }).command}`,
        createEvents: async function* (t) {
          seenTurns.push(t.fullTranscriptText);
          round += 1;
          if (round === 1) yield* callsThen(psCall("Get-ChildItem"));
          else yield* textThen("There are 3 files.");
        },
      }),
    );
    assert.equal(round, 2, "second engine round happens");
    assert.equal(seenTurns[0], "USER: list the files", "round 1 sees the original transcript untouched");
    assert.equal(seenTurns[1].startsWith("[USER]:\nUSER: list the files\n\n[ASSISTANT]:\n"), true, seenTurns[1].slice(0, 80));
    assert.equal(seenTurns[1].includes("[TOOL_RESULT id=call_ps_1 name=run_powershell]"), true);
    assert.equal(seenTurns[1].includes("ECHO:Get-ChildItem"), true, "real output is fed back");
    assert.equal(seenTurns[1].includes("ECHO:Get-ChildItem"), true, "real output is fed back");
    assert.equal(seenTurns[1].includes("[ASSISTANT]:"), true, "marked as the assistant's own turn");
    assert.equal(out.some((e) => e.type === "tool_calls"), false, "the gateway call never reaches the client");
    assert.equal(out.some((e) => e.type === "text" && e.text === "There are 3 files."), true);
    assert.equal(out.filter((e) => e.type === "done").length, 1, "exactly one done");
  });

  it("client-only round: forwarded verbatim, gateway executor never invoked", async () => {
    const executed: string[] = [];
    const out = await drain(
      wrapWithGatewayToolLoop(baseTurn, {
        enabled: true,
        isGatewayTool,
        execute: async (c) => { executed.push(c.name); return "x"; },
        createEvents: async function* () {
          yield* callsThen(clientCall("Read", "id-read"));
        },
      }),
    );
    assert.deepEqual(executed, []);
    const tc = out.find((e) => e.type === "tool_calls");
    assert.ok(tc && tc.type === "tool_calls" && tc.calls[0].name === "Read");
  });

  it("mixed round: gateway call executed locally, client call forwarded, done stays tool_calls", async () => {
    const out = await drain(
      wrapWithGatewayToolLoop(baseTurn, {
        enabled: true,
        isGatewayTool,
        execute: async () => "PS-OUT",
        createEvents: async function* () {
          yield* callsThen(psCall("git status"), clientCall("Read", "id-read"));
        },
      }),
    );
    assert.equal(out.some((e) => e.type === "text" && e.text.includes("PS-OUT")), true, "gateway result handed back as text");
    const tc = out.find((e) => e.type === "tool_calls");
    assert.ok(tc && tc.type === "tool_calls");
    assert.deepEqual(tc.calls.map((c) => c.name), ["Read"], "only the client call is forwarded");
    const done = out.find((e) => e.type === "done");
    assert.ok(done && done.type === "done" && done.stopReason === "tool_calls");
  });

  it("mixed round: the block goes out fenced and the next request sees it unfenced", async () => {
    const seen: string[] = [];
    const run = (turn: { tools: { name: string }[]; fullTranscriptText: string }) =>
      drain(
        wrapWithGatewayToolLoop(turn, {
          enabled: true,
          isGatewayTool,
          execute: async () => "PS-OUT",
          createEvents: async function* (t) {
            seen.push(t.fullTranscriptText);
            yield* callsThen(psCall("git status"), clientCall("Read", "id-read"));
          },
        }),
      );
    const first = await run({ tools: [{ name: "Read" }], fullTranscriptText: "[USER]:\nlook" });
    const block = first.find((e) => e.type === "text" && e.text.includes("PS-OUT"));
    assert.ok(block && block.type === "text", "gateway result handed back as text");
    assert.equal(block.text.startsWith("\n\n```text\n[call_id=call_ps_1]\n<tool_call>"), true, block.text.slice(0, 50));

    // The client echoes the assistant turn back on its next request.
    const echoed = `[USER]:\nlook\n\n[ASSISTANT]:\n${block.text}\n[call_id=id-read]\n<tool_call>{"name":"Read"}</tool_call>\n\n[USER]:\n[TOOL_RESULT id=id-read]:\nok\n[/TOOL_RESULT]`;
    const turn2 = { tools: [{ name: "Read" }], fullTranscriptText: echoed };
    await run(turn2);
    assert.equal(seen.length, 2);
    assert.equal(seen[1].includes("```text"), false, "the fence is stripped before the engine runs");
    assert.equal(seen[1].includes("\n\n[call_id=call_ps_1]\n<tool_call>"), true, "the protocol block is intact");
    assert.equal(turn2.fullTranscriptText, echoed, "the caller's request object is not mutated");
  });

  it("a client tool that shares the gateway tool's name belongs to the client", async () => {
    const executed: string[] = [];
    const out = await drain(
      wrapWithGatewayToolLoop({ tools: [{ name: GATEWAY_POWERSHELL_TOOL_NAME }], fullTranscriptText: "u" }, {
        enabled: true,
        isGatewayTool,
        execute: async (c) => { executed.push(c.name); return "x"; },
        createEvents: async function* () {
          yield* callsThen(psCall("dir"));
        },
      }),
    );
    assert.deepEqual(executed, [], "client-declared name is never executed by the gateway");
    assert.equal(out.some((e) => e.type === "tool_calls"), true);
  });

  it("an executor error becomes an error result and the loop continues", async () => {
    const seen: string[] = [];
    const out = await drain(
      wrapWithGatewayToolLoop(baseTurn, {
        enabled: true,
        isGatewayTool,
        execute: async () => { throw new Error("spawn failed"); },
        createEvents: async function* (t) {
          if (seen.length === 0) { seen.push("1"); yield* callsThen(psCall("boom")); }
          else { seen.push("2"); yield* textThen("recovered"); }
        },
      }),
    );
    assert.equal(seen.length, 2);
    assert.equal(out.some((e) => e.type === "text" && e.text === "recovered"), true);
  });

  it("no round limit: a chain longer than the old ceiling keeps going until the model answers", async () => {
    // 40 rounds is past both the old default (12) and the old hard cap (32).
    const ROUNDS = 40;
    let rounds = 0;
    let executed = 0;
    const out = await drain(
      wrapWithGatewayToolLoop(baseTurn, {
        enabled: true,
        isGatewayTool,
        execute: async () => { executed += 1; return "x"; },
        createEvents: async function* () {
          rounds += 1;
          // Every round issues a DIFFERENT command: real progress, never a verbatim repeat.
          if (rounds < ROUNDS) yield* callsThen(psCall(`step-${rounds}`));
          else yield* textThen("FINISHED-ALL-STEPS");
        },
      }),
    );
    assert.equal(rounds, ROUNDS, `rounds=${rounds}`);
    assert.equal(executed, ROUNDS - 1, "every call was executed");
    assert.equal(out.some((e) => e.type === "text" && e.text === "FINISHED-ALL-STEPS"), true);
    assert.equal(out.some((e) => e.type === "text" && e.text.includes("已用满")), false, "no round-limit notice");
    assert.equal(out.some((e) => e.type === "text" && e.text.includes("先停在这里")), false, "nothing tells the user to stop");
  });

  it("client abort (stop button) ends the chain: no further engine round, no further command", async () => {
    // With no round limit, the abort signal is what stops a chain when the user hits stop.
    const ac = new AbortController();
    let rounds = 0;
    const executed: string[] = [];
    const out = await drain(
      wrapWithGatewayToolLoop({ tools: [{ name: "Read" }], fullTranscriptText: "u", signal: ac.signal }, {
        enabled: true,
        isGatewayTool,
        execute: async (c) => {
          executed.push(String(c.argsObject?.command));
          ac.abort(new Error("Client closed HTTP connection before response completed"));
          return "x";
        },
        createEvents: async function* () {
          rounds += 1;
          yield* callsThen(psCall(`cmd-${rounds}`));
        },
      }),
    );
    assert.equal(rounds, 1, `rounds=${rounds}: the engine is not re-run after the client is gone`);
    assert.equal(executed.length, 1, "a command that was already running finishes; none is started after the abort");
    assert.equal(out.length, 0, "nothing is emitted for a suppressed gateway-only round");
  });

  it("abort while the model is answering: the call it just issued is never executed", async () => {
    const ac = new AbortController();
    let executed = 0;
    await drain(
      wrapWithGatewayToolLoop({ tools: [{ name: "Read" }], fullTranscriptText: "u", signal: ac.signal }, {
        enabled: true,
        isGatewayTool,
        execute: async () => { executed += 1; return "x"; },
        createEvents: async function* () {
          // The client disconnects mid-answer; the model's call still lands in this round's events.
          ac.abort(new Error("Client aborted HTTP request"));
          yield* callsThen(psCall("Remove-Item -Recurse foo"));
        },
      }),
    );
    assert.equal(executed, 0, "the command is not run once the request is aborted");
  });

  it("stuck detector: identical calls stop the chain instead of spinning forever", async () => {
    let rounds = 0;
    const out = await drain(
      wrapWithGatewayToolLoop(baseTurn, {
        enabled: true,
        isGatewayTool,
        execute: async () => "same",
        createEvents: async function* () {
          rounds += 1;
          yield* callsThen(psCall("Get-Date"));
        },
      }),
    );
    // round 1 runs it, rounds 2 and 3 are verbatim repeats -> stop before round 4.
    assert.equal(rounds, 3, `rounds=${rounds}`);
    assert.equal(out.some((e) => e.type === "text" && e.text.includes("重复执行同样的操作")), true);
  });

  it("does not mutate the caller's turn object", async () => {
    const turn = { tools: [{ name: "Read" }], fullTranscriptText: "orig" };
    await drain(
      wrapWithGatewayToolLoop(turn, {
        enabled: true,
        isGatewayTool,
        execute: async () => "x",
        createEvents: async function* () {
          if (turn.fullTranscriptText !== "orig") yield* textThen("second");
          else yield* callsThen(psCall("dir"));
        },
      }),
    );
    assert.equal(turn.fullTranscriptText, "orig");
  });
});

describe("gateway-powershell: engine declares it and lets the call through", () => {
  /**
   * Fake AWS Quick upstream over a real local WebSocketServer. Round 1 answers with a real
   * `<tool_call>` text block for `run_powershell`; round 2 answers with plain text.
   */
  async function startHarness(): Promise<{
    engine: QuickExecutionEngine;
    pool: UpstreamKeyPool;
    /** Prompt text of every user_message the upstream received, in order. */
    prompts: string[];
    close: () => Promise<void>;
  }> {
    const { WebSocket, WebSocketServer } = await import("ws");
    const sendCloudOutput = (ws: import("ws").WebSocket, ev: Record<string, unknown>) => {
      const b64 = Buffer.from(JSON.stringify(ev), "utf8").toString("base64");
      ws.send(
        encodeEventStream(
          { ":event-type": "rawOutputEvent", ":content-type": "application/json", ":message-type": "event" },
          Buffer.from(JSON.stringify({ payload: b64 }), "utf8"),
        ),
      );
    };
    const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    await new Promise<void>((resolve) => wss.once("listening", resolve));
    const addr = wss.address() as import("node:net").AddressInfo;

    const prompts: string[] = [];
    let userMessageIndex = 0;
    wss.on("connection", (ws, req) => {
      const token = new URL(req.url || "/", "http://x").searchParams.get("token") || "";
      sendCloudOutput(ws, { type: "connected", payload: { user: { email: "mock@example.com" } } });
      ws.on("message", (raw) => {
        const outer = JSON.parse(raw.toString("utf8")) as { payload?: { payload?: string } };
        const b64 = outer.payload?.payload;
        if (!b64) return;
        const inner = JSON.parse(Buffer.from(b64, "base64").toString("utf8")) as {
          type?: string;
          payload?: Record<string, unknown>;
        };
        if (inner.type === "ping") return;
        if (inner.type === "session_connect") {
          sendCloudOutput(ws, { type: "session_established", payload: {} });
          return;
        }
        if (inner.type !== "user_message") return;
        const p = inner.payload || {};
        // The tool bridge prompt travels in `custom_prompt`, not in the message text.
        const text = `${String(p.text || "")}\n${String(p.custom_prompt || "")}`;
        const tid = String(p.thread_id || "");
        prompts.push(text);
        const round = userMessageIndex;
        userMessageIndex += 1;
        sendCloudOutput(ws, { type: "routing_decision", payload: { resolved_model_id: "us.anthropic.claude-opus-5-5" } });
        if (round === 0) {
          sendCloudOutput(
            ws,
            {
              type: "text_delta",
              payload: {
                delta:
                  'Let me check.\n<tool_call>{"name":"run_powershell","arguments":{"command":"Get-ChildItem C:\\web-probe"}}</tool_call>',
              },
            },
          );
        } else {
          sendCloudOutput(ws, { type: "text_delta", payload: { delta: "DONE-AFTER-TOOL" } });
        }
        sendCloudOutput(ws, { type: "turn_usage", payload: { input_tokens: 10, output_tokens: 3, cache_read_tokens: 0, cache_write_tokens: 0 } });
        sendCloudOutput(ws, { type: "message_complete", thread_id: tid, payload: {} });
      });
    });

    const cfg = loadConfigFromEnv({
      QUICK_TOKENS: [
        serializeOAuthCredential({
          clientId: "acct-a",
          clientSecret: "mock-client-secret",
          refreshToken: "mock-refresh-token",
          accessToken: "token-acct-a",
          expiresAt: Date.now() + 3_600_000,
          wsHost: "api.us-east-1.quick.aws.com",
          region: "us-east-1",
          issuerUrl: "https://oidc.us-east-1.amazonaws.com",
        }),
      ].join(","),
      INCOGNITO: "true",
      AUTO_ENSURE_CODING_AGENT: "false",
    });
    const pool = new UpstreamKeyPool(cfg);
    const engine = new QuickExecutionEngine({
      config: cfg,
      usageTracker: new UsageTracker(),
      webSocketFactory: (url) => new WebSocket(url.replace(/^wss:\/\/[^/]+/, `ws://127.0.0.1:${addr.port}`)),
    });
    return {
      engine,
      pool,
      prompts,
      close: async () => {
        await engine.disposeAll();
        await new Promise<void>((resolve) => wss.close(() => resolve()));
      },
    };
  }

  const clientTools = [
    { type: "function" as const, function: { name: "Read", description: "Read a file", parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } } },
  ];

  it("declares run_powershell to the model and parses the model's call instead of dropping it", async () => {
    if (!isGatewayPowerShellEnabled()) return; // non-Windows host: the tool is never declared there
    const h = await startHarness();
    try {
      const turn = parseChatCompletionsRequest({
        model: "quick-smart[effort=medium]",
        stream: false,
        messages: [{ role: "user", content: "list the files" }],
        tools: clientTools,
      });
      const events: GatewayStreamEvent[] = [];
      for await (const ev of engine_run(h.engine, h.pool, turn)) events.push(ev);
      assert.equal(h.prompts.length, 1, "one upstream user_message");
      assert.equal(h.prompts[0].includes('"name":"run_powershell"'), true, "schema declared in the prompt");
      assert.equal(h.prompts[0].includes('"name":"Read"'), true, "client tool still declared");
      assert.equal(h.prompts[0].includes("Gateway-run tools: run_powershell"), true, "says where the result comes from");
      assert.equal(
        collectToolCallsFromEvents(events).some((c) => c.name === "run_powershell"),
        true,
        "the call reaches the caller as a tool_call (whitelist let it through)",
      );
    } finally {
      await h.close();
    }
  });

  it("with both local executors off nothing is declared and the call is dropped", async () => {
    if (process.platform !== "win32") return;
    const prev = process.env.GATEWAY_POWERSHELL_ENABLED;
    const prevPython = process.env.GATEWAY_PYTHON_ENABLED;
    const prevUrlFetch = process.env.GATEWAY_URL_FETCH_ENABLED;
    process.env.GATEWAY_POWERSHELL_ENABLED = "false";
    process.env.GATEWAY_PYTHON_ENABLED = "false";
    process.env.GATEWAY_URL_FETCH_ENABLED = "false";
    const h = await startHarness();
    try {
      const turn = parseChatCompletionsRequest({
        model: "quick-smart[effort=medium]",
        stream: false,
        messages: [{ role: "user", content: "list the files" }],
        tools: clientTools,
      });
      const events: GatewayStreamEvent[] = [];
      for await (const ev of engine_run(h.engine, h.pool, turn)) events.push(ev);
      assert.equal(h.prompts[0].includes("run_powershell"), false, "not declared");
      assert.equal(h.prompts[0].includes("Gateway-run tools"), false, "no gateway-run line either");
      assert.equal(
        collectToolCallsFromEvents(events).some((c) => c.name === "run_powershell"),
        false,
        "not whitelisted, so the call is suppressed",
      );
    } finally {
      await h.close();
      if (prev === undefined) delete process.env.GATEWAY_POWERSHELL_ENABLED;
      else process.env.GATEWAY_POWERSHELL_ENABLED = prev;
      if (prevPython === undefined) delete process.env.GATEWAY_PYTHON_ENABLED;
      else process.env.GATEWAY_PYTHON_ENABLED = prevPython;
      if (prevUrlFetch === undefined) delete process.env.GATEWAY_URL_FETCH_ENABLED;
      else process.env.GATEWAY_URL_FETCH_ENABLED = prevUrlFetch;
    }
  });

  it("plain-text requests (no client tools) stay untouched", async () => {
    if (!isGatewayPowerShellEnabled()) return;
    const h = await startHarness();
    try {
      const turn = parseChatCompletionsRequest({
        model: "quick-smart[effort=medium]",
        stream: false,
        messages: [{ role: "user", content: "hello" }],
      });
      await drain(engine_run(h.engine, h.pool, turn));
      assert.equal(h.prompts.length, 1);
      assert.equal(h.prompts[0].includes("run_powershell"), false);
    } finally {
      await h.close();
    }
  });
});

async function* engine_run(
  engine: QuickExecutionEngine,
  pool: UpstreamKeyPool,
  turn: ReturnType<typeof parseChatCompletionsRequest>,
): AsyncGenerator<GatewayStreamEvent, void, unknown> {
  yield* engine.executeTurnWithPool(turn, pool);
}
