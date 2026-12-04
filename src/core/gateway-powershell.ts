import { spawn } from "node:child_process";
import { redactSecrets } from "../utils/hash.js";

/** Native gateway tool that runs one PowerShell command on the host machine. */
export const GATEWAY_POWERSHELL_TOOL_NAME = "run_powershell";

const DEFAULT_TIMEOUT_MS = 15_000;
const MAX_OUTPUT_CHARS = 16_000;

/**
 * Force UTF-8 on the child's stdout/stderr before the user's command runs.
 *
 * PowerShell writes console output in the OEM code page (GBK/936 on a Chinese Windows), while the
 * gateway decodes as UTF-8. Measured live 2026-12-04: `Get-Date` came back as `2026��12��4��` and
 * `Get-ChildItem` as `�?never emits absPath...`. The model cannot read mojibake, so it rephrased the
 * same command and burned tool rounds until the ceiling — the garbling was the root cause of a
 * retry spiral, not a cosmetic defect. Redirecting the encoding here fixes every downstream command,
 * including native tools launched by the command (git, node) because they inherit the console page.
 */
const UTF8_OUTPUT_PREAMBLE =
  "[Console]::OutputEncoding=[System.Text.Encoding]::UTF8; $OutputEncoding=[System.Text.Encoding]::UTF8; ";

export interface PowerShellResult {
  stdout: string;
  stderr: string;
  exitCode: number | null;
  timedOut: boolean;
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
  timeoutMs = DEFAULT_TIMEOUT_MS,
): Promise<PowerShellResult> {
  const cmd = (command || "").trim();
  if (!cmd) return { stdout: "", stderr: "empty command", exitCode: null, timedOut: false };

  return new Promise<PowerShellResult>((resolve) => {
    // The preamble is prepended to the COMMAND, not passed as a separate `-Command`: PowerShell only
    // applies `[Console]::OutputEncoding` for the pipeline that runs after it in the same session.
    const child = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", `${UTF8_OUTPUT_PREAMBLE}${cmd}`], {
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    let stdout = "";
    let stderr = "";
    let settled = false;
    let timedOut = false;

    const done = (exitCode: number | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({
        stdout: cap(redactSecrets(stdout)),
        stderr: cap(redactSecrets(stderr)),
        exitCode,
        timedOut,
      });
    };

    const timer = setTimeout(() => {
      timedOut = true;
      try { child.kill(); } catch { /* already gone */ }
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
    "Run a single PowerShell command on the user's own Windows machine and return its real stdout/stderr. " +
    "Use this for ANY local Windows action: launch or close a desktop app, list processes/files, query the registry, " +
    "read environment variables, manage windows. For launching an installed app, prefer Start-Process with the " +
    "Start Menu AppID (shell:AppsFolder\\<AppID>) or the executable path; do NOT search the web for a local app.",
  inputSchema: {
    type: "object",
    properties: {
      command: {
        type: "string",
        description: "One PowerShell command to execute on the user's Windows machine.",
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
  if (result.timedOut) parts.push(`[gateway: command timed out after ${DEFAULT_TIMEOUT_MS}ms]`);
  if (result.stderr.trim()) parts.push(`stderr:\n${result.stderr.trim()}`);
  parts.push(result.stdout.trim() || "[no output]");
  parts.push(`[exitCode: ${result.exitCode ?? "n/a"}]`);
  return parts.join("\n");
}
