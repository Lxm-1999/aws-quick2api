import { isGatewayPowerShellEnabled } from "./gateway-powershell.js";
import { isGatewayPythonEnabled } from "./gateway-python.js";
import { isGatewayUrlFetchEnabled } from "./gateway-url-fetch.js";
import type { GatewayStreamEvent, NormalizedToolCall } from "./types.js";

/**
 * Gateway-side execution loop for tools the gateway runs itself (currently `run_powershell`).
 *
 * The upstream AWS Quick protocol has no `tools` field, and the connected client has no handler for
 * the gateway's own tools. So when the model emits `<tool_call>{"name":"run_powershell",...}</tool_call>`,
 * the gateway executes it and feeds the result back into the transcript before asking the engine for
 * the next round. Client-declared tools keep the client's own tool loop and are forwarded untouched.
 *
 * This module is intentionally pure/dependency-light: it only consumes and produces
 * `GatewayStreamEvent`s and a cloneable turn, so it can be tested with fake event sources.
 */

export interface GatewayToolLoopOptions<TTurn extends { tools?: readonly { name?: string }[]; fullTranscriptText: string }> {
  /** Master switch. When false the wrapper is a transparent passthrough. */
  enabled: boolean;
  /** True when a model-emitted tool name is executed by the gateway (not by the client). */
  isGatewayTool: (name: string) => boolean;
  /**
   * Executes one gateway tool call; may throw (error is turned into an error TOOL_RESULT).
   * `signal` is the request's abort signal so an in-flight call can be cancelled on client disconnect.
   */
  execute: (call: NormalizedToolCall, signal?: AbortSignal) => unknown | Promise<unknown>;
  /** Fresh event source per round; re-invoke the engine + trace taps each time. */
  createEvents: (turn: TTurn) => AsyncIterable<GatewayStreamEvent, void, unknown>;
}

const MAX_TOOL_RESULT_CHARS = 16_000;
/** Total character budget for one round's feedback (calls + all results), below the 64KB upstream frame cap. */
const MAX_FEEDBACK_CHARS = 24_000;

/** The engine's routed-model header; a later round repeats it, so it is not forwarded a second time. */
function isRoutedHeader(text: string): boolean {
  return text.startsWith("[AWS Quick] ") || text.includes("\n[AWS Quick] mode=");
}

/** Events that carry a model tool call (streaming or batched). */
export function isToolCallEvent(ev: GatewayStreamEvent): boolean {
  return (
    ev.type === "tool_call_start" ||
    ev.type === "tool_call_delta" ||
    ev.type === "tool_call_end" ||
    ev.type === "tool_calls"
  );
}

/** Collects normalized tool calls from a round, deduplicated by call id. */
export function collectToolCallsFromEvents(events: Iterable<GatewayStreamEvent>): NormalizedToolCall[] {
  const calls: NormalizedToolCall[] = [];
  const seen = new Set<string>();
  for (const ev of events) {
    const batch: NormalizedToolCall[] =
      ev.type === "tool_call_end" ? [ev.call] : ev.type === "tool_calls" ? ev.calls : [];
    for (const call of batch) {
      const key = call.id || `${call.name}:${call.argumentsJson}`;
      if (seen.has(key)) continue;
      seen.add(key);
      calls.push(call);
    }
  }
  return calls;
}

function safeParseArgs(call: NormalizedToolCall): unknown {
  if (call.argsObject && typeof call.argsObject === "object") return call.argsObject;
  const raw = (call.argumentsJson || "").trim();
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed : { input: parsed };
  } catch {
    return { input: raw };
  }
}

/** Mirrors `formatHistoryToolCall` so next-round replay keeps the `<tool_call>` few-shot alignment. */
export function formatAssistantToolCallBlock(call: NormalizedToolCall): string {
  const args = safeParseArgs(call);
  const block = `<tool_call>${JSON.stringify({ name: call.name, arguments: args })}</tool_call>`;
  const id = (call.id || "").trim();
  return id ? `[call_id=${id}]\n${block}` : block;
}

export function formatToolResultBlock(call: NormalizedToolCall, content: string, isError = false): string {
  const id = (call.id || "?").trim() || "?";
  const name = (call.name || "?").trim() || "?";
  const errorAttr = isError ? " error=true" : "";
  return `[TOOL_RESULT id=${id} name=${name}${errorAttr}]:\n${content}\n[/TOOL_RESULT]`;
}

export function serializeToolResult(value: unknown, maxChars = MAX_TOOL_RESULT_CHARS): string {
  const raw = (() => {
    if (value === undefined || value === null) return "[empty]";
    if (typeof value === "string") return value || "[empty]";
    try {
      const json = JSON.stringify(value);
      return json === undefined ? String(value) : json;
    } catch {
      return String(value);
    }
  })();
  if (raw.length <= maxChars) return raw;
  // Say so explicitly: a silently shortened result reads like a complete one, and the model then
  // answers as if it had seen everything.
  const omitted = raw.length - maxChars;
  return `${raw.slice(0, maxChars)}\n…[gateway: ${omitted} chars truncated; narrow the command or read a smaller range]`;
}

/** What the USER sees when the tool chain stopped repeating itself. */
function stalledUserText(): string {
  return (
    `\n\n（我在重复执行同样的操作，再去查也不会得到新信息，所以先停在这里。` +
    `可以把任务拆得更具体一些再问我，或者告诉我下一步该看哪里。）\n`
  );
}

/**
 * Assembles one round's feedback and keeps its total size bounded.
 *
 * Results are included in order until the budget is spent, then the remainder is replaced by one
 * explicit notice — the model must know which calls produced no visible output rather than assume success.
 */
export function capFeedback(assistantBlocks: string[], resultBlocks: string[], maxChars = MAX_FEEDBACK_CHARS): string {
  const head = `\n\n${assistantBlocks.join("\n")}\n\n`;
  const budget = maxChars - head.length;
  const clamped = () => {
    const notice = `\n\n[gateway: round feedback exceeded ${maxChars} chars; tool results were dropped — narrow the command or split the work into smaller rounds]`;
    return `${head.slice(0, Math.max(0, maxChars - notice.length))}${notice}`.slice(0, maxChars);
  };
  if (budget <= 0) return clamped();

  const omittedNoteFor = (dropped: number) =>
    `\n\n[gateway: ${dropped} tool result(s) omitted — round feedback exceeded ${maxChars} chars; re-run the dropped calls with narrower arguments if still needed]`;
  const noteReserve = omittedNoteFor(resultBlocks.length).length;

  const pick = (reserve: number) => {
    const included: string[] = [];
    let used = 0;
    let dropped = 0;
    for (const block of resultBlocks) {
      const cost = block.length + 2; // "\n\n" separator
      if (used + cost > budget - reserve) { dropped += 1; continue; }
      included.push(block);
      used += cost;
    }
    return { included, dropped };
  };

  // Fast path: with nothing dropped there is no appended note, so head + results is already bounded.
  const first = pick(0);
  if (first.dropped === 0) {
    return `${head}${first.included.join("\n\n")}`;
  }
  if (noteReserve >= budget) return clamped();
  const { included, dropped } = pick(noteReserve);
  const omittedNote = omittedNoteFor(dropped);
  return `${head}${included.join("\n\n")}${omittedNote}`.slice(0, maxChars);
}

/**
 * Fence around a feedback block that is handed to the CLIENT as text (mixed rounds only).
 *
 * The client renders assistant text as Markdown, so a bare block showed up as body text and every
 * `*`, `#` and `_` inside a command's output was re-interpreted as emphasis or headings (measured live
 * 2026-12-05 on a code-review session). Inside a fenced code block the client shows it verbatim, as one
 * block with a copy button.
 *
 * The client echoes that text back as the assistant's own message on the next request, so the fence is
 * removed again before the engine sees the transcript (`unfenceGatewayFeedback`): the model is shown
 * exactly the bare protocol block it was shown before the fence existed.
 */
const FEEDBACK_FENCE_OPEN = "```text\n";

export function fenceGatewayFeedback(feedback: string): string {
  // Keeps the bare block's own "\n\n" lead-in, so removing the fence gives back the bare block exactly.
  return `\n\n${FEEDBACK_FENCE_OPEN}${feedback.trim()}\n\`\`\``;
}

// Body = optional `[call_id=…]` line, then the call block, then its result, ending at `[/TOOL_RESULT]`.
// Anchored on the protocol block itself, so an ordinary ```text block written by the user or the model
// is never touched; `\r?\n` tolerates a client that normalises newlines.
const FENCED_FEEDBACK_RE =
  /```text\r?\n((?:\[call_id=[^\]\r\n]+\]\r?\n)?<tool_call>[\s\S]*?\r?\n\[\/TOOL_RESULT\])\r?\n```/g;
const FENCED_FEEDBACK_HEAD_RE = /```text\r?\n(?:\[call_id=|<tool_call>)/;

/**
 * Inverse of `fenceGatewayFeedback` for a whole transcript. Returns the same string when nothing matches.
 * Whatever precedes the fence (usually the assistant turn's "[ASSISTANT]:\n" plus the block's own lead-in)
 * is left exactly as it is, so the engine is handed the transcript it was handed before the fence existed.
 */
export function unfenceGatewayFeedback(transcript: string): string {
  // Cheap pre-check, so the common request is not scanned with the full pattern.
  if (!FENCED_FEEDBACK_HEAD_RE.test(transcript)) return transcript;
  return transcript.replace(FENCED_FEEDBACK_RE, (match, body: string, offset: number) =>
    offset === 0 || transcript[offset - 1] === "\n" ? body : `\n\n${body}`,
  );
}

/**
 * Signature of a tool call, used to tell the model when it is re-issuing the SAME call.
 *
 * Measured live 2026-12-04: one request issued the same `Get-CimInstance` command verbatim in rounds
 * 1, 3, 5, 7, 8 and 10, burned all 12 rounds and answered nothing. The model could not know it was
 * repeating, so the gateway has to say so. The call is always executed for real (a re-run after an
 * edit legitimately returns different output); only the observation "you already ran exactly this" is kept.
 */
function callSignature(call: NormalizedToolCall): string {
  return `${(call.name || "").trim()}\u0000${JSON.stringify(safeParseArgs(call))}`;
}

/** Prefix on a repeated call's result, so the model does not treat the output as new evidence. */
function repeatNote(previousRound: number, times: number): string {
  return (
    `[gateway: identical call already executed in round ${previousRound}` +
    `${times > 1 ? ` and repeated ${times} time(s)` : ""}. Its arguments are unchanged, so an unchanged ` +
    `result means the information you already have is still current — answer from it, or issue a DIFFERENT ` +
    `call if you need different evidence.]\n`
  );
}

/** Consecutive all-repeat rounds allowed before the chain is declared stuck. */
const MAX_IDLE_REPEAT_ROUNDS = 2;

/**
 * Prefix a bare user transcript with the protocol's own `[USER]:` marker.
 *
 * A single-message request is flattened by the adapters to the raw text with no role marker; any
 * transcript that already starts with a role marker (multi-turn, or a prior round of this loop) is
 * returned unchanged. `[CONTINUE_ASSISTANT_PREFILL]` is a role marker in this position: the text
 * before it is the user's turn.
 */
export function withUserRoleMarker(transcript: string): string {
  const text = transcript || "";
  if (/^\s*\[(?:USER|ASSISTANT|CONTINUE_ASSISTANT_PREFILL)\]:/.test(text)) return text;
  return `[USER]:\n${text}`;
}

export interface ResolvedGatewayToolLoop {
  enabled: boolean;
}

/** There is no round limit: the loop runs until the model answers, or until a brake below fires. */
export function resolveGatewayToolLoop(env: NodeJS.ProcessEnv = process.env): ResolvedGatewayToolLoop {
  // Either local executor is enough to need the loop; `isGatewayTool` decides which names it owns.
  return {
    enabled: isGatewayPowerShellEnabled(env) || isGatewayPythonEnabled(env) || isGatewayUrlFetchEnabled(env),
  };
}

/**
 * Strips the gateway-executed calls out of a tool-call event, leaving the part the client must run.
 * Returns null when the event is entirely gateway-owned.
 */
function clientToolEvent(
  ev: GatewayStreamEvent,
  isGatewayTool: (name: string) => boolean,
  gatewayIds: ReadonlySet<string>,
): GatewayStreamEvent | null {
  switch (ev.type) {
    case "tool_call_start":
      return gatewayIds.has(ev.id) || isGatewayTool(ev.name) ? null : ev;
    case "tool_call_delta":
      return gatewayIds.has(ev.id) ? null : ev;
    case "tool_call_end":
      return gatewayIds.has(ev.call.id) || isGatewayTool(ev.call.name) ? null : ev;
    case "tool_calls": {
      const clientCalls = ev.calls.filter((c) => !gatewayIds.has(c.id) && !isGatewayTool(c.name));
      return clientCalls.length > 0 ? { type: "tool_calls", calls: clientCalls } : null;
    }
    default:
      return null;
  }
}

/**
 * Wraps a per-round event factory with gateway-side tool execution.
 *
 * Rounds are collected before being forwarded:
 * - no gateway calls    -> forward everything, done (client-only calls included);
 * - gateway calls only  -> suppress the round, execute + append results, re-run the engine;
 * - mixed calls         -> execute gateway calls, hand their results to the model next turn as one
 *                         fenced text block, and forward the client calls untouched;
 * - stuck (identical calls repeating) -> stop and say so.
 *
 * There is no round limit: a chain runs until the model answers or the stuck detector fires. A long
 * chain is normal work, not a failure, so it is never cut off by a counter.
 */
export function wrapWithGatewayToolLoop<TTurn extends { tools?: readonly { name?: string }[]; fullTranscriptText: string; signal?: AbortSignal; stream?: boolean }>(
  turn: TTurn,
  options: GatewayToolLoopOptions<TTurn>,
): AsyncGenerator<GatewayStreamEvent, void, unknown> {
  // Disabled: exact passthrough, including generator identity semantics (no buffering).
  if (!options.enabled) {
    return (async function* () {
      yield* options.createEvents(turn);
    })();
  }
  // A tool the client declared belongs to the client's own tool loop even when it shares a name.
  const clientToolNames = new Set(
    (turn.tools || []).map((t) => t?.name).filter((n): n is string => Boolean(n)),
  );
  const isGatewayTool = (name: string): boolean => !clientToolNames.has(name) && options.isGatewayTool(name);

  return (async function* () {
    // Clone so the caller's request object is never mutated; every round gets a fresh clone. A feedback
    // block the client echoed back is unfenced here, so the engine never sees the fence.
    let currentTurn: TTurn = { ...turn, fullTranscriptText: unfenceGatewayFeedback(turn.fullTranscriptText || "") };
    // Every call already issued, scoped to this generator: a repeat ACROSS requests is legitimate
    // (the user may ask again later), a repeat inside one chain almost never is.
    const executed = new Map<string, { round: number; times: number }>();
    let idleRepeatRounds = 0;

    for (let round = 0; ; round += 1) {
      // The client went away (stop button, closed window): end the chain. Without a round limit this
      // loop is the only thing that would keep going, so it must respect the request's abort signal.
      if (currentTurn.signal?.aborted) return;
      const roundEvents: GatewayStreamEvent[] = [];
      // A streaming client sees leading prose/reasoning as it arrives instead of after the whole round.
      // `forwarded` is that already-delivered prefix. From the first tool-call / usage / done event on,
      // everything is held until the round is classified: a gateway-only round stays invisible to the
      // client, and a client round is forwarded from `forwarded` onward. `reset` is only ever produced
      // for non-stream turns, which never go live, so delivered text can never need to be recalled.
      let forwarded = 0;
      let live = currentTurn.stream === true;
      try {
        for await (const ev of options.createEvents(currentTurn)) {
          roundEvents.push(ev);
          if (!live) continue;
          if (ev.type === "text") {
            forwarded = roundEvents.length;
            yield ev;
          } else if (ev.type === "thinking") {
            forwarded = roundEvents.length;
            // A later round repeats the routed-model header; the client already has it.
            if (round === 0 || !isRoutedHeader(ev.text)) yield ev;
          } else {
            // Anything else may be a tool call, which must not reach the client before the round is
            // classified, so stop going live and let the round finish.
            live = false;
          }
        }
      } catch (err) {
        // The round failed after emitting events (e.g. a truncated tool call). Buffering must not hide
        // them: with nothing delivered the protocol adapter sees a bare error and answers a plain HTTP
        // 502 instead of its in-stream failure frame. Replay what the client may see (never the
        // gateway's own calls, and never text that already went out live), then rethrow.
        const ownIds = new Set<string>(
          roundEvents.flatMap((ev) => (ev.type === "tool_call_start" && isGatewayTool(ev.name) ? [ev.id] : [])),
        );
        for (const ev of roundEvents.slice(forwarded)) {
          if (isToolCallEvent(ev)) {
            const clientPart = clientToolEvent(ev, isGatewayTool, ownIds);
            if (clientPart) yield clientPart;
            continue;
          }
          yield ev;
        }
        throw err;
      }

      const calls = collectToolCallsFromEvents(roundEvents);
      if (calls.length === 0) {
        yield* roundEvents.slice(forwarded);
        return;
      }
      const gatewayCalls = calls.filter((call) => isGatewayTool(call.name));
      if (gatewayCalls.length === 0) {
        // Client-only round: forward verbatim to the client's existing tool loop.
        yield* roundEvents.slice(forwarded);
        return;
      }
      const hasClientTools = gatewayCalls.length < calls.length;

      // Execute gateway calls; their results become textual feedback. Client calls are never
      // executed here — they belong to the connected client's native tool loop.
      const assistantBlocks = gatewayCalls.map((call) => formatAssistantToolCallBlock(call));
      const resultBlocks: string[] = [];
      let repeatCount = 0;
      for (const call of gatewayCalls) {
        // Aborted while the model was answering: do not run the command it just asked for.
        if (currentTurn.signal?.aborted) return;
        const signature = callSignature(call);
        const previous = executed.get(signature);
        try {
          const result = await options.execute(call, currentTurn.signal);
          const body = serializeToolResult(result);
          if (previous) {
            previous.times += 1;
            repeatCount += 1;
            resultBlocks.push(formatToolResultBlock(call, `${repeatNote(previous.round, previous.times)}${body}`));
          } else {
            executed.set(signature, { round: round + 1, times: 0 });
            resultBlocks.push(formatToolResultBlock(call, body));
          }
        } catch (err) {
          resultBlocks.push(formatToolResultBlock(call, `Error: ${err instanceof Error ? err.message : String(err)}`, true));
        }
      }
      const feedback = capFeedback(assistantBlocks, resultBlocks);

      // Stuck detector: every call in this round was a verbatim repeat, so re-asking the model just
      // spends another round of the same budget. Only gateway-only chains count: on a mixed round the
      // client still has real work to do.
      if (!hasClientTools && repeatCount === gatewayCalls.length) idleRepeatRounds += 1;
      else idleRepeatRounds = 0;

      if (hasClientTools) {
        // Mixed round: we cannot re-ask the model here (client tool results are not available yet).
        // Hand the gateway results to the client as ONE fenced text block (the client shows it as code,
        // not as Markdown body text; the fence is removed again when the client echoes it back) and
        // forward the remaining client events verbatim, so the client runs its tools and brings
        // results back next turn.
        let feedbackEmitted = false;
        for (const ev of roundEvents) {
          if (isToolCallEvent(ev)) {
            const clientPart = clientToolEvent(ev, isGatewayTool, new Set(gatewayCalls.map((c) => c.id).filter(Boolean)));
            if (clientPart) {
              if (!feedbackEmitted) {
                yield { type: "text", text: fenceGatewayFeedback(feedback) };
                feedbackEmitted = true;
              }
              yield clientPart;
            }
            continue;
          }
          yield ev;
        }
        if (!feedbackEmitted) yield { type: "text", text: fenceGatewayFeedback(feedback) };
        return;
      }

      if (idleRepeatRounds >= MAX_IDLE_REPEAT_ROUNDS) {
        // Stalled chain: stop here instead of spending the remaining rounds on identical calls.
        yield { type: "text", text: stalledUserText() };
        yield { type: "done", stopReason: "stop" } satisfies GatewayStreamEvent;
        return;
      }

      // Gateway-only round: append results to the transcript and re-run the engine internally.
      // No tool_call / text / usage / done reaches the client until the final round.
      //
      // Mark the round as the assistant's OWN turn when it re-enters the model. Bare `<tool_call>` /
      // `[TOOL_RESULT]` blocks read as user-pasted content to the text-only upstream, which then
      // disowns real output ("from the content you provided").
      //
      // The user's turn needs its marker too. With a single user message the protocol adapters emit a
      // bare string with no `[USER]:` prefix, so appending an assistant block left the two glued
      // together with no role boundary — measured live 2026-12-05: the model re-issued the same call
      // three times and said the result "came in as part of the text you sent". Adding the marker
      // establishes the boundary; it injects no explanatory text.
      currentTurn = {
        ...currentTurn,
        fullTranscriptText: `${withUserRoleMarker(currentTurn.fullTranscriptText)}\n\n[ASSISTANT]:\n${feedback.trim()}`,
      };
    }
  })();
}
