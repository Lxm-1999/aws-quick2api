import { renameSync } from "node:fs";
import { rename } from "node:fs/promises";

/**
 * Windows briefly locks a rename target while antivirus / the search indexer / another handle has it open,
 * surfacing as EPERM / EBUSY / EACCES. POSIX never needs this, so the first attempt always runs untouched
 * and only these transient codes are retried with a short bounded backoff.
 */
const TRANSIENT_RENAME_CODES: ReadonlySet<string> = new Set(["EPERM", "EBUSY", "EACCES"]);
export const RENAME_RETRY_DELAYS_MS: readonly number[] = [10, 25, 50, 100, 200];

function isTransientRenameError(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  return typeof code === "string" && TRANSIENT_RENAME_CODES.has(code);
}

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function sleepAsync(ms: number): Promise<void> {
  return new Promise<void>((resolve) => setTimeout(resolve, ms));
}

/** `renameFn` / `sleepFn` are injectable so tests can simulate transient Windows locks without real ones. */
export function renameSyncWithRetry(
  from: string,
  to: string,
  renameFn: (from: string, to: string) => void = renameSync,
  sleepFn: (ms: number) => void = sleepSync,
): void {
  for (let attempt = 0; ; attempt += 1) {
    try {
      renameFn(from, to);
      return;
    } catch (err) {
      const delay = RENAME_RETRY_DELAYS_MS[attempt];
      if (delay === undefined || !isTransientRenameError(err)) throw err;
      sleepFn(delay);
    }
  }
}

export async function renameWithRetry(
  from: string,
  to: string,
  renameFn: (from: string, to: string) => Promise<void> = rename,
  sleepFn: (ms: number) => Promise<void> = sleepAsync,
): Promise<void> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      await renameFn(from, to);
      return;
    } catch (err) {
      const delay = RENAME_RETRY_DELAYS_MS[attempt];
      if (delay === undefined || !isTransientRenameError(err)) throw err;
      await sleepFn(delay);
    }
  }
}
