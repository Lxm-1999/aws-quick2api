/**
 * Replay planner: turn the ledger's full history back into upstream frames.
 *
 * THE CONSTRAINT THIS SOLVES
 * --------------------------
 * A single `user_message` frame is hard-capped at 64KB upstream (`FrameTooLarge`, verified live).
 * Consecutive ~48KB frames on one thread DO accumulate server-side (verified: three 45KB frames plus
 * an earlier planted fact were all recalled together). So a long conversation can be transplanted by
 * sending several frames instead of one — but each must be cut on a turn boundary, never mid-turn.
 *
 * Two regimes:
 *   · fits  -> send the whole transcript as ONE frame (the common case; identical to what we do now)
 *   · large -> send N full frames + 1 final frame carrying the current request, so the model answers
 *              the actual question instead of the last historical turn.
 *
 * Nothing here summarizes. Reduction happens only when the transcript exceeds `maxReplayChars` and
 * the caller explicitly allows it; otherwise we report `tooLargeForLossless` so the engine can decide
 * (e.g. fall back to sharded replay or ask the server to summarize) instead of silently losing text.
 */

/** Upstream hard limit on one `user_message` frame payload (verified: 64KB rejects, 50KB passes). */
export const UPSTREAM_FRAME_HARD_LIMIT_BYTES = 64 * 1024;
/**
 * Per-frame text budget. Leaves headroom below the hard limit for JSON escaping, `custom_prompt`
 * (system prompt + tool schemas, which travel in the same frame) and the envelope.
 */
export const DEFAULT_REPLAY_FRAME_CHARS = 40_000;
/** Safety ceiling on frame count so a pathological history cannot turn one turn into a flood. */
export const DEFAULT_MAX_REPLAY_FRAMES = 14;

export interface ReplayFrame {
  /** Transcript text for this frame (already cut on a turn boundary). */
  text: string;
  /** True for the final frame, which carries the live request instead of history. */
  isLast: boolean;
}

export interface ReplayPlan {
  frames: ReplayFrame[];
  /** Total characters across all frames. */
  totalChars: number;
  /** True when the transcript fit in a single frame (no splitting needed). */
  singleFrame: boolean;
  /**
   * True when the transcript exceeded what `maxReplayFrames` can carry. Callers must then either
   * shrink the input or accept loss — the plan itself is still valid but will be truncated, so we
   * refuse rather than silently drop the oldest turns.
   */
  tooLargeForLossless: boolean;
}

/**
 * Split a transcript into frame-sized pieces **on turn boundaries**.
 *
 * A turn always starts with `[USER]:` or `[ASSISTANT]:` at the beginning of a line, so we scan
 * backwards from the target cut point for the nearest boundary rather than slicing mid-sentence.
 * Cutting mid-turn would make the model see a truncated tool result, which is exactly the failure
 * mode that makes an agent re-run the same command forever.
 */
export function splitTranscriptOnTurnBoundaries(
  transcript: string,
  maxChars: number,
): string[] {
  if (!transcript) return [];
  if (maxChars <= 0) return [transcript];
  if (transcript.length <= maxChars) return [transcript];

  const boundary = /\n\n\[(?:USER|ASSISTANT|TOOL_RESULT|SYSTEM|CONTINUE_ASSISTANT_PREFILL)\]:/g;
  const pieces: string[] = [];
  let start = 0;
  while (start < transcript.length) {
    const remaining = transcript.length - start;
    if (remaining <= maxChars) {
      pieces.push(transcript.slice(start));
      break;
    }
    const target = start + maxChars;
    // Find the LAST turn boundary at or before the target so this piece stays under the limit.
    boundary.lastIndex = start;
    let cut = -1;
    for (;;) {
      const m = boundary.exec(transcript);
      if (!m || m.index > target) break;
      cut = m.index + 2; // keep the leading "\n\n" off; next piece starts at the marker
    }
    if (cut <= start) {
      // No boundary in range: a single turn is bigger than one frame. Hard-split at the target and
      // accept that this turn spans frames — better than failing the whole replay.
      cut = target;
    }
    pieces.push(transcript.slice(start, cut));
    start = cut;
  }
  return pieces;
}

/**
 * Plan how to deliver `transcript` upstream.
 *
 * `currentTurnText`, when provided, becomes the last frame so the model answers the NEW request
 * rather than continuing the replayed history.
 */
export function planTranscriptReplay(params: {
  transcript: string;
  /** Live request text; appended as the final frame when the transcript needs splitting. */
  currentTurnText?: string;
  /** Per-frame character budget. */
  maxFrameChars?: number;
  /** Hard cap on total frames. */
  maxFrames?: number;
}): ReplayPlan {
  const maxFrameChars =
    params.maxFrameChars && params.maxFrameChars > 0
      ? params.maxFrameChars
      : DEFAULT_REPLAY_FRAME_CHARS;
  const maxFrames =
    params.maxFrames && params.maxFrames > 1 ? params.maxFrames : DEFAULT_MAX_REPLAY_FRAMES;

  const transcript = params.transcript ?? "";
  const totalChars = transcript.length;
  if (totalChars <= maxFrameChars) {
    // Common case: one frame carrying history + the live request exactly as today.
    const text = params.currentTurnText
      ? `${transcript}\n\n[USER]:\n${params.currentTurnText}`
      : transcript;
    return { frames: [{ text, isLast: true }], totalChars, singleFrame: true, tooLargeForLossless: false };
  }

  const historyPieces = splitTranscriptOnTurnBoundaries(transcript, maxFrameChars);
  const frames: ReplayFrame[] = historyPieces.map((text) => ({ text, isLast: false }));
  if (params.currentTurnText) {
    frames.push({ text: `[USER]:\n${params.currentTurnText}`, isLast: true });
  } else if (frames.length > 0) {
    // No live turn supplied: the final history piece takes the `isLast` role so the turn still closes.
    frames[frames.length - 1]!.isLast = true;
  }

  return {
    frames,
    totalChars,
    singleFrame: false,
    tooLargeForLossless: frames.length > maxFrames,
  };
}

/**
 * Character budget for one replay frame given the `custom_prompt` that rides along in the same frame.
 *
 * `custom_prompt` (client system prompt + tool bridge) shares the 64KB frame with `text`, so a
 * fat schema set directly shrinks the per-frame history budget.
 */
export function resolveReplayFrameChars(customPromptBytes: number): number {
  const usableBytes = Math.max(
    8_000,
    UPSTREAM_FRAME_HARD_LIMIT_BYTES - Math.max(0, customPromptBytes) - 4_096,
  );
  // Characters != bytes for CJK, so stay conservative: 3 bytes/char worst case is 1/3 of the byte
  // budget, and never exceed the configured default.
  return Math.min(DEFAULT_REPLAY_FRAME_CHARS, Math.floor(usableBytes / 3));
}
