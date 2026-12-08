import type http from "node:http";
import path from "node:path";
import type { GatewayConfig } from "../../core/types.js";
import {
  applySelfUpdate,
  getSelfUpdateCapability,
  isSelfUpdateInProgress,
  rollbackSelfUpdate,
} from "../../services/self-updater.js";
import { checkLatestVersion } from "../../services/update-checker.js";
import type { WebAdminContext } from "./route-helpers.js";

function resolveEffectiveUpdatesDataDir(config: GatewayConfig): string {
  return (
    process.env.AWS_QUICK_UPDATES_DATA_DIR?.trim() ||
    config.dataDir ||
    path.resolve(process.cwd(), "data")
  );
}

export async function tryHandleAdminUpgradeRoutes(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  route: string,
  ctx: WebAdminContext,
): Promise<boolean> {
  const { config, sendJson } = ctx;

  if (route === "/v1/admin/version" && req.method === "GET") {
    const force = new URL(req.url || "/", "http://localhost").searchParams.get("force") === "1";
    const info = await checkLatestVersion(force);
    const effectiveDataDir = resolveEffectiveUpdatesDataDir(config);
    sendJson(res, 200, {
      ok: true,
      ...info,
      selfUpdate: getSelfUpdateCapability({ dataDir: effectiveDataDir }),
      updateInProgress: isSelfUpdateInProgress(),
    });
    return true;
  }

  if (route === "/v1/admin/update/apply" && req.method === "POST") {
    const effectiveDataDir = resolveEffectiveUpdatesDataDir(config);
    const result = await applySelfUpdate({
      dataDir: effectiveDataDir,
      fetcher: ctx.selfUpdateFetcher,
    });
    sendJson(res, 200, result);
    if (result.willRestart && ctx.requestSelfUpdateRestart) {
      setImmediate(() => ctx.requestSelfUpdateRestart?.());
    }
    return true;
  }

  if (route === "/v1/admin/update/rollback" && req.method === "POST") {
    const effectiveDataDir = resolveEffectiveUpdatesDataDir(config);
    const result = rollbackSelfUpdate({ dataDir: effectiveDataDir });
    sendJson(res, 200, result);
    if (result.willRestart && ctx.requestSelfUpdateRestart) {
      setImmediate(() => ctx.requestSelfUpdateRestart?.());
    }
    return true;
  }

  return false;
}
