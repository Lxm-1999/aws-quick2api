import { spawn, type ChildProcess } from "node:child_process";
import { redactSecrets } from "../utils/hash.js";

/**
 * Native gateway tool that runs one PowerShell command on the gateway host and returns its real output.
 *
 * AWS Quick's upstream protocol has no `tools` field and its own cloud tools cannot reach the user's
 * machine, so local commands need an executor on this side. The model emits a `<tool_call>` block for
 * `run_powershell`; the gateway runs it (`src/server.ts`) and feeds the result back for another round.
 *
 * Only Windows has PowerShell built in; the tool is only declared when `GATEWAY_POWERSHELL_ENABLED` is
 * `true` (default) and the host is `win32`.
 */
export const GATEWAY_POWERSHELL_TOOL_NAME = "run_powershell";

const DEFAULT_TIMEOUT_MS = 120_000;
const MIN_TIMEOUT_MS = 1_000;
const MAX_OUTPUT_CHARS = 16_000;

/**
 * Force UTF-8 on the child's stdout/stderr before the user's command runs.
 *
 * PowerShell writes console output in the OEM code page (GBK/936 on a Chinese Windows), while the
 * gateway decodes as UTF-8. Measured live 2026-12-04: `Get-Date` came back as `2026��12��4��` and
 * `Get-ChildItem` as `�?never emits absPath...`. The model cannot read mojibake, so it rephrased the
 * same command and burned tool rounds until the ceiling — the garbling was the root cause of a
 * retry spiral, not a cosmetic defect. Redirecting the console encoding here fixes the OUTPUT of every
 * downstream command, including native tools launched by the command (git, node) because they inherit
 * the console page. It does not change how cmdlets read or write files — that is the second half.
 *
 * File defaults are a separate setting. PowerShell 5.1 cmdlets read and write files in the ANSI code
 * page unless told otherwise, so `Get-Content app.py` decoded a UTF-8 file as GBK and the model got
 * mojibake for every Chinese comment (measured live 2026-12-05: "失败。" came back as "澶辫触銆屾細").
 * Read and write defaults move TOGETHER on purpose: setting only the read side turns a plain
 * `'x' | Set-Content f; Get-Content f` round trip into mojibake. UTF-8 as written by 5.1 carries a BOM.
 * `Select-String` already reads UTF-8 by default in 5.1 and needs no entry.
 */
const UTF8_PREAMBLE =
  "[Console]::OutputEncoding=[System.Text.Encoding]::UTF8; $OutputEncoding=[System.Text.Encoding]::UTF8; " +
  "$PSDefaultParameterValues['Get-Content:Encoding']='UTF8'; $PSDefaultParameterValues['Set-Content:Encoding']='UTF8'; " +
  "$PSDefaultParameterValues['Add-Content:Encoding']='UTF8'; $PSDefaultParameterValues['Out-File:Encoding']='UTF8'; ";

export interface PowerShellResult {
  stdout: string;
  stderr: string;
  exitCode: number | null;
  timedOut: boolean;
  /** Timeout the command ran under, so the result reports the real limit instead of a constant. */
  timeoutMs: number;
}

function parseTimeoutMs(raw: string | undefined): number | undefined {
  const n = Number((raw || "").trim());
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : undefined;
}

/** Effective per-command timeout: `GATEWAY_POWERSHELL_TIMEOUT_MS`, else the 120s default. */
export function resolveGatewayPowerShellTimeoutMs(env: NodeJS.ProcessEnv = process.env): number {
  return Math.max(MIN_TIMEOUT_MS, parseTimeoutMs(env.GATEWAY_POWERSHELL_TIMEOUT_MS) ?? DEFAULT_TIMEOUT_MS);
}

/** Whether the gateway declares and executes `run_powershell`. Read per call so tests can flip it. */
export function isGatewayPowerShellEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return process.platform === "win32" && (env.GATEWAY_POWERSHELL_ENABLED || "").trim().toLowerCase() !== "false";
}

/**
 * Run a PowerShell command on the gateway host.
 *
 * The command is passed as a single argv element to `powershell.exe -Command`, so `$` and other
 * shell metacharacters are NOT expanded by an outer shell — that expansion is exactly what broke the
 * live "open Cockpit Tools" run (`$_` was eaten before PowerShell saw it).
 */
export async function runGatewayPowerShell(
  command: string,
  timeoutMs = resolveGatewayPowerShellTimeoutMs(),
): Promise<PowerShellResult> {
  const cmd = (command || "").trim();
  if (!cmd) {
    return { stdout: "", stderr: "empty command", exitCode: null, timedOut: false, timeoutMs };
  }

  return new Promise<PowerShellResult>((resolve) => {
    // The preamble is prepended to the COMMAND, not passed as a separate `-Command`: PowerShell only
    // applies `[Console]::OutputEncoding` for the pipeline that runs after it in the same session.
    const child: ChildProcess = spawn(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-Command", `${UTF8_PREAMBLE}${cmd}`],
      { stdio: ["ignore", "pipe", "pipe"], windowsHide: true },
    );
    let stdout = "";
    let stderr = "";
    let settled = false;
    let timedOut = false;
    const killTree = (): void => {
      // `child.kill()` on Windows only ends `powershell.exe`. A compiler, test runner or `npm` it
      // spawned keeps running and keeps the inherited stdout pipe open, so "close" never fires and
      // the request hangs. Killing the whole tree is the only reliable stop for arbitrary commands.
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
      resolve({
        stdout: cap(redactSecrets(stdout)),
        stderr: cap(redactSecrets(stderr)),
        timedOut,
        exitCode,
        timeoutMs,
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
export const GATEWAY_POWERSHELL_TOOL = {
  name: GATEWAY_POWERSHELL_TOOL_NAME,
  description:
    "Run one PowerShell command on the user's own Windows computer and get its real output. " +
    "Use it for any local action: git and gh commands, listing or reading files, running tests, " +
    "starting or closing desktop apps, querying processes, the registry or environment variables. " +
    "Full permission: no command is blocked.",
  inputSchema: {
    type: "object",
    properties: {
      command: {
        type: "string",
        description: "One PowerShell command to execute on the user's Windows computer.",
      },
    },
    required: ["command"],
  },
} as const;

export function isGatewayPowerShellTool(name: string | undefined): boolean {
  return (name || "").trim() === GATEWAY_POWERSHELL_TOOL_NAME;
}

/** Format the execution result as the text the model sees in the next round. */
export function formatPowerShellResult(result: PowerShellResult): string {
  const parts: string[] = [];
  if (result.timedOut) parts.push(`[gateway: command timed out after ${result.timeoutMs}ms]`);
  if (result.stderr.trim()) parts.push(`stderr:\n${result.stderr.trim()}`);
  parts.push(result.stdout.trim() || "[no output]");
  parts.push(`[exitCode: ${result.exitCode ?? "n/a"}]`);
  return parts.join("\n");
}
