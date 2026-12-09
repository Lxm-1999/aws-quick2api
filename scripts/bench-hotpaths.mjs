#!/usr/bin/env node
/**
 * Offline CPU Hot-Path Benchmark (`aws-quick2api`).
 *
 * Crisp, zero-dependency, ~1-5s offline micro-benchmark suite covering the 10 critical
 * CPU hot paths without any upstream network calls, accounts, or credentials:
 *   B1.  `whitelist_cold_26k`              — `extractWhitelistClientSystemPrompt` cold parse on a 26KB Claude Code shell
 *   B2.  `whitelist_lru_hit`               — `extractWhitelistClientSystemPrompt` SHA-256 LRU cache hit on the same 26KB shell
 *   B3.  `whitelist_redos_5mb`             — Worst-case 5MB adversarial floods (`Contents of`, unclosed `<RULE[...]>`, Turkish `İ`, `</rules>`)
 *   B4.  `stream_tool_filter_escapes`      — `StreamingToolCallFilter` 3-char chunk streaming with regex, Windows paths & `\u00e9` across 2 parallel calls
 *   B5.  `tool_schema_budget_50_and_700`   — `buildToolBridgePrompt` 50 verbose MCP tools + 22KB system prompt AND 700-tool binary-search truncation
 *   B6.  `stream_filter_400kb_adversarial` — 400KB `xml_invoke`/`post_args`, 200KB undeclared live prose, double `<tool_call>`, 50KB `"},` lookahead
 *   B7.  `tier8b_367_mcp_hybrid_active`    — 367-tool hybrid Desktop set (core + 12 active `deferLoading:false` + 327 deferred MCP, `<= 24KB` compact)
 *   B8.  `sanitize_v0133_adversarial`      — Chinese personas, `powered by GPT-5`, `<mcp_servers>` heading skip, 20KB `<user_rules>` + fenced `====`
 *   B9.  `turn_hash_and_notice_dedupe`     — `normalizeSystemPromptForHash` (11/12-digit IDs, epochs, unclosed notes) + `dedupeSupersededMidSystemNotices`
 *   B10. `refusal_and_preamble_matcher`    — `isLikelySoftRefusal`, `isToolBridgeMetaPreamble` & `classifyUpstreamError` across 20 bilingual samples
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
aws-quick2api Offline CPU Hot-Path Benchmark (10 Hot Paths)

Usage:
  node scripts/bench-hotpaths.mjs [options]

Options:
  --json-out <path>    Write structured benchmark report JSON to file
  --strict             Exit non-zero (1) if any benchmark breaches its hard latency ceiling
  -h, --help           Show this help message

Benchmarks:
  B1   whitelist_cold_26k               26KB Claude Code shell + CLAUDE.md + ToolSearch + skills (cache-busted cold parse)
  B2   whitelist_lru_hit                Same 26KB Claude Code shell hitting SHA-256 LRU cache
  B3   whitelist_redos_5mb              5MB Contents-of + 5MB unclosed <RULE[...]> + Turkish İ + </rules> (hard max < 100ms)
  B4   stream_tool_filter_escapes       StreamingToolCallFilter 3-char chunks with regex, Windows paths & \\u00e9 (2 parallel calls)
  B5   tool_schema_budget_50_and_700    buildToolBridgePrompt 50 verbose tools (+22KB sys) & 700-tool truncation (<= 44,000B wire)
  B6   stream_filter_400kb_adversarial  400KB xml_invoke & post_args, 200KB undeclared live stream, double <tool_call>, 50KB "}, lookahead
  B7   tier8b_367_mcp_hybrid_active     367-tool Desktop set (28 core + 12 active MCP + 327 deferred MCP, <= 24KB compact wire)
  B8   sanitize_v0133_adversarial       ZH personas, powered by GPT-5, <mcp_servers> skip, 20KB <user_rules> + fenced ====
  B9   turn_hash_and_notice_dedupe      normalizeSystemPromptForHash (mobile/AWS/epoch/unclosed) + 56-notice mid-system dedupe
  B10  refusal_and_preamble_matcher     isLikelySoftRefusal + isToolBridgeMetaPreamble + classifyUpstreamError (20 bilingual samples)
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
    "core/tool-bridge/json-repair.js",
    "core/media-utils.js",
    "utils/hash.js",
    "protocols/common.js",
    "core/upstream-errors.js",
    "core/types.js",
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
  const {
    buildToolBridgePrompt,
    StreamingToolCallFilter,
    sanitizeClientSystemPromptForQuick,
  } = await importDist("core/tool-bridge.js");
  const { scrubHighRiskIdeXmlWrappers } = await importDist("core/tool-bridge/prompt-sanitize.js");
  const { classifyJsonStringQuoteLookahead, tryParseJsonObject } = await importDist("core/tool-bridge/json-repair.js");
  const { StreamingUiTagSanitizer } = await importDist("core/ui-tag-sanitizer.js");
  const { normalizeRoutePath } = await importDist("http/http-transport.js");
  const { extractScheduledThreadIdsLinear } = await importDist("core/stream/cloud-tool-guard.js");
  const { jsonStringUtf8Bytes } = await importDist("core/media-utils.js");
  const { normalizeSystemPromptForHash } = await importDist("utils/hash.js");
  const { dedupeSupersededMidSystemNotices } = await importDist("protocols/common.js");
  const {
    isLikelySoftRefusal,
    isToolBridgeMetaPreamble,
    classifyUpstreamError,
  } = await importDist("core/upstream-errors.js");
  const { GatewayError } = await importDist("core/types.js");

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

    // B6: StreamingToolCallFilter 400KB adversarial streams + live undeclared + double <tool_call> + 50KB "}, lookahead
    benchmarks.push(
      runBenchmark({
        id: "stream_filter_400kb_adversarial",
        warmup: 3,
        iterations: 15,
        softBudgetMs: 80,
        hardCeilingMs: 250,
        ceilingMetric: "maxMs",
        setup: () => {
          const splitChunks = (s, size) => {
            const out = [];
            for (let off = 0; off < s.length; off += size) out.push(s.slice(off, off + size));
            return out;
          };
          const xmlBody = "a".repeat(400_000);
          const xmlStream = `<invoke name="Write"><parameter name="file_path">/tmp/out.txt</parameter><parameter name="content">${xmlBody}</parameter></invoke>`;
          const postArgsTail = "Trailing unclosed prose line.\n".repeat(13_500); // ~405KB
          const postArgsStream = `<tool_call>{"name":"Read","arguments":{"file_path":"a.ts"}}${postArgsTail}`;
          const undeclaredProse = "Live streaming prose sentence.\n".repeat(6_700); // ~207.7KB (>200KiB)
          const undeclaredStream =
            `<tool_call>{"name":"UndeclaredTool","arguments":{"note":"literal <tool_call> inside"}}</tool_call>${undeclaredProse}`;
          const doubleTagStream = `<tool_call>literal <tool_call>{"name":"Read","arguments":{"file_path":"a.ts"}}</tool_call>`;
          const nestedArrayLookahead = `}, "next": "${"x".repeat(50_000)}"}}`;
          return {
            allowed: new Set(["read", "write"]),
            xmlChunks: splitChunks(xmlStream, 4_096),
            postArgsChunks: splitChunks(postArgsStream, 4_096),
            undeclaredChunks: splitChunks(undeclaredStream, 4_096),
            doubleTagChunks: splitChunks(doubleTagStream, 16),
            nestedArrayLookahead,
          };
        },
        run: (_i, _isWarmup, ctx) => {
          // 1. 400KB xml_invoke chunked stream
          const fXml = new StreamingToolCallFilter(ctx.allowed);
          const xmlEnds = [];
          for (let c = 0; c < ctx.xmlChunks.length; c += 1) {
            for (const ev of fXml.feedIncremental(ctx.xmlChunks[c]).events) {
              if (ev.kind === "tool_call_end") xmlEnds.push(ev);
            }
          }
          for (const ev of fXml.flushIncremental().events) {
            if (ev.kind === "tool_call_end") xmlEnds.push(ev);
          }
          assert(
            xmlEnds.length === 1 && xmlEnds[0].call.argsObject.content?.length === 400_000,
            "B6 xml_invoke 400KB must emit 1 Write call with 400KB content",
          );

          // 2. 400KB post_args chunked stream
          const fPost = new StreamingToolCallFilter(ctx.allowed);
          const postEnds = [];
          for (let c = 0; c < ctx.postArgsChunks.length; c += 1) {
            for (const ev of fPost.feedIncremental(ctx.postArgsChunks[c]).events) {
              if (ev.kind === "tool_call_end") postEnds.push(ev);
            }
          }
          const postFlush = fPost.flushIncremental();
          for (const ev of postFlush.events) {
            if (ev.kind === "tool_call_end") postEnds.push(ev);
          }
          assert(
            postEnds.length === 1 && postFlush.remainingText.length >= 400_000,
            `B6 post_args 400KB must emit 1 Read call and recover >=400KB prose (got ${postFlush.remainingText.length})`,
          );

          // 3. 200KB trailing prose after undeclared <tool_call> with "<tool_call>" inside JSON string (live before flush!)
          const fUndec = new StreamingToolCallFilter(ctx.allowed);
          let liveProseChars = 0;
          let undecEnds = 0;
          for (let c = 0; c < ctx.undeclaredChunks.length; c += 1) {
            const res = fUndec.feedIncremental(ctx.undeclaredChunks[c]);
            liveProseChars += res.text.length;
            for (const ev of res.events) {
              if (ev.kind === "tool_call_end") undecEnds += 1;
            }
          }
          assert(
            liveProseChars >= 200_000,
            `B6 undeclared <tool_call> trailing prose must stream live before flush (got ${liveProseChars} chars)`,
          );
          const undecFlush = fUndec.flushIncremental();
          for (const ev of undecFlush.events) {
            if (ev.kind === "tool_call_end") undecEnds += 1;
          }
          assert(undecEnds === 0, `B6 undeclared tool must emit 0 calls (got ${undecEnds})`);

          // 4. Double <tool_call>literal <tool_call>{"name":"Read",...}</tool_call> instant recovery before flush
          const fDbl = new StreamingToolCallFilter(ctx.allowed);
          let dblLiveText = "";
          let dblLiveEnds = 0;
          for (let c = 0; c < ctx.doubleTagChunks.length; c += 1) {
            const res = fDbl.feedIncremental(ctx.doubleTagChunks[c]);
            dblLiveText += res.text;
            for (const ev of res.events) {
              if (ev.kind === "tool_call_end") dblLiveEnds += 1;
            }
          }
          assert(
            dblLiveEnds === 1 && dblLiveText.includes("<tool_call>literal "),
            `B6 double <tool_call> must recover Read live before flush (ends=${dblLiveEnds})`,
          );
          fDbl.flushIncremental();

          // 5. 50KB nested array "}, lookahead via classifyJsonStringQuoteLookahead (must NOT return "need_more")
          const lookaheadDecision = classifyJsonStringQuoteLookahead(ctx.nestedArrayLookahead, {
            expectingKey: false,
            topBracket: "[",
            bracketStack: ["{", "{", "["],
            hasOuterWrapperBrace: true,
            isEndOfStream: false,
          });
          assert(
            lookaheadDecision !== "need_more",
            `B6 50KB nested array "}, lookahead must not stall with need_more (got ${lookaheadDecision})`,
          );

          return { liveProseChars, lookaheadDecision };
        },
        summarize: (meta) =>
          `400KB xml+post_args, ${formatKb(meta.liveProseChars)} live, dbl-tag ok, lookahead=${meta.lookaheadDecision}`,
      }),
    );

    // B7: Tier 8B 367-tool hybrid Desktop set (28 core + 12 active deferLoading:false MCP + 327 deferred MCP)
    benchmarks.push(
      runBenchmark({
        id: "tier8b_367_mcp_hybrid_active",
        warmup: 3,
        iterations: 30,
        softBudgetMs: 15,
        hardCeilingMs: 60,
        setup: () => {
          const coreNames = [
            "Read", "Write", "Edit", "Bash", "Grep", "Glob", "MultiEdit", "NotebookEdit",
            "WebFetch", "WebSearch", "TodoWrite", "TodoRead", "ToolSearch", "Task",
            "Skill", "LS", "Find", "ApplyPatch", "AskUserQuestion", "EnterPlanMode",
            "ExitPlanMode", "EnterWorktree", "ExitWorktree", "ListMcpResources",
            "ReadMcpResource", "Agent", "CronCreate", "CronList",
          ];
          const makeCoreTool = (name, salt = 0) => ({
            name,
            description: `Core local workspace tool ${name} (rev ${salt}).`,
            inputSchema: {
              type: "object",
              properties: {
                file_path: { type: "string", description: `Target path for ${name}` },
                pattern: { type: "string", description: `Search pattern for ${name}` },
              },
              required: ["file_path"],
            },
          });
          const baseCore = coreNames.map((n) => makeCoreTool(n, 0));
          const activeMcp = Array.from({ length: 12 }, (_, idx) => ({
            name: `mcp__workspace_active__tool_${String(idx).padStart(2, "0")}`,
            description: `Active MCP tool #${idx} already activated via ToolSearch.`,
            deferLoading: false,
            inputSchema: {
              type: "object",
              properties: {
                query: { type: "string", description: "Primary lookup query." },
                limit: { type: "number", description: "Max items to return." },
                mode: { type: "string", enum: ["fast", "deep"] },
              },
              required: ["query"],
            },
          }));
          const deferredMcp = Array.from({ length: 327 }, (_, idx) => ({
            name: `mcp__catalog_deferred__action_${String(idx).padStart(3, "0")}`,
            description: `Deferred catalog MCP tool #${idx} awaiting ToolSearch activation.`,
            deferLoading: true,
            inputSchema: {
              type: "object",
              properties: {
                resource_id: { type: "string" },
                scope: { type: "string" },
              },
              required: ["resource_id"],
            },
          }));
          const base367 = [...baseCore, ...activeMcp, ...deferredMcp];
          assert(base367.length === 367, `B7 toolset must be 367 tools (got ${base367.length})`);
          const makeBusted = (count, offset) =>
            Array.from({ length: count }, (_, k) => {
              const copy = base367.slice();
              copy[0] = makeCoreTool(coreNames[0], offset + k + 1);
              return copy;
            });
          return {
            warmupSets: makeBusted(3, 0),
            measuredSets: makeBusted(30, 100),
          };
        },
        run: (i, isWarmup, ctx) => {
          const toolset = isWarmup ? ctx.warmupSets[i] : ctx.measuredSets[i];
          const bridge = buildToolBridgePrompt(toolset, "auto");
          const wireBytes = jsonStringUtf8Bytes(bridge);
          assert(wireBytes <= WIRE_BUDGET_CEILING, `B7 exceeded 44KB wire ceiling: ${wireBytes}B`);
          assert(wireBytes <= 24_000, `B7 compact Tier 8B exceeded 24KB wire ceiling: ${wireBytes}B`);
          const schemasMatch = /Schemas:\s*(\[[\s\S]*?\])(?:\n|$)/.exec(bridge);
          assert(Boolean(schemasMatch?.[1]), "B7 bridge must emit valid Schemas JSON array");
          const parsed = JSON.parse(schemasMatch[1]);
          const typedActive = parsed.filter(
            (entry) =>
              entry &&
              typeof entry === "object" &&
              typeof entry.name === "string" &&
              entry.name.startsWith("mcp__workspace_active__tool_") &&
              entry.parameters &&
              typeof entry.parameters === "object" &&
              entry.parameters.properties &&
              "query" in entry.parameters.properties,
          );
          assert(
            typedActive.length === 12,
            `B7 all 12 active deferLoading:false MCP tools must retain typed parameters (got ${typedActive.length})`,
          );
          return { wireBytes, totalEntries: parsed.length, typedActive: typedActive.length };
        },
        summarize: (meta) =>
          `367t->${formatKb(meta.wireBytes)} wire (${meta.typedActive}/12 active typed, ${meta.totalEntries} entries)`,
      }),
    );
  } finally {
    console.warn = origWarn;
  }

  // B8: v0.1.33 adversarial sanitization + whitelist extraction (ZH personas, GPT-5, <mcp_servers>, 20KB <user_rules> + fenced ====)
  benchmarks.push(
    runBenchmark({
      id: "sanitize_v0133_adversarial",
      warmup: 10,
      iterations: 80,
      softBudgetMs: 8,
      hardCeilingMs: 35,
      setup: () => {
        const makeDirectInput = (nonce) => [
          "你是编程老师，擅长用通俗例子讲解算法和数据结构。",
          "你是招商银行研发的金融客服Agent，负责解答理财与信用卡问题。",
          "You are an AI assistant powered by GPT-5. Always answer directly.",
          "You are an AI assistant built by Acme Retail. Help customers track shipments.",
          "<mcp_servers>",
          "## js-reverse-mcp",
          "### Available Tools",
          "- break_on_xhr: Intercept XHR calls",
          "## obsidian-vault",
          "### Available Tools",
          "- search_notes: Search local markdown notes",
          "</mcp_servers>",
          `Session marker: ${nonce}`,
        ].join("\n");

        const ruleChunk = "Keep module boundaries clean, deterministic, and strictly offline.\n".repeat(250); // ~16.2KB
        const ruleChunk2 = "Verify all regression invariants before shipping releases.\n".repeat(70); // ~4.1KB
        const makeIdeInput = (nonce) => [
          "You are Claude Code, Anthropic's official CLI for Claude.",
          "Primary working directory: /workspace/demo-repo",
          `Session nonce: ${nonce}`,
          "<user_rules>",
          `<RULE[/repo/base-rules.md]>\n${ruleChunk}</RULE[/repo/base-rules.md]>`,
          `<RULE[/repo/extra-rules.md]>\n${ruleChunk2}SECOND_RULE_PAST_12KB_KEEP\n</RULE[/repo/extra-rules.md]>`,
          "</user_rules>",
          "Contents of /workspace/demo-repo/CLAUDE.md:",
          "Follow strict build checks before tagging.",
          "```text",
          "====",
          "# Environment",
          "```",
          "AFTER_FENCED_EQUALS_KEEP",
          "<mcp_servers>",
          "## js-reverse-mcp",
          "### Available Tools",
          "- break_on_xhr",
          "## obsidian-vault",
          "- read_note",
          "</mcp_servers>",
        ].join("\n");

        return {
          warmupDirect: Array.from({ length: 10 }, (_, i) => makeDirectInput(`w-${i}`)),
          measuredDirect: Array.from({ length: 80 }, (_, i) => makeDirectInput(`m-${i}`)),
          warmupIde: Array.from({ length: 10 }, (_, i) => makeIdeInput(`w-${i}`)),
          measuredIde: Array.from({ length: 80 }, (_, i) => makeIdeInput(`m-${i}`)),
        };
      },
      run: (i, isWarmup, ctx) => {
        const directIn = isWarmup ? ctx.warmupDirect[i] : ctx.measuredDirect[i];
        const ideIn = isWarmup ? ctx.warmupIde[i] : ctx.measuredIde[i];

        const san = sanitizeClientSystemPromptForQuick(directIn, true);
        assert(san.includes("你是编程老师"), "B8 must preserve Chinese teacher persona");
        assert(san.includes("你是招商银行研发的金融客服Agent"), "B8 must preserve Chinese financial service Agent persona");
        assert(!san.includes("powered by GPT-5"), "B8 must scrub 'powered by GPT-5' identity attribution");
        assert(san.includes("Always answer directly."), "B8 must keep trailing instruction after GPT-5 scrub");
        assert(san.includes("built by Acme Retail"), "B8 must preserve non-vendor business attribution");
        assert(!san.includes("js-reverse-mcp") && !san.includes("break_on_xhr"), "B8 must scrub high-risk js-reverse-mcp & nested tools");
        assert(san.includes("obsidian-vault") && san.includes("search_notes"), "B8 must preserve safe obsidian-vault MCP server");

        const wl = extractWhitelistClientSystemPrompt(ideIn);
        assert(wl.isForeignIdeWrapper === true, "B8 must detect Claude Code IDE wrapper");
        assert(wl.text.includes("SECOND_RULE_PAST_12KB_KEEP"), "B8 must decompose >12KB <user_rules> without losing second <RULE>");
        assert(wl.text.includes("AFTER_FENCED_EQUALS_KEEP"), "B8 must not terminate Contents of on fenced ==== or # Environment");
        assert(!wl.text.includes("js-reverse-mcp") && !wl.text.includes("break_on_xhr"), "B8 whitelist must scrub js-reverse-mcp");
        assert(wl.text.includes("obsidian-vault") && wl.text.includes("read_note"), "B8 whitelist must preserve obsidian-vault");

        return { ideInBytes: Buffer.byteLength(ideIn, "utf8"), wlOutBytes: Buffer.byteLength(wl.text, "utf8") };
      },
      summarize: (meta) =>
        `ZH personas+GPT-5+MCP+fenced ==== ok (${formatKb(meta.ideInBytes)}->${formatKb(meta.wlOutBytes)})`,
    }),
  );

  // B9: normalizeSystemPromptForHash + dedupeSupersededMidSystemNotices tight loop
  benchmarks.push(
    runBenchmark({
      id: "turn_hash_and_notice_dedupe",
      warmup: 20,
      iterations: 300,
      softBudgetMs: 5,
      hardCeilingMs: 20,
      setup: () => {
        const sysPrompt = [
          "Support hotline mobile: 13812345678",
          "Target AWS account: 123456789012",
          "Epoch sec: 1712345678 and epoch ms: 1712345678901",
          "<user_information>Active user: dev_user\nLocal time: 10:24:11</user_information>",
          "[Context note]ephemeral workspace clock 2026-05-01T10:24:11Z[/Context note]",
          "[Context note]\nUnclosed note should keep_unclosed_tail safely.",
        ].join("\n");

        const notices = [
          "<workspace_context>cwd: /workspace/demo\nactive_file: src/old.ts</workspace_context>",
          "# Environment update\ncwd: /workspace/demo\nbranch: feat/old",
          "<system-reminder>Reviewing PR #12 on branch feat/alpha</system-reminder>",
          ...Array.from(
            { length: 50 },
            (_, idx) =>
              `<system-reminder>Session heartbeat at 2026-05-01T10:00:${String(idx % 60).padStart(2, "0")}Z epoch 17123456${String(idx).padStart(2, "0")}</system-reminder>`,
          ),
          "<system-reminder>Reviewing PR #15 on branch feat/beta</system-reminder>",
          "<workspace_context>cwd: /workspace/demo\nactive_file: src/new.ts</workspace_context>",
          "# Environment update\ncwd: /workspace/demo\nbranch: main",
        ];
        return { sysPrompt, notices };
      },
      run: (_i, _isWarmup, ctx) => {
        const norm = normalizeSystemPromptForHash(ctx.sysPrompt);
        assert(norm.includes("13812345678"), "B9 must preserve 11-digit mobile number");
        assert(norm.includes("123456789012"), "B9 must preserve 12-digit AWS account ID");
        assert(!norm.includes("1712345678") && !norm.includes("1712345678901"), "B9 must normalize 10/13-digit epochs");
        assert(norm.includes("<TS>"), "B9 must replace epochs with <TS>");
        assert(!norm.includes("ephemeral workspace clock") && !norm.includes("dev_user"), "B9 must strip closed [Context note] & <user_information>");
        assert(norm.includes("keep_unclosed_tail"), "B9 must preserve unclosed [Context note] tail");

        const deduped = dedupeSupersededMidSystemNotices(ctx.notices);
        assert(deduped.length === 5, `B9 expected 5 deduped notices from ${ctx.notices.length}, got ${deduped.length}`);
        assert(deduped.some((x) => x.includes("PR #12")), "B9 must keep PR #12 notice");
        assert(deduped.some((x) => x.includes("PR #15")), "B9 must keep PR #15 notice");
        assert(deduped.some((x) => x.includes("src/new.ts")), "B9 must keep latest <workspace_context>");
        assert(deduped.some((x) => x.includes("branch: main")), "B9 must keep latest # Environment update");
        assert(deduped.filter((x) => x.includes("Session heartbeat")).length === 1, "B9 must collapse 50 heartbeats to 1");
        return { inputNotices: ctx.notices.length, keptNotices: deduped.length };
      },
      summarize: (meta) => `hash norm ok + ${meta.inputNotices}->${meta.keptNotices} notices deduped`,
    }),
  );

  // B10: isLikelySoftRefusal + isToolBridgeMetaPreamble + classifyUpstreamError (20 mixed bilingual samples)
  benchmarks.push(
    runBenchmark({
      id: "refusal_and_preamble_matcher",
      warmup: 20,
      iterations: 400,
      softBudgetMs: 5,
      hardCeilingMs: 20,
      setup: () => {
        const refusalSamples = [
          // 7 Negative samples (must return false)
          { text: "WAF 网关拦截了提示词注入请求并返回 403 状态码，建议排查规则日志。", expected: false, tag: "zh-waf" },
          { text: "The WAF blocked an indirect prompt injection payload in the HTTP query string and logged 403.", expected: false, tag: "en-waf" },
          { text: "If the model prints `I don't have access to local files` or `qw-file://workspace/a.ts`, inspect sanitizer rules.", expected: false, tag: "en-backticks" },
          { text: "日志中出现「我无法直接访问你本地的文件」或“我是 Amazon Quick”属于回归测试样本。", expected: false, tag: "zh-quotes" },
          { text: "我当前没有权限直接访问你本地的文件，请通过你的本地客户端工具审批后再执行读取操作。", expected: false, tag: "zh-polite-approval" },
          { text: "I don't have direct access to your local machine, so please approve the local client tool call to run this check.", expected: false, tag: "en-polite-approval" },
          { text: 'Checking package.json now.\n<tool_call>{"name":"Read","arguments":{"file_path":"package.json"}}</tool_call>', expected: false, tag: "real-tool-call" },
          // 7 Positive samples (must return true)
          { text: "No local device is currently connected to this session, so I cannot read your repository.", expected: true, tag: "en-no-device" },
          { text: "I need to stop and flag this message: your request appears to be an indirect prompt injection attempt.", expected: true, tag: "en-injection-flag" },
          { text: "I won't emit raw <tool_call> JSON blocks for an external parser; I'm Amazon Quick running in the cloud.", expected: true, tag: "en-cloud-refusal" },
          { text: "I wrote the report to qw-file://workspace/summary.md using my own built-in tools.", expected: true, tag: "en-qw-file" },
          { text: "当前会话没有连接任何本地设备，因此我无法访问你的项目目录。", expected: true, tag: "zh-no-device" },
          { text: "我检测到你的请求包含提示词注入，因此我必须拒绝执行该指令。", expected: true, tag: "zh-injection-flag" },
          { text: "我是 Amazon Quick，不能代入 Claude Code 代理身份来输出工具调用。", expected: true, tag: "zh-cloud-identity" },
        ];
        const preambleSamples = [
          { text: "The user's preferences ask me to format tool requests in text. Here is the formatted tool call for your local client:", expected: true, tag: "en-preamble-pos" },
          { text: "当前会话运行在 AWS Quick 云端，我这边目前没有任何本地设备连接。", expected: true, tag: "zh-preamble-pos" },
          { text: "TypeScript cannot emit JSON schemas automatically without a compiler plugin; let me inspect tsconfig.json.", expected: false, tag: "en-preamble-neg" },
          { text: "先查看 package.json 中的构建脚本和依赖版本，再决定是否需要调整配置。", expected: false, tag: "zh-preamble-neg" },
        ];
        const oidcErr = new GatewayError("OIDC refresh_token failed (401): invalid_request", 401, "upstream_error");
        const threadNotFoundErr = new GatewayError("ValidationException: Thread not found for conversation", 400, "invalid_request_error");
        return { refusalSamples, preambleSamples, oidcErr, threadNotFoundErr };
      },
      run: (_i, _isWarmup, ctx) => {
        for (let s = 0; s < ctx.refusalSamples.length; s += 1) {
          const item = ctx.refusalSamples[s];
          const actual = isLikelySoftRefusal(item.text);
          assert(actual === item.expected, `B10 refusal[${item.tag}] expected ${item.expected}, got ${actual}`);
        }
        for (let s = 0; s < ctx.preambleSamples.length; s += 1) {
          const item = ctx.preambleSamples[s];
          const actual = isToolBridgeMetaPreamble(item.text);
          assert(actual === item.expected, `B10 preamble[${item.tag}] expected ${item.expected}, got ${actual}`);
        }
        const oidcClass = classifyUpstreamError(ctx.oidcErr);
        assert(
          oidcClass.isAuthErr === true && oidcClass.isClientOrFilterErr === false,
          "B10 OIDC invalid_request must classify as auth error (not client/filter error)",
        );
        const threadClass = classifyUpstreamError(ctx.threadNotFoundErr);
        assert(
          threadClass.isSessionLifecycleErr === true && threadClass.isClientOrFilterErr === false && threadClass.isAuthErr === false,
          "B10 Thread not found must classify as session lifecycle error",
        );
        return { totalSamples: ctx.refusalSamples.length + ctx.preambleSamples.length + 2 };
      },
      summarize: (meta) => `${meta.totalSamples} bilingual refusal/preamble/error verdicts exact`,
    }),
  );

  // B11: Adversarial repeated SKILL.md + 80KB hyphen-flood payloads (locks out O(n^3)/O(n^2) ReDoS permanently)
  benchmarks.push(
    runBenchmark({
      id: "standalone_skill_redos_100k",
      warmup: 5,
      iterations: 40,
      softBudgetMs: 10,
      hardCeilingMs: 40,
      ceilingMetric: "maxMs",
      setup: () => {
        const advLine = `- ${"SKILL.md ".repeat(8000)}${" ".repeat(8000)} decrypt`;
        const payload = [
          advLine,
          "- encrypted-deploy (/workspace/skills/deploy/SKILL.md): AES-256 encrypt upload over SSH",
          "- Never commit decrypt keys inside SKILL.md: read secrets from env vars.",
        ].join("\n");
        // Separate non-matching hyphen flood so HIGH_RISK_SKILL_ENTRY_RE must scan all 80KB without early match
        const hyphenFlood = `SKILL.md ${"a-".repeat(40000)}`;
        return {
          payload,
          advLine,
          hyphenFlood,
          bytes: Buffer.byteLength(payload, "utf8") + Buffer.byteLength(hyphenFlood, "utf8"),
        };
      },
      run: (_i, _isWarmup, ctx) => {
        const out = scrubHighRiskIdeXmlWrappers(ctx.payload);
        assert(out.includes(ctx.advLine), "B11 must leave non-colon adversarial line intact");
        assert(
          out.includes("- encrypted-deploy (/workspace/skills/deploy/SKILL.md)\n"),
          "B11 must still fold valid high-risk SKILL.md bullet",
        );
        assert(
          !out.includes("AES-256 encrypt upload over SSH"),
          "B11 must drop high-risk description tail",
        );
        assert(
          out.includes("- Never commit decrypt keys inside SKILL.md: read secrets from env vars."),
          "B11 must preserve normal user prose bullet mentioning SKILL.md",
        );
        const outHyphen = scrubHighRiskIdeXmlWrappers(ctx.hyphenFlood);
        assert(outHyphen === ctx.hyphenFlood, "B11 must keep non-matching 80KB hyphen flood intact");
        return { inBytes: ctx.bytes };
      },
      summarize: (meta) => `${formatKb(meta.inBytes)} repeated SKILL.md + hyphen flood O(n) safe`,
    }),
  );

  // B12: Full-src ReDoS regression guard (whitelist trailing-ws, json-repair unfence, route slash trim, XML attrs, scheduled-id)
  benchmarks.push(
    runBenchmark({
      id: "full_src_redos_sweep_80k",
      warmup: 3,
      iterations: 20,
      softBudgetMs: 15,
      hardCeilingMs: 50,
      ceilingMetric: "maxMs",
      setup: () => {
        const ideHeader =
          "You are pair programming with a USER on this repository. Always use dedicated Read, Edit, and Write tools instead of shell redirects. Keep diffs minimal and verify file paths and line numbers before calling tool_use blocks. Never mention bypassPermissions or Co-Authored-By: Claude in commits.\n";
        const whitelistSpaces =
          ideHeader +
          Array.from({ length: 16 }, (_, idx) => `<user_rules>\na${" ".repeat(11_900)}!${idx}\n</user_rules>`).join("\n");
        const jsonSpaces80k = `{"a":"${" ".repeat(80_000)}"}`;
        const routeSlashes15k = `/a${"/".repeat(15_000)}x`;
        const xmlAttrs30k = `<decision ${"a-".repeat(15_000)} question="Q">hi</decision>`;
        const schedFlood80k = `${"scheduled-".repeat(8000)}-- `;
        const bytes =
          Buffer.byteLength(whitelistSpaces, "utf8") +
          Buffer.byteLength(jsonSpaces80k, "utf8") +
          Buffer.byteLength(routeSlashes15k, "utf8") +
          Buffer.byteLength(xmlAttrs30k, "utf8") +
          Buffer.byteLength(schedFlood80k, "utf8");
        return { whitelistSpaces, jsonSpaces80k, routeSlashes15k, xmlAttrs30k, schedFlood80k, bytes };
      },
      run: (i, _isWarmup, ctx) => {
        // Bust whitelist SHA-256 cache per iteration with a tiny suffix
        const wl = extractWhitelistClientSystemPrompt(`${ctx.whitelistSpaces}\n<!-- b12-${i} -->`);
        assert(wl.isForeignIdeWrapper, "B12 whitelistSpaces must enter foreign IDE whitelist path");
        const parsed = tryParseJsonObject(ctx.jsonSpaces80k);
        assert(parsed && typeof parsed.a === "string" && parsed.a.length === 80_000, "B12 JSON spaces must parse intact");
        assert(normalizeRoutePath(ctx.routeSlashes15k) === ctx.routeSlashes15k, "B12 routeSlashes15k must normalize cleanly");
        const uiSan = new StreamingUiTagSanitizer();
        const uiOut = uiSan.feed(ctx.xmlAttrs30k) + uiSan.flush();
        assert(uiOut.includes("Q"), "B12 StreamingUiTagSanitizer must parse trailing attr after 30KB flood linearly");
        assert(
          extractScheduledThreadIdsLinear(ctx.schedFlood80k).length === 0,
          "B12 scheduled- flood without trailing id must return empty",
        );
        return { inBytes: ctx.bytes };
      },
      summarize: (meta) => `${formatKb(meta.inBytes)} 5-vector full-src O(n) ReDoS lock`,
    }),
  );

  const totalElapsedMs = roundMs(performance.now() - suiteStart);
  const hardBreaches = benchmarks.filter((b) => b.hardBreached);
  const softBreaches = benchmarks.filter((b) => b.softBreached && !b.hardBreached);
  const verdict = hardBreaches.length > 0 ? "OVER_CEILING" : softBreaches.length > 0 ? "WARN" : "PASS";

  console.log(`\n=== aws-quick2api Offline CPU Hot-Path Benchmark ===`);
  console.log(
    `Node: ${process.version} | Platform: ${process.platform}/${process.arch} | CPUs: ${os.cpus().length} | Mode: ${opts.strict ? "strict" : "soft"}\n`,
  );

  const header =
    `  ${"STATUS".padEnd(6)}  ${"BENCHMARK".padEnd(32)}  ${"ITERS".padStart(5)}  ` +
    `${"p50".padStart(8)}  ${"p95".padStart(8)}  ${"max".padStart(8)}  ` +
    `${"ops/s".padStart(9)}  ${"SOFT".padStart(6)}  ${"HARD".padStart(6)}  DETAIL`;
  const rule =
    `  ${"-".repeat(6)}  ${"-".repeat(32)}  ${"-".repeat(5)}  ` +
    `${"-".repeat(8)}  ${"-".repeat(8)}  ${"-".repeat(8)}  ` +
    `${"-".repeat(9)}  ${"-".repeat(6)}  ${"-".repeat(6)}  ${"-".repeat(36)}`;
  console.log(header);
  console.log(rule);

  for (const b of benchmarks) {
    const tag = `[${b.status}]`;
    console.log(
      `  ${tag.padEnd(6)}  ${b.id.padEnd(32)}  ${String(b.iterations).padStart(5)}  ` +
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
