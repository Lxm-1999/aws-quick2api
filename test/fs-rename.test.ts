import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { RENAME_RETRY_DELAYS_MS, renameSyncWithRetry, renameWithRetry } from "../src/core/fs-rename.js";

function errno(code: string): NodeJS.ErrnoException {
  const err = new Error(code) as NodeJS.ErrnoException;
  err.code = code;
  return err;
}

describe("fs-rename retry helper", () => {
  it("replaces an existing target on the first attempt without sleeping", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "aq2a-rename-"));
    try {
      const target = path.join(dir, "state.json");
      writeFileSync(target, "old");
      writeFileSync(`${target}.a.tmp`, "new-sync");
      renameSyncWithRetry(`${target}.a.tmp`, target, undefined, () => assert.fail("must not sleep on success"));
      assert.equal(readFileSync(target, "utf8"), "new-sync");
      writeFileSync(`${target}.b.tmp`, "new-async");
      await renameWithRetry(`${target}.b.tmp`, target, undefined, () => assert.fail("must not sleep on success"));
      assert.equal(readFileSync(target, "utf8"), "new-async");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("retries transient EPERM/EBUSY/EACCES with the bounded backoff, then succeeds", async () => {
    for (const code of ["EPERM", "EBUSY", "EACCES"]) {
      let syncCalls = 0;
      const syncSleeps: number[] = [];
      renameSyncWithRetry(
        "a",
        "b",
        () => {
          syncCalls += 1;
          if (syncCalls <= 3) throw errno(code);
        },
        (ms) => syncSleeps.push(ms),
      );
      assert.equal(syncCalls, 4, `${code}: 3 failures + 1 success`);
      assert.deepEqual(syncSleeps, RENAME_RETRY_DELAYS_MS.slice(0, 3));

      let asyncCalls = 0;
      const asyncSleeps: number[] = [];
      await renameWithRetry(
        "a",
        "b",
        async () => {
          asyncCalls += 1;
          if (asyncCalls <= 2) throw errno(code);
        },
        async (ms) => {
          asyncSleeps.push(ms);
        },
      );
      assert.equal(asyncCalls, 3, `${code}: 2 failures + 1 success`);
      assert.deepEqual(asyncSleeps, RENAME_RETRY_DELAYS_MS.slice(0, 2));
    }
  });

  it("gives up after the bounded retries and rethrows the original error", async () => {
    let syncCalls = 0;
    assert.throws(
      () =>
        renameSyncWithRetry("a", "b", () => {
          syncCalls += 1;
          throw errno("EPERM");
        }, () => { }),
      (err: unknown) => (err as NodeJS.ErrnoException).code === "EPERM",
    );
    assert.equal(syncCalls, RENAME_RETRY_DELAYS_MS.length + 1);

    let asyncCalls = 0;
    await assert.rejects(
      renameWithRetry("a", "b", async () => {
        asyncCalls += 1;
        throw errno("EBUSY");
      }, async () => { }),
      (err: unknown) => (err as NodeJS.ErrnoException).code === "EBUSY",
    );
    assert.equal(asyncCalls, RENAME_RETRY_DELAYS_MS.length + 1);
  });

  it("does not retry non-transient errors such as ENOENT", async () => {
    let syncCalls = 0;
    assert.throws(
      () =>
        renameSyncWithRetry("a", "b", () => {
          syncCalls += 1;
          throw errno("ENOENT");
        }, () => assert.fail("must not sleep")),
      (err: unknown) => (err as NodeJS.ErrnoException).code === "ENOENT",
    );
    assert.equal(syncCalls, 1);

    let asyncCalls = 0;
    await assert.rejects(
      renameWithRetry("a", "b", async () => {
        asyncCalls += 1;
        throw errno("ENOENT");
      }, async () => assert.fail("must not sleep")),
      (err: unknown) => (err as NodeJS.ErrnoException).code === "ENOENT",
    );
    assert.equal(asyncCalls, 1);
  });
});
