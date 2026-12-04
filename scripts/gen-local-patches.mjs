#!/usr/bin/env node
/**
 * Regenerate the whole local patch set from the working tree.
 *
 * WHY: every source edit invalidates the patch that is supposed to reproduce it. Remembering to
 * re-run this by hand after each fix is exactly the kind of step that gets skipped, and the result
 * is a patch set that silently no longer matches the code (this happened twice during review).
 * So: edit → `node scripts/gen-local-patches.mjs` → `node scripts/verify-patch-restore.mjs`.
 *
 * One domain per file, no file in two domains, so a patch that fails to apply names the broken
 * feature instead of "the merge failed".
 *
 *   node scripts/gen-local-patches.mjs            # regenerate (UPSTREAM=v0.1.32 by default)
 *   UPSTREAM=v0.1.33 node scripts/gen-local-patches.mjs
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execSync, spawnSync } from "node:child_process";

// Default baseline must be the upstream tag we actually build on. It was hardcoded to v0.1.30 while
// the project had already moved to v0.1.32, so regenerating silently rebuilt every patch against the
// OLD tag: the diff then contained upstream's own v0.1.31→v0.1.32 changes, and the result "passed"
// only because it replayed the whole upgrade as if it were a local customisation.
const UP = process.env.UPSTREAM || process.env.UP || "v0.1.32";
const OUT = path.resolve("patches");

// 每个文件只归属一个域：补丁之间不重叠，因此互不依赖、可独立应用、失败即定位。
const DOMAINS = [
  { id: "30-memory-ledger", desc: "会话账本 / 上下文压缩器 / 会话键 / 项目作用域 / 上下文预算", match: [
    /^src\/core\/session-ledger\.ts$/, /^src\/core\/replay-planner\.ts$/, /^src\/core\/context-compactor\.ts$/,
    /^src\/core\/conversation-key\.ts$/, /^src\/core\/project-scope\.ts$/,
    /^src\/core\/session-affinity\.ts$/, /^src\/core\/context-budget\.ts$/, /^src\/core\/workspace-roots\.ts$/,
    /^test\/session-ledger\.test\.ts$/, /^test\/replay-planner\.test\.ts$/, /^test\/context-compactor\.test\.ts$/,
    /^test\/context-summarization\.test\.ts$/,
    /^test\/ledger-.*\.test\.ts$/, /^test\/conversation-key\.test\.ts$/, /^test\/project-scope\.test\.ts$/,
    /^test\/context-budget\.test\.ts$/,
  ]},
  { id: "31-local-tools", desc: "outpost 本地工具通道 / 工具闭环 / 工具桥接 / 提示管道 / 客户端画像", match: [
    /^src\/aws-quick\//, /^src\/core\/local-tool-loop\.ts$/, /^src\/core\/tool-bridge\.ts$/, /^src\/core\/tool-merge\.ts$/,
    /^src\/core\/prompt-pipeline\.ts$/, /^src\/core\/media-utils\.ts$/, /^src\/core\/system-prompt-strategies\.ts$/,
    /^src\/core\/turn-frame-builder\.ts$/, /^src\/core\/turn-attachment-builder\.ts$/,
    /^src\/utils\/proxy-agent\.ts$/,
    /^src\/core\/client-profiles\.ts$/, /^src\/core\/tool-call-normalizer\.ts$/, /^src\/core\/gateway-powershell\.ts$/,
    // Upstream v0.1.32 decomposed tool-bridge.ts into modules; task-lane / execution-lanes /
    // scheduled-anchor are the Opus 5.5 task-channel implementation.
    /^src\/core\/tool-bridge\/.*\.ts$/, /^src\/core\/task-lane\.ts$/, /^src\/core\/execution-lanes\.ts$/,
    /^src\/aws-quick\/scheduled-anchor\.ts$/, /^test\/task-lane\.test\.ts$/,
    // Warm-turn roster for gateway-run tools on the Opus 5.5 task channel.
    /^test\/task-lane-warm-gateway-run-tools\.test\.ts$/,
    /^test\/local-tool-loop\.test\.ts$/, /^test\/outpost-.*\.test\.ts$/, /^test\/zcode-.*\.test\.ts$/,
    /^test\/tool-bridge-injection-switch\.test\.ts$/, /^test\/gateway-powershell\.test\.ts$/,
    /^test\/prompt-pipeline.*\.test\.ts$/,
    /^test\/v01.*hardening\.test\.ts$/, /^scripts\/verify-mixed-tool-loop\.mjs$/,
  ]},
  { id: "32-workspace-aux", desc: "工作区同步 / 配置项 / 配置导出 / 密钥池", match: [
    /^src\/core\/workspace-sync.*\.ts$/, /^src\/core\/config\.ts$/,
    /^src\/core\/config-export\.ts$/,
    /^src\/core\/key-pool\.ts$/, /^src\/core\/pool-state-store\.ts$/, /^src\/core\/warm-session-pool\.ts$/,
    /^src\/services\/quota-service\.ts$/,
    /^test\/workspace-sync.*\.test\.ts$/,
    /^test\/pool-state-store\.test\.ts$/, /^test\/config-env-persistence\.test\.ts$/,
    /^test\/env-first-write-backup\.test\.ts$/, /^test\/config-export\.test\.ts$/,
    /^test\/switchable-settings-bridge\.test\.ts$/,
    /^test\/quota-window-overage-and-hash-stability\.test\.ts$/,
    /^\.env\.example$/,
  ]},
  { id: "33-console", desc: "管理台三页 UI / 管理接口 / 管理鉴权 / 服务端接线", match: [
    /^src\/web\//, /^src\/server\.ts$/, /^src\/core\/engine\.ts$/, /^src\/core\/types\.ts$/,
    /^src\/core\/turn-stream-runner\.ts$/, /^src\/services\/request-logger\.ts$/,
    /^test\/console-.*\.test\.ts$/, /^test\/aws-quick\.test\.ts$/, /^test\/gateway-drain\.test\.ts$/,
    /^test\/project-auto-register\.test\.ts$/, /^test\/allowed-folders-root\.test\.ts$/, /^test\/patch-set-consistency\.test\.ts$/,
    /^test\/patch-scripts\.test\.ts$/, /^test\/admin-security-round3\.test\.ts$/,
  ]},
  { id: "34-infra-fs", desc: "持久化原子写与重试 / 崩溃自恢复 / 上游错误分类 / UA 分类", match: [
    /^src\/bootstrap\.ts$/, /^src\/core\/fs-.*\.ts$/, /^src\/core\/upstream-errors\.ts$/, /^src\/core\/recovery-decision\.ts$/, /^src\/core\/atomic-store\.ts$/, /^src\/core\/durable-write\.ts$/, /^src\/core\/env\.ts$/,
    /^src\/core\/turn-protocol-state\.ts$/, /^src\/services\/self-updater\.ts$/,
    /^src\/services\/client-keys\.ts$/, /^src\/services\/model-access\.ts$/, /^src\/services\/model-catalog\.ts$/, /^src\/services\/usage-ledger\.ts$/,
    /^src\/utils\//, /^src\/protocols\//,
    /^test\/fs-.*\.test\.ts$/, /^test\/secret-state-acl\.test\.ts$/, /^test\/bootstrap-.*\.test\.ts$/, /^test\/upstream-error.*\.test\.ts$/, /^test\/durable-write\.test\.ts$/,
    /^test\/user-agent-.*\.test\.ts$/, /^test\/side-call-.*\.test\.ts$/, /^test\/turn-protocol-.*\.test\.ts$/,
    /^test\/(approval|auto-install|graph-auth|permission)-.*\.test\.ts$/, /^test\/task-wait-progress\.test\.ts$/,
    // The refusal-retry path belongs with upstream error classification, not the tool loop: its
    // trigger is an error code and it ships alongside upstream-errors.ts.
    /^test\/refusal-retry\.test\.ts$/, /^test\/outpost-lock-and-cache\.test\.ts$/,
    /^test\/session-affinity\.test\.ts$/, /^test\/session-affinity-persistence\.test\.ts$/, /^test\/recovery-decision\.test\.ts$/, /^test\/client-key-token-budget\.test\.ts$/,
    // Cross-cutting wiring guards: client-key budget release.
    /^test\/audit-wiring-fixes\.test\.ts$/,
    // Quarantined v0.1.30-era tests: kept for reference and re-porting, NOT part of the active
    // suite (upstream v0.1.32 ships only 4 test files, so these no longer compile against it).
    /^test-legacy-v0130\//,
  ]},
  { id: "35-docs-scripts", desc: "文档 / 运维脚本 / gitignore", match: [
    /^docs\//, /^scripts\//, /^README\.md$/, /^\.gitignore$/,
    // CI workflow and lockfile are operational, not source behaviour.
    /^\.github\//, /^package-lock\.json$/,
    // package.json carries the operational entry points (build/test/stress) for those scripts.
    /^package\.json$/,
  ]},
];

// Working tree, not just HEAD: a fix that is not committed yet still has to be replayable.
// `git diff` alone omits UNTRACKED files (that is how a brand-new test file went missing), so the
// untracked set is merged in explicitly as additions.
const files = execSync(`git diff --name-status ${UP} -- . ":(exclude)patches/"`, { encoding: "utf8" })
  .trim().split("\n").filter(Boolean).map((l) => { const [st, ...rest] = l.split("\t"); return { st, f: rest.join("\t") }; });
const tracked = new Set(files.map((x) => x.f));
const untracked = execSync(`git ls-files --others --exclude-standard -- . ":(exclude)patches/"`, { encoding: "utf8" })
  .trim().split("\n").filter(Boolean).filter((f) => !f.startsWith("tmp-") && !f.startsWith(".local-fixes/") && !/\.tmp\.(txt|js|html)$/.test(f));
for (const f of untracked) if (!tracked.has(f)) files.push({ st: "A", f });
if (untracked.length) console.log(`新增未跟踪文件 ${untracked.length} 个已纳入`);

const buckets = new Map(DOMAINS.map((d) => [d.id, []]));
const orphans = [];
for (const { st, f } of files) {
  const d = DOMAINS.find((x) => x.match.some((m) => m.test(f)));
  if (d) buckets.get(d.id).push({ st, f }); else orphans.push(f);
}
console.log(`总文件 ${files.length}；未归类 ${orphans.length}`);
for (const o of orphans) console.log(`   ? ${o}`);
if (orphans.length > 0) { console.error("FAIL: 有文件未归类，拒绝生成不完整补丁集"); process.exit(1); }

// Scratch tree lives under the OS temp dir: a stale copy inside the repo would be picked up as an
// untracked source file and, worse, survive a `git clean` and confuse the next run.
const base = fs.mkdtempSync(path.join(os.tmpdir(), "gen-patches-"));
const tar = execSync(`git archive --format=tar ${UP}`, { maxBuffer: 1 << 29 });
(function untar(buf, dest) {
  let off = 0;
  const s = (o, l) => buf.subarray(o, o + l).toString("utf8").replace(/\0.*$/, "");
  const oct = (o, l) => { const v = s(o, l).trim(); return v ? parseInt(v, 8) : 0; };
  while (off + 512 <= buf.length) {
    const name = s(off, 100); if (!name) { off += 512; continue; }
    const size = oct(off + 124, 12), type = s(off + 156, 1) || "0", pre = s(off + 345, 155);
    const full = pre ? `${pre}/${name}` : name;
    if (type === "0" || type === "") {
      const t = path.join(dest, full);
      fs.mkdirSync(path.dirname(t), { recursive: true });
      fs.writeFileSync(t, buf.subarray(off + 512, off + 512 + size));
    }
    off = off + 512 + Math.ceil(size / 512) * 512;
  }
})(tar, base);
const SH = process.env.ComSpec || "cmd.exe";
execSync("git init -q && git add -A && git -c user.email=a@b -c user.name=t commit -qm up", { cwd: base, shell: SH, stdio: "pipe" });

const summary = [];
for (const d of DOMAINS) {
  const list = buckets.get(d.id);
  if (list.length === 0) continue;
  // 硬重置回纯 upstream：连 index 一起重置，否则上一轮暂存会累积进下一轮 diff。
  execSync("git reset -q --hard HEAD && git clean -qfdx", { cwd: base, shell: SH, stdio: "pipe" });
  for (const { st, f } of list) {
    const dst = path.join(base, f);
    if (st === "D") { if (fs.existsSync(dst)) fs.rmSync(dst); continue; }
    const src = path.resolve(f);
    if (!fs.existsSync(src)) { console.log(`   ! worktree missing ${f}`); continue; }
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.copyFileSync(src, dst);
  }
  execSync("git add -A", { cwd: base, shell: SH, stdio: "pipe" });
  const p = spawnSync("git", ["diff", "--cached", "--no-color"], { cwd: base, maxBuffer: 1 << 29 });
  fs.mkdirSync(path.join(OUT, d.id), { recursive: true });
  const file = path.join(OUT, d.id, `${d.id}.patch`);
  fs.writeFileSync(file, p.stdout);
  summary.push({ id: d.id, desc: d.desc, files: list.length, bytes: p.stdout.length });
  console.log(`${d.id.padEnd(20)} files=${String(list.length).padStart(3)} bytes=${p.stdout.length}`);
}

// Keep the manifest's per-domain file counts in sync: they were wrong twice during review, and a
// stale count makes the README and the manifest disagree with reality.
const manifestPath = path.join(OUT, "manifest.json");
if (fs.existsSync(manifestPath)) {
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  const byId = new Map(summary.map((s) => [s.id, s.files]));
  let changed = false;
  for (const p of manifest.patches) {
    const n = byId.get(p.id);
    if (typeof n === "number" && p.files !== n) { p.files = n; changed = true; }
  }
  if (manifest.baseline !== UP) { manifest.baseline = UP; changed = true; }
  if (changed) {
    fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
    console.log("manifest.json 的文件数与 baseline 已同步");
  }
}

fs.rmSync(base, { recursive: true, force: true });
console.log(`\n下一步：node scripts/verify-patch-restore.mjs  （在干净 ${UP} 上逐字节验证）`);
