import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { resolveGatewayPythonBin } from "./gateway-python.js";
import type { ClientKind } from "./client-detect.js";

/**
 * Headless bridge to the vendored `ai-dialog-manager` (mirrors the existing
 * `gateway-python.ts` child-process pattern: short-lived spawn, JSON over
 * stdin/stdout, hard timeout, kill-tree on Windows).
 *
 * Purpose: a client session that was rejected by upstream's stochastic content
 * check can be trimmed — the triggering messages are removed from ZCode's own
 * sqlite and (optionally) a fresh user message appended — so a *new* turn starts
 * with clean context. This does not rewrite the rejected text and cannot make
 * blocked content pass: the same text sent again is checked again.
 */
const HERE = path.dirname(fileURLToPath(import.meta.url));

/**
 * Resolve the bridge from either layout: source (`src/core/`) or compiled
 * (`dist/src/core/`). Walk up until the vendored script is found rather than
 * hard-coding `..` segments — the compiled tree adds one level.
 */
const BRIDGE = (() => {
  const rel = path.join("vendor", "ai-dialog-manager", "gw_bridge.py");
  let dir = HERE;
  for (let i = 0; i < 6; i += 1) {
    const candidate = path.join(dir, rel);
    try {
      if (fs.existsSync(candidate)) return candidate;
    } catch { /* keep walking */ }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return path.resolve(HERE, "../../../", rel);
})();
const DEFAULT_TIMEOUT_MS = 20_000;
const MAX_STDERR_CHARS = 2_000;

export interface SessionMessage {
  seq: number;
  role: string;
  preview: string;
  sha256: string;
  /** True when the message carries at least one tool block (a completed tool loop). */
  has_tool?: boolean;
}

export interface InspectResult {
  ok: boolean;
  session_id?: string;
  messages?: SessionMessage[];
  total?: number;
  truncated?: boolean;
  running?: boolean;
  purging?: boolean;
  error?: string;
  message?: string;
}

export interface TrimResult {
  ok: boolean;
  session_id?: string;
  deleted?: number[];
  appended?: boolean;
  backup?: string;
  changed?: boolean;
  running?: boolean;
  missing?: number[];
  error?: string;
  message?: string;
  dry_run?: boolean;
}

export function isSessionHygieneEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const v = (env.ZCODE_SESSION_HYGIENE_ENABLED ?? "").trim().toLowerCase();
  return !(v === "false" || v === "0" || v === "off" || v === "no");
}

/** Default ON: only an explicit false/0/off/no switches the automatic trim off. */
export function isAutoTrimEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const v = (env.ZCODE_AUTO_TRIM_ON_FILTER ?? "").trim().toLowerCase();
  return !(v === "false" || v === "0" || v === "off" || v === "no");
}

export function resolveSessionHygieneTimeoutMs(env: NodeJS.ProcessEnv = process.env): number {
  const n = Number.parseInt(env.ZCODE_SESSION_HYGIENE_TIMEOUT_MS ?? "", 10);
  return Number.isFinite(n) && n > 0 ? Math.min(n, 120_000) : DEFAULT_TIMEOUT_MS;
}

/**
 * Derive the ZCode session id from the caller's `x-session-id` header value. Prefixes any non-empty value with
 * `sess_`; it does not decide which client sent the request (the caller gate does that).
 */
export function normalizeZCodeSessionId(raw: string | undefined): string {
  const s = (raw ?? "").trim();
  if (!s) return "";
  return s.startsWith("sess_") ? s : `sess_${s}`;
}

interface RawBridgeResult {
  ok?: boolean;
  error?: string;
  message?: string;
  session_id?: string;
  messages?: SessionMessage[];
  deleted?: number[];
  appended?: boolean;
  backup?: string;
  changed?: boolean;
  dry_run?: boolean;
}

/** Resolve a Python binary that can actually be spawned (gateway process PATH may differ from the shell's). */
let cachedPythonBin = "";
let pythonProbeFailedAt = 0;
function resolvePythonBin(): string {
  if (cachedPythonBin) return cachedPythonBin;
  const candidates = [
    resolveGatewayPythonBin(),
    "python",
    "python3",
    "C:/python/python.exe",
    "C:/Python313/python.exe",
    "C:/Python312/python.exe",
  ];
  // A host without Python must not re-run the synchronous probes on every filtered turn.
  if (pythonProbeFailedAt && Date.now() - pythonProbeFailedAt < 60_000) return candidates[0]!;
  for (const bin of candidates) {
    try {
      const probe = spawnSync(bin, ["-c", "print(1)"], { stdio: "ignore", timeout: 3_000, windowsHide: true });
      if (probe.status === 0) { cachedPythonBin = bin; pythonProbeFailedAt = 0; return bin; }
    } catch { /* try next */ }
  }
  pythonProbeFailedAt = Date.now();
  return candidates[0]!;
}

async function callBridge<T extends RawBridgeResult>(
  req: Record<string, unknown>,
  timeoutMs = resolveSessionHygieneTimeoutMs(),
): Promise<T> {
  return new Promise<T>((resolve) => {
    const child = spawn(resolvePythonBin(), ["-X", "utf8", BRIDGE], {
      cwd: path.dirname(BRIDGE),
      // PYTHONDONTWRITEBYTECODE keeps the vendored tree free of generated __pycache__ files.
      env: { ...process.env, PYTHONIOENCODING: "utf-8", PYTHONUTF8: "1", PYTHONDONTWRITEBYTECODE: "1" },
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    let stdout = "";
    let stderr = "";
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { spawn("taskkill", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true }); } catch { /* best effort */ }
      try { child.kill(); } catch { /* already gone */ }
      resolve({ ok: false, error: "timeout" } as T);
    }, timeoutMs);
    const done = (value: T): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (c: string) => { stdout += c; });
    child.stderr.on("data", (c: string) => { stderr += c.slice(0, MAX_STDERR_CHARS); });
    child.on("error", (err) => done({ ok: false, error: "spawn_failed", message: String(err).slice(0, 200) } as T));
    child.on("close", () => {
      if (settled) return;
      if (!stdout.trim()) {
        done({ ok: false, error: "empty_output", message: stderr.slice(0, 300) } as T);
        return;
      }
      try {
        done(JSON.parse(stdout) as T);
      } catch {
        done({ ok: false, error: "bad_json", message: stdout.slice(0, 300) } as T);
      }
    });
    child.stdin.end(JSON.stringify(req));
  });
}

export async function inspectZCodeSession(
  sessionId: string,
  timeoutMs?: number,
  tail?: number,
): Promise<InspectResult> {
  const sid = normalizeZCodeSessionId(sessionId);
  if (!sid || !isSessionHygieneEnabled()) return { ok: false, error: "disabled_or_empty", session_id: sid };
  const req: Record<string, unknown> = { cmd: "inspect", session_id: sid };
  if (typeof tail === "number" && Number.isInteger(tail) && tail > 0) req.tail = tail;
  return callBridge<InspectResult>(req, timeoutMs);
}

export interface TrimOptions {
  sessionId: string;
  seqs: number[];
  expect?: Record<string, string>;
  append?: string;
  dryRun?: boolean;
  /**
   * The bridge refuses real deletes on a session whose ZCode process is alive. A client that is
   * waiting on this gateway for a reply always has such a session, so the automatic path must
   * opt in explicitly; manual callers keep the safe default.
   */
  allowRunning?: boolean;
  timeoutMs?: number;
}

export async function trimZCodeSession(opts: TrimOptions): Promise<TrimResult> {
  const sid = normalizeZCodeSessionId(opts.sessionId);
  if (!sid || !isSessionHygieneEnabled()) return { ok: false, error: "disabled_or_empty", session_id: sid };
  if (!opts.seqs.length) return { ok: false, error: "no_seqs", session_id: sid };
  return callBridge<TrimResult>({
    cmd: "trim",
    session_id: sid,
    seqs: opts.seqs,
    expect: opts.expect ?? {},
    append: opts.append ?? "",
    dry_run: Boolean(opts.dryRun),
    allow_running: opts.allowRunning === true,
  }, opts.timeoutMs);
}

export interface AutoTrimResult {
  attempted: boolean;
  ok: boolean;
  deleted?: number[];
  error?: string;
  /** Set when the trim was skipped silently (feature off, or no local ZCode/Python/session to clean). */
  skipped?: string;
}

/** Errors that only mean "there is no local ZCode session to clean" (other client, Docker, no Python, no DB). */
const AUTO_TRIM_UNAVAILABLE = new Set([
  "session_not_found",
  "spawn_failed",
  "empty_output",
  "adm_import_failed",
  "disabled_or_empty",
]);

function isTrimEnvironmentUnavailable(r: { error?: string; message?: string }): boolean {
  if (r.error && AUTO_TRIM_UNAVAILABLE.has(r.error)) return true;
  return r.error === "sqlite_error" && /unable to open|no such table|no such column/i.test(r.message ?? "");
}

/**
 * Default-on hook (routing-panel switch, seeded by ZCODE_AUTO_TRIM_ON_FILTER) used when a turn was rejected by upstream's content check on every account.
 *
 * Removes the last user message (the triggering turn) plus its following assistant reply, if any,
 * from the caller's own ZCode session so the next message starts with clean context. The text is
 * NEVER rewritten and this cannot make blocked content pass a safety check — the same words sent
 * again are checked again. A lightweight sidecar keeps the removed rows recoverable.
 *
 * The gateway passes `clientKind`; any value other than `zcode` is refused here (second line of defence, the main
 * gate is `evaluateTrimGate` in turn-failover.ts). Omitting it keeps the legacy behaviour for direct callers.
 */
export async function autoTrimFilteredSession(
  sessionId: string | undefined,
  opts: { timeoutMs?: number; enabled?: boolean; clientKind?: ClientKind } = {},
): Promise<AutoTrimResult> {
  const enabled = opts.enabled ?? isAutoTrimEnabled();
  if (!enabled || !isSessionHygieneEnabled()) return { attempted: false, ok: true, skipped: "disabled" };
  // Never touch a session on behalf of a client that is not ZCode (no Python spawn, no sqlite access).
  if (opts.clientKind !== undefined && opts.clientKind !== "zcode") {
    return { attempted: false, ok: true, skipped: "not_zcode_client" };
  }
  const sid = normalizeZCodeSessionId(sessionId ?? "");
  if (!sid) return { attempted: false, ok: true, skipped: "no_session_id" };
  try {
    const ins = await inspectZCodeSession(sid, opts.timeoutMs);
    if (!ins.ok || !ins.messages?.length) {
      // Not a ZCode client / no local ZCode / no Python: nothing to clean, so stay silent instead of
      // telling the user a cleanup failed when it was never possible.
      if (!ins.ok && isTrimEnvironmentUnavailable(ins)) {
        return { attempted: false, ok: true, skipped: ins.error };
      }
      return { attempted: true, ok: false, error: ins.error ?? "inspect_failed" };
    }
    const msgs = ins.messages;
    let lastUserIdx = -1;
    for (let i = msgs.length - 1; i >= 0; i -= 1) {
      if (msgs[i]!.role === "user") { lastUserIdx = i; break; }
    }
    if (lastUserIdx < 0) return { attempted: true, ok: false, error: "no_user_message" };
    const seqs: number[] = [msgs[lastUserIdx]!.seq];
    const next = msgs[lastUserIdx + 1];
    // A reply that already ran tools holds a whole tool loop; deleting it would silently drop that
    // work, so leave the session untouched and let the caller surface the original error.
    if (next && next.role === "assistant" && next.has_tool === true) {
      return { attempted: true, ok: false, error: "tool_loop_protected" };
    }
    if (next && next.role === "assistant") seqs.push(next.seq);
    const expect: Record<string, string> = {};
    for (const m of msgs) if (seqs.includes(m.seq)) expect[String(m.seq)] = m.sha256;
    const r = await trimZCodeSession({
      sessionId: sid, seqs, expect, dryRun: false, allowRunning: true, timeoutMs: opts.timeoutMs,
    });
    return { attempted: true, ok: r.ok, deleted: r.deleted, error: r.error };
  } catch (err) {
    return { attempted: true, ok: false, error: String(err).slice(0, 200) };
  }
}
