import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  parseWorkspaceSyncRoots,
  scheduleWorkspaceSyncForAccounts,
  workspaceSyncAttachmentName,
  workspaceSyncHookEnabled,
  workspaceSyncManifestDigest,
  workspaceSyncThreadId,
  WORKSPACE_SYNC_ROOTS_JSON_ENV,
  WORKSPACE_SYNC_ENABLED_ENV,
} from "../src/core/workspace-sync-hook.js";
import { serializeOAuthCredential } from "../src/aws-quick/oauth-client.js";
import type {
  WorkspaceManifest,
  WorkspaceRoot,
  SyncWorkspaceManifestOptions,
  SyncWorkspaceManifestResult,
} from "../src/core/workspace-sync.js";

const roots: WorkspaceRoot[] = [{ label: "demo", absPath: "C:/projects/demo" }];

function oauthRawKey(clientId = "cid_test"): string {
  return serializeOAuthCredential({
    region: "us-east-1",
    issuerUrl: "https://identitycenter.amazonaws.com/ssoins-test",
    wsHost: "qbs-cell-test.dp.appintegrations.us-east-1.prod.plato.ai.aws.dev",
    clientId,
    clientSecret: "csec_dummy",
    refreshToken: "aor_dummy_refresh",
    email: "user@example.com",
  });
}

function manifest(files: Array<{ rootLabel?: string; relPath: string; size?: number; mtimeMs?: number; absPath?: string }>): WorkspaceManifest {
  return {
    files: files.map((f) => ({
      rootLabel: f.rootLabel ?? "demo",
      relPath: f.relPath,
      absPath: f.absPath ?? `C:/projects/demo/${f.relPath}`,
      size: f.size ?? 10,
      mtimeMs: f.mtimeMs ?? 1000,
    })),
    skipped: [],
    stats: { files: files.length, bytes: 0, skippedSensitive: 0, skippedSymlink: 0, skippedExtension: 0, skippedTooLarge: 0, skippedFileLimit: 0, skippedTotalLimit: 0, skippedUnreadable: 0 },
  };
}

const collect = async () => manifest([{ relPath: "src/a.ts" }]);
const noopState = {
  readStateFile: async () => undefined,
  writeStateFile: async () => undefined,
};

describe("parseWorkspaceSyncRoots", () => {
  it("parses an explicit JSON array", () => {
    assert.deepEqual(
      parseWorkspaceSyncRoots(JSON.stringify([
        { label: "app", absPath: "C:/work/app" },
        { label: "docs", absPath: "/home/me/docs" },
      ])),
      [
        { label: "app", absPath: "C:/work/app" },
        { label: "docs", absPath: "/home/me/docs" },
      ],
    );
  });

  it("returns [] for empty / invalid / non-array input", () => {
    for (const raw of [undefined, "", "   ", "not json", "{}", "null", "42"]) {
      assert.deepEqual(parseWorkspaceSyncRoots(raw), [], String(raw));
    }
  });

  it("rejects empty label/path, drive roots, filesystem roots, relative and UNC paths", () => {
    const bad = [
      { label: "", absPath: "C:/work" },
      { label: "x", absPath: "" },
      { label: "x", absPath: "C:" },
      { label: "x", absPath: "C:\\" },
      { label: "x", absPath: "C:/" },
      { label: "x", absPath: "/" },
      { label: "x", absPath: "//server/share" },
      { label: "x", absPath: "\\\\server\\share" },
      { label: "x", absPath: "src" },
      { label: "x", absPath: "./src" },
      { label: "x", absPath: "relative/path" },
    ];
    assert.deepEqual(parseWorkspaceSyncRoots(JSON.stringify(bad)), []);
  });

  it("deduplicates identical roots", () => {
    const dup = [
      { label: "app", absPath: "C:/work/app" },
      { label: "app", absPath: "C:/work/app" },
    ];
    assert.equal(parseWorkspaceSyncRoots(JSON.stringify(dup)).length, 1);
  });
});

describe("workspaceSyncHookEnabled", () => {
  const withRoots = JSON.stringify(roots);

  it("only accepts true/1/yes and requires roots", () => {
    for (const flag of ["true", "1", "yes", "TRUE", " Yes "]) {
      assert.equal(workspaceSyncHookEnabled({ [WORKSPACE_SYNC_ENABLED_ENV]: flag, [WORKSPACE_SYNC_ROOTS_JSON_ENV]: withRoots }), true, flag);
    }
    for (const flag of ["false", "0", "no", "", "on", "enabled"]) {
      assert.equal(workspaceSyncHookEnabled({ [WORKSPACE_SYNC_ENABLED_ENV]: flag, [WORKSPACE_SYNC_ROOTS_JSON_ENV]: withRoots }), false, flag);
    }
  });

  it("is disabled without explicit roots even when enabled=true", () => {
    assert.equal(workspaceSyncHookEnabled({ [WORKSPACE_SYNC_ENABLED_ENV]: "true" }), false);
    assert.equal(workspaceSyncHookEnabled({ [WORKSPACE_SYNC_ENABLED_ENV]: "true", [WORKSPACE_SYNC_ROOTS_JSON_ENV]: "[]" }), false);
  });
});

describe("workspaceSyncManifestDigest", () => {
  it("is stable across file reordering", () => {
    const a = manifest([
      { relPath: "b.ts", size: 2, mtimeMs: 20 },
      { relPath: "a.ts", size: 1, mtimeMs: 10 },
    ]);
    const b = manifest([
      { relPath: "a.ts", size: 1, mtimeMs: 10 },
      { relPath: "b.ts", size: 2, mtimeMs: 20 },
    ]);
    assert.equal(workspaceSyncManifestDigest(a), workspaceSyncManifestDigest(b));
  });

  it("changes when tracked metadata changes but ignores absPath", () => {
    const base = manifest([{ relPath: "a.ts", size: 1, mtimeMs: 10, absPath: "C:/one/a.ts" }]);
    assert.equal(
      workspaceSyncManifestDigest(base),
      workspaceSyncManifestDigest(manifest([{ relPath: "a.ts", size: 1, mtimeMs: 10, absPath: "D:/totally/different/a.ts" }])),
    );
    assert.notEqual(
      workspaceSyncManifestDigest(base),
      workspaceSyncManifestDigest(manifest([{ relPath: "a.ts", size: 2, mtimeMs: 10 }])),
    );
  });

  it("is a sha256 hex string", () => {
    assert.match(workspaceSyncManifestDigest(manifest([{ relPath: "a.ts" }])), /^[a-f0-9]{64}$/);
  });
});

describe("deterministic upload identity", () => {
  it("produces a stable UUID v4 from accountId/clientId (never a chat thread)", () => {
    const t1 = workspaceSyncThreadId("acct-1", "cid-1");
    const t2 = workspaceSyncThreadId("acct-1", "cid-1");
    assert.equal(t1, t2);
    assert.match(t1, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    assert.notEqual(t1, workspaceSyncThreadId("acct-2", "cid-1"));
  });

  it("flattens relative paths in upload filenames without any absolute path", () => {
    assert.equal(workspaceSyncAttachmentName("demo", "src\\nested/a.ts"), "demo__src_nested_a.ts");
  });
});

describe("scheduleWorkspaceSyncForAccounts", () => {
  const key = oauthRawKey();
  const account = "slot-oauth-1";

  function baseOptions(overrides: Record<string, unknown> = {}) {
    return {
      enabled: true,
      roots,
      dataDir: `C:/fake/data-dir-${Math.random().toString(16).slice(2)}`,
      accountIds: [account],
      getRawKeyByAccountId: () => key,
      collect,
      now: () => 1234,
      ...noopState,
      ...overrides,
    } as any;
  }

  it("returns disabled / no_roots / no_accounts reasons without throwing", async () => {
    assert.equal((await scheduleWorkspaceSyncForAccounts(baseOptions({ enabled: false }))).reason, "disabled");
    assert.equal((await scheduleWorkspaceSyncForAccounts(baseOptions({ roots: [] }))).reason, "no_roots");
    assert.equal((await scheduleWorkspaceSyncForAccounts(baseOptions({ accountIds: [] }))).reason, "no_accounts");
    assert.equal((await scheduleWorkspaceSyncForAccounts(baseOptions({ accountIds: ["", "  "] }))).reason, "no_accounts");
  });

  it("skips non-OAuth accounts (traffic-only) without uploading or throwing", async () => {
    const events: Array<Record<string, unknown>> = [];
    const result = await scheduleWorkspaceSyncForAccounts(baseOptions({
      accountIds: ["slot-non-oauth"],
      getRawKeyByAccountId: () => "local-outpost",
      logger: (ev: Record<string, unknown>) => events.push(ev),
      sync: (opts: SyncWorkspaceManifestOptions) => {
        throw new Error("sync must not be called for non-OAuth accounts");
      },
    }));
    assert.deepEqual(result.skippedAccounts, ["slot-non-oauth"]);
    assert.deepEqual(result.accounts, []);
    assert.ok(events.some((e) => e.event === "workspace-sync.skipped" && e.reason === "non_oauth"));
  });

  it("skips accounts with no credential", async () => {
    const result = await scheduleWorkspaceSyncForAccounts(baseOptions({
      accountIds: ["slot-no-key"],
      getRawKeyByAccountId: () => undefined,
    }));
    assert.deepEqual(result.skippedAccounts, ["slot-no-key"]);
  });

  it("syncs each account once and skips a duplicate digest on a later run", async () => {
    const uploads: string[] = [];
    const factory = () => async ({ file }: { file: { rootLabel: string; relPath: string } }) => {
      uploads.push(workspaceSyncAttachmentName(file.rootLabel, file.relPath));
    };
    // Fresh (non-aborted) signal so the first run can complete and cache the digest.
    // Use a fixed dataDir for both runs so the in-memory state cache key matches.
    const fixedDataDir = `C:/fake/data-dir-duplicate-${account}`;
    const runOpts = (signal: AbortSignal) => baseOptions({
      uploaderFactory: factory,
      signal,
      dataDir: fixedDataDir,
    });
    const first = await scheduleWorkspaceSyncForAccounts(runOpts(new AbortController().signal));
    assert.equal(first.reason, "completed");
    assert.deepEqual(first.accounts, [account]);
    assert.deepEqual(uploads, ["demo__src_a.ts"]);

    const second = await scheduleWorkspaceSyncForAccounts(runOpts(new AbortController().signal));
    assert.deepEqual(second.accounts, [], "duplicate digest must be skipped");
    assert.deepEqual(uploads, ["demo__src_a.ts"], "no extra upload on the second run");
  });

  it("never throws to the caller when upload fails; returns a redacted summary", async () => {
    const secretToken = "aor_super_secret_token_12345";
    const absPath = "C:/__HOME__/Desktop/secret-project/src/a.ts";
    const events: Array<Record<string, unknown>> = [];
    const failingSync = async (_opts: SyncWorkspaceManifestOptions): Promise<SyncWorkspaceManifestResult> => ({
      accounts: [],
      totals: { success: 0, failed: 1, skipped: 0 },
    });
    const result = await scheduleWorkspaceSyncForAccounts(baseOptions({
      accountIds: ["slot-failing"],
      getRawKeyByAccountId: () => key + secretToken,
      uploaderFactory: () => async () => {
        throw new Error(`failed reading ${absPath} with ${secretToken}`);
      },
      sync: failingSync,
      logger: (ev: Record<string, unknown>) => events.push(ev),
    }));
    assert.equal(result.reason, "completed");
    assert.ok(result.error);
    const dump = JSON.stringify(result) + JSON.stringify(events);
    assert.ok(!dump.includes(absPath), "no absolute path in result/logs");
    assert.ok(!dump.includes(secretToken), "no raw key/token in result/logs");
    assert.ok(!dump.includes(key), "no serialized credential in result/logs");
  });

  it("redacts thrown collect errors and never leaks paths/credentials", async () => {
    const events: Array<Record<string, unknown>> = [];
    const secret = "aor_leaky_refresh_token";
    const result = await scheduleWorkspaceSyncForAccounts(baseOptions({
      collect: async () => { throw new Error(`cannot read C:/__HOME__/secret/file token=${secret}`); },
      logger: (ev: Record<string, unknown>) => events.push(ev),
    }));
    assert.equal(result.reason, "collect_failed");
    assert.ok(result.error);
    const dump = JSON.stringify(result) + JSON.stringify(events);
    assert.ok(!dump.includes("C:/__HOME__/secret/file"));
    assert.ok(!dump.includes(secret));
  });

  it("does not throw when state I/O fails (persistence is best-effort)", async () => {
    const result = await scheduleWorkspaceSyncForAccounts(baseOptions({
      readStateFile: async () => { throw new Error("EACCES reading state"); },
      writeStateFile: async () => { throw new Error("EACCES writing state"); },
      uploaderFactory: () => async () => undefined,
    }));
    assert.equal(result.reason, "completed");
    assert.deepEqual(result.accounts, [account]);
  });

  it("collects exactly once even with multiple accounts", async () => {
    let collectCount = 0;
    const result = await scheduleWorkspaceSyncForAccounts(baseOptions({
      accountIds: ["slot-a", "slot-b"],
      collect: async () => { collectCount += 1; return manifest([{ relPath: "a.ts" }]); },
      uploaderFactory: () => async () => undefined,
    }));
    assert.equal(collectCount, 1);
    assert.equal(result.accounts.length, 2);
  });

  it("never emits absPath/rawKey/token in its own log events", async () => {
    const events: Array<Record<string, unknown>> = [];
    await scheduleWorkspaceSyncForAccounts(baseOptions({
      uploaderFactory: () => async () => undefined,
      logger: (ev: Record<string, unknown>) => events.push(ev),
    }));
    assert.ok(events.length > 0);
    const dump = JSON.stringify(events);
    assert.ok(!dump.includes("C:/projects/demo"), "logged absolute path leaked");
    assert.ok(!dump.includes(key), "logged raw credential leaked");
    assert.ok(!dump.includes("aor_dummy_refresh"), "logged token leaked");
  });
});
