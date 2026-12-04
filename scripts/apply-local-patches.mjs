#!/usr/bin/env node
/**
 * Apply / verify our local patch set against a (possibly new) upstream version.
 *
 * WHY A PATCH SET INSTEAD OF EDITED SOURCES
 * -----------------------------------------
 * Upstream ships versions quickly. Our changes used to live as direct edits to upstream files, so
 * every upgrade meant re-doing them by hand and hoping nothing was missed — which is exactly how a
 * missing `ledger: this.ledger` silently disabled the ledger on v0.1.30 with no error at all.
 *
 * Each patch is scoped to one capability, so a failure here tells you WHICH feature broke instead of
 * "the merge failed". A failed patch never blocks the others: apply the rest, then fix that one.
 *
 * Usage:
 *   node scripts/apply-local-patches.mjs            # apply everything that still applies
 *   node scripts/apply-local-patches.mjs --check    # dry run: report only
 *   node scripts/apply-local-patches.mjs --verify   # run the manifest's verify commands only
 */
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";

const ROOT = process.cwd();
const MANIFEST = path.join(ROOT, "patches", "manifest.json");
const args = new Set(process.argv.slice(2));
const CHECK_ONLY = args.has("--check");
const VERIFY_ONLY = args.has("--verify");

const G = "\x1b[32m", R = "\x1b[31m", Y = "\x1b[33m", D = "\x1b[2m", X = "\x1b[0m";

function sh(cmd, opts = {}) {
  try {
    const out = execFileSync("bash", ["-lc", cmd], { cwd: ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], ...opts });
    return { ok: true, out: (out || "").trim() };
  } catch (err) {
    return { ok: false, out: `${err.stdout || ""}${err.stderr || ""}`.trim() };
  }
}

// On Windows `core.autocrlf=true` checks files out as CRLF while git archive/patches stay LF, so
// `git apply` fails on every text file even though the content matches. Ignoring whitespace makes
// the check line-ending agnostic; the authoritative byte-level test lives in
// scripts/verify-patch-restore.mjs, which exports the tree with LF intact.
const APPLY = "git apply --ignore-whitespace -p1";

const manifest = JSON.parse(fs.readFileSync(MANIFEST, "utf8"));
const patches = [...manifest.patches].sort((a, b) => a.order - b.order);

console.log(`\n本地补丁集 (基线 ${manifest.baseline}) — 共 ${patches.length} 项\n${"=".repeat(64)}`);

let failed = 0;
const failures = [];
// "Already present" and "verified as applicable" are different outcomes. The old summary called
// both "已应用且验证通过", so a no-op --check looked like a successful restore rehearsal.
const outcomes = { applied: 0, already: 0, pending: 0 };

for (const p of patches) {
  const label = `${String(p.order).padStart(2, "0")} ${p.id}`;
  let patchOutcome;

  // 1) copy-type patches: create missing files; never clobber local edits. When the destination
  // already exists, compare contents — a silent skip hides the fact that the copy has drifted from
  // the source (the exact failure mode that makes verify report green while the fix is gone).
  if (p.type === "copy" && !VERIFY_ONLY) {
    let copied = 0, skipped = 0;
    const drifted = [];
    for (const [dest, src] of Object.entries(p.files)) {
      // src may be a plain filename in this patch dir, or a relative path into a sibling dir.
      const from = src.startsWith("../") ? path.join(ROOT, "patches", p.id, src) : path.join(ROOT, "patches", p.id, src);
      const to = path.join(ROOT, dest);
      if (fs.existsSync(to)) {
        skipped += 1;
        try {
          const norm = (f) => fs.readFileSync(f, "utf8").replace(/\r\n/g, "\n");
          if (fs.existsSync(from) && norm(from) !== norm(to)) drifted.push(dest);
        } catch { /* unreadable: leave it to verify */ }
        continue;
      }
      if (CHECK_ONLY) { copied += 1; continue; }
      fs.mkdirSync(path.dirname(to), { recursive: true });
      fs.copyFileSync(from, to);
      copied += 1;
    }
    const tag = copied > 0 ? `${G}${CHECK_ONLY ? "待复制" : "已复制"} ${copied}${X}` : `${D}已存在${X}`;
    console.log(`  ${label.padEnd(22)} ${tag}${skipped ? ` ${D}(跳过 ${skipped} 个已存在)${X}` : ""}`);
    if (drifted.length) {
      // Report, do not overwrite: the working tree may legitimately be ahead of the copy. The point
      // is that a drifted copy cannot restore these files after an upstream upgrade.
      failed += 1;
      failures.push(`${p.id}:drifted`);
      console.log(`  ${"".padEnd(22)} ${Y}副本与源码不一致 ${drifted.length} 个${X} ${D}${drifted.join(", ")}${X}`);
      console.log(`  ${"".padEnd(22)} ${D}升级前请从源码重拷：cp <src> patches/${p.id}/<file>${X}`);
    }
  }

  // 2) patch-type patches
  if (p.type === "patch" && !VERIFY_ONLY) {
    const patchFiles = (p.files_to_patch || (p.file ? [p.file] : [])).map((f) => path.join(ROOT, "patches", p.id, f));
    if (patchFiles.length === 0 || patchFiles.some((f) => !fs.existsSync(f))) {
      console.log(`  ${label.padEnd(22)} ${R}补丁文件缺失${X}`);
      failed += 1; failures.push(p.id);
    } else {
      let allOk = true;
      for (const patchFile of patchFiles) {
        const name = path.basename(patchFile);
        // Forward check FIRST. The old order tested `--reverse --check` first and treated success as
        // "already applied, skip": since the working tree usually already contains the change, every
        // patch was reported 可应用 without ever proving it applies. "Can be reverted" is not "can be
        // applied" — and once HEAD contains the change, it proves nothing at all. Use
        // scripts/verify-patch-restore.mjs (clean upstream tree) for the real answer.
        const dry = sh(`${APPLY} --check "${patchFile}" 2>&1`);
        if (dry.ok) patchOutcome = "pending";
        if (!dry.ok) {
          // Distinguish "already in the working tree" (normal after consolidation) from "broken".
          const already = sh(`${APPLY} --reverse --check "${patchFile}" 2>&1`).ok;
          if (already) {
            patchOutcome = "already";
            console.log(`  ${label.padEnd(22)} ${D}改动已在工作区（未验证能否重放）${X}`);
            continue;
          }
          console.log(`  ${label.padEnd(22)} ${R}与当前源码不符${X} ${D}${name}: ${dry.out.split("\n")[0]}${X}`);
          allOk = false;
          break;
        }
        if (CHECK_ONLY) {
          patchOutcome = "pending";
          continue;
        }
        const res = sh(`${APPLY} "${patchFile}" 2>&1`);
        if (!res.ok) {
          console.log(`  ${label.padEnd(22)} ${R}应用失败${X} ${D}${name}: ${res.out.split("\n")[0]}${X}`);
          allOk = false;
          break;
        }
        patchOutcome = "applied";
      }
      if (allOk) {
        if (patchOutcome !== "already" && patchOutcome !== "pending") patchOutcome = "applied";
        if (patchOutcome !== "already") {
          console.log(`  ${label.padEnd(22)} ${G}${CHECK_ONLY ? "可应用" : "已应用"}${X}`);
        }
      } else {
        failed += 1;
        failures.push(p.id);
      }
    }
  }

  // 3) verify commands — implementation assertions, not proof that a patch was applied or replayed.
  for (const v of p.verify || []) {
    const r = sh(v);
    if (!r.ok) {
      console.log(`  ${"".padEnd(22)} ${R}验证失败${X} ${D}${v}${X}`);
      failed += 1; failures.push(`${p.id}:verify`);
    }
  }

  if (p.type === "patch" && patchOutcome) outcomes[patchOutcome] += 1;
}

console.log("=".repeat(64));
if (failed > 0) {
  console.log(`${Y}${failed} 项需要人工处理：${failures.join(", ")}${X}`);
  console.log(`${D}提示：单个补丁失败不影响其它功能域，按 manifest 的 desc 定位后手工修正即可。${X}\n`);
  process.exit(1);
}
if (VERIFY_ONLY) {
  console.log(`${G}全部 ${patches.length} 项实现断言通过（未验证补丁能否重放）${X}\n`);
  process.exit(0);
}
if (outcomes.applied + outcomes.already + (CHECK_ONLY ? outcomes.pending : 0) === 0) {
  console.log(`${Y}没有补丁可应用，也没有补丁已存在${X}\n`);
  process.exit(1);
}
console.log(`${G}补丁可应用 ${outcomes.applied} 项${X}，${D}已在工作区 ${outcomes.already} 项${X}${CHECK_ONLY ? `，${D}待应用 ${outcomes.pending} 项${X}` : ""}`);
console.log(`${D}实现断言全部通过；${CHECK_ONLY ? "实际重放" : "干净上游基线重放"}请运行 node scripts/verify-patch-restore.mjs${X}\n`);
process.exit(0);
