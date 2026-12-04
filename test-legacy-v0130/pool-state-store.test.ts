import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
  loadPoolStateFromDisk,
  POOL_STATE_VERSION,
  preserveCorruptPoolState,
} from "../src/core/pool-state-store.js";

function withStateFile(run: (dir: string, file: string) => void): void {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pool-state-test-"));
  try {
    run(dir, path.join(dir, "pool-state.json"));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

describe("pool state corrupt-file protection", () => {
  it("keeps first-boot behavior for a missing file", () => {
    withStateFile((_dir, file) => {
      assert.equal(loadPoolStateFromDisk(file), null);
      assert.deepEqual(fs.readdirSync(_dir), []);
    });
  });

  it("preserves invalid JSON before fallback can overwrite it", () => {
    withStateFile((dir, file) => {
      const original = "{ this is deliberately invalid json";
      fs.writeFileSync(file, original);
      const warn = console.warn;
      console.warn = () => {};
      try {
        assert.equal(loadPoolStateFromDisk(file), null);
      } finally {
        console.warn = warn;
      }
      assert.equal(fs.readFileSync(file, "utf8"), original);
      const backups = fs.readdirSync(dir).filter((name) => name.startsWith("pool-state.json.corrupt-"));
      assert.equal(backups.length, 1);
      assert.equal(fs.readFileSync(path.join(dir, backups[0]), "utf8"), original);
    });
  });

  it("rejects and preserves a future state version instead of silently loading empty accounts", () => {
    withStateFile((dir, file) => {
      const original = JSON.stringify({ version: POOL_STATE_VERSION + 1, activeKeys: ["oauth:future"] });
      fs.writeFileSync(file, original);
      const warn = console.warn;
      console.warn = () => {};
      try {
        assert.equal(loadPoolStateFromDisk(file), null);
      } finally {
        console.warn = warn;
      }
      const backups = fs.readdirSync(dir).filter((name) => name.startsWith("pool-state.json.corrupt-"));
      assert.equal(backups.length, 1);
      assert.equal(fs.readFileSync(path.join(dir, backups[0]), "utf8"), original);
    });
  });

  it("preserves a non-object JSON value", () => {
    withStateFile((dir, file) => {
      fs.writeFileSync(file, "[]");
      const warn = console.warn;
      console.warn = () => {};
      try {
        assert.equal(loadPoolStateFromDisk(file), null);
      } finally {
        console.warn = warn;
      }
      assert.equal(fs.readdirSync(dir).filter((name) => name.includes("corrupt-")).length, 1);
    });
  });

  it("preservation never modifies the source bytes", () => {
    withStateFile((dir, file) => {
      const original = Buffer.from([0, 1, 2, 255, 10]);
      fs.writeFileSync(file, original);
      const backup = preserveCorruptPoolState(file);
      assert.deepEqual(fs.readFileSync(file), original);
      assert.deepEqual(fs.readFileSync(backup), original);
      assert.equal(backup.startsWith(file + ".corrupt-"), true);
    });
  });
});
