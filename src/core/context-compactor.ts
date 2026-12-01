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
 *   1. Preserve the conversation skeleton. The first implementation only dropped whole turns, and
 *      the profiles showed the result: 126 compactions averaging 292K -> 52K chars with 45 turns
 *      gone, 10 of them collapsing all the way to <20K. From the client's side that is
 *      indistinguishable from "the model forgot the conversation" — every topic discussed earlier,
 *      every file already read, every decision already made was simply absent. Tool output is what
 *      actually consumes the budget (a single `[TOOL_RESULT]` can be 200KB), so the oldest oversized
 *      results are shrunk to a head+tail excerpt *first* and only then, if still over budget, are
 *      whole turns dropped — with a digest of what disappeared.
 *   2. Deterministic. Same history in -> same bytes out, so the upstream sees a stable prefix and
 *      does not re-read the whole conversation as if it were new.
 *   3. No upstream calls. Summarising in-band costs a second account slot and doubles quota burn;
 *      local extraction is free and has no account-safety implications.
 *
 * Shrinking a *stale* tool result is safe where truncating a live one is not: the marker states the
 * elided size and tells the agent to re-run the tool, so it cannot silently answer from a fragment.
 */

/** A transcript block: one `[USER]:` / `[ASSISTANT]:` / `[TOOL_RESULT ...]` formatted turn. */
interface TranscriptBlock {
  text: string;
  /** `[USER]` / `[ASSISTANT]` / `[TOOL_RESULT` / `[OTHER]` — used only to protect the current turn. */
  kind: string;
}

// NOTE: `[TOOL_RESULT id=call_1]:` carries attributes, so the marker must not require `]` right
// after the name — the original `/^\[(...|TOOL_RESULT|...)\]/` never matched a real tool result,
// so every `[TOOL_RESULT]` was silently glued onto the preceding `[USER]` block and its payload
// could only ever be dropped together with that turn.
const BLOCK_START_RE = /^\[(USER|ASSISTANT|TOOL_RESULT|TOOL_CALL|SYSTEM|CONTINUE_ASSISTANT_PREFILL)\b/;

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
/** Stale tool results longer than this are eligible for head+tail shrinking. */
export const DEFAULT_TOOL_EXCERPT_CHARS = 3_000;
/**
 * Blocks at the very end that are never shrunk — the agent is actively reasoning about them, and a
 * half-visible `[TOOL_RESULT]` there makes it re-run the same command forever.
 *
 * Kept deliberately small (the current input plus the single result it refers to). The old value of
 * 16 was self-defeating: sixteen tool results of 12KB each is 192KB, already four times the 55K
 * target, so shrinking could never finish and compaction fell straight through to *dropping whole
 * turns* — losing the conversation instead of only the payloads. Since excerpting walks oldest-first
 * and stops the moment the budget is met, a small tail still protects recent work in practice: older
 * blocks absorb the reduction first.
 */
export const DEFAULT_PROTECT_TAIL_BLOCKS = 2;

/** `[TOOL_RESULT id=...]>` payload body, or `null` when the block is not a tool result. */
function toolResultBody(block: TranscriptBlock): { open: string; body: string; close: string } | null {
  if (block.kind !== "TOOL_RESULT") return null;
  const nl = block.text.indexOf("\n");
  const closeIdx = block.text.lastIndexOf("[/TOOL_RESULT]");
  if (nl < 0 || closeIdx < nl) return null;
  return {
    open: block.text.slice(0, nl),
    body: block.text.slice(nl + 1, closeIdx),
    close: block.text.slice(closeIdx),
  };
}

/**
 * Keep `head`+`tail` chars of an oversized stale tool result, with an explicit elision marker.
 *
 * Invariant: the returned body is never longer than `maxChars`, and the marker is never cut. An
 * earlier version subtracted the marker from the *budget* but then appended the head and tail
 * around it, so at the 200-char floor the result overshot and the tail slice swallowed the end of
 * the marker — producing `...re-run the tool if need` with no closing bracket, i.e. a fragment that
 * never tells the agent the output is stale.
 */
function excerptToolResult(block: TranscriptBlock, maxChars: number): TranscriptBlock {
  const parts = toolResultBody(block);
  if (!parts || parts.body.length <= maxChars) return block;
  // The marker must stay cheap: at the 200-char floor a long marker doubles every excerpt, and that
  // overhead alone kept a 120-turn history above target so whole user turns got dropped.
  const marker = `\n[... ${parts.body.length} chars elided; stale output, re-run the tool if needed ...]\n`;
  // Below marker + 40 there is no room for both a marker and a usable fragment; keep the head only
  // rather than emitting a broken marker.
  const budget = Math.max(20, maxChars - marker.length);
  const headLen = Math.max(20, Math.floor(budget * 0.6));
  const tailLen = Math.max(0, budget - headLen);
  // 60/40 head/tail: the head usually carries the command, file path or error header; the tail
  // carries the exit status and the last lines, which is what tells the agent how it ended.
  const head = parts.body.slice(0, headLen);
  const tail = tailLen > 0 ? parts.body.slice(parts.body.length - tailLen) : "";
  return { text: `${parts.open}\n${head}${marker}${tail}\n${parts.close}`, kind: block.kind };
}

/** One-line shape of a dropped turn, enough for the agent to know what it lost and can re-read. */
function summarizeBlock(block: TranscriptBlock, maxChars: number): string {
  // NOTE: the digest must not restate a raw block marker (`[USER]:` / `[TOOL_RESULT id=...]:`).
  // `splitTranscriptBlocks` only splits on a marker at the start of a `\n\n`-delimited fragment, so
  // an inline digest line cannot re-split today — but any future consumer that line-scans the
  // transcript would treat these as real turns. Strip the brackets so the digest reads as prose.
  const parts = toolResultBody(block);
  if (parts) {
    const firstLine = parts.body.split("\n", 1)[0]?.trim().replace(/\s+/g, " ").slice(0, 120) ?? "";
    const id = /\[TOOL_RESULT\s+id=([^\s\]]+)/.exec(parts.open)?.[1] ?? "?";
    return `- tool ${id}: ${parts.body.length} chars${firstLine ? `, starts with ${firstLine}` : ""}`.slice(0, maxChars);
  }
  const flat = block.text
    // Drop the block's own marker prefix; the digest already labels the role.
    .replace(/^\[(?:USER|ASSISTANT|TOOL_CALL|SYSTEM|CONTINUE_ASSISTANT_PREFILL)\]:\s*/i, "")
    .replace(/\s+/g, " ")
    .trim();
  const label = block.kind === "USER" ? "user said" : block.kind === "ASSISTANT" ? "assistant said" : block.kind.toLowerCase();
  return `- ${label}: ${block.text.length} chars — ${flat.slice(0, Math.max(0, maxChars - 40))}`.slice(0, maxChars);
}

export interface CompactTranscriptResult {
  text: string;
  droppedBlocks: number;
  charsBefore: number;
  charsAfter: number;
  /** Stale tool results shrunk to a head+tail excerpt (no content lost, just elided). */
  excerptedBlocks?: number;
}

/**
 * Fit `transcript` inside `targetChars` while keeping the conversation readable.
 *
 * Two tiers, cheapest first:
 *   1. Shrink oversized *stale* tool results to a head+tail excerpt. This is what usually does the
 *      job, because tool output — not prose — is what blows the budget up.
 *   2. Only if still over budget, drop the oldest whole turns, replacing them with a digest that
 *      names what disappeared so the agent knows it must re-read rather than assert from memory.
 *
 * Returns the input untouched when compaction is disabled, the transcript is under the trigger
 * threshold, or there is nothing safe to shrink or drop.
 */
export function compactFullTranscript(
  transcript: string,
  opts?: {
    triggerChars?: number;
    targetChars?: number;
    keepBlocks?: number;
    enabled?: boolean;
    toolExcerptChars?: number;
    protectTailBlocks?: number;
  },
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
  const toolExcerptChars = Math.max(
    400,
    opts?.toolExcerptChars ?? envInt("CONTEXT_COMPACT_TOOL_EXCERPT_CHARS", DEFAULT_TOOL_EXCERPT_CHARS, 400),
  );
  const protectTailBlocks = Math.max(
    2,
    opts?.protectTailBlocks ?? envInt("CONTEXT_COMPACT_PROTECT_TAIL_BLOCKS", DEFAULT_PROTECT_TAIL_BLOCKS, 2),
  );

  const blocks = splitTranscriptBlocks(transcript);
  if (blocks.length === 0) return unchanged;

  // Tier 1: shrink stale tool results, oldest first, until we are under target. Never touch the
  // protected tail — the agent is actively reasoning about it.
  //
  // Progressive passes rather than one pass to a fixed size: a 4KB result barely gains anything
  // from a 3KB excerpt, so if the first pass is not enough we re-excerpt harder instead of jumping
  // straight to dropping whole turns. Each pass only touches blocks still larger than the new
  // limit, so the cheapest sufficient reduction wins and the original text survives when possible.
  const excerptLimit = Math.max(0, blocks.length - protectTailBlocks);
  let excerptedBlocks = 0;
  let total = blocks.reduce((sum, b) => sum + b.text.length + 2, 0);
  const working = blocks.slice();
  // Per-pass guard so a block is only ever excerpted once per tier. Without it a block already cut
  // to a short excerpt (whole-block length 436 vs a 1200 limit) looked "still too big" on the next
  // pass purely because the comparison used block length against a body budget, and the same block
  // was re-cut four times — 30 tool results reported 116 "excerpted" and ended up squeezed to the
  // hard floor even though the budget only needed the first pass.
  const touchedThisPass = new Set<number>();
  // Final pass goes down to 200 chars: enough to still see which file was read and how the command
  // ended, and far cheaper than dropping a whole user turn. Measured on a synthetic 976K history —
  // 120 turns of source dumps — the 400-char floor lands at ~65K (just over target, so tier 2 would
  // still drop 84 user requests) while the 200-char floor fits comfortably and keeps every one.
  const excerptPasses = [toolExcerptChars, 1_200, 400, 200].filter(
    (limit, i, arr) => i === 0 || limit < arr[i - 1]!,
  );
  for (const limit of excerptPasses) {
    if (total <= targetChars) break;
    for (let i = 0; i < excerptLimit && total > targetChars; i += 1) {
      const current = working[i]!;
      if (current.kind !== "TOOL_RESULT") continue;
      if (touchedThisPass.has(i)) {
        // Already reduced once at this tier; a further cut would only overshoot the budget.
        continue;
      }
      const currentBody = toolResultBody(current);
      if (!currentBody || currentBody.body.length <= limit) continue;
      const shrunk = excerptToolResult(current, limit);
      if (shrunk.text.length >= current.text.length) continue;
      total -= current.text.length - shrunk.text.length;
      working[i] = shrunk;
      touchedThisPass.add(i);
      excerptedBlocks += 1;
    }
    touchedThisPass.clear();
  }

  if (total <= targetChars) {
    if (excerptedBlocks === 0) return unchanged;
    const text = working.map((b) => b.text).join("\n\n");
    return { text, droppedBlocks: 0, charsBefore, charsAfter: text.length, excerptedBlocks };
  }

  // Tier 2: still over target, so drop the oldest whole turns. The digest names each dropped turn
  // with its size and first line so the agent retains the *skeleton* of the conversation (what was
  // discussed, what was run) without the payloads.
  const summarize = (block: TranscriptBlock): string => summarizeBlock(block, 160);
  let digestChars = 0;
  for (let i = 0; i < working.length; i += 1) digestChars += summarize(working[i]!).length + 1;

  // `keepBlocks` is a *floor on how much to keep*, not a starting point that discards everything
  // before it. The original code started at `length - keepBlocks`, which unconditionally threw away
  // the front of the conversation even when the budget had room for it — that is why the production
  // log shows 45-63 blocks dropped on 126 compactions, and why a 382K history came out at 29,845
  // chars when the 55,000-char target could have held far more. Start from zero and drop oldest-first
  // only while over budget, then keep at least `keepBlocks` regardless.
  let tailStart = 0;
  let keptChars = working.reduce((sum, b) => sum + b.text.length + 2, 0);

  // The digest is a memory aid, not a substitute history: it must never crowd out the turns it is
  // describing. Bound it by the caller's target rather than a constant, and keep the *reservation*
  // and the *writer* on the same number — the old code reserved `DIGEST_MAX_CHARS + 512` but then
  // truncated the digest at `DIGEST_MAX_CHARS`, so on a long history the tail of the index was
  // silently dropped while the budget accounting still counted it as spent.
  const DIGEST_MAX_CHARS = Math.max(800, Math.min(6_000, Math.floor(targetChars / 4)));
  const summaryOverheadChars = 512; // the `[COMPACTED_HISTORY]` wrapper prose itself
  const digestBudget = () =>
    Math.min(DIGEST_MAX_CHARS, Math.max(0, digestChars)) + summaryOverheadChars;

  // Never drop below the keep-floor, and always leave the two most recent blocks verbatim.
  const dropCeiling = Math.max(0, Math.min(working.length - 2, working.length - keepBlocks));
  while (tailStart < dropCeiling) {
    if (keptChars + digestBudget() <= targetChars) break;
    keptChars -= working[tailStart]!.text.length + 2;
    digestChars -= summarize(working[tailStart]!).length + 1;
    tailStart += 1;
  }

  if (tailStart <= 0) {
    // Nothing was dropped; the tier-1 excerpts still apply if any ran.
    if (excerptedBlocks === 0) return unchanged;
    const text = working.map((b) => b.text).join("\n\n");
    return { text, droppedBlocks: 0, charsBefore, charsAfter: text.length, excerptedBlocks };
  }

  const headChars = working.slice(0, tailStart).reduce((sum, b) => sum + b.text.length + 2, 0);
  const kept = working.slice(tailStart);
  let digest = "";
  let included = 0;
  for (let i = 0; i < tailStart; i += 1) {
    const line = summarize(working[i]!);
    if (digest.length + line.length + 1 > DIGEST_MAX_CHARS) break;
    digest += `\n${line}`;
    included += 1;
  }
  if (included < tailStart) {
    digest += `\n- ...(${tailStart - included} more earlier turns, also removed)`;
  }
  const summary =
    `[COMPACTED_HISTORY]:\n` +
    `本会话更早的 ${tailStart} 轮历史（约 ${headChars} 字符）已因长度上限从当前请求中移除。下面是这些轮次的骨架清单：\n` +
    digest.trim() +
    `\n那些轮次里的工具调用结果已不在上下文中：如果仍然需要其中的文件内容或命令输出，请重新读取/重新执行，` +
    `不要凭记忆断言其结果。最近 ${kept.length} 轮保持原文。\n` +
    `[/COMPACTED_HISTORY]`;

  const text = summary + "\n\n" + kept.map((b) => b.text).join("\n\n");
  // Compaction must never make the request bigger. Seen in the field: a 105,126-char transcript of
  // two fat blocks dropped "2 blocks" yet came out at 105,333 chars, because the digest overhead
  // exceeded the payload it replaced. Returning the original is strictly better there.
  if (text.length >= charsBefore) return unchanged;
  return {
    text,
    droppedBlocks: tailStart,
    charsBefore,
    charsAfter: text.length,
    ...(excerptedBlocks > 0 ? { excerptedBlocks } : {}),
  };
}
