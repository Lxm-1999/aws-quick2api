import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { redactSecrets } from "../utils/hash.js";

/**
 * Native gateway tool that runs one Python snippet on the gateway host and returns its real output.
 *
 * Upstream AWS Quick ships its own *cloud* sandbox `run_python`. That tool executes inside AWS, cannot see
 * the user's machine, and is blocked by `CloudToolGuard` for multi-tenant isolation (a shared cloud
 * workspace would leak one tenant's files into another's turn). This module is the local replacement:
 * the model emits a `<tool_call>` for `run_python`, the gateway runs it here
 * (`src/server.ts` -> `wrapWithGatewayToolLoop`) and feeds the result back for the next round.
 *
 * Same shape as `gateway-powershell.ts` on purpose: same timeout/cap/redaction/kill-tree rules, so the two
 * local executors behave alike. `GATEWAY_PYTHON_ENABLED=false` turns it off.
 */
export const GATEWAY_PYTHON_TOOL_NAME = "run_python";

const DEFAULT_TIMEOUT_MS = 120_000;
const MIN_TIMEOUT_MS = 1_000;
const MAX_OUTPUT_CHARS = 16_000;
const MAX_CODE_CHARS = 200_000;

/**
 * Working directory for one tenant, so two clients never see each other's files.
 *
 * The whole point of blocking the upstream cloud sandbox was multi-tenant isolation: a shared cloud
 * workspace lets one tenant's files leak into another's turn. A single shared `%TEMP%/aq2a-python`
 * would reintroduce exactly that locally. `scope` is the gateway's per-request tenant scope
 * (`<clientKey>:ip_<tag>`), hashed so a key can never escape the directory with `/`, `..` or a drive
 * letter, and truncated to keep the path short on Windows.
 */
function workDir(scope: string): string {
  const tenant = scope
    ? crypto.createHash("sha256").update(scope).digest("hex").slice(0, 16)
    : "anonymous";
  const dir = path.join(os.tmpdir(), "aq2a-python", tenant);
  try {
    fs.mkdirSync(dir, { recursive: true });
  } catch {
    // Fall through: `spawn` reports the real failure with the cwd it was given.
  }
  return dir;
}

export interface PythonResult {
  stdout: string;
  stderr: string;
  exitCode: number | null;
  timedOut: boolean;
  /** Timeout the snippet ran under, so the result reports the real limit instead of a constant. */
  timeoutMs: number;
  /** Directory the snippet ran in (relative writes land here). */
  cwd: string;
}

function parseTimeoutMs(raw: string | undefined): number | undefined {
  const n = Number((raw || "").trim());
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : undefined;
}

/** Effective per-snippet timeout: `GATEWAY_PYTHON_TIMEOUT_MS`, else the 120s default. */
export function resolveGatewayPythonTimeoutMs(env: NodeJS.ProcessEnv = process.env): number {
  return Math.max(MIN_TIMEOUT_MS, parseTimeoutMs(env.GATEWAY_PYTHON_TIMEOUT_MS) ?? DEFAULT_TIMEOUT_MS);
}

/** Interpreter command: `GATEWAY_PYTHON_BIN`, else `python` on Windows and `python3` elsewhere. */
export function resolveGatewayPythonBin(env: NodeJS.ProcessEnv = process.env): string {
  const explicit = (env.GATEWAY_PYTHON_BIN || "").trim();
  if (explicit) return explicit;
  return process.platform === "win32" ? "python" : "python3";
}

const availableCache = new Map<string, boolean>();

/** Whether `bin` can actually be spawned. Cached per path: a missing interpreter is a property of the host. */
export function isGatewayPythonAvailable(bin = resolveGatewayPythonBin()): boolean {
  const cached = availableCache.get(bin);
  if (cached !== undefined) return cached;
  let ok = false;
  try {
    const probe = spawnSync(bin, ["-c", "print(1)"], { stdio: "ignore", timeout: 10_000, windowsHide: true });
    ok = probe.status === 0;
  } catch {
    ok = false;
  }
  availableCache.set(bin, ok);
  return ok;
}

/** Whether the gateway declares and executes local `run_python`. Read per call so tests can flip it. */
export function isGatewayPythonEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const flag = (env.GATEWAY_PYTHON_ENABLED || "").trim().toLowerCase();
  if (flag === "false" || flag === "0" || flag === "off" || flag === "no") return false;
  return isGatewayPythonAvailable(resolveGatewayPythonBin(env));
}

/** The code argument, under any of the names models commonly use for it. */
export function extractPythonCode(args: Record<string, unknown> | undefined): string {
  if (!args || typeof args !== "object") return "";
  for (const key of ["code", "script", "source", "python", "command"]) {
    const v = args[key];
    if (typeof v === "string" && v.trim()) return v;
  }
  return "";
}

/**
 * Run one Python snippet on the gateway host.
 *
 * The snippet is written to a temp file and executed as `python <file>` instead of `python -c <code>`:
 * the Windows command line caps out around 32K characters, and `-c` would also have to survive argv
 * quoting. The file is removed afterwards; the working directory is kept because a snippet that writes
 * `out.csv` is expected to be followed by one that reads it.
 *
 * `scope` is the caller's tenant scope (see `workDir`): files written by one client are invisible to
 * another. It defaults to empty, which maps to a shared "anonymous" directory — only tests and
 * single-tenant callers should rely on that.
 */
export async function runGatewayPython(
  code: string,
  timeoutMs = resolveGatewayPythonTimeoutMs(),
  scope = "",
): Promise<PythonResult> {
  const src = code || "";
  const cwd = workDir(scope);
  const empty: PythonResult = { stdout: "", stderr: "empty code", exitCode: null, timedOut: false, timeoutMs, cwd };
  if (!src.trim()) return empty;
  if (src.length > MAX_CODE_CHARS) {
    return {
      stdout: "",
      stderr: `code exceeds ${MAX_CODE_CHARS} characters`,
      exitCode: null,
      timedOut: false,
      timeoutMs,
      cwd,
    };
  }

  const scriptPath = path.join(cwd, `snippet-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.py`);
  try {
    // A UTF-8 BOM keeps the snippet's own source encoding unambiguous on Windows (cp936 consoles).
    fs.writeFileSync(scriptPath, `\ufeff${src}`, "utf8");
  } catch (err) {
    return {
      stdout: "",
      stderr: redactSecrets(err instanceof Error ? err.message : String(err)),
      exitCode: null,
      timedOut: false,
      timeoutMs,
      cwd,
    };
  }

  const bin = resolveGatewayPythonBin();
  return new Promise<PythonResult>((resolve) => {
    const child: ChildProcess = spawn(bin, ["-X", "utf8", scriptPath], {
      cwd,
      env: { ...process.env, PYTHONIOENCODING: "utf-8", PYTHONUTF8: "1" },
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    let stdout = "";
    let stderr = "";
    let settled = false;
    let timedOut = false;
    const cleanupScript = (): void => {
      fs.promises.rm(scriptPath, { force: true }).catch(() => undefined);
    };
    const killTree = (): void => {
      // `child.kill()` leaves grandchildren alive on Windows and they keep the stdout pipe open.
      try {
        spawn("taskkill", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
      } catch {
        // Best effort: fall through to the direct kill below.
      }
      try { child.kill(); } catch { /* already gone */ }
    };

    const done = (exitCode: number | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      cleanupScript();
      resolve({
        stdout: cap(redactSecrets(stdout)),
        stderr: cap(redactSecrets(stderr)),
        timedOut,
        exitCode,
        timeoutMs,
        cwd,
      });
    };
    const timer = setTimeout(() => {
      timedOut = true;
      killTree();
      done(null);
    }, timeoutMs);

    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => { stdout += chunk; });
    child.stderr?.on("data", (chunk: string) => { stderr += chunk; });
    child.on("error", (err) => {
      stderr += `${stderr ? "\n" : ""}${redactSecrets(err instanceof Error ? err.message : String(err))}`;
      done(null);
    });
    child.on("close", (code) => done(code));
  });
}

function cap(text: string): string {
  if (text.length <= MAX_OUTPUT_CHARS) return text;
  const omitted = text.length - MAX_OUTPUT_CHARS;
  return `${text.slice(0, MAX_OUTPUT_CHARS)}\n…[gateway: ${omitted} chars truncated]`;
}

/** The schema advertised to the model. */
export const GATEWAY_PYTHON_TOOL = {
  name: GATEWAY_PYTHON_TOOL_NAME,
  description:
    "Run one Python 3 snippet on the user's own machine and get its real output. " +
    "Use it for computation, data parsing, file analysis and any scripted local work. " +
    "The snippet runs in a persistent working directory; print what the caller needs to see.",
  inputSchema: {
    type: "object",
    properties: {
      code: {
        type: "string",
        description: "Python 3 source to execute. Use print() for the output the caller should see.",
      },
    },
    required: ["code"],
  },
} as const;

export function isGatewayPythonTool(name: string | undefined): boolean {
  return (name || "").trim() === GATEWAY_PYTHON_TOOL_NAME;
}

/** Format the execution result as the text the model sees in the next round. */
export function formatPythonResult(result: PythonResult): string {
  const parts: string[] = [];
  if (result.timedOut) parts.push(`[gateway: python timed out after ${result.timeoutMs}ms]`);
  if (result.stderr.trim()) parts.push(`stderr:\n${result.stderr.trim()}`);
  parts.push(result.stdout.trim() || "[no output]");
  parts.push(`[exitCode: ${result.exitCode ?? "n/a"}]`);
  return parts.join("\n");
}
