/**
 * Generic retry skeleton shared by network retry paths.
 *
 * Behavioural contract (mirrors the classic `for (attempt...) { try ... catch ... }` loop):
 *   - `attempts` total attempts; `operation` is called with a 0-based `attempt` index.
 *   - A thrown error is retried only when `shouldRetry(err, attempt)` returns true AND there are
 *     attempts left; any other error (or the last attempt) is rethrown unchanged.
 *   - Between attempts, wait `delayFor(attempt)` ms. A non-positive delay yields no wait at all,
 *     matching `if (delay > 0) await new Promise(r => setTimeout(r, delay))`.
 *   - Abort is decided by `shouldRetry` (callers check `signal.aborted` there), exactly as the old
 *     loops checked `signal?.aborted` inside `catch`. The between-attempt sleep deliberately does
 *     NOT wake early on abort, so the backoff curve stays byte-for-byte identical to the old loops.
 *   - `lastErr` is thrown after the loop as a safety net (unreachable when `attempts >= 1`).
 */

export interface WithRetryOptions<T> {
  /** Total number of attempts (>= 1 expected). */
  attempts: number;
  /** Delay in ms before the next attempt, given the 0-based index of the just-failed attempt. */
  delayFor: (attempt: number) => number;
  /** Whether the just-failed attempt may be retried. */
  shouldRetry: (err: unknown, attempt: number) => boolean;
  /** Present for symmetry with the callers; abort is handled in `shouldRetry`, not here. */
  signal?: AbortSignal;
  /** The operation to run; receives the 0-based attempt index. */
  operation: (attempt: number) => Promise<T>;
}

/**
 * Wait `ms` before the next attempt. `signal` is accepted so callers can pass it through, but the
 * wait is intentionally NOT shortened on abort — this preserves the original retry backoff timing.
 */
export function sleepWithAbort(ms: number, _signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function withRetry<T>(opts: WithRetryOptions<T>): Promise<T> {
  const { attempts, delayFor, shouldRetry, operation } = opts;
  let lastErr: unknown;
  for (let attempt = 0; attempt < attempts; attempt++) {
    try {
      return await operation(attempt);
    } catch (err) {
      lastErr = err;
      if (attempt >= attempts - 1 || !shouldRetry(err, attempt)) {
        throw err;
      }
      const delay = delayFor(attempt);
      if (delay > 0) {
        await sleepWithAbort(delay, opts.signal);
      }
    }
  }
  throw lastErr;
}
