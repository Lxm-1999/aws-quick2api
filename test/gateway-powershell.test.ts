import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { loadConfigFromEnv } from "../src/core/config.js";
import {
  GATEWAY_POWERSHELL_TOOL_NAME,
  formatPowerShellResult,
  isGatewayPowerShellTool,
  runGatewayPowerShell,
} from "../src/core/gateway-powershell.js";
import { buildToolBridgePrompt } from "../src/core/tool-bridge.js";

describe("gateway run_powershell native tool", () => {
  it("is enabled by default and can be disabled", () => {
    assert.equal(loadConfigFromEnv({}).gatewayPowerShellEnabled, true);
    assert.equal(loadConfigFromEnv({ GATEWAY_POWERSHELL_ENABLED: "false" }).gatewayPowerShellEnabled, false);
  });

  it("name predicate matches only the native tool", () => {
    assert.equal(isGatewayPowerShellTool("run_powershell"), true);
    assert.equal(isGatewayPowerShellTool(" run_powershell "), true);
    assert.equal(isGatewayPowerShellTool("folder_list"), false);
  });

  it("runs a PowerShell command with $ intact (no outer-shell expansion)", async () => {
    // A literal $variable must reach PowerShell, not be eaten by a shell. `Write-Output '$PSVersionTable'`
    // keeps the dollar sign inside single quotes so PowerShell prints it literally.
    const result = await runGatewayPowerShell("Write-Output '$PSVersionTable'");
    assert.equal(result.timedOut, false);
    assert.match(result.stdout, /\$PSVersionTable/);
    assert.equal(result.exitCode, 0);
  });

  it("reports a non-zero exit code without throwing", async () => {
    const result = await runGatewayPowerShell("exit 7");
    assert.equal(result.exitCode, 7);
    assert.equal(result.timedOut, false);
  });

  it("returns readable UTF-8 text instead of the OEM code page", async () => {
    // Measured live 2026-12-04: without an explicit output encoding, `Get-Date` came back as
    // `2026��12��4��` on a Chinese Windows. The model cannot read mojibake, so it rephrased the same
    // command until the tool-round ceiling — the garbling caused a retry spiral, not just ugly logs.
    const result = await runGatewayPowerShell("Write-Output '\u4e2d\u6587\u8f93\u51fa ABC'");
    assert.equal(result.timedOut, false);
    assert.match(result.stdout, /\u4e2d\u6587\u8f93\u51fa ABC/);
    assert.doesNotMatch(result.stdout, /\uFFFD/, "no replacement characters: stdout must decode as UTF-8");
  });

  it("formats stdout, stderr and exit code into model feedback", () => {
    const text = formatPowerShellResult({ stdout: "hello", stderr: "warn", exitCode: 0, timedOut: false });
    assert.match(text, /hello/);
    assert.match(text, /stderr:\nwarn/);
    assert.match(text, /exitCode: 0/);
  });

  it("the bridge prompt announces run_powershell as a gateway-executed tool", () => {
    // The tool is advertised only by name in the gateway line and by its schema — deliberately no
    // meta-commentary about identity, environment or prohibitions: project measurements showed
    // strong-negation and self-referential wording can trigger upstream content filters / deflection.
    const prompt = buildToolBridgePrompt(
      [{ name: GATEWAY_POWERSHELL_TOOL_NAME, description: "native", inputSchema: { type: "object" } }],
      "auto",
      { gatewayRunTools: [GATEWAY_POWERSHELL_TOOL_NAME] },
    );
    assert.match(prompt, /run_powershell/);
    assert.doesNotMatch(prompt, /NEVER|WINDOWS machine|identity anchor/i);
  });
});
