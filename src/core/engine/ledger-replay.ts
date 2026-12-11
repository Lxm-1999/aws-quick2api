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
    const source = turn.originalTranscriptText ?? turn.fullTranscriptText ?? "";
    const userDelta = ledger.deltaFor(key, source).trim();
    const reply = assistantText.trim();
    if (userDelta) ledger.appendTurn(key, { role: "user", text: userDelta });
    if (reply) ledger.appendTurn(key, { role: "assistant", text: reply });
  } catch (err) {
    console.warn(
      JSON.stringify({
        event: "session_ledger_record_failed",
        message: err instanceof Error ? err.message : String(err),
      }),
    );
  }
}
