import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
  collectWorkspaceManifest,
  filterWorkspaceFile,
  redactWorkspaceError,
  syncWorkspaceManifest,
  WORKSPACE_SYNC_DEFAULT_ALLOWED_EXTENSIONS,
} from "../src/core/workspace-sync.js";

function tmp(): string {
  return mkdtempSync(path.join(os.tmpdir(), "aq2a-workspace-sync-"));
}

function write(dir: string, rel: string, content = "// code\n"): void {
  const full = path.join(dir, ...rel.split("/"));
  mkdirSync(path.dirname(full), { recursive: true });
  writeFileSync(full, content);
}

describe("filterWorkspaceFile", () => {
  it("allows common code/text extensions", () => {
    for (const rel of ["src/index.ts", "README.md", "config/app.json", "docs/a.md"]) {
      assert.equal(filterWorkspaceFile(rel), null, rel);
    }
  });

  it("rejects sensitive files and directories regardless of extension", () => {
    const sensitive = [
      ".env", ".env.local", "pool-state.json", "pool-state.json.bak", "gateway-keys.json",
      "admin-session.key", "account-identities.json", "memory-store.json",
      "session-ledger.json", "session-ledger.json.old", "server.pem", "id_rsa.key", "my-secret.txt",
      "auth-token.ts", "db/password.md", "AppData/config.json",
      "Cookies/data.json", "Local State/settings.json",
      "node_modules/pkg/index.ts", ".git/config", "dist/bundle.js",
      "build/out.js", "out/gen.py",
    ];
    for (const rel of sensitive) {
      assert.equal(filterWorkspaceFile(rel), "sensitive", rel);
    }
  });

  it("rejects binary/other extensions and absolute paths", () => {
    assert.equal(filterWorkspaceFile("img/logo.png"), "extension");
    assert.equal(filterWorkspaceFile("app.exe"), "extension");
    assert.equal(filterWorkspaceFile("data.db"), "extension");
    assert.equal(filterWorkspaceFile("/etc/passwd"), "sensitive");
    assert.equal(filterWorkspaceFile("C:/__HOME__/me/secret.ts"), "sensitive");
    assert.equal(filterWorkspaceFile("src/../etc/passwd"), "sensitive");
  });

  it("honors a custom allowed-extension set", () => {
    const opts = { allowedExtensions: new Set([".xyz", ".ts"]) };
    assert.equal(filterWorkspaceFile("a/notes.xyz", opts), null);
    assert.equal(filterWorkspaceFile("a/notes.ts", opts), null);
    assert.equal(filterWorkspaceFile("a/notes.md", opts), "extension");
    assert.ok(WORKSPACE_SYNC_DEFAULT_ALLOWED_EXTENSIONS.has(".ts"));
  });
});

describe("collectWorkspaceManifest", () => {
  it("collects code files sorted by relative path and reports stats", async () => {
    const dir = tmp();
    try {
      write(dir, "src/b.ts");
      write(dir, "src/a.ts");
      write(dir, "README.md");
      write(dir, "nested/deep/c.js");
      const manifest = await collectWorkspaceManifest({
        roots: [{ absPath: dir, label: "demo" }],
      });
      assert.deepEqual(manifest.files.map((f) => f.relPath), [
        "README.md",
        "nested/deep/c.js",
        "src/a.ts",
        "src/b.ts",
      ]);
      for (const file of manifest.files) {
        assert.equal(file.rootLabel, "demo");
        assert.ok(path.isAbsolute(file.absPath));
        assert.ok(file.size > 0);
        assert.ok(file.mtimeMs > 0);
      }
      assert.equal(manifest.stats.files, 4);
      assert.equal(manifest.skipped.length, 0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("skips .env, pool-state.json, *.pem, node_modules, .git and binary extensions", async () => {
    const dir = tmp();
    try {
      write(dir, "keep.ts");
      write(dir, ".env", "SECRET=1\n");
      write(dir, ".env.local", "SECRET=2\n");
      write(dir, "pool-state.json", "{}");
      write(dir, "gateway-keys.json", "{}");
      write(dir, "tls/server.pem", "-----BEGIN-----\n");
      write(dir, "secrets/api-token.ts", "// t\n");
      write(dir, "node_modules/pkg/index.ts", "// dep\n");
      write(dir, ".git/config", "[core]\n");
      write(dir, "dist/bundle.js", "// bundled\n");
      write(dir, "assets/logo.png", "fakebinary");
      write(dir, "bin/app.exe", "fakebinary");
      write(dir, "AppData/Local/state.json", "{}");

      const manifest = await collectWorkspaceManifest({
        roots: [{ absPath: dir, label: "demo" }],
      });
      assert.deepEqual(manifest.files.map((f) => f.relPath), ["keep.ts"]);
      assert.ok(manifest.stats.skippedSensitive >= 10);
      assert.equal(manifest.stats.skippedExtension, 2); // png + exe
      for (const skip of manifest.skipped) {
        assert.ok(!skip.relPath.includes(dir), "skip list must not contain absolute paths");
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("skips symlinks (including junction-like directory links)", async () => {
    const dir = tmp();
    try {
      write(dir, "keep.ts");
      write(dir, "real/inside.ts");
      let symlinksCreated = 0;
      const attempts: Array<[string, string, "file" | "dir" | "junction"]> = [
        [path.join(dir, "real"), path.join(dir, "linked-dir"), "junction"],
        [path.join(dir, "keep.ts"), path.join(dir, "linked.ts"), "file"],
      ];
      for (const [target, linkPath, type] of attempts) {
        try {
          symlinkSync(target, linkPath, type);
          symlinksCreated += 1;
        } catch {
          // Some platforms may refuse certain link types; other attempts still apply.
        }
      }
      assert.ok(symlinksCreated > 0, "at least one symlink must be created to test");
      const manifest = await collectWorkspaceManifest({
        roots: [{ absPath: dir, label: "demo" }],
      });
      assert.deepEqual(manifest.files.map((f) => f.relPath), ["keep.ts", "real/inside.ts"]);
      assert.equal(manifest.stats.skippedSymlink, symlinksCreated);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("enforces maxFiles and totalBytes limits", async () => {
    const dir = tmp();
    try {
      for (let i = 0; i < 10; i += 1) write(dir, `f${i}.ts`, "1234567890");
      const byCount = await collectWorkspaceManifest({
        roots: [{ absPath: dir, label: "demo" }],
        maxFiles: 3,
      });
      assert.equal(byCount.files.length, 3);
      assert.equal(byCount.stats.skippedFileLimit, 7);

      const byBytes = await collectWorkspaceManifest({
        roots: [{ absPath: dir, label: "demo" }],
        totalBytes: 25, // only 2 files of 10 bytes fit
      });
      assert.equal(byBytes.files.length, 2);
      assert.equal(byBytes.stats.skippedTotalLimit, 8);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("enforces maxFileBytes and rejects invalid roots", async () => {
    const dir = tmp();
    try {
      write(dir, "big.ts", "x".repeat(100));
      write(dir, "small.ts", "x");
      const manifest = await collectWorkspaceManifest({
        roots: [{ absPath: dir, label: "demo" }],
        maxFileBytes: 10,
      });
      assert.deepEqual(manifest.files.map((f) => f.relPath), ["small.ts"]);
      assert.equal(manifest.stats.skippedTooLarge, 1);

      await assert.rejects(
        collectWorkspaceManifest({ roots: [{ absPath: path.parse(dir).root, label: "bad" }] }),
        /must be a specific directory/,
      );
      await assert.rejects(
        collectWorkspaceManifest({ roots: [{ absPath: path.join(dir, "missing"), label: "missing" }] }),
        /missing or unreadable/,
      );
      const empty = await collectWorkspaceManifest({ roots: [] });
      assert.deepEqual(empty.files, []);
      assert.equal(empty.stats.files, 0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("syncWorkspaceManifest", () => {
  it("uploads to every account sequentially with retries then success", async () => {
    const dir = tmp();
    try {
      write(dir, "a.ts");
      write(dir, "b.ts");
      const manifest = await collectWorkspaceManifest({
        roots: [{ absPath: dir, label: "demo" }],
      });
      const calls: string[] = [];
      const delays: number[] = [];
      const attempts = new Map<string, number>();
      const result = await syncWorkspaceManifest({
        manifest,
        accountIds: ["acc-1", "acc-2"],
        concurrency: 1,
        retries: 2,
        sleepFn: async (ms) => { delays.push(ms); },
        uploader: async ({ accountId, file }) => {
          calls.push(`${accountId}:${file.relPath}`);
          const key = `${accountId}:${file.relPath}`;
          const n = (attempts.get(key) ?? 0) + 1;
          attempts.set(key, n);
          // The first upload for the first file of acc-1 fails twice, then succeeds.
          if (key === "acc-1:a.ts" && n <= 2) throw new Error(`temporary ${dir} failure`);
        },
      });

      assert.deepEqual(result.accounts.map((a) => a.accountId), ["acc-1", "acc-2"]);
      for (const account of result.accounts) {
        assert.equal(account.success, 2);
        assert.equal(account.failed, 0);
        assert.equal(account.skipped, 0);
        assert.deepEqual(account.failures, []);
      }
      assert.deepEqual(result.totals, { success: 4, failed: 0, skipped: 0 });
      assert.equal(attempts.get("acc-1:a.ts"), 3, "two retries then success");
      assert.deepEqual(delays, [25, 50], "short bounded backoff for two retries");
      // Strictly sequential: all of acc-1's files precede acc-2's files.
      assert.deepEqual(calls, [
        "acc-1:a.ts", "acc-1:a.ts", "acc-1:a.ts", "acc-1:b.ts",
        "acc-2:a.ts", "acc-2:b.ts",
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reports per-account failures without leaking absolute paths", async () => {
    const dir = tmp();
    try {
      write(dir, "a.ts");
      const manifest = await collectWorkspaceManifest({
        roots: [{ absPath: dir, label: "demo" }],
      });
      const result = await syncWorkspaceManifest({
        manifest,
        accountIds: ["bad-account"],
        retries: 0,
        sleepFn: async () => {},
        uploader: async () => {
          throw new Error(`ENOENT: cannot open ${path.join(dir, "a.ts")} (${dir})`);
        },
      });
      const [account] = result.accounts;
      assert.equal(account!.failed, 1);
      assert.equal(account!.failures.length, 1);
      const failure = account!.failures[0]!;
      assert.equal(failure.relPath, "a.ts");
      assert.ok(!failure.error.includes(dir), `error leaked tmp dir: ${failure.error}`);
      assert.ok(!failure.error.includes("C:") && !failure.error.includes("D:"));
      assert.ok(!failure.error.includes("Users"));
      assert.deepEqual(result.totals, { success: 0, failed: 1, skipped: 0 });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("redacts Windows drive paths, UNC paths and absolute POSIX paths", () => {
    assert.ok(!redactWorkspaceError(new Error("read C:\\Users\\me\\.env failed")).includes("C:\\"));
    assert.ok(!redactWorkspaceError("\\\\server\\share\\secret.pem denied").includes("\\\\server"));
    assert.ok(!redactWorkspaceError("open /home/me/id_rsa failed").includes("/home/me"));
    assert.equal(redactWorkspaceError(new Error("")), "upload failed");
  });
});
