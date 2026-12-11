import { execFile, execFileSync } from "node:child_process";

/**
 * Windows ACL hardening for the gateway's secret-bearing files.
 *
 * `chmodSync(path, 0o600)` — used throughout `config.ts` / `pool-state-store.ts` — is a no-op on
 * Windows: Node maps POSIX permission bits onto the read-only attribute and leaves the NTFS DACL
 * untouched. Every file the gateway writes therefore inherits whatever the project directory grants,
 * and a `CodexSandboxUsers`-style group granted `ReadAndExecute` on that directory can read `.env`
 * (all OAuth credentials), `gateway-keys.json`, `pool-state.json` and the admin password.
 *
 * `GATEWAY_SECRET_ACL_DENY_GROUP` used to name the group to deny, but its only reader (a chmod
 * helper) is gone from `src/`, so the protection silently stopped running. This module restores it:
 * an explicit deny ACE for the configured group, applied with `icacls` so it survives the atomic
 * rename the writers perform.
 *
 * A deny ACE beats the inherited allow ACE in Windows' evaluation order, so the group loses access
 * even while the directory keeps granting it — which is what lets the rest of the repository
 * (`node_modules`, `dist`) stay readable to the same sandbox.
 */

/** Files that must never be readable by an untrusted local group. */
export const SECRET_FILE_NAMES: readonly string[] = [
  ".env",
  "admin-password.json",
  "admin-session.key",
  "gateway-keys.json",
  "pool-state.json",
  "account-identities.json",
  "usage-ledger.json",
  "session-ledger.json",
  "request-traces.json",
  "model-access.json",
];

/**
 * Resolves the group to deny, from `GATEWAY_SECRET_ACL_DENY_GROUP`.
 * Accepts a bare name (`CodexSandboxUsers`) or a qualified one (`MACHINE\CodexSandboxUsers`).
 */
export function resolveSecretAclDenyGroup(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const raw = env.GATEWAY_SECRET_ACL_DENY_GROUP?.trim();
  return raw || undefined;
}

/** Builds the `icacls` arguments that add a deny ACE for `group` on `file`. */
export function buildAclDenyArgs(file: string, group: string): string[] {
  // `(OI)(CI)` would inherit to children; a file needs no inheritance flags.
  return [file, "/deny", `${group}:(F)`];
}

/**
 * Adds a deny ACE for `group` on `file`. Resolves `true` when the ACE is present afterwards.
 * Never throws: ACL hardening is best-effort and must not fail a request.
 */
export function denyGroupOnFile(file: string, group: string): Promise<boolean> {
  if (process.platform !== "win32" || !group) return Promise.resolve(false);
  return new Promise((resolve) => {
    execFile("icacls", buildAclDenyArgs(file, group), { windowsHide: true }, (err) => {
      resolve(!err);
    });
  });
}

/**
 * Blocking form of `denyGroupOnFile`, for callers that must leave the file hardened before they return.
 *
 * The async form is fine at startup, but not on a write path: a secret file rewritten several times in
 * quick succession (the pool mirror and the client-key store both flush per request) can have its ACE
 * re-applied out of order, and the last `icacls` to finish is not necessarily the one for the current
 * file. Measured: `.env` lost its deny ACE between two writes. A synchronous call cannot interleave.
 */
export function denyGroupOnFileSync(file: string, group: string): boolean {
  if (process.platform !== "win32" || !group) return false;
  try {
    execFileSync("icacls", buildAclDenyArgs(file, group), { windowsHide: true, stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

/**
 * Applies the deny ACE to every secret file that exists under `dir`.
 * Returns the file names that were hardened, for logging.
 */
export async function hardenSecretFiles(
  dir: string,
  group: string | undefined = resolveSecretAclDenyGroup(),
): Promise<string[]> {
  if (process.platform !== "win32" || !group) return [];
  const { existsSync } = await import("node:fs");
  const path = await import("node:path");
  const hardened: string[] = [];
  for (const name of SECRET_FILE_NAMES) {
    const file = path.join(dir, name);
    if (!existsSync(file)) continue;
    if (await denyGroupOnFile(file, group)) hardened.push(name);
  }
  return hardened;
}
