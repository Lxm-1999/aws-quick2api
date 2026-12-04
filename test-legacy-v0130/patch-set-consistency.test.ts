import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { execSync } from "node:child_process";

/**
 * The patch set is the only thing that lets an upstream upgrade restore this gateway's changes.
 * A patch that no longer matches the code it claims to reproduce is worse than no patch: it applies
 * cleanly and restores the WRONG content, so nothing fails until the behaviour is missing in
 * production. These are cheap structural checks; the byte-level proof is
 * `scripts/verify-patch-restore.mjs` (slow, needs a clean upstream tree, so it stays a manual gate).
 */
const ROOT = process.cwd();
const MANIFEST = path.join(ROOT, "patches", "manifest.json");

function readManifest() {
  return JSON.parse(fs.readFileSync(MANIFEST, "utf8"));
}

describe("local patch set stays consistent with the source tree", () => {
  it("manifest parses and declares a baseline that is an upstream tag, not HEAD", () => {
    const m = readManifest();
    assert.ok(m.baseline, "baseline must be declared");
    assert.ok(Array.isArray(m.patches) && m.patches.length > 0, "patches must be a non-empty array");
    // A HEAD baseline makes every restore check vacuous: HEAD already contains the changes.
    const headSha = execSync("git rev-parse HEAD", { cwd: ROOT, encoding: "utf8" }).trim();
    const baseSha = execSync(`git rev-parse --verify "${m.baseline}"`, { cwd: ROOT, encoding: "utf8" }).trim();
    assert.notEqual(baseSha, headSha, "baseline must not be HEAD");
  });

  it("every declared patch file exists and is non-empty", () => {
    for (const p of readManifest().patches) {
      const rel = p.file || (p.files_to_patch || [])[0];
      assert.ok(rel, `${p.id}: must declare a patch file`);
      const abs = path.join(ROOT, "patches", p.id, rel);
      assert.ok(fs.existsSync(abs), `${p.id}: missing ${rel}`);
      const body = fs.readFileSync(abs, "utf8");
      assert.ok(body.length > 0, `${p.id}: empty patch`);
      assert.match(body, /^diff --git /m, `${p.id}: not a unified diff`);
    }
  });

  it("no file appears in two domains (a duplicate would apply twice and corrupt the tree)", () => {
    const seen = new Map();
    for (const p of readManifest().patches) {
      const rel = p.file || (p.files_to_patch || [])[0];
      const body = fs.readFileSync(path.join(ROOT, "patches", p.id, rel), "utf8");
      for (const m of body.matchAll(/^diff --git a\/(.+?) b\/(.+)$/gm)) {
        const f = m[1].trim();
        if (seen.has(f)) assert.fail(`${f} appears in both ${seen.get(f)} and ${p.id}`);
        seen.set(f, p.id);
      }
    }
    assert.ok(seen.size > 0, "patch set must cover at least one file");
  });

  it("every changed source file is covered by some patch", () => {
    const m = readManifest();
    const covered = new Set();
    for (const p of m.patches) {
      const rel = p.file || (p.files_to_patch || [])[0];
      const body = fs.readFileSync(path.join(ROOT, "patches", p.id, rel), "utf8");
      for (const mm of body.matchAll(/^diff --git a\/(.+?) b\/(.+)$/gm)) {
        covered.add(mm[1].trim());
        covered.add(mm[2].trim());
      }
    }
    const changed = execSync(`git diff --name-status ${m.baseline} -- . ":(exclude)patches/"`, {
      cwd: ROOT, encoding: "utf8",
    }).trim().split("\n").filter(Boolean)
      .map((l) => { const [st, ...rest] = l.split("\t"); return { st, f: rest.join("\t") }; });
    const tracked = new Set(changed.map((c) => c.f));
    const untracked = execSync(`git ls-files --others --exclude-standard -- . ":(exclude)patches/"`, {
      cwd: ROOT, encoding: "utf8",
    }).trim().split("\n").filter(Boolean)
      .filter((f) => !f.startsWith("tmp-") && !f.startsWith(".local-fixes/") && !/\.tmp\.(txt|js|html)$/.test(f));
    for (const f of untracked) if (!tracked.has(f)) changed.push({ st: "A", f });

    const uncovered = changed.filter(({ f }) => !covered.has(f)).map(({ f }) => f);
    assert.deepEqual(uncovered, [], `uncovered changed files: ${uncovered.join(", ")}`);
  });

  it("patch contents are currently in the working tree (the set is not stale)", () => {
    // `git apply --reverse --check` succeeds only when the working tree already contains every
    // added line of the patch. If it fails, the patch describes an older version of the code — the
    // exact state that restores wrong content after an upgrade.
    for (const p of readManifest().patches) {
      const rel = p.file || (p.files_to_patch || [])[0];
      const abs = path.join(ROOT, "patches", p.id, rel);
      let ok = true;
      try {
        execSync(`git apply --ignore-whitespace --reverse --check -p1 "${abs}"`, {
          cwd: ROOT, stdio: "pipe",
        });
      } catch {
        ok = false;
      }
      assert.ok(ok, `${p.id}: patch no longer matches the working tree — run node scripts/gen-local-patches.mjs`);
    }
  });
});
