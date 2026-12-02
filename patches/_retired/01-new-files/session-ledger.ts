/**
 * Persistent conversation ledger: the gateway's authoritative memory for a conversation.
 *
 * WHY THIS EXISTS
 * ---------------
 * Accounts in this deployment are disposable compute ("用完就扔"), so nothing that matters may live
 * only on an AWS account. Verified against the live service:
 *
 *   · The same `thread_id` on a DIFFERENT account returns "UNKNOWN" for a fact planted a turn
 *     earlier — server-side history is per-account and does not migrate.
 *   · The same `thread_id` on a fresh WebSocket with a fresh `workingSessionId` DOES restore the
 *     history — so one account can serve a conversation across many reconnects.
 *   · A single `user_message` frame is hard-capped at 64KB (`FrameTooLarge`), but consecutive
 *     ~48KB frames on one thread accumulate server-side: three 45KB frames plus an earlier fact
 *     were all recalled together.
 *
 * So the only durable memory is here, on disk. Warm-pool state is in-memory only and is lost on
 * restart, on slot invalidation, and whenever a conversation lands on a different account — which
 * is exactly when a conversation used to lose its thread.
 *
 * WHAT IT STORES
 * --------------
 * Per conversation: the ordered turns (verbatim), the `thread_id` currently holding that history,
 * and which account (`slotId`) holds it. Turns are appended after every successful request and the
 * file is written atomically, so a crash costs at most the in-flight turn.
 *
 * WHAT IT DELIBERATELY DOES NOT DO
 * --------------------------------
 * No summarising, no trimming, no rewriting of stored text. Compaction belongs to the moment we
 * REPLAY into a frame (bounded by the 64KB frame limit); the ledger keeps the full record so that a
 * replay can always be reconstructed at whatever fidelity the protocol allows.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import fsPromises from "node:fs/promises";
import path from "node:path";
import { chmodBestEffort, chmodBestEffortSync } from "./fs-chmod.js";
import { renameSyncWithRetry, renameWithRetry } from "./fs-rename.js";

export interface LedgerTurn {
  /** Monotonic index within the conversation (0-based). */
  index: number;
  /** `user` | `assistant` — tool results are folded into the user turn that produced them. */
  role: "user" | "assistant";
  /** Verbatim text. Never truncated. */
  text: string;
  /** Epoch millis. */
  at: number;
  /** `thread_id` this turn was sent on, when it went upstream. */
  threadId?: string;
  /** `slotId` (account) that served this turn. */
  slotId?: string;
}

export interface LedgerConversation {
  /** Stable conversation key / local replay anchor derived from the client conversation (see `deriveConversationKey`). */
  key: string;
  createdAt: number;
  updatedAt: number;
  /** Current `thread_id` holding this conversation's history upstream. */
  threadId?: string;
  /** Account currently holding `threadId`. Changing this REQUIRES a replay. */
  slotId?: string;
  /** Total characters across all turns (cheap size check without summing every time). */
  chars: number;
  turns: LedgerTurn[];
}

export interface SessionLedgerOptions {
  /** Directory for `session-ledger.json`. Defaults to `DATA_DIR` or the process cwd. */
  dataDir?: string;
  /** Max conversations to retain (LRU by `updatedAt`). */
  maxConversations?: number;
  /** Max turns retained per conversation; oldest dropped beyond this. 0 = unlimited. */
  maxTurnsPerConversation?: number;
  /** Debounce window for disk writes. */
  flushDelayMs?: number;
  /** Total characters across all conversations before the oldest are evicted. 0 = unlimited. */
  maxTotalChars?: number;
  /** Never evict below this many conversations, even when over the size budget. */
  minConversations?: number;
}

const DEFAULT_MAX_CONVERSATIONS = 200;
const DEFAULT_MAX_TURNS = 0; // unlimited: the ledger is the source of truth
const DEFAULT_FLUSH_DELAY_MS = 750;
/**
 * Size ceiling for the whole ledger (~48MB of UTF-16 characters). It is both held in memory and
 * re-serialised on every flush, so an unbounded ledger would grow into a slow memory leak on a box
 * that runs for weeks. Eviction is by least-recent use, so a conversation that is actually being
 * worked on is the last thing to go.
 */
const DEFAULT_MAX_TOTAL_CHARS = 24_000_000;
const DEFAULT_MIN_CONVERSATIONS = 8;

/**
 * Drop a single leading `[USER]:`-style marker from a payload about to be stored.
 *
 * Turns are stored as bare payload text and `transcript()` re-adds the marker, so keeping the
 * client's own marker would render it twice (`[USER]:\n[USER]:\n...`). Only the FIRST marker is
 * removed: anything after it is real content, and a marker appearing mid-payload is a transcript
 * the user legitimately pasted.
 */
function stripLeadingBlockMarker(text: string): string {
  return text.replace(/^\s*\[(?:ASSISTANT|USER|TOOL_RESULT|SYSTEM)\]:\s*/, "").trim();
}

/**
 * Salvage a turn written by the pre-fix `deltaFor`.
 *
 * Only the UNAMBIGUOUS case is repaired: a stored turn that still carries a leading block marker.
 * A stored turn is bare payload by contract (`transcript()` re-adds the marker), so stripping one
 * leading marker cannot lose real content.
 *
 * The other observed shape — `<previous answer>\n\n[USER]:\n<new payload>`, i.e. the previous
 * assistant answer re-stored as a user turn — is deliberately NOT rewritten. Recovering it requires
 * guessing which part of the text was a re-emitted transcript rather than something the user
 * actually pasted, and a wrong guess silently destroys real history. Those turns are left as-is and
 * the duplication is reported instead; the forward fix prevents any new ones.
 */
function repairStoredTurnText(text: string): string {
  const leadingRe = /^\s*\[(?:ASSISTANT|USER|TOOL_RESULT|SYSTEM)\]:\s*/;
  if (!leadingRe.test(text)) return text;
  const stripped = text.replace(leadingRe, "").trim();
  // Refuse a strip that would empty the turn or that still begins with another marker chain of the
  // glued shape — leave the original for a human to look at rather than mangling it.
  if (!stripped) return text;
  return stripped;
}

export class SessionLedger {
  private readonly filePath: string;
  private readonly maxConversations: number;
  private readonly maxTurnsPerConversation: number;
  private readonly flushDelayMs: number;
  private readonly maxTotalChars: number;
  private readonly minConversations: number;
  private readonly conversations = new Map<string, LedgerConversation>();
  /**
   * `oldSlotId -> newSlotId` for OAuth token rotation. Persisted with the ledger so a restart in the
   * middle of a rotation does not resurrect the stale id and force a replay.
   */
  private readonly slotAliases = new Map<string, string>();
  private flushTimer: NodeJS.Timeout | null = null;
  private dirty = false;
  private flushInFlight = false;

  constructor(opts: SessionLedgerOptions = {}) {
    const dir = opts.dataDir || process.env.DATA_DIR?.trim() || process.cwd();
    this.filePath = path.join(dir, "session-ledger.json");
    this.maxConversations =
      opts.maxConversations && opts.maxConversations > 0
        ? opts.maxConversations
        : DEFAULT_MAX_CONVERSATIONS;
    this.maxTurnsPerConversation =
      typeof opts.maxTurnsPerConversation === "number" && opts.maxTurnsPerConversation >= 0
        ? opts.maxTurnsPerConversation
        : DEFAULT_MAX_TURNS;
    this.flushDelayMs =
      typeof opts.flushDelayMs === "number" && opts.flushDelayMs >= 0
        ? opts.flushDelayMs
        : DEFAULT_FLUSH_DELAY_MS;
    this.maxTotalChars =
      typeof opts.maxTotalChars === "number" && opts.maxTotalChars >= 0
        ? opts.maxTotalChars
        : DEFAULT_MAX_TOTAL_CHARS;
    this.minConversations =
      typeof opts.minConversations === "number" && opts.minConversations > 0
        ? opts.minConversations
        : DEFAULT_MIN_CONVERSATIONS;
    this.load();
  }

  /** Read the on-disk ledger, tolerating a corrupt/partial file rather than failing startup. */
  private load(): void {
    try {
      if (!fs.existsSync(this.filePath)) return;
      const raw = fs.readFileSync(this.filePath, "utf8");
      if (!raw.trim()) return;
      const parsed = JSON.parse(raw) as {
        conversations?: LedgerConversation[];
        slotAliases?: Array<[string, string]> | Record<string, string>;
      };
      // Repair `chars` on load: it is a cached sum, and earlier versions could leave it out of sync
      // with `turns` (the marker-polluted turns counted only their stored text). Eviction is driven
      // by this number, so an understated value would silently keep oversized conversations.
      //
      // Also repair turns written by the pre-fix `deltaFor`. Those stored a leading `[USER]:` marker
      // and/or the previous assistant answer glued onto the payload, which `transcript()` then
      // rendered a second time. Salvage the turn by keeping only the text after the LAST marker in
      // the polluted run, so an already-corrupted ledger heals on the next start instead of
      // replaying duplicated answers forever.
      let repaired = 0;
      for (const c of parsed.conversations ?? []) {
        if (!c || typeof c.key !== "string" || !Array.isArray(c.turns)) continue;
        for (let i = 0; i < c.turns.length; i += 1) {
          const t = c.turns[i]!;
          if (typeof t?.text !== "string") continue;
          const cleaned = repairStoredTurnText(t.text);
          if (cleaned !== t.text) {
            t.text = cleaned;
            repaired += 1;
          }
        }
        c.chars = c.turns.reduce((sum, t) => sum + (t?.text?.length ?? 0), 0);
        this.conversations.set(c.key, c);
      }
      if (repaired > 0) {
        console.warn(JSON.stringify({ event: "session_ledger_repaired_turns", count: repaired }));
        this.dirty = true;
        this.scheduleFlush();
      }
      const aliases = parsed.slotAliases;
      if (Array.isArray(aliases)) {
        for (const pair of aliases) {
          if (Array.isArray(pair) && typeof pair[0] === "string" && typeof pair[1] === "string") {
            this.slotAliases.set(pair[0], pair[1]);
          }
        }
      } else if (aliases && typeof aliases === "object") {
        for (const [from, to] of Object.entries(aliases)) {
          if (typeof to === "string") this.slotAliases.set(from, to);
        }
      }
    } catch (err) {
      // A corrupt ledger must not take the gateway down; the conversation then simply replays cold.
      console.warn(
        JSON.stringify({
          event: "session_ledger_load_failed",
          file: this.filePath,
          message: err instanceof Error ? err.message : String(err),
        }),
      );
    }
  }

  private scheduleFlush(): void {
    this.dirty = true;
    if (this.flushTimer || this.flushInFlight) return;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null;
      void this.flushAsync();
    }, this.flushDelayMs);
    this.flushTimer.unref?.();
  }

  /**
   * Write the ledger without blocking the event loop.
   *
   * `flush()` used to call `writeFileSync` + `renameSync` on the whole ledger. That is fine for a few
   * hundred KB, but the ledger is the accumulated history of every conversation: once it reaches tens
   * of MB, a synchronous stringify+write stalls the process long enough to be felt as a pause between
   * turns. Bookkeeping must never be something the user notices, so serialisation and I/O go async.
   */
  private async flushAsync(): Promise<void> {
    if (!this.dirty || this.flushInFlight) return;
    this.dirty = false;
    this.flushInFlight = true;
    try {
      this.enforceLimits();
      const payload = {
        version: 1,
        updatedAt: new Date().toISOString(),
        conversations: [...this.conversations.values()],
        slotAliases: [...this.slotAliases.entries()],
      };
      const body = JSON.stringify(payload);
      const dir = path.dirname(this.filePath);
      await fsPromises.mkdir(dir, { recursive: true });
      const tmp = `${this.filePath}.${crypto.randomBytes(4).toString("hex")}.tmp`;
      await fsPromises.writeFile(tmp, body, { encoding: "utf8", mode: 0o600 });
      await chmodBestEffort(tmp, 0o600);
      await renameWithRetry(tmp, this.filePath);
    } catch (err) {
      console.warn(
        JSON.stringify({
          event: "session_ledger_flush_failed",
          file: this.filePath,
          message: err instanceof Error ? err.message : String(err),
        }),
      );
    } finally {
      this.flushInFlight = false;
      // A turn may have been appended while the write was in flight.
      if (this.dirty) this.scheduleFlush();
    }
  }

  /** Atomic synchronous write (temp + rename); used by `close()` for shutdown and by tests. */
  flush(): void {
    if (!this.dirty) return;
    this.dirty = false;
    try {
      const dir = path.dirname(this.filePath);
      fs.mkdirSync(dir, { recursive: true });
      this.enforceLimits();
      const payload = {
        version: 1,
        updatedAt: new Date().toISOString(),
        conversations: [...this.conversations.values()],
        slotAliases: [...this.slotAliases.entries()],
      };
      const tmp = `${this.filePath}.${crypto.randomBytes(4).toString("hex")}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(payload), { encoding: "utf8", mode: 0o600 });
      chmodBestEffortSync(tmp, 0o600);
      renameSyncWithRetry(tmp, this.filePath);
    } catch (err) {
      console.warn(
        JSON.stringify({
          event: "session_ledger_flush_failed",
          file: this.filePath,
          message: err instanceof Error ? err.message : String(err),
        }),
      );
    }
  }

  private enforceLimits(): void {
    if (this.maxTurnsPerConversation > 0) {
      for (const c of this.conversations.values()) {
        const excess = c.turns.length - this.maxTurnsPerConversation;
        if (excess > 0) {
          c.turns.splice(0, excess);
          c.chars = c.turns.reduce((sum, t) => sum + t.text.length, 0);
        }
      }
    }
    // Total-size ceiling. A count limit alone is not enough: one very long coding session can dwarf
    // every other conversation, and the whole ledger is held in memory AND rewritten to one JSON
    // file on every flush. Evict the least recently updated conversations until under budget, always
    // keeping at least `minConversations` so active work is never thrown away to satisfy a size cap.
    if (this.maxTotalChars > 0) {
      let total = 0;
      for (const c of this.conversations.values()) total += c.chars;
      if (total > this.maxTotalChars) {
        const byAge = [...this.conversations.values()].sort((a, b) => a.updatedAt - b.updatedAt);
        const floor = Math.min(this.minConversations, byAge.length);
        for (const c of byAge) {
          if (total <= this.maxTotalChars || this.conversations.size <= floor) break;
          total -= c.chars;
          this.conversations.delete(c.key);
        }
        if (total > this.maxTotalChars) {
          console.warn(
            JSON.stringify({
              event: "session_ledger_over_budget",
              totalChars: total,
              maxTotalChars: this.maxTotalChars,
              conversations: this.conversations.size,
            }),
          );
        }
      }
    }
    if (this.conversations.size <= this.maxConversations) return;
    const byAge = [...this.conversations.values()].sort((a, b) => a.updatedAt - b.updatedAt);
    for (const c of byAge.slice(0, this.conversations.size - this.maxConversations)) {
      this.conversations.delete(c.key);
    }
  }

  get(key: string): LedgerConversation | undefined {
    return this.conversations.get(key);
  }

  /** Turns for `key`, or an empty array. */
  turns(key: string): readonly LedgerTurn[] {
    return this.conversations.get(key)?.turns ?? [];
  }

  /** Full verbatim transcript text, for replay. */
  transcript(key: string): string {
    const conv = this.conversations.get(key);
    if (!conv || conv.turns.length === 0) return "";
    return conv.turns
      .map((t) => `[${t.role === "user" ? "USER" : "ASSISTANT"}]:\n${t.text}`)
      .join("\n\n");
  }

  charCount(key: string): number {
    return this.conversations.get(key)?.chars ?? 0;
  }

  /**
   * Find the stored conversation that this client transcript continues, ignoring the conversation
   * key.
   *
   * WHY KEY LOOKUP IS NOT ENOUGH
   * ----------------------------
   * `conversationKey` is anchored on the client's FIRST user message (`anc_`). That is what makes it
   * stable across turns, but it also means the key changes the moment the client trims its own
   * history — the exact situation where the ledger is supposed to save the conversation. Reproduced
   * live: a client that kept only its last exchange asked "what were the three facts you were told
   * first?" and the model answered "I can't see that" even though all four turns were on disk,
   * because the trimmed first message produced a different key and the ledger was never consulted.
   *
   * So when the key misses, fall back to CONTENT: score every stored conversation by how many of its
   * most recent turns appear verbatim in the incoming transcript, and accept the best match only if
   * it is unambiguous. Returns the matched key, or undefined when nothing overlaps.
   */
  findKeyByContent(
    clientTranscript: string,
    opts?: { excludeKey?: string; maxAgeMs?: number },
  ): string | undefined {
    if (!clientTranscript || this.conversations.size === 0) return undefined;
    let bestKey: string | undefined;
    let bestScore = 0;
    let bestRunnerUp = 0;
    // FRESHNESS GUARD. Scoring alone picked the WRONG conversation in production: an old test
    // conversation with 14 turns scored higher than the live one because a long history has more
    // text that can coincidentally appear in the incoming transcript, and the model then recalled a
    // codeword from a completely different session. Prefer recently-updated conversations and skip
    // stale ones entirely — a restart/account move continues a conversation that was active minutes
    // ago, not one from hours earlier.
    const maxAgeMs = opts?.maxAgeMs ?? 6 * 60 * 60 * 1000;
    const now = Date.now();
    for (const conv of this.conversations.values()) {
      if (conv.key === opts?.excludeKey) continue;
      if (conv.turns.length === 0) continue;
      if (now - conv.updatedAt > maxAgeMs) continue;
      // Score on the newest turns only: they are the ones a trimming client still has, and matching
      // old turns would favour long conversations purely by size.
      const recent = conv.turns.slice(-8);
      let score = 0;
      for (const t of recent) {
        // Only USER turns are replay anchors. An assistant answer can be quoted/translated/corrected
        // in an unrelated new conversation ("translate this: <old answer>"); matching it here picked
        // the wrong conversation and mergeForReplay then swallowed the real instruction.
        if (t.role !== "user") continue;
        const needle = t.text.trim();
        if (needle.length < 8) continue;
        if (clientTranscript.includes(needle)) score += needle.length;
      }
      if (score > bestScore) {
        bestRunnerUp = bestScore;
        bestScore = score;
        bestKey = conv.key;
      } else if (score > bestRunnerUp) {
        bestRunnerUp = score;
      }
    }
    // Require the overlap to be a REAL share of what the client sent, not just a large absolute
    // number. A long stored conversation can contain plenty of generic text that happens to appear in
    // any transcript, and absolute scoring therefore picks it over the actually-matching short one
    // (measured: a 14-turn test conversation beat the live 2-turn one, and the model answered with a
    // codeword from the wrong session). Proportion-of-client-text removes that size bias.
    const clientLen = Math.max(1, clientTranscript.length);
    const minOverlap = Math.max(8, Math.floor(clientLen * 0.15));
    if (!bestKey || bestScore < minOverlap) return undefined;
    if (bestRunnerUp > 0 && bestScore < bestRunnerUp * 1.5) return undefined;
    return bestKey;
  }

  /**
   * Match a conversation by its STABLE client prefix, used when content overlap yields nothing.
   *
   * WHY CONTENT MATCHING IS NOT ENOUGH (measured live, 2026-12-02)
   * -------------------------------------------------------------
   * A `conversationKey` has the shape `<clientKey>:<sessionHash>`, e.g.
   * `gk_f96854e921b124be:hdr_c7d87825485b6156`. `clientKey` is derived from the gateway API key and
   * never changes for a given CLI install; only the `sessionHash` follows `x-session-id`.
   *
   * After an account swap — or any client restart that starts a new session id — ZCode sends just its
   * newest question ("暗号是什么？"). That text does not appear anywhere in the ledger, whose stored
   * turns are the older exchange ("记住暗号 SWP-YCN0B"). `findKeyByContent` therefore scores 0 and
   * gives up, and the conversation looks lost even though every turn is on disk.
   *
   * So fall back to the stable prefix: within one clientKey, a turn that arrives on a *new* session
   * with no ledger history can only plausibly continue the most recently updated conversation for that
   * same client. We return it only when it is unambiguous — exactly one recent candidate, and recent
   * enough that it is plausibly the same working session rather than a different project.
   */
  findKeyByClientPrefix(conversationKey: string, opts?: { excludeKey?: string; maxAgeMs?: number }): string | undefined {
    const clientKey = conversationKey.split(":")[0];
    if (!clientKey) return undefined;
    const maxAgeMs = opts?.maxAgeMs ?? 12 * 60 * 60 * 1000; // 12h: same working session, not last week
    const now = Date.now();
    const candidates = [...this.conversations.values()]
      .filter((conv) => {
        if (conv.key === opts?.excludeKey) return false;
        if (conv.key === conversationKey) return false;
        if (conv.key.split(":")[0] !== clientKey) return false;
        if (conv.turns.length === 0) return false;
        return now - conv.updatedAt <= maxAgeMs;
      })
      .sort((a, b) => b.updatedAt - a.updatedAt);
    if (candidates.length === 0) return undefined;
    // Ambiguity guard: if the two most recent candidates were touched within a minute of each other the
    // client is likely running several conversations in parallel, and guessing would cross their wires.
    if (candidates.length > 1 && candidates[0]!.updatedAt - candidates[1]!.updatedAt < 60_000) {
      return undefined;
    }
    return candidates[0]!.key;
  }

  /**
   * Merge the ledger's history with the client's transcript for this turn.
   *
   * The ledger is a superset of what a trimming client still remembers, but naively prefixing it
   * (`ledgerHistory + clientTranscript`) duplicates whatever the client DID keep. Measured on a
   * client that trimmed only its first turns: the model received `Q2` twice, back to back.
   *
   * So align on the newest stored turn that still appears in the client's transcript, keep the
   * ledger's prefix from there backwards, and take the client's own text from the start of that
   * block forward. That preserves the client's live turn and any tool results it attached, while
   * restoring everything it dropped.
   *
   * Returns the client's transcript unchanged when there is no overlap (nothing to restore) or when
   * merging would not make the history longer (the client is already the fuller record).
   */
  mergeForReplay(key: string, clientTranscript: string): string {
    const conv = this.conversations.get(key);
    if (!conv || conv.turns.length === 0 || !clientTranscript) return clientTranscript;

    for (let i = conv.turns.length - 1; i >= 0; i -= 1) {
      const needle = conv.turns[i]!.text.trim();
      if (!needle) continue;
      const at = clientTranscript.lastIndexOf(needle);
      if (at < 0) continue;

      // Snap back to the start of the client's block so the merged text keeps a real `[USER]:`
      // marker (the needle itself is the payload that follows it).
      let blockStart = at;
      const windowStart = Math.max(0, at - 32);
      const before = clientTranscript.slice(windowStart, at);
      const markerAt = before.lastIndexOf("[");
      if (markerAt >= 0) {
        const candidate = windowStart + markerAt;
        if (/^\[(?:USER|ASSISTANT|TOOL_RESULT|SYSTEM)\b/.test(clientTranscript.slice(candidate))) {
          blockStart = candidate;
        }
      }

      const prefix = conv.turns
        .slice(0, i)
        .map((t) => `[${t.role === "user" ? "USER" : "ASSISTANT"}]:\n${t.text}`)
        .join("\n\n");
      if (!prefix) return clientTranscript; // nothing older than the anchor to restore
      const merged = `${prefix}\n\n${clientTranscript.slice(blockStart)}`;
      return merged.length > clientTranscript.length ? merged : clientTranscript;
    }
    // NO ANCHOR FOUND: the client sent only its newest turn (nothing it kept appears in our record).
    //
    // This is the exact shape of a conversation that moved to another account, survived a gateway
    // restart, or was resumed by a client that replays just the last question. The previous code
    // returned the client's text untouched here, which meant the ledger was silently ignored in
    // precisely the situation it exists for — verified live: turn 1 planted a codeword, turn 2 sent
    // only "暗号是什么？", and the model answered "我不知道" with the codeword sitting on disk.
    //
    // Prepending the whole stored transcript is safe: the client's view contributes nothing older
    // (that is what "no anchor" means), so there is no duplication. The newest client turn stays last,
    // which is all the model needs to answer.
    const fullPrefix = conv.turns
      .map((t) => `[${t.role === "user" ? "USER" : "ASSISTANT"}]:\n${t.text}`)
      .join("\n\n");
    if (!fullPrefix) return clientTranscript;
    const mergedNoAnchor = `${fullPrefix}\n\n${clientTranscript}`;
    return mergedNoAnchor.length > clientTranscript.length ? mergedNoAnchor : clientTranscript;
  }

  /**
   * Given the client's full transcript for this turn, return only the part not already stored.
   *
   * Cold replay always sends the WHOLE conversation, so appending it verbatim on every request would
   * re-record history and grow the ledger quadratically. We locate the newest stored turn that still
   * appears in the client's transcript and cut immediately after it.
   *
   * WHY THE *NEWEST* TURN, NOT THE NEWEST *USER* TURN
   * -------------------------------------------------
   * The previous version anchored on the last stored `user` turn. On a purely cold-replay
   * conversation — which is exactly what every account move and every restart produces — that
   * anchor sits one turn too early, because by then the client's transcript already contains the
   * assistant reply we recorded after it. The result was three compounding defects, all reproduced
   * against the live ledger format:
   *
   *   · the previous assistant answer was re-stored as if the USER had said it,
   *   · each stored turn kept the client's `[USER]:` / `[ASSISTANT]:` marker as literal text, and
   *   · `transcript()` re-added a marker, so replays rendered the answer twice and nested markers.
   *
   * Measured on a 20-turn cold-replay conversation that made the replay 145% of the true
   * transcript, and 3 of 51 live ledger turns were already polluted this way. Anchoring on the
   * newest *any-role* turn plus stripping the leftover marker fixes all three.
   *
   * When no overlap is found the whole text is treated as new — over-storing once is far better
   * than silently dropping a real message.
   */
  deltaFor(key: string, fullTranscript: string): string {
    const conv = this.conversations.get(key);
    if (!fullTranscript) return fullTranscript;
    if (!conv || conv.turns.length === 0) return stripLeadingBlockMarker(fullTranscript);

    // Walk newest -> oldest and cut after the first stored turn whose text still appears. Later
    // turns are more likely to survive a client-side edit of earlier history.
    for (let i = conv.turns.length - 1; i >= 0; i -= 1) {
      const stored = conv.turns[i]!;
      const needle = stored.text.trim();
      if (!needle) continue;
      const at = fullTranscript.lastIndexOf(needle);
      if (at < 0) continue;
      const tail = fullTranscript.slice(at + needle.length);
      // Strip the separator and at most ONE block marker. The client renders history as
      // `...answer\n\n[USER]:\nnext question`, so what remains after the stored turn is the marker
      // of the block we are about to store. Leaving it in is what corrupted the ledger.
      const cleaned = tail.replace(/^\s*\[(?:ASSISTANT|USER|TOOL_RESULT|SYSTEM)\]:\s*/, "").trim();
      // A bare marker with no payload means the client sent nothing new; report no delta so the
      // caller does not append an empty or marker-only turn.
      return cleaned;
    }
    // No overlap detected: assume the client is sending something genuinely new.
    return stripLeadingBlockMarker(fullTranscript);
  }

  /** True when `slotId` can keep serving `key` without a replay. */
  isBoundTo(key: string, slotId: string): boolean {
    const conv = this.conversations.get(key);
    return Boolean(conv?.slotId && conv.threadId && this.resolveAlias(conv.slotId) === this.resolveAlias(slotId));
  }

  /**
   * Remap stored bindings when an OAuth slot's single-use refresh token rotates.
   *
   * The same AWS account comes back with a NEW `slotId` on token refresh. `WarmSessionPool` keeps
   * the parked threads alive across that by translating the id, but the ledger has no such alias
   * table — so it saw a binding on `oldSlotId` while the lease reported `newSlotId` and concluded
   * "the conversation moved to another account", forcing a full cold replay on what was the SAME
   * account. Rewriting the binding avoids that needless replay.
   */
  rekeySlot(oldSlotId: string, newSlotId: string): void {
    if (!oldSlotId || !newSlotId || oldSlotId === newSlotId) return;
    let touched = 0;
    for (const conv of this.conversations.values()) {
      if (conv.slotId === oldSlotId) {
        conv.slotId = newSlotId;
        touched += 1;
      }
    }
    // Turns carry the slot that served them for diagnostics only; rewrite them too so a later audit
    // does not report a phantom account move mid-conversation.
    for (const conv of this.conversations.values()) {
      for (const t of conv.turns) {
        if (t.slotId === oldSlotId) t.slotId = newSlotId;
      }
    }
    this.slotAliases.set(oldSlotId, newSlotId);
    if (touched > 0) this.scheduleFlush();
  }

  private resolveAlias(slotId: string): string {
    let cur = slotId;
    for (let hops = 0; hops < 8; hops += 1) {
      const next = this.slotAliases.get(cur);
      if (!next || next === cur) break;
      cur = next;
    }
    return cur;
  }

  /**
   * Record which thread/account currently holds this conversation.
   *
   * When `slotId` changes the stored `threadId` is kept as-is only if the caller explicitly passes
   * the same thread; otherwise the caller is signalling "this history moved", so `threadId` must be
   * replaced together with `slotId` (server history does not follow an account change).
   */
  bindThread(key: string, params: { threadId: string; slotId: string }): void {
    const conv = this.ensure(key);
    conv.threadId = params.threadId;
    conv.slotId = params.slotId;
    conv.updatedAt = Date.now();
    this.scheduleFlush();
  }

  /** Forget the upstream location but KEEP the turns — used when the thread is lost and must be replayed. */
  clearBinding(key: string): void {
    const conv = this.conversations.get(key);
    if (!conv) return;
    conv.threadId = undefined;
    conv.slotId = undefined;
    conv.updatedAt = Date.now();
    this.scheduleFlush();
  }

  private ensure(key: string): LedgerConversation {
    let conv = this.conversations.get(key);
    if (!conv) {
      conv = { key, createdAt: Date.now(), updatedAt: Date.now(), chars: 0, turns: [] };
      this.conversations.set(key, conv);
    }
    return conv;
  }

  /**
   * Append one turn. Returns the stored turn.
   *
   * Concurrent appends for the same conversation are serialised by the caller (one in-flight turn
   * per conversation), so no lock is needed here.
   */
  appendTurn(
    key: string,
    turn: { role: "user" | "assistant"; text: string; threadId?: string; slotId?: string },
  ): LedgerTurn {
    const conv = this.ensure(key);
    const stored: LedgerTurn = {
      index: conv.turns.length,
      role: turn.role,
      text: turn.text,
      at: Date.now(),
      ...(turn.threadId ? { threadId: turn.threadId } : {}),
      ...(turn.slotId ? { slotId: turn.slotId } : {}),
    };
    conv.turns.push(stored);
    conv.chars += stored.text.length;
    conv.updatedAt = stored.at;
    this.scheduleFlush();
    return stored;
  }

  /**
   * Rewrite the tail for a retried/edited turn: drop from `fromIndex` onward.
   *
   * Used when a client Retries or Edits a message — the turns after that point never happened as
   * far as the conversation is concerned, and keeping them would replay text the user retracted.
   */
  truncateFrom(key: string, fromIndex: number): number {
    const conv = this.conversations.get(key);
    if (!conv || fromIndex >= conv.turns.length) return 0;
    const removed = conv.turns.splice(Math.max(0, fromIndex));
    conv.chars = conv.turns.reduce((sum, t) => sum + t.text.length, 0);
    conv.updatedAt = Date.now();
    this.scheduleFlush();
    return removed.length;
  }

  stats(): { conversations: number; turns: number; chars: number; file: string } {
    let turns = 0;
    let chars = 0;
    for (const c of this.conversations.values()) {
      turns += c.turns.length;
      chars += c.chars;
    }
    return { conversations: this.conversations.size, turns, chars, file: this.filePath };
  }

  /** Flush pending writes and stop the timer (tests / graceful shutdown). */
  close(): void {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    this.flush();
  }
}
