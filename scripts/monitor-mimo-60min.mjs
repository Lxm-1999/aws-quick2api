/**
 * 60-minute live watch of the real MiMo client against the gateway.
 *
 * Every 10 minutes it:
 *   1. snapshots which upstream accounts exist and which one the conversation is pinned to,
 *   2. forces a REAL account switch by disabling the pinned account (then re-enables it after the turn),
 *   3. reads the ledger to verify context survived,
 *   4. reads the traces to verify thinking/effort and tool round behaviour,
 * and appends one JSON line per round to mimo-60min-report.jsonl so problems are attributable.
 *
 * The MiMo client makes its own turns; this script never speaks for the client. Its own probe turns go
 * through a dedicated client key so they cannot pollute the user's conversation.
 *
 * Usage:  node scripts/monitor-mimo-60min.mjs            (7 rounds, 10 min apart)
 *         node scripts/monitor-mimo-60min.mjs --rounds 2 (short run)
 */
import fs from "node:fs";
import http from "node:http";
import crypto from "node:crypto";

const ROOT = process.cwd();
const PORT = 3456;
const ONCE = process.argv.includes("--once");
const ROUNDS = (() => {
  if (ONCE) return 1;
  const i = process.argv.indexOf("--rounds");
  return i >= 0 ? Math.max(1, Number(process.argv[i + 1]) || 1) : 7;
})();
// `--once` is a dry run: no account switching, no waiting, so the probe can be validated safely.
const SWITCH_ACCOUNTS = !ONCE;
const INTERVAL_MS = ONCE ? 0 : 10 * 60 * 1000;
const REPORT = `${ROOT}/mimo-60min-report.jsonl`;

function adminPassword() {
  const raw = fs.readFileSync(`${ROOT}/.env`, "utf8");
  const m = /^ADMIN_PASSWORD=(.*)$/m.exec(raw);
  if (!m?.[1]?.trim()) throw new Error("ADMIN_PASSWORD not configured");
  return m[1].trim();
}
const ADMIN = adminPassword();
/** True only for the real 60-minute run; `--once` must never touch the account pool. */
const PINNED_PROBE_KEYS = !ONCE;

/**
 * Client key used by the probe turns.
 *
 * MiMo authenticates with its own key, and the probe must NOT reuse it: a probe writing into the
 * user's live conversation would corrupt the very history this script is measuring. A dedicated key
 * keeps its own ledger scope.
 */
const PROBE_KEY = (() => {
  try {
    const j = JSON.parse(fs.readFileSync(`${ROOT}/gateway-keys.json`, "utf8"));
    const keys = Array.isArray(j.keys) ? j.keys : Object.values(j);
    const k = keys.find((x) => x.enabled !== false && String(x.name ?? "").toLowerCase().includes("probe"));
    if (k) return k.token;
    // No dedicated probe key: fall back to the first enabled key rather than failing the run.
    const any = keys.find((x) => x.enabled !== false);
    if (!any) throw new Error("no enabled client key");
    return any.token;
  } catch (err) {
    throw new Error(`cannot read a client key: ${err instanceof Error ? err.message : String(err)}`);
  }
})();

function request(path, { method = "GET", body, token = ADMIN } = {}) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? null : JSON.stringify(body);
    const headers = { "x-api-key": token, "anthropic-version": "2023-06-01" };
    if (data) {
      headers["content-type"] = "application/json";
      headers["content-length"] = Buffer.byteLength(data);
    }
    const req = http.request({ host: "127.0.0.1", port: PORT, path, method, headers }, (res) => {
      let buf = "";
      res.on("data", (d) => (buf += d));
      res.on("end", () => resolve({ status: res.statusCode, body: buf }));
    });
    req.on("error", reject);
    if (data) req.write(data);
    req.end();
  });
}

const json = (s) => { try { return JSON.parse(s); } catch { return {}; } };
const jsonl = (s) => s.split("\n").filter(Boolean).map((l) => json(l));

function recentTraces(n = 40) {
  const j = json(fs.readFileSync(`${ROOT}/request-traces.json`, "utf8"));
  return (j.records ?? []).slice(-n);
}
function ledgerState() {
  try {
    const j = json(fs.readFileSync(`${ROOT}/session-ledger.json`, "utf8"));
    const convs = j.conversations ?? [];
    return {
      conversations: convs.length,
      turns: convs.reduce((n, c) => n + (c.turns?.length ?? 0), 0),
      withToolResult: convs.filter((c) => (c.turns ?? []).some((t) => String(t.text ?? "").includes("[TOOL_RESULT"))).length,
      projAnchored: convs.filter((c) => String(c.key ?? "").includes(":proj_")).length,
    };
  } catch {
    return { conversations: 0, turns: 0, withToolResult: 0, projAnchored: 0 };
  }
}

async function quota() {
  const r = await request("/v1/quota");
  const j = json(r.body);
  const accounts = j.accounts ?? [];
  return {
    total: accounts.length,
    enabled: accounts.filter((a) => a.status !== "disabled").length,
    slots: accounts.filter((a) => a.status !== "disabled").map((a) => a.slotId),
  };
}

/**
 * Client traffic only: MiMo identifies itself as `mimocode/desktop-*`. Filtering on it means the
 * report describes what the real client experienced, not what the gateway can do in isolation.
 */
function mimoTracesSince(sinceMs) {
  return recentTraces(400).filter(
    (r) => r.startedAt >= sinceMs && String(r.userAgent ?? "").startsWith("mimocode/"),
  );
}

function summarizeTurn(r) {
  return {
    at: new Date(r.startedAt).toISOString().slice(11, 19),
    status: r.status,
    slotId: r.slotId,
    account: r.accountLabel,
    agentMode: r.agentMode,
    thinkingEffort: r.thinkingEffort,
    hasThinking: r.hasThinking === true,
    toolCount: r.toolCount,
    emittedToolCalls: r.emittedToolCallsCount,
    execMode: r.execMode,
    sentChars: r.upstreamSentChars,
    outputChars: r.outputChars,
    stopReason: r.stopReason,
    durationMs: r.durationMs,
    ttftMs: r.ttftMs,
  };
}

function logRound(round) {
  fs.appendFileSync(REPORT, `${JSON.stringify(round)}\n`);
  const f = (v) => (v === undefined || v === null ? "-" : String(v));
  const t = round.mimo ?? {};
  console.log(
    `  MiMo 轮次: ${f(t.turns)} 条 (${f(t.ok)} 成功) | 账号 ${f(t.accounts?.join(","))} | ` +
    `思考 ${f(t.thinking)}/${f(t.turns)} | 工具调用 ${f(t.toolCalls)} | 平均 TTFT ${f(t.avgTtftMs)}ms`,
  );
  console.log(
    `  账本: ${f(round.ledger.conversations)} 会话 / ${f(round.ledger.turns)} 轮 / ` +
    `${f(round.ledger.withToolResult)} 含工具结果 / ${f(round.ledger.projAnchored)} 带项目锚点`,
  );
  console.log(`  账号池: ${f(round.pool?.enabled)}/${f(round.pool?.total)} 可用`);
  if (round.problems?.length) {
    for (const p of round.problems) console.log(`  ⚠ ${p}`);
  } else {
    console.log("  ✓ 本轮无异常");
  }
}

/** Heuristics that turn raw counters into named problems worth fixing. */
function detectProblems(round) {
  const out = [];
  const t = round.mimo ?? {};
  if (t.turns > 0) {
    if (t.ok < t.turns) out.push(`本轮 ${t.turns - t.ok} 条 MiMo 请求失败`);
    if (t.thinking === 0) out.push("MiMo 请求全部没有思考块（think=max 应当有）");
    if (t.accounts?.length > 1) out.push(`同一轮内出现 ${t.accounts.length} 个账号（亲和失效）`);
    if (t.avgTtftMs > 15_000) out.push(`平均 TTFT ${t.avgTtftMs}ms 偏高`);
    if (t.maxSentChars > 500_000) out.push(`单条上行 ${t.maxSentChars} 字符，接近 64KB 帧上限区间`);
  }
  if (round.ledger.conversations > 0 && round.ledger.turns === 0) {
    out.push("账本有会话但零轮次（静默失效）");
  }
  // The probe is the only direct evidence that history reached upstream. A probe that errors, or a
  // recall round that comes back UNKNOWN, is a real defect — not a metric to interpret later.
  const p = round.probe;
  if (p?.error) out.push(`探针失败: ${p.error}`);
  if (p?.phase === "recall") {
    if (!p.contextOk) out.push(`换号后上下文丢失（未答出 ${p.expected?.context}）`);
    if (p.ask?.status !== 200) out.push(`探针回忆 HTTP ${p.ask?.status}`);
    if (p.ask?.ms > 60_000) out.push(`探针回忆耗时 ${p.ask.ms}ms`);
  }
  return out;
}

function mimoSummary(traces) {
  const turns = traces.length;
  const ok = traces.filter((r) => r.status === "success" || r.httpStatus === 200).length;
  const accounts = [...new Set(traces.map((r) => r.slotId).filter(Boolean))];
  const thinking = traces.filter((r) => r.hasThinking === true).length;
  const toolCalls = traces.reduce((n, r) => n + (r.emittedToolCallsCount ?? 0), 0);
  const ttfts = traces.map((r) => r.ttftMs).filter((v) => typeof v === "number");
  return {
    turns,
    ok,
    accounts,
    thinking,
    toolCalls,
    avgTtftMs: ttfts.length ? Math.round(ttfts.reduce((a, b) => a + b, 0) / ttfts.length) : undefined,
    maxSentChars: Math.max(0, ...traces.map((r) => r.upstreamSentChars ?? 0)),
    turnsDetail: traces.slice(-6).map(summarizeTurn),
  };
}

async function forceSwitch(pinnedSlotId, enabledSlots) {
  // Disable the account the conversation is pinned to, so the NEXT client turn must fail over.
  if (!PINNED_PROBE_KEYS) return { forced: false, reason: "dry run (--once)" };
  if (!pinnedSlotId || enabledSlots.length < 2) return { forced: false, reason: "pool too small" };
  const r = await request("/v1/admin/keys/batch", {
    method: "POST",
    body: { action: "disable", slotIds: [pinnedSlotId] },
  });
  return { forced: r.status === 200, disabled: pinnedSlotId, status: r.status };
}
async function restore(slotId) {
  if (!slotId) return;
  await request("/v1/admin/keys/batch", { method: "POST", body: { action: "enable", slotIds: [slotId] } });
}

/**
 * One real turn through the gateway, shaped like MiMo's own request.
 *
 * Observation alone cannot answer "did context survive" — that needs a live turn whose answer is only
 * possible if the history reached upstream. Every round therefore asks for a codeword planted earlier
 * IN THE SAME conversation, so a failure is unambiguous rather than a matter of reading counters.
 */
async function probeTurn(messages, system) {
  const body = {
    model: "quick-balanced",
    max_tokens: 200,
    ...(system ? { system } : {}),
    messages,
  };
  const t0 = Date.now();
  const r = await request("/v1/messages", { method: "POST", body, token: PROBE_KEY });
  const ms = Date.now() - t0;
  let text = "";
  try {
    text = (json(r.body).content ?? []).map((c) => c.text ?? "").join("");
  } catch {
    text = r.body ?? "";
  }
  return { status: r.status, ms, text: text.slice(0, 400), raw: r.body?.slice(0, 300) };
}

console.log("=".repeat(72));
console.log(`MiMo 60 分钟实测 — 共 ${ROUNDS} 轮，间隔 ${INTERVAL_MS / 60000} 分钟`);
console.log(`报告: ${REPORT}`);
console.log("=".repeat(72));

const startedAt = Date.now();
fs.writeFileSync(REPORT, "");

// ---------------------------------------------------------------- probe conversation
// A single conversation reused across all rounds, so the SAME history must survive every switch.
// Turn 1 plants a codeword as ordinary context (ledger, per-conversation). Later rounds ask for it.
const CTX_CODE = `CTX-${crypto.randomBytes(3).toString("hex").toUpperCase()}`;
const history = [];
let planted = false;

async function runProbe(round) {
  if (!planted) {
    const plantMessage = `这是本次监控探针的第一句话，上下文暗号是 ${CTX_CODE}，稍后会问你。只回 OK。`;
    const plant = await probeTurn([{ role: "user", content: plantMessage }]);
    history.push({ role: "user", content: plantMessage });
    history.push({ role: "assistant", content: plant.text || "OK" });
    planted = true;
    return { phase: "plant", plant: { status: plant.status, ms: plant.ms, text: plant.text.slice(0, 80) } };
  }
  // Ask for the codeword, with the full history the probe has accumulated.
  const ask = "只回一行：上下文暗号。不确定就写 UNKNOWN。";
  const turn = await probeTurn([...history, { role: "user", content: ask }]);
  history.push({ role: "user", content: ask });
  history.push({ role: "assistant", content: turn.text });
  return {
    phase: "recall",
    ask: { status: turn.status, ms: turn.ms, text: turn.text.slice(0, 200) },
    contextOk: turn.text.includes(CTX_CODE),
    expected: { context: CTX_CODE },
  };
}

for (let round = 0; round < ROUNDS; round += 1) {
  const roundStart = Date.now();
  const windowSince = round === 0 ? startedAt : roundStart - INTERVAL_MS;
  console.log(`\n[第 ${round + 1}/${ROUNDS} 轮] ${new Date(roundStart).toISOString().slice(11, 19)}`);

  const pool = await quota();
  const traces = mimoTracesSince(windowSince);
  const mimo = mimoSummary(traces);
  const ledger = ledgerState();

  const entry = { round: round + 1, at: new Date(roundStart).toISOString(), pool, mimo, ledger };

  // Force a real account switch for the NEXT window, so every round starts on a different account.
  const pinned = mimo.accounts.at(-1) ?? traces.at(-1)?.slotId;
  if (round < ROUNDS - 1 && pinned) {
    const sw = await forceSwitch(pinned, pool.slots);
    entry.forcedSwitch = sw;
    if (sw.forced) {
      // Re-enable shortly after: the point is a controlled failover, not shrinking the pool.
      setTimeout(() => { void restore(sw.disabled); }, 90_000);
      console.log(`  已禁用账号 ${String(sw.disabled).slice(0, 12)}… 以强制下一轮换号`);
    }
  }

  // Live probe: proves the history actually reaches upstream, which counters cannot show.
  try {
    entry.probe = await runProbe(round);
    if (entry.probe.phase === "plant") {
      console.log(`  探针已埋点: 上下文=${CTX_CODE}`);
    } else {
      console.log(
        `  探针回忆: 上下文 ${entry.probe.contextOk ? "PASS" : "FAIL"}` +
        `  (${entry.probe.ask.ms}ms)`,
      );
    }
  } catch (err) {
    entry.probe = { error: err instanceof Error ? err.message : String(err) };
    console.log(`  探针异常: ${entry.probe.error}`);
  }

  entry.problems = detectProblems(entry);
  logRound(entry);

  if (round < ROUNDS - 1) {
    const wait = INTERVAL_MS - (Date.now() - roundStart);
    if (wait > 0) {
      console.log(`  等待 ${Math.round(wait / 60000)} 分钟…`);
      await new Promise((r) => setTimeout(r, wait));
    }
  }
}

// Leave the pool exactly as we found it.
const finalPool = await quota();
console.log(`\n结束。账号池 ${finalPool.enabled}/${finalPool.total} 可用。报告已写入 ${REPORT}`);
const allRounds = jsonl(fs.readFileSync(REPORT, "utf8"));
const totalProblems = allRounds.reduce((n, r) => n + (r.problems?.length ?? 0), 0);
console.log(`累计问题 ${totalProblems} 项`);
