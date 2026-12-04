import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { resolveRelativeToolPaths } from "../src/aws-quick/outpost-singleton.js";

/**
 * Relative paths must resolve against the CALLER's working directory, not the outpost sandbox.
 *
 * Measured on the live gateway: 11 of 14 `folder_list {path:"."}` calls failed with
 * "Directory not found: . (resolved to C:\Users\user\.quickwork\sessions\home\workspace)" — a directory
 * that does not exist — while the project directory was in the allowed list the whole time. The model
 * reads `Working directory: <project>` from its system prompt and reasonably treats `.` as that, which
 * is exactly how a client-side shell behaves.
 */
describe("outpost relative path resolution", () => {
  const CWD = "C:\\Users\\user\\Desktop\\proj";
  const ALLOWED = ["C:\\Users\\user\\Desktop\\proj"];

  it("rewrites a bare dot to the working directory", () => {
    const out = resolveRelativeToolPaths({ path: "." }, { workingDirectory: CWD, allowedFolders: ALLOWED });
    assert.equal(out.path, CWD);
  });

  it("rewrites dot-slash prefixes", () => {
    const out = resolveRelativeToolPaths(
      { path: "./src/index.ts", file_path: ".\\README.md" },
      { workingDirectory: CWD, allowedFolders: ALLOWED },
    );
    assert.equal(out.path, `${CWD}/src/index.ts`);
    assert.equal(out.file_path, `${CWD}/README.md`);
  });

  it("leaves absolute paths byte-identical", () => {
    const args = { path: "C:\\elsewhere\\thing", file_path: "/posix/thing" };
    const out = resolveRelativeToolPaths(args, { workingDirectory: CWD, allowedFolders: ALLOWED });
    assert.equal(out, args, "the same object must come back when nothing needs rewriting");
  });

  it("refuses to resolve parent-relative paths", () => {
    // `..` would escape the workspace the caller named; leave it for the agent to reject.
    const args = { path: "../outside" };
    const out = resolveRelativeToolPaths(args, { workingDirectory: CWD, allowedFolders: ALLOWED });
    assert.equal(out.path, "../outside");
  });

  it("does nothing when the working directory is not allowed", () => {
    // Rewriting onto a directory the agent cannot read would turn "not found" into "not allowed".
    const args = { path: "." };
    const out = resolveRelativeToolPaths(args, {
      workingDirectory: CWD,
      allowedFolders: ["C:\\some\\other\\place"],
    });
    assert.equal(out, args);
  });

  it("does nothing without a working directory", () => {
    const args = { path: "." };
    assert.equal(resolveRelativeToolPaths(args, {}), args);
    assert.equal(resolveRelativeToolPaths(args, { workingDirectory: "   " }), args);
  });

  it("ignores non-path arguments", () => {
    const args = { pattern: ".", show_hidden: true };
    const out = resolveRelativeToolPaths(args, { workingDirectory: CWD, allowedFolders: ALLOWED });
    assert.equal(out.pattern, ".", "a regex pattern is not a path");
    assert.equal(out.show_hidden, true);
  });

  it("accepts a nested working directory under an allowed root", () => {
    const out = resolveRelativeToolPaths(
      { path: "." },
      {
        workingDirectory: "C:\\Users\\user\\Desktop\\proj\\sub",
        allowedFolders: ["C:\\Users\\user\\Desktop\\proj"],
      },
    );
    assert.equal(out.path, "C:\\Users\\user\\Desktop\\proj\\sub");
  });
});

describe("cloud-hijack guard must not fire on tools we offer", () => {
  it("still flags a cloud tool we did not advertise", async () => {
    const { isCloudLocalHijackTool } = await import("../src/core/tool-bridge.js");
    assert.equal(isCloudLocalHijackTool("list_outposts", new Set(["bash"])), true);
  });

  it("spares a name we advertised, even though it is on the cloud list", async () => {
    // `folder_list`, `ripgrep` and `run_python` are BOTH cloud-tool names and our own outpost tool
    // names. Measured live: a turn asking for `folder_list` was aborted with
    // "invoked cloud tool 'folder_list' instead of client <tool_call>" and re-run, discarding a
    // perfectly good tool call, on a gateway that had just advertised `folder_list`.
    const { isCloudLocalHijackTool } = await import("../src/core/tool-bridge.js");
    const offered = new Set(["folder_list", "ripgrep", "run_python_outpost_local"]);
    assert.equal(isCloudLocalHijackTool("folder_list", offered), false);
    assert.equal(isCloudLocalHijackTool("ripgrep", offered), false);
  });

  it("matches offered names case-insensitively", async () => {
    const { isCloudLocalHijackTool } = await import("../src/core/tool-bridge.js");
    assert.equal(isCloudLocalHijackTool("Folder_List", new Set(["folder_list"])), false);
  });

  it("keeps the old behaviour when no offered set is passed", async () => {
    const { isCloudLocalHijackTool } = await import("../src/core/tool-bridge.js");
    assert.equal(isCloudLocalHijackTool("folder_list"), true);
  });
});

describe("all gateway tools stay in the bridge prompt", () => {
  const t = (name: string) => ({ name, description: "", inputSchema: { type: "object" } });

  it("keeps every gateway tool even when the client declares the same capabilities", async () => {
    // 实测最优：清单层客户端先放、重名客户端赢；执行层按名字各回各家（网关执行 outpost、
    // 客户端工具透传）；能力分级剔除已撤销。清单顺序反转会撞压缩闸门导致模型拒调。
    const { mergeOutpostBridgeTools } = await import("../src/core/tool-bridge.js");
    const client = [t("bash"), t("read"), t("grep")];
    const outpost = [t("folder_list"), t("ripgrep"), t("run_python_outpost_local"), t("browser_launch")];
    const tools = mergeOutpostBridgeTools(client, outpost);
    for (const name of ["folder_list", "ripgrep", "run_python_outpost_local", "browser_launch"]) {
      assert.ok(tools.some((x) => x.name === name), `${name} must stay in the bridge prompt`);
    }
  });

  it("never removes a client tool", async () => {
    const { mergeOutpostBridgeTools } = await import("../src/core/tool-bridge.js");
    const client = [t("bash"), t("WebSearch")];
    const tools = mergeOutpostBridgeTools(client, [t("folder_list")]);
    assert.ok(tools.some((x) => x.name === "bash"));
    assert.ok(tools.some((x) => x.name === "WebSearch"));
  });
});
