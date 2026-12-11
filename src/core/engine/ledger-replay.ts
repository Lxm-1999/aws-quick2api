import type { SessionLedger } from "../session-ledger.js";
import type { ParsedProtocolTurn } from "../types.js";

const LEADING_BLOCK_MARKER = /^\s*\[(?:USER|ASSISTANT|SYSTEM|CONTINUE_ASSISTANT_PREFILL)\]:|^\s*\[TOOL_RESULT\b[^\]]*\]:/;

/**
 * A client that sends a single user message gets a BARE `fullTranscriptText` (no `[USER]:` marker,
 * see `openai-chat.ts`). `mergeForReplay`'s no-anchor branch prepends the stored history verbatim,
 * so without a marker the live question would read as a continuation of the last stored ASSISTANT
 * turn. Add the marker only for the merge input; an unmerged transcript is left untouched.
 */
function withLeadingUserMarker(text: string): string {
  return LEADING_BLOCK_MARKER.test(text) ? text : `[USER]:\n${text}`;
}

/**
 * The ledger's key must survive a gateway restart, and `turn.conversationKey` does not: `server.ts`
 * prefixes it with `ip_<hmac>`, where the HMAC secret is `crypto.randomBytes(32)` per process. After a
 * restart the same client, on the same IP, hashes to a different tag — so the conversation written
 * before the restart is unreachable even though it is still on disk. (Measured: plant a fact, restart,
 * ask again → the model has no memory of it, while `ledger.get()` on the old key still returns the
 * turns.)
 *
 * Drop only the `ip_` segment. The client-key id and the session hash are both stable, and keeping the
 * client-key segment preserves tenant isolation; the IP tag was never meant to outlive a process — it
 * partitions in-memory pools, not persisted state.
 */
export function ledgerKeyFor(turn: Pick<ParsedProtocolTurn, "conversationKey">): string | undefined {
  const key = turn.conversationKey;
  if (!key) return undefined;
  if (!key.includes(":ip_")) return key;
  const kept = key.split(":").filter((part) => !part.startsWith("ip_"));
  return kept.length > 0 ? kept.join(":") : key;
}

/**
 * Pre-lease ledger replay: restore the history a client did not send.
 *
 * Measured live with `INCOGNITO=true`: turn 1 planted a fact, turn 2 on the same `x-session-id` sent
 * only "What is my project path?" and the model answered it had none. The single message is classified
 * as the incremental line, so the merge must NOT be gated on `incrementalUserText === undefined` alone;
 * `clientLooksTrimmed` (ledger holds more than the client sent) re-enters it. `mergeForReplay` returns
 * its input unchanged when there is nothing older to restore, so a full-history client is unaffected.
 */
export function applyLedgerReplayBeforeLease(ledger: SessionLedger | undefined, turn: ParsedProtocolTurn): void {
  // Snapshot BEFORE any merge or compaction; the ledger records from this copy only.
  if (turn.originalTranscriptText === undefined) {
    turn.originalTranscriptText = turn.fullTranscriptText;
  }
  const key = ledgerKeyFor(turn);
  if (!ledger || !key || turn.sideCall) return;
  if (ledger.turns(key).length === 0) return;
  const clientText = turn.fullTranscriptText || "";
  if (!clientText.trim()) return;
  const clientLooksTrimmed = ledger.charCount(key) > clientText.length;
  if (turn.incrementalUserText !== undefined && !clientLooksTrimmed) return;

  const mergeInput = withLeadingUserMarker(clientText);
  const merged = ledger.mergeForReplay(key, mergeInput);
  if (merged.length <= mergeInput.length) return;
  console.warn(
    JSON.stringify({
      event: "session_ledger_replay_used",
      phase: "pre_lease",
      conversationKey: key.slice(0, 16),
      ledgerChars: merged.length,
      clientChars: clientText.length,
    }),
  );
  turn.fullTranscriptText = merged;
  // Remember exactly what the merge injected. `recordLedgerTurn` subtracts it, so the ledger never
  // re-stores history it just replayed — and, because the merge runs once before the lease while the
  // gateway tool loop re-enters the engine per round, the subtraction also keeps later rounds honest.
  turn.ledgerReplayInjected = merged.slice(0, merged.length - mergeInput.length);
}

/**
 * Record one completed turn: the user's new input (delta of the client's ORIGINAL transcript against
 * what is already stored) followed by the assistant reply. Called only after the upstream stream ended
 * normally, so a failed failover attempt never reaches the ledger. Bookkeeping never breaks a turn.
 */
export function recordLedgerTurn(
  ledger: SessionLedger,
  key: string,
  turn: ParsedProtocolTurn,
  assistantText: string,
): void {
  try {
    // Start from the CURRENT transcript, not `originalTranscriptText`: the gateway tool loop re-enters
    // the engine once per round and rebuilds `fullTranscriptText` with that round's tool feedback, while
    // `originalTranscriptText` stays frozen at round 0. Using the frozen copy made every round compute
    // the same delta and append it again — measured on a live ledger: 277 back-to-back `assistant`
    // turns and 22 back-to-back `user` turns. `deltaFor` walks back to the newest stored turn, so the
    // current transcript yields only what this round actually added.
    //
    // Any prefix the replay injected is removed first, so replayed history is never re-stored.
    const current = turn.fullTranscriptText ?? "";
    const injected = turn.ledgerReplayInjected ?? "";
    // Prefer the current transcript. Only fall back to the round-0 snapshot when the current one is
    // empty, which cannot happen for a real turn but keeps this total.
    const source = injected && current.startsWith(injected) ? current.slice(injected.length) : (current || turn.originalTranscriptText || "");
    const userDelta = ledger.deltaFor(key, source).trim();
    const reply = assistantText.trim();
    // Concurrent requests on one session (a client fans out helper calls, or two tabs share a session
    // id) each compute the same delta from the same stored state, and all of them append it. Skip a
    // delta the ledger already holds as its newest user turn: appending it again is what produced
    // back-to-back `user` turns with byte-identical text in a live ledger.
    const turns = ledger.turns(key);
    const last = turns[turns.length - 1];
    const newestUserTurn = [...turns].reverse().find((t) => t.role === "user");
    // A repeat is either the same delta again, or no delta at all because the client resent the exact
    // transcript it already had (that is what `deltaFor` returns for an unchanged transcript).
    const deltaAlreadyStored = Boolean(userDelta) && newestUserTurn?.text.trim() === userDelta;
    const noNewUserText = !userDelta;
    // Record the reply only alongside a new user turn. A round that adds no user text is the tail of a
    // reply already stored (the tool loop re-enters the engine with the same transcript), and appending
    // it again is exactly how `assistant` turns ended up back-to-back — measured live: 277 such pairs.
    if (userDelta && !deltaAlreadyStored) {
      ledger.appendTurn(key, { role: "user", text: userDelta });
      if (reply) ledger.appendTurn(key, { role: "assistant", text: reply });
    } else if ((deltaAlreadyStored || noNewUserText) && turns.length > 0) {
      // The same user text arrived again. Two very different things look like this: a duplicate of the
      // turn already stored (nothing to do), and a genuine re-ask after the client retried — where the
      // new answer supersedes the old one. Keep the newest answer for that user turn, replacing rather
      // than appending, so the transcript still holds one user turn and one reply.
      if (reply && last?.role === "assistant" && last.text.trim() !== reply) {
        ledger.truncateFrom(key, turns.length - 1);
        ledger.appendTurn(key, { role: "assistant", text: reply });
      }
    } else if (!userDelta && reply && turns.length === 0) {
      // First-ever turn with no user text to store (e.g. an assistant prefill): keep the reply.
      ledger.appendTurn(key, { role: "assistant", text: reply });
    }
  } catch (err) {
    console.warn(
      JSON.stringify({
        event: "session_ledger_record_failed",
        message: err instanceof Error ? err.message : String(err),
      }),
    );
  }
}
