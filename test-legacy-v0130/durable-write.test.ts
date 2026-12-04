import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import {
  fileHash,
  hashContent,
  Journal,
  recordWrittenHash,
  restoreFromLastgood,
  saveLastgood,
  wasUserEdited,
} from "../src/core/durable-write.js";

const tmpDirs: string[] = [];
function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "durable-write-"));
  tmpDirs.push(dir);
  return dir;
}
after(() => {
  for (const dir of tmpDirs) fs.rmSync(dir, { recursive: true, force: true });
});

describe("durable write primitives", () => {
  it("content hashing is stable and detects any byte change", () => {
    assert.equal(hashContent("abc"), hashContent("abc"));
    assert.notEqual(hashContent("abc"), hashContent("abd"));
    assert.match(hashContent("abc"), /^[a-f0-9]{64}$/);
  });

  it("detects out-of-band user edits after a recorded write", () => {
    const dir = tempDir();
    const file = path.join(dir, "state.json");
    const hashFile = `${file}.hash`;
    fs.writeFileSync(file, '{"v":1}');
    recordWrittenHash(hashFile, file);
    assert.equal(wasUserEdited(hashFile, file), false);

    fs.writeFileSync(file, '{"v":2}'); // simulate an external edit
    assert.equal(wasUserEdited(hashFile, file), true);

    // Re-recording after our own rewrite clears the user-edit signal.
    recordWrittenHash(hashFile, file);
    assert.equal(wasUserEdited(hashFile, file), false);
  });

  it("a missing hash record means first write, not a user edit", () => {
    const file = path.join(tempDir(), "fresh.json");
    fs.writeFileSync(file, "x");
    assert.equal(wasUserEdited(`${file}.hash`, file), false);
  });

  it("lastgood saves a snapshot and restores it over a corrupt live file", () => {
    const dir = tempDir();
    const file = path.join(dir, "memory-store.json");
    fs.writeFileSync(file, '{"facts":["good"]}');
    saveLastgood(file);
    assert.ok(fs.existsSync(`${file}.lastgood`));

    fs.writeFileSync(file, "{corrupt"); // simulate truncation
    assert.equal(restoreFromLastgood(file), true);
    assert.equal(fs.readFileSync(file, "utf8"), '{"facts":["good"]}');
  });

  it("restore is a no-op when no lastgood exists", () => {
    const dir = tempDir();
    const file = path.join(dir, "none.json");
    assert.equal(restoreFromLastgood(file), false);
  });

  it("journal records a pending batch, survives restart, and clears on commit", () => {
    const dir = tempDir();
    const j = new Journal(dir);
    assert.equal(j.pending(), undefined);

    j.begin({ id: "batch-1", files: ["a.json", "b.json"], startedAt: new Date().toISOString() });
    // A fresh Journal instance = a process restart reading the same on-disk journal.
    const afterRestart = new Journal(dir);
    assert.equal(afterRestart.pending()?.id, "batch-1");
    assert.deepEqual(afterRestart.pending()?.files, ["a.json", "b.json"]);

    afterRestart.commit();
    assert.equal(new Journal(dir).pending(), undefined);
  });
});
