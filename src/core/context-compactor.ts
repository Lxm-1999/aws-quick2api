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

/**
 * Below this many characters the transcript is left completely untouched.
 *
 * MEASURED, NOT GUESSED. Live probes through this gateway against real AWS Quick, planting 12
 * codewords at fixed positions across the transcript and asking for all 12 back, then reading the
 * service's own `total_tokens` for each turn. Three separate limits exist; only one of them loses data.
 *
 *   A. HTTP / transport — NOT a problem. Multi-frame (`[Context segment i/N]`) delivery plus
 *      server-side accumulation carried 2.6 M / 4.0 M chars and still returned FULL history. At ~8 M
 *      the request is refused outright: HTTP 413 "Request body exceeds limit of 16777216 bytes".
 *
 *   B. Deterministic window — also NOT a cliff. 1.2-1.5 M chars returned FULL on 13/13 probes.
 *
 *   C. Probabilistic silent summarisation — THIS is the real hazard, and it is stochastic rather than a
 *      threshold. The signal is unmistakable in `total_tokens`: a healthy turn reports ~92-97 K, while
 *      a summarised turn reports a suspiciously flat ~70.1 K (70,133-70,173 across 28 samples) — that
 *      is the service replacing the conversation with a server-side summary and answering HTTP 200 with
 *      no warning. Measured loss rate by transcript size:
 *
 *          < 0.8 M chars :  0 / 24  lost   (0 %)
 *        0.8 - 1.2 M     :  0 /  3  lost   (0 %)
 *        1.2 - 1.5 M     :  0 / 13  lost   (0 %)   <- 26 consecutive FULL turns
 *        1.5 - 1.8 M     : 24 / 44  lost  (55 %)   <- cliff
 *        1.8 - 2.4 M     :  6 / 13  lost  (46 %)
 *
 *      Asked directly at 1.6 M ("what is the earliest message you can see?"), the model answers that the
 *      newest question "is the first message in the conversation" and recalls 0 of 12 codewords.
 *
 * So 1.5 M chars is the empirical cliff, and the trigger is set at 1.2 M — comfortably inside the region
 * where 0 losses were observed across every probe, with margin for how tokenisation varies between
 * CJK (~1.5 chars/token) and code/ASCII (~3-4 chars/token). The target is 0.9 M so a triggered turn
 * lands well back inside the zero-loss zone instead of hovering at the edge.
 *
 * The previous values were wrong in both directions and are recorded here so they are not repeated:
 * 480 K / 400 K was 3x too aggressive (a 1.85 M-char conversation was cut to 396 K, dropping 809 of
 * 1,132 blocks with only 6.1 % of them named in the digest — self-inflicted amnesia), and 2.4 M / 1.6 M
 * was too loose (it left the 1.5-2.4 M band, where roughly half of all turns silently lose history,
 * completely unprotected).
 */
export const DEFAULT_CONTEXT_COMPACT_TRIGGER_CHARS = 1_200_000;
/** Compacted transcripts are cut down to roughly this many characters. */
export const DEFAULT_CONTEXT_COMPACT_TARGET_CHARS = 900_000;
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

  // The digest is a memory aid, not a substitute history, but it must also not be a token gesture.
  //
  // Why this is a corrected design rather than a tuned constant: the original digest walked the
  // dropped range front-to-back and stopped at 6,000 chars. Measured on the live ledger that named
  // 49 of 809 dropped blocks (6.1 %) and left the remaining 93.9 % with a single
  // "(761 more earlier turns, also removed)" line — indistinguishable from memory loss to the user.
  //
  // The index is capped as a fraction of the target (never re-inflating the prompt) with a floor so a
  // tiny compaction still gets a usable skeleton. During the drop loop below we only need a
  // conservative *upper bound* on the finished digest, which is this cap plus the wrapper prose.
  const DIGEST_MAX_CHARS = Math.max(2_000, Math.min(80_000, Math.floor(targetChars * 0.06)));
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

  // Sample the dropped range EVENLY instead of walking it front-to-back.
  //
  // The old loop stopped the moment `DIGEST_MAX_CHARS` was reached, so on a long history the digest
  // described only the oldest turns and *every* turn after them fell out of the skeleton unnoticed.
  // Measured on the live ledger: 809 blocks dropped, 49 named (6.1 %), and the single line
  // "(761 more earlier turns, also removed)" was the sole trace of the other 93.9 %. From the user's
  // side that is memory loss, not compaction — they ask about something discussed a few hundred turns
  // ago and the model has never heard of it.
  //
  // Even sampling keeps the *shape* of the whole discarded span cheaply: the agent learns which topics
  // existed and roughly when, and can re-read a file or re-run a command to restore detail. Blocks are
  // picked by stride so the first and last dropped turn always survive.
  const buildDigest = (): { digest: string; included: number } => {
    if (tailStart <= 0) return { digest: "", included: 0 };
    // Sample the dropped range EVENLY, with a usable line per sample.
    //
    // Two failure modes to avoid at once. (a) Walking front-to-back and stopping at the cap drops the
    // whole middle out of the index (the original 6.1 %-coverage bug). (b) Giving every one of 800
    // blocks an equal share collapses each line to ~24 chars — `- user said: 26 chars —` with no
    // content — which is technically 100 % coverage and informationally useless.
    //
    // So: fix a readable line width, then pick however many samples fit. The stride guarantees the
    // span is covered end-to-end rather than only its beginning.
    const PER_LINE = 150;
    const trailerReserve = 120; // room for the "N more, sampled evenly" trailer
    const slots = Math.max(1, Math.floor((DIGEST_MAX_CHARS - trailerReserve) / (PER_LINE + 1)));
    const stride = Math.max(1, Math.ceil(tailStart / slots));
    const lineFor = (i: number): string => summarizeBlock(working[i]!, PER_LINE);
    let digest = "";
    let included = 0;
    for (let i = 0; i < tailStart; i += stride) {
      digest += `\n${lineFor(i)}`;
      included += 1;
    }
    // Always name the newest dropped block: it is the one most likely still relevant to the user.
    const lastIdx = tailStart - 1;
    if ((included - 1) * stride !== lastIdx) {
      digest += `\n${lineFor(lastIdx)}`;
      included += 1;
    }
    return { digest, included };
  };
  const { digest, included } = buildDigest();
  const omitted = tailStart - Math.min(tailStart, Math.max(included, 0));
  const omittedLabel =
    omitted > 0
      ? `\n- ...(above is an even sample of the ${tailStart} dropped turns; ${omitted} more earlier turns, also removed)`
      : "";
  const summary =
    `[COMPACTED_HISTORY]:\n` +
    `本会话更早的 ${tailStart} 轮历史（约 ${headChars} 字符）已因长度上限从当前请求中移除。下面是这些轮次的骨架清单：\n` +
    digest.trim() +
    omittedLabel +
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
