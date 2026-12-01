import { chmodSync, renameSync } from "node:fs";
import { chmod, rename } from "node:fs/promises";

/**
 * Windows briefly locks a rename target while antivirus / the search indexer / another handle has it open,
 * surfacing as EPERM / EBUSY / EACCES. POSIX never needs this, so the first attempt always runs untouched
 * and only these transient codes are retried with a short bounded backoff.
 *
 * A target that carries the Windows read-only attribute (chmod 444) fails the same way but never recovers by
 * waiting. Once the bounded retries are spent on EPERM / EACCES, the read-only bit of the target is cleared
 * (best effort) and the rename is attempted one last time; if clearing fails the original error is rethrown.
 */
const TRANSIENT_RENAME_CODES: ReadonlySet<string> = new Set(["EPERM", "EBUSY", "EACCES"]);
const READONLY_TARGET_CODES: ReadonlySet<string> = new Set(["EPERM", "EACCES"]);
export const RENAME_RETRY_DELAYS_MS: readonly number[] = [10, 25, 50, 100, 200];

function isTransientRenameError(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  return typeof code === "string" && TRANSIENT_RENAME_CODES.has(code);
}

function isReadonlyTargetError(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  return typeof code === "string" && READONLY_TARGET_CODES.has(code);
}

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function sleepAsync(ms: number): Promise<void> {
  return new Promise<void>((resolve) => setTimeout(resolve, ms));
}

/** Returns true when the target's write permission was (re)applied; false when it is missing or unsupported. */
function makeTargetWritableSync(target: string): boolean {
  try {
    chmodSync(target, 0o666);
    return true;
  } catch {
    return false;
  }
}

async function makeTargetWritable(target: string): Promise<boolean> {
  try {
    await chmod(target, 0o666);
    return true;
  } catch {
    return false;
  }
}

/** `renameFn` / `sleepFn` / `makeWritableFn` are injectable so tests can simulate Windows locks and read-only targets. */
export function renameSyncWithRetry(
  from: string,
  to: string,
  renameFn: (from: string, to: string) => void = renameSync,
  sleepFn: (ms: number) => void = sleepSync,
  makeWritableFn: (target: string) => boolean = makeTargetWritableSync,
): void {
  for (let attempt = 0; ; attempt += 1) {
    try {
      renameFn(from, to);
      return;
    } catch (err) {
      if (!isTransientRenameError(err)) throw err;
      const delay = RENAME_RETRY_DELAYS_MS[attempt];
      if (delay === undefined) {
        if (!isReadonlyTargetError(err) || !makeWritableFn(to)) throw err;
        renameFn(from, to);
        return;
      }
      sleepFn(delay);
    }
  }
}

export async function renameWithRetry(
  from: string,
  to: string,
  renameFn: (from: string, to: string) => Promise<void> = rename,
  sleepFn: (ms: number) => Promise<void> = sleepAsync,
  makeWritableFn: (target: string) => Promise<boolean> = makeTargetWritable,
): Promise<void> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      await renameFn(from, to);
      return;
    } catch (err) {
      if (!isTransientRenameError(err)) throw err;
      const delay = RENAME_RETRY_DELAYS_MS[attempt];
      if (delay === undefined) {
        if (!isReadonlyTargetError(err) || !(await makeWritableFn(to))) throw err;
        await renameFn(from, to);
        return;
      }
      await sleepFn(delay);
    }
  }
}
