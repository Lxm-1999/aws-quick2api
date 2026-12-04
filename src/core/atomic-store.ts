/**
 * Stateless atomic-write building blocks shared by on-disk stores.
 *
 * Each write goes through the same three steps every store used to hand-roll:
 *   1. mkdir the parent (recursive, 0o700 by default)
 *   2. write a fresh `.${pid}.${seq}.tmp` file (mode 0o600) and tighten its mode best-effort
 *   3. renameWithRetry the tmp onto the final path (cross-platform + Windows lock/readonly backoff)
 *
 * The helpers hold no per-store state -- only a module-level tmp-name sequence -- so callers keep
 * full control of their own dirty flags, write chains and error handling.
 */
import { mkdirSync, unlinkSync, writeFileSync } from "node:fs";
import { mkdir, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { chmodBestEffort, chmodBestEffortSync } from "./fs-chmod.js";
import { renameSyncWithRetry, renameWithRetry } from "./fs-rename.js";

const FILE_MODE = 0o600;
const DEFAULT_DIR_MODE = 0o700;

let tmpSeq = 0;
function tmpPathFor(filePath: string): string {
  return `${filePath}.${process.pid}.${++tmpSeq}.tmp`;
}

async function unlinkQuiet(tmp: string): Promise<void> {
  try {
    await unlink(tmp);
  } catch {
    // The tmp may never have been created; cleanup is best-effort.
  }
}

function unlinkQuietSync(tmp: string): void {
  try {
    unlinkSync(tmp);
  } catch {
    // The tmp may never have been created; cleanup is best-effort.
  }
}

export interface AtomicWriteOptions {
  /**
   * Directory creation mode. Defaults to 0o700. Pass 0o777 to reproduce a bare
   * `mkdir(..., { recursive: true })` (Node's default mode, still filtered by umask).
   */
  dirMode?: number;
  /**
   * Called after the tmp is written but before it is renamed. Returning `false` aborts the write:
   * the tmp is removed and the promise resolves normally (no error). Used by stores that need an
   * epoch/version guard so a stale async write cannot overwrite a newer shutdown-time write.
   */
  beforeRename?: () => boolean | Promise<boolean>;
}

async function writeAtomicText(filePath: string, content: string, opts?: AtomicWriteOptions): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true, mode: opts?.dirMode ?? DEFAULT_DIR_MODE });
  const tmp = tmpPathFor(filePath);
  try {
    await writeFile(tmp, content, { mode: FILE_MODE });
    await chmodBestEffort(tmp, FILE_MODE);
    if (opts?.beforeRename && !(await opts.beforeRename())) {
      await unlinkQuiet(tmp);
      return;
    }
    await renameWithRetry(tmp, filePath);
  } catch (err) {
    await unlinkQuiet(tmp);
    throw err;
  }
}

function writeAtomicTextSync(filePath: string, content: string, opts?: AtomicWriteOptions): void {
  mkdirSync(path.dirname(filePath), { recursive: true, mode: opts?.dirMode ?? DEFAULT_DIR_MODE });
  const tmp = tmpPathFor(filePath);
  try {
    writeFileSync(tmp, content, { mode: FILE_MODE });
    chmodBestEffortSync(tmp, FILE_MODE);
    if (opts?.beforeRename && !opts.beforeRename()) {
      unlinkQuietSync(tmp);
      return;
    }
    renameSyncWithRetry(tmp, filePath);
  } catch (err) {
    unlinkQuietSync(tmp);
    throw err;
  }
}

/** Atomically write `content` as UTF-8 text (no trailing newline is added). */
export function atomicWriteText(filePath: string, content: string, opts?: AtomicWriteOptions): Promise<void> {
  return writeAtomicText(filePath, content, opts);
}

/** Atomically write `value` as a single-line JSON document followed by a newline. */
export function atomicWriteJson(filePath: string, value: unknown, opts?: AtomicWriteOptions): Promise<void> {
  return writeAtomicText(filePath, `${JSON.stringify(value)}\n`, opts);
}

/** Synchronous variant for shutdown/flush paths that must finish before returning. */
export function atomicWriteTextSync(filePath: string, content: string, opts?: AtomicWriteOptions): void {
  writeAtomicTextSync(filePath, content, opts);
}

/** Synchronous JSON variant; identical serialization to `atomicWriteJson`. */
export function atomicWriteJsonSync(filePath: string, value: unknown, opts?: AtomicWriteOptions): void {
  writeAtomicTextSync(filePath, `${JSON.stringify(value)}\n`, opts);
}

export interface DebouncedFlusher {
  /** Schedule a flush after the configured delay; a no-op while one is already pending. */
  schedule(): void;
  /** Cancel the pending timer and invoke the flush function immediately (fire-and-forget for async fns). */
  flush(): void;
  /** Cancel the pending timer without invoking the flush function. */
  cancel(): void;
}

/**
 * Trailing-edge debounce matching the stores' existing timer pattern: first `schedule()` wins,
 * the timer is unref'd so it never keeps the process alive, and it is cleared before the callback
 * runs so a re-schedule from inside the callback starts a fresh window.
 */
export function createDebouncedFlusher(flushFn: () => void | Promise<void>, delayMs: number): DebouncedFlusher {
  let timer: NodeJS.Timeout | null = null;
  const cancel = (): void => {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
  };
  return {
    schedule() {
      if (timer) return;
      timer = setTimeout(() => {
        timer = null;
        void flushFn();
      }, delayMs);
      timer.unref?.();
    },
    flush() {
      cancel();
      void flushFn();
    },
    cancel,
  };
}
