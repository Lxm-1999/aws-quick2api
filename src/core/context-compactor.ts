/**
 * Deterministic context compaction for the cold-replay transcript.
 *
 * With `INCOGNITO=true` every turn resends the whole conversation as one `fullTranscriptText`
 * string. The gateway has no compression stage of its own, so a long agent loop grows monotonically
 * until the prompt crosses the 62KB single-frame budget and switches to the OOB attachment path —
 * where long `.txt` uploads are routinely cut before the TLS handshake completes (observed
 * `WebSocket closed (1006)` at 252,782 and 253,810 chars, with success dropping to ~67% above
 * ~100K characters). Native clients never hit this because they compress or truncate their own
 * history; the gateway has to do the equivalent.
 *
 * Design constraints:
 *   1. Never cut *inside* a block. Truncating a single `[TOOL_RESULT]` makes the agent re-run the
 *      exact same command forever, because it can no longer see the output it already got. Only
 *      whole turns are dropped.
 *   2. Deterministic. Same history in -> same bytes out, so the upstream sees a stable prefix and
 *      does not re-read the whole conversation as if it were new.
 *   3. No upstream calls. Summarising in-band costs a second account slot and doubles quota burn;
 *      dropping whole stale turns is free and has no account-safety implications.
 */

/** A transcript block: one `[USER]:` / `[ASSISTANT]:` / `[TOOL_RESULT ...]` formatted turn. */
interface TranscriptBlock {
  text: string;
  /** `[USER]` / `[ASSISTANT]` / `[TOOL_RESULT` / `[OTHER]` — used only to protect the current turn. */
  kind: string;
}

const BLOCK_START_RE = /^\[(USER|ASSISTANT|TOOL_RESULT|TOOL_CALL|SYSTEM|CONTINUE_ASSISTANT_PREFILL)\]/;

/**
 * Split a transcript into whole-turn blocks.
 *
 * Splits on blank lines, then re-attaches any fragment that does not itself start with a known
 * turn marker to the preceding block. That keeps `[TOOL_RESULT]` payloads (source files, diffs)
 * byte-identical, blank lines and all.
 */
export function splitTranscriptBlocks(transcript: string): TranscriptBlock[] {
  if (!transcript) return [];
  const blocks: TranscriptBlock[] = [];
  let current: string | null = null;
  let currentKind = "OTHER";
  for (const fragment of transcript.split("\n\n")) {
    const marker = BLOCK_START_RE.exec(fragment);
    if (marker && current !== null) {
      blocks.push({ text: current, kind: currentKind });
      current = fragment;
      currentKind = marker[1]!;
    } else if (current === null) {
      current = fragment;
      currentKind = marker ? marker[1]! : "OTHER";
    } else {
      current += "\n\n" + fragment;
    }
  }
  if (current !== null) blocks.push({ text: current, kind: currentKind });
  return blocks;
}

function envInt(name: string, fallback: number, min: number): number {
  const raw = process.env[name]?.trim();
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed >= min ? parsed : fallback;
}

/** Below this many characters the transcript is left completely untouched. */
export const DEFAULT_CONTEXT_COMPACT_TRIGGER_CHARS = 100_000;
/** Compacted transcripts are cut down to roughly this many characters. */
export const DEFAULT_CONTEXT_COMPACT_TARGET_CHARS = 55_000;
/** Always keep at least this many trailing blocks regardless of size. */
export const DEFAULT_CONTEXT_COMPACT_KEEP_BLOCKS = 40;

export interface CompactTranscriptResult {
  text: string;
  droppedBlocks: number;
  charsBefore: number;
  charsAfter: number;
}

/**
 * Drop the oldest whole turns until the transcript fits `targetChars`.
 *
 * Returns the input untouched when compaction is disabled, the transcript is under the trigger
 * threshold, or there is nothing safe to drop.
 */
export function compactFullTranscript(
  transcript: string,
  opts?: { triggerChars?: number; targetChars?: number; keepBlocks?: number; enabled?: boolean },
): CompactTranscriptResult {
  const charsBefore = transcript.length;
  const unchanged: CompactTranscriptResult = {
    text: transcript,
    droppedBlocks: 0,
    charsBefore,
    charsAfter: charsBefore,
  };

  if (opts?.enabled === false) return unchanged;
  if (process.env.CONTEXT_COMPACT_ENABLED?.trim().toLowerCase() === "false") return unchanged;

  const triggerChars = opts?.triggerChars ?? envInt("CONTEXT_COMPACT_TRIGGER_CHARS", DEFAULT_CONTEXT_COMPACT_TRIGGER_CHARS, 1_000);
  if (charsBefore < triggerChars) return unchanged;

  const targetChars = Math.min(
    opts?.targetChars ?? envInt("CONTEXT_COMPACT_TARGET_CHARS", DEFAULT_CONTEXT_COMPACT_TARGET_CHARS, 1_000),
    triggerChars - 1,
  );
  const keepBlocks = Math.max(
    2,
    opts?.keepBlocks ?? envInt("CONTEXT_COMPACT_KEEP_BLOCKS", DEFAULT_CONTEXT_COMPACT_KEEP_BLOCKS, 2),
  );

  const blocks = splitTranscriptBlocks(transcript);
  // Nothing to drop unless there is real history beyond the protected tail.
  if (blocks.length <= keepBlocks) return unchanged;

  // The final block is the current turn (the user/tool input being answered right now) — it must
  // survive verbatim, so the protected tail is always measured from the end. The loop drops the
  // oldest block *first*, then tests, so the result is strictly under target instead of hovering
  // one dropped block above it.
  let tailStart = Math.max(0, blocks.length - keepBlocks);
  let keptChars = blocks
    .slice(tailStart)
    .reduce((sum, b) => sum + b.text.length + 2, 0);

  const summaryCharsBudget = 512; // the `[COMPACTED_HISTORY]` notice itself
  while (tailStart < blocks.length - 2) {
    if (keptChars + summaryCharsBudget <= targetChars) break;
    keptChars -= blocks[tailStart]!.text.length + 2;
    tailStart += 1;
  }

  const droppedBlocks = tailStart;
  if (droppedBlocks <= 0) return unchanged;

  const head = blocks.slice(0, tailStart);
  const kept = blocks.slice(tailStart);
  const headChars = head.reduce((sum, b) => sum + b.text.length + 2, 0);
  const summary =
    `[COMPACTED_HISTORY]:\n` +
    `本会话更早的 ${droppedBlocks} 轮历史（约 ${headChars} 字符）已因长度上限从当前请求中移除。\n` +
    `那些轮次里的工具调用结果已不在上下文中：如果仍然需要其中的文件内容或命令输出，请重新读取/重新执行，` +
    `不要凭记忆断言其结果。最近 ${kept.length} 轮保持原文。\n` +
    `[/COMPACTED_HISTORY]`;

  const text = summary + "\n\n" + kept.map((b) => b.text).join("\n\n");
  return {
    text,
    droppedBlocks,
    charsBefore,
    charsAfter: text.length,
  };
}
