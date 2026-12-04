import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { assertConcreteOutpostFolder, isDriveOrFilesystemRoot } from "../src/web/admin-routes.js";
import { GatewayError } from "../src/core/types.js";

const BS = String.fromCharCode(92);

describe("outpost allowed-folders rejects drive / filesystem roots", () => {
  // Allowing any of these hands the outpost unrestricted filesystem access, which is a hard
  // constraint for this gateway (never sync or expose a whole disk by default).
  for (const root of [
    `C:${BS}`,
    "C:/",
    "C:",
    "/",
    "D:/",
    "//server/share",
    `${BS}${BS}server${BS}share`,
    "C:/.", // resolves to the drive root although the string does not look like one
    `C:${BS}Users${BS}..${BS}..`, // traversal back to the drive root
    `C:${BS}Windows${BS}..${BS}..`,
  ]) {
    it(`rejects ${JSON.stringify(root)}`, () => {
      assert.equal(isDriveOrFilesystemRoot(root), true);
    });
  }

  for (const dir of [
    `C:${BS}Users`,
    "C:/Users/user/Desktop",
    `C:${BS}Users${BS}user${BS}Desktop${BS}sub2`,
    "D:/x", // single-character dir name: a length-based guard would wrongly reject this
    `C:${BS}Windows${BS}..${BS}Windows`,
  ]) {
    it(`allows ${JSON.stringify(dir)}`, () => {
      assert.equal(isDriveOrFilesystemRoot(dir), false);
    });
  }

  it("rejects relative paths (the outpost resolves them against an unknown cwd)", () => {
    assert.equal(isDriveOrFilesystemRoot(" relative"), true);
  });

  it("rejects a symbolic link instead of whitelisting its target", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "allowed-folder-link-"));
    try {
      const target = path.join(dir, "target");
      const link = path.join(dir, "link");
      fs.mkdirSync(target);
      fs.symlinkSync(target, link, "junction");
      assert.throws(() => assertConcreteOutpostFolder(link), GatewayError);
      assert.throws(() => assertConcreteOutpostFolder(path.join(dir, "missing")), GatewayError);
      assert.doesNotThrow(() => assertConcreteOutpostFolder(target));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
