import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  canonicalProjectId,
  deriveProjectId,
  deriveProjectIdFromPath,
  discoveredProjectRoot,
  extractWorkingDirectory,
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

describe("project scope works without any configured root", () => {
  const BS = String.fromCharCode(92); // backslash, so the fixture reads like a real Windows path
  const WIN = `C:${BS}work${BS}666`;

  it("detects the working directory from the system prompt", () => {
    const cases: Array<[string, string, string]> = [
      ["ZCode / Claude Code", `# Environment\nWorking directory: ${WIN}\nIs directory a git repo: Yes`, WIN],
      ["current form", "Current working directory: /home/me/project", "/home/me/project"],
      ["primary form", "Primary working directory: C:/work/666", "C:/work/666"],
      ["xml cwd", `<cwd>${WIN}</cwd>`, WIN],
      ["cwd key", "cwd: /var/www/app", "/var/www/app"],
      ["env block", "<env>\nworking_directory=/home/me/app\nshell=bash\n</env>", "/home/me/app"],
      ["trailing prose", `Working directory: ${WIN} (git repo)`, WIN],
    ];
    for (const [label, prompt, expected] of cases) {
      assert.equal(extractWorkingDirectory(prompt), expected, label);
    }
  });

  it("refuses anything that is not a real project directory", () => {
    // Anchoring on a drive/filesystem root would merge every project on the disk into one scope.
    for (const prompt of [
      `Working directory: C:${BS}`,
      "Working directory: /",
      "Working directory: ./relative/path",
      "Working directory: ~/home/me",
      "You are a helpful assistant with no path at all.",
      "",
      undefined,
    ]) {
      assert.equal(extractWorkingDirectory(prompt as string | undefined), undefined, String(prompt));
    }
  });

  it("produces the SAME id whether a project is configured or auto-detected", () => {
    // This is the defect that split a project in half: the label used to participate in the hash, so
    // `{label:"666"}` and a detected path hashed differently.
    const viaPath = deriveProjectIdFromPath(WIN);
    assert.equal(deriveProjectId({ label: "666", absPath: WIN }), viaPath);
    assert.equal(deriveProjectId({ label: "", absPath: WIN }), viaPath);
    assert.equal(canonicalProjectId({ absPath: WIN }), viaPath);
    // Different spellings of one path must collapse too.
    assert.equal(deriveProjectIdFromPath("C:/work/666"), viaPath);
    assert.equal(deriveProjectIdFromPath(`c:${BS}WORK${BS}666${BS}`), viaPath);
  });

  it("adds a project suffix with an empty root list", () => {
    const scope = resolveProjectScope({
      roots: [],
      baseScope: "gk_test",
      systemPrompt: `Working directory: ${WIN}`,
    });
    assert.match(scope, /^gk_test:proj_[a-f0-9]{12}$/, "auto-detected project must scope the conversation");
    // A prompt without any path stays on the bare client-key scope.
    assert.equal(resolveProjectScope({ roots: [], baseScope: "gk_test", systemPrompt: "hello" }), "gk_test");
  });

  it("prefers a configured root over the detected path", () => {
    const roots = parseWorkspaceProjectRoots(JSON.stringify([{ label: "666", absPath: WIN }]));
    const viaConfig = resolveProjectScope({
      roots,
      baseScope: "gk_test",
      systemPrompt: `Working directory: ${WIN}`,
    });
    // Both routes must land on the same id, so the choice cannot change the scope.
    assert.equal(viaConfig, `gk_test:${deriveProjectIdFromPath(WIN)}`);
  });
});

describe("discoveredProjectRoot auto-registration", () => {
  const BS = String.fromCharCode(92);
  const WIN = `C:${BS}work${BS}666`;
  const CHILD = `C:${BS}work${BS}666${BS}src`;

  it("registers a fresh cwd with the path's last segment as label", () => {
    assert.deepEqual(discoveredProjectRoot(WIN, []), { label: "666", absPath: WIN });
    assert.deepEqual(discoveredProjectRoot("/home/me/project", []), { label: "project", absPath: "/home/me/project" });
  });

  it("skips an already registered project or a cwd under one of its roots", () => {
    assert.equal(discoveredProjectRoot(WIN, [{ label: "anything", absPath: WIN }]), undefined);
    assert.equal(discoveredProjectRoot(CHILD, [{ label: "666", absPath: WIN }]), undefined);
  });

  it("never registers a drive root or a relative path", () => {
    for (const cwd of [`C:${BS}`, "/", "./x", "", undefined]) {
      assert.equal(discoveredProjectRoot(cwd, []), undefined, String(cwd));
    }
  });
});
