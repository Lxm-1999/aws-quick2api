import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  deriveProjectId,
  parseWorkspaceProjectRoots,
  resolveProjectScope,
} from "../src/core/project-scope.js";

describe("project-scope", () => {
  it("parses explicit roots and rejects drive roots", () => {
    const roots = parseWorkspaceProjectRoots(JSON.stringify([
      { label: "666", absPath: "C:\\work\\666" },
      { label: "bad", absPath: "C:\\" },
      { label: "", absPath: "C:\\work\\other" },
    ]));
    assert.deepEqual(roots, [{ label: "666", absPath: "C:\\work\\666" }]);
    assert.deepEqual(parseWorkspaceProjectRoots(undefined), []);
    assert.deepEqual(parseWorkspaceProjectRoots("{bad json"), []);
  });

  it("switches memory scope only when the transcript or environment mentions the project root", () => {
    const roots = parseWorkspaceProjectRoots(JSON.stringify([
      { label: "666", absPath: "C:\\work\\666" },
    ]));
    const projectScope = `${"gk-1"}:${deriveProjectId(roots[0]!)}`;
    assert.equal(
      resolveProjectScope({
        roots,
        baseScope: "gk-1",
        fullTranscriptText: "请记住：暗号是 MEM-PROJECT",
      }),
      "gk-1",
    );
    assert.equal(
      resolveProjectScope({
        roots,
        baseScope: "gk-1",
        rawBody: { cwd: "C:/work/666" },
      }),
      projectScope,
    );
    assert.equal(
      resolveProjectScope({
        roots,
        baseScope: "gk-1",
        systemPrompt: "Environment: C:\\work\\666\nmore rules",
      }),
      projectScope,
    );
  });

  it("uses the longest matching project root and never exposes the absolute path in the scope", () => {
    const roots = parseWorkspaceProjectRoots(JSON.stringify([
      { label: "parent", absPath: "C:\\work" },
      { label: "child", absPath: "C:\\work\\666" },
    ]));
    const scope = resolveProjectScope({
      roots,
      baseScope: "gk-1",
      fullTranscriptText: "C:/work/666/README.md",
    });
    assert.equal(scope, `gk-1:${deriveProjectId(roots[1]!)}`);
    assert.equal(scope.includes("C:"), false);
    assert.equal(scope.includes("work"), false);
  });
});
