/**
 * 验证 24-local-surface 补丁真的是"保险"：在干净的 v0.1.30 树上重放，
 * 要求还原出的文件与当前工作区逐字节一致。全程只读仓库（git archive 导出到临时目录）。
 *
 *   node .local-fixes/verify-restore-roundtrip.mjs
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execSync } from "node:child_process";

const BASELINE = process.env.BASELINE_REF || "v0.1.30";
const PATCH_DIR = "patches/24-local-surface";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "restore-rt-"));
console.log(`baseline=${BASELINE}  tmp=${tmp}`);

// 1. 只读导出基线树：git archive 出 tar 流，用纯 JS 解析（不依赖系统 tar/patch，
//    Windows + Git-Bash 的路径转义坑太多）。
import { spawnSync } from "node:child_process";
const tarBuf = execSync(`git archive --format=tar ${BASELINE}`, { maxBuffer: 512 * 1024 * 1024 });

/** 极简 tar 解包：只处理 ustar 常规文件，足够 git archive 的输出。 */
function untarInto(buf, destDir) {
  let off = 0;
  const readStr = (o, len) => buf.subarray(o, o + len).toString("utf8").replace(/\0.*$/, "");
  const readOct = (o, len) => {
    const s = readStr(o, len).trim();
    return s ? parseInt(s, 8) : 0;
  };
  let count = 0;
  while (off + 512 <= buf.length) {
    const name = readStr(off, 100);
    if (!name) { off += 512; continue; }          // 结束块
    const size = readOct(off + 124, 12);
    const type = readStr(off + 156, 1) || "0";
    const prefix = readStr(off + 345, 155);
    const full = prefix ? `${prefix}/${name}` : name;
    const dataStart = off + 512;
    if (type === "0" || type === "") {
      const target = path.join(destDir, full);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, buf.subarray(dataStart, dataStart + size));
      count += 1;
    }
    off = dataStart + Math.ceil(size / 512) * 512;
  }
  return count;
}
const fileCount = untarInto(tarBuf, tmp);
console.log(`1) 基线树已导出（${fileCount} 个文件）`);

// 2. 收集补丁涉及的目标文件
const targets = new Set();
for (const f of fs.readdirSync(PATCH_DIR)) {
  if (!f.endsWith(".patch")) continue;
  const body = fs.readFileSync(path.join(PATCH_DIR, f), "utf8");
  for (const m of body.matchAll(/^\+\+\+ b\/(.+)$/gm)) targets.add(m[1].trim());
}
console.log(`2) 补丁涉及 ${targets.size} 个目标文件`);

// 3. 在导出树里应用补丁：先 git init 让 git apply 能解析路径，再逐个应用。
execSync("git init -q && git add -A && git -c user.email=a@b -c user.name=t commit -qm baseline", {
  cwd: tmp, shell: process.env.ComSpec || "cmd.exe", stdio: "pipe",
});
let applied = 0;
const failed = [];
for (const f of fs.readdirSync(PATCH_DIR).filter((x) => x.endsWith(".patch"))) {
  const abs = path.resolve(PATCH_DIR, f);
  const r = spawnSync("git", ["apply", "-p1", abs], { cwd: tmp, stdio: "pipe" });
  if (r.status === 0) applied += 1;
  else failed.push(`${f}: ${String(r.stderr || "").slice(0, 200)}`);
}
console.log(`3) 应用成功 ${applied} 个，失败 ${failed.length} 个`);
for (const f of failed) console.log(`   FAIL ${f}`);

// 4. 逐文件比对：导出树 vs 当前工作区
const diff = [];
for (const t of targets) {
  const a = path.join(tmp, t);
  const b = path.resolve(t);
  if (!fs.existsSync(a)) { diff.push(`${t}: 补丁未生成该文件`); continue; }
  if (!fs.existsSync(b)) { diff.push(`${t}: 工作区缺失`); continue; }
  const na = fs.readFileSync(a, "utf8").replace(/\r\n/g, "\n");
  const nb = fs.readFileSync(b, "utf8").replace(/\r\n/g, "\n");
  if (na !== nb) {
    const la = na.split("\n"), lb = nb.split("\n");
    let i = 0;
    while (i < Math.min(la.length, lb.length) && la[i] === lb[i]) i += 1;
    diff.push(`${t}: 第 ${i + 1} 行起不一致 (导出 ${la[i]?.slice(0, 60) ?? "EOF"} | 工作区 ${lb[i]?.slice(0, 60) ?? "EOF"})`);
  }
}
console.log(`4) 内容比对：一致 ${targets.size - diff.length} / ${targets.size}`);
for (const d of diff) console.log(`   DIFF ${d}`);

fs.rmSync(tmp, { recursive: true, force: true });
const ok = failed.length === 0 && diff.length === 0;
console.log(`\n结论：${ok ? "PASS 补丁可在干净基线上完整还原当前源码" : "FAIL 无法完整还原"}`);
process.exitCode = ok ? 0 : 1;
