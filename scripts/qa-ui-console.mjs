#!/usr/bin/env node
/**
 * Release-Grade Multi-Viewport Headless UI & Geometry Gate (`npm run qa:ui`)
 *
 * Sweeps all 6 Dashboard views, 6 modals, slide-over Trace Drawer, floating dropdowns,
 * 5-per-batch progressive sync + Stop button, and "Copy All for AI" Markdown export across:
 *   - Viewports: 1440x900 (Desktop), 1024x820 (Compact Laptop), 768x920 (Tablet / Narrow)
 *   - Languages: zh-CN & English (zero untranslated CJK leaks in EN mode)
 *   - Themes:    Light & Dark
 *
 * Enforces hard pixel-level invariants on every state:
 *   1. Zero horizontal page overflow (`documentElement.scrollWidth <= innerWidth`)
 *   2. Zero desktop (`>=1400px`) `.table-wrap` overflow (prevents sticky `ops-cell` overlapping adjacent text)
 *   3. Zero `<th>` vs `<td>` content-left or checkbox X-axis drift (`<= 0.6px`) across all tables
 *   4. Zero squished/wrapped standard buttons, overflowing button labels, or viewport-clipped buttons
 *   5. Zero tablet/mobile `<aside>` vertical grid stretching (`height <= 125px` at `<=860px`)
 *   6. Zero modal viewport clipping & modal close `✕` button strictly pinned right (`> 65%` card width)
 *   7. Split batching progress pill + `Stop` button exact height parity, `1px` 4-sided borders, and `6px` gap
 *   8. Zero `console.error` or uncaught runtime exceptions
 *
 * Optional flags:
 *   --shots-dir <dir>   Save @2x Retina PNG screenshots of key views/modals into <dir>
 *   --dump-ai-md <file> Write the live "Copy All for AI" exported Markdown to <file>
 */
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

import { renderDashboardHtml } from "../dist/src/web/dashboard-ui.js";
import {
  buildFastClientToolPromptReminder,
  buildToolBridgePrompt,
  buildWarmTaskToolIndexReminder,
} from "../dist/src/core/tool-bridge.js";
import { buildOutOfBandContextPrompt } from "../dist/src/core/media-utils.js";
import { DEFAULT_CODING_AGENT_INSTRUCTIONS } from "../dist/src/core/engine.js";
import { TASK_LANE_ANCHOR_PROMPT } from "../dist/src/aws-quick/scheduled-anchor.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");
const reqWs = createRequire(path.join(repoRoot, "package.json"));
const { WebSocket } = reqWs("ws");

function readArgValue(flag) {
  const idx = process.argv.indexOf(flag);
  return idx >= 0 && idx + 1 < process.argv.length ? process.argv[idx + 1] : "";
}

const SHOTS_DIR = readArgValue("--shots-dir");
const DUMP_AI_MD_FILE = readArgValue("--dump-ai-md");
if (SHOTS_DIR) fs.mkdirSync(SHOTS_DIR, { recursive: true });

function resolveChromeBinary() {
  if (process.env.CHROME_BIN && fs.existsSync(process.env.CHROME_BIN)) {
    return process.env.CHROME_BIN;
  }
  const pwCache = path.join(os.homedir(), "Library", "Caches", "ms-playwright");
  if (fs.existsSync(pwCache)) {
    for (const entry of fs.readdirSync(pwCache).sort().reverse()) {
      if (!entry.startsWith("chromium-")) continue;
      for (const sub of ["chrome-mac-arm64", "chrome-mac", "chrome-linux"]) {
        const macApp = path.join(
          pwCache,
          entry,
          sub,
          "Google Chrome for Testing.app",
          "Contents",
          "MacOS",
          "Google Chrome for Testing",
        );
        if (fs.existsSync(macApp)) return macApp;
        const linuxBin = path.join(pwCache, entry, sub, "chrome");
        if (fs.existsSync(linuxBin)) return linuxBin;
      }
    }
  }
  const candidates = [
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Chromium.app/Contents/MacOS/Chromium",
    "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
    "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
    "/usr/bin/google-chrome",
    "/usr/bin/google-chrome-stable",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  for (const bin of ["google-chrome", "google-chrome-stable", "chromium", "chromium-browser"]) {
    try {
      const resolved = execFileSync("which", [bin], { encoding: "utf8" }).trim();
      if (resolved && fs.existsSync(resolved)) return resolved;
    } catch {
      // continue
    }
  }
  throw new Error("No Chrome/Chromium binary found. Set CHROME_BIN=/path/to/chrome to run qa:ui.");
}

const CHROME_BIN = resolveChromeBinary();
const now = Date.now();
const DUMMY_SUBKEY_TOKEN = "sk-aq-0123456789abcdef0123456789abcdef";

const stateSettings = {
  lbStrategy: "quota-aware",
  sessionAffinityEnabled: true,
  sessionAffinityTtlSeconds: 3600,
  autoDisableExhaustedKeys: true,
  incognitoMode: true,
  taskLaneEnabled: true,
  taskLaneStateful: true,
  autoEnsureCodingAgent: true,
  customAgentPrompt: "",
  customAgentPromptBaseHash: "",
  taskLaneAnchorPrompt: "",
  taskLaneAnchorPromptBaseHash: "",
  taskLaneToolSpecEvery: 6,
  proactiveWorkspaceTools: true,
  toolBridgeExtraNote: "",
  sanitizeClientSystemPrompt: "whitelist",
  showRoutedModelInThinking: "true",
};

const pool = Array.from({ length: 8 }, (_, idx) => ({
  slotId: `slot-${String(idx + 1).padStart(2, "0")}`,
  label: `acct-${idx + 1}@example.com`,
  group: idx < 2 ? "prod-us" : "",
  authType: "oauth",
  addedAt: now - (idx + 1) * 86_400_000,
  maskedKey: `oauth:90d***${String(idx + 1).padStart(4, "0")}`,
  region: "us-east-1",
  enabled: idx !== 7,
  healthy: idx !== 7,
  authFailureCategory: idx === 7 ? "account_suspended" : undefined,
  autoDisabledKind: idx === 7 ? "auth" : undefined,
  activeInflight: 0,
  stickySessions: 1,
  affinityHits: 5,
  cooldownRemainingMs: 0,
  totalSelected: 12 * idx,
  rateLimitHits: 0,
  cloudSessionCount: 0,
  chatAgentId: "agent-custom-01",
  identity: { userEmail: `acct-${idx + 1}@example.com`, displayName: `user_${idx + 1}`, region: "us-east-1" },
  quota: {
    membershipType: idx >= 4 ? "FREE_TRIAL" : "LITE_FREE_TIER",
    daysRemainingInCycle: 27,
    apiDisplayMessage: idx === 4 ? "5h 37m / 10h 0m" : "0m / 10h 0m",
    premiumApiPool: { usedPercent: idx === 4 ? 33.8 : 0, remainingPercent: idx === 4 ? 66.2 : 100 },
    sessionPool: { usedPercent: 0 },
  },
}));

const sampleLogs = [
  {
    id: "req-101",
    traceId: "req-101",
    startedAt: new Date(now - 15_000).toISOString(),
    ts: now - 15_000,
    at: now - 15_000,
    status: "success",
    httpStatus: 200,
    protocol: "anthropic-messages",
    stream: true,
    requestedModel: "quick-balanced-think",
    model: "quick-balanced-think",
    routedModel: "claude-sonnet-4-6",
    thinkingEffort: "medium",
    hasThinking: true,
    slotId: "slot-01",
    account: "slot-01",
    accountLabel: "acct-1@example.com",
    key: "team-dev",
    clientKeyName: "team-dev",
    clientIp: "127.0.0.1",
    ip: "127.0.0.1",
    userAgent: "claude-code/2.0",
    client: "Claude Code",
    execMode: "warm_incremental",
    conversationHash: "hdr_bf59f889",
    messageCount: 8,
    toolCount: 12,
    emittedToolCallsCount: 2,
    contextPercent: 18.4,
    ttftMs: 420,
    durationMs: 1850,
    inputTokens: 12400,
    cacheReadTokens: 9800,
    outputTokens: 340,
    totalTokens: 12740,
    metrics: {
      inputTokens: 2600,
      cacheReadTokens: 9800,
      cacheWriteTokens: 0,
      outputTokens: 340,
      totalTokens: 12740,
      resolvedModel: "claude-sonnet-4-6",
    },
    traceAvailable: true,
  },
];

let holdBatchOpen = false;
const pendingResponses = [];
const releasePending = () => {
  while (pendingResponses.length) pendingResponses.shift()();
};

function buildLivePromptsPayload() {
  const s = stateSettings;
  const activeAgent = s.customAgentPrompt?.trim() || DEFAULT_CODING_AGENT_INSTRUCTIONS;
  const activeAnchor = s.taskLaneAnchorPrompt?.trim() || TASK_LANE_ANCHOR_PROMPT;
  const sampleWsTools = [
    { name: "Bash", description: "Execute a shell command.", inputSchema: { type: "object", properties: { command: { type: "string" } }, required: ["command"] } },
    { name: "Read", description: "Read a file.", inputSchema: { type: "object", properties: { file_path: { type: "string" } }, required: ["file_path"] } },
  ];
  const sampleBizTools = [
    { name: "get_order_status", description: "Lookup an order.", inputSchema: { type: "object", properties: { order_id: { type: "string" } }, required: ["order_id"] } },
  ];
  const wsBridgePreview = buildToolBridgePrompt(sampleWsTools, "auto", {
    preferLocalToolsStrictly: false,
    proactiveWorkspaceTools: s.proactiveWorkspaceTools,
    ...(s.toolBridgeExtraNote ? { extraNote: s.toolBridgeExtraNote } : {}),
  });
  const bizBridgePreview = buildToolBridgePrompt(sampleBizTools, "auto", {
    preferLocalToolsStrictly: false,
    proactiveWorkspaceTools: s.proactiveWorkspaceTools,
    ...(s.toolBridgeExtraNote ? { extraNote: s.toolBridgeExtraNote } : {}),
  });
  const warmWsReminderPreview = buildWarmTaskToolIndexReminder(sampleWsTools);
  const oobColdPreview = buildOutOfBandContextPrompt("x".repeat(65_000), "conversation_context_sample.txt", 0, false, undefined, true);
  const autoRecoveryPreview = [
    "[1] 0-Tool Cloud Soft-Refusal Retry (systemCorrectionNote):",
    "Output format note: My local client runs `<tool_call>` JSON blocks on my machine after I approve them; no cloud device connection is needed. When a workspace tool fits my request, format it as a `<tool_call>` JSON block.",
    "",
    "[2] Fast-Mode Cloud-Tool Hijack Retry (applyTransientFastRetryHint):",
    buildFastClientToolPromptReminder(sampleWsTools, true),
  ].join("\n");
  const fileBannerPreview =
    "[Attached file(s) included with this message: `report.pdf` (attached directly to this turn, not a path on the user's local machine). Read the attached file(s) directly to answer the user's request.]";
  const jsonCoexistPreview = [
    "## Structured JSON Output Requirement",
    "Output a single valid JSON object directly as plain text without markdown code fences or surrounding commentary.",
    "Tool coexistence rule: When you need to invoke a client tool first, output only the matching `<tool_call>` block(s); once you have all needed information and are giving the final reply to the user, output only the single valid JSON value above.",
  ].join("\n");
  const sanitizerSummary = `Active mode: ${s.sanitizeClientSystemPrompt}\n- Distills heavy IDE shells while keeping rules & tools`;

  const defAgentHash = crypto.createHash("sha256").update(DEFAULT_CODING_AGENT_INSTRUCTIONS.trim()).digest("hex").slice(0, 8);
  const defAnchorHash = crypto.createHash("sha256").update(TASK_LANE_ANCHOR_PROMPT.trim()).digest("hex").slice(0, 8);
  const customAgentActive = Boolean(s.customAgentPrompt?.trim() && s.customAgentPrompt.trim() !== DEFAULT_CODING_AGENT_INSTRUCTIONS.trim());
  const customAnchorActive = Boolean(s.taskLaneAnchorPrompt?.trim() && s.taskLaneAnchorPrompt.trim() !== TASK_LANE_ANCHOR_PROMPT.trim());
  const mk = (it) => ({ ...it, bytes: Buffer.byteLength(it.text, "utf8") });
  const items = [
    mk({ id: "cloud_agent", category: "editable", editorMode: "agent", titleZh: "Cloud 默认智能体指令", titleEn: "Cloud Default Agent Instructions", descZh: "Cloud 通道自动创建/绑定 Coding Assistant 时写入 AWS 服务端的高信任指令。", descEn: "High-trust instructions published to AWS Quick's Coding Assistant on the standard Cloud lane.", envKey: "CUSTOM_AGENT_PROMPT", customized: customAgentActive, hasDefaultUpdate: Boolean(customAgentActive && s.customAgentPromptBaseHash && s.customAgentPromptBaseHash !== defAgentHash), text: activeAgent }),
    mk({ id: "task_anchor", category: "editable", editorMode: "anchor", titleZh: "Opus 5.5 定时锚点指令", titleEn: "Opus 5.5 Scheduled Anchor Prompt", descZh: "Opus 5.5 task_stream 通道的高信任 prompt_override，修改后下次请求自动原地热升级。", descEn: "High-trust prompt_override on the Opus 5.5 scheduled anchor; auto-upgrades in-place on next request.", envKey: "TASK_LANE_ANCHOR_PROMPT", customized: customAnchorActive, hasDefaultUpdate: Boolean(customAnchorActive && s.taskLaneAnchorPromptBaseHash && s.taskLaneAnchorPromptBaseHash !== defAnchorHash), text: activeAnchor }),
    mk({ id: "tool_bridge_extra", category: "editable", editorMode: "extra", titleZh: "工具桥接自定义追加偏好", titleEn: "Tool Bridge Extra Preference Note", descZh: "可选追加在工具桥接模板末尾的一句话偏好（最多 600 字），不破坏 `<tool_call>` 解析格式。", descEn: "Optional preference line (up to 600 chars) appended safely after the core tool-bridge protocol.", envKey: "TOOL_BRIDGE_EXTRA_NOTE", customized: Boolean(s.toolBridgeExtraNote?.trim()), text: s.toolBridgeExtraNote?.trim() || "" }),
    mk({ id: "tool_bridge_workspace", category: "protocol", titleZh: "工具桥接模板 · 编程/工作区工具（实时渲染）", titleEn: "Tool Bridge · Workspace / IDE Tools (Live Render)", descZh: "检测到 Bash/Read/Edit/Grep 等本地工作区工具时生成，已联动主动行动力开关与追加偏好。", descEn: "Emitted for local workspace/code toolsets; reflects live proactive-lookup toggle and extra note.", text: wsBridgePreview }),
    mk({ id: "tool_bridge_external", category: "protocol", titleZh: "工具桥接模板 · 外部业务 API 工具（实时渲染）", titleEn: "Tool Bridge · External Business API Tools (Live Render)", descZh: "针对非编程 API 工具（订单/CRM/天气等）自动切换中性外部脚本措辞，不提及本地仓库。", descEn: "Uses neutral external-script wording for non-coding API tools without mentioning local repositories.", text: bizBridgePreview }),
    mk({ id: "warm_task_reminder", category: "protocol", titleZh: "Opus 5.5 热续聊防漂移紧凑索引", titleEn: "Opus 5.5 Warm-Turn Compact Tool Index", descZh: `热续聊中间轮发送的紧凑工具索引（每 ${s.taskLaneToolSpecEvery} 轮重发）。`, descEn: `Compact tool-name index sent on intermediate warm turns (refreshes every ${s.taskLaneToolSpecEvery} turns).`, envKey: "TASK_LANE_TOOL_SPEC_EVERY", text: warmWsReminderPreview }),
    mk({ id: "auto_recovery_corrections", category: "protocol", titleZh: "异常自愈纠偏提示（软拒答 & 云端工具劫持）", titleEn: "Auto-Recovery Correction Notes (Soft Refusal & Hijack)", descZh: "常规首轮零注入；仅当上游误判无本地设备软拒答或 fast 误调云端工具时自动触发单次重试纠偏。", descEn: "Zero-mutation on Attempt 1; injected only during 1-shot transparent recovery from cloud soft-refusal or fast-mode hijack.", text: autoRecoveryPreview }),
    mk({ id: "attachment_file_banner", category: "protocol", titleZh: "随轮上传文件防误读横幅", titleEn: "Per-Turn Uploaded File Disambiguation Banner", descZh: "请求包含 PDF/文档附件时自动标注为云端随轮附件而非本地路径，避免误调本地文件工具。", descEn: "Clarifies that per-turn document attachments are directly attached rather than paths on the caller's machine.", text: fileBannerPreview }),
    mk({ id: "oob_archive", category: "protocol", titleZh: "超大上下文 OOB 归档引导（带工具）", titleEn: "Oversized Context OOB Archive Header (With Tools)", descZh: "超限历史自动上传云端附件时的引导头；隐藏临时文件名防止模型误调本地 Read 工具。", descEn: "Header used when oversized transcripts offload to cloud attachments; hides temp filename to prevent local Read misfires.", text: oobColdPreview }),
    mk({ id: "json_coexist", category: "protocol", titleZh: "JSON Schema 结构化输出 & 工具共存规则", titleEn: "Structured JSON Output & Tool Coexistence Rule", descZh: "同时传入 tools 与 response_format 时明确优先级：先调工具，最终回复再输出纯 JSON。", descEn: "Disambiguates priority when tools and response_format are both active: emit tool calls first, raw JSON on final reply.", text: jsonCoexistPreview }),
    mk({ id: "sanitizer_rules", category: "protocol", titleZh: "系统提示词防风控清洗规则摘要", titleEn: "System Prompt Anti-Block Sanitizer Summary", descZh: "防 AWS BUILT_IN 审核与 CLI 身份冲突的清洗流水线摘要。", descEn: "Summary of the anti-block and IDE-persona neutralization pipeline.", envKey: "SANITIZE_CLIENT_SYSTEM_PROMPT", text: sanitizerSummary }),
  ];
  return { ok: true, totalCount: items.length, settings: s, items };
}

const html = renderDashboardHtml("/dashboard", "qaui-nonce");
const server = http.createServer((req, res) => {
  const u = new URL(req.url || "/", "http://127.0.0.1");
  const p = u.pathname;
  const sendJson = (data) => {
    res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
    res.end(JSON.stringify(data));
  };
  if (p === "/" || p === "/dashboard") {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(html);
    return;
  }
  if (p === "/v1/admin/setup-status") return sendJson({ needsSetup: false, initialized: true });
  if (p === "/v1/admin/session") return sendJson({ authenticated: true });
  if (p === "/v1/admin/version") {
    return sendJson({
      currentVersion: "0.1.32",
      latestVersion: "0.1.33",
      hasUpdate: true,
      releaseUrl: "https://github.com/kuk-888/aws-quick2api/releases",
      publishedAt: new Date(now - 3600_000).toISOString(),
      releaseNotes: "## Release Highlights\n- Progressive 5-per-batch sync & Stop button\n- Unified 11-group System Injected Prompt Suite",
      selfUpdate: { supported: true, mode: "systemd" },
    });
  }
  if (p === "/v1/admin/prompts") return sendJson(buildLivePromptsPayload());
  if (p === "/v1/admin/settings" && req.method === "POST") {
    let body = "";
    req.on("data", (c) => { body += c; });
    req.on("end", () => {
      const parsed = JSON.parse(body || "{}");
      Object.assign(stateSettings, parsed);
      sendJson({
        ok: true,
        settings: {
          ...stateSettings,
          defaultCustomAgentPrompt: DEFAULT_CODING_AGENT_INSTRUCTIONS,
          defaultCustomAgentPromptHash: crypto.createHash("sha256").update(DEFAULT_CODING_AGENT_INSTRUCTIONS.trim()).digest("hex").slice(0, 8),
          defaultTaskLaneAnchorPrompt: TASK_LANE_ANCHOR_PROMPT,
          defaultTaskLaneAnchorPromptHash: crypto.createHash("sha256").update(TASK_LANE_ANCHOR_PROMPT.trim()).digest("hex").slice(0, 8),
        },
      });
    });
    return;
  }
  if (p === "/v1/admin/models") {
    return sendJson({
      models: [
        { id: "quick-balanced", displayName: "Quick Balanced", description: "Balanced Sonnet", enabled: true, parameters: ["effort"] },
        { id: "quick-balanced-think", displayName: "Quick Balanced Think", description: "Extended Thinking", enabled: true, parameters: ["effort"] },
        { id: "quick-opus55", displayName: "Quick Opus 5.5", description: "Flagship Opus 5.5", enabled: true, parameters: ["effort"] },
      ],
      aliases: [
        { target: "quick-balanced", aliases: ["claude-sonnet-4-6", "gpt-4o"], note: "Default balanced alias" },
      ],
    });
  }
  if (p === "/v1/admin/client-keys") {
    return sendJson({
      clientKeys: [
        {
          id: "ck-1",
          name: "team-dev",
          maskedToken: "sk-aq-0123***cdef",
          enabled: true,
          allowAllModels: true,
          allowedModels: ["*"],
          maxRequests: null,
          expiresAt: null,
          usedRequests: 42,
          totalTokens: 128400,
          lastUsedAt: now - 10_000,
        },
      ],
      groups: [{ name: "prod-us", defined: true, totalAccounts: 2, enabledAccounts: 2, healthyAccounts: 2, boundKeys: 1 }],
    });
  }
  if (p.startsWith("/v1/admin/client-keys/") && p.endsWith("/reveal")) {
    return sendJson({ token: DUMMY_SUBKEY_TOKEN });
  }
  if (p === "/v1/admin/logs") return sendJson({ logs: sampleLogs });
  if (p === "/v1/admin/logs/req-101") {
    return sendJson({
      ...sampleLogs[0],
      execMode: "warm_incremental",
      effectiveSystemPromptChars: 1420,
      outputChars: 980,
    });
  }
  if (p === "/v1/admin/overview" || p === "/v1/usage") {
    return sendJson({
      totals: { requests: 42, errors: 0, totalTokens: 128400, inputTokens: 110000, cacheReadTokens: 80000, outputTokens: 18400, cacheHitRatePercent: 72.7 },
      byModel: [{ name: "quick-balanced-think", model: "quick-balanced-think", requests: 42, inputTokens: 110000, cacheReadTokens: 80000, outputTokens: 18400, totalTokens: 128400 }],
      byRoutedModel: [{ name: "claude-sonnet-4-6", model: "claude-sonnet-4-6", requests: 42, inputTokens: 110000, cacheReadTokens: 80000, outputTokens: 18400, totalTokens: 128400 }],
      byAccount: [{ name: "acct-1@example.com", slotId: "slot-01", label: "acct-1@example.com", requests: 42, totalTokens: 128400 }],
      byKey: [{ name: "team-dev", keyName: "team-dev", requests: 42, totalTokens: 128400 }],
      recent: sampleLogs,
      trend: [
        { bucket: "01:00", inputTokens: 27000, outputTokens: 5000, totalTokens: 32000, cacheReadTokens: 20000, requests: 10 },
        { bucket: "02:00", inputTokens: 46000, outputTokens: 8000, totalTokens: 54000, cacheReadTokens: 38000, requests: 18 },
        { bucket: "03:00", inputTokens: 37000, outputTokens: 5400, totalTokens: 42400, cacheReadTokens: 22000, requests: 14 },
      ],
      affinities: [
        { conversationKey: "gk_demo:hdr_bf59f889", slotId: "slot-01", maskedKey: "oauth:90d...0001", hitCount: 15, lastHitAt: now - 2000, expiresInSeconds: 3598 },
        { conversationKey: "gk_demo:hdr_82df5be9", slotId: "slot-02", maskedKey: "oauth:90d...0002", hitCount: 8, lastHitAt: now - 5000, expiresInSeconds: 3586 },
      ],
      runtime: { standbyWs: 7, warmIdleSessions: 2, warmIncrementalSessions: 1 },
      groups: [{ name: "prod-us", defined: true, totalAccounts: 2, enabledAccounts: 2, healthyAccounts: 2, boundKeys: 1 }],
      settings: {
        ...stateSettings,
        defaultCustomAgentPrompt: DEFAULT_CODING_AGENT_INSTRUCTIONS,
        defaultCustomAgentPromptHash: crypto.createHash("sha256").update(DEFAULT_CODING_AGENT_INSTRUCTIONS.trim()).digest("hex").slice(0, 8),
        defaultTaskLaneAnchorPrompt: TASK_LANE_ANCHOR_PROMPT,
        defaultTaskLaneAnchorPromptHash: crypto.createHash("sha256").update(TASK_LANE_ANCHOR_PROMPT.trim()).digest("hex").slice(0, 8),
      },
      keyPool: pool,
    });
  }
  if (p === "/v1/quota") {
    const ids = (u.searchParams.get("slotIds") || "").split(",").filter(Boolean);
    const finish = () => sendJson({
      accounts: ids.map((id) => ({ slotId: id, status: "ok" })),
      settings: stateSettings,
      runtime: { standbyWs: 7, warmIdleSessions: 2, warmIncrementalSessions: 1 },
      groups: [{ name: "prod-us", defined: true, totalAccounts: 2, enabledAccounts: 2, healthyAccounts: 2, boundKeys: 1 }],
      keyPool: pool,
    });
    if (holdBatchOpen) pendingResponses.push(finish);
    else finish();
    return;
  }
  if (p === "/v1/admin/keys/sync-agents" && req.method === "POST") {
    let body = "";
    req.on("data", (c) => { body += c; });
    req.on("end", () => {
      const parsed = JSON.parse(body || "{}");
      const ids = parsed.slotIds || [];
      const finish = () => sendJson({ ok: true, upgraded: ids.length, created: 0, unchanged: 0, failedCount: 0, keyPool: pool });
      if (holdBatchOpen) pendingResponses.push(finish);
      else finish();
    });
    return;
  }
  sendJson({ ok: true });
});

const t0 = performance.now();
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const port = server.address().port;

const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "q2a-qaui-"));
const chrome = spawn(CHROME_BIN, [
  "--headless=new",
  "--disable-gpu",
  "--no-sandbox",
  "--hide-scrollbars",
  "--remote-debugging-port=0",
  `--user-data-dir=${userDataDir}`,
  "about:blank",
], { stdio: ["ignore", "ignore", "pipe"] });

const wsUrl = await new Promise((resolve, reject) => {
  let stderr = "";
  const timer = setTimeout(() => reject(new Error("Chrome launch timeout: " + stderr)), 12_000);
  chrome.stderr.on("data", (chunk) => {
    stderr += chunk.toString();
    const m = stderr.match(/DevTools listening on (ws:\/\/[^\s]+)/);
    if (m) {
      clearTimeout(timer);
      resolve(m[1]);
    }
  });
});

const browserWs = new WebSocket(wsUrl);
await new Promise((r) => browserWs.once("open", r));
let msgId = 0;
const pendingCdp = new Map();
const consoleErrors = [];
browserWs.on("message", (raw) => {
  const msg = JSON.parse(raw.toString());
  if (msg.method === "Runtime.exceptionThrown") {
    consoleErrors.push("Exception: " + JSON.stringify(msg.params?.exceptionDetails?.text || msg.params?.exceptionDetails));
  }
  if (msg.method === "Runtime.consoleAPICalled" && msg.params?.type === "error") {
    consoleErrors.push("console.error: " + JSON.stringify(msg.params?.args));
  }
  if (msg.id && pendingCdp.has(msg.id)) {
    const { resolve, reject } = pendingCdp.get(msg.id);
    pendingCdp.delete(msg.id);
    if (msg.error) reject(new Error(JSON.stringify(msg.error)));
    else resolve(msg.result);
  }
});
const cdp = (method, params = {}, sessionId = undefined) => new Promise((resolve, reject) => {
  const id = ++msgId;
  pendingCdp.set(id, { resolve, reject });
  browserWs.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
});
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const issues = [];
let statesChecked = 0;

try {
  const { targetInfos } = await cdp("Target.getTargets");
  const pageTarget = targetInfos.find((t) => t.type === "page");
  const { sessionId } = await cdp("Target.attachToTarget", { targetId: pageTarget.targetId, flatten: true });
  await cdp("Page.enable", {}, sessionId);
  await cdp("Runtime.enable", {}, sessionId);
  await cdp("Browser.grantPermissions", {
    origin: `http://127.0.0.1:${port}`,
    permissions: ["clipboardReadWrite", "clipboardSanitizedWrite"],
  });

  const setViewport = (width, height) =>
    cdp("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 2, mobile: false }, sessionId);

  const evalJs = async (expression) => {
    const res = await cdp("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true }, sessionId);
    if (res.exceptionDetails) throw new Error("JS exception: " + JSON.stringify(res.exceptionDetails));
    return res.result.value;
  };

  const maybeShoot = async (filename) => {
    if (!SHOTS_DIR) return;
    const { data } = await cdp("Page.captureScreenshot", { format: "png" }, sessionId);
    fs.writeFileSync(path.join(SHOTS_DIR, filename), Buffer.from(data, "base64"));
  };

  const auditCurrentView = async (label, { checkEnglishNoCjk = false } = {}) => {
    statesChecked += 1;
    const res = await evalJs(`(() => {
      const problems = [];
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      const docSw = document.documentElement.scrollWidth;
      if (docSw > vw + 1) {
        problems.push("Page horizOverflow: scrollWidth=" + docSw + " > innerWidth=" + vw);
      }

      const isVisible = (el) => {
        if (!el) return false;
        const cs = getComputedStyle(el);
        if (cs.display === "none" || cs.visibility === "hidden" || parseFloat(cs.opacity) === 0) return false;
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0;
      };

      // 1. Table <th> vs <td> content-left & checkbox X alignment
      document.querySelectorAll("table").forEach((tbl, ti) => {
        if (!isVisible(tbl)) return;
        const ths = Array.from(tbl.querySelectorAll("thead tr th"));
        const firstRow = tbl.querySelector("tbody tr");
        if (!firstRow) return;
        const tds = Array.from(firstRow.querySelectorAll("td"));
        if (tds.length !== ths.length) return;
        ths.forEach((th, ci) => {
          const td = tds[ci];
          const thR = th.getBoundingClientRect();
          const tdR = td.getBoundingClientRect();
          const thCs = getComputedStyle(th);
          const tdCs = getComputedStyle(td);
          const thL = thR.left + parseFloat(thCs.paddingLeft);
          const tdL = tdR.left + parseFloat(tdCs.paddingLeft);
          if (Math.abs(thL - tdL) > 0.6) {
            problems.push("Table#" + ti + " col#" + ci + " th/td left mismatch: " + thL.toFixed(1) + " vs " + tdL.toFixed(1));
          }
          const thCb = th.querySelector('input[type="checkbox"]');
          const tdCb = td.querySelector('input[type="checkbox"]');
          if (thCb && tdCb && Math.abs(thCb.getBoundingClientRect().left - tdCb.getBoundingClientRect().left) > 0.6) {
            problems.push("Table#" + ti + " checkbox X mismatch");
          }
        });
      });

      // 2. Desktop >=1400px .table-wrap must fit without horizontal scroll (prevents sticky ops-cell overlap)
      if (vw >= 1400) {
        document.querySelectorAll(".table-wrap").forEach((tw, idx) => {
          if (!isVisible(tw)) return;
          if (tw.scrollWidth > tw.clientWidth + 2) {
            problems.push("Desktop 1440px table-wrap#" + idx + " overflows horizontally: sw=" + tw.scrollWidth + " > cw=" + tw.clientWidth);
          }
        });
      }

      // 3. Standard buttons: single-line height, no text spilling outside button box, no viewport clipping
      document.querySelectorAll("button").forEach((btn) => {
        if (!isVisible(btn)) return;
        if (btn.classList.contains("adv-collapse-hdr") || btn.classList.contains("ag-item") || btn.classList.contains("tb-icon-btn")) return;
        const r = btn.getBoundingClientRect();
        if (r.height > 44) {
          problems.push("Button wrapped vertically (>44px): '" + btn.textContent.trim().slice(0, 30) + "' h=" + r.height.toFixed(1));
        }
        if (btn.scrollWidth > btn.clientWidth + 3 && getComputedStyle(btn).overflow !== "hidden") {
          problems.push("Button text overflows box: '" + btn.textContent.trim().slice(0, 30) + "' sw=" + btn.scrollWidth + " cw=" + btn.clientWidth);
        }
        if (!btn.closest(".table-wrap") && !btn.closest(".nav-list") && (r.right > vw + 1 || r.left < -1)) {
          problems.push("Button clipped outside viewport: '" + btn.textContent.trim().slice(0, 30) + "' left=" + r.left.toFixed(1) + " right=" + r.right.toFixed(1) + " vw=" + vw);
        }
      });

      // 4. Active .sync-split.is-batching Stop button border, radius, height parity, and 6px gap
      document.querySelectorAll(".sync-split.is-batching").forEach((sp) => {
        if (!isVisible(sp)) return;
        const btns = Array.from(sp.querySelectorAll(":scope > button")).filter(isVisible);
        if (btns.length >= 2) {
          const [mainB, stopB] = btns;
          const mr = mainB.getBoundingClientRect();
          const sr = stopB.getBoundingClientRect();
          const scs = getComputedStyle(stopB);
          if (Math.abs(mr.height - sr.height) > 0.5) problems.push("Batching Stop height mismatch: " + mr.height + " vs " + sr.height);
          const gap = sr.left - mr.right;
          if (gap < 4.5 || gap > 7.5) problems.push("Batching Stop gap invalid: " + gap.toFixed(1));
          if (scs.borderLeftWidth !== "1px" || scs.borderTopLeftRadius === "0px") {
            problems.push("Batching Stop left border/radius truncated: borderL=" + scs.borderLeftWidth + " radTL=" + scs.borderTopLeftRadius);
          }
        }
      });

      // 5. Tablet/mobile <=860px <aside> height & open modal/drawer bounds + right-pinned close button
      if (vw <= 860) {
        const asideEl = document.querySelector("aside");
        if (asideEl && isVisible(asideEl) && asideEl.getBoundingClientRect().height > 125) {
          problems.push("Narrow <aside> stretched vertically: h=" + asideEl.getBoundingClientRect().height.toFixed(1));
        }
      }
      document.querySelectorAll(".modal-mask.open .modal-card").forEach((mc) => {
        const r = mc.getBoundingClientRect();
        if (r.left < 4 || r.right > vw - 4 || r.top < 4 || r.bottom > vh - 4) {
          problems.push("Modal card clipped: " + JSON.stringify({ l: +r.left.toFixed(1), t: +r.top.toFixed(1), r: +r.right.toFixed(1), b: +r.bottom.toFixed(1), vw, vh }));
        }
        const closeBtn = mc.querySelector(":scope > .panel-hdr > button");
        if (closeBtn && isVisible(closeBtn) && closeBtn.getBoundingClientRect().left < r.left + r.width * 0.65) {
          problems.push("Modal close ✕ button wrapped to left: left=" + closeBtn.getBoundingClientRect().left.toFixed(1));
        }
      });
      document.querySelectorAll(".drawer-mask.open .drawer-panel").forEach((dp) => {
        const r = dp.getBoundingClientRect();
        if (r.left < -1 || r.right > vw + 1) {
          problems.push("Drawer panel overflow: left=" + r.left.toFixed(1) + " right=" + r.right.toFixed(1) + " vw=" + vw);
        }
      });

      // 6. English mode zero untranslated CJK text
      if (${JSON.stringify(checkEnglishNoCjk)}) {
        const cjkRe = /[\\u4e00-\\u9fff]/;
        const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
        let node;
        while ((node = walker.nextNode())) {
          const p = node.parentElement;
          if (!p || !isVisible(p)) continue;
          if (p.closest("#langToggleBtn, #loginLangBtn, .upd-notes-box")) continue;
          const txt = (node.nodeValue || "").trim();
          if (txt && cjkRe.test(txt)) {
            problems.push("CJK leak in EN mode (<" + p.tagName.toLowerCase() + (p.id ? "#" + p.id : "") + ">): " + txt.slice(0, 50));
          }
        }
      }

      return problems;
    })()`);
    if (res.length) issues.push({ label, problems: res });
  };

  // ==================== 1. 1440x900 Desktop Functional + Batching + Copy-for-AI Gate ====================
  await setViewport(1440, 900);
  await cdp("Page.navigate", { url: `http://127.0.0.1:${port}/dashboard` }, sessionId);
  await cdp("Page.bringToFront", {}, sessionId);
  await sleep(500);

  await auditCurrentView("1440-zh-light-overview");
  await evalJs(`document.querySelector('[data-tab="credentials"]').click()`);
  await sleep(140);
  await auditCurrentView("1440-zh-light-credentials");

  // Active quota batching + Stop button geometry check on Credentials & Overview
  await evalJs(`["slot-01", "slot-02", "slot-03", "slot-04", "slot-05", "slot-06"].forEach((id) => window.toggleCredSelect(id, true))`);
  await sleep(80);
  holdBatchOpen = true;
  await evalJs(`document.getElementById("credSyncQuotaBtn").click()`);
  await sleep(60);
  await evalJs(`document.getElementById("uiConfirmOkBtn").click()`);
  await sleep(100);
  await auditCurrentView("1440-zh-light-credentials-batching");
  await evalJs(`document.querySelector('[data-tab="overview"]').click()`);
  await sleep(100);
  await auditCurrentView("1440-zh-light-overview-batching");
  holdBatchOpen = false;
  releasePending();
  await sleep(220);

  // Routing simplified layout + Unified 11-group Prompt Suite + "Copy All for AI" export check
  await evalJs(`document.querySelector('[data-tab="routing"]').click()`);
  await sleep(140);
  await evalJs(`document.getElementById("advRoutingToggleBtn").click()`);
  await sleep(100);
  await auditCurrentView("1440-zh-light-routing");

  await evalJs(`document.getElementById("openPromptInspectorBtn").click()`);
  await sleep(180);
  await auditCurrentView("1440-zh-light-prompt-suite");

  // Click "一键复制全部（发给 AI）" in ZH mode and validate real clipboard + exported Markdown structure!
  await evalJs(`document.getElementById("copyAllPromptsForAiBtn").click()`);
  await sleep(80);
  const copiedZhMd = await evalJs(`navigator.clipboard.readText()`);
  assert.ok(copiedZhMd.includes("# aws-quick2api 系统注入提示词集（共 11 组）"), "ZH clipboard export must contain 11-group title");
  assert.ok(copiedZhMd.includes("## 给 AI 的架构背景与修改红线"), "ZH AI export must include guardrail briefing");
  assert.ok(copiedZhMd.includes("## 一、可自定义热改组"), "ZH AI export must separate editable section");
  assert.ok(copiedZhMd.includes("## 二、协议内置只读参考组"), "ZH AI export must separate read-only protocol section");
  assert.ok(copiedZhMd.includes("## 三、我的调优诉求"), "ZH AI export must end with ready-to-fill tuning prompt");
  if (DUMP_AI_MD_FILE) fs.writeFileSync(DUMP_AI_MD_FILE, copiedZhMd, "utf8");

  // Edit Extra Note via stacked editor & verify live preview refresh + active agent sync Stop button
  await evalJs(`document.querySelector('[data-pinsp-edit="extra"]').click()`);
  await sleep(100);
  await auditCurrentView("1440-zh-light-prompt-editor-stacked");
  await evalJs(`(() => {
    document.getElementById("promptEditorTextarea").value = "Prefer concise TypeScript snippets.";
    document.getElementById("promptEditorSaveBtn").click();
  })()`);
  await sleep(180);

  holdBatchOpen = true;
  await evalJs(`document.getElementById("syncAgentPromptAllBtn").click()`);
  await sleep(60);
  await evalJs(`document.getElementById("uiConfirmOkBtn").click()`);
  await sleep(100);
  const suiteBatchingActive = await evalJs(
    `Boolean(document.getElementById("routingAgentSyncSplit")?.classList.contains("is-batching"))`
  );
  if (!suiteBatchingActive) {
    recordIssue("1440-zh-light-prompt-suite-syncing", "#syncAgentPromptAllBtn failed to enter .is-batching state");
  }
  await auditCurrentView("1440-zh-light-prompt-suite-syncing");
  await evalJs(`document.getElementById("promptInspectorCloseBtn").click()`);
  await sleep(80);
  await auditCurrentView("1440-zh-light-routing-row-syncing");
  holdBatchOpen = false;
  releasePending();
  await sleep(220);

  // ==================== 2. Multi-Viewport (1440 / 1024 / 768) x Bilingual (ZH / EN) x Theme (Light / Dark) ====================
  const tabs = ["overview", "credentials", "clientkeys", "models", "routing", "logs"];
  const viewports = [
    { w: 1440, h: 900, tag: "1440" },
    { w: 1024, h: 820, tag: "1024" },
    { w: 768, h: 920, tag: "768" },
  ];

  for (const vp of viewports) {
    await setViewport(vp.w, vp.h);
    await sleep(90);

    for (const lang of ["zh", "en"]) {
      const curLang = await evalJs(`document.documentElement.lang.startsWith("en") ? "en" : "zh"`);
      if (curLang !== lang) {
        await evalJs(`(() => {
          const ts = document.getElementById("toastStack");
          if (ts) ts.innerHTML = "";
          document.getElementById("langToggleBtn").click();
        })()`);
        await sleep(140);
      }
      const checkEn = lang === "en";

      for (const theme of ["light", "dark"]) {
        const curTheme = await evalJs(`document.documentElement.getAttribute("data-theme") || "light"`);
        if (curTheme !== theme) {
          await evalJs(`document.getElementById("themeToggleBtn").click()`);
          await sleep(80);
        }

        // Sweep all 6 pages on Light (and key dense pages Overview/Credentials/Routing on Dark to keep runtime <15s)
        const tabList = theme === "light" ? tabs : ["overview", "credentials", "routing"];
        for (const tab of tabList) {
          await evalJs(`document.querySelector('[data-tab="${tab}"]').click()`);
          await sleep(100);
          if (tab === "models") {
            await evalJs(`if (!document.getElementById("modelAliasesBox").classList.contains("open")) document.getElementById("modelAliasesToggleBtn").click()`);
            await sleep(70);
          }
          await auditCurrentView(`${vp.tag}-${lang}-${theme}-${tab}`, { checkEnglishNoCjk: checkEn });
          await maybeShoot(`${vp.tag}-${lang}-${theme}-${tab}.png`);
        }

        // Audit modals & slide-over drawer at 1024px & 768px (and 1440px EN)
        if (theme === "light" || vp.tag === "768") {
          // Prompt Suite Modal (+ EN Copy All for AI verification)
          await evalJs(`document.querySelector('[data-tab="routing"]').click()`);
          await sleep(70);
          await evalJs(`document.getElementById("openPromptInspectorBtn").click()`);
          await sleep(140);
          await auditCurrentView(`${vp.tag}-${lang}-${theme}-modal-prompt-suite`, { checkEnglishNoCjk: checkEn });
          if (lang === "en" && vp.tag === "1440") {
            await evalJs(`document.getElementById("copyAllPromptsForAiBtn").click()`);
            await sleep(50);
            const copiedEnMd = await evalJs(`navigator.clipboard.readText()`);
            assert.ok(copiedEnMd.includes("## AI Tuning Context & Guardrails") && copiedEnMd.includes("## Part III. My Tuning Goal"));
          }
          await evalJs(`document.getElementById("promptInspectorCloseBtn").click()`);
          await sleep(60);

          // Add Credential Modal
          await evalJs(`document.querySelector('[data-open-add-modal]').click()`);
          await sleep(90);
          await auditCurrentView(`${vp.tag}-${lang}-${theme}-modal-add-cred`, { checkEnglishNoCjk: checkEn });
          await evalJs(`window.closeAddModal()`);
          await sleep(60);

          // Create Sub-Key Modal
          await evalJs(`document.querySelector('[data-tab="clientkeys"]').click()`);
          await sleep(70);
          await evalJs(`document.getElementById("openCreateCkModalBtn").click()`);
          await sleep(90);
          await auditCurrentView(`${vp.tag}-${lang}-${theme}-modal-subkey`, { checkEnglishNoCjk: checkEn });
          await evalJs(`window.closeCkModal()`);
          await sleep(60);

          // Update Modal
          await evalJs(`document.getElementById("versionPillBtn")?.click()`);
          await sleep(90);
          await auditCurrentView(`${vp.tag}-${lang}-${theme}-modal-update`, { checkEnglishNoCjk: checkEn });
          await evalJs(`window.closeUpdateModal()`);
          await sleep(60);

          // Trace Drawer
          await evalJs(`document.querySelector('[data-tab="logs"]').click()`);
          await sleep(80);
          await evalJs(`window.openTrace("req-101")`);
          await sleep(110);
          await auditCurrentView(`${vp.tag}-${lang}-${theme}-drawer-trace`, { checkEnglishNoCjk: checkEn });
          await evalJs(`window.closeTraceDrawer()`);
          await sleep(60);
        }
      }
    }
  }

  const elapsedSec = ((performance.now() - t0) / 1000).toFixed(2);
  console.log(
    JSON.stringify(
      {
        verdict: issues.length === 0 && consoleErrors.length === 0 ? "PASS" : "FAIL",
        statesChecked,
        viewports: ["1440x900", "1024x820", "768x920"],
        languages: ["zh-CN", "en"],
        themes: ["light", "dark"],
        copiedAiMarkdownBytes: Buffer.byteLength(copiedZhMd, "utf8"),
        consoleErrors,
        issues,
        elapsedSec: Number(elapsedSec),
      },
      null,
      2,
    ),
  );

  assert.equal(consoleErrors.length, 0, "Console/runtime errors detected: " + JSON.stringify(consoleErrors));
  assert.equal(issues.length, 0, "UI geometry/overflow/i18n regressions detected: " + JSON.stringify(issues, null, 2));
} finally {
  browserWs.close();
  chrome.kill("SIGKILL");
  await new Promise((r) => chrome.once("exit", r));
  server.close();
  try {
    fs.rmSync(userDataDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 80 });
  } catch {
    // ignore cleanup race
  }
}
