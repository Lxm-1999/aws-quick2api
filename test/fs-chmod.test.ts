import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { chmodBestEffort, chmodBestEffortSync, isChmodUnsupportedError } from "../src/core/fs-chmod.js";

function errno(code: string): NodeJS.ErrnoException {
  const err = new Error(code) as NodeJS.ErrnoException;
  err.code = code;
  return err;
}

const UNSUPPORTED = ["EPERM", "EACCES", "ENOTSUP", "EOPNOTSUPP", "ENOSYS", "EINVAL", "EROFS"];

describe("fs-chmod best-effort helper", () => {
  it("classifies filesystem-does-not-support-chmod codes and nothing else", () => {
    for (const code of UNSUPPORTED) assert.equal(isChmodUnsupportedError(errno(code)), true, code);
    for (const code of ["ENOENT", "EIO", "EMFILE", "ENOSPC"]) assert.equal(isChmodUnsupportedError(errno(code)), false, code);
    assert.equal(isChmodUnsupportedError(new Error("no code")), false);
    assert.equal(isChmodUnsupportedError(undefined), false);
  });

  it("returns true and forwards target/mode when chmod succeeds", async () => {
    const syncCalls: Array<[string, number]> = [];
    assert.equal(chmodBestEffortSync("a", 0o600, (t, m) => { syncCalls.push([t, m]); }), true);
    assert.deepEqual(syncCalls, [["a", 0o600]]);

    const asyncCalls: Array<[string, number]> = [];
    assert.equal(await chmodBestEffort("b", 0o700, async (t, m) => { asyncCalls.push([t, m]); }), true);
    assert.deepEqual(asyncCalls, [["b", 0o700]]);
  });

  it("swallows unsupported-chmod errors (sync and async) and reports false instead of throwing", async () => {
    for (const code of UNSUPPORTED) {
      assert.equal(chmodBestEffortSync("a", 0o600, () => { throw errno(code); }), false, `sync ${code}`);
      assert.equal(await chmodBestEffort("a", 0o600, async () => { throw errno(code); }), false, `async ${code}`);
    }
  });

  it("still propagates real failures such as ENOENT and EIO", async () => {
    for (const code of ["ENOENT", "EIO"]) {
      assert.throws(
        () => chmodBestEffortSync("a", 0o600, () => { throw errno(code); }),
        (err: unknown) => (err as NodeJS.ErrnoException).code === code,
      );
      await assert.rejects(
        chmodBestEffort("a", 0o600, async () => { throw errno(code); }),
        (err: unknown) => (err as NodeJS.ErrnoException).code === code,
      );
    }
  });

  it("does not throw on a real file or directory on this platform (Windows only toggles the read-only attribute)", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "aq2a-chmod-"));
    try {
      const file = path.join(dir, "state.json");
      writeFileSync(file, "{}", { mode: 0o600 });
      assert.doesNotThrow(() => chmodBestEffortSync(file, 0o600));
      assert.equal(await chmodBestEffort(file, 0o600), true);
      assert.doesNotThrow(() => chmodBestEffortSync(dir, 0o700));
      assert.throws(
        () => chmodBestEffortSync(path.join(dir, "missing.json"), 0o600),
        (err: unknown) => (err as NodeJS.ErrnoException).code === "ENOENT",
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
