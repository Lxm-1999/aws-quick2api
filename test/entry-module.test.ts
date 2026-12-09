import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { isEntryModule } from "../src/utils/entry.js";

function withFiles(run: (f: { bootstrap: string; server: string; container: string }) => void): void {
  const dir = mkdtempSync(path.join(os.tmpdir(), "entry-module-"));
  try {
    const f = {
      bootstrap: path.join(dir, "bootstrap.js"),
      server: path.join(dir, "server.js"),
      container: path.join(dir, "ProcessContainerFork.js"),
    };
    for (const p of Object.values(f)) writeFileSync(p, "");
    run(f);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("entry: direct run matches argv[1]", () => {
  withFiles((f) => {
    assert.equal(isEntryModule(pathToFileURL(f.bootstrap).href, f.bootstrap, undefined), true);
    assert.equal(isEntryModule(pathToFileURL(f.bootstrap).href, f.server, undefined), false);
  });
});

test("entry: no argv[1] is never the entry", () => {
  withFiles((f) => {
    assert.equal(isEntryModule(pathToFileURL(f.bootstrap).href, undefined, f.bootstrap), false);
  });
});

test("entry: under the pm2 container the real script is taken from pm_exec_path", () => {
  withFiles((f) => {
    assert.equal(isEntryModule(pathToFileURL(f.bootstrap).href, f.container, f.bootstrap), true);
    assert.equal(isEntryModule(pathToFileURL(f.server).href, f.container, f.bootstrap), false);
    assert.equal(isEntryModule(pathToFileURL(f.bootstrap).href, f.container, undefined), false);
  });
});

test("entry: a child forked by bootstrap inherits pm_exec_path but must still run as its own entry", () => {
  withFiles((f) => {
    // child env still says pm_exec_path=bootstrap.js, but argv[1] is server.js (not a pm2 container)
    assert.equal(isEntryModule(pathToFileURL(f.server).href, f.server, f.bootstrap), true);
    assert.equal(isEntryModule(pathToFileURL(f.bootstrap).href, f.server, f.bootstrap), false);
  });
});
