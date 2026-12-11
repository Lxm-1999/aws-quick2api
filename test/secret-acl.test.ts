import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  buildAclDenyArgs,
  denyGroupOnFile,
  denyGroupOnFileSync,
  hardenSecretFiles,
  resolveSecretAclDenyGroup,
  SECRET_FILE_NAMES,
} from "../src/core/secret-acl.js";

describe("secret-acl: deny group resolution", () => {
  it("is unset by default so nothing is denied on a single-user machine", () => {
    assert.equal(resolveSecretAclDenyGroup({}), undefined);
    assert.equal(resolveSecretAclDenyGroup({ GATEWAY_SECRET_ACL_DENY_GROUP: "   " }), undefined);
  });

  it("returns the configured group, bare or machine-qualified", () => {
    assert.equal(
      resolveSecretAclDenyGroup({ GATEWAY_SECRET_ACL_DENY_GROUP: "CodexSandboxUsers" }),
      "CodexSandboxUsers",
    );
    assert.equal(
      resolveSecretAclDenyGroup({ GATEWAY_SECRET_ACL_DENY_GROUP: "DESKTOP-1\\CodexSandboxUsers" }),
      "DESKTOP-1\\CodexSandboxUsers",
    );
  });
});

describe("secret-acl: icacls arguments", () => {
  it("adds a full-control deny ACE for the group on the file", () => {
    assert.deepEqual(buildAclDenyArgs("C:\\gw\\.env", "CodexSandboxUsers"), [
      "C:\\gw\\.env",
      "/deny",
      "CodexSandboxUsers:(F)",
    ]);
  });

  it("keeps a machine-qualified group intact", () => {
    assert.deepEqual(buildAclDenyArgs("C:\\gw\\.env", "MACHINE\\Group"), [
      "C:\\gw\\.env",
      "/deny",
      "MACHINE\\Group:(F)",
    ]);
  });

  it("never sets inheritance flags: the ACE is for one file, not its children", () => {
    const args = buildAclDenyArgs("C:\\gw\\.env", "G");
    assert.equal(
      args.some((a) => a.includes("(OI)") || a.includes("(CI)")),
      false,
    );
  });
});

describe("secret-acl: hardening is Windows-only and best-effort", () => {
  it("covers every secret-bearing file the gateway writes", () => {
    for (const name of [
      ".env",
      "admin-password.json",
      "admin-session.key",
      "gateway-keys.json",
      "pool-state.json",
    ]) {
      assert.ok(SECRET_FILE_NAMES.includes(name), `${name} must be in SECRET_FILE_NAMES`);
    }
  });

  it("denyGroupOnFile resolves false off Windows instead of throwing", async () => {
    if (process.platform === "win32") {
      // On Windows the call runs; a nonexistent path makes icacls fail, which still resolves false.
      assert.equal(await denyGroupOnFile("C:\\definitely-missing\\x.env", "NoSuchGroupXyz"), false);
      return;
    }
    assert.equal(await denyGroupOnFile("/tmp/x.env", "G"), false);
  });

  it("denyGroupOnFileSync resolves false off Windows instead of throwing", () => {
    if (process.platform === "win32") {
      assert.equal(denyGroupOnFileSync("C:/definitely-missing/x.env", "NoSuchGroupXyz"), false);
      return;
    }
    assert.equal(denyGroupOnFileSync("/tmp/x.env", "G"), false);
  });

  it("denyGroupOnFileSync is a no-op without a group", () => {
    assert.equal(denyGroupOnFileSync("C:/x.env", ""), false);
  });

  it("hardenSecretFiles is a no-op without a group", async () => {
    assert.deepEqual(await hardenSecretFiles(process.cwd(), undefined), []);
  });
});

/**
 * The OOB attachment upload used a hard-coded 60s. With the session ledger restoring history a single
 * turn can offload several hundred KB, and the upload then failed as a 504 the client cannot retry past
 * (the next attempt offloads the same payload). Measured: five such 504s in six minutes.
 */
describe("attachment upload timeout", () => {
  it("defaults to 180s and honours ATTACHMENT_UPLOAD_TIMEOUT_MS", async () => {
    const { resolveAttachmentUploadTimeoutMs } = await import("../src/aws-quick/oauth-attachments.js");
    assert.equal(resolveAttachmentUploadTimeoutMs({}), 180_000);
    assert.equal(resolveAttachmentUploadTimeoutMs({ ATTACHMENT_UPLOAD_TIMEOUT_MS: "240000" }), 240_000);
  });

  it("clamps to a sane range instead of trusting the environment", async () => {
    const { resolveAttachmentUploadTimeoutMs } = await import("../src/aws-quick/oauth-attachments.js");
    assert.equal(resolveAttachmentUploadTimeoutMs({ ATTACHMENT_UPLOAD_TIMEOUT_MS: "1" }), 10_000);
    assert.equal(resolveAttachmentUploadTimeoutMs({ ATTACHMENT_UPLOAD_TIMEOUT_MS: "99999999" }), 600_000);
    assert.equal(resolveAttachmentUploadTimeoutMs({ ATTACHMENT_UPLOAD_TIMEOUT_MS: "abc" }), 180_000);
  });
});

describe("upload signal budget", () => {
  it("derives the outer abort signal from the same knob as the inner request", async () => {
    const { resolveUploadSignalTimeoutMs } = await import("../src/core/turn-attachment-builder.js");
    // Default 180s inner: the outer signal must sit ahead of it, or it wins and the inner value is moot.
    assert.equal(resolveUploadSignalTimeoutMs("binary", {}), 210_000);
    assert.equal(resolveUploadSignalTimeoutMs("oobText", {}), 225_000);
    assert.ok(resolveUploadSignalTimeoutMs("binary", {}) > 180_000);
    assert.ok(resolveUploadSignalTimeoutMs("oobText", {}) > resolveUploadSignalTimeoutMs("binary", {}));
  });

  it("tracks an override and clamps like the inner timeout", async () => {
    const { resolveUploadSignalTimeoutMs } = await import("../src/core/turn-attachment-builder.js");
    assert.equal(resolveUploadSignalTimeoutMs("binary", { ATTACHMENT_UPLOAD_TIMEOUT_MS: "240000" }), 270_000);
    assert.equal(resolveUploadSignalTimeoutMs("binary", { ATTACHMENT_UPLOAD_TIMEOUT_MS: "1" }), 40_000);
    assert.equal(resolveUploadSignalTimeoutMs("oobText", { ATTACHMENT_UPLOAD_TIMEOUT_MS: "99999999" }), 645_000);
  });
});

/**
 * The request-trace ring held a fixed 100 records — roughly sixteen minutes of a busy session — so a
 * failure seen later had already rotated out and could not be attributed.
 */
describe("request trace ring size", () => {
  it("defaults to 500 and honours REQUEST_TRACE_RING_SIZE", async () => {
    const { resolveTraceRingSize } = await import("../src/services/request-logger.js");
    assert.equal(resolveTraceRingSize({}), 500);
    assert.equal(resolveTraceRingSize({ REQUEST_TRACE_RING_SIZE: "1200" }), 1200);
  });

  it("clamps to a sane range instead of trusting the environment", async () => {
    const { resolveTraceRingSize } = await import("../src/services/request-logger.js");
    assert.equal(resolveTraceRingSize({ REQUEST_TRACE_RING_SIZE: "1" }), 20);
    assert.equal(resolveTraceRingSize({ REQUEST_TRACE_RING_SIZE: "999999" }), 5_000);
    assert.equal(resolveTraceRingSize({ REQUEST_TRACE_RING_SIZE: "abc" }), 500);
  });
});
