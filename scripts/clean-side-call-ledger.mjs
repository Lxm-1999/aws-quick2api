#!/usr/bin/env node
// Remove client side-call turns (ZCode goal verifier / memory extractor) that were recorded into
// session-ledger.json before the gateway learned to skip them (`turn.sideCall`).
//
// Usage:  node scripts/clean-side-call-ledger.mjs [path/to/session-ledger.json] [--apply]
// Default is a dry run. STOP THE GATEWAY before --apply: a running gateway rewrites the file from memory.
//
// Only turns that START with a side-call prompt are removed (plus the short reply that follows).
// Turns that merely mention those phrases (first user instruction, a user's /goal, ...) are kept.
import fs from "node:fs";

const args = process.argv.slice(2);
const apply = args.includes("--apply");
const file = args.find((a) => !a.startsWith("--")) ?? "session-ledger.json";

const STARTS = ["Verify whether the active session goal", "You are now acting as the memory extract"];
const isSidePrompt = (t) => t.role === "user" && STARTS.some((s) => String(t.text).trimStart().startsWith(s));
const isSideReply = (t) => {
  if (!t || t.role !== "assistant") return false;
  const x = String(t.text).trim();
  return x.startsWith('{"passed"') || /Nothing to save/.test(x) || (x.length < 400 && /memory|Nothing/i.test(x));
};

const raw = fs.readFileSync(file, "utf8");
const ledger = JSON.parse(raw);
let removed = 0;
let removedChars = 0;
const keptReplies = [];

for (const c of ledger.conversations ?? []) {
  const drop = new Set();
  c.turns.forEach((t, i) => {
    if (!isSidePrompt(t)) return;
    drop.add(i);
    const next = c.turns[i + 1];
    if (isSideReply(next)) drop.add(i + 1);
    else if (next && next.role === "assistant") keptReplies.push(`${String(c.key).slice(-14)}#${i + 1}: ${JSON.stringify(String(next.text).slice(0, 60))}`);
  });
  if (drop.size === 0) continue;
  for (const i of drop) removedChars += String(c.turns[i].text).length;
  removed += drop.size;
  c.turns = c.turns.filter((_, i) => !drop.has(i)).map((t, i) => ({ ...t, index: i }));
  c.chars = c.turns.reduce((s, t) => s + String(t.text).length, 0);
  console.log(`${String(c.key).slice(-14)} removed=${drop.size} remaining=${c.turns.length}`);
}

console.log(`TOTAL removed=${removed} chars=${removedChars} mode=${apply ? "APPLY" : "DRY-RUN"}`);
for (const k of keptReplies) console.log("kept reply (not recognised as side-call):", k);

if (apply && removed > 0) {
  const indent = raw.startsWith("{\n") ? 2 : undefined;
  fs.writeFileSync(`${file}.tmp`, JSON.stringify(ledger, null, indent));
  fs.renameSync(`${file}.tmp`, file);
  console.log("written", file);
}
