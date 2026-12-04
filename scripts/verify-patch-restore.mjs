#!/usr/bin/env node
/**
 * The only trustworthy gate: replay every patch on a CLEAN baseline tree and compare the result
 * byte-for-byte against the current source.
 *
 * WHY THIS EXISTS
 * ---------------
 * Two weaker gates both reported green while the patch set could not actually restore the code:
 *
 *   1. `git apply --check` against the working tree: the changes are already in the working tree,
 *      so the forward check fails and the script falls back to `--reverse --check`, which succeeds.
 *      "Can be reverted" was reported as "can be applied". Every patch was green; none of them
 *      could be applied to the upstream tree they claimed to target.
 *   2. A round-trip test whose baseline defaulted to `HEAD`: HEAD already contains the changes, so
 *      the patches have nothing to do and the byte comparison trivially matches.
 *
 * The baseline must be the UPSTREAM tag, never HEAD. If the baseline already contains a change,
 * the comparison proves nothing about the patch.
 *
 *   node scripts/verify-patch-restore.mjs                 # baseline from manifest
 *   node scripts/verify-patch-restore.mjs v0.1.30         # explicit baseline
 *   node scripts/verify-patch-restore.mjs --keep          # keep the temp tree for inspection
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { execSync, spawnSync } from "node:child_process";

const ROOT = process.cwd();
const args = process.argv.slice(2);
const KEEP = args.includes("--keep");
const explicit = args.find((a) => !a.startsWith("--"));

const G = "\x1b[32m", R = "\x1b[31m", Y = "\x1b[33m", D = "\x1b[2m", X = "\x1b[0m";

const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, "patches", "manifest.json"), "utf8"));
const baseline = explicit || manifest.baseline;

// A baseline that is not an upstream tag is almost always a mistake: HEAD/working-tree baselines
// make the whole check vacuous. Warn loudly instead of silently passing.
const headSha = execSync("git rev-parse HEAD", { cwd: ROOT, encoding: "utf8" }).trim();
// `^{commit}` must be passed unquoted by the shell as one argv token; on Windows cmd the caret is
// an escape character, so resolve the tag directly instead of relying on rev-parse revision syntax.
const baseSha = spawnSync("git", ["rev-parse", "--verify", `${baseline}^{commit}`], {
  cwd: ROOT, encoding: "utf8",
}).stdout.trim() || execSync(`git rev-parse --verify "${baseline}"`, { cwd: ROOT, encoding: "utf8" }).trim();
if (baseSha === headSha) {
  console.log(`${Y}警告：baseline (${baseline}) 就是 HEAD。HEAD 已包含全部改动，往返比对无意义。${X}`);
  console.log(`${D}请用上游 tag 作为 baseline，例如 node scripts/verify-patch-restore.mjs v0.1.30${X}\n`);
  process.exit(2);
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "patch-restore-"));
console.log(`baseline=${baseline} (${baseSha.slice(0, 7)})  tmp=${tmp}`);

/** Minimal ustar reader — avoids depending on system tar/patch, which differ on Windows. */
function untarInto(buf, destDir) {
  let off = 0, count = 0;
  const str = (o, l) => buf.subarray(o, o + l).toString("utf8").replace(/\0.*$/, "");
  const oct = (o, l) => { const s = str(o, l).trim(); return s ? parseInt(s, 8) : 0; };
  while (off + 512 <= buf.length) {
    const name = str(off, 100);
    if (!name) { off += 512; continue; }
    const size = oct(off + 124, 12), type = str(off + 156, 1) || "0", prefix = str(off + 345, 155);
    const full = prefix ? `${prefix}/${name}` : name;
    if (type === "0" || type === "") {
      const target = path.join(destDir, full);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, buf.subarray(off + 512, off + 512 + size));
      count += 1;
    }
    off = off + 512 + Math.ceil(size / 512) * 512;
  }
  return count;
}

const tree = path.join(tmp, "tree");
fs.mkdirSync(tree, { recursive: true });
untarInto(execSync(`git archive --format=tar ${baseline}`, { cwd: ROOT, maxBuffer: 1 << 29 }), tree);
console.log(`1) 基线导出 ${baseline}`);

const SH = process.env.ComSpec || "cmd.exe";
execSync("git init -q && git add -A && git -c user.email=a@b -c user.name=t commit -qm baseline", {
  cwd: tree, shell: SH, stdio: "pipe",
});

// Snapshot the clean export before replay. Taking this afterwards would make extra patch changes
// look like part of the baseline and defeat the check.
function inventory(dir, prefix = "") {
  const out = new Set();
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    if (!prefix && ent.name === ".git") continue;
    const rel = prefix ? `${prefix}/${ent.name}` : ent.name;
    if (ent.isDirectory()) for (const f of inventory(path.join(dir, ent.name), rel)) out.add(f);
    else out.add(rel);
  }
  return out;
}
const baselineFiles = inventory(tree);
const baselineHashes = new Map();
for (const f of baselineFiles) {
  const content = fs.readFileSync(path.join(tree, f), "utf8").replace(/\r\n/g, "\n");
  baselineHashes.set(f, crypto.createHash("sha256").update(content).digest("hex"));
}

// Declared targets come from the patches themselves, so a mis-declared manifest cannot hide files.
const patches = [...manifest.patches].sort((a, b) => a.order - b.order);
const applied = [];
const failed = [];
const targets = new Set();

for (const p of patches) {
  if (p.type !== "patch") continue;
  const files = p.files_to_patch || (p.file ? [p.file] : []);
  if (files.length === 0) { failed.push(`${p.id}: manifest 未声明补丁文件`); continue; }
  let ok = true;
  for (const f of files) {
    const abs = path.join(ROOT, "patches", p.id, f);
    if (!fs.existsSync(abs)) { failed.push(`${p.id}/${f}: 补丁文件缺失`); ok = false; continue; }
    const body = fs.readFileSync(abs, "utf8");
    // Both sides are needed: a deleted file has `+++ /dev/null`, so its path only appears on the
    // `--- a/` line. Reading just `+++ b/` made every deletion look like an uncovered change.
    for (const m of body.matchAll(/^diff --git a\/(.+?) b\/(.+)$/gm)) {
      targets.add(m[1].trim());
      targets.add(m[2].trim());
    }
    const r = spawnSync("git", ["apply", "-p1", abs], { cwd: tree, stdio: "pipe" });
    if (r.status === 0) applied.push(`${p.id}/${f}`);
    else { failed.push(`${p.id}/${f}: ${String(r.stderr || "").slice(0, 200)}`); ok = false; }
  }
  console.log(`   ${ok ? G + "应用" : R + "失败"}${X} ${p.id} (${files.length} 个补丁文件)`);
}
console.log(`2) 应用 ${applied.length} 成功，${failed.length} 失败`);
for (const f of failed) console.log(`   ${R}FAIL${X} ${f}`);

// Every changed source file must be reachable from the patches. A file changed in git but absent
// from every patch would silently vanish on upgrade — that is exactly the failure this gate exists
// to catch, so compare against the full delta, not just the patch's own target list.
// The comparison is against the WORKING TREE: an uncommitted fix still has to be replayable, and
// `git diff <baseline>..HEAD` would not even see untracked files.
const changed = execSync(
  `git diff --name-status ${baseline} -- . ":(exclude)patches/"`,
  { cwd: ROOT, encoding: "utf8" },
).trim().split("\n").filter(Boolean).map((l) => { const [st, ...rest] = l.split("\t"); return { st, f: rest.join("\t") }; });

const tracked = new Set(changed.map((c) => c.f));
const untracked = execSync(`git ls-files --others --exclude-standard -- . ":(exclude)patches/"`, { cwd: ROOT, encoding: "utf8" })
  .trim().split("\n").filter(Boolean)
  .filter((f) => !f.startsWith("tmp-") && !f.startsWith(".local-fixes/") && !/\.tmp\.(txt|js|html)$/.test(f));
for (const f of untracked) if (!tracked.has(f)) changed.push({ st: "A", f });

// Any upstream file outside the changed-path set must remain byte-identical after replay;
// otherwise a patch can silently overwrite code the delta-only comparison never visits.
const changedPaths = new Set(changed.map(({ f }) => f));

const uncovered = changed.filter(({ f }) => !targets.has(f));
if (uncovered.length > 0) {
  console.log(`3) ${R}${uncovered.length} 个改动文件没有任何补丁覆盖${X}（上游升级后会整块消失）`);
  for (const { st, f } of uncovered.slice(0, 25)) console.log(`   ${R}UNCOVERED${X} ${st} ${f}`);
  if (uncovered.length > 25) console.log(`   ${D}…还有 ${uncovered.length - 25} 个${X}`);
} else {
  console.log(`3) 全部 ${changed.length} 个改动文件都有补丁覆盖`);
}

// Check the WHOLE restored tree, not only files in `git diff`: a stray hunk can delete an upstream
// file or create an undeclared one while every expected file still matches. Those changes were
// invisible to the old delta-only comparison.
const restoredFiles = inventory(tree);
const expected = new Set(baselineFiles);
for (const { st, f } of changed) {
  if (st === "D") expected.delete(f);
  else expected.add(f);
}
const diffs = [];
const unexpectedAdds = [...restoredFiles].filter((f) => !expected.has(f));
const unexpectedDeletes = [...baselineFiles].filter((f) => !restoredFiles.has(f) && expected.has(f));
for (const f of unexpectedAdds) diffs.push(`${f}: 补丁额外生成了未声明文件`);
for (const f of unexpectedDeletes) diffs.push(`${f}: 补丁额外删除了上游文件`);
for (const f of restoredFiles) {
  if (changedPaths.has(f) || !baselineHashes.has(f)) continue;
  const content = fs.readFileSync(path.join(tree, f), "utf8").replace(/\r\n/g, "\n");
  if (crypto.createHash("sha256").update(content).digest("hex") !== baselineHashes.get(f)) {
    diffs.push(`${f}: 补丁额外修改了未声明的上游文件`);
  }
}

for (const { st, f } of changed) {
  const a = path.join(tree, f), b = path.join(ROOT, f);
  if (st === "D") {
    if (fs.existsSync(a)) diffs.push(`${f}: 补丁未删除该文件`);
    continue;
  }
  if (!fs.existsSync(a)) { diffs.push(`${f}: 补丁未生成`); continue; }
  if (!fs.existsSync(b)) { diffs.push(`${f}: 工作区缺失`); continue; }
  const na = fs.readFileSync(a, "utf8").replace(/\r\n/g, "\n");
  const nb = fs.readFileSync(b, "utf8").replace(/\r\n/g, "\n");
  if (na !== nb) {
    const la = na.split("\n"), lb = nb.split("\n");
    let i = 0;
    while (i < Math.min(la.length, lb.length) && la[i] === lb[i]) i += 1;
    diffs.push(`${f}: 第 ${i + 1} 行起不一致`);
  }
}
console.log(`4) 全树核对 ${restoredFiles.size} 个文件；改动文件一致 ${Math.max(0, changed.length - diffs.length)} / ${changed.length}`);
for (const d of diffs) console.log(`   ${R}DIFF${X} ${d}`);

// 5) Run every manifest `verify[]` assertion against the CURRENT WORKING TREE. These grep /
// `git check-ignore` commands depend on Git Bash utilities, which are NOT on cmd.exe's PATH on
// Windows (ComSpec alone cannot find `grep`), so execute each one through `bash -lc`. On POSIX
// hosts bash is equally available, keeping the gate portable. Failures are counted into the same
// total as the restore checks above: a stale assertion is just as much a gate failure as a patch
// that cannot be replayed.
const verifyTotal = patches.reduce((n, p) => n + (Array.isArray(p.verify) ? p.verify.length : 0), 0);
let verifyPass = 0;
const verifyFails = [];
for (const p of patches) {
  for (const cmd of Array.isArray(p.verify) ? p.verify : []) {
    const r = spawnSync("bash", ["-lc", cmd], {
      cwd: ROOT,
      encoding: "utf8",
      stdio: "pipe",
    });
    if (r.status === 0) verifyPass += 1;
    else verifyFails.push(`${p.id}: ${cmd}${r.error ? ` (${r.error.message})` : ""}`);
  }
}
console.log(`5) verify[] 断言 ${verifyPass}/${verifyTotal} PASS`);
for (const f of verifyFails) console.log(`   ${R}VERIFY FAIL${X} ${f}`);

if (!KEEP) fs.rmSync(tmp, { recursive: true, force: true });
else console.log(`\n保留临时树：${tree}`);

const ok = failed.length === 0 && diffs.length === 0 && uncovered.length === 0 && verifyFails.length === 0 && verifyPass === verifyTotal;
console.log(
  `\n结论：${ok
    ? `${G}PASS 全部补丁可在 ${baseline} 上完整还原当前源码${X}`
    : `${R}FAIL 补丁集无法完整还原${X}`}`,
);
process.exitCode = ok ? 0 : 1;
