import type { GatewayStreamEvent } from "./types.js";

/**
 * Upstream task_stream delivers a whole thinking / answer block in a single burst (many `*_delta`
 * frames within the same millisecond). Forwarding it verbatim makes third-party clients "dump"
 * a wall of text. This wrapper re-slices oversized `thinking` / `text` events into small pieces
 * with a short pause between them so downstream SSE looks like native token streaming.
 * Small events (already incremental) pass through untouched.
 */
export interface StreamSmoothOptions {
  enabled: boolean;
  /** Target piece size in code points. */
  chunkChars: number;
  /** Pause between pieces. */
  delayMs: number;
  /** Upper bound on total added delay for one oversized event. */
  maxEventDelayMs: number;
  /** Emit a zero-width thinking frame when upstream is silent this long (after its first event, before any answer). 0 = off. */
  heartbeatMs?: number;
  signal?: AbortSignal;
}

export function resolveStreamSmoothOptions(
  stream: boolean,
  signal?: AbortSignal,
  env: NodeJS.ProcessEnv = process.env,
): StreamSmoothOptions {
  const flag = (env.STREAM_SMOOTH ?? "").trim().toLowerCase();
  const off = flag === "false" || flag === "off" || flag === "0" || flag === "no";
  const num = (raw: string | undefined, fallback: number, min: number, max: number) => {
    const n = Number(raw);
    return Number.isFinite(n) && raw !== undefined && raw.trim() !== "" ? Math.min(max, Math.max(min, n)) : fallback;
  };
  return {
    enabled: stream && !off,
    chunkChars: Math.floor(num(env.STREAM_SMOOTH_CHUNK, 16, 2, 400)),
    delayMs: num(env.STREAM_SMOOTH_DELAY_MS, 12, 0, 200),
    maxEventDelayMs: num(env.STREAM_SMOOTH_MAX_EVENT_MS, 3000, 0, 20000),
    heartbeatMs: num(env.STREAM_THINKING_HEARTBEAT_MS, 3000, 0, 60000),
    signal,
  };
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const t = setTimeout(done, ms);
    function done() {
      clearTimeout(t);
      signal?.removeEventListener("abort", done);
      resolve();
    }
    signal?.addEventListener("abort", done, { once: true });
  });
}

/** Split into pieces of ~`size` code points (never splits a surrogate pair), preferring a nearby newline/space break. */
export function splitForSmoothing(text: string, size: number): string[] {
  const cps = Array.from(text);
  const out: string[] = [];
  let i = 0;
  while (i < cps.length) {
    let end = Math.min(cps.length, i + size);
    if (end < cps.length) {
      const lookback = Math.min(4, size - 1);
      for (let j = end; j > end - lookback && j > i + 1; j--) {
        const prev = cps[j - 1];
        if (prev === "\n" || prev === " ") {
          end = j;
          break;
        }
      }
    }
    out.push(cps.slice(i, end).join(""));
    i = end;
  }
  return out;
}

export const THINKING_HEARTBEAT_TEXT = "\u200b";

/**
 * Upstream reasons silently (often 10-90s) and then bursts its thinking summary. During that silence a client
 * sees nothing. After the first upstream event and until any answer/tool event shows up, emit a zero-width
 * thinking frame every `heartbeatMs` of silence so the client's "thinking" state keeps moving. Protocol adapters
 * that drop/filter thinking (header_only / drop_all) discard it like any other thinking chunk.
 */
export async function* withThinkingHeartbeat(
  source: AsyncIterable<GatewayStreamEvent>,
  heartbeatMs: number,
  signal?: AbortSignal,
): AsyncGenerator<GatewayStreamEvent, void, unknown> {
  const it = source[Symbol.asyncIterator]();
  let pending: Promise<IteratorResult<GatewayStreamEvent>> | null = null;
  let seenFirst = false;
  let seenAnswer = false;
  let finished = false;
  try {
    for (;;) {
      pending ??= it.next();
      let step: IteratorResult<GatewayStreamEvent>;
      if (heartbeatMs > 0 && seenFirst && !seenAnswer && !signal?.aborted) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        const tick = new Promise<"hb">((resolve) => {
          timer = setTimeout(() => resolve("hb"), heartbeatMs);
        });
        const raced = await Promise.race([pending, tick]);
        clearTimeout(timer);
        if (raced === "hb") {
          yield { type: "thinking", text: THINKING_HEARTBEAT_TEXT };
          continue;
        }
        step = raced;
      } else {
        step = await pending;
      }
      pending = null;
      if (step.done) {
        finished = true;
        return;
      }
      seenFirst = true;
      if (step.value.type !== "thinking") seenAnswer = true;
      yield step.value;
    }
  } catch (err) {
    finished = true;
    throw err;
  } finally {
    if (!finished) void Promise.resolve(it.return?.(undefined)).catch(() => undefined);
  }
}

export async function* smoothStream(
  source: AsyncIterable<GatewayStreamEvent>,
  opts: StreamSmoothOptions,
): AsyncGenerator<GatewayStreamEvent, void, unknown> {
  if (opts.enabled && (opts.heartbeatMs ?? 0) > 0) {
    source = withThinkingHeartbeat(source, opts.heartbeatMs!, opts.signal);
  }
  // Upstream bursts often arrive as hundreds of small (<= 2*chunkChars) frames in the same millisecond, which
  // the oversized-event split below never touches. Enforce a minimum spacing between consecutive text/thinking
  // events, but only while a burst is backlogged: a natural idle gap resets the budget, and a per-burst cap
  // keeps pacing from ever stalling a long stream. Genuinely incremental streams (gap >= delayMs) pay nothing.
  let lastAt = 0;
  let burstSpent = 0;
  const pace = async (): Promise<void> => {
    if (opts.delayMs > 0 && !opts.signal?.aborted) {
      const idle = Date.now() - lastAt;
      if (idle >= opts.delayMs * 8) burstSpent = 0;
      else if (idle < opts.delayMs && burstSpent < opts.maxEventDelayMs) {
        const wait = opts.delayMs - idle;
        burstSpent += wait;
        await sleep(wait, opts.signal);
      }
    }
    lastAt = Date.now();
  };
  for await (const ev of source) {
    if (!opts.enabled || (ev.type !== "text" && ev.type !== "thinking")) {
      yield ev;
      continue;
    }
    if (ev.text.length <= opts.chunkChars * 2) {
      await pace();
      yield ev;
      continue;
    }
    await pace();
    const pieces = splitForSmoothing(ev.text, opts.chunkChars);
    const gaps = Math.max(1, pieces.length - 1);
    // Share ONE budget with pace(): the cap used to apply per event, so a backlog of many mid-sized events
    // (each split into 16-char pieces at 40ms) was unbounded (82k chars => ~250s on a real probe).
    const budgetLeft = Math.max(0, opts.maxEventDelayMs - burstSpent);
    const delay = Math.min(opts.delayMs, budgetLeft / gaps);
    burstSpent += delay * gaps;
    // Deadline-based pacing: Windows timers bottom out at ~15ms, so sleeping `delay` per piece (often ~1ms)
    // made the per-event cap meaningless (82k chars => 65s instead of <=8s). Schedule piece k at start+k*delay
    // and skip the sleep when already behind, so total added delay stays bounded by maxEventDelayMs.
    const startedAt = Date.now();
    for (let k = 0; k < pieces.length; k++) {
      if (ev.type === "thinking") {
        // routing-correction metadata belongs to the first piece only
        yield k === 0 ? { ...ev, text: pieces[k] } : { type: "thinking", text: pieces[k] };
      } else {
        yield { type: "text", text: pieces[k] };
      }
      if (k < pieces.length - 1 && !opts.signal?.aborted) {
        const wait = startedAt + (k + 1) * delay - Date.now();
        if (wait >= 1) await sleep(wait, opts.signal);
      }
    }
    lastAt = Date.now();
  }
}
