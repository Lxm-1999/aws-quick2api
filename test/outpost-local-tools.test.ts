import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  assertOutpostToolArgsAllowed,
  exposedOutpostToolName,
  extractWorkingDirectory,
  formatOutpostToolResult,
  parseOutpostIncludeList,
  planOutpostLocalTools,
  resolveRelativeToolPaths,
} from "../src/core/outpost-local-tools.js";
import type { NormalizedTool } from "../src/core/types.js";

const tool = (name: string, extra: Partial<NormalizedTool> = {}): NormalizedTool => ({
  name,
  inputSchema: { type: "object", properties: {} },
  ...extra,
});

describe("outpost local tools", () => {
  it("prefixes names once", () => {
    assert.equal(exposedOutpostToolName("url_fetch"), "local_url_fetch");
    assert.equal(exposedOutpostToolName("local_url_fetch"), "local_url_fetch");
  });

  it("plans prefixed tools and maps back to original names", () => {
    const plan = planOutpostLocalTools([tool("url_fetch", { description: "d" }), tool("file_read")], [tool("Bash")]);
    assert.deepEqual(plan.tools.map((t) => t.name), ["local_url_fetch", "local_file_read"]);
    assert.equal(plan.originalByExposed.get("local_url_fetch"), "url_fetch");
    assert.equal(plan.tools[0].description, "d");
  });

  it("client tools win on name conflicts and duplicates are dropped", () => {
    const plan = planOutpostLocalTools(
      [tool("url_fetch"), tool("url_fetch"), tool("file_read")],
      [tool("local_file_read")],
    );
    assert.deepEqual(plan.tools.map((t) => t.name), ["local_url_fetch"]);
    assert.equal(plan.originalByExposed.has("local_file_read"), false);
  });

  it("honours the include list by original or exposed name", () => {
    const defs = [tool("url_fetch"), tool("file_read"), tool("folder_list")];
    assert.equal(parseOutpostIncludeList(undefined), undefined);
    assert.equal(parseOutpostIncludeList(" , "), undefined);
    const plan = planOutpostLocalTools(defs, [], parseOutpostIncludeList("url_fetch, local_folder_list"));
    assert.deepEqual(plan.tools.map((t) => t.name), ["local_url_fetch", "local_folder_list"]);
  });

  it("does not mutate the agent schema", () => {
    const def = tool("url_fetch");
    const plan = planOutpostLocalTools([def], []);
    plan.tools[0].inputSchema.x = 1;
    assert.equal((def.inputSchema as Record<string, unknown>).x, undefined);
  });

  it("extracts the client working directory", () => {
    assert.equal(
      extractWorkingDirectory("Env:\n - Primary working directory: C:\\Users\\me\\proj\n - Platform: win32"),
      "C:\\Users\\me\\proj",
    );
    assert.equal(extractWorkingDirectory("no dir here"), undefined);
    assert.equal(extractWorkingDirectory(undefined), undefined);
  });

  it("resolves . and ./x but never ..", () => {
    const out = resolveRelativeToolPaths(
      { path: ".", file_path: "./src/a.ts", folder_path: "../up", query: "./not-a-path", n: 1 },
      "C:\\proj\\",
    );
    assert.equal(out.path, "C:\\proj");
    assert.equal(out.file_path, "C:\\proj/src/a.ts");
    assert.equal(out.folder_path, "../up");
    assert.equal(out.query, "./not-a-path");
    const same = { path: "/abs" };
    assert.equal(resolveRelativeToolPaths(same, "C:\\proj"), same);
    assert.equal(resolveRelativeToolPaths({ path: "." }, undefined).path, ".");
  });

  it("resolves relative items inside `paths` arrays (ripgrep / fdfind) but never ..", () => {
    const input = {
      patterns: ["./not-a-path"],
      paths: [".", "./src", "../up", "/abs", 5],
      options: "-n",
    };
    const out = resolveRelativeToolPaths(input, "C:\\proj\\");
    assert.deepEqual(out.paths, ["C:\\proj", "C:\\proj/src", "../up", "/abs", 5]);
    assert.deepEqual(out.patterns, ["./not-a-path"]);
    assert.equal(out.options, "-n");
    assert.deepEqual(input.paths, [".", "./src", "../up", "/abs", 5], "input is not mutated");
    const same = { paths: ["/abs", "../up"] };
    assert.equal(resolveRelativeToolPaths(same, "C:\\proj"), same, "nothing to rewrite returns the same object");
    assert.equal(resolveRelativeToolPaths({ paths: "./a" }, "C:\\proj").paths, "./a", "a string `paths` is not an array path arg");
  });

  it("pre-screens URL arguments of local fetch tools (no loopback / private / metadata targets)", () => {
    assert.doesNotThrow(() => assertOutpostToolArgsAllowed("url_fetch", { url: "https://example.com/a?b=1" }));
    assert.doesNotThrow(() => assertOutpostToolArgsAllowed("url_fetch", {}));
    assert.doesNotThrow(() => assertOutpostToolArgsAllowed("url_fetch", { url: "  " }));
    for (const url of [
      "http://127.0.0.1:8080/",
      "http://localhost/x",
      "http://10.0.0.1/",
      "http://169.254.169.254/latest/meta-data",
      "http://metadata/",
      "file:///etc/passwd",
      "https://user@example.com/",
    ]) {
      assert.throws(() => assertOutpostToolArgsAllowed("url_fetch", { url }), /Blocked local_url_fetch/, url);
    }
    assert.throws(() => assertOutpostToolArgsAllowed("url_fetch", { link: "http://localhost/" }), /Blocked/);
    assert.throws(
      () => assertOutpostToolArgsAllowed("url_fetch", { urls: ["https://example.com/", "http://192.168.1.1/"] }),
      /Blocked/,
    );
    assert.throws(() => assertOutpostToolArgsAllowed("download_file", { url: "https://127.0.0.1/f" }), /Blocked local_download_file/);
    assert.doesNotThrow(
      () => assertOutpostToolArgsAllowed("file_read", { path: "x", url: "http://localhost/" }),
      "tools that do not fetch URLs are not screened",
    );
  });

  it("formats results as text", () => {
    assert.equal(formatOutpostToolResult("x"), "x");
    assert.equal(formatOutpostToolResult(null), "");
    assert.equal(formatOutpostToolResult({ a: 1 }), '{"a":1}');
  });
});
