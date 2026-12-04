import assert from "node:assert/strict";
import fs from "node:fs";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { runBootstrapSupervisor } from "../src/bootstrap.js";

function makeFakeApp(tmpDir: string, serverSource: string): { root: string; data: string } {
  const root = path.join(tmpDir, "app");
  const data = path.join(tmpDir, "data");
  fs.mkdirSync(path.join(root, "dist", "src"), { recursive: true });
  fs.mkdirSync(data, { recursive: true });
  writeFileSync(
    path.join(root, "package.json"),
    JSON.stringify({ version: "0.1.0", type: "module", engines: { node: ">=22.0.0" } }),
    "utf8",
  );
  writeFileSync(path.join(root, "dist", "src", "server.js"), serverSource, "utf8");
  return { root, data };
}

function withTmp<T>(fn: (tmpDir: string) => Promise<T>): Promise<T> {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "aq2a-crash-restart-"));
  return fn(tmpDir).finally(() => rmSync(tmpDir, { recursive: true, force: true }));
}

describe("bootstrap supervisor crash auto-restart", () => {
  it("restarts a crashed gateway with the configured backoff until it stays up", async () => {
    await withTmp(async (tmpDir) => {
      const counter = path.join(tmpDir, "counter.txt");
      const { root, data } = makeFakeApp(
        tmpDir,
        `import fs from "node:fs";
const f = process.env.CRASH_COUNTER;
const n = fs.existsSync(f) ? Number(fs.readFileSync(f, "utf8")) : 0;
fs.writeFileSync(f, String(n + 1));
if (n < 2) process.exit(1);
process.send?.({ type: "gateway_ready" });
setInterval(() => {}, 10_000);
`,
      );
      const sleeps: number[] = [];
      let spawns = 0;
      const ac = new AbortController();
      await runBootstrapSupervisor({
        dataDir: data,
        builtinAppRoot: root,
        signal: ac.signal,
        extraEnv: { CRASH_COUNTER: counter },
        crashBackoffMs: [11, 22, 33],
        sleepFn: async (ms) => {
          sleeps.push(ms);
        },
        onSpawn: (_target, child) => {
          spawns += 1;
          child.on("message", (msg: unknown) => {
            if ((msg as { type?: string })?.type === "gateway_ready") ac.abort();
          });
        },
      });
      assert.equal(spawns, 3, "2 crashes + 1 healthy start");
      assert.deepEqual(sleeps, [11, 22], "one backoff delay per crash, in order");
    });
  });

  it("gives up after maxCrashRestarts crashes inside the window and returns the exit code", async () => {
    await withTmp(async (tmpDir) => {
      const { root, data } = makeFakeApp(tmpDir, `process.exit(3);\n`);
      const sleeps: number[] = [];
      let spawns = 0;
      const code = await runBootstrapSupervisor({
        dataDir: data,
        builtinAppRoot: root,
        maxCrashRestarts: 2,
        crashBackoffMs: [1, 2, 4],
        sleepFn: async (ms) => {
          sleeps.push(ms);
        },
        onSpawn: () => {
          spawns += 1;
        },
      });
      assert.equal(code, 3);
      assert.equal(spawns, 3, "initial start + 2 restarts, then stop");
      assert.deepEqual(sleeps, [1, 2]);
    });
  });

  it("does not restart when crashRestart is disabled", async () => {
    await withTmp(async (tmpDir) => {
      const { root, data } = makeFakeApp(tmpDir, `process.exit(5);\n`);
      let spawns = 0;
      const code = await runBootstrapSupervisor({
        dataDir: data,
        builtinAppRoot: root,
        crashRestart: false,
        sleepFn: async () => assert.fail("must not back off when restart is disabled"),
        onSpawn: () => {
          spawns += 1;
        },
      });
      assert.equal(code, 5);
      assert.equal(spawns, 1);
    });
  });

  it("does not restart after a clean exit with code 0", async () => {
    await withTmp(async (tmpDir) => {
      const { root, data } = makeFakeApp(tmpDir, `process.exit(0);\n`);
      let spawns = 0;
      const code = await runBootstrapSupervisor({
        dataDir: data,
        builtinAppRoot: root,
        sleepFn: async () => assert.fail("must not back off after a clean exit"),
        onSpawn: () => {
          spawns += 1;
        },
      });
      assert.equal(code, 0);
      assert.equal(spawns, 1);
    });
  });
});
