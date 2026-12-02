/**
 * 收编前置审计：每个补丁域 × 每个文件 → 是否在源码 / 是否被 git 跟踪 / 副本是否一致。
 * 只读，不改任何文件、不动 git 状态。
 */
import fs from "node:fs";
import { execSync } from "node:child_process";

const manifest = JSON.parse(fs.readFileSync("patches/manifest.json", "utf8"));
const tracked = new Set(
  execSync("git ls-files", { encoding: "utf8" }).split("\n").filter(Boolean).map((p) => p.replace(/\\/g, "/")),
);
const modified = new Set(
  execSync("git status --porcelain", { encoding: "utf8" })
    .split("\n")
    .filter((l) => /^ M|^M|^MM/.test(l))
    .map((l) => l.slice(3).trim().replace(/\\/g, "/")),
);

const rows = [];
for (const p of manifest.patches) {
  const fileMap = p.files || {};
  const srcPaths = Object.keys(fileMap);
  const detail = [];
  let newOnly = true;
  let allPresent = true;
  let allSame = true;
  for (const src of srcPaths) {
    const exists = fs.existsSync(src);
    const isTracked = tracked.has(src.replace(/\\/g, "/"));
    if (isTracked) newOnly = false;
    if (!exists) allPresent = false;
    const copy = `patches/${p.id}/${fileMap[src]}`;
    let same = "n/a";
    if (exists && fs.existsSync(copy)) {
      same = fs.readFileSync(src, "utf8").replace(/\r\n/g, "\n") === fs.readFileSync(copy, "utf8").replace(/\r\n/g, "\n");
      if (!same) allSame = false;
    }
    detail.push(`${src} tracked=${isTracked ? "Y" : "n"} exists=${exists ? "Y" : "n"} copy=${same === "n/a" ? "-" : same ? "ok" : "DIFF"}`);
  }
  rows.push({
    id: p.id,
    type: p.type,
    files: srcPaths.length,
    newOnly: p.type === "copy" && newOnly,
    allPresent,
    allSame,
    detail,
  });
}

console.log("=== 补丁域清单 ===");
for (const r of rows) {
  const kind = r.type === "copy" ? (r.newOnly ? "新增文件" : "COPY-混合") : "改上游文件";
  console.log(
    `${r.id.padEnd(24)} ${kind.padEnd(10)} files=${String(r.files).padStart(2)} present=${r.allPresent ? "Y" : "n"} copy=${r.allSame ? "ok" : "DIFF"}`,
  );
  if (process.argv.includes("--detail")) for (const d of r.detail) console.log(`    ${d}`);
}

const patchType = rows.filter((r) => r.type !== "copy");
const copyNew = rows.filter((r) => r.newOnly);
const copyMixed = rows.filter((r) => r.type === "copy" && !r.newOnly);
console.log("\n=== 分类小结 ===");
console.log(`改上游文件(必须等提交才能退休): ${patchType.length} 项 → ${patchType.map((r) => r.id).join(", ")}`);
console.log(`纯新增文件(可安全退休): ${copyNew.length} 项 → ${copyNew.map((r) => r.id).join(", ")}`);
console.log(`新增+改上游混合(需拆): ${copyMixed.length} 项 → ${copyMixed.map((r) => r.id).join(", ") || "无"}`);

// 未被任何补丁覆盖的已修改上游文件 —— 升级时会真丢
const covered = new Set();
for (const p of manifest.patches) {
  // copy 类型：files 的键就是目标路径
  for (const src of Object.keys(p.files || {})) covered.add(src.replace(/\\/g, "/"));
  // patch 类型：从 diff 文件的 +++ b/ 行解析目标
  const fp = p.files_to_patch || (p.file ? [p.file] : []);
  for (const f of fp) {
    try {
      const body = fs.readFileSync(`patches/${p.id}/${f}`, "utf8");
      for (const m of body.matchAll(/^\+\+\+ b\/(.+)$/gm)) covered.add(m[1].trim());
    } catch { /* 缺失补丁文件跳过 */ }
  }
}
const uncovered = [...modified].filter((f) => !covered.has(f) && !f.startsWith(".local-fixes/") && !f.startsWith("patches/"));
console.log("\n=== 已修改但没有任何补丁覆盖的上游文件 ===");
console.log(uncovered.length ? uncovered.join("\n") : "(无)");
