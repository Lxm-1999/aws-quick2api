import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { describe, it } from "node:test";

const ROOT = process.cwd();
const SCRIPTS = ["scripts/apply-local-patches.mjs", "scripts/verify-patch-restore.mjs"];

function run(repo: string, script: string, args: string[] = []) {
  return spawnSync(process.execPath, [path.join(repo, script), ...args], {
    cwd: repo, encoding: "utf8", timeout: 120000,
  });
}

function fixture(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "patch-scripts-test-"));
  for (const rel of SCRIPTS) {
    const dest = path.join(dir, rel);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(path.join(ROOT, rel), dest);
  }
  execFileSync("git", ["init", "-q"], { cwd: dir });
  execFileSync("git", ["add", "-A"], { cwd: dir });
  execFileSync("git", ["-c", "user.email=a@b", "-c", "user.name=t", "commit", "-qm", "fixture"], { cwd: dir });
  execFileSync("git", ["tag", "v0.1.30"], { cwd: dir });
  fs.writeFileSync(path.join(dir, "untouched.txt"), "original\n");
  execFileSync("git", ["add", "untouched.txt"], { cwd: dir });
  execFileSync("git", ["-c", "user.email=a@b", "-c", "user.name=t", "commit", "-qm", "upstream file"], { cwd: dir });
  execFileSync("git", ["tag", "v0.1.31"], { cwd: dir });
  execFileSync("git", ["-c", "user.email=a@b", "-c", "user.name=t", "commit", "--allow-empty", "-qm", "local changes"], { cwd: dir });
  fs.mkdirSync(path.join(dir, "patches/probe"), { recursive: true });
  fs.writeFileSync(path.join(dir, "patches/probe/probe.patch"), [
    "diff --git a/extra.txt b/extra.txt",
    "new file mode 100644",
    "--- /dev/null",
    "+++ b/extra.txt",
    "@@ -0,0 +1 @@",
    "+stray",
    "diff --git a/untouched.txt b/untouched.txt",
    "--- a/untouched.txt",
    "+++ b/untouched.txt",
    "@@ -1 +1 @@",
    "-original",
    "+modified-by-patch",
    "",
  ].join("\n"));
  fs.writeFileSync(path.join(dir, "patches/manifest.json"), JSON.stringify({
    baseline: "v0.1.31",
    patches: [{ id: "probe", order: 1, type: "patch", file: "probe.patch" }],
  }));
  return dir;
}

describe("patch tooling cannot report a vacuous success", () => {
  it("rejects a HEAD baseline, catches extra files, and distinguishes applied from applicable", () => {
    const dir = fixture();
    try {
      const head = run(dir, "scripts/verify-patch-restore.mjs", ["HEAD"]);
      assert.equal(head.status, 2, "HEAD must be rejected as a vacuous baseline");

      const stray = run(dir, "scripts/verify-patch-restore.mjs");
      assert.equal(stray.status, 1);
      assert.match(stray.stdout, /补丁额外生成了未声明文件/);
      assert.match(stray.stdout, /untouched\.txt: 补丁额外修改了未声明的上游文件/);

      // The stray-file probe left this file in the fixture root. An identical untracked addition
      // is the correct "already present" state for testing the apply/check reporting.
      fs.writeFileSync(path.join(dir, "extra.txt"), "stray\n");
      fs.writeFileSync(path.join(dir, "untouched.txt"), "modified-by-patch\n");
      const apply = run(dir, "scripts/apply-local-patches.mjs");
      assert.equal(apply.status, 0, apply.stdout + apply.stderr);
      assert.match(apply.stdout, /已在工作区/);

      const check = run(dir, "scripts/apply-local-patches.mjs", ["--check"]);
      assert.equal(check.status, 0, check.stdout + check.stderr);
      assert.match(check.stdout, /已在工作区/);
      assert.doesNotMatch(check.stdout, /probe\s+.*可应用/);
      assert.doesNotMatch(check.stdout, /全部 .*已应用且验证通过/);

      const verify = run(dir, "scripts/apply-local-patches.mjs", ["--verify"]);
      assert.equal(verify.status, 0);
      assert.match(verify.stdout, /未验证补丁能否重放/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
