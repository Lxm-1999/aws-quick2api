import {
  isDisowningToolResult,
  isLikelySoftRefusal,
  isPseudo200ContentFilterPrefix,
  isPseudo200ContentFilterText,
  isPseudo200UsageLimitPrefix,
  isPseudo200UsageLimitText,
  stripEnvironmentDeflectionSentences,
} from "./upstream-errors.js";

/**
 * Aggregated refusal-recovery decision. Each field is a pure, independently evaluable signal;
 * no orchestration (re-send / switch model / scrub) lives here — consumers keep that logic.
 */
export interface RecoveryDecision {
  softRefusal: boolean;
  disownsToolResult: boolean;
  pseudo200: boolean;
  environmentDeflection: boolean;
}

export interface ClassifyRecoveryOptions {
  firstPersonRequired?: boolean;
}

/**
 * Single aggregated view of the refusal predicates already exported by `upstream-errors.ts`.
 *
 * Behavior-preserving: every field is derived only from existing exported predicates, so adding
 * this entry changes nothing for current consumers (none of them call it yet).
 *
 * Notes:
 *  - `disownsToolResult`: driven by the read-only `isDisowningToolResult` predicate, which shares the
 *    scrubber's sentence-level DISOWN patterns but does not infer from the scrubber's `removed` count.
 *    The old `removed && !softRefusal` heuristic misclassified a legitimate long answer that merely
 *    contained a cloud-deflection sentence; matching the disown patterns directly avoids that.
 *  - `opts.firstPersonRequired`: the only exported refusal detector (`isLikelySoftRefusal`) already
 *    bakes the first-person requirement into its patterns, and no looser exported predicate exists.
 *    The option is accepted for future callers and intentionally does not alter any result today.
 */
export function classifyRecovery(text: string, opts: ClassifyRecoveryOptions = {}): RecoveryDecision {
  void opts;
  const softRefusal = isLikelySoftRefusal(text);
  const environmentDeflection = stripEnvironmentDeflectionSentences(text).removed > 0;
  const disownsToolResult = isDisowningToolResult(text);
  const pseudo200 =
    isPseudo200UsageLimitText(text) ||
    isPseudo200UsageLimitPrefix(text) ||
    isPseudo200ContentFilterText(text) ||
    isPseudo200ContentFilterPrefix(text);
  return { softRefusal, disownsToolResult, pseudo200, environmentDeflection };
}
