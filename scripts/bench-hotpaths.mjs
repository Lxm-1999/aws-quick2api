#!/usr/bin/env node
/**
 * Offline CPU Hot-Path Benchmark (`aws-quick2api`).
 *
 * Crisp, zero-dependency, ~1-5s offline micro-benchmark suite covering the 5 critical
 * CPU hot paths without any upstream network calls, accounts, or credentials:
 *   B1. `whitelist_cold_26k`            — `extractWhitelistClientSystemPrompt` cold parse on a 26KB Claude Code shell
 *   B2. `whitelist_lru_hit`             — `extractWhitelistClientSystemPrompt` SHA-256 LRU cache hit on the same 26KB shell
 *   B3. `whitelist_redos_5mb`           — Worst-case 5MB adversarial floods (`Contents of`, unclosed `<RULE[...]>`, Turkish `İ`, `</rules>`)
 *   B4. `stream_tool_filter_escapes`    — `StreamingToolCallFilter` 3-char chunk streaming with regex, Windows paths & `\u00e9` across 2 parallel calls
 *   B5. `tool_schema_budget_50_and_700` — `buildToolBridgePrompt` 50 verbose MCP tools + 22KB system prompt AND 700-tool binary-search truncation
 *
 * Usage:
 *   npm run build
 *   node scripts/bench-hotpaths.mjs
 *   node scripts/bench-hotpaths.mjs --strict --json-out ./bench-hotpaths.json
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath, pathToFileURL } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, "..");
const DIST_SRC = path.join(REPO_ROOT, "dist", "src");

const WIRE_BUDGET_CEILING = 44_000;

function printHelp() {
  console.log(`
aws-quick2api Offline CPU Hot-Path Benchmark (5 Hot Paths)

Usage:
  node scripts/bench-hotpaths.mjs [options]

Options:
  --json-out <path>    Write structured benchmark report JSON to file
  --strict             Exit non-zero (1) if any benchmark breaches its hard latency ceiling
  -h, --help           Show this help message

Benchmarks:
  B1  whitelist_cold_26k             26KB Claude Code shell + CLAUDE.md + ToolSearch + skills (cache-busted cold parse)
  B2  whitelist_lru_hit              Same 26KB Claude Code shell hitting SHA-256 LRU cache
  B3  whitelist_redos_5mb            5MB Contents-of + 5MB unclosed <RULE[...]> + Turkish İ + </rules> (hard max < 100ms)
  B4  stream_tool_filter_escapes     StreamingToolCallFilter 3-char chunks with regex, Windows paths & \\u00e9 (2 parallel calls)
  B5  tool_schema_budget_50_and_700  buildToolBridgePrompt 50 verbose tools (+22KB sys) & 700-tool truncation (<= 44,000B wire)
`.trim());
}

function parseArgs(argv) {
  const opts = {
    jsonOut: "",
    strict: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "-h" || arg === "--help") {
      opts.help = true;
    } else if (arg === "--strict") {
      opts.strict = true;
    } else if (arg === "--json-out") {
      const next = argv[++i];
      if (!next || next.startsWith("-")) {
        throw new Error("Missing value for --json-out <path>");
      }
      opts.jsonOut = next;
    } else if (arg.startsWith("--json-out=")) {
      const val = arg.slice("--json-out=".length);
      if (!val) throw new Error("Missing value for --json-out=<path>");
      opts.jsonOut = val;
    } else {
      throw new Error(`Unknown argument: ${arg}. Run with --help for usage.`);
    }
  }
  return opts;
}

function ensureBuiltDist() {
  const required = [
    "core/system-prompt-strategies.js",
    "core/tool-bridge.js",
    "core/media-utils.js",
  ];
  for (const rel of required) {
    const full = path.join(DIST_SRC, rel);
    if (!fs.existsSync(full)) {
      throw new Error(
        `Missing build output at ${full}. Run 'npm run build' first before running scripts/bench-hotpaths.mjs.`,
      );
    }
  }
}

async function importDist(relPath) {
  return import(pathToFileURL(path.join(DIST_SRC, relPath)).href);
}

function roundMs(n) {
  return Math.round(n * 1000) / 1000;
}

function percentile(sorted, p) {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
}

function computeStats(samples) {
  const sorted = [...samples].sort((a, b) => a - b);
  const totalMs = samples.reduce((acc, v) => acc + v, 0);
  const meanMs = samples.length > 0 ? totalMs / samples.length : 0;
  const p50Ms = percentile(sorted, 50);
  const p95Ms = percentile(sorted, 95);
  const maxMs = sorted.length > 0 ? sorted[sorted.length - 1] : 0;
  const opsPerSec = totalMs > 0 ? (samples.length * 1000) / totalMs : 0;
  return {
    iterations: samples.length,
    p50Ms: roundMs(p50Ms),
    p95Ms: roundMs(p95Ms),
    maxMs: roundMs(maxMs),
    meanMs: roundMs(meanMs),
    totalMs: roundMs(totalMs),
    opsPerSec: Math.round(opsPerSec * 10) / 10,
  };
}

function formatMs(ms) {
  if (ms < 1) return `${ms.toFixed(3)}ms`;
  if (ms < 10) return `${ms.toFixed(2)}ms`;
  return `${ms.toFixed(1)}ms`;
}

function formatOps(ops) {
  if (ops >= 10_000) return `${Math.round(ops)}/s`;
  if (ops >= 100) return `${Math.round(ops)}/s`;
  return `${ops.toFixed(1)}/s`;
}

function formatKb(bytes) {
  return `${(bytes / 1024).toFixed(1)}KB`;
}

function assert(cond, msg) {
  if (!cond) throw new Error(`Invariant failed: ${msg}`);
}

/**
 * Build a realistic ~26KB Claude Code shell containing:
 * - Claude Code identity & environment lines
 * - Heavy IDE boilerplate sections (# Doing tasks, # Using your tools, # Tone and style, # Output efficiency)
 * - Project `CLAUDE.md` with `# Build`, `# Environment setup`, `# System design`
 * - Deferred `ToolSearch` index
 * - Built-in + custom `Skill` tool entries
 */
function buildRealistic26kClaudeShell(nonce = "base") {
  const envSection = [
    "You are Claude Code, Anthropic's official CLI for Claude.",
    "Primary working directory: /workspace/demo-service",
    "Platform: linux",
    "OS Version: Linux 6.8.0",
    "Shell: bash",
    "Is directory a git repo: Yes",
    "Today's date: 2026-01-15",
    `Session nonce: ${nonce}`,
  ].join("\n");

  const boilerplateParagraph =
    "Follow strict repository hygiene when editing files, verifying diffs, avoiding unnecessary speculative abstractions, " +
    "checking existing helper conventions, keeping command output concise, and preferring dedicated file tools over shell redirections. " +
    "Always inspect surrounding call sites before altering exported interfaces or runtime configuration defaults.";

  const doingTasks = [
    "# Doing tasks",
    ...Array.from(
      { length: 20 },
      (_, i) => `- Task guideline ${i + 1}: ${boilerplateParagraph}`,
    ),
  ].join("\n");

  const usingTools = [
    "# Using your tools",
    ...Array.from(
      { length: 22 },
      (_, i) => `- Tool rule ${i + 1}: Prefer targeted reads and scoped searches before running full test suites. ${boilerplateParagraph}`,
    ),
  ].join("\n");

  const claudeMd = [
    "Contents of /workspace/demo-service/CLAUDE.md:",
    "# Build",
    "Run `npm run build` and `npm test` before proposing release tags. Marker: CLAUDE_MD_KEEP.",
    "",
    "# Environment setup",
    "Set NODE_ENV=test and keep local fixtures deterministic with zero network calls. Marker: ENV_SETUP_KEEP.",
    "",
    "# System design",
    "Keep protocol adapters decoupled from transport clients. Preserve streaming JSON repair invariants. Marker: SYS_DESIGN_KEEP.",
    ...Array.from(
      { length: 12 },
      (_, i) => `- Convention ${i + 1}: Keep module boundaries explicit, validate inputs at boundaries, and avoid leaking internal stack traces.`,
    ),
  ].join("\n");

  const outputEfficiency = [
    "# Output efficiency",
    ...Array.from(
      { length: 12 },
      (_, i) => `- Concise output directive ${i + 1}: Avoid repeating large unmodified blocks or verbose step narration. ${boilerplateParagraph}`,
    ),
  ].join("\n");

  const toolSearch = [
    "The following deferred tools are now available via ToolSearch:",
    ...Array.from(
      { length: 20 },
      (_, i) => `- mcp__workspace_hub__service_action_${String(i + 1).padStart(2, "0")}`,
    ),
  ].join("\n");

  const skills = [
    "The following skills are available for use with the Skill tool:",
    "- simplify: Review changed code for reuse, quality, and efficiency, then fix issues found.",
    "- keybindings-help: Customize keyboard shortcuts and chord bindings.",
    "- release-verify: Validate deterministic offline test matrices and schema budgets prior to tagging.",
    "- schema-audit: Inspect OpenAPI and JSON Schema compatibility across gateway protocol adapters.",
    "- perf-triage: Profile local CPU hot paths and compare p50/p95/max latencies against soft budgets.",
  ].join("\n");

  return [
    envSection,
    doingTasks,
    usingTools,
    claudeMd,
    outputEfficiency,
    toolSearch,
    skills,
  ].join("\n\n");
}

function makeVerboseMcpTool(idx, salt = 0) {
  return {
    name: `mcp__workspace_service__execute_action_${idx}`,
    description:
      `Execute detailed workspace action #${idx} (rev ${salt}) with input validation, atomic rollback, ` +
      `and structured telemetry reporting across repository modules.`,
    inputSchema: {
      type: "object",
      properties: {
        target_path: {
          type: "string",
          description: `Absolute or workspace-relative file path for action #${idx} target.`,
        },
        mode: {
          type: "string",
          enum: ["dry_run", "apply", "verify"],
          description: `Execution mode controlling dry-run vs apply behavior for action #${idx}.`,
        },
        extra_flags: {
          type: "string",
          description: `Optional comma-separated flags for tuning action #${idx} execution.`,
        },
        timeout_ms: {
          type: "number",
          description: `Maximum wall-clock timeout in milliseconds for action #${idx}.`,
        },
      },
      required: ["target_path", "mode"],
    },
  };
}

function runBenchmark(spec) {
  const { id, warmup, iterations, softBudgetMs, hardCeilingMs, ceilingMetric = "p95Ms", setup, run, summarize } = spec;
  const ctx = setup ? setup() : undefined;

  for (let i = 0; i < warmup; i += 1) {
    run(i, true, ctx);
  }

  const samples = new Array(iterations);
  let lastMeta = null;
  for (let i = 0; i < iterations; i += 1) {
    const t0 = performance.now();
    lastMeta = run(i, false, ctx);
    samples[i] = performance.now() - t0;
  }

  const stats = computeStats(samples);
  const measuredMetric = ceilingMetric === "maxMs" ? stats.maxMs : stats.p95Ms;
  const hardBreached = measuredMetric > hardCeilingMs;
  const softBreached = stats.p95Ms > softBudgetMs || (ceilingMetric === "maxMs" && stats.maxMs > softBudgetMs);
  const status = hardBreached ? "FAIL" : softBreached ? "WARN" : "PASS";
  const detail = summarize ? summarize(lastMeta, stats) : "";

  return {
    id,
    status,
    ...stats,
    softBudgetMs,
    hardCeilingMs,
    ceilingMetric,
    softBreached,
    hardBreached,
    detail,
    meta: lastMeta,
  };
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    printHelp();
    return;
  }

  ensureBuiltDist();

  const { extractWhitelistClientSystemPrompt } = await importDist("core/system-prompt-strategies.js");
  const { buildToolBridgePrompt, StreamingToolCallFilter } = await importDist("core/tool-bridge.js");
  const { jsonStringUtf8Bytes } = await importDist("core/media-utils.js");

  const suiteStart = performance.now();
  const baseShell26k = buildRealistic26kClaudeShell("lru-fixed");
  const baseShellBytes = Buffer.byteLength(baseShell26k, "utf8");

  const benchmarks = [];

  // B1: Cold 26KB Claude Code shell parse (cache-busted every iteration)
  benchmarks.push(
    runBenchmark({
      id: "whitelist_cold_26k",
      warmup: 20,
      iterations: 200,
      softBudgetMs: 5,
      hardCeilingMs: 25,
      setup: () => {
        const warmupInputs = Array.from({ length: 20 }, (_, i) => buildRealistic26kClaudeShell(`cold-w-${i}`));
        const measuredInputs = Array.from({ length: 200 }, (_, i) => buildRealistic26kClaudeShell(`cold-m-${i}`));
        return { warmupInputs, measuredInputs };
      },
      run: (i, isWarmup, ctx) => {
        const input = isWarmup ? ctx.warmupInputs[i] : ctx.measuredInputs[i];
        const out = extractWhitelistClientSystemPrompt(input);
        assert(out.isForeignIdeWrapper === true, "B1 must detect Claude Code IDE wrapper");
        assert(out.text.includes("CLAUDE_MD_KEEP"), "B1 must preserve CLAUDE.md content");
        assert(out.text.includes("ENV_SETUP_KEEP"), "B1 must preserve # Environment setup inside CLAUDE.md");
        assert(out.text.includes("SYS_DESIGN_KEEP"), "B1 must preserve # System design inside CLAUDE.md");
        assert(out.text.includes("ToolSearch"), "B1 must preserve deferred ToolSearch block");
        assert(out.text.includes("release-verify"), "B1 must preserve custom workspace skills");
        assert(!out.text.includes("Concise output directive"), "B1 must drop # Output efficiency boilerplate");
        const outBytes = Buffer.byteLength(out.text, "utf8");
        assert(outBytes < baseShellBytes * 0.5, `B1 must significantly compact 26KB shell (got ${outBytes}B)`);
        return { inBytes: Buffer.byteLength(input, "utf8"), outBytes };
      },
      summarize: (meta) => {
        const pct = Math.round((1 - meta.outBytes / meta.inBytes) * 100);
        return `${formatKb(meta.inBytes)}->${formatKb(meta.outBytes)} (-${pct}% diet)`;
      },
    }),
  );

  // B2: Hot SHA-256 LRU cache hit on exact same 26KB shell
  benchmarks.push(
    runBenchmark({
      id: "whitelist_lru_hit",
      warmup: 50,
      iterations: 1000,
      softBudgetMs: 0.5,
      hardCeilingMs: 3,
      run: () => {
        const out = extractWhitelistClientSystemPrompt(baseShell26k);
        assert(out.isForeignIdeWrapper === true, "B2 LRU hit must preserve isForeignIdeWrapper");
        assert(out.text.includes("CLAUDE_MD_KEEP"), "B2 LRU hit must return cached CLAUDE.md block");
        return { inBytes: baseShellBytes, outBytes: Buffer.byteLength(out.text, "utf8") };
      },
      summarize: (meta) => `${formatKb(meta.inBytes)} SHA-256 LRU hit`,
    }),
  );

  // B3: Worst-case 5MB adversarial floods (Contents of flood + unclosed <RULE[...]> + Turkish İ + </rules>)
  benchmarks.push(
    runBenchmark({
      id: "whitelist_redos_5mb",
      warmup: 3,
      iterations: 18,
      softBudgetMs: 50,
      hardCeilingMs: 100,
      ceilingMetric: "maxMs",
      setup: () => {
        const contentsTail = "Contents of /repo/AGENTS.md:\nrule\n".repeat(160_000);
        const unclosedRuleTail = "<RULE[flood.md]>payload </rules>\n".repeat(162_000);
        const turkishHead =
          "İstanbul İleri İstatistik notu.\n" +
          "<RULE[z.md]>\nSee </rules> folder docs. KEEP_RULE_TAIL\n</RULE[z.md]>\n" +
          "<user_rules>\nKeep Turkish offset clean. KEEP_USER_RULES\n</user_rules>\n";

        const makePayload = (idx, tag) => {
          const variant = idx % 3;
          const nonce = `<!-- redos-${tag}-${idx} -->\n`;
          if (variant === 0) {
            return {
              kind: "contents_5mb",
              text: `You are Claude Code, Anthropic's official CLI for Claude.\n${nonce}${contentsTail}`,
            };
          }
          if (variant === 1) {
            return {
              kind: "unclosed_rule_turkish_5mb",
              text: `You are Claude Code, Anthropic's official CLI for Claude.\n${nonce}${turkishHead}${unclosedRuleTail}`,
            };
          }
          return {
            kind: "pure_unclosed_rule_5mb",
            text: `You are Claude Code, Anthropic's official CLI for Claude.\n${nonce}İstanbul İleri </rules>\n${unclosedRuleTail}`,
          };
        };

        const warmupInputs = Array.from({ length: 3 }, (_, i) => makePayload(i, "w"));
        const measuredInputs = Array.from({ length: 18 }, (_, i) => makePayload(i, "m"));
        const minPayloadBytes = Math.min(...measuredInputs.map((x) => Buffer.byteLength(x.text, "utf8")));
        assert(minPayloadBytes >= 5 * 1024 * 1024, `B3 payloads must be >= 5MiB (got ${minPayloadBytes}B)`);
        return { warmupInputs, measuredInputs, minPayloadBytes };
      },
      run: (i, isWarmup, ctx) => {
        const item = isWarmup ? ctx.warmupInputs[i] : ctx.measuredInputs[i];
        const out = extractWhitelistClientSystemPrompt(item.text);
        assert(out.isForeignIdeWrapper === true, `B3 (${item.kind}) must classify IDE wrapper`);
        if (item.kind === "contents_5mb") {
          assert(out.text.includes("rule"), "B3 contents_5mb must preserve extracted rule");
        } else if (item.kind === "unclosed_rule_turkish_5mb") {
          assert(out.text.includes("KEEP_RULE_TAIL"), "B3 literal </rules> must not truncate <RULE[...]>");
          assert(out.text.includes("KEEP_USER_RULES"), "B3 Turkish İ must not shift <user_rules> offsets");
          assert(!out.text.includes("</user_rules>"), "B3 closing </user_rules> tag must not leak");
        }
        return { minPayloadMb: (ctx.minPayloadBytes / (1024 * 1024)).toFixed(2), variants: 3 };
      },
      summarize: (meta) => `${meta.variants}x >=${meta.minPayloadMb}MB floods (O(n) max<100ms)`,
    }),
  );

  // B4: StreamingToolCallFilter 3-char chunks with bash regex, Windows paths & valid \u00e9 across 2 parallel calls
  benchmarks.push(
    runBenchmark({
      id: "stream_tool_filter_escapes",
      warmup: 30,
      iterations: 500,
      softBudgetMs: 2,
      hardCeilingMs: 10,
      setup: () => {
        const streamPayload =
          "Inspecting matches and files in parallel.\n" +
          String.raw`<tool_call>{"name":"Bash","arguments":{"command":"grep -E '\s+\d+' C:\users\dev\app.ts","label":"caf\u00e9"}}</tool_call>` +
          "\n" +
          String.raw`<tool_call>{"name":"Read","arguments":{"win_path":"C:\users\dev\app.ts","rel_path":"src\utils\index.ts","note":"caf\u00e9 \s+\d+"}}</tool_call>`;
        const chunks = [];
        for (let i = 0; i < streamPayload.length; i += 3) {
          chunks.push(streamPayload.slice(i, i + 3));
        }
        const allowed = new Set(["bash", "read"]);
        return { chunks, allowed, payloadBytes: Buffer.byteLength(streamPayload, "utf8") };
      },
      run: (_i, _isWarmup, ctx) => {
        const filter = new StreamingToolCallFilter(ctx.allowed);
        const deltaByIdx = new Map();
        const ends = [];

        const recordEvents = (events) => {
          for (const ev of events) {
            if (ev.kind === "tool_call_delta") {
              deltaByIdx.set(ev.index, (deltaByIdx.get(ev.index) || "") + ev.argumentsDelta);
            } else if (ev.kind === "tool_call_end") {
              ends.push(ev);
            }
          }
        };

        for (let c = 0; c < ctx.chunks.length; c += 1) {
          recordEvents(filter.feedIncremental(ctx.chunks[c]).events);
        }
        recordEvents(filter.flushIncremental().events);

        assert(ends.length === 2, `B4 expected 2 parallel tool calls, got ${ends.length}`);

        const parsed0 = JSON.parse(deltaByIdx.get(ends[0].index) || "");
        const parsed1 = JSON.parse(deltaByIdx.get(ends[1].index) || "");
        assert(
          parsed0.command === String.raw`grep -E '\s+\d+' C:\users\dev\app.ts`,
          `B4 call 0 command mismatch: ${parsed0.command}`,
        );
        assert(parsed0.label === "café", `B4 call 0 unicode mismatch: ${parsed0.label}`);
        assert(parsed1.win_path === String.raw`C:\users\dev\app.ts`, `B4 call 1 win_path mismatch: ${parsed1.win_path}`);
        assert(parsed1.rel_path === String.raw`src\utils\index.ts`, `B4 call 1 rel_path mismatch: ${parsed1.rel_path}`);
        assert(parsed1.note === String.raw`café \s+\d+`, `B4 call 1 note mismatch: ${parsed1.note}`);
        assert(
          JSON.stringify(ends[0].call.argsObject) === JSON.stringify(parsed0) &&
            JSON.stringify(ends[1].call.argsObject) === JSON.stringify(parsed1),
          "B4 end argsObject must match streamed JSON deltas",
        );

        return { calls: ends.length, chunks: ctx.chunks.length, payloadBytes: ctx.payloadBytes };
      },
      summarize: (meta) => `${meta.calls} parallel calls, ${meta.chunks}x 3B chunks, JSON clean`,
    }),
  );

  // B5: buildToolBridgePrompt with 50 verbose MCP tools + 22KB system prompt AND 700 tools binary-search truncation
  const origWarn = console.warn;
  console.warn = (...args) => {
    const first = typeof args[0] === "string" ? args[0] : "";
    if (first.includes('"tool_schema_truncated"')) return;
    origWarn.apply(console, args);
  };
  try {
    benchmarks.push(
      runBenchmark({
        id: "tool_schema_budget_50_and_700",
        warmup: 3,
        iterations: 25,
        softBudgetMs: 50,
        hardCeilingMs: 200,
        setup: () => {
          const base50 = Array.from({ length: 50 }, (_, idx) => makeVerboseMcpTool(idx, 0));
          const base700 = Array.from({ length: 700 }, (_, idx) => makeVerboseMcpTool(idx, 0));
          const makeBustedSets = (count, offset) =>
            Array.from({ length: count }, (_, k) => {
              const salt = offset + k + 1;
              const set50 = base50.slice();
              set50[0] = makeVerboseMcpTool(0, salt);
              const set700 = base700.slice();
              set700[0] = makeVerboseMcpTool(0, salt);
              return { set50, set700 };
            });
          return {
            warmupSets: makeBustedSets(3, 0),
            measuredSets: makeBustedSets(25, 100),
          };
        },
        run: (i, isWarmup, ctx) => {
          const { set50, set700 } = isWarmup ? ctx.warmupSets[i] : ctx.measuredSets[i];

          const bridge50 = buildToolBridgePrompt(set50, "auto", {
            compactForCustomAgent: true,
            systemPromptBytes: 22_000,
          });
          const wire50 = jsonStringUtf8Bytes(bridge50);
          assert(wire50 <= WIRE_BUDGET_CEILING, `B5 50-tool bridge exceeded 44KB wire ceiling: ${wire50}B`);
          assert(
            22_000 + wire50 <= WIRE_BUDGET_CEILING,
            `B5 22KB sys + 50-tool bridge exceeded 44,000B single-frame ceiling: ${22_000 + wire50}B`,
          );
          assert(bridge50.includes('"parameters"'), "B5 50-tool bridge + 22KB sys must retain parameter schemas");

          const bridge700 = buildToolBridgePrompt(set700, "auto");
          const wire700 = jsonStringUtf8Bytes(bridge700);
          assert(wire700 <= WIRE_BUDGET_CEILING, `B5 700-tool bridge exceeded 44KB wire ceiling: ${wire700}B`);
          const schemasMatch = /Schemas:\s*(\[[\s\S]*?\])(?:\n|$)/.exec(bridge700);
          assert(Boolean(schemasMatch?.[1]), "B5 700-tool bridge must contain valid Schemas JSON array");
          const parsed700 = JSON.parse(schemasMatch[1]);
          assert(
            Array.isArray(parsed700) && parsed700.length > 100 && parsed700.length < 700,
            `B5 expected binary-search truncation prefix (got ${parsed700?.length})`,
          );

          return { wire50, wire700, kept700: parsed700.length };
        },
        summarize: (meta) =>
          `50t=${formatKb(meta.wire50)} (+22KB sys), 700t=${formatKb(meta.wire700)} (${meta.kept700}/700 kept)`,
      }),
    );
  } finally {
    console.warn = origWarn;
  }

  const totalElapsedMs = roundMs(performance.now() - suiteStart);
  const hardBreaches = benchmarks.filter((b) => b.hardBreached);
  const softBreaches = benchmarks.filter((b) => b.softBreached && !b.hardBreached);
  const verdict = hardBreaches.length > 0 ? "OVER_CEILING" : softBreaches.length > 0 ? "WARN" : "PASS";

  console.log(`\n=== aws-quick2api Offline CPU Hot-Path Benchmark ===`);
  console.log(
    `Node: ${process.version} | Platform: ${process.platform}/${process.arch} | CPUs: ${os.cpus().length} | Mode: ${opts.strict ? "strict" : "soft"}\n`,
  );

  const header =
    `  ${"STATUS".padEnd(6)}  ${"BENCHMARK".padEnd(29)}  ${"ITERS".padStart(5)}  ` +
    `${"p50".padStart(8)}  ${"p95".padStart(8)}  ${"max".padStart(8)}  ` +
    `${"ops/s".padStart(9)}  ${"SOFT".padStart(6)}  ${"HARD".padStart(6)}  DETAIL`;
  const rule =
    `  ${"-".repeat(6)}  ${"-".repeat(29)}  ${"-".repeat(5)}  ` +
    `${"-".repeat(8)}  ${"-".repeat(8)}  ${"-".repeat(8)}  ` +
    `${"-".repeat(9)}  ${"-".repeat(6)}  ${"-".repeat(6)}  ${"-".repeat(36)}`;
  console.log(header);
  console.log(rule);

  for (const b of benchmarks) {
    const tag = `[${b.status}]`;
    console.log(
      `  ${tag.padEnd(6)}  ${b.id.padEnd(29)}  ${String(b.iterations).padStart(5)}  ` +
        `${formatMs(b.p50Ms).padStart(8)}  ${formatMs(b.p95Ms).padStart(8)}  ${formatMs(b.maxMs).padStart(8)}  ` +
        `${formatOps(b.opsPerSec).padStart(9)}  ${`${b.softBudgetMs}ms`.padStart(6)}  ${`${b.hardCeilingMs}ms`.padStart(6)}  ${b.detail}`,
    );
  }

  const report = {
    tool: "bench-hotpaths",
    timestamp: new Date().toISOString(),
    nodeVersion: process.version,
    platform: `${process.platform}/${process.arch}`,
    cpus: os.cpus().length,
    strict: opts.strict,
    totalElapsedMs,
    verdict,
    passedCount: benchmarks.filter((b) => b.status === "PASS").length,
    softWarnCount: softBreaches.length,
    hardBreachCount: hardBreaches.length,
    benchmarks: benchmarks.map(({ meta: _meta, ...rest }) => rest),
  };

  if (opts.jsonOut) {
    const outPath = path.resolve(opts.jsonOut);
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
  }

  console.log(`\n=== HOT-PATH BENCHMARK SUMMARY ===`);
  console.log(
    `VERDICT: ${verdict} (${report.passedCount}/${benchmarks.length} PASS, ` +
      `${softBreaches.length} WARN, ${hardBreaches.length} OVER_CEILING | total ${(totalElapsedMs / 1000).toFixed(2)}s)`,
  );
  if (opts.jsonOut) {
    console.log(`Report written to: ${opts.jsonOut}`);
  }
  if (hardBreaches.length > 0 && opts.strict) {
    console.error(
      `[bench-hotpaths] Strict mode failed: hard latency ceiling breached by ${hardBreaches.map((b) => b.id).join(", ")}`,
    );
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error(`[bench-hotpaths] Fatal: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
