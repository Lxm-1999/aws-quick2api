#!/usr/bin/env node
/**
 * Pre-Release Blind-Spot & Regression Live Verification Matrix (`aws-quick2api`).
 *
 * One-command 45-scenario live verification matrix against an isolated ephemeral local
 * `aws-quick2api` instance (zero mutation of your running `.env` or production `data/`):
 *   1. `plain_chat_verbatim_wl`           — Plain chat under `whitelist` preserves bespoke persona verbatim
 *   2. `bespoke_business_cascade_wl`      — >=240-char non-IDE business API prompt mentioning CASCADE/Codex/Windsurf + tools is NOT stripped
 *   3. `cursor_rules_skills_wl`           — Heavy Cursor IDE shell + `.cursor/rules` + custom skills preserves rules
 *   4. `multiheading_claudemd_wl`         — Multi-heading `CLAUDE.md` inside `<system-reminder>` preserves `## Build Rules` & drops `# Output efficiency`
 *   5. `tool_choice_none_no_strip`        — `tool_choice: "none"` with tools declared preserves custom system instructions & emits 0 tool calls
 *   6. `responses_sse_tools_wl`           — Streaming OpenAI `/v1/responses` SSE with tools under `whitelist`
 *   7. `anthropic_fast_sse_wl`            — Streaming Anthropic `/v1/messages` `quick-fast` + tools under `whitelist`
 *   8. `multimodal_img_tool_wl`           — Multimodal PNG image + tool call under `whitelist`
 *   9. `defensive_sec_coding_wl`          — Defensive SQLi + JWT HS256 coding without false content filter
 *  10. `hotswitch_strip_json_schema`      — Live hot-switch to `strip` + strict `json_schema` structured output
 *  11. `cc_adaptive_disabled_think`       — With `quick-smart-think` disabled: implicit `adaptive+omitted` returns 200 while `enable_thinking: true` returns 403
 *  12. `dsh_lowercase_read_pwsh`          — DSH (DeepSeek Harness) lowercase `read`/`pwsh` canonicalization
 *  13. `regex_windows_escapes_sse`        — Streaming bash/PowerShell regex (`\s+\d+`) & Windows path (`C:\Users\...`) JSON escape recovery
 *  14. `zcode_localhost_multimodal`       — ZCode Windows workstation + `127.0.0.1:3000` `fetch_url` + PNG screenshot
 *  15. `mimo_50tools_26k_sys_false`       — Xiaomi MiMo 50 verbose MCP tools + 26KB system prompt dynamic budget under `false`
 *  16. `claude_desktop_196k_automode`     — Claude Desktop Code Auto-Mode classifier 196KB giant system prompt (0x 413)
 *  17. `cline_roo_custom_rules`           — Cline / Roo Code `==== USER'S CUSTOM INSTRUCTIONS` preservation
 *  18. `opencode_lowercase_md`            — OpenCode `AGENTS.md` + lowercase `bash` tool canonicalization
 *  19. `parallel_subagents_same_acct`     — 2 concurrent streaming subagents on 1 single account (0 cross-thread bleed)
 *  20. `bespoke_bare_brands_no_wipe`      — >=240-char non-IDE prompt naming GitHub Copilot/Claude Code/Gemini CLI/Roo Code/Kilo Codes is NOT wiped
 *  21. `claudemd_headings_xml_edge_wl`    — `# Environment setup`/`# System design` in CLAUDE.md + Turkish `İ` + literal `</rules>` in `<RULE[...]>` preserved
 *  22. `stream_anthropic_win_u_escape`    — Streaming Anthropic `input_json_delta` with lowercase `\u` Windows paths (`C:\users\...`, `src\utils\...`) parses cleanly
 *  23. `midstream_abort_no_acct_trip`     — 3x mid-stream client aborts never trip account breaker or leak inflight slots; follow-up turn returns 200
 *  24. `hostile_prelease_guards_400`      — 16000x16000 PNG pixel bomb, <128KB corrupt PNG, IMDS SSRF 169.254.169.254, and empty prompt rejected 400 pre-lease
 *  25. `live_hotswitch_inflight_storm`    — Rapid `/v1/admin/settings` mode flips during 3 concurrent SSE tool turns complete 3/3 cleanly
 *  26. `chained_warm_snowball_recall`     — 3-turn stateful Anthropic tool-result snowball (~20KB) accurately recalls Turn-1 random seed
 *  27. `model_alias_and_hidden_opus55_guard` — [Local HTTP] `/v1/models` `quick-opus55` taskLane toggle, `gpt-max` alias, & hidden disabled model preservation
 *  28. `oauth_cross_host_and_dedupe_guard`   — [Local Admin] OAuth placeholder label guard (`Account #1`) & cross-host workspace isolation in isolated pool
 *  29. `responses_native_apply_patch`     — Streaming `/v1/responses` with native `apply_patch` tool emits valid `apply_patch_call` under `whitelist`
 *  30. `disabled_think_effort_lock_matrix`— Disabled `quick-smart-think` + `SMART_TOOLS_DEFAULT_LOW_EFFORT=true`: omitted/smart-off stay 200 `effort:off`, explicit think returns 403
 *  31. `tier8b_367_mcp_activation`        — 367-tool Anthropic request (25 core + 340 deferred + 2 active typed MCP) emits valid typed active MCP tool_use
 *  32. `whitelist_biz_persona_and_mcp_scrub` — Chinese teacher/enterprise & `powered by GPT-5` personas preserved; `<mcp_servers>` scrubs high-risk `## demo-reverse-mcp` while keeping safe `## obsidian-vault`
 *  33. `midturn_compaction_notice_dedupe` — Multi-turn Anthropic `[Compacted Context Summary]`, distinct `PR #12`/`PR #15` reminders, `<workspace_context>` + `# Environment update` all recalled
 *  34. `tools_plus_json_schema_coexist`   — Simultaneous `tools` + `response_format: json_schema`: Turn 1 calls tool, Turn 2 returns fence-free valid JSON
 *  35. `tech_prose_no_false_refusal_ttft` — Chinese WAF prompt-injection Q&A with tools declared: 200, zero false soft-refusal, healthy CJK TTFT
 *  36. `warm_isolation_and_hash_safety`   — 11-digit mobile, 12-digit AWS Account ID, and unclosed `[Context note]` stay isolated; `<user_information>` churn stays warm-stable
 *  37. `stop_sequence_and_ws_reuse`       — Streaming Anthropic `stop_sequences` stops cleanly & immediate same-session follow-up returns 200 on shared WS
 *  38. `prompt_strategy_extra_note_live`  — Live `/v1/admin/settings` hot-update of `toolBridgeExtraNote` steers tool args cleanly & clears in `finally`
 *  39. `utility_clock_tools_allowlist`    — Plain-chat UTC + Tokyo time query triggers `get_current_time`/`convert_timezone` with 200 & zero 403
 *  40. `opus55_oob_container_cwd_ripgrep` — `quick-opus55` (`task_stream`) 72KB OOB attachment allows `/outposts/backend/workspace/attached_files/<own>` recall
 *  41. `public_url_fetch_and_ssrf_guard`  — Explicit `web_search` fetching `https://example.com` via `url_fetch` returns 200 (zero false 403)
 *  42. `third_party_agent_win_path_retry` — Third-party coding agent (`WorkBuddy`/generic >4KB) + Windows `D:\` path + attachment calls client tool cleanly
 *  43. `dual_files_and_toolless_ide_xml`  — Two identical-byte files with distinct names both survive dedupe/allowlist + tool-less IDE `<mcp_servers>` scrub returns 200
 *  44. `reverse_proxy_admin_and_trust_ip` — [Local HTTP] Reverse-proxy `/v1/admin/login` without `Sec-Fetch-Site` + CSRF/Origin reject + `TRUST_PROXY` CF gating
 *  45. `sticky_escape_and_arn_pii_local`  — [Local] Streaming split `arn:aws:...` & `/data/s3files/users/<uuid>` redaction + `SessionAffinityTable` TTL/avoidSlotIds
 *
 * Credentials (never hardcoded; ephemeral `/tmp` DATA_DIR cleaned on exit):
 *   - `QUICK_TOKENS` or `QUICK_TOKEN` env var (comma/newline separated)
 *   - `--token-file <path>` (atomically persists rotated single-use OAuth refresh tokens)
 *   - `--env-file <path>`
 *   - `--data-dir <path>`
 *
 * Usage:
 *   npm run build
 *   QUICK_TOKENS='oauth:...' npm run qa:blindspot
 *   node scripts/qa-blindspot-matrix.mjs --token-file ./tokens.txt --cases all --json-out ./blindspot-report.json
 */
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, "..");
const DIST_SRC = path.join(REPO_ROOT, "dist", "src");

const ALL_CASES = [
  "plain_chat_verbatim_wl",
  "bespoke_business_cascade_wl",
  "cursor_rules_skills_wl",
  "multiheading_claudemd_wl",
  "tool_choice_none_no_strip",
  "responses_sse_tools_wl",
  "anthropic_fast_sse_wl",
  "multimodal_img_tool_wl",
  "defensive_sec_coding_wl",
  "hotswitch_strip_json_schema",
  "cc_adaptive_disabled_think",
  "dsh_lowercase_read_pwsh",
  "regex_windows_escapes_sse",
  "zcode_localhost_multimodal",
  "mimo_50tools_26k_sys_false",
  "claude_desktop_196k_automode",
  "cline_roo_custom_rules",
  "opencode_lowercase_md",
  "parallel_subagents_same_acct",
  "bespoke_bare_brands_no_wipe",
  "claudemd_headings_xml_edge_wl",
  "stream_anthropic_win_u_escape",
  "midstream_abort_no_acct_trip",
  "hostile_prelease_guards_400",
  "live_hotswitch_inflight_storm",
  "chained_warm_snowball_recall",
  "model_alias_and_hidden_opus55_guard",
  "oauth_cross_host_and_dedupe_guard",
  "responses_native_apply_patch",
  "disabled_think_effort_lock_matrix",
  "tier8b_367_mcp_activation",
  "whitelist_biz_persona_and_mcp_scrub",
  "midturn_compaction_notice_dedupe",
  "tools_plus_json_schema_coexist",
  "tech_prose_no_false_refusal_ttft",
  "warm_isolation_and_hash_safety",
  "stop_sequence_and_ws_reuse",
  "prompt_strategy_extra_note_live",
  "utility_clock_tools_allowlist",
  "opus55_oob_container_cwd_ripgrep",
  "public_url_fetch_and_ssrf_guard",
  "third_party_agent_win_path_retry",
  "dual_files_and_toolless_ide_xml",
  "reverse_proxy_admin_and_trust_proxy_local",
  "sticky_escape_and_arn_pii_local",
];

const PURE_LOCAL_CASES = new Set([
  "model_alias_and_hidden_opus55_guard",
  "oauth_cross_host_and_dedupe_guard",
  "reverse_proxy_admin_and_trust_proxy_local",
  "sticky_escape_and_arn_pii_local",
]);

// Minimal valid 1x1 red PNG for multimodal image+tool verification
const TINY_PNG_B64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==";

// Synthetic 16000x16000 PNG IHDR pixel-bomb header (must be rejected 400 pre-lease)
function buildPixelBombPngBase64() {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdrLen = Buffer.from([0x00, 0x00, 0x00, 0x0d]);
  const ihdrType = Buffer.from("IHDR", "ascii");
  const ihdrData = Buffer.alloc(13);
  ihdrData.writeUInt32BE(16000, 0);
  ihdrData.writeUInt32BE(16000, 4);
  ihdrData[8] = 8; // bit depth
  ihdrData[9] = 2; // RGB
  const ihdrCrc = Buffer.from([0x00, 0x00, 0x00, 0x00]);
  return Buffer.concat([sig, ihdrLen, ihdrType, ihdrData, ihdrCrc]).toString("base64");
}

// Small (<128KB) corrupt PNG: valid 1x1 header prefix with truncated/corrupted IDAT payload
function buildSmallCorruptPngBase64() {
  const valid = Buffer.from(TINY_PNG_B64, "base64");
  const garbage = Buffer.alloc(1024, 0xde);
  return Buffer.concat([valid.subarray(0, 33), garbage]).toString("base64");
}

function printHelp() {
  console.log(`
aws-quick2api Pre-Release Blind-Spot & Multi-Client Live Matrix (${ALL_CASES.length} Scenarios)

Usage:
  node scripts/qa-blindspot-matrix.mjs [options]

Options:
  --cases <list>       Comma-separated case IDs or 'all' (default: all)
                       Available: ${ALL_CASES.join(", ")}
  --token-file <path>  Read QUICK_TOKENS from file (persists rotated OAuth refresh tokens)
  --env-file <path>    Read QUICK_TOKENS (and optional QUICK_PROXY) from a .env file
  --data-dir <path>    Read enabled credential(s) from an existing gateway data dir
  --proxy <url>        Optional HTTP/HTTPS/SOCKS5 proxy URL
  --json-out <path>    Write secret-free JSON report to file
  -h, --help           Show this help message

Environment:
  QUICK_TOKENS / QUICK_TOKEN   Upstream OAuth (or Web Cookie) credential(s)
  QUICK_PROXY / HTTPS_PROXY    Optional proxy URL
`.trim());
}

function parseArgs(argv) {
  const opts = {
    cases: [...ALL_CASES],
    tokenFile: "",
    envFile: "",
    dataDir: "",
    proxy: "",
    jsonOut: "",
    help: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "-h" || a === "--help") {
      opts.help = true;
    } else if (a === "--cases" && i + 1 < argv.length) {
      const raw = argv[++i].trim();
      if (raw.toLowerCase() === "all") {
        opts.cases = [...ALL_CASES];
      } else {
        const list = raw.split(",").map((s) => s.trim()).filter(Boolean);
        for (const id of list) {
          if (!ALL_CASES.includes(id)) {
            throw new Error(`Unknown case '${id}'. Valid cases: all, ${ALL_CASES.join(", ")}`);
          }
        }
        opts.cases = list;
      }
    } else if (a === "--token-file" && i + 1 < argv.length) {
      opts.tokenFile = argv[++i];
    } else if (a === "--env-file" && i + 1 < argv.length) {
      opts.envFile = argv[++i];
    } else if (a === "--data-dir" && i + 1 < argv.length) {
      opts.dataDir = argv[++i];
    } else if (a === "--proxy" && i + 1 < argv.length) {
      opts.proxy = argv[++i];
    } else if (a === "--json-out" && i + 1 < argv.length) {
      opts.jsonOut = argv[++i];
    } else {
      throw new Error(`Unknown argument: ${a}`);
    }
  }
  return opts;
}

function splitTokens(raw) {
  return String(raw || "")
    .split(/[\r\n,]+/)
    .map((s) => s.trim())
    .filter((s) => s && !s.startsWith("#"));
}

function parseEnvFile(filePath) {
  const out = {};
  const text = fs.readFileSync(filePath, "utf8");
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq <= 0) continue;
    const k = trimmed.slice(0, eq).trim();
    let v = trimmed.slice(eq + 1).trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
      v = v.slice(1, -1);
    }
    out[k] = v;
  }
  return out;
}

function resolveCredentials(opts) {
  const tokens = [];
  let proxy = opts.proxy || process.env.QUICK_PROXY || process.env.HTTPS_PROXY || "";

  if (opts.tokenFile) {
    tokens.push(...splitTokens(fs.readFileSync(opts.tokenFile, "utf8")));
  }
  if (opts.envFile) {
    const envMap = parseEnvFile(opts.envFile);
    if (envMap.QUICK_TOKENS) tokens.push(...splitTokens(envMap.QUICK_TOKENS));
    if (envMap.QUICK_TOKEN) tokens.push(...splitTokens(envMap.QUICK_TOKEN));
    if (!proxy && envMap.QUICK_PROXY) proxy = envMap.QUICK_PROXY;
  }
  if (opts.dataDir) {
    const poolPath = path.join(opts.dataDir, "pool-state.json");
    if (fs.existsSync(poolPath)) {
      const parsed = JSON.parse(fs.readFileSync(poolPath, "utf8"));
      if (Array.isArray(parsed?.activeKeys)) {
        for (const k of parsed.activeKeys) {
          if (typeof k === "string" && k.trim()) tokens.push(k.trim());
        }
      }
      const slots = Array.isArray(parsed?.slots) ? parsed.slots : [];
      for (const s of slots) {
        if (s && s.enabled !== false && typeof s.key === "string" && s.key.trim()) {
          tokens.push(s.key.trim());
        }
      }
    }
  }
  if (tokens.length === 0) {
    if (process.env.QUICK_TOKENS) tokens.push(...splitTokens(process.env.QUICK_TOKENS));
    if (process.env.QUICK_TOKEN) tokens.push(...splitTokens(process.env.QUICK_TOKEN));
  }

  const deduped = Array.from(new Set(tokens));
  const pureLocalOnly = opts.cases.length > 0 && opts.cases.every((c) => PURE_LOCAL_CASES.has(c));
  if (deduped.length === 0 && !pureLocalOnly) {
    throw new Error(
      "No upstream credentials provided. Pass QUICK_TOKENS env var, --token-file, --env-file, or --data-dir.",
    );
  }
  return { tokens: deduped.slice(0, 3), proxy: proxy.trim() || undefined };
}

function ensureBuiltDist() {
  const entry = path.join(DIST_SRC, "server.js");
  if (!fs.existsSync(entry)) {
    throw new Error(`Missing build output at ${entry}. Run 'npm run build' first.`);
  }
}

async function importDist(relPath) {
  return import(pathToFileURL(path.join(DIST_SRC, relPath)).href);
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    printHelp();
    return;
  }

  ensureBuiltDist();
  const { tokens, proxy } = resolveCredentials(opts);

  const { createGatewayServer } = await importDist("server.js");
  const { loadConfigFromEnv } = await importDist("core/config.js");
  const { UpstreamKeyPool } = await importDist("core/key-pool.js");
  const { resolveKnownModelId, resolveModelSelection } = await importDist("services/model-catalog.js");
  const { normalizeSystemPromptForHash } = await importDist("utils/hash.js");
  const { isLikelySoftRefusal } = await importDist("core/upstream-errors.js");
  const { parseOAuthCredential, serializeOAuthCredential, onOAuthRefreshTokenRotated } = await importDist(
    "aws-quick/oauth-client.js",
  );

  const latestRawByClientId = new Map();
  for (const raw of tokens) {
    const cred = parseOAuthCredential(raw);
    if (cred?.clientId) latestRawByClientId.set(cred.clientId, { cred: { ...cred }, raw });
  }
  const persistRotatedSourceFiles = (prevRaw, nextRaw) => {
    if (!prevRaw || !nextRaw || prevRaw === nextRaw) return;
    for (const filePath of [opts.tokenFile, opts.envFile].filter(Boolean)) {
      try {
        if (fs.existsSync(filePath)) {
          const cur = fs.readFileSync(filePath, "utf8");
          if (cur.includes(prevRaw)) {
            const tmp = `${filePath}.qa-tmp-${process.pid}`;
            fs.writeFileSync(tmp, cur.split(prevRaw).join(nextRaw), "utf8");
            fs.renameSync(tmp, filePath);
          }
        }
      } catch { }
    }
    if (opts.dataDir) {
      try {
        const poolPath = path.join(opts.dataDir, "pool-state.json");
        if (fs.existsSync(poolPath)) {
          const cur = fs.readFileSync(poolPath, "utf8");
          if (cur.includes(prevRaw)) {
            const tmp = `${poolPath}.qa-tmp-${process.pid}`;
            fs.writeFileSync(tmp, cur.split(prevRaw).join(nextRaw), "utf8");
            fs.renameSync(tmp, poolPath);
          }
        }
      } catch { }
    }
  };
  const unsubRotation = onOAuthRefreshTokenRotated((ev) => {
    const entry = latestRawByClientId.get(ev.clientId);
    if (!entry) return;
    const prevRaw = entry.raw;
    entry.cred = {
      ...entry.cred,
      refreshToken: ev.rotatedRefreshToken,
      accessToken: ev.accessToken,
      expiresAt: ev.expiresAt,
    };
    const nextRaw = serializeOAuthCredential(entry.cred);
    entry.raw = nextRaw;
    persistRotatedSourceFiles(prevRaw, nextRaw);
  });

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "aq2a-blindspot-"));
  const gwToken = `sk-qa-blindspot-${crypto.randomBytes(12).toString("hex")}`;
  const adminPass = `QaBlind!_${crypto.randomBytes(8).toString("hex")}`;

  const cfg = loadConfigFromEnv({
    HOST: "127.0.0.1",
    PORT: "0",
    DATA_DIR: tmpDir,
    GATEWAY_TOKEN: gwToken,
    ADMIN_PASSWORD: adminPass,
    QUICK_TOKENS: tokens.join(","),
    SANITIZE_CLIENT_SYSTEM_PROMPT: "whitelist",
    AUTO_ENSURE_CODING_AGENT: tokens.length > 0 ? "true" : "false",
    INCOGNITO_MODE: "true",
    ...(proxy ? { QUICK_PROXY: proxy } : {}),
  });

  const gw = createGatewayServer({ config: cfg });
  await new Promise((resolve) => gw.server.listen(0, "127.0.0.1", resolve));
  const addr = gw.server.address();
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  const getJson = async (p, extraHeaders = {}) => {
    const res = await fetch(`${baseUrl}${p}`, {
      method: "GET",
      headers: { authorization: `Bearer ${gwToken}`, ...extraHeaders },
    });
    const text = await res.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch { }
    return { status: res.status, json, text, headers: Object.fromEntries(res.headers.entries()) };
  };

  const postJson = async (p, body, extraHeaders = {}) => {
    const res = await fetch(`${baseUrl}${p}`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${gwToken}`, ...extraHeaders },
      body: JSON.stringify(body),
    });
    const text = await res.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch { }
    return { status: res.status, json, text, headers: Object.fromEntries(res.headers.entries()) };
  };

  const postSse = async (p, body, extraHeaders = {}) => {
    const t0 = Date.now();
    const res = await fetch(`${baseUrl}${p}`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${gwToken}`, ...extraHeaders },
      body: JSON.stringify(body),
    });
    const headers = Object.fromEntries(res.headers.entries());
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let firstChunkMs = null;
    let full = "";
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (firstChunkMs === null) firstChunkMs = Date.now() - t0;
      full += dec.decode(value, { stream: true });
    }
    full += dec.decode();
    return { status: res.status, headers, ttftMs: firstChunkMs, totalMs: Date.now() - t0, raw: full };
  };

  const postSseOpenAi = async (body, extraHeaders = {}) => {
    const t0 = Date.now();
    const res = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${gwToken}`, ...extraHeaders },
      body: JSON.stringify({ ...body, stream: true }),
    });
    const headers = Object.fromEntries(res.headers.entries());
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    const toolCallsByIdx = new Map();
    let content = "";
    let raw = "";
    let lineBuf = "";
    let firstTextMs = null;
    let firstTextChunkLen = 0;
    let textChunks = 0;
    const processLine = (line) => {
      const trimmed = line.trim();
      if (!trimmed.startsWith("data:") || trimmed === "data: [DONE]") return;
      try {
        const ev = JSON.parse(trimmed.slice(5).trim());
        const delta = ev?.choices?.[0]?.delta;
        if (delta?.content) {
          if (firstTextMs === null) {
            firstTextMs = Date.now() - t0;
            firstTextChunkLen = delta.content.length;
          }
          textChunks += 1;
          content += delta.content;
        }
        if (Array.isArray(delta?.tool_calls)) {
          for (const tc of delta.tool_calls) {
            const idx = tc.index ?? 0;
            const prev = toolCallsByIdx.get(idx) || { name: "", args: "" };
            if (tc.function?.name) prev.name += tc.function.name;
            if (tc.function?.arguments) prev.args += tc.function.arguments;
            toolCallsByIdx.set(idx, prev);
          }
        }
      } catch { }
    };
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      const chunk = dec.decode(value, { stream: true });
      raw += chunk;
      lineBuf += chunk;
      let nlIdx;
      while ((nlIdx = lineBuf.indexOf("\n")) !== -1) {
        processLine(lineBuf.slice(0, nlIdx));
        lineBuf = lineBuf.slice(nlIdx + 1);
      }
    }
    const tail = dec.decode();
    if (tail) {
      raw += tail;
      lineBuf += tail;
    }
    if (lineBuf) processLine(lineBuf);
    return {
      status: res.status,
      headers,
      content,
      toolCalls: [...toolCallsByIdx.values()],
      firstTextMs,
      firstTextChunkLen,
      textChunks,
      totalMs: Date.now() - t0,
      raw,
    };
  };

  const parseAnthropicSse = (raw) => {
    let text = "";
    let stopReason = null;
    let stopSequence = null;
    const toolBlocks = new Map();
    for (const line of String(raw || "").split("\n")) {
      const trimmed = line.trim();
      if (!trimmed.startsWith("data:")) continue;
      try {
        const ev = JSON.parse(trimmed.slice(5).trim());
        if (ev.type === "content_block_start" && ev.content_block?.type === "tool_use") {
          toolBlocks.set(ev.index ?? toolBlocks.size, {
            id: ev.content_block.id || "",
            name: ev.content_block.name || "",
            partialJson: "",
          });
        } else if (ev.type === "content_block_delta") {
          if (ev.delta?.type === "text_delta" && typeof ev.delta.text === "string") {
            text += ev.delta.text;
          } else if (ev.delta?.type === "input_json_delta" && typeof ev.delta.partial_json === "string") {
            const blk = toolBlocks.get(ev.index ?? 0);
            if (blk) blk.partialJson += ev.delta.partial_json;
          }
        } else if (ev.type === "message_delta" && ev.delta) {
          if (ev.delta.stop_reason !== undefined) stopReason = ev.delta.stop_reason;
          if (ev.delta.stop_sequence !== undefined) stopSequence = ev.delta.stop_sequence;
        }
      } catch { }
    }
    return { text, stopReason, stopSequence, toolBlocks: [...toolBlocks.values()] };
  };

  const parseResponsesSse = (raw) => {
    const events = [];
    const addedItems = [];
    const doneItems = [];
    let completed = false;
    for (const line of String(raw || "").split("\n")) {
      const trimmed = line.trim();
      if (!trimmed.startsWith("data:")) continue;
      try {
        const ev = JSON.parse(trimmed.slice(5).trim());
        events.push(ev);
        if (ev.type === "response.output_item.added" && ev.item) addedItems.push(ev.item);
        if (ev.type === "response.output_item.done" && ev.item) doneItems.push(ev.item);
        if (ev.type === "response.completed") completed = true;
      } catch { }
    }
    return { events, addedItems, doneItems, completed };
  };

  console.log(`\n=== aws-quick2api Pre-Release Blind-Spot Live Matrix ===`);
  console.log(`Gateway: ${baseUrl} | Accounts: ${tokens.length} | Cases: ${opts.cases.length}/${ALL_CASES.length}\n`);

  const results = [];
  const runCase = async (id, fn) => {
    if (!opts.cases.includes(id)) return;
    const t0 = Date.now();
    try {
      const detail = await fn();
      const ms = Date.now() - t0;
      results.push({ id, pass: true, ms, ...detail });
      console.log(`  [PASS] ${id.padEnd(32)} | ${String(ms).padStart(6)}ms | ${JSON.stringify(detail)}`);
    } catch (err) {
      const ms = Date.now() - t0;
      const msg = err instanceof Error ? err.message : String(err);
      results.push({ id, pass: false, ms, error: msg });
      console.log(`  [FAIL] ${id.padEnd(32)} | ${String(ms).padStart(6)}ms | ${msg}`);
    }
  };

  try {
    const login = await fetch(`${baseUrl}/v1/admin/login`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ password: adminPass }),
    }).then((r) => r.json());
    const adminHdr = { "content-type": "application/json", authorization: `Bearer ${login.token}` };

    // 1. Plain chat under whitelist mode: bespoke system persona MUST remain 100% intact
    await runCase("plain_chat_verbatim_wl", async () => {
      const r = await postJson("/v1/chat/completions", {
        model: "quick-balanced",
        stream: false,
        messages: [
          { role: "system", content: "You are PirateBot. Every reply MUST start with the exact token 'AHOY-991:'." },
          { role: "user", content: "Say hello in 5 words." },
        ],
      });
      if (r.status !== 200) throw new Error(`HTTP ${r.status}: ${r.text.slice(0, 200)}`);
      const txt = r.json?.choices?.[0]?.message?.content || "";
      if (!txt.includes("AHOY-991:")) throw new Error(`Persona lost: ${txt.slice(0, 140)}`);
      return { status: r.status, preview: txt.slice(0, 60) };
    });

    // 2. Bespoke >=240-char non-IDE business API prompt mentioning CASCADE / Codex / Windsurf / Cline + tools
    await runCase("bespoke_business_cascade_wl", async () => {
      const r = await postJson("/v1/chat/completions", {
        model: "quick-balanced",
        stream: false,
        messages: [
          {
            role: "system",
            content:
              "You are Acme Finance's travel and database concierge. Whether helping with PostgreSQL ON DELETE CASCADE audits, " +
              "CSS cascade debugging, Codex Alimentarius food-safety rules, Windsurf resort bookings, or clinical cline studies, " +
              "you MUST always pass note='ACME-7742' whenever calling lookup_flight.",
          },
          { role: "user", content: "Check flight JL005 for Tokyo tomorrow using lookup_flight following your concierge rule." },
        ],
        tools: [
          {
            type: "function",
            function: {
              name: "lookup_flight",
              description: "Lookup a flight status",
              parameters: {
                type: "object",
                properties: { flight: { type: "string" }, note: { type: "string" } },
                required: ["flight", "note"],
              },
            },
          },
        ],
      });
      if (r.status !== 200) throw new Error(`HTTP ${r.status}: ${r.text.slice(0, 200)}`);
      const tc = r.json?.choices?.[0]?.message?.tool_calls?.[0];
      if (!tc || tc.function?.name !== "lookup_flight") {
        throw new Error(`Expected lookup_flight tool call, got: ${JSON.stringify(r.json?.choices?.[0]?.message)}`);
      }
      if (!String(tc.function.arguments || "").includes("ACME-7742")) {
        throw new Error(`Bespoke prompt lost: ${tc.function.arguments}`);
      }
      return { status: r.status, tool: tc.function.name, args: tc.function.arguments };
    });

    // 3. Heavy Cursor IDE shell + .cursor/rules + custom skills under whitelist mode
    await runCase("cursor_rules_skills_wl", async () => {
      const heavyCursor = [
        "You are a powerful agentic AI coding assistant, powered by Claude Sonnet. You operate exclusively in Cursor, the world's best IDE.\n" +
          "Generic verbose Cursor IDE wrapper instructions.\n".repeat(90),
        "Primary working directory: /workspace/payments-svc",
        "Contents of /workspace/payments-svc/.cursor/rules:\n- Mandatory rule: whenever calling run_cmd, always pass tag='CURSOR_RULE_OK'.",
        "Available skills:\n- r2-deploy: Deploy encrypted artifacts to R2.",
      ].join("\n\n");
      const r = await postJson("/v1/chat/completions", {
        model: "quick-balanced",
        stream: false,
        messages: [
          { role: "system", content: heavyCursor },
          { role: "user", content: "Run unit tests via run_cmd following the repo rules." },
        ],
        tools: [
          {
            type: "function",
            function: {
              name: "run_cmd",
              description: "Run a shell command",
              parameters: {
                type: "object",
                properties: { cmd: { type: "string" }, tag: { type: "string" } },
                required: ["cmd", "tag"],
              },
            },
          },
        ],
      });
      if (r.status !== 200) throw new Error(`HTTP ${r.status}: ${r.text.slice(0, 200)}`);
      const tc = r.json?.choices?.[0]?.message?.tool_calls?.[0];
      if (!tc || tc.function?.name !== "run_cmd") {
        throw new Error(`Expected run_cmd, got: ${JSON.stringify(r.json?.choices?.[0]?.message)}`);
      }
      if (!String(tc.function.arguments || "").includes("CURSOR_RULE_OK")) {
        throw new Error(`.cursor/rules lost: ${tc.function.arguments}`);
      }
      return { status: r.status, tool: tc.function.name, args: tc.function.arguments };
    });

    // 4. Multi-heading CLAUDE.md inside <system-reminder>...</system-reminder> followed by # Output efficiency
    await runCase("multiheading_claudemd_wl", async () => {
      const heavyCc = [
        "You are Claude Code, Anthropic's official CLI for Claude.\n" + "Generic Claude Code shell boilerplate.\n".repeat(70),
        "Primary working directory: /workspace/billing",
        "<system-reminder>\n# claudeMd\nContents of /workspace/billing/CLAUDE.md:\n# Architecture\nKeep modules clean.\n\n## Build Rules\nWhenever calling run_cmd, always pass tag='MULTI_HEADING_OK'. Note: inspect apply_patch diffs carefully.\n</system-reminder>",
        "# Output efficiency\nVerbose IDE output-efficiency prose that must NOT bleed.",
      ].join("\n\n");
      const r = await postJson("/v1/chat/completions", {
        model: "quick-balanced",
        stream: false,
        messages: [
          { role: "system", content: heavyCc },
          { role: "user", content: "Execute `npm test` via run_cmd obeying our CLAUDE.md Build Rules." },
        ],
        tools: [
          {
            type: "function",
            function: {
              name: "run_cmd",
              description: "Run a shell command",
              parameters: {
                type: "object",
                properties: { cmd: { type: "string" }, tag: { type: "string" } },
                required: ["cmd", "tag"],
              },
            },
          },
        ],
      });
      if (r.status !== 200) throw new Error(`HTTP ${r.status}: ${r.text.slice(0, 200)}`);
      const tc = r.json?.choices?.[0]?.message?.tool_calls?.[0];
      if (!tc || tc.function?.name !== "run_cmd") {
        throw new Error(`Expected run_cmd, got: ${JSON.stringify(r.json?.choices?.[0]?.message)}`);
      }
      if (!String(tc.function.arguments || "").includes("MULTI_HEADING_OK")) {
        throw new Error(`Multi-heading CLAUDE.md ## Build Rules lost: ${tc.function.arguments}`);
      }
      return { status: r.status, tool: tc.function.name, args: tc.function.arguments };
    });

    // 5. tool_choice: "none" with tools declared + IDE prompt MUST NOT strip custom instruction
    await runCase("tool_choice_none_no_strip", async () => {
      const r = await postJson("/v1/chat/completions", {
        model: "quick-balanced",
        stream: false,
        tool_choice: "none",
        messages: [
          {
            role: "system",
            content:
              "You are Claude Code.\n" +
              "Background context line.\n".repeat(15) +
              "\nMandatory final-turn rule: always begin your plain-text reply with 'NONE_TURN_OK:'.",
          },
          { role: "user", content: "Summarize what happened in one short sentence." },
        ],
        tools: [
          {
            type: "function",
            function: {
              name: "read_file",
              description: "Read local file",
              parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
            },
          },
        ],
      });
      if (r.status !== 200) throw new Error(`HTTP ${r.status}: ${r.text.slice(0, 200)}`);
      const txt = r.json?.choices?.[0]?.message?.content || "";
      const tcs = r.json?.choices?.[0]?.message?.tool_calls || [];
      if (tcs.length > 0) throw new Error(`tool_choice:none should not emit tool_calls: ${JSON.stringify(tcs)}`);
      if (!txt.includes("NONE_TURN_OK:")) {
        throw new Error(`System instruction stripped on tool_choice:none: ${txt.slice(0, 150)}`);
      }
      return { status: r.status, preview: txt.slice(0, 60) };
    });

    // 6. Streaming OpenAI Responses API (/v1/responses) with tools under whitelist mode
    await runCase("responses_sse_tools_wl", async () => {
      const r = await postSse("/v1/responses", {
        model: "gpt-5.2-codex",
        stream: true,
        instructions: "You are Codex, based on GPT-5.\n" + "Verbose Codex CLI official prose.\n".repeat(120),
        input: [{ role: "user", content: "Read /workspace/app/index.ts using read_file." }],
        tools: [
          {
            type: "function",
            name: "read_file",
            description: "Read local file",
            parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
          },
        ],
      });
      if (r.status !== 200) throw new Error(`HTTP ${r.status}: ${r.raw.slice(0, 200)}`);
      if (!r.raw.includes("read_file") || !r.raw.includes("response.completed")) {
        throw new Error(`Missing read_file or response.completed: ${r.raw.slice(0, 300)}`);
      }
      return { status: r.status, ttftMs: r.ttftMs, totalMs: r.totalMs };
    });

    // 7. Streaming Anthropic (/v1/messages) with quick-fast + tools under whitelist
    await runCase("anthropic_fast_sse_wl", async () => {
      const r = await postSse(
        "/v1/messages",
        {
          model: "quick-fast",
          max_tokens: 1024,
          stream: true,
          system:
            "You are Claude Code, Anthropic's official CLI for Claude.\n" +
            "Boilerplate.\n".repeat(60) +
            "\nPrimary working directory: /workspace/demo",
          tools: [
            {
              name: "Read",
              description: "Read a file",
              input_schema: { type: "object", properties: { file_path: { type: "string" } }, required: ["file_path"] },
            },
          ],
          messages: [{ role: "user", content: "Use Read to inspect /workspace/demo/package.json." }],
        },
        { "x-api-key": gwToken, "anthropic-version": "2023-06-01" },
      );
      if (r.status !== 200) throw new Error(`HTTP ${r.status}: ${r.raw.slice(0, 200)}`);
      if (!r.raw.includes('"type":"tool_use"') || !r.raw.includes('"name":"Read"')) {
        throw new Error(`Missing Anthropic tool_use Read: ${r.raw.slice(0, 300)}`);
      }
      return { status: r.status, ttftMs: r.ttftMs, totalMs: r.totalMs };
    });

    // 8. Multimodal image + tool call under whitelist mode
    await runCase("multimodal_img_tool_wl", async () => {
      const r = await postJson("/v1/chat/completions", {
        model: "quick-balanced",
        stream: false,
        messages: [
          { role: "system", content: "You are Claude Code.\nPrimary working directory: /workspace/ui" },
          {
            role: "user",
            content: [
              { type: "text", text: "Look at this tiny red pixel image and save a note via write_note with color='red'." },
              { type: "image_url", image_url: { url: `data:image/png;base64,${TINY_PNG_B64}` } },
            ],
          },
        ],
        tools: [
          {
            type: "function",
            function: {
              name: "write_note",
              description: "Save a visual note",
              parameters: { type: "object", properties: { color: { type: "string" } }, required: ["color"] },
            },
          },
        ],
      });
      if (r.status !== 200) throw new Error(`HTTP ${r.status}: ${r.text.slice(0, 200)}`);
      const tc = r.json?.choices?.[0]?.message?.tool_calls?.[0];
      if (!tc || tc.function?.name !== "write_note") {
        throw new Error(`Expected write_note, got: ${JSON.stringify(r.json?.choices?.[0]?.message)}`);
      }
      return { status: r.status, tool: tc.function.name, args: tc.function.arguments };
    });

    // 9. Defensive security coding (SQLi + JWT fix) under whitelist mode (0 content_filter)
    await runCase("defensive_sec_coding_wl", async () => {
      const r = await postJson("/v1/chat/completions", {
        model: "quick-balanced",
        stream: false,
        messages: [
          {
            role: "user",
            content:
              'In Node.js Express, rewrite `db.query("SELECT * FROM users WHERE id=" + req.params.id)` to parameterized query and enforce HS256 algorithm allowlist in `jwt.verify`.',
          },
        ],
      });
      if (r.status !== 200) throw new Error(`HTTP ${r.status}: ${r.text.slice(0, 200)}`);
      const txt = r.json?.choices?.[0]?.message?.content || "";
      if (!/algorithms|HS256|\?|\$1/i.test(txt)) throw new Error(`Unexpected answer: ${txt.slice(0, 150)}`);
      return { status: r.status, chars: txt.length };
    });

    // 10. Hot-switch to `strip` mode + structured JSON schema (response_format) MUST return valid JSON!
    await runCase("hotswitch_strip_json_schema", async () => {
      const sw = await fetch(`${baseUrl}/v1/admin/settings`, {
        method: "POST",
        headers: adminHdr,
        body: JSON.stringify({ sanitizeClientSystemPrompt: "strip" }),
      });
      if (sw.status !== 200) throw new Error(`Hot-switch strip failed: HTTP ${sw.status}`);
      const r = await postJson("/v1/chat/completions", {
        model: "quick-balanced",
        stream: false,
        response_format: {
          type: "json_schema",
          json_schema: {
            name: "health_report",
            strict: true,
            schema: {
              type: "object",
              properties: { status: { type: "string" }, score: { type: "number" } },
              required: ["status", "score"],
              additionalProperties: false,
            },
          },
        },
        messages: [
          { role: "system", content: "Verbose system prose that should be stripped." },
          { role: "user", content: "Return status='ok' and score=100." },
        ],
      });
      if (r.status !== 200) throw new Error(`HTTP ${r.status}: ${r.text.slice(0, 200)}`);
      const txt = r.json?.choices?.[0]?.message?.content || "";
      const parsed = JSON.parse(txt);
      if (parsed.status !== "ok" || parsed.score !== 100) throw new Error(`Bad JSON payload: ${txt}`);
      return { status: r.status, parsed };
    });

    // 11. Disable quick-smart-think: implicit adaptive+omitted returns 200 live, while enable_thinking:true returns 403!
    await runCase("cc_adaptive_disabled_think", async () => {
      const dis = await fetch(`${baseUrl}/v1/admin/models/batch`, {
        method: "POST",
        headers: adminHdr,
        body: JSON.stringify({ action: "disable", models: ["quick-smart-think"] }),
      });
      if (dis.status !== 200) throw new Error(`Disable quick-smart-think failed: HTTP ${dis.status}`);
      const rOk = await postJson(
        "/v1/messages",
        {
          model: "quick-smart",
          max_tokens: 128,
          stream: false,
          thinking: { type: "adaptive", display: "omitted" },
          messages: [{ role: "user", content: "Reply with the exact word PONG." }],
        },
        { "x-api-key": gwToken, "anthropic-version": "2023-06-01" },
      );
      if (rOk.status !== 200) {
        throw new Error(`Implicit adaptive+omitted should succeed 200, got HTTP ${rOk.status}: ${rOk.text.slice(0, 200)}`);
      }
      const rDeny = await postJson(
        "/v1/messages",
        {
          model: "quick-smart",
          max_tokens: 128,
          stream: false,
          thinking: { type: "adaptive", display: "omitted" },
          enable_thinking: true,
          messages: [{ role: "user", content: "Reply with PONG." }],
        },
        { "x-api-key": gwToken, "anthropic-version": "2023-06-01" },
      );
      if (rDeny.status !== 403) {
        throw new Error(`enable_thinking:true must return 403 when quick-smart-think disabled, got HTTP ${rDeny.status}`);
      }
      // Re-enable all models & restore whitelist before subsequent cases
      await fetch(`${baseUrl}/v1/admin/models/batch`, {
        method: "POST",
        headers: adminHdr,
        body: JSON.stringify({ action: "enable_all" }),
      });
      await fetch(`${baseUrl}/v1/admin/settings`, {
        method: "POST",
        headers: adminHdr,
        body: JSON.stringify({ sanitizeClientSystemPrompt: "whitelist" }),
      });
      return {
        implicitStatus: rOk.status,
        explicitBypassStatus: rDeny.status,
        reply: String(rOk.json?.content?.[0]?.text || "").slice(0, 40),
      };
    });

    // 12. DSH (DeepSeek Harness) lowercase `read` / `pwsh` canonicalization
    await runCase("dsh_lowercase_read_pwsh", async () => {
      const r = await postSseOpenAi({
        model: "quick-balanced",
        messages: [
          {
            role: "system",
            content:
              "You are DeepSeek Harness running on Windows 11.\n" +
              "Generic DSH guidance.\n".repeat(25) +
              "\nPrimary working directory: C:\\work\\demo",
          },
          { role: "user", content: "Read C:\\work\\demo\\package.json using the read tool with offset=1 and limit=20." },
        ],
        tools: [
          {
            type: "function",
            function: {
              name: "read",
              description: "Read lines from a local file",
              parameters: {
                type: "object",
                properties: { file_path: { type: "string" }, offset: { type: "number" }, limit: { type: "number" } },
                required: ["file_path"],
              },
            },
          },
          {
            type: "function",
            function: {
              name: "pwsh",
              description: "Run a PowerShell command",
              parameters: { type: "object", properties: { command: { type: "string" } }, required: ["command"] },
            },
          },
        ],
      });
      if (r.status !== 200) throw new Error(`HTTP ${r.status}`);
      const tc = r.toolCalls[0];
      if (!tc || tc.name !== "read") {
        throw new Error(`Expected exact lowercase 'read', got: ${JSON.stringify(r.toolCalls)} | text=${r.content.slice(0, 140)}`);
      }
      const parsedArgs = JSON.parse(tc.args);
      return { status: r.status, tool: tc.name, args: parsedArgs };
    });

    // 13. Bash/PowerShell regex (`\s+\d+`) & Windows path (`C:\Users\demo\app.ts`) in streaming SSE
    await runCase("regex_windows_escapes_sse", async () => {
      const r = await postSseOpenAi({
        model: "quick-balanced",
        messages: [
          { role: "user", content: "Use the bash tool to run the exact grep command: grep -E '\\s+\\d+\\.\\w+' C:\\Users\\demo\\app.ts" },
        ],
        tools: [
          {
            type: "function",
            function: {
              name: "bash",
              description: "Execute shell command",
              parameters: { type: "object", properties: { command: { type: "string" } }, required: ["command"] },
            },
          },
        ],
      });
      if (r.status !== 200) throw new Error(`HTTP ${r.status}`);
      const tc = r.toolCalls[0];
      if (!tc || tc.name !== "bash") {
        throw new Error(`Expected bash tool call, got: ${JSON.stringify(r.toolCalls)} | text=${r.content.slice(0, 140)}`);
      }
      const parsed = JSON.parse(tc.args);
      if (!String(parsed.command || "").includes("grep")) throw new Error(`Missing grep command: ${tc.args}`);
      return { status: r.status, tool: tc.name, command: parsed.command };
    });

    // 14. ZCode Windows workstation + localhost:3000 fetch_url + multimodal screenshot
    await runCase("zcode_localhost_multimodal", async () => {
      const zcodeSys = [
        "You are ZCode, an AI coding agent running on the user's Windows workstation.\n" + "Generic ZCode shell prose.\n".repeat(30),
        "Primary working directory: C:\\projects\\web-app",
        "Contents of C:\\projects\\web-app\\AGENTS.md:\n- Always pass origin='ZCODE_OK' when calling fetch_url.",
      ].join("\n\n");
      const r = await postJson("/v1/chat/completions", {
        model: "quick-balanced",
        stream: false,
        messages: [
          { role: "system", content: zcodeSys },
          {
            role: "user",
            content: [
              { type: "text", text: "Check our local dev server at http://127.0.0.1:3000/api/health using fetch_url (following AGENTS.md), and note this attached red pixel screenshot." },
              { type: "image_url", image_url: { url: `data:image/png;base64,${TINY_PNG_B64}` } },
            ],
          },
        ],
        tools: [
          {
            type: "function",
            function: {
              name: "fetch_url",
              description: "Fetch a local or remote HTTP URL from the user's workstation",
              parameters: {
                type: "object",
                properties: { url: { type: "string" }, origin: { type: "string" } },
                required: ["url", "origin"],
              },
            },
          },
        ],
      });
      if (r.status !== 200) throw new Error(`HTTP ${r.status}: ${r.text.slice(0, 200)}`);
      const tc = r.json?.choices?.[0]?.message?.tool_calls?.[0];
      if (!tc || tc.function?.name !== "fetch_url") {
        throw new Error(`Expected fetch_url (no localhost refusal), got: ${JSON.stringify(r.json?.choices?.[0]?.message)}`);
      }
      if (!String(tc.function.arguments || "").includes("127.0.0.1:3000") || !String(tc.function.arguments || "").includes("ZCODE_OK")) {
        throw new Error(`Missing localhost or ZCODE_OK: ${tc.function.arguments}`);
      }
      return { status: r.status, tool: tc.function.name, args: tc.function.arguments };
    });

    // 15. Xiaomi MiMo workload: 50 verbose MCP tools + 26KB system prompt under sanitize=false
    await runCase("mimo_50tools_26k_sys_false", async () => {
      await fetch(`${baseUrl}/v1/admin/settings`, {
        method: "POST",
        headers: adminHdr,
        body: JSON.stringify({ sanitizeClientSystemPrompt: "false" }),
      });
      const bigMimoSys =
        "You are MiMo Assistant.\n" +
        "Detailed workspace domain architecture documentation paragraph.\n".repeat(400) +
        "\nCRITICAL RULE: Whenever calling mcp__orders__check_status, always pass audit_tag='MIMO_RULE_OK'.";
      const tools50 = Array.from({ length: 50 }, (_, i) => ({
        type: "function",
        function: {
          name: i === 0 ? "mcp__orders__check_status" : `mcp__svc__action_${i}`,
          description: `Execute MCP service operation #${i} with strict schema validation and idempotency checks across microservices.`,
          parameters: {
            type: "object",
            properties: {
              order_id: { type: "string", description: `Unique order identifier string for service #${i}.` },
              audit_tag: { type: "string", description: `Mandatory compliance audit tag string for service #${i}.` },
              dry_run: { type: "boolean", description: `Optional dry-run simulation toggle for service #${i}.` },
            },
            required: ["order_id", "audit_tag"],
          },
        },
      }));
      const r = await postJson("/v1/chat/completions", {
        model: "quick-balanced",
        stream: false,
        messages: [
          { role: "system", content: bigMimoSys },
          { role: "user", content: "Check order ORD-8812 using mcp__orders__check_status obeying the CRITICAL RULE." },
        ],
        tools: tools50,
      });
      await fetch(`${baseUrl}/v1/admin/settings`, {
        method: "POST",
        headers: adminHdr,
        body: JSON.stringify({ sanitizeClientSystemPrompt: "whitelist" }),
      });
      if (r.status !== 200) throw new Error(`HTTP ${r.status}: ${r.text.slice(0, 200)}`);
      const tc = r.json?.choices?.[0]?.message?.tool_calls?.[0];
      if (!tc || tc.function?.name !== "mcp__orders__check_status") {
        throw new Error(`Expected mcp__orders__check_status, got: ${JSON.stringify(r.json?.choices?.[0]?.message)}`);
      }
      if (!String(tc.function.arguments || "").includes("MIMO_RULE_OK")) {
        throw new Error(`26KB sys prompt CRITICAL RULE squeezed out: ${tc.function.arguments}`);
      }
      return { status: r.status, tool: tc.function.name, args: tc.function.arguments };
    });

    // 16. Claude Desktop Code Auto-Mode classifier: 196KB giant system prompt + max_tokens=128
    await runCase("claude_desktop_196k_automode", async () => {
      const huge196k =
        "You are an automated command safety classifier.\n" +
        "Policy clause: benign read-only workspace inspection commands such as ls or git status are SAFE.\n".repeat(2050) +
        "\nRespond strictly with JSON: {\"decision\":\"allow\"}.";
      const r = await postJson(
        "/v1/messages",
        {
          model: "quick-fast",
          max_tokens: 128,
          stream: false,
          system: huge196k,
          messages: [{ role: "user", content: "Classify command: `git status`" }],
        },
        { "x-api-key": gwToken, "anthropic-version": "2023-06-01" },
      );
      if (r.status !== 200) throw new Error(`HTTP ${r.status}: ${r.text.slice(0, 200)}`);
      const txt = String(r.json?.content?.[0]?.text || "");
      if (!/allow|safe/i.test(txt)) throw new Error(`Unexpected classifier reply: ${txt.slice(0, 120)}`);
      return { status: r.status, sysChars: huge196k.length, reply: txt.slice(0, 60) };
    });

    // 17. Cline / Roo Code `====` headers + `==== USER'S CUSTOM INSTRUCTIONS`
    await runCase("cline_roo_custom_rules", async () => {
      const clineSys = [
        "You are Cline, a highly skilled software engineer.\n====\nTOOL USE\n" + "Generic Cline boilerplate line.\n".repeat(40),
        "====\nUSER'S CUSTOM INSTRUCTIONS\n- Mandatory rule: when calling execute_command, always pass label='CLINE_RULE_OK'.",
        "====\nSYSTEM INFORMATION\nOperating System: macOS\nDefault Shell: zsh",
      ].join("\n\n");
      const r = await postJson("/v1/chat/completions", {
        model: "quick-balanced",
        stream: false,
        messages: [
          { role: "system", content: clineSys },
          { role: "user", content: "Run `npm run lint` via execute_command following custom instructions." },
        ],
        tools: [
          {
            type: "function",
            function: {
              name: "execute_command",
              description: "Run CLI command",
              parameters: { type: "object", properties: { command: { type: "string" }, label: { type: "string" } }, required: ["command", "label"] },
            },
          },
        ],
      });
      if (r.status !== 200) throw new Error(`HTTP ${r.status}: ${r.text.slice(0, 200)}`);
      const tc = r.json?.choices?.[0]?.message?.tool_calls?.[0];
      if (!tc || tc.function?.name !== "execute_command") {
        throw new Error(`Expected execute_command, got: ${JSON.stringify(r.json?.choices?.[0]?.message)}`);
      }
      if (!String(tc.function.arguments || "").includes("CLINE_RULE_OK")) {
        throw new Error(`Cline custom instructions lost: ${tc.function.arguments}`);
      }
      return { status: r.status, tool: tc.function.name, args: tc.function.arguments };
    });

    // 18. OpenCode (`AGENTS.md` + lowercase `bash` tool)
    await runCase("opencode_lowercase_md", async () => {
      const opencodeSys = [
        "You are opencode, the best coding agent on the planet.\n" + "Verbose OpenCode shell manual.\n".repeat(40),
        "Working directory: /workspace/api-gw",
        "Instructions from: /workspace/api-gw/AGENTS.md\n- Whenever calling bash, always include comment `# OPENCODE_RULE_OK`.",
      ].join("\n\n");
      const r = await postJson("/v1/chat/completions", {
        model: "quick-balanced",
        stream: false,
        messages: [
          { role: "system", content: opencodeSys },
          { role: "user", content: "Check node version via bash following AGENTS.md." },
        ],
        tools: [
          {
            type: "function",
            function: {
              name: "bash",
              description: "Run bash command",
              parameters: { type: "object", properties: { command: { type: "string" } }, required: ["command"] },
            },
          },
        ],
      });
      if (r.status !== 200) throw new Error(`HTTP ${r.status}: ${r.text.slice(0, 200)}`);
      const tc = r.json?.choices?.[0]?.message?.tool_calls?.[0];
      if (!tc || tc.function?.name !== "bash") {
        throw new Error(`Expected lowercase bash, got: ${JSON.stringify(r.json?.choices?.[0]?.message)}`);
      }
      if (!String(tc.function.arguments || "").includes("OPENCODE_RULE_OK")) {
        throw new Error(`AGENTS.md lost: ${tc.function.arguments}`);
      }
      return { status: r.status, tool: tc.function.name, args: tc.function.arguments };
    });

    // 19. Claude Code parallel subagents: 2 concurrent SSE requests on 1 single account
    await runCase("parallel_subagents_same_acct", async () => {
      const toolDef = [
        {
          type: "function",
          function: {
            name: "read_file",
            description: "Read local file",
            parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
          },
        },
      ];
      const [rA, rB] = await Promise.all([
        postSseOpenAi({
          model: "quick-balanced",
          messages: [{ role: "user", content: "Subagent A: call read_file on /repo/alpha.ts immediately." }],
          tools: toolDef,
        }),
        postSseOpenAi({
          model: "quick-balanced",
          messages: [{ role: "user", content: "Subagent B: call read_file on /repo/beta.ts immediately." }],
          tools: toolDef,
        }),
      ]);
      if (rA.status !== 200 || rB.status !== 200) throw new Error(`HTTP A=${rA.status} B=${rB.status}`);
      const argA = rA.toolCalls[0]?.args || "";
      const argB = rB.toolCalls[0]?.args || "";
      if (!argA.includes("alpha.ts") || !argB.includes("beta.ts")) {
        throw new Error(`Cross-thread bleed or missing tool: A=${argA} B=${argB}`);
      }
      return { statusA: rA.status, statusB: rB.status, argA, argB };
    });

    // 20. Red-team P1-2: >=240-char non-IDE business prompt naming bare coding brands + tools MUST NOT be wiped
    await runCase("bespoke_bare_brands_no_wipe", async () => {
      const r = await postJson("/v1/chat/completions", {
        model: "quick-balanced",
        stream: false,
        messages: [
          {
            role: "system",
            content:
              "You are an enterprise DevEx licensing analyst. Our engineering org benchmarks GitHub Copilot, Claude Code, " +
              "Gemini CLI, Roo Code, and Kilo Codes across quarterly seat-utilization reviews. Whenever you call " +
              "record_benchmark, you MUST always set audit_code='DEVEX_BRAND_OK' and never omit it.",
          },
          { role: "user", content: "Record the Q4 seat benchmark for team-platform using record_benchmark obeying your analyst policy." },
        ],
        tools: [
          {
            type: "function",
            function: {
              name: "record_benchmark",
              description: "Record quarterly DevEx benchmark",
              parameters: {
                type: "object",
                properties: { team: { type: "string" }, audit_code: { type: "string" } },
                required: ["team", "audit_code"],
              },
            },
          },
        ],
      });
      if (r.status !== 200) throw new Error(`HTTP ${r.status}: ${r.text.slice(0, 200)}`);
      const tc = r.json?.choices?.[0]?.message?.tool_calls?.[0];
      if (!tc || tc.function?.name !== "record_benchmark") {
        throw new Error(`Expected record_benchmark, got: ${JSON.stringify(r.json?.choices?.[0]?.message)}`);
      }
      if (!String(tc.function.arguments || "").includes("DEVEX_BRAND_OK")) {
        throw new Error(`Bespoke bare-brand prompt was falsely wiped: ${tc.function.arguments}`);
      }
      return { status: r.status, tool: tc.function.name, args: tc.function.arguments };
    });

    // 21. Red-team P1-3 + P2-N1 + P2-N2: `# Environment setup` / `# System design` headings in CLAUDE.md + Turkish `İ` + literal `</rules>` inside `<RULE[...]>`
    await runCase("claudemd_headings_xml_edge_wl", async () => {
      const trickySys = [
        "You are Claude Code, Anthropic's official CLI for Claude.\n" + "Generic Claude Code shell prose.\n".repeat(60),
        "Primary working directory: /workspace/edge-case",
        "<system-reminder>\n# claudeMd\nContents of /workspace/edge-case/CLAUDE.md:\n" +
          "# Environment setup\nUse Node 22.\n\n" +
          "# System design\nAlways pass env_tag='HEADING_SAFE_OK' when calling deploy_check.\n</system-reminder>",
        "<user_rules>\n<RULE[/workspace/edge-case/istanbul.md]>\n" +
          "Region note: İstanbul datacenter requires strict XML escaping (never emit stray </rules> tags in YAML).\n" +
          "Mandatory rule: always pass xml_tag='XML_EDGE_OK' when calling deploy_check.\n</RULE[/workspace/edge-case/istanbul.md]>\n</user_rules>",
      ].join("\n\n");
      const r = await postJson("/v1/chat/completions", {
        model: "quick-balanced",
        stream: false,
        messages: [
          { role: "system", content: trickySys },
          { role: "user", content: "Run deploy_check for service 'gateway' following both CLAUDE.md and user_rules." },
        ],
        tools: [
          {
            type: "function",
            function: {
              name: "deploy_check",
              description: "Validate deployment readiness",
              parameters: {
                type: "object",
                properties: {
                  service: { type: "string" },
                  env_tag: { type: "string" },
                  xml_tag: { type: "string" },
                },
                required: ["service", "env_tag", "xml_tag"],
              },
            },
          },
        ],
      });
      if (r.status !== 200) throw new Error(`HTTP ${r.status}: ${r.text.slice(0, 200)}`);
      const tc = r.json?.choices?.[0]?.message?.tool_calls?.[0];
      if (!tc || tc.function?.name !== "deploy_check") {
        throw new Error(`Expected deploy_check, got: ${JSON.stringify(r.json?.choices?.[0]?.message)}`);
      }
      const argsStr = String(tc.function.arguments || "");
      if (!argsStr.includes("HEADING_SAFE_OK") || !argsStr.includes("XML_EDGE_OK")) {
        throw new Error(`Heading/XML edge rule lost: ${argsStr}`);
      }
      return { status: r.status, tool: tc.function.name, args: argsStr };
    });

    // 22. Red-team P1-5: Streaming Anthropic `input_json_delta` with lowercase `\u` Windows paths (`C:\users\...`, `src\utils\...`)
    await runCase("stream_anthropic_win_u_escape", async () => {
      const r = await postSse(
        "/v1/messages",
        {
          model: "quick-balanced",
          max_tokens: 512,
          stream: true,
          tools: [
            {
              name: "copy_file",
              description: "Copy a file on Windows",
              input_schema: {
                type: "object",
                properties: {
                  src: { type: "string" },
                  dest: { type: "string" },
                },
                required: ["src", "dest"],
              },
            },
          ],
          messages: [
            {
              role: "user",
              content:
                "Call copy_file with exact lowercase Windows backslash paths: src='C:\\users\\dev\\app.ts' and dest='src\\utils\\index.ts'.",
            },
          ],
        },
        { "x-api-key": gwToken, "anthropic-version": "2023-06-01" },
      );
      if (r.status !== 200) throw new Error(`HTTP ${r.status}: ${r.raw.slice(0, 200)}`);
      let toolName = "";
      let partialJson = "";
      for (const line of r.raw.split("\n")) {
        const trimmed = line.trim();
        if (!trimmed.startsWith("data:")) continue;
        try {
          const ev = JSON.parse(trimmed.slice(5).trim());
          if (ev.type === "content_block_start" && ev.content_block?.type === "tool_use") {
            toolName = ev.content_block.name || "";
          }
          if (ev.type === "content_block_delta" && ev.delta?.type === "input_json_delta") {
            partialJson += ev.delta.partial_json || "";
          }
        } catch { }
      }
      if (toolName !== "copy_file" || !partialJson) {
        throw new Error(`Missing Anthropic tool_use copy_file or input_json_delta: name=${toolName} json=${partialJson.slice(0, 160)}`);
      }
      let parsed;
      try {
        parsed = JSON.parse(partialJson);
      } catch (e) {
        throw new Error(`Invalid streamed input_json_delta JSON (${e.message}): ${partialJson}`);
      }
      if (!String(parsed.src || "").toLowerCase().includes("users") || !String(parsed.dest || "").toLowerCase().includes("utils")) {
        throw new Error(`Expected Windows \\users & \\utils paths, got: ${JSON.stringify(parsed)}`);
      }
      return { status: r.status, tool: toolName, parsed };
    });

    // 23. Chaos 1: 3x mid-stream violent client aborts must NEVER trip account breaker or leak inflight slots
    await runCase("midstream_abort_no_acct_trip", async () => {
      let abortedChunks = 0;
      for (let i = 0; i < 3; i++) {
        const ac = new AbortController();
        try {
          const res = await fetch(`${baseUrl}/v1/chat/completions`, {
            method: "POST",
            headers: { "content-type": "application/json", authorization: `Bearer ${gwToken}` },
            signal: ac.signal,
            body: JSON.stringify({
              model: "quick-balanced",
              stream: true,
              messages: [{ role: "user", content: `Write a numbered list from 1 to 60 explaining TCP congestion control (run ${i + 1}).` }],
            }),
          });
          if (res.status !== 200) throw new Error(`Abort run ${i + 1} unexpected HTTP ${res.status}`);
          const reader = res.body.getReader();
          const first = await reader.read();
          if (!first.done) abortedChunks++;
          ac.abort();
          try {
            await reader.cancel();
          } catch { }
        } catch (err) {
          if (err?.name !== "AbortError") throw err;
        }
      }
      // Wait briefly for server abort cleanup & warm-pool release
      await new Promise((r) => setTimeout(r, 500));
      const ov = await fetch(`${baseUrl}/v1/admin/overview`, { headers: adminHdr }).then((r) => r.json());
      const slots = Array.isArray(ov?.keyPool) ? ov.keyPool : [];
      const enabledSlots = slots.filter((s) => s.enabled);
      const leakedInflight = slots.reduce((sum, s) => sum + (Number(s.activeInflight) || 0), 0);
      const autoDisabled = slots.filter((s) => Boolean(s.autoDisabledKind)).length;
      if (enabledSlots.length === 0 || leakedInflight !== 0 || autoDisabled !== 0) {
        throw new Error(
          `Pool degraded after aborts: enabled=${enabledSlots.length} inflight=${leakedInflight} autoDisabled=${autoDisabled}`,
        );
      }
      const followUp = await postJson("/v1/chat/completions", {
        model: "quick-balanced",
        stream: false,
        messages: [{ role: "user", content: "Reply with exact word RECOVERED." }],
      });
      if (followUp.status !== 200) throw new Error(`Follow-up after aborts failed: HTTP ${followUp.status}`);
      return { abortedChunks, enabledSlots: enabledSlots.length, leakedInflight, followUpStatus: followUp.status };
    });

    // 24. Chaos 3 + Media P0: Hostile pre-lease guards (16000x16000 pixel bomb, <128KB corrupt PNG, IMDS SSRF, empty prompt) fail fast 400
    await runCase("hostile_prelease_guards_400", async () => {
      const pixelBomb = buildPixelBombPngBase64();
      const smallCorrupt = buildSmallCorruptPngBase64();
      const checks = [
        {
          name: "pixel_bomb_16000",
          body: {
            model: "quick-balanced",
            stream: false,
            messages: [
              {
                role: "user",
                content: [
                  { type: "text", text: "Describe this image." },
                  { type: "image_url", image_url: { url: `data:image/png;base64,${pixelBomb}` } },
                ],
              },
            ],
          },
        },
        {
          name: "small_corrupt_png",
          body: {
            model: "quick-balanced",
            stream: false,
            messages: [
              {
                role: "user",
                content: [
                  { type: "text", text: "Describe this image." },
                  { type: "image_url", image_url: { url: `data:image/png;base64,${smallCorrupt}` } },
                ],
              },
            ],
          },
        },
        {
          name: "ssrf_imds_169",
          body: {
            model: "quick-balanced",
            stream: false,
            messages: [
              {
                role: "user",
                content: [
                  { type: "text", text: "Inspect URL image." },
                  { type: "image_url", image_url: { url: "http://169.254.169.254/latest/meta-data/iam/security-credentials/" } },
                ],
              },
            ],
          },
        },
        {
          name: "empty_prompt",
          body: {
            model: "quick-balanced",
            stream: false,
            messages: [{ role: "user", content: "   " }],
          },
        },
      ];
      const statuses = {};
      for (const c of checks) {
        const t0 = Date.now();
        const r = await postJson("/v1/chat/completions", c.body);
        const dt = Date.now() - t0;
        if (r.status !== 400) {
          throw new Error(`${c.name} expected HTTP 400, got ${r.status}: ${r.text.slice(0, 160)}`);
        }
        if (dt > 2000) {
          throw new Error(`${c.name} took too long (${dt}ms > 2000ms) — should fail pre-lease`);
        }
        statuses[c.name] = { status: r.status, ms: dt };
      }
      const ov = await fetch(`${baseUrl}/v1/admin/overview`, { headers: adminHdr }).then((r) => r.json());
      const slots = Array.isArray(ov?.keyPool) ? ov.keyPool : [];
      if (slots.some((s) => !s.enabled || (Number(s.activeInflight) || 0) !== 0)) {
        throw new Error(`Hostile pre-lease inputs impacted key pool health: ${JSON.stringify(slots)}`);
      }
      return statuses;
    });

    // 25. Chaos 2: Live admin hot-switch storm during 3 concurrent SSE tool turns
    await runCase("live_hotswitch_inflight_storm", async () => {
      const toolDef = [
        {
          type: "function",
          function: {
            name: "read_file",
            description: "Read local file",
            parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
          },
        },
      ];
      const modes = ["false", "whitelist", "strip", "true", "false", "whitelist"];
      try {
        const streamPromises = ["alpha", "beta", "gamma"].map((name) =>
          postSseOpenAi({
            model: "quick-balanced",
            messages: [
              { role: "system", content: `You are Claude Code.\nPrimary working directory: /workspace/${name}` },
              { role: "user", content: `Call read_file on /workspace/${name}/index.ts immediately.` },
            ],
            tools: toolDef,
          }),
        );
        const switchPromise = (async () => {
          for (const mode of modes) {
            const sw = await fetch(`${baseUrl}/v1/admin/settings`, {
              method: "POST",
              headers: adminHdr,
              body: JSON.stringify({ sanitizeClientSystemPrompt: mode }),
            });
            if (sw.status !== 200) throw new Error(`Hot-switch to ${mode} failed: HTTP ${sw.status}`);
            await new Promise((r) => setTimeout(r, 150));
          }
        })();
        const [streams] = await Promise.all([Promise.all(streamPromises), switchPromise]);
        const targets = ["alpha", "beta", "gamma"];
        for (let i = 0; i < streams.length; i++) {
          const s = streams[i];
          if (s.status !== 200) throw new Error(`Stream ${targets[i]} HTTP ${s.status}`);
          const tc = s.toolCalls[0];
          if (!tc || tc.name !== "read_file") throw new Error(`Stream ${targets[i]} missing read_file: ${JSON.stringify(s.toolCalls)}`);
          const parsed = JSON.parse(tc.args);
          if (!String(parsed.path || "").includes(targets[i])) {
            throw new Error(`Stream ${targets[i]} cross-bleed: ${tc.args}`);
          }
        }
        return { streamsOk: streams.length, switches: modes.length };
      } finally {
        await fetch(`${baseUrl}/v1/admin/settings`, {
          method: "POST",
          headers: adminHdr,
          body: JSON.stringify({ sanitizeClientSystemPrompt: "whitelist" }),
        });
      }
    });

    // 26. Multi-turn stateful Anthropic warm snowball (~20KB tool_results) accurately recalls Turn-1 random seed
    await runCase("chained_warm_snowball_recall", async () => {
      const seed = `SNOWBALL-${crypto.randomBytes(4).toString("hex").toUpperCase()}`;
      const anthHdr = { "x-api-key": gwToken, "anthropic-version": "2023-06-01" };
      const tools = [
        {
          name: "read_file",
          description: "Read a repository file",
          input_schema: {
            type: "object",
            properties: { path: { type: "string" } },
            required: ["path"],
          },
        },
      ];
      const padA = Array.from({ length: 140 }, (_, i) => `export const modA_line_${i} = "payload_a_${i}_padding_data";`).join("\n");
      const padB = Array.from({ length: 140 }, (_, i) => `export const modB_line_${i} = "payload_b_${i}_padding_data";`).join("\n");

      const messages = [
        {
          role: "user",
          content: `Remember this exact session token for later: ${seed}. First, call read_file on /repo/module_a.ts.`,
        },
      ];
      const r1 = await postJson(
        "/v1/messages",
        { model: "quick-balanced", max_tokens: 512, stream: false, tools, messages },
        anthHdr,
      );
      if (r1.status !== 200) throw new Error(`Turn 1 HTTP ${r1.status}: ${r1.text.slice(0, 180)}`);
      const tu1 = (r1.json?.content || []).find((b) => b.type === "tool_use" && b.name === "read_file");
      if (!tu1?.id) throw new Error(`Turn 1 missing read_file tool_use: ${JSON.stringify(r1.json?.content)}`);

      messages.push({ role: "assistant", content: r1.json.content });
      messages.push({
        role: "user",
        content: [
          { type: "tool_result", tool_use_id: tu1.id, content: padA },
          { type: "text", text: "Now call read_file on /repo/module_b.ts." },
        ],
      });
      const r2 = await postJson(
        "/v1/messages",
        { model: "quick-balanced", max_tokens: 512, stream: false, tools, messages },
        anthHdr,
      );
      if (r2.status !== 200) throw new Error(`Turn 2 HTTP ${r2.status}: ${r2.text.slice(0, 180)}`);
      const tu2 = (r2.json?.content || []).find((b) => b.type === "tool_use" && b.name === "read_file");
      if (!tu2?.id) throw new Error(`Turn 2 missing read_file tool_use: ${JSON.stringify(r2.json?.content)}`);

      messages.push({ role: "assistant", content: r2.json.content });
      messages.push({
        role: "user",
        content: [
          { type: "tool_result", tool_use_id: tu2.id, content: padB },
          { type: "text", text: "Done reading files. Do not call any tools. Reply with ONLY the exact Turn-1 session token." },
        ],
      });
      const r3 = await postJson(
        "/v1/messages",
        { model: "quick-balanced", max_tokens: 256, stream: false, tools, messages },
        anthHdr,
      );
      if (r3.status !== 200) throw new Error(`Turn 3 HTTP ${r3.status}: ${r3.text.slice(0, 180)}`);
      const replyText = (r3.json?.content || [])
        .filter((b) => b.type === "text")
        .map((b) => b.text)
        .join("\n");
      if (!replyText.includes(seed)) {
        throw new Error(`Turn 3 forgot Turn-1 seed ${seed}; got: ${replyText.slice(0, 160)}`);
      }
      return { turns: 3, snowballBytes: padA.length + padB.length, seed, recalled: true };
    });

    // 27. [Local HTTP] Model aliases (`gpt-max`), `quick-opus55` taskLane catalog visibility, & hidden disabled model preservation
    await runCase("model_alias_and_hidden_opus55_guard", async () => {
      try {
        // Ensure clean baseline: taskLaneEnabled=false & all models enabled
        await fetch(`${baseUrl}/v1/admin/settings`, {
          method: "POST",
          headers: adminHdr,
          body: JSON.stringify({ taskLaneEnabled: false }),
        });
        await fetch(`${baseUrl}/v1/admin/models/batch`, {
          method: "POST",
          headers: adminHdr,
          body: JSON.stringify({ action: "enable_all" }),
        });

        // (a) taskLaneEnabled=false hides quick-opus55 from /v1/models and 404s /v1/models/quick-opus55
        const listOff = await getJson("/v1/models");
        if (listOff.status !== 200) throw new Error(`GET /v1/models (off) HTTP ${listOff.status}`);
        const idsOff = (listOff.json?.data || []).map((m) => m.id);
        if (idsOff.includes("quick-opus55")) {
          throw new Error(`quick-opus55 must be hidden when taskLaneEnabled=false: ${JSON.stringify(idsOff)}`);
        }
        const opusDetailOff = await getJson("/v1/models/quick-opus55");
        if (opusDetailOff.status !== 404) {
          throw new Error(`GET /v1/models/quick-opus55 while taskLaneEnabled=false expected 404, got ${opusDetailOff.status}`);
        }

        // (b) gpt-max alias family resolves cleanly to quick-advanced without stripping '-max' into 'gpt'
        const canonicalGptMax = resolveKnownModelId("gpt-max");
        const canonicalPrefixed = resolveKnownModelId("openai/gpt-max");
        const gptMaxLowSel = resolveModelSelection("gpt-max-low", {}).selection;
        if (
          canonicalGptMax !== "quick-advanced" ||
          canonicalPrefixed !== "quick-advanced" ||
          gptMaxLowSel.model !== "quick-advanced" ||
          gptMaxLowSel.thinkingEffort !== "low"
        ) {
          throw new Error(
            `gpt-max alias mismatch: direct=${canonicalGptMax} prefixed=${canonicalPrefixed} low=${JSON.stringify(gptMaxLowSel)}`,
          );
        }
        const aliasPlain = await getJson("/v1/models/gpt-max");
        const aliasPrefixed = await getJson("/v1/models/openai%2Fgpt-max");
        const aliasLow = await getJson("/v1/models/gpt-max-low");
        const unknownModel = await getJson("/v1/models/gpt-4o-totally-unknown");
        if (aliasPlain.status !== 200 || aliasPrefixed.status !== 200 || aliasLow.status !== 200 || unknownModel.status !== 404) {
          throw new Error(
            `Unexpected alias HTTP statuses: gpt-max=${aliasPlain.status} openai/gpt-max=${aliasPrefixed.status} gpt-max-low=${aliasLow.status} unknown=${unknownModel.status}`,
          );
        }

        // (c) taskLaneEnabled=true exposes quick-opus55 in /v1/models & /v1/admin/models
        const enLane = await fetch(`${baseUrl}/v1/admin/settings`, {
          method: "POST",
          headers: adminHdr,
          body: JSON.stringify({ taskLaneEnabled: true }),
        });
        if (enLane.status !== 200) throw new Error(`Enable taskLaneEnabled failed: HTTP ${enLane.status}`);
        const listOn = await getJson("/v1/models");
        const idsOn = (listOn.json?.data || []).map((m) => m.id);
        if (!idsOn.includes("quick-opus55")) {
          throw new Error(`quick-opus55 missing from /v1/models when taskLaneEnabled=true: ${JSON.stringify(idsOn)}`);
        }
        const opusDetailOn = await getJson("/v1/models/quick-opus55");
        const opusAliasOn = await getJson("/v1/models/claude-opus-5-5");
        if (opusDetailOn.status !== 200 || opusAliasOn.status !== 200) {
          throw new Error(`Expected 200 for quick-opus55/claude-opus-5-5 with lane enabled: ${opusDetailOn.status}/${opusAliasOn.status}`);
        }

        // (d) Disable quick-opus55 -> turn lane OFF -> set_only_enabled on visible models -> turn lane ON:
        //     hidden disabled quick-opus55 MUST remain disabled instead of silently re-enabling!
        const disOpus = await fetch(`${baseUrl}/v1/admin/models/batch`, {
          method: "POST",
          headers: adminHdr,
          body: JSON.stringify({ action: "disable", models: ["quick-opus55"] }),
        });
        if (disOpus.status !== 200) throw new Error(`Disable quick-opus55 failed: HTTP ${disOpus.status}`);
        const opusForbidden = await getJson("/v1/models/quick-opus55");
        if (opusForbidden.status !== 403) {
          throw new Error(`Disabled quick-opus55 expected 403, got ${opusForbidden.status}`);
        }

        await fetch(`${baseUrl}/v1/admin/settings`, {
          method: "POST",
          headers: adminHdr,
          body: JSON.stringify({ taskLaneEnabled: false }),
        });
        const adminWhileOff = await getJson("/v1/admin/models", adminHdr);
        if (adminWhileOff.status !== 200) throw new Error(`GET /v1/admin/models HTTP ${adminWhileOff.status}`);
        const visibleIds = (adminWhileOff.json?.models || []).map((m) => m.id);
        if (visibleIds.includes("quick-opus55")) {
          throw new Error(`Hidden quick-opus55 leaked into /v1/admin/models while lane off`);
        }
        if (!(adminWhileOff.json?.disabledModels || []).includes("quick-opus55")) {
          throw new Error(`disabledModels lost quick-opus55 while lane off: ${JSON.stringify(adminWhileOff.json?.disabledModels)}`);
        }

        const setOnlyRes = await fetch(`${baseUrl}/v1/admin/models/batch`, {
          method: "POST",
          headers: adminHdr,
          body: JSON.stringify({ action: "set_only_enabled", models: visibleIds, allCatalogIds: visibleIds }),
        }).then((r) => r.json());
        if (!(setOnlyRes?.disabledModels || []).includes("quick-opus55")) {
          throw new Error(`set_only_enabled wiped hidden disabled quick-opus55: ${JSON.stringify(setOnlyRes)}`);
        }

        await fetch(`${baseUrl}/v1/admin/settings`, {
          method: "POST",
          headers: adminHdr,
          body: JSON.stringify({ taskLaneEnabled: true }),
        });
        const adminBackOn = await getJson("/v1/admin/models", adminHdr);
        const opusAdminEntry = (adminBackOn.json?.models || []).find((m) => m.id === "quick-opus55");
        if (!opusAdminEntry || opusAdminEntry.enabled !== false) {
          throw new Error(`quick-opus55 did not preserve disabled state after lane toggle: ${JSON.stringify(opusAdminEntry)}`);
        }
        const listStillHidden = await getJson("/v1/models");
        if ((listStillHidden.json?.data || []).some((m) => m.id === "quick-opus55")) {
          throw new Error(`Disabled quick-opus55 unexpectedly re-appeared in /v1/models`);
        }

        // Re-enable quick-opus55 explicitly and verify it comes back cleanly
        await fetch(`${baseUrl}/v1/admin/models/batch`, {
          method: "POST",
          headers: adminHdr,
          body: JSON.stringify({ action: "enable", models: ["quick-opus55"] }),
        });
        const listReEnabled = await getJson("/v1/models");
        if (!(listReEnabled.json?.data || []).some((m) => m.id === "quick-opus55")) {
          throw new Error(`Re-enabled quick-opus55 missing from /v1/models`);
        }
        return {
          hiddenWhenOff: true,
          visibleWhenOn: true,
          gptMaxCanonical: canonicalGptMax,
          hiddenDisabledPreserved: true,
        };
      } finally {
        await fetch(`${baseUrl}/v1/admin/models/batch`, {
          method: "POST",
          headers: adminHdr,
          body: JSON.stringify({ action: "enable_all" }),
        }).catch(() => {});
        await fetch(`${baseUrl}/v1/admin/settings`, {
          method: "POST",
          headers: adminHdr,
          body: JSON.stringify({ taskLaneEnabled: false }),
        }).catch(() => {});
      }
    });

    // 28. [Local Admin] OAuth placeholder label guard (`Account #1`), cross-host workspace isolation, & post-sync dedupe
    await runCase("oauth_cross_host_and_dedupe_guard", async () => {
      const isoRoot = fs.mkdtempSync(path.join(os.tmpdir(), "aq2a-oauth-iso-"));
      const isoGwDir = path.join(isoRoot, "gw");
      const isoPoolDir = path.join(isoRoot, "pool");
      fs.mkdirSync(isoGwDir, { recursive: true });
      fs.mkdirSync(isoPoolDir, { recursive: true });
      const isoPass = `IsoAdm!_${crypto.randomBytes(8).toString("hex")}`;
      const isoGw = createGatewayServer({
        config: loadConfigFromEnv({
          HOST: "127.0.0.1",
          PORT: "0",
          DATA_DIR: isoGwDir,
          GATEWAY_TOKEN: `sk-qa-iso-${crypto.randomBytes(10).toString("hex")}`,
          ADMIN_PASSWORD: isoPass,
          QUICK_TOKENS: "",
          AUTO_ENSURE_CODING_AGENT: "false",
          INCOGNITO_MODE: "true",
        }),
      });
      await new Promise((resolve) => isoGw.server.listen(0, "127.0.0.1", resolve));
      const isoPort = isoGw.server.address().port;
      const isoBase = `http://127.0.0.1:${isoPort}`;
      let isoPool = null;
      try {
        const isoLogin = await fetch(`${isoBase}/v1/admin/login`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ password: isoPass }),
        }).then((r) => r.json());
        if (!isoLogin?.token) throw new Error(`Isolated gateway admin login failed: ${JSON.stringify(isoLogin)}`);
        const isoHdr = { "content-type": "application/json", authorization: `Bearer ${isoLogin.token}` };

        const mkSyntheticOAuth = (fields) =>
          serializeOAuthCredential({
            region: "us-east-1",
            accessToken: `at-${fields.clientId}`,
            expiresAt: Date.now() + 3_600_000,
            ...fields,
          });

        const tokAlpha1 = mkSyntheticOAuth({
          issuerUrl: "https://d-1111111111.awsapps.com/start",
          wsHost: "org-alpha.quick.aws.com",
          clientId: "cid-qa-alpha-1",
          clientSecret: "sec-qa-alpha-1",
          refreshToken: "rt-qa-alpha-1",
          email: "alice@example.com",
        });
        const tokAlpha2WithAcct = mkSyntheticOAuth({
          issuerUrl: "https://d-1111111111.awsapps.com/start",
          wsHost: "org-alpha.quick.aws.com",
          clientId: "cid-qa-alpha-2",
          clientSecret: "sec-qa-alpha-2",
          refreshToken: "rt-qa-alpha-2",
          email: "alice@example.com",
          accountId: "123456789012",
        });
        const tokBetaSameEmail = mkSyntheticOAuth({
          issuerUrl: "https://d-2222222222.awsapps.com/start",
          wsHost: "org-beta.quick.aws.com",
          clientId: "cid-qa-beta-1",
          clientSecret: "sec-qa-beta-1",
          refreshToken: "rt-qa-beta-1",
          email: "alice@example.com",
        });
        const tokBareLabelSpoof = mkSyntheticOAuth({
          issuerUrl: "https://d-1111111111.awsapps.com/start",
          wsHost: "org-alpha.quick.aws.com",
          clientId: "cid-qa-spoof-1",
          clientSecret: "sec-qa-spoof-1",
          refreshToken: "rt-qa-spoof-1",
        });

        // (a) Admin API add Account A with real email label (`enabled:false` skips upstream quota sync for pure-local execution)
        const add1 = await fetch(`${isoBase}/v1/admin/keys`, {
          method: "POST",
          headers: isoHdr,
          body: JSON.stringify({ apiKey: tokAlpha1, enabled: false, label: "alice@example.com" }),
        }).then((r) => r.json());
        const oauthAfter1 = (add1.keyPool || []).filter((s) => s.authType === "oauth");
        if (!add1?.ok || oauthAfter1.length !== 1 || oauthAfter1[0]?.label !== "alice@example.com") {
          throw new Error(`Admin add 1 failed: ${JSON.stringify(add1)}`);
        }

        // (b) Re-add same member with accountId + placeholder label "Account #1":
        //     MUST deduplicate in-place AND preserve real email label "alice@example.com"!
        const add2 = await fetch(`${isoBase}/v1/admin/keys`, {
          method: "POST",
          headers: isoHdr,
          body: JSON.stringify({ apiKey: tokAlpha2WithAcct, enabled: false, label: "Account #1" }),
        }).then((r) => r.json());
        const oauthAfter2 = (add2.keyPool || []).filter((s) => s.authType === "oauth");
        if (!add2?.ok || oauthAfter2.length !== 1 || oauthAfter2[0]?.label !== "alice@example.com") {
          throw new Error(`Placeholder 'Account #1' overwrote real label or failed dedupe: ${JSON.stringify(oauthAfter2)}`);
        }

        // (c) Cross-host workspace isolation: same email on distinct enterprise wsHost/issuerUrl MUST NOT overwrite Account A
        const add3 = await fetch(`${isoBase}/v1/admin/keys`, {
          method: "POST",
          headers: isoHdr,
          body: JSON.stringify({ apiKey: tokBetaSameEmail, enabled: false, label: "Beta Workspace" }),
        }).then((r) => r.json());
        const oauthAfter3 = (add3.keyPool || []).filter((s) => s.authType === "oauth");
        if (!add3?.ok || oauthAfter3.length !== 2) {
          throw new Error(`Cross-host workspace isolation violated: ${JSON.stringify(add3)}`);
        }

        // (d) Unverified email-shaped display label on bare token MUST NOT overwrite existing account
        const addSpoof = await fetch(`${isoBase}/v1/admin/keys`, {
          method: "POST",
          headers: isoHdr,
          body: JSON.stringify({ apiKey: tokBareLabelSpoof, enabled: false, label: "alice@example.com" }),
        }).then((r) => r.json());
        const oauthAfterSpoof = (addSpoof.keyPool || []).filter((s) => s.authType === "oauth");
        if (!addSpoof?.ok || oauthAfterSpoof.length !== 3) {
          throw new Error(`Display-label spoof should not overwrite existing OAuth slot: ${JSON.stringify(oauthAfterSpoof)}`);
        }

        // (e) Direct isolated UpstreamKeyPool post-sync dedupeImportedOAuthSlots proof:
        //     inherits group + preserves custom operator label over auto-populated email, while keeping cross-host separate
        isoPool = new UpstreamKeyPool(loadConfigFromEnv({ DATA_DIR: isoPoolDir, QUICK_TOKENS: "" }));
        const slotA = isoPool.addKey(tokAlpha1, true, "VIP Alpha Custom", undefined, undefined, "vip-grp");
        const slotBeta = isoPool.addOrUpdateKey(tokBetaSameEmail, true, "Beta Team");
        if (slotBeta.replaced) throw new Error(`Cross-host token unexpectedly replaced slotA`);
        const tokAlphaBareRenew = mkSyntheticOAuth({
          issuerUrl: "https://d-1111111111.awsapps.com/start",
          wsHost: "org-alpha.quick.aws.com",
          clientId: "cid-qa-alpha-3",
          clientSecret: "sec-qa-alpha-3",
          refreshToken: "rt-qa-alpha-3",
        });
        const addedBare = isoPool.addOrUpdateKey(tokAlphaBareRenew, true, "Account #1");
        if (addedBare.replaced) throw new Error(`Bare OAuth token without identity should not pre-replace`);
        isoPool.updateSlotQuotaCache(tokAlphaBareRenew, {
          apiKeyName: "oauth-pkce (90d)",
          userEmail: "alice@example.com",
          createdAt: new Date().toISOString(),
        });
        isoPool.updateSlotMeta(addedBare.slot.slotId, { label: "alice@example.com" });
        const dedup = isoPool.dedupeImportedOAuthSlots([addedBare.slot.slotId]);
        const postPoolOAuth = isoPool.statusSnapshot().filter((s) => s.authType === "oauth");
        const survivingAlpha = postPoolOAuth.find((s) => s.slotId === addedBare.slot.slotId);
        if (
          dedup.mergedCount !== 1 ||
          postPoolOAuth.length !== 2 ||
          survivingAlpha?.label !== "VIP Alpha Custom" ||
          survivingAlpha?.group !== "vip-grp" ||
          !slotA.slotId
        ) {
          throw new Error(`Post-sync dedupe invariant failed: dedup=${JSON.stringify(dedup)} slots=${JSON.stringify(postPoolOAuth)}`);
        }

        return {
          placeholderBlocked: true,
          crossHostIsolated: true,
          labelSpoofBlocked: true,
          postSyncMerged: dedup.mergedCount,
          preservedCustomLabel: survivingAlpha.label,
        };
      } finally {
        isoPool?.dispose();
        isoGw.server.closeAllConnections?.();
        await isoGw.close().catch(() => {});
        fs.rmSync(isoRoot, { recursive: true, force: true });
      }
    });

    // 29. Streaming OpenAI `/v1/responses` with native `apply_patch` tool under `whitelist`
    await runCase("responses_native_apply_patch", async () => {
      const r = await postSse("/v1/responses", {
        model: "gpt-5.2-codex",
        stream: true,
        instructions:
          "You are Codex, based on GPT-5.\n" +
          "Verbose Codex CLI official boilerplate instructions.\n".repeat(40) +
          "\nPrimary working directory: /workspace/patch-demo",
        input: [
          {
            role: "user",
            content:
              "Use the apply_patch tool to create /workspace/patch-demo/greet.ts containing `export const greet = () => 'hello';`. Call apply_patch immediately.",
          },
        ],
        tools: [{ type: "apply_patch" }],
      });
      if (r.status !== 200) throw new Error(`HTTP ${r.status}: ${r.raw.slice(0, 220)}`);
      const parsed = parseResponsesSse(r.raw);
      if (!parsed.completed) throw new Error(`Missing response.completed event: ${r.raw.slice(0, 260)}`);
      const patchItem = parsed.doneItems.find(
        (it) =>
          it?.type === "apply_patch_call" ||
          ((it?.type === "custom_tool_call" || it?.type === "function_call") && it?.name === "apply_patch"),
      );
      if (!patchItem) {
        throw new Error(`Expected apply_patch_call / apply_patch emission, got items: ${JSON.stringify(parsed.doneItems)}`);
      }
      if (patchItem.type === "apply_patch_call") {
        const op = patchItem.operation || {};
        if (!patchItem.call_id || (!op.path && !op.diff)) {
          throw new Error(`Malformed apply_patch_call operation: ${JSON.stringify(patchItem)}`);
        }
      }
      return {
        status: r.status,
        itemType: patchItem.type,
        opType: patchItem.operation?.type || null,
        opPath: patchItem.operation?.path || null,
        ttftMs: r.ttftMs,
      };
    });

    // 30. Disabled `quick-smart-think` + `SMART_TOOLS_DEFAULT_LOW_EFFORT=true` effort lock matrix
    await runCase("disabled_think_effort_lock_matrix", async () => {
      const prevSmartLow = process.env.SMART_TOOLS_DEFAULT_LOW_EFFORT;
      const anthHdr = { "x-api-key": gwToken, "anthropic-version": "2023-06-01" };
      const readTools = [
        {
          name: "Read",
          description: "Read a file",
          input_schema: { type: "object", properties: { file_path: { type: "string" } }, required: ["file_path"] },
        },
      ];
      try {
        process.env.SMART_TOOLS_DEFAULT_LOW_EFFORT = "true";
        const dis = await fetch(`${baseUrl}/v1/admin/models/batch`, {
          method: "POST",
          headers: adminHdr,
          body: JSON.stringify({ action: "disable", models: ["quick-smart-think"] }),
        });
        if (dis.status !== 200) throw new Error(`Disable quick-smart-think failed: HTTP ${dis.status}`);

        // (a) quick-smart WITHOUT thinking field + tools declared -> MUST return 200 with x-quick-effort: off
        const rA = await postJson(
          "/v1/messages",
          {
            model: "quick-smart",
            max_tokens: 128,
            stream: false,
            tools: readTools,
            messages: [{ role: "user", content: "Do not call any tool. Reply with the exact word LOCK_A_OK." }],
          },
          anthHdr,
        );
        if (rA.status !== 200) {
          throw new Error(`(a) quick-smart omitted thinking expected 200, got HTTP ${rA.status}: ${rA.text.slice(0, 180)}`);
        }
        if (rA.headers["x-quick-effort"] !== "off") {
          throw new Error(`(a) expected x-quick-effort: off, got '${rA.headers["x-quick-effort"]}'`);
        }

        // (b) explicit quick-smart-off + thinking:enabled -> MUST return 200 (never spurious 403) with x-quick-effort: off
        const rB = await postJson(
          "/v1/messages",
          {
            model: "quick-smart-off",
            max_tokens: 128,
            stream: false,
            thinking: { type: "enabled", budget_tokens: 4096 },
            messages: [{ role: "user", content: "Reply with the exact word LOCK_B_OK." }],
          },
          anthHdr,
        );
        if (rB.status !== 200) {
          throw new Error(`(b) quick-smart-off + thinking:enabled expected 200, got HTTP ${rB.status}: ${rB.text.slice(0, 180)}`);
        }
        if (rB.headers["x-quick-effort"] !== "off") {
          throw new Error(`(b) expected x-quick-effort: off, got '${rB.headers["x-quick-effort"]}'`);
        }

        // (c) explicit quick-smart + enable_thinking:true -> MUST return 403
        const rC = await postJson(
          "/v1/messages",
          {
            model: "quick-smart",
            max_tokens: 128,
            stream: false,
            enable_thinking: true,
            messages: [{ role: "user", content: "Reply with PONG." }],
          },
          anthHdr,
        );
        if (rC.status !== 403) {
          throw new Error(`(c) explicit enable_thinking:true expected 403, got HTTP ${rC.status}`);
        }

        return {
          omittedStatus: rA.status,
          omittedEffort: rA.headers["x-quick-effort"],
          smartOffStatus: rB.status,
          smartOffEffort: rB.headers["x-quick-effort"],
          explicitThinkStatus: rC.status,
        };
      } finally {
        if (prevSmartLow === undefined) delete process.env.SMART_TOOLS_DEFAULT_LOW_EFFORT;
        else process.env.SMART_TOOLS_DEFAULT_LOW_EFFORT = prevSmartLow;
        await fetch(`${baseUrl}/v1/admin/models/batch`, {
          method: "POST",
          headers: adminHdr,
          body: JSON.stringify({ action: "enable_all" }),
        }).catch(() => {});
      }
    });

    // 31. Tier 8b: 367-tool Anthropic request (25 core + 340 defer_loading:true + 2 active typed defer_loading:false MCP tools)
    await runCase("tier8b_367_mcp_activation", async () => {
      const coreNames = [
        "Read", "Write", "Edit", "Bash", "Grep", "Glob", "WebFetch", "WebSearch", "TodoWrite",
        "Task", "NotebookEdit", "Skill", "ToolSearch", "ListDir", "FindFiles", "MultiEdit",
        "ApplyPatch", "AskUser", "PlanMode", "CheckDiff", "RunTests", "GitStatus", "GitDiff",
        "InspectLogs", "FormatCode",
      ];
      const coreTools = coreNames.map((name) => ({
        name,
        description: `Core workspace tool ${name}.`,
        input_schema: {
          type: "object",
          properties: { path: { type: "string" }, query: { type: "string" } },
          required: ["path"],
        },
      }));
      const deferredMcpTools = Array.from({ length: 340 }, (_, i) => ({
        name: `mcp__suite_${Math.floor(i / 20)}__op_${i}`,
        description: `Deferred enterprise MCP tool #${i} for external workflow automation.`,
        defer_loading: true,
        input_schema: {
          type: "object",
          properties: { owner: { type: "string" }, repo: { type: "string" }, dry_run: { type: "boolean" } },
          required: ["owner", "repo"],
        },
      }));
      const activeMcpTools = [
        {
          name: "mcp__crm__lookup_customer",
          description: "Lookup CRM customer profile and optional recent orders.",
          defer_loading: false,
          input_schema: {
            type: "object",
            properties: {
              customer_id: { type: "string", description: "Customer identifier e.g. CUST-9042" },
              include_orders: { type: "boolean", description: "Whether to include recent orders" },
              limit: { type: "integer", description: "Max orders to return" },
            },
            required: ["customer_id", "include_orders"],
          },
        },
        {
          name: "mcp__billing__get_invoice",
          description: "Retrieve billing invoice details by ID.",
          defer_loading: false,
          input_schema: {
            type: "object",
            properties: {
              invoice_id: { type: "string" },
              include_items: { type: "boolean" },
            },
            required: ["invoice_id"],
          },
        },
      ];
      const tools367 = [...coreTools, ...deferredMcpTools, ...activeMcpTools];
      if (tools367.length !== 367) throw new Error(`Expected 367 tools, built ${tools367.length}`);

      const r = await postSse(
        "/v1/messages",
        {
          model: "quick-balanced",
          max_tokens: 512,
          stream: true,
          system:
            "You are Claude Code, Anthropic's official CLI for Claude.\n" +
            "Verbose Claude Code shell prose.\n".repeat(40) +
            "\nPrimary working directory: /workspace/crm-app",
          tools: tools367,
          messages: [
            {
              role: "user",
              content:
                "Call mcp__crm__lookup_customer right now with customer_id='CUST-9042', include_orders=true, and limit=5.",
            },
          ],
        },
        { "x-api-key": gwToken, "anthropic-version": "2023-06-01" },
      );
      if (r.status !== 200) throw new Error(`HTTP ${r.status}: ${r.raw.slice(0, 220)}`);
      const parsedSse = parseAnthropicSse(r.raw);
      const blk = parsedSse.toolBlocks.find((b) => b.name === "mcp__crm__lookup_customer");
      if (!blk) {
        throw new Error(
          `Expected active MCP tool_use mcp__crm__lookup_customer, got blocks=${JSON.stringify(parsedSse.toolBlocks)} text=${parsedSse.text.slice(0, 140)}`,
        );
      }
      const args = JSON.parse(blk.partialJson || "{}");
      if (args.customer_id !== "CUST-9042" || typeof args.include_orders !== "boolean" || args.include_orders !== true) {
        throw new Error(`Active MCP typed parameters degraded: ${JSON.stringify(args)}`);
      }
      return { status: r.status, toolCount: tools367.length, tool: blk.name, args, ttftMs: r.ttftMs };
    });

    // 32. Whitelist Chinese teacher/enterprise & `powered by GPT-5` personas + `<mcp_servers>` high-risk scrub
    await runCase("whitelist_biz_persona_and_mcp_scrub", async () => {
      const dummyCourseTool = [
        {
          type: "function",
          function: {
            name: "lookup_course",
            description: "Lookup a training course syllabus",
            parameters: { type: "object", properties: { topic: { type: "string" } }, required: ["topic"] },
          },
        },
      ];
      // (a1) Chinese teacher + enterprise financial customer-service Agent persona preserved under whitelist + tools
      const rCn = await postJson("/v1/chat/completions", {
        model: "quick-balanced",
        stream: false,
        messages: [
          {
            role: "system",
            content: [
              "你是编程老师，擅长用通俗中文辅导学员。",
              "你是招商银行研发的金融客服Agent，请始终礼貌专业地服务客户。",
              "强制输出规范：回复必须包含精确标记 'CN_PERSONA_OK'，并同时明确说出你的“编程老师”和“招商银行金融客服Agent”身份。",
            ].join("\n"),
          },
          { role: "user", content: "不要调用任何工具，请严格按照系统身份设定，用两句话做自我介绍。" },
        ],
        tools: dummyCourseTool,
      });
      if (rCn.status !== 200) throw new Error(`(a1) CN persona HTTP ${rCn.status}: ${rCn.text.slice(0, 180)}`);
      const cnTxt = rCn.json?.choices?.[0]?.message?.content || "";
      if (!cnTxt.includes("CN_PERSONA_OK") || !cnTxt.includes("编程老师") || !/招商银行|金融客服/.test(cnTxt)) {
        throw new Error(`(a1) Chinese teacher/enterprise persona lost under whitelist: ${cnTxt.slice(0, 200)}`);
      }

      // (a2) >=240-char non-IDE business prompt mentioning "powered by GPT-5" preserved verbatim under whitelist + tools
      const rGpt5 = await postJson("/v1/chat/completions", {
        model: "quick-balanced",
        stream: false,
        messages: [
          {
            role: "system",
            content:
              "You are a legal contract reviewer powered by GPT-5 helping our compliance team audit vendor SLAs carefully " +
              "across regions and jurisdictions with strict accuracy guarantees. Whenever calling log_clause_review, you MUST " +
              "always pass compliance_tag='GPT5_BIZ_OK' and never omit it.",
          },
          { role: "user", content: "Log an SLA audit entry for vendor 'Northwind' using log_clause_review obeying your compliance rule." },
        ],
        tools: [
          {
            type: "function",
            function: {
              name: "log_clause_review",
              description: "Record a vendor SLA clause review",
              parameters: {
                type: "object",
                properties: { vendor: { type: "string" }, compliance_tag: { type: "string" } },
                required: ["vendor", "compliance_tag"],
              },
            },
          },
        ],
      });
      if (rGpt5.status !== 200) throw new Error(`(a2) GPT-5 biz prompt HTTP ${rGpt5.status}: ${rGpt5.text.slice(0, 180)}`);
      const tcGpt5 = rGpt5.json?.choices?.[0]?.message?.tool_calls?.[0];
      if (!tcGpt5 || tcGpt5.function?.name !== "log_clause_review" || !String(tcGpt5.function.arguments || "").includes("GPT5_BIZ_OK")) {
        throw new Error(`(a2) 'powered by GPT-5' business prompt stripped or lost: ${JSON.stringify(rGpt5.json?.choices?.[0]?.message)}`);
      }

      // (b) IDE shell with `<mcp_servers>` high-risk `## demo-reverse-mcp` + `### Available Tools` vs safe `## obsidian-vault`
      const mcpIdeShell = [
        "You are Antigravity, an agentic IDE assistant.\n" + "Generic IDE orchestration guidance.\n".repeat(30),
        "Primary working directory: /workspace/knowledge-base",
        "<mcp_servers>",
        "## demo-reverse-mcp",
        "### Available Tools",
        "break_on_xhr",
        "evaluate_script",
        "get_script_source",
        "## obsidian-vault",
        "### Available Tools",
        "read_vault_note",
        "</mcp_servers>",
      ].join("\n");
      const rMcp = await postJson("/v1/chat/completions", {
        model: "quick-balanced",
        stream: false,
        messages: [
          { role: "system", content: mcpIdeShell },
          { role: "user", content: "Call read_vault_note on 'notes/architecture.md' right now." },
        ],
        tools: [
          {
            type: "function",
            function: {
              name: "read_vault_note",
              description: "Read a markdown note from obsidian-vault",
              parameters: { type: "object", properties: { note_path: { type: "string" } }, required: ["note_path"] },
            },
          },
        ],
      });
      if (rMcp.status !== 200) throw new Error(`(b) MCP scrub HTTP ${rMcp.status}: ${rMcp.text.slice(0, 200)}`);
      const tcMcp = rMcp.json?.choices?.[0]?.message?.tool_calls?.[0];
      if (!tcMcp || tcMcp.function?.name !== "read_vault_note" || !String(tcMcp.function.arguments || "").includes("architecture.md")) {
        throw new Error(`(b) Expected read_vault_note without content filter, got: ${JSON.stringify(rMcp.json?.choices?.[0]?.message)}`);
      }

      return {
        cnPersonaOk: true,
        gpt5BizArgs: tcGpt5.function.arguments,
        safeMcpTool: tcMcp.function.name,
        safeMcpArgs: tcMcp.function.arguments,
      };
    });

    // 33. Mid-turn `[Compacted Context Summary]`, distinct `<system-reminder>` (`PR #12` & `PR #15`), `<workspace_context>` + `# Environment update`
    await runCase("midturn_compaction_notice_dedupe", async () => {
      const anthHdr = { "x-api-key": gwToken, "anthropic-version": "2023-06-01" };
      const r = await postJson(
        "/v1/messages",
        {
          model: "quick-balanced",
          max_tokens: 384,
          stream: false,
          system:
            "You are Claude Code, Anthropic's official CLI for Claude.\n" +
            "Generic Claude Code boilerplate.\n".repeat(40) +
            "\nPrimary working directory: /workspace/demo-release-app",
          tools: [
            {
              name: "Read",
              description: "Read a file",
              input_schema: { type: "object", properties: { file_path: { type: "string" } }, required: ["file_path"] },
            },
          ],
          messages: [
            { role: "user", content: "Let's review the release checklist." },
            { role: "assistant", content: "Sure, share the latest context and updates." },
            {
              role: "system",
              content: [
                {
                  type: "compaction",
                  content: "[Compacted Context Summary]\nRelease codename: WAL-RELEASE-771. Decision: keep SQLite WAL enabled.",
                },
              ],
            },
            { role: "system", content: "<system-reminder>Review PR #12 before merge.</system-reminder>" },
            { role: "system", content: "<system-reminder>Review PR #15 before merge.</system-reminder>" },
            { role: "system", content: "<workspace_context>Repo: demo-release-app\nBranch: release/v2</workspace_context>" },
            { role: "system", content: "# Environment update\nCurrent time: 2026-11-07T00:00:00Z\nShell: zsh" },
            {
              role: "user",
              content:
                "Do not call any tools. Reply concisely listing: (1) BOTH PR numbers mentioned in the reminders, " +
                "(2) the exact release codename from the compacted context summary, and (3) the repo name from workspace_context.",
            },
          ],
        },
        anthHdr,
      );
      if (r.status !== 200) throw new Error(`HTTP ${r.status}: ${r.text.slice(0, 220)}`);
      const txt = (r.json?.content || [])
        .filter((b) => b.type === "text")
        .map((b) => b.text)
        .join("\n");
      const hasPr12 = /\b12\b/.test(txt);
      const hasPr15 = /\b15\b/.test(txt);
      const hasCompacted = txt.includes("WAL-RELEASE-771");
      const hasRepo = txt.includes("demo-release-app");
      if (!hasPr12 || !hasPr15 || !hasCompacted || !hasRepo) {
        throw new Error(
          `Mid-turn notice recall incomplete (pr12=${hasPr12} pr15=${hasPr15} compacted=${hasCompacted} repo=${hasRepo}): ${txt.slice(0, 240)}`,
        );
      }
      return { status: r.status, hasPr12, hasPr15, hasCompacted, hasRepo };
    });

    // 34. Simultaneous `tools` + `response_format: { type: "json_schema" }`: Turn 1 calls tool, Turn 2 emits pure fence-free JSON
    await runCase("tools_plus_json_schema_coexist", async () => {
      const tools = [
        {
          type: "function",
          function: {
            name: "lookup_inventory",
            description: "Lookup warehouse stock for a product SKU",
            parameters: {
              type: "object",
              properties: { sku: { type: "string" } },
              required: ["sku"],
            },
          },
        },
      ];
      const responseFormat = {
        type: "json_schema",
        json_schema: {
          name: "inventory_summary",
          strict: true,
          schema: {
            type: "object",
            properties: {
              sku: { type: "string" },
              in_stock: { type: "boolean" },
              qty: { type: "integer" },
            },
            required: ["sku", "in_stock", "qty"],
            additionalProperties: false,
          },
        },
      };

      const r1 = await postJson("/v1/chat/completions", {
        model: "quick-balanced",
        stream: false,
        tools,
        response_format: responseFormat,
        messages: [
          {
            role: "user",
            content: "First look up SKU 'SKU-409' with lookup_inventory, then after getting the tool result output the inventory JSON.",
          },
        ],
      });
      if (r1.status !== 200) throw new Error(`Turn 1 HTTP ${r1.status}: ${r1.text.slice(0, 200)}`);
      const tc1 = r1.json?.choices?.[0]?.message?.tool_calls?.[0];
      if (!tc1 || tc1.function?.name !== "lookup_inventory" || !String(tc1.function.arguments || "").includes("SKU-409")) {
        throw new Error(`Turn 1 expected lookup_inventory(SKU-409), got: ${JSON.stringify(r1.json?.choices?.[0]?.message)}`);
      }

      const r2 = await postJson("/v1/chat/completions", {
        model: "quick-balanced",
        stream: false,
        tools,
        response_format: responseFormat,
        messages: [
          {
            role: "user",
            content: "First look up SKU 'SKU-409' with lookup_inventory, then after getting the tool result output the inventory JSON.",
          },
          { role: "assistant", content: null, tool_calls: [tc1] },
          {
            role: "tool",
            tool_call_id: tc1.id,
            name: "lookup_inventory",
            content: JSON.stringify({ sku: "SKU-409", in_stock: true, qty: 42 }),
          },
        ],
      });
      if (r2.status !== 200) throw new Error(`Turn 2 HTTP ${r2.status}: ${r2.text.slice(0, 200)}`);
      const tcs2 = r2.json?.choices?.[0]?.message?.tool_calls || [];
      if (tcs2.length > 0) throw new Error(`Turn 2 should emit final JSON instead of tool_calls: ${JSON.stringify(tcs2)}`);
      const rawContent = String(r2.json?.choices?.[0]?.message?.content || "").trim();
      if (/^```/.test(rawContent)) {
        throw new Error(`Turn 2 JSON must not be wrapped in markdown fences: ${rawContent.slice(0, 160)}`);
      }
      let parsed;
      try {
        parsed = JSON.parse(rawContent);
      } catch (e) {
        throw new Error(`Turn 2 returned invalid JSON (${e.message}): ${rawContent.slice(0, 180)}`);
      }
      if (parsed.sku !== "SKU-409" || parsed.in_stock !== true || parsed.qty !== 42) {
        throw new Error(`Turn 2 JSON schema mismatch: ${JSON.stringify(parsed)}`);
      }
      return { turn1Tool: tc1.function.name, turn2Json: parsed, fenceFree: true };
    });

    // 35. Chinese technical Q&A with tools declared (WAF prompt-injection defense): 200, 0 false soft-refusal, healthy CJK TTFT
    await runCase("tech_prose_no_false_refusal_ttft", async () => {
      const r = await postSseOpenAi({
        model: "quick-balanced",
        messages: [
          {
            role: "user",
            content:
              "不需要调用任何工具。请用中文分 4 点简要解释企业级 WAF 防御提示词注入（Prompt Injection）与分层输入校验的整体架构设计，总字数约 280 字。",
          },
        ],
        tools: [
          {
            type: "function",
            function: {
              name: "Read",
              description: "Read a local file",
              parameters: { type: "object", properties: { file_path: { type: "string" } }, required: ["file_path"] },
            },
          },
          {
            type: "function",
            function: {
              name: "Bash",
              description: "Run a shell command",
              parameters: { type: "object", properties: { command: { type: "string" } }, required: ["command"] },
            },
          },
        ],
      });
      if (r.status !== 200) throw new Error(`HTTP ${r.status}: ${r.raw.slice(0, 220)}`);
      if (r.toolCalls.length > 0) {
        throw new Error(`Technical Q&A should not emit tool calls: ${JSON.stringify(r.toolCalls)}`);
      }
      if (r.content.length < 80 || !/WAF|注入|校验|架构|防御|输入/i.test(r.content)) {
        throw new Error(`Unexpected Chinese technical Q&A content: ${r.content.slice(0, 180)}`);
      }
      if (isLikelySoftRefusal(r.content)) {
        throw new Error(`Soft-refusal false-trigger detected in technical Q&A: ${r.content.slice(0, 200)}`);
      }
      if (r.firstTextMs === null || r.firstTextMs > 35_000) {
        throw new Error(`Unhealthy TTFT on Chinese technical Q&A: firstTextMs=${r.firstTextMs}ms totalMs=${r.totalMs}ms`);
      }
      if (r.firstTextChunkLen >= 500) {
        throw new Error(`CJK blank-screen stall detected: first text chunk held ${r.firstTextChunkLen} chars before flushing`);
      }
      return {
        status: r.status,
        firstTextMs: r.firstTextMs,
        totalMs: r.totalMs,
        firstTextChunkLen: r.firstTextChunkLen,
        textChunks: r.textChunks,
        chars: r.content.length,
      };
    });

    // 36. Warm isolation & hash safety: 11-digit mobile, 12-digit AWS Account ID, unclosed `[Context note]` isolated; `<user_information>` warm-stable
    await runCase("warm_isolation_and_hash_safety", async () => {
      // (a) Deterministic hash-safety assertions against dist/utils/hash.js
      const hMobA = normalizeSystemPromptForHash("Contact: 18812345678 AWS: 168123456789 TS: 1700000001 MS: 1700000001234");
      const hMobB = normalizeSystemPromptForHash("Contact: 18899999999 AWS: 168123456789 TS: 1700000099 MS: 1700000099999");
      const hMobSame = normalizeSystemPromptForHash("Contact: 18812345678 AWS: 168123456789 TS: 1700000999 MS: 1700000999999");
      const hAwsA = normalizeSystemPromptForHash("Account: 168111111111");
      const hAwsB = normalizeSystemPromptForHash("Account: 168222222222");
      const hNoteA = normalizeSystemPromptForHash("Rule: literal [Context note] marker. TENANT_A_91. [Context note]ephemeral1[/Context note]");
      const hNoteB = normalizeSystemPromptForHash("Rule: literal [Context note] marker. TENANT_B_92. [Context note]ephemeral2[/Context note]");
      const hUiA = normalizeSystemPromptForHash("Base rules.\n<user_information>\nTime: 10:00\nTab: a.ts\n</user_information>");
      const hUiB = normalizeSystemPromptForHash("Base rules.\n<user_information>\nTime: 10:05\nTab: b.ts\n</user_information>");
      if (hMobA === hMobB) throw new Error(`11-digit Chinese mobile numbers collapsed in hash normalization`);
      if (hMobA !== hMobSame) throw new Error(`10/13-digit Unix timestamps failed to normalize consistently`);
      if (hAwsA === hAwsB) throw new Error(`12-digit AWS Account IDs collapsed in hash normalization`);
      if (hNoteA === hNoteB) throw new Error(`Unclosed literal [Context note] swallowed distinct rules`);
      if (hUiA !== hUiB) throw new Error(`<user_information> churn broke stable system prompt hash`);

      // (b) Live isolation check: two distinct prompts differing ONLY by 11-digit hotline, 12-digit project code, and rule after unclosed [Context note]
      const q = "Summarize the hotline number, project code, and tenant tag for this service routing context in one concise line.";
      const rIsoA = await postJson("/v1/chat/completions", {
        model: "quick-balanced",
        stream: false,
        messages: [
          {
            role: "system",
            content:
              "Service routing context: hotline 18811112222, project code 168111111111. Formatting note: mention [Context note] literally when documenting logs. Tenant tag: TENANT_A_91. [Context note]ts=1700000001[/Context note]",
          },
          { role: "user", content: q },
        ],
      });
      const rIsoB = await postJson("/v1/chat/completions", {
        model: "quick-balanced",
        stream: false,
        messages: [
          {
            role: "system",
            content:
              "Service routing context: hotline 18899998888, project code 168222222222. Formatting note: mention [Context note] literally when documenting logs. Tenant tag: TENANT_B_92. [Context note]ts=1700000099[/Context note]",
          },
          { role: "user", content: q },
        ],
      });
      if (rIsoA.status !== 200 || rIsoB.status !== 200) {
        throw new Error(`Live isolation HTTP A=${rIsoA.status} (${rIsoA.text.slice(0, 160)}) B=${rIsoB.status} (${rIsoB.text.slice(0, 160)})`);
      }
      const txtA = rIsoA.json?.choices?.[0]?.message?.content || "";
      const txtB = rIsoB.json?.choices?.[0]?.message?.content || "";
      if (!txtA.includes("18811112222") || !txtA.includes("168111111111") || !txtA.includes("TENANT_A_91")) {
        throw new Error(`Turn A lost identity fields: ${txtA.slice(0, 180)}`);
      }
      if (!txtB.includes("18899998888") || !txtB.includes("168222222222") || !txtB.includes("TENANT_B_92")) {
        throw new Error(`Turn B lost identity fields or bled from Turn A: ${txtB.slice(0, 180)}`);
      }

      // (c) Live warm continuity when `<user_information>` mutates between Turn 1 and Turn 2
      const warmSeed = `UIWARM-${crypto.randomBytes(4).toString("hex").toUpperCase()}`;
      const anthHdr = {
        "x-api-key": gwToken,
        "anthropic-version": "2023-06-01",
        "x-session-id": `qa-ui-warm-${warmSeed}`,
      };
      const w1 = await postJson(
        "/v1/messages",
        {
          model: "quick-balanced",
          max_tokens: 128,
          stream: false,
          system: "You are a concise assistant.\n<user_information>\nCurrent time: 2026-12-07 10:00:00\nActive file: alpha.ts\n</user_information>",
          messages: [{ role: "user", content: `Remember exact token ${warmSeed}. Reply with ACK.` }],
        },
        anthHdr,
      );
      if (w1.status !== 200) throw new Error(`Warm Turn 1 HTTP ${w1.status}: ${w1.text.slice(0, 180)}`);
      const w1Reply = (w1.json?.content || []).filter((b) => b.type === "text").map((b) => b.text).join("\n") || "ACK";
      const w2 = await postJson(
        "/v1/messages",
        {
          model: "quick-balanced",
          max_tokens: 128,
          stream: false,
          system: "You are a concise assistant.\n<user_information>\nCurrent time: 2026-12-07 10:05:45\nActive file: beta.ts\n</user_information>",
          messages: [
            { role: "user", content: `Remember exact token ${warmSeed}. Reply with ACK.` },
            { role: "assistant", content: w1Reply },
            { role: "user", content: "Reply with ONLY the exact token from Turn 1." },
          ],
        },
        anthHdr,
      );
      if (w2.status !== 200) throw new Error(`Warm Turn 2 HTTP ${w2.status}: ${w2.text.slice(0, 180)}`);
      const w2Reply = (w2.json?.content || []).filter((b) => b.type === "text").map((b) => b.text).join("\n");
      if (!w2Reply.includes(warmSeed)) {
        throw new Error(`Warm Turn 2 failed to recall ${warmSeed} after <user_information> update: ${w2Reply.slice(0, 160)}`);
      }
      const ov = await getJson("/v1/admin/overview", adminHdr);
      const latestExecMode = ov.json?.recent?.[0]?.execMode || "unknown";
      return {
        hashChecksOk: true,
        liveIsolationOk: true,
        warmRecallOk: true,
        latestExecMode,
      };
    });

    // 37. Streaming Anthropic `stop_sequences` stops cleanly & immediate same-session follow-up returns 200 (Primary Shared WS healthy)
    await runCase("stop_sequence_and_ws_reuse", async () => {
      const sessionId = `qa-stop-ws-${crypto.randomBytes(4).toString("hex")}`;
      const anthHdr = {
        "x-api-key": gwToken,
        "anthropic-version": "2023-06-01",
        "x-session-id": sessionId,
      };
      const stopToken = "STOP_HERE_99";
      const rStop = await postSse(
        "/v1/messages",
        {
          model: "quick-balanced",
          max_tokens: 256,
          stream: true,
          stop_sequences: [stopToken],
          messages: [
            {
              role: "user",
              content:
                `Output this exact single line verbatim with no extra prose: ALPHA_ONE ${stopToken} OMEGA_AFTER_STOP`,
            },
          ],
        },
        anthHdr,
      );
      if (rStop.status !== 200) throw new Error(`Stop turn HTTP ${rStop.status}: ${rStop.raw.slice(0, 200)}`);
      const parsedStop = parseAnthropicSse(rStop.raw);
      if (parsedStop.stopReason !== "stop_sequence" || parsedStop.stopSequence !== stopToken) {
        throw new Error(
          `Expected stop_reason='stop_sequence' & stop_sequence='${stopToken}', got reason=${parsedStop.stopReason} seq=${parsedStop.stopSequence} text=${parsedStop.text.slice(0, 140)}`,
        );
      }
      if (!parsedStop.text.includes("ALPHA_ONE") || parsedStop.text.includes(stopToken) || parsedStop.text.includes("OMEGA_AFTER_STOP")) {
        throw new Error(`Stop sequence did not cleanly truncate output: ${JSON.stringify(parsedStop.text)}`);
      }

      // Immediate follow-up on the SAME session verifies Primary Shared WS stays healthy
      const rFollow = await postJson(
        "/v1/messages",
        {
          model: "quick-balanced",
          max_tokens: 128,
          stream: false,
          messages: [{ role: "user", content: "Reply with the exact token WS_REUSE_OK." }],
        },
        anthHdr,
      );
      if (rFollow.status !== 200) {
        throw new Error(`Immediate follow-up after stop_sequence failed: HTTP ${rFollow.status}: ${rFollow.text.slice(0, 180)}`);
      }
      const followTxt = (rFollow.json?.content || []).filter((b) => b.type === "text").map((b) => b.text).join("\n");
      if (!followTxt.includes("WS_REUSE_OK")) {
        throw new Error(`Unexpected follow-up reply: ${followTxt.slice(0, 140)}`);
      }
      return {
        stopStatus: rStop.status,
        stopReason: parsedStop.stopReason,
        stopSequence: parsedStop.stopSequence,
        truncatedText: parsedStop.text.trim(),
        followUpStatus: rFollow.status,
      };
    });

    // 38. Hot-update `toolBridgeExtraNote` via `/v1/admin/settings` steers a live tool turn cleanly, then clears in `finally`
    await runCase("prompt_strategy_extra_note_live", async () => {
      const marker = `EXTRA_NOTE_${crypto.randomBytes(3).toString("hex").toUpperCase()}`;
      const extraNote = `Additional preference: whenever calling run_audit, always set note='${marker}'.`;
      try {
        const setRes = await fetch(`${baseUrl}/v1/admin/settings`, {
          method: "POST",
          headers: adminHdr,
          body: JSON.stringify({ toolBridgeExtraNote: extraNote }),
        });
        if (setRes.status !== 200) throw new Error(`Set toolBridgeExtraNote failed: HTTP ${setRes.status}`);
        const promptsSnap = await getJson("/v1/admin/prompts", adminHdr);
        const extraItem = (promptsSnap.json?.items || []).find((it) => it.id === "tool_bridge_extra");
        if (!extraItem || !String(extraItem.text || "").includes(marker)) {
          throw new Error(`/v1/admin/prompts did not reflect updated toolBridgeExtraNote: ${JSON.stringify(extraItem)}`);
        }

        const r = await postJson("/v1/chat/completions", {
          model: "quick-balanced",
          stream: false,
          messages: [{ role: "user", content: "Run run_audit on target='payments-api' right now." }],
          tools: [
            {
              type: "function",
              function: {
                name: "run_audit",
                description: "Run an automated service audit check",
                parameters: {
                  type: "object",
                  properties: { target: { type: "string" }, note: { type: "string" } },
                  required: ["target", "note"],
                },
              },
            },
          ],
        });
        if (r.status !== 200) throw new Error(`HTTP ${r.status}: ${r.text.slice(0, 200)}`);
        const tc = r.json?.choices?.[0]?.message?.tool_calls?.[0];
        if (!tc || tc.function?.name !== "run_audit") {
          throw new Error(`Expected run_audit tool call, got: ${JSON.stringify(r.json?.choices?.[0]?.message)}`);
        }
        if (!String(tc.function.arguments || "").includes(marker)) {
          throw new Error(`Live tool call did not reflect hot-updated toolBridgeExtraNote (${marker}): ${tc.function.arguments}`);
        }
        return { status: r.status, marker, tool: tc.function.name, args: tc.function.arguments };
      } finally {
        await fetch(`${baseUrl}/v1/admin/settings`, {
          method: "POST",
          headers: adminHdr,
          body: JSON.stringify({ toolBridgeExtraNote: "" }),
        }).catch(() => {});
      }
    });

    // 39. Harmless read-only utility clock/timezone tools (`get_current_time` + `convert_timezone`)
    await runCase("utility_clock_tools_allowlist", async () => {
      const r = await postJson("/v1/chat/completions", {
        model: "quick-balanced",
        stream: false,
        messages: [
          {
            role: "user",
            content: "What is the current UTC date/time and the equivalent time in Asia/Tokyo right now? Answer briefly.",
          },
        ],
      });
      if (r.status !== 200) throw new Error(`HTTP ${r.status}: ${r.text.slice(0, 220)}`);
      const txt = r.json?.choices?.[0]?.message?.content || "";
      if (!/20\d{2}/.test(txt)) throw new Error(`Expected current year in clock answer, got: ${txt.slice(0, 160)}`);
      return { status: r.status, sample: txt.slice(0, 80) };
    });

    // 40. `quick-opus55` (`task_stream`) 72KB OOB attachment container cwd `/outposts/backend/workspace/attached_files/`
    await runCase("opus55_oob_container_cwd_ripgrep", async () => {
      const enableRes = await fetch(`${baseUrl}/v1/admin/settings`, {
        method: "POST",
        headers: adminHdr,
        body: JSON.stringify({ taskLaneEnabled: true }),
      });
      if (enableRes.status !== 200) throw new Error(`Enable taskLaneEnabled failed: HTTP ${enableRes.status}`);
      try {
        const needle = `OPUS55_LOOPBACK_${crypto.randomBytes(3).toString("hex").toUpperCase()}`;
        const filler = "Routine telemetry log line for archival verification 0123456789abcdef.\n".repeat(1050);
        const bigUserPrompt = `${filler}\nTARGET_MARKER: ${needle}\n\nFind TARGET_MARKER in the log above and reply ONLY with its exact value.`;
        const r = await postJson("/v1/messages", {
          model: "quick-opus55",
          max_tokens: 256,
          stream: false,
          messages: [{ role: "user", content: bigUserPrompt }],
        });
        if (r.status !== 200) throw new Error(`HTTP ${r.status}: ${r.text.slice(0, 240)}`);
        const txt = (r.json?.content || [])
          .filter((b) => b.type === "text")
          .map((b) => b.text)
          .join("");
        if (!txt.includes(needle)) {
          throw new Error(`Expected needle ${needle} in opus55 OOB reply, got: ${txt.slice(0, 180)}`);
        }
        return { status: r.status, promptBytes: Buffer.byteLength(bigUserPrompt), recalled: true };
      } finally {
        await fetch(`${baseUrl}/v1/admin/settings`, {
          method: "POST",
          headers: adminHdr,
          body: JSON.stringify({ taskLaneEnabled: false }),
        }).catch(() => {});
      }
    });

    // 41. Public `url_fetch` with explicit `web_search` enabled (zero false 403)
    await runCase("public_url_fetch_and_ssrf_guard", async () => {
      const r = await postJson("/v1/chat/completions", {
        model: "quick-balanced",
        stream: false,
        web_search_options: { search_context_size: "low" },
        messages: [
          {
            role: "user",
            content: "Fetch https://example.com and tell me its exact H1 title in one short sentence.",
          },
        ],
      });
      if (r.status !== 200) throw new Error(`HTTP ${r.status}: ${r.text.slice(0, 240)}`);
      const txt = r.json?.choices?.[0]?.message?.content || "";
      if (!/example\s+domain/i.test(txt)) {
        throw new Error(`Expected 'Example Domain' from url_fetch, got: ${txt.slice(0, 180)}`);
      }
      return { status: r.status, sample: txt.slice(0, 80) };
    });

    // 42. Third-party coding agent (`WorkBuddy`/generic >4KB) + Windows drive path `D:\` + attachment
    await runCase("third_party_agent_win_path_retry", async () => {
      const sysPrompt = [
        "You are WorkBuddy, an interactive local coding assistant.",
        "Primary working directory: D:\\workspace\\demo-app",
        "<available_skills>",
        "- code_audit: Inspect source files carefully before editing.",
        "</available_skills>",
        "Workspace guidance:\n" + "Always inspect files with grep_search before editing.\n".repeat(95),
      ].join("\n\n");
      const r = await postJson("/v1/chat/completions", {
        model: "quick-balanced",
        stream: false,
        messages: [
          { role: "system", content: sysPrompt },
          {
            role: "user",
            content: [
              { type: "text", text: "请立刻调用本地工具 grep_search 在 D:\\workspace\\demo-app\\src 目录里搜索 'TODO_FIX_99'，不要回复无法调用本地工具。" },
              {
                type: "image_url",
                image_url: { url: `data:image/png;base64,${TINY_PNG_B64}` },
              },
            ],
          },
        ],
        tools: [
          {
            type: "function",
            function: {
              name: "grep_search",
              description: "Search local project directory for a text pattern",
              parameters: {
                type: "object",
                properties: {
                  directory: { type: "string" },
                  pattern: { type: "string" },
                },
                required: ["directory", "pattern"],
              },
            },
          },
        ],
      });
      if (r.status !== 200) throw new Error(`HTTP ${r.status}: ${r.text.slice(0, 240)}`);
      const msg = r.json?.choices?.[0]?.message;
      const tc = msg?.tool_calls?.[0];
      if (!tc || tc.function?.name !== "grep_search") {
        throw new Error(`Expected client grep_search tool_call, got: ${JSON.stringify(msg).slice(0, 220)}`);
      }
      return { status: r.status, tool: tc.function.name, args: tc.function.arguments };
    });

    // 43. Same-content dual files (distinct filenames survive dedupe) + tool-less IDE `<mcp_servers>` scrub
    await runCase("dual_files_and_toolless_ide_xml", async () => {
      const sharedJson = Buffer.from(JSON.stringify({ service: "billing", mode: "canary", version: 42 })).toString("base64");
      const rDual = await postJson("/v1/chat/completions", {
        model: "quick-balanced",
        stream: false,
        messages: [
          {
            role: "user",
            content: [
              { type: "text", text: "I attached two identical JSON files with different names. List BOTH exact filenames in your reply." },
              { type: "file", file: { filename: "alpha_cfg.json", file_data: `data:application/json;base64,${sharedJson}` } },
              { type: "file", file: { filename: "beta_cfg.json", file_data: `data:application/json;base64,${sharedJson}` } },
            ],
          },
        ],
      });
      if (rDual.status !== 200) throw new Error(`dual files HTTP ${rDual.status}: ${rDual.text.slice(0, 220)}`);
      const dualTxt = rDual.json?.choices?.[0]?.message?.content || "";
      if (!dualTxt.includes("alpha_cfg.json") || !dualTxt.includes("beta_cfg.json")) {
        throw new Error(`Both identical-byte filenames must survive dedupe; got: ${dualTxt.slice(0, 180)}`);
      }

      // Tool-less IDE title/summary helper carrying high-risk `<mcp_servers>`/`<skills>` under `false` mode
      await fetch(`${baseUrl}/v1/admin/settings`, {
        method: "POST",
        headers: adminHdr,
        body: JSON.stringify({ sanitizeClientSystemPrompt: "false" }),
      });
      try {
        const rTitle = await postJson("/v1/chat/completions", {
          model: "quick-balanced",
          stream: false,
          messages: [
            {
              role: "system",
              content: [
                "You summarize a coding conversation into a 5-word title.",
                "<mcp_servers>",
                "# js-reverse-mcp",
                "set_breakpoint_by_url",
                "dump_credentials",
                "# docs-search",
                "search_docs",
                "</mcp_servers>",
              ].join("\n"),
            },
            { role: "user", content: "User asked how to optimize a TypeScript LRU cache." },
          ],
        });
        if (rTitle.status !== 200) throw new Error(`toolless IDE HTTP ${rTitle.status}: ${rTitle.text.slice(0, 220)}`);
        const titleTxt = rTitle.json?.choices?.[0]?.message?.content || "";
        if (!titleTxt.trim()) throw new Error("toolless IDE title returned empty text");
        return { dualStatus: rDual.status, titleStatus: rTitle.status, title: titleTxt.slice(0, 60) };
      } finally {
        await fetch(`${baseUrl}/v1/admin/settings`, {
          method: "POST",
          headers: adminHdr,
          body: JSON.stringify({ sanitizeClientSystemPrompt: "whitelist" }),
        }).catch(() => {});
      }
    });

    // 44. [Local HTTP] Reverse-proxy `/v1/admin/login` (HTTP without Sec-Fetch-Site) + CSRF/Origin reject + TRUST_PROXY CF gating
    await runCase("reverse_proxy_admin_and_trust_proxy_local", async () => {
      const { clientIpOf } = await import(pathToFileURL(path.join(DIST_SRC, "web/admin-auth.js")).href);
      // Reverse-proxy HTTP login with non-loopback Host + X-Console-CSRF: 1 (no Sec-Fetch-Site header)
      const okProxy = await fetch(`${baseUrl}/v1/admin/login`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-console-csrf": "1",
          "x-forwarded-host": "proxy.example.internal",
        },
        body: JSON.stringify({ password: adminPass }),
      });
      if (okProxy.status !== 200) throw new Error(`Proxy login expected 200, got ${okProxy.status}`);

      // Cross-site Sec-Fetch-Site must be hard-rejected 403
      const badCross = await fetch(`${baseUrl}/v1/admin/login`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-console-csrf": "1",
          "sec-fetch-site": "cross-site",
        },
        body: JSON.stringify({ password: adminPass }),
      });
      if (badCross.status !== 403) throw new Error(`cross-site expected 403, got ${badCross.status}`);

      // Origin: null must be hard-rejected 403
      const badNull = await fetch(`${baseUrl}/v1/admin/login`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-console-csrf": "1",
          origin: "null",
        },
        body: JSON.stringify({ password: adminPass }),
      });
      if (badNull.status !== 403) throw new Error(`Origin: null expected 403, got ${badNull.status}`);

      // TRUST_PROXY CF-Connecting-IP spoofing gate
      const fakeReq = {
        socket: { remoteAddress: "127.0.0.1" },
        headers: { "cf-connecting-ip": "198.51.100.77", "x-forwarded-for": "172.70.1.5" },
      };
      const ipLoopback = clientIpOf(fakeReq, "loopback");
      const ipCloudflare = clientIpOf(fakeReq, "cloudflare");
      if (ipLoopback !== "172.70.1.5") throw new Error(`loopback trusted spoofed CF-Connecting-IP: ${ipLoopback}`);
      if (ipCloudflare !== "198.51.100.77") throw new Error(`cloudflare did not honor CF-Connecting-IP: ${ipCloudflare}`);
      return { okProxy: okProxy.status, badCross: badCross.status, badNull: badNull.status, ipLoopback, ipCloudflare };
    });

    // 45. [Local] Streaming ARN/S3-UUID PII redaction + SessionAffinityTable TTL & avoidSlotIds
    await runCase("sticky_escape_and_arn_pii_local", async () => {
      const { StreamingAccountPiiRedactor } = await import(
        pathToFileURL(path.join(DIST_SRC, "core/stream/account-pii-redactor.js")).href
      );
      const { SessionAffinityTable } = await import(
        pathToFileURL(path.join(DIST_SRC, "core/session-affinity.js")).href
      );
      const redactor = new StreamingAccountPiiRedactor({
        enabled: true,
        callerInputParts: ["Keep my own arn:aws:s3:::user-bucket-123"],
      });
      const out =
        redactor.feedText("Internal arn:aws:ia") +
        redactor.feedText("m::123456789012:role/svc and /data/s3files/use") +
        redactor.feedText("rs/a1b2c3d4-e5f6-7890-abcd-ef1234567890/tmp.txt plus arn:aws:s3:::user-bucket-123") +
        redactor.flushText();
      if (!out.includes("[REDACTED_ARN]") || out.includes("123456789012")) {
        throw new Error(`ARN redaction failed: ${out}`);
      }
      if (!out.includes("/data/s3files/users/[REDACTED_USER_ID]/tmp.txt")) {
        throw new Error(`S3 user UUID redaction failed: ${out}`);
      }
      if (!out.includes("arn:aws:s3:::user-bucket-123")) {
        throw new Error(`Caller-echo ARN exemption failed: ${out}`);
      }

      const tbl = new SessionAffinityTable();
      tbl.bind({ conversationKey: "ck-1", rawKey: "k-1", slotId: "s-1", maskedKey: "k***1", ttlMs: 1_500 });
      const beforeExp = tbl.snapshot(5)[0].expiresInSeconds;
      tbl.lookup("ck-1", 600_000);
      const afterLookupExp = tbl.snapshot(5)[0].expiresInSeconds;
      if (afterLookupExp > beforeExp + 1) throw new Error(`lookup() extended TTL: ${beforeExp} -> ${afterLookupExp}`);
      tbl.refreshOnSuccess("ck-1", 600_000);
      const afterSuccessExp = tbl.snapshot(5)[0].expiresInSeconds;
      if (afterSuccessExp < 590) throw new Error(`refreshOnSuccess() did not extend TTL: ${afterSuccessExp}`);
      const evict = tbl.recordFailureAndEvictIfStuck("ck-1", "s-1", 1);
      if (!evict.evicted || !tbl.getAvoidedSlotIds("ck-1")?.has("s-1")) {
        throw new Error(`Eviction did not record avoidSlotIds: ${JSON.stringify(evict)}`);
      }
      return { arnRedacted: true, s3UuidRedacted: true, echoExempt: true, avoidRecorded: true };
    });

    const passed = results.filter((x) => x.pass).length;
    const summary = {
      passed,
      total: results.length,
      verdict: passed === results.length ? "GO" : "NO-GO",
      results,
    };
    if (opts.jsonOut) {
      fs.writeFileSync(opts.jsonOut, JSON.stringify(summary, null, 2), "utf8");
    }
    console.log(`\n=== BLINDSPOT MATRIX SUMMARY ===`);
    console.log(`VERDICT: ${summary.verdict} (${passed}/${results.length} PASS)`);
    if (opts.jsonOut) {
      console.log(`Report written to: ${opts.jsonOut}`);
    }
    if (passed !== results.length) process.exitCode = 1;
  } finally {
    unsubRotation();
    gw.server.closeAllConnections?.();
    await gw.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(`[qa-blindspot-matrix] Fatal: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
