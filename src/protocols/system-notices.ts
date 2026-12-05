/**
 * Shared handling of the `role: "system"` runtime notices a client appends mid-conversation
 * (Anthropic Messages, OpenAI Chat Completions and OpenAI Responses all carry them the same way).
 *
 * Clients such as ZCode append a notice on every turn. Over a long session the earlier ones pile up
 * (measured on a 180-turn coding session: 45KB of them against 8KB of actual instructions), and they
 * contradict each other — a hundred stale token budgets, eighteen working directories of which one is
 * current, every background `task-notification` already acted on. The model is asked to treat the
 * system prompt as authoritative, so a cold replay must carry each fact once, as of now.
 */

/**
 * Families of `role: "system"` runtime notices that restate a volatile fact on every turn, so only
 * the newest one still describes the present. A notice belongs to a family when its first line
 * matches; the rest of the notice is that turn's value of the fact (the budget, the new directory,
 * the to-do list as it stood then) and is what makes older copies stale.
 */
export const VOLATILE_SYSTEM_NOTICE_FAMILIES: ReadonlyArray<readonly [string, RegExp]> = [
  ["token_budget", /^\s*<total_tokens>\s*[\d,.\s]*[kKmM]?\s*tokens?\s+left\s*<\/total_tokens>\s*(?:\n|$)/],
  ["environment_update", /^\s*# Environment update\b/],
  ["todo_reminder", /^\s*The TodoWrite tool hasn't been used recently\b/],
];

/**
 * One-shot event notices: a sub-agent finished, a background task completed, a shell exited. Each
 * reports something that happened on the turn it arrived, so — unlike a standing instruction such as
 * a plan change or a new rule — it does not stay in force, and a cold replay must not restate it once
 * a later round of notices exists. Matched envelopes: `<task-notification>` / `<task_result>`, the
 * `[SYSTEM NOTIFICATION - NOT USER INPUT]` preamble, and the untagged "Background task … completed"
 * phrasing. Anything else is treated as an instruction and kept however old it is.
 */
const BACKGROUND_EVENT_NOTICE =
  /^\s*(?:\[SYSTEM NOTIFICATION\b|<task[_-](?:notification|result)\b|\bbackground(?:ed)?\s+(?:task|job|command|process|shell|run)\b[^\n]*\b(?:completed|finished|succeeded|failed|exited)\b)/i;

export interface SystemNoticeEntry {
  text: string;
  /** Position of the notice in the request; among identical copies the last one wins. */
  index: number;
  /** The notice arrived after the last user/assistant message, i.e. it belongs to the current turn. */
  isPerTurn: boolean;
  /**
   * Index of the last user/assistant/tool message before the notice (`-1` before the conversation
   * started): every notice a client appends in one turn shares it. A one-shot event notice from an
   * earlier round has already been acted on, so only the newest round is kept. Omitted by callers
   * that only have raw text, in which case nothing is dropped for its age.
   */
  round?: number;
}

function familyOf(text: string): string | undefined {
  return VOLATILE_SYSTEM_NOTICE_FAMILIES.find(([, re]) => re.test(text))?.[0];
}

/** Whether the notice reports a one-shot event (`task-notification`, background completion). */
export function isBackgroundEventNotice(text: string): boolean {
  return BACKGROUND_EVENT_NOTICE.test(text);
}

/**
 * Splits the `role: "system"` notices a client sent in the middle of a conversation into the ones a
 * cold replay should keep and the ones a later message has superseded.
 *
 * A notice is superseded when either
 * - a later notice of its volatile family restates the same fact (newest budget / directory / todo list),
 * - a later message repeats its text verbatim,
 * - it is a one-shot event notice (`task-notification`, background completion) sent in an earlier
 *   round than the newest notice: the client re-sends its whole history every turn, the assistant
 *   turns after the event already reacted to it, and only the newest round still needs stating.
 *
 * Kept unconditionally: the current turn's notices (`isPerTurn`), every notice that is not an event
 * (a plan change or a new rule stays in force however old it is), and the newest copy of each volatile
 * family — even from an earlier turn, since it is the only statement of that fact.
 */
export function splitSupersededSystemNotices<T extends SystemNoticeEntry>(
  notices: readonly T[],
): { kept: T[]; superseded: T[] } {
  // For every notice, the index of the newest later message that says the same thing: either the
  // last verbatim copy of its text, or the last notice of its volatile family.
  const lastOfText = new Map<string, number>();
  const lastOfFamily = new Map<string, number>();
  let newestRound = Number.NEGATIVE_INFINITY;
  for (const n of notices) {
    lastOfText.set(n.text.trim(), n.index);
    const family = familyOf(n.text);
    if (family) lastOfFamily.set(family, n.index);
    if (typeof n.round === "number" && n.round > newestRound) newestRound = n.round;
  }
  const kept: T[] = [];
  const superseded: T[] = [];
  for (const n of notices) {
    const family = familyOf(n.text);
    const staleEvent = !family && typeof n.round === "number" && n.round < newestRound && isBackgroundEventNotice(n.text);
    const replacedBy =
      family && (lastOfFamily.get(family) ?? n.index) > n.index
        ? "a newer notice of the same kind"
        : (lastOfText.get(n.text.trim()) ?? n.index) > n.index
          ? "a later identical copy"
          : staleEvent
            ? "an event a later round already handled"
            : undefined;
    // A notice of the current turn is current by definition, whatever earlier turns sent.
    if (replacedBy && !n.isPerTurn) superseded.push(n);
    else kept.push(n);
  }
  return { kept, superseded };
}
