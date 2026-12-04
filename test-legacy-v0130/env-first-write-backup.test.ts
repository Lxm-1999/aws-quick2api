import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import { persistAdminPasswordToEnvFile, persistEnvKeys } from "../src/core/config.js";

const tmpDirs: string[] = [];
function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "env-first-write-backup-"));
  tmpDirs.push(dir);
  return dir;
}
after(() => {
  for (const dir of tmpDirs) fs.rmSync(dir, { recursive: true, force: true });
});

const backupPathOf = (envPath: string): string => path.join(path.dirname(envPath), "backups", "env-first-write");

describe("one-time .env backup before the gateway's first rewrite", () => {
  it("persistEnvKeys snapshots the original .env before rewriting it", () => {
    const envPath = path.join(tempDir(), ".env");
    const original = "# operator's own comment\nAUX_MODEL_ID=old\nCUSTOM_KEEP=untouched\n";
    fs.writeFileSync(envPath, original);

    assert.equal(persistEnvKeys(envPath, { AUX_MODEL_ID: "new" }), true);
    assert.match(fs.readFileSync(envPath, "utf8"), /^AUX_MODEL_ID=new$/m, "the real .env must be rewritten");

    const backup = backupPathOf(envPath);
    assert.ok(fs.existsSync(backup), "a first-write backup must exist");
    assert.equal(fs.readFileSync(backup, "utf8"), original, "backup must hold the exact original bytes");
  });

  it("subsequent writes never overwrite the first-write backup", () => {
    const envPath = path.join(tempDir(), ".env");
    fs.writeFileSync(envPath, "AUX_MODEL_ID=first\n");
    const backup = backupPathOf(envPath);

    persistEnvKeys(envPath, { AUX_MODEL_ID: "second" });
    assert.equal(fs.readFileSync(backup, "utf8"), "AUX_MODEL_ID=first\n");

    persistEnvKeys(envPath, { AUX_MODEL_ID: "third" });
    assert.equal(fs.readFileSync(backup, "utf8"), "AUX_MODEL_ID=first\n", "backup stays at the very first version");
    assert.match(fs.readFileSync(envPath, "utf8"), /^AUX_MODEL_ID=third$/m);
  });

  it("the backup is created across independent write entry points", () => {
    const dir = tempDir();
    const envPath = path.join(dir, ".env");
    const original = "SOMETHING=original\n";
    fs.writeFileSync(envPath, original);

    // A different public entry point than the previous tests must still trigger the same one-time backup.
    persistAdminPasswordToEnvFile(envPath, "first-password");
    const backup = backupPathOf(envPath);
    assert.ok(fs.existsSync(backup));
    assert.equal(fs.readFileSync(backup, "utf8"), original);
  });

  it("an existing backup is respected even if later writes come from another entry point", () => {
    const envPath = path.join(tempDir(), ".env");
    fs.writeFileSync(envPath, "A=1\n");
    const backup = backupPathOf(envPath);

    persistEnvKeys(envPath, { A: "2" });
    assert.equal(fs.readFileSync(backup, "utf8"), "A=1\n");
    persistAdminPasswordToEnvFile(envPath, "pw");
    assert.equal(fs.readFileSync(backup, "utf8"), "A=1\n");
  });
});
