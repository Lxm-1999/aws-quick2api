import { realpathSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

function canonical(p: string): string {
  let resolved: string;
  try {
    resolved = realpathSync(p);
  } catch {
    resolved = path.resolve(p);
  }
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

/** pm2 runs the real script through its own container (argv[1] = ProcessContainerFork.js / ProcessContainer.js). */
const PM2_CONTAINER_RE = /^ProcessContainer(Fork)?\.js$/i;

/**
 * True when the module at `metaUrl` is this process's entry point.
 *
 * Direct run: `argv[1]` is the module. Under pm2 `argv[1]` is the container script and the real
 * entry is in `pm_exec_path`; that variable is honoured ONLY when `argv[1]` is a pm2 container, because
 * children forked by bootstrap inherit `pm_exec_path` (= bootstrap.js) while their own `argv[1]` is server.js.
 */
export function isEntryModule(
  metaUrl: string,
  argv1: string | undefined = process.argv[1],
  pmExecPath: string | undefined = process.env.pm_exec_path,
): boolean {
  if (!argv1) return false;
  const self = canonical(fileURLToPath(metaUrl));
  if (self === canonical(argv1)) return true;
  if (pmExecPath && PM2_CONTAINER_RE.test(path.basename(argv1))) {
    return self === canonical(pmExecPath);
  }
  return false;
}
