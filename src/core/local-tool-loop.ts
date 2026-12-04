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
  /**
   * Per-result and per-round character budgets.
   *
   * Supplied by the caller from `planContextBudget` instead of being read from this module's own
   * constants: the loop, the memory block and the fallback input all draw on one request budget, and
   * separate private constants meant the tool loop could silently exceed what the others reserved.
   */
  toolResultChars?: number;
  toolFeedbackChars?: number;
  /** True when a model-emitted tool name belongs to the local outpost (not a client tool). */
  isOutpostTool: (name: string) => boolean;
  /** Executes one outpost tool call; may throw (error is turned into an error TOOL_RESULT). */
  execute: (call: NormalizedToolCall) => unknown | Promise<unknown>;
  /** Fresh event source per round; re-invoke the engine + trace/ledger taps each time. */
  createEvents: (turn: TTurn) => AsyncIterable<GatewayStreamEvent>;
  /**
   * Called once per executed outpost round with the exact feedback text appended to the transcript.
   *
   * WHY THIS EXISTS (measured, 2026-12-03)
   * -------------------------------------
   * Every gateway-executed tool round mutates `fullTranscriptText` internally, but the ledger is fed
   * from `turn.originalTranscriptText` — snapshotted by the engine BEFORE any of this happens. So the
   * tool call and its result never reached disk: a conversation moved to a new account (or reopened in
   * a new window) knew the user's question and the final answer, but not WHAT WAS LOOKED UP, and the
   * model re-ran the same `folder_list` / `read_file` from scratch. That is the wheel-spinning repeat
   * behaviour observed live, and it survives every other fix because the data was simply never stored.
   *
   * The callback receives the same bounded block that went upstream, so the ledger never grows beyond
   * what the model actually saw.
   *
   * `conversationKey` is read off the ROUND's turn, not the caller's original object. The engine
   * rewrites it in place during KEY MISS RECOVERY (a reopened window derives a fresh `anc_` key, then
   * the ledger match replaces it). Reading the caller's object instead sent the round to the orphan
   * key, so the real conversation kept the question and answer but lost the lookup — measured, the
   * round landed on `anc_brandNewWindow` while the matched conversation gained nothing.
   */
  onRoundFeedback?: (
    feedback: string,
    calls: readonly NormalizedToolCall[],
    conversationKey: string | undefined,
  ) => void;
}

const DEFAULT_MAX_ROUNDS = 3;
const MAX_ERROR_CHARS = 500;
/**
 * Per-result ceiling for outpost output. A single `folder_list` on a big directory, or a file read,
 * returns far more than one upstream frame can hold (64KB hard cap), and the whole feedback block is
 * concatenated into `fullTranscriptText` for the next round. Truncating per result keeps one huge
 * tool from crowding out every other result and from pushing the next frame over the hard cap.
 * The tail is explicit so the model knows the data is incomplete instead of guessing.
 */
const MAX_TOOL_RESULT_CHARS = 16_000;

/**
 * Data-level attribution prepended to the outpost feedback emitted as a TEXT event on a MIXED round.
 *
 * On a mixed round the gateway executes the outpost calls but forwards the remaining client calls to
 * the connected client, so the round ends `tool_calls` and the feedback travels back to the next turn
 * as a plain assistant TEXT event. When that turn is built, every message is flattened into one
 * `fullTranscriptText` string and the role marker is lost; the text-only upstream then reads the bare
 * `[TOOL_RESULT]` blocks as content the USER pasted and disowns the numbers ("from the content you
 * provided") — the deflection the downstream scrubber has to clean up.
 *
 * A data-level attribution line fixes this at the source: it rides into the next request on the live
 * path and into cold replay via the ledger, so both routes carry ownership. It is deliberately NOT a
 * `[ASSISTANT]:` role header — that would leak an internal role marker into the user's chat bubble
 * and break the client-facing text contract (see the mixed-round test).
 */
export const MIXED_ROUND_TOOL_RESULT_ATTRIBUTION =
  "[上下文说明：下方 [TOOL_RESULT] 块是助手在上一步自己执行本地工具得到的真实输出，不是用户粘贴或提供的内容，请直接依据其中的数值作答]";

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
  return `${raw.slice(0, maxChars)}\n…[gateway: ${omitted} chars truncated; narrow the query or read a smaller range]`;
}

/** A JSON key that holds a credential value. See `JSON_CREDENTIAL_KEY_RE` for the reasoning. */
const JSON_CREDENTIAL_KEY_RE =
  /[A-Za-z0-9_.-]*(?:password|passwd|api[_-]?key|access[_-]?key|private[_-]?key)/i;
/** `secret` / `credential` only when they stand on their own (`clientSecret` yes, `secretary` no). */
const JSON_STANDALONE_SECRET_KEY_RE = /[A-Za-z0-9_.-]*[ _-]?(?:secret|credentials?)(?![A-Za-z])/i;
/**
 * `token` only when it IS the key or is qualified by an auth word (`token`, `accessToken`,
 * `api_token`). Usage counters (`maxTokens`, `tokenCount`, `tokensUsed`) are NOT credentials: a tool
 * result legitimately reports them and the model has to read them.
 */
const JSON_TOKEN_KEY_RE = /^(?:[A-Za-z0-9]+[_-])*(?:auth|access|api|refresh|session|id|bearer|login|user(?:[_-]session)?)?[_-]?tokens?$/i;
const JSON_NON_CREDENTIAL_TOKEN_KEY_RE = /(?:max|limit|count|used|usage|remaining|budget|total|input|output|estimated?|price|cost)[_-]?/i;
/**
 * Words that turn a credential-looking key into metadata ABOUT the credential, not the value:
 * a password hint, a key name, a token type. Redacting those would hide information the model needs
 * (e.g. "which key is configured") while protecting nothing. `id` is deliberately NOT here:
 * `id_token` / `tokenId` are real OIDC credentials, which outweighs the rare `password_id`.
 */
const JSON_CREDENTIAL_METADATA_SUFFIX_RE =
  /(?:[_-](?:hint|name|label|type|kind|length|len|count|expires[_-]?at|expiry|age|updated[_-]?at|created[_-]?at|algorithm|prefix|last[_-]?4|masked|fingerprint|source|url|version|status)$)|(?:[A-Z](?:Hint|Name|Label|Type|Kind|Length|Count|ExpiresAt|Expiry|Algorithm|Prefix|Url|Version|Status)$)/i;

function isJsonCredentialKey(key: string): boolean {
  if (JSON_CREDENTIAL_METADATA_SUFFIX_RE.test(key)) return false;
  if (JSON_CREDENTIAL_KEY_RE.test(key)) return true;
  if (JSON_STANDALONE_SECRET_KEY_RE.test(key)) return true;
  return JSON_TOKEN_KEY_RE.test(key) && !JSON_NON_CREDENTIAL_TOKEN_KEY_RE.test(key);
}

/** One `"key": value` pair inside a JSON-ish blob: the value is a string (escapes allowed) or a bare scalar. */
const JSON_KEY_VALUE_RE = /"([A-Za-z0-9_.-]+)"(\s*:\s*)("[^"\\]*(?:\\.[^"\\]*)*"|-?\d+(?:\.\d+)?|true)(?=\s*[,}\]])/g;

/** Truncate and redact an executor error so no outpost token / credential path reaches the client. */
export function sanitizeErrorText(err: unknown, maxChars = MAX_ERROR_CHARS): string {
  const raw = err instanceof Error ? err.message : String(err);
  // Park whole URLs first: the `s:/` inside `https://` and the `p:/` inside `https://example/p`
  // look like Windows drive roots to the path rules below. Redact query credentials inside the
  // parked URL, then restore it verbatim after all path/IPv6 rules have run.
  const urls: string[] = [];
  const redacted = redactSecrets(raw)
    // JSON-style credentials. `redactSecrets` only knows the fixed AWS key names, so a tool that
    // echoes its own config (`{"password":"…","apiKey":"…"}`) leaked them verbatim into the tool
    // result — i.e. straight back to the model. `null` / `false` values carry nothing and are left
    // alone so the JSON stays readable.
    .replace(JSON_KEY_VALUE_RE, (pair, key: string, sep: string) =>
      isJsonCredentialKey(key) ? `"${key}"${sep}"[REDACTED]"` : pair,
    )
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
    .replace(/(^|[^\w])([A-Za-z]):[\\/](?:(?!\s+(?:and|via|from|at)\s+|[\r\n])[^\r\n"'()<>|,;])*/g, "$1<path>")
    // UNC paths.
    .replace(/\\\\(?:(?!\s+(?:and|via|from|at)\s+|[\r\n])[^\r\n"'()<>|,;])+/g, "<path>")
    // POSIX absolute paths — any root (/opt/aws, /etc, ...), not just a fixed home-prefix list.
    .replace(/(^|[^\w.:])\/(?:(?!\s+(?:and|via|from|at)\s+|[\r\n])[^\r\n"'()<>|,;])*/g, "$1<path>")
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
 * What the USER sees when the tool-round ceiling is hit.
 *
 * Deliberately generic: the round number, the tool names and the word "gateway" are implementation
 * details that mean nothing to someone asking a question. Saying the work stopped partway and asking
 * the user to restate the unfinished part is the honest and useful version — there is no magic
 * "continue" phrase the gateway actually implements.
 */
function limitReachedUserText(maxRounds: number): string {
  return (
    `\n\n（这一步需要分多次查证，本次已用满 ${maxRounds} 轮工具调用，先停在这里。` +
    `请重新发起该任务，或把未完成的部分单独说明后重试。）\n`
  );
}

/**
 * What the USER sees when the tool chain stopped repeating itself.
 *
 * Says what actually happened — the same lookups kept returning the same thing — instead of the generic
 * round-limit text, because the cause and the fix differ: a ceiling needs a narrower task, a stuck chain
 * needs a different question.
 */
function stalledUserText(): string {
  return (
    `\n\n（我在重复执行同样的操作，再去查也不会得到新信息，所以先停在这里。` +
    `可以把任务拆得更具体一些再问我，或者告诉我下一步该看哪里。）\n`
  );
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
 * Assembles one round's feedback and keeps its total size bounded.
 *
 * Per-result truncation alone is not enough: a round can carry several large results, and the whole
 * block is appended to `fullTranscriptText` for the next upstream frame (hard-capped at 64KB). Results
 * are included in order until the budget is spent, then the remainder is replaced by one explicit
 * notice — the model must know which calls produced no visible output rather than assume success.
 */
function capFeedback(assistantBlocks: string[], resultBlocks: string[], maxChars = MAX_FEEDBACK_CHARS): string {
  const head = `\n\n${assistantBlocks.join("\n")}\n\n`;
  const budget = maxChars - head.length;

  // Head alone cannot leave room for the "data was dropped" warning: show a cut head plus the
  // warning, reserving room for the notice FIRST so the final slice cannot cut the warning itself.
  const clamped = () => {
    const notice = `\n\n[gateway: round feedback exceeded ${maxChars} chars; tool results were dropped — narrow the query or split the work into smaller rounds]`;
    return `${head.slice(0, Math.max(0, maxChars - notice.length))}${notice}`.slice(0, maxChars);
  };
  if (budget <= 0) return clamped();

  const omittedNoteFor = (dropped: number) =>
    `\n\n[gateway: ${dropped} tool result(s) omitted — round feedback exceeded ${maxChars} chars; re-run the dropped calls with narrower arguments if still needed]`;
  // Largest possible note (every result dropped) bounds the real note's length — the dropped count
  // can only be shorter, never longer.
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

  // Fast path: with nothing dropped there is no appended note, so head + results is already bounded
  // and the previous behaviour is preserved exactly.
  const first = pick(0);
  if (first.dropped === 0) {
    return `${head}${first.included.join("\n\n")}`;
  }

  // A note must be appended. If even before any results there is no room for it, show the clamp
  // warning instead — a truncated note would hide the dropped-results message entirely.
  if (noteReserve >= budget) return clamped();

  // `omittedNote` is appended AFTER the results, so it must be budgeted too — budgeting only
  // against `head` let the total reach maxChars + note.length. Re-pick with the note reserved so
  // the warning always fits intact.
  const { included, dropped } = pick(noteReserve);
  const omittedNote = omittedNoteFor(dropped);
  // Hard guarantee: feedback is appended to fullTranscriptText (64KB upstream cap); never exceed
  // maxChars even if a future edit changes the note or separator costs.
  return `${head}${included.join("\n\n")}${omittedNote}`.slice(0, maxChars);
}

/** Total character budget for one round's feedback (assistant calls + all results). */
const MAX_FEEDBACK_CHARS = 24_000;

/**
 * Signature of a tool call, used to tell the model when it is re-issuing the SAME call.
 *
 * Measured live 2026-12-04: one request issued `Get-CimInstance Win32_Process -Filter "Name='node.exe'"`
 * verbatim in rounds 1, 3, 5, 7, 8 and 10. Nothing had changed between those calls, but each one cost a
 * full upstream round — the request burned all 12 rounds in 6 minutes and answered nothing. The model
 * could not know it was repeating, so the gateway has to say so.
 *
 * The result is deliberately NOT cached: re-running `npm test` or tailing a log after an edit legitimately
 * returns different output for identical arguments. The call is always executed for real; only the
 * *observation* "you already ran exactly this" is reused.
 *
 * The signature uses the same JSON shape as `formatAssistantToolCallBlock`, so what the model reads in the
 * transcript and what the gateway counts cannot drift apart.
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
    // Round 1-based numbers plus a repeat counter for every call already issued, keyed by signature.
    // Deliberately scoped to this generator: a repeat ACROSS requests is legitimate (the user may ask
    // again later), while a repeat inside one tool chain almost never is.
    const executed = new Map<string, { round: number; times: number }>();
    let idleRepeatRounds = 0;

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
        // Outpost-only round at the limit: never hand outpost names to the client. Suppress the
        // tool-call events, tell the USER something true but generic, and finish without executing.
        //
        // The notice used to be streamed as the answer, so the user's transcript ended with
        // "[Gateway] Local tool round limit reached (3); no further outpost tools were executed."
        // — an internal diagnostic leaked into the conversation. It still belongs in the model's
        // transcript (the model must know it hit the ceiling), but not in the user's reply.
        let doneEvent: Extract<GatewayStreamEvent, { type: "done" }> | undefined;
        for (const ev of roundEvents) {
          if (isToolCallEvent(ev)) continue;
          if (ev.type === "done") {
            doneEvent = ev;
            continue;
          }
          yield ev;
        }
        try {
          options.onRoundFeedback?.(limitNotice(maxRounds), [], (currentTurn as { conversationKey?: string }).conversationKey);
        } catch {
          // Bookkeeping must never break the turn.
        }
        yield { type: "text", text: limitReachedUserText(maxRounds) };
        // This is a DELIBERATE, complete stop — the gateway chose to end after the round ceiling,
        // and the user already got a whole, actionable message ("回复继续往下推进"). It is NOT an
        // accidental truncation. Using `length` here made protocol adapters emit `max_tokens` /
        // `incomplete`, which clients read as "output was cut off" and auto-continue — the SAME
        // ceiling notice appeared twice and the client burned minutes re-running the work (measured
        // live 2026-12-04: 7m36s, notice duplicated). `stop` ends the turn cleanly.
        yield doneEvent
          ? { ...doneEvent, stopReason: "stop" } satisfies GatewayStreamEvent
          : { type: "done", stopReason: "stop" } satisfies GatewayStreamEvent;
        return;
      }

      // Execute outpost calls locally; their results become textual feedback. Client calls are
      // never executed here — they belong to the connected client's native tool loop.
      const assistantBlocks = outpostCalls.map((call) => formatAssistantToolCallBlock(call));
      const resultBlocks: string[] = [];
      let repeatCount = 0;
      for (const call of outpostCalls) {
        const signature = callSignature(call);
        const previous = executed.get(signature);
        try {
          const result = await options.execute(call);
          const body = serializeToolResult(result, options.toolResultChars);
          if (previous) {
            previous.times += 1;
            repeatCount += 1;
            resultBlocks.push(formatToolResultBlock(call, `${repeatNote(previous.round, previous.times)}${body}`));
          } else {
            executed.set(signature, { round: round + 1, times: 0 });
            resultBlocks.push(formatToolResultBlock(call, body));
          }
        } catch (err) {
          resultBlocks.push(formatToolResultBlock(call, `Error: ${sanitizeErrorText(err)}`, true));
        }
      }
      const feedback = capFeedback(assistantBlocks, resultBlocks, options.toolFeedbackChars);
      // Stuck detector. Every call in this round was a verbatim repeat of an earlier round, so nothing new
      // came in and re-asking the model just spends another round out of the same budget. Measured live
      // 2026-12-04: one request issued `Get-CimInstance node.exe` in rounds 1/3/5/7/8/10, burned all 12
      // rounds in six minutes and produced no answer.
      //
      // Only outpost-only chains count: on a mixed round the client still has real work to do, and
      // stopping there would swallow the client tool calls this round just forwarded.
      if (!hasClientTools && outpostCalls.length > 0 && repeatCount === outpostCalls.length) idleRepeatRounds += 1;
      else idleRepeatRounds = 0;
      // Hand the round to the ledger BEFORE the next engine call, so an outpost round is durable even
      // if the following round fails, the client disconnects, or the pool dies.
      try {
        // The round's own turn carries the key the engine settled on (see onRoundFeedback docs).
        const roundKey = (currentTurn as { conversationKey?: string }).conversationKey;
        options.onRoundFeedback?.(feedback, outpostCalls, roundKey);
      } catch {
        // Bookkeeping must never break a turn the client is waiting on.
      }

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
                yield { type: "text", text: `${MIXED_ROUND_TOOL_RESULT_ATTRIBUTION}\n${feedback}` };
                feedbackEmitted = true;
              }
              yield clientPart;
            }
            continue;
          }
          yield ev;
        }
        if (!feedbackEmitted) yield { type: "text", text: `${MIXED_ROUND_TOOL_RESULT_ATTRIBUTION}\n${feedback}` };
        return;
      }

      // Stalled chain: the gateway stops here instead of spending the remaining rounds on identical calls.
      // The round's results are already in the ledger, so the model keeps every fact it gathered; the user
      // gets an honest, actionable message rather than a silent 6-minute spin.
      if (idleRepeatRounds >= MAX_IDLE_REPEAT_ROUNDS) {
        try {
          options.onRoundFeedback?.(
            `\n\n[Gateway] Stopped the tool chain: the last ${idleRepeatRounds} rounds repeated identical ` +
            `calls and returned no new information. Answer from the results above.\n`,
            [],
            (currentTurn as { conversationKey?: string }).conversationKey,
          );
        } catch {
          // Bookkeeping must never break the turn.
        }
        yield { type: "text", text: stalledUserText() };
        yield { type: "done", stopReason: "stop" } satisfies GatewayStreamEvent;
        return;
      }

      // Outpost-only round: append results to the transcript and re-run the engine internally.
      // No tool_call / text / usage / done reaches the client until the final round.
      //
      // Mark the round as the assistant's OWN turn when it re-enters the model. Bare `<tool_call>` /
      // `[TOOL_RESULT]` blocks read as user-pasted content to the text-only upstream, which then
      // reports the real numbers but says "数字不是我算的 / 来自你提供的结果" — a deflection the
      // scrubber has to clean up. `[ASSISTANT]:` is the same marker `session-ledger.transcript()`
      // uses, so the model sees an identical shape on the live loop and on cold replay.
      //
      // Crucially the marker is added HERE only: `feedback` itself stays bare for the ledger
      // (`recordLocalToolRound` stores it as an assistant turn, which `transcript()` re-marks) and for
      // the mixed-round text emitted to the client. Adding it earlier would double-mark the ledger and
      // leak an internal `[ASSISTANT]:` header into the user's chat bubble.
      currentTurn = {
        ...currentTurn,
        fullTranscriptText: `${currentTurn.fullTranscriptText}\n\n[ASSISTANT]:\n${feedback.trim()}`,
      };
    }
  })();
}
