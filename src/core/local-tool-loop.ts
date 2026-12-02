import { redactSecrets } from "../utils/hash.js";
import type { GatewayStreamEvent, NormalizedToolCall } from "./types.js";

/**
 * Gateway-side execution loop for outpost local tools.
 *
 * The upstream AWS Quick protocol has no `tools` field and ZCode has no handlers for the
 * ~41 outpost schemas we merge into the tool-bridge prompt. So when the model emits
 * `<tool_call>{"name":"folder_list",...}</tool_call>` for an outpost tool, the gateway must
 * execute it itself and feed the result back through `fullTranscriptText` before asking
 * the engine for the next turn. Client-declared tools keep their existing ZCode loop.
 *
 * This module is intentionally pure/dependency-light: it only consumes and produces
 * `GatewayStreamEvent`s and a cloneable turn, so it can be tested with fake event sources.
 */

export interface LocalToolLoopOptions<TTurn extends { fullTranscriptText: string }> {
  /** Master switch. When false the wrapper is a transparent passthrough. */
  enabled: boolean;
  /** Maximum number of engine rounds (including the final answer round). Default 3. */
  maxRounds?: number;
  /** True when a model-emitted tool name belongs to the local outpost (not a client tool). */
  isOutpostTool: (name: string) => boolean;
  /** Executes one outpost tool call; may throw (error is turned into an error TOOL_RESULT). */
  execute: (call: NormalizedToolCall) => unknown | Promise<unknown>;
  /** Fresh event source per round; re-invoke the engine + trace/ledger taps each time. */
  createEvents: (turn: TTurn) => AsyncIterable<GatewayStreamEvent>;
}

const DEFAULT_MAX_ROUNDS = 3;
const MAX_ERROR_CHARS = 500;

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

export function serializeToolResult(value: unknown): string {
  if (value === undefined || value === null) return "[empty]";
  if (typeof value === "string") return value || "[empty]";
  try {
    const json = JSON.stringify(value);
    return json === undefined ? String(value) : json;
  } catch {
    return String(value);
  }
}

/** Truncate and redact an executor error so no outpost token / credential path reaches the client. */
export function sanitizeErrorText(err: unknown, maxChars = MAX_ERROR_CHARS): string {
  const raw = err instanceof Error ? err.message : String(err);
  // Park whole URLs first: the `s:/` inside `https://` and the `p:/` inside `https://example/p`
  // look like Windows drive roots to the path rules below. Redact query credentials inside the
  // parked URL, then restore it verbatim after all path/IPv6 rules have run.
  const urls: string[] = [];
  const redacted = redactSecrets(raw)
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [REDACTED]")
    .replace(/\b[A-Za-z][A-Za-z0-9+.-]*:\/\/[^\s"'()<>|,;]*/g, (url) => {
      urls.push(
        url.replace(/([?&](?:api[_-]?key|token|secret|password|access[_-]?token)=)[^&\s"'<>]+/gi, "$1[REDACTED]"),
      );
      return `\u0000URL${urls.length - 1}\u0000`;
    })
    // Query-string credentials in non-URL text.
    .replace(/([?&](?:api[_-]?key|token|secret|password|access[_-]?token)=)[^&\s"'<>]+/gi, "$1[REDACTED]")
    // Windows drive paths: anchored after start / punctuation so an in-word `x:/` is not a drive.
    .replace(/(^|[^\w])([A-Za-z]):[\\/][^\s"'()<>|,;]*/g, "$1<path>")
    // UNC paths.
    .replace(/\\\\[^\s"'()<>|,;]+/g, "<path>")
    // POSIX absolute paths — any root (/opt/aws, /etc, ...), not just a fixed home-prefix list.
    .replace(/(^|[^\w.:])\/[^\s"'()<>|,;]*/g, "$1<path>")
    // IPv6 host[:port] forms.
    .replace(/\[[0-9A-Fa-f:]+\](?::\d+)?/g, "<host>")
    .replace(/\u0000URL(\d+)\u0000/g, (_m, i: string) => urls[Number(i)] ?? "<url>")
    .replace(/[\r\n]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return redacted.slice(0, Math.max(1, maxChars)) || "outpost tool execution failed";
}

function limitNotice(maxRounds: number): string {
  return `\n\n[Gateway] Local tool round limit reached (${maxRounds}); no further outpost tools were executed.\n`;
}

/**
 * Given a tool-call event, return the client-only part (outpost calls stripped), or null when
 * the event is entirely outpost-owned. Used for per-name dispatch on mixed rounds: the gateway
 * executes outpost calls itself and hands the remaining client calls back to ZCode's loop.
 */
function clientToolEvent(
  ev: GatewayStreamEvent,
  isOutpostTool: (name: string) => boolean,
  outpostIds: ReadonlySet<string>,
): GatewayStreamEvent | null {
  switch (ev.type) {
    case "tool_call_start":
      return outpostIds.has(ev.id) || isOutpostTool(ev.name) ? null : ev;
    case "tool_call_delta":
      return outpostIds.has(ev.id) ? null : ev;
    case "tool_call_end":
      return outpostIds.has(ev.call.id) || isOutpostTool(ev.call.name) ? null : ev;
    case "tool_calls": {
      const clientCalls = ev.calls.filter(
        (c) => !outpostIds.has(c.id) && !isOutpostTool(c.name),
      );
      return clientCalls.length > 0 ? { type: "tool_calls", calls: clientCalls } : null;
    }
    default:
      return null;
  }
}

/**
 * Wraps a per-round event factory with gateway-side outpost tool execution.
 *
 * Rounds are collected before being forwarded:
 * - no tool calls             -> forward everything, done;
 * - client-only calls         -> forward verbatim (existing ZCode loop);
 * - outpost-only calls        -> suppress the round, execute + append results, re-run the engine;
 * - mixed calls               -> execute outpost calls locally, append results to the transcript AND
 *                                forward the client-only portion so ZCode's loop can run it;
 * - round limit reached       -> suppress tool calls, emit a short notice + a single normalized done.
 */
export function wrapWithLocalToolLoop<TTurn extends { fullTranscriptText: string }>(
  turn: TTurn,
  options: LocalToolLoopOptions<TTurn>,
): AsyncGenerator<GatewayStreamEvent, void, unknown> {
  const enabled = options.enabled === true;
  const maxRounds = Math.max(1, Math.floor(options.maxRounds ?? DEFAULT_MAX_ROUNDS));

  // Client-declared tools win on name collisions in the bridge prompt (mergeOutpostBridgeTools).
  // Execution must follow the same rule: a tool the client declared belongs to the client's native
  // loop even when an outpost tool shares the name. Otherwise we apply the outpost schema to a
  // client call, fail with "unexpected keyword argument", and the model starts deflecting. Outpost
  // only fills names the client did not declare.
  const clientToolNames = new Set(
    ((turn as { tools?: readonly { name?: string }[] }).tools || [])
      .map((t) => t?.name)
      .filter((n): n is string => Boolean(n)),
  );
  const isOutpostTool = (name: string): boolean =>
    !clientToolNames.has(name) && options.isOutpostTool(name);

  // Disabled: exact passthrough, including generator identity semantics (no buffering).
  if (!enabled) {
    return (async function* () {
      yield* options.createEvents(turn);
    })();
  }

  return (async function* () {
    // Clone so the caller's request object is never mutated; every round gets a fresh clone.
    let currentTurn: TTurn = { ...turn, fullTranscriptText: turn.fullTranscriptText || "" };

    for (let round = 0; round < maxRounds; round += 1) {
      const roundEvents: GatewayStreamEvent[] = [];
      for await (const ev of options.createEvents(currentTurn)) roundEvents.push(ev);

      const calls = collectToolCallsFromEvents(roundEvents);
      if (calls.length === 0) {
        yield* roundEvents;
        return;
      }

      const outpostCalls = calls.filter((call) => isOutpostTool(call.name));
      if (outpostCalls.length === 0) {
        // Client-only round: forward verbatim to ZCode's existing tool loop.
        yield* roundEvents;
        return;
      }
      // Only real ids go into the set: an empty id would make clientToolEvent strip every
      // client delta whose id is also empty (start/end still carry a name and stay safe).
      const outpostIds = new Set(outpostCalls.map((c) => c.id).filter(Boolean));
      const hasClientTools = outpostCalls.length < calls.length;

      if (!hasClientTools && round === maxRounds - 1) {
        // Outpost-only round at the limit: never hand outpost names to ZCode. Suppress tool-call
        // events, emit a short notice before a single normalized done, and finish without executing.
        let doneEvent: Extract<GatewayStreamEvent, { type: "done" }> | undefined;
        for (const ev of roundEvents) {
          if (isToolCallEvent(ev)) continue;
          if (ev.type === "done") {
            doneEvent = ev;
            continue;
          }
          yield ev;
        }
        yield { type: "text", text: limitNotice(maxRounds) };
        if (doneEvent) {
          yield {
            ...doneEvent,
            stopReason: doneEvent.stopReason === "tool_calls" ? "length" : doneEvent.stopReason,
          } satisfies GatewayStreamEvent;
        }
        return;
      }

      // Execute outpost calls locally; their results become textual feedback. Client calls are
      // never executed here — they belong to the connected client's native tool loop.
      const assistantBlocks = outpostCalls.map((call) => formatAssistantToolCallBlock(call));
      const resultBlocks: string[] = [];
      for (const call of outpostCalls) {
        try {
          const result = await options.execute(call);
          resultBlocks.push(formatToolResultBlock(call, serializeToolResult(result)));
        } catch (err) {
          resultBlocks.push(formatToolResultBlock(call, `Error: ${sanitizeErrorText(err)}`, true));
        }
      }
      const feedback = `\n\n${assistantBlocks.join("\n")}\n\n${resultBlocks.join("\n\n")}`;

      if (hasClientTools) {
        // Mixed round: we cannot re-ask the model here (client tool results are not available yet).
        // Replace outpost tool events with one textual feedback block and forward the remaining
        // client events verbatim, so the client runs its tools and brings results back next turn.
        // The done stopReason stays "tool_calls" so the client executes the forwarded tools.
        let feedbackEmitted = false;
        for (const ev of roundEvents) {
          if (isToolCallEvent(ev)) {
            const clientPart = clientToolEvent(ev, isOutpostTool, outpostIds);
            if (clientPart) {
              if (!feedbackEmitted) {
                yield { type: "text", text: feedback };
                feedbackEmitted = true;
              }
              yield clientPart;
            }
            continue;
          }
          yield ev;
        }
        if (!feedbackEmitted) yield { type: "text", text: feedback };
        return;
      }

      // Outpost-only round: append results to the transcript and re-run the engine internally.
      // No tool_call / text / usage / done reaches the client until the final round.
      currentTurn = {
        ...currentTurn,
        fullTranscriptText: `${currentTurn.fullTranscriptText}${feedback}`,
      };
    }
  })();
}
