import crypto from "node:crypto";
import type http from "node:http";
import { TASK_LANE_ANCHOR_PROMPT } from "../../aws-quick/scheduled-anchor.js";
import type { SDKModel } from "../../aws-quick/types.js";
import {
  DEFAULT_CODING_AGENT_INSTRUCTIONS,
  type QuickExecutionEngine,
} from "../../core/engine.js";
import type { UpstreamKeyPool } from "../../core/key-pool.js";
import type { GatewayConfig, GatewayStreamEvent } from "../../core/types.js";
import type { ClientGatewayKeyManager } from "../../services/client-keys.js";
import type { ModelAccessController } from "../../services/model-access.js";
import type { AccountQuotaReport } from "../../services/quota-service.js";
import type { RequestTraceLogger } from "../../services/request-logger.js";
import type { UsageLedger } from "../../services/usage-ledger.js";
import type { UsageTracker } from "../../services/usage-tracker.js";
import type { AdminAuthManager } from "../admin-auth.js";

export interface WebAdminContext {
  config: GatewayConfig;
  adminAuth: AdminAuthManager;
  engine: QuickExecutionEngine;
  keyPool: UpstreamKeyPool;
  clientKeys: ClientGatewayKeyManager;
  modelAccess: ModelAccessController;
  usageTracker: UsageTracker;
  usageLedger: UsageLedger;
  traceLogger: RequestTraceLogger;
  modelListFetcher?: (apiKey: string) => Promise<SDKModel[]>;
  sessionRpcFetcher?: typeof fetch;
  onDemandFetcher?: typeof fetch;
  selfUpdateFetcher?: typeof fetch;
  requestSelfUpdateRestart?: () => void;
  syncKeyQuotas: (opts: {
    includeDisabled?: boolean;
    forceRefresh?: boolean;
    bypassCooldown?: boolean;
    includeRecoveryProbes?: boolean;
    includeRescuableAuthProbes?: boolean;
    slotIds?: string[];
  }) => Promise<AccountQuotaReport[]>;
  tapStreamWithTrace: (
    events: AsyncGenerator<GatewayStreamEvent, void, unknown>,
    traceId: string | null,
    clientKeyId?: string
  ) => AsyncGenerator<GatewayStreamEvent, void, unknown>;
  extractClientCredential: (req: http.IncomingMessage) => string;
  readJsonBody: (req: http.IncomingMessage, maxBytes: number) => Promise<unknown>;
  sendJson: (
    res: http.ServerResponse,
    status: number,
    payload: unknown,
    opts?: { allowCors?: boolean; extraHeaders?: Record<string, string> }
  ) => void;
  sendHtml: (res: http.ServerResponse, html: string, nonce?: string) => void;
}

export function shortPromptHash(text: string): string {
  return crypto.createHash("sha256").update(text.trim()).digest("hex").slice(0, 8);
}

export function buildAdminSettingsPayload(keyPool: UpstreamKeyPool) {
  return {
    ...keyPool.getSettings(),
    defaultCustomAgentPrompt: DEFAULT_CODING_AGENT_INSTRUCTIONS,
    defaultCustomAgentPromptHash: shortPromptHash(DEFAULT_CODING_AGENT_INSTRUCTIONS),
    defaultTaskLaneAnchorPrompt: TASK_LANE_ANCHOR_PROMPT,
    defaultTaskLaneAnchorPromptHash: shortPromptHash(TASK_LANE_ANCHOR_PROMPT),
  };
}

export function scheduleEagerEnsureAgents(ctx: WebAdminContext, slotIds: string[]): void {
  const { keyPool, engine } = ctx;
  if (!keyPool.getSettings().autoEnsureCodingAgent || slotIds.length === 0) return;
  const managedMap = new Map(keyPool.allManagedKeys().map((k) => [k.slotId, k]));
  const queue = Array.from(new Set(slotIds.map((id) => keyPool.resolveSlotId(id))))
    .map((id) => managedMap.get(id))
    .filter((m): m is NonNullable<typeof m> => Boolean(m && m.enabled && !m.chatAgentId));
  if (queue.length === 0) return;
  const maxConc = 3;
  let cursor = 0;
  const runNext = async (): Promise<void> => {
    while (cursor < queue.length) {
      const target = queue[cursor++]!;
      await engine.ensureCodingAgentForKey(target.rawKey, target.slotId, keyPool, target.proxyUrl).catch(() => undefined);
    }
  };
  for (let i = 0; i < Math.min(maxConc, queue.length); i += 1) {
    void runNext();
  }
}
