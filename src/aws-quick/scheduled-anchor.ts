import type { OAuthCredential } from "./oauth-client.js";
import {
  callOAuthQbsEvent,
  listOAuthRunThreadIds,
  listOAuthStoreSessions,
  purgeDeletedOAuthSessions,
  softDeleteOAuthSession,
} from "./oauth-client.js";

export { listOAuthRunThreadIds, listOAuthStoreSessions, purgeDeletedOAuthSessions, softDeleteOAuthSession };

/**
 * Scheduled-agent anchor management for the experimental **task lane** (`quick-opus55`).
 *
 * Overview
 * --------
 * AWS Quick resolves upstream models based on the conversation thread scope:
 *   - `user-conversation` scope (`thread_id = "<uuid>"`) -> standard chat lane
 *   - `task_stream` scope (`thread_id = "scheduled-<agent-id>--<suffix>"`) -> task-stream lane
 *     (currently observed to route `agent_mode: "smart"` to `us.anthropic.claude-opus-5-5`;
 *     actual served model is determined by AWS Quick server-side routing policy)
 *
 * This experimental lane is disabled by default (`TASK_LANE_ENABLED=false`) and requires one
 * visible, enabled `scheduled` anchor agent per OAuth account to namespace its threads.
 *
 * Operational constraints:
 *   - the anchor agent must exist with `type: "scheduled"`, `enabled: true`, and `visible: true`
 *     at request time (`visible: false` fails with "This scheduled task no longer exists")
 *   - `schedule.interval.minutes`: < 60 may be any value >= 15, >= 60 must be a whole number of
 *     hours and <= 1440. We use 1380 (23h) to minimize background triggers.
 *   - Note: `purgeDeletedOAuthSessions(..., 0)` is account-wide and clears all soft-deleted
 *     sessions in the account's cloud trash (including sessions deleted in the official app).
 *
 * All RPCs go over the existing OAuth `qbs-event` HTTP bridge (`api/ws-rpc`), so no extra
 * WebSocket is dialed and no new transport code is needed.
 */

export const TASK_LANE_ANCHOR_DEFAULT_NAME = "q2a-opus-anchor";
const ANCHOR_INTERVAL_MINUTES = 1380;
export const TASK_LANE_ANCHOR_PROMPT =
  "You are a helpful, precise assistant. Follow the user's requested output format concisely and accurately, including structured `<tool_call>` JSON blocks when requested by the caller's parser. If triggered on a schedule with no user request, reply with OK.";

export interface ScheduledAgentRecord {
  id: string;
  name?: string;
  type?: string;
  model?: string;
  visible?: boolean;
  enabled?: boolean;
  useMemory?: boolean;
  promptOverride?: string;
  toolPolicyDefault?: string;
  skillMode?: string;
  /** Server-side `thinking_effort` (`off|low|medium|high|max`), when the upstream list frame exposes it. */
  thinkingEffort?: string;
}

export interface EnsuredScheduledAnchor {
  agentId: string;
  name: string;
  created: boolean;
  repaired: boolean;
}

interface RawFrame {
  type?: string;
  payload?: Record<string, unknown>;
}

function readBool(raw: unknown): boolean {
  if (raw === true || raw === "true") return true;
  return false;
}

function readOptionalBool(raw: unknown): boolean | undefined {
  if (raw === true) return true;
  if (raw === false) return false;
  if (typeof raw === "string") {
    const norm = raw.trim().toLowerCase();
    if (norm === "true") return true;
    if (norm === "false") return false;
  }
  return undefined;
}

function asRecord(raw: unknown): Record<string, unknown> | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  return raw as Record<string, unknown>;
}

/** Unwraps `api_response` / `{body}` envelopes and returns the `frames` array of a `ws-rpc` call. */
function extractFrames(data: unknown): RawFrame[] {
  let cur: unknown = data;
  for (let i = 0; i < 4; i += 1) {
    if (typeof cur === "string") {
      try {
        cur = JSON.parse(cur);
      } catch {
        return [];
      }
      continue;
    }
    const rec = asRecord(cur);
    if (!rec) return [];
    if (Array.isArray(rec.frames)) return rec.frames as RawFrame[];
    if ("body" in rec) {
      cur = rec.body;
      continue;
    }
    return [];
  }
  return [];
}

async function callRpc(
  cred: OAuthCredential,
  proxyUrl: string | undefined,
  frame: Record<string, unknown>,
): Promise<RawFrame[]> {
  const data = await callOAuthQbsEvent(cred, "api/ws-rpc", "POST", frame, proxyUrl);
  return extractFrames(data);
}

export interface ScheduledAgentsListResult {
  agents: ScheduledAgentRecord[];
  /** True when upstream indicated additional pages (`has_more` / `next_token` / `cursor`) that were not fetched. */
  truncated: boolean;
}

export async function listScheduledAgentsDetailed(
  cred: OAuthCredential,
  proxyUrl?: string,
): Promise<ScheduledAgentsListResult> {
  const frames = await callRpc(cred, proxyUrl, { type: "get_agent_configs", payload: {} });
  const out: ScheduledAgentRecord[] = [];
  let sawAgentConfigs = false;
  let truncated = false;
  for (const frame of frames) {
    if (frame?.type === "error") {
      const errPayload = asRecord(frame.payload);
      const errMsg =
        (typeof errPayload?.message === "string" && errPayload.message.trim()) ||
        (typeof errPayload?.error === "string" && errPayload.error.trim()) ||
        "upstream ws-rpc error frame";
      throw new Error(`get_agent_configs failed: ${errMsg}`);
    }
    if (frame?.type !== "agent_configs") continue;
    const payload = asRecord(frame.payload) ?? {};
    const agents = payload.agents;
    if (!Array.isArray(agents)) continue;
    sawAgentConfigs = true;
    const totalCount = Number(payload.total ?? payload.total_count);
    const explicitHasMore = readOptionalBool(payload.has_more) ?? readOptionalBool(payload.hasMore);
    if (
      explicitHasMore === true ||
      (typeof payload.next_token === "string" && payload.next_token.trim().length > 0) ||
      (typeof payload.nextToken === "string" && payload.nextToken.trim().length > 0) ||
      (typeof payload.cursor === "string" && payload.cursor.trim().length > 0) ||
      (typeof payload.next_cursor === "string" && payload.next_cursor.trim().length > 0) ||
      (Number.isFinite(totalCount) && totalCount > agents.length) ||
      (agents.length >= 50 && explicitHasMore !== false)
    ) {
      truncated = true;
    }
    for (const item of agents) {
      const rec = asRecord(item);
      if (!rec) continue;
      const id = typeof rec.id === "string" ? rec.id.trim() : "";
      if (!id) continue;
      const toolPolicyRec = asRecord(rec.tool_policy);
      out.push({
        id,
        name: typeof rec.name === "string" ? rec.name : undefined,
        type: typeof rec.type === "string" ? rec.type : undefined,
        model: typeof rec.model === "string" ? rec.model : undefined,
        visible: readBool(rec.visible),
        enabled: readBool(rec.enabled),
        useMemory: readOptionalBool(rec.use_memory),
        promptOverride: typeof rec.prompt_override === "string" ? rec.prompt_override : undefined,
        toolPolicyDefault: typeof toolPolicyRec?.default === "string" ? toolPolicyRec.default : undefined,
        skillMode: typeof rec.skill_mode === "string" ? rec.skill_mode : undefined,
        thinkingEffort:
          typeof rec.thinking_effort === "string" && rec.thinking_effort.trim()
            ? rec.thinking_effort.trim().toLowerCase()
            : undefined,
      });
    }
  }
  if (!sawAgentConfigs) {
    throw new Error("get_agent_configs returned no valid agent_configs frame");
  }
  return { agents: out, truncated };
}

export async function listScheduledAgents(
  cred: OAuthCredential,
  proxyUrl?: string,
): Promise<ScheduledAgentRecord[]> {
  const { agents } = await listScheduledAgentsDetailed(cred, proxyUrl);
  return agents;
}

const ANCHOR_EFFORT_VALUES = ["off", "low", "medium", "high", "max"] as const;
type AnchorEffort = (typeof ANCHOR_EFFORT_VALUES)[number];
const DEFAULT_ANCHOR_EFFORT: AnchorEffort = "max";

/**
 * Resolves the anchor's wanted `thinking_effort` from `TASK_LANE_ANCHOR_EFFORT` (read per call so hot updates apply).
 * Unset/blank -> `max`. `off` or any invalid value -> `off` with `sync: false` (legacy behavior: never force-modify
 * an existing anchor's effort; newly created anchors still get `off`).
 */
export function resolveAnchorThinkingEffort(): { effort: AnchorEffort; sync: boolean } {
  const raw = process.env.TASK_LANE_ANCHOR_EFFORT?.trim().toLowerCase();
  if (!raw) return { effort: DEFAULT_ANCHOR_EFFORT, sync: true };
  if (raw !== "off" && (ANCHOR_EFFORT_VALUES as readonly string[]).includes(raw)) {
    return { effort: raw as AnchorEffort, sync: true };
  }
  return { effort: "off", sync: false };
}

async function createAnchorAgent(
  cred: OAuthCredential,
  proxyUrl: string | undefined,
  name: string,
  promptOverride: string,
  thinkingEffort: AnchorEffort,
): Promise<string | undefined> {
  const frames = await callRpc(cred, proxyUrl, {
    type: "create_agent",
    payload: {
      type: "scheduled",
      name,
      enabled: true,
      model: "smart",
      thinking_effort: thinkingEffort,
      prompt_override: promptOverride,
      use_memory: false,
      schedule: {
        type: "interval",
        minutes: ANCHOR_INTERVAL_MINUTES,
        timezone: "Asia/Shanghai",
        locale: "en-US",
      },
      tool_policy: { rules: [], default: "deny" },
      skill_mode: "none",
      // `visible` MUST be true: the server refuses to continue a thread whose anchor is
      // not visible at request time (verified: "This scheduled task no longer exists…").
      visible: true,
      ephemeral: false,
      pre_resolved_skills: [],
      triggers: [],
    },
  });
  for (const frame of frames) {
    if (frame?.type !== "agent_config_updated") continue;
    const payload = asRecord(frame.payload) ?? {};
    if (payload.success === false) continue;
    const agent = asRecord(payload.agent) ?? {};
    const id = typeof agent.id === "string" ? agent.id.trim() : "";
    if (id) return id;
  }
  return undefined;
}

async function updateAnchorAgent(
  cred: OAuthCredential,
  proxyUrl: string | undefined,
  agentId: string,
  updates: Record<string, unknown>,
): Promise<boolean> {
  const frames = await callRpc(cred, proxyUrl, {
    type: "update_agent_config",
    payload: { agent_id: agentId, updates },
  });
  for (const frame of frames) {
    if (frame?.type !== "agent_config_updated") continue;
    const payload = asRecord(frame.payload) ?? {};
    if (payload.success === true) return true;
  }
  return false;
}

export async function deleteScheduledAgent(
  cred: OAuthCredential,
  proxyUrl: string | undefined,
  agentId: string,
): Promise<boolean> {
  const frames = await callRpc(cred, proxyUrl, {
    type: "delete_agent",
    payload: { agent_id: agentId },
  });
  for (const frame of frames) {
    if (frame?.type !== "agent_config_updated") continue;
    if ((asRecord(frame.payload) ?? {}).success === true) return true;
  }
  return false;
}

const anchorCache = new Map<string, Promise<EnsuredScheduledAnchor>>();

let anchorCacheEpoch = 0;

function anchorCacheKey(cred: OAuthCredential): string {
  return `${cred.wsHost}::${cred.clientId}`;
}

export function clearAllScheduledAnchorCaches(): void {
  anchorCacheEpoch += 1;
  anchorCache.clear();
}

/**
 * Returns a usable scheduled anchor for this account, creating or repairing one if needed.
 * Cached per (wsHost, clientId); failures are evicted so the next call retries.
 */
export async function ensureScheduledAnchor(
  cred: OAuthCredential,
  proxyUrl?: string,
  opts?: { name?: string; refresh?: boolean; promptOverride?: string },
): Promise<EnsuredScheduledAnchor> {
  const key = anchorCacheKey(cred);
  if (opts?.refresh) {
    anchorCacheEpoch += 1;
    anchorCache.delete(key);
  }
  const cached = anchorCache.get(key);
  if (cached) return cached;

  const startEpoch = anchorCacheEpoch;
  const targetPrompt =
    opts?.promptOverride?.trim() ||
    process.env.TASK_LANE_ANCHOR_PROMPT?.trim() ||
    TASK_LANE_ANCHOR_PROMPT;
  const { effort: targetEffort, sync: syncEffort } = resolveAnchorThinkingEffort();

  let pending!: Promise<EnsuredScheduledAnchor>;
  pending = (async (): Promise<EnsuredScheduledAnchor> => {
    const wanted = opts?.name?.trim() || process.env.TASK_LANE_ANCHOR_NAME?.trim() || TASK_LANE_ANCHOR_DEFAULT_NAME;
    const agents = await listScheduledAgents(cred, proxyUrl);
    const scheduled = agents.filter((a) => a.type === "scheduled");

    const byName = scheduled.find((a) => (a.name || "").trim() === wanted);
    const legacy = scheduled.find((a) => /^opus-proxy-slot0$/.test((a.name || "").trim()));
    const chosen = byName ?? legacy;

    if (chosen) {
      const promptMatches = (chosen.promptOverride || "").trim() === targetPrompt;
      const memoryDisabled = chosen.useMemory === false;
      const toolPolicyHardened = chosen.toolPolicyDefault === undefined || chosen.toolPolicyDefault === "deny";
      const skillModeHardened = chosen.skillMode === undefined || chosen.skillMode === "none";
      const hardened = memoryDisabled && toolPolicyHardened && skillModeHardened;
      const effortMismatch = syncEffort && chosen.thinkingEffort !== targetEffort;
      const ok =
        chosen.visible === true && chosen.enabled === true && promptMatches && hardened && !effortMismatch;
      if (ok) return { agentId: chosen.id, name: chosen.name || wanted, created: false, repaired: false };
      // If an admin hot-updated `TASK_LANE_ANCHOR_PROMPT` while `listScheduledAgents` was in flight,
      // abort updating the cloud anchor with our stale `targetPrompt` so we never clobber the newer prompt
      // (unless `use_memory` is not explicitly false or policy/skill hardening is missing, which must always be repaired).
      if (anchorCacheEpoch !== startEpoch) {
        if (chosen.visible === true && chosen.enabled === true && hardened) {
          return { agentId: chosen.id, name: chosen.name || wanted, created: false, repaired: false };
        }
      }
      const baseOk = chosen.visible === true && chosen.enabled === true && promptMatches && hardened;
      const updates: Record<string, unknown> = baseOk
        ? {}
        : {
            visible: true,
            enabled: true,
            use_memory: false,
            tool_policy: { rules: [], default: "deny" },
            skill_mode: "none",
            prompt_override: targetPrompt,
          };
      if (effortMismatch) updates.thinking_effort = targetEffort;
      const repaired = await updateAnchorAgent(cred, proxyUrl, chosen.id, updates);
      if (repaired) {
        return { agentId: chosen.id, name: chosen.name || wanted, created: false, repaired: true };
      }
      if (chosen.visible === true && chosen.enabled === true && hardened) {
        // Prompt upgrade best-effort failed, but the anchor is still usable for this turn.
        // Evict cache so the next request retries the `prompt_override` upgrade cleanly.
        if (anchorCache.get(key) === pending) anchorCache.delete(key);
        return { agentId: chosen.id, name: chosen.name || wanted, created: false, repaired: false };
      }
      throw new Error(
        !memoryDisabled
          ? chosen.useMemory === true
            ? `scheduled anchor ${chosen.id} has use_memory=true and could not be disabled`
            : `scheduled anchor ${chosen.id} has unverified use_memory (expected false) and could not be disabled`
          : !toolPolicyHardened || !skillModeHardened
            ? `scheduled anchor ${chosen.id} has non-deny tool_policy/skill_mode and could not be hardened`
            : `scheduled anchor ${chosen.id} exists but could not be made visible/enabled`,
      );
    }

    const createdId = await createAnchorAgent(cred, proxyUrl, wanted, targetPrompt, targetEffort);
    if (!createdId) throw new Error("create_agent returned no agent id for the scheduled anchor");
    return { agentId: createdId, name: wanted, created: true, repaired: false };
  })();

  anchorCache.set(key, pending);
  try {
    const res = await pending;
    if (anchorCacheEpoch !== startEpoch && anchorCache.get(key) === pending) {
      anchorCache.delete(key);
    }
    return res;
  } catch (err) {
    if (anchorCache.get(key) === pending) anchorCache.delete(key);
    throw err;
  }
}

export function forgetScheduledAnchor(cred: OAuthCredential): void {
  anchorCacheEpoch += 1;
  anchorCache.delete(anchorCacheKey(cred));
}

// ---- Task-lane debounced purge & async thread retirement ----

const DEFAULT_PURGE_DEBOUNCE_MS = 30_000;
const pendingPurgeTimers = new Map<string, { timer: NodeJS.Timeout; cred: OAuthCredential; proxyUrl?: string }>();

/**
 * Schedules a debounced per-account `POST store/sessions/purge {"max_age_days":0}` so
 * multiple soft-deletes coalesce into a single purge call instead of spamming upstream.
 */
export function scheduleOAuthSessionPurge(
  cred: OAuthCredential,
  proxyUrl?: string,
  delayMs = DEFAULT_PURGE_DEBOUNCE_MS,
): void {
  const key = anchorCacheKey(cred);
  if (pendingPurgeTimers.has(key)) return;
  const baseDelay = Number.isFinite(delayMs) ? Math.max(1_000, Math.trunc(delayMs)) : DEFAULT_PURGE_DEBOUNCE_MS;
  const jitterMs = baseDelay >= DEFAULT_PURGE_DEBOUNCE_MS ? Math.floor(Math.random() * 10_000) : 0;
  const safeDelay = baseDelay + jitterMs;
  const timer = setTimeout(() => {
    pendingPurgeTimers.delete(key);
    void purgeDeletedOAuthSessions(cred, 0, proxyUrl).catch((err) => {
      console.warn(
        JSON.stringify({
          event: "task_lane_purge_failed",
          message: err instanceof Error ? err.message.slice(0, 200) : String(err).slice(0, 200),
        }),
      );
    });
  }, safeDelay);
  timer.unref?.();
  pendingPurgeTimers.set(key, { timer, cred, proxyUrl });
}

/**
 * Immediately triggers and awaits any pending debounced purges (used during graceful shutdown).
 */
export async function flushScheduledPurges(
  extraAccounts?: Array<{ cred: OAuthCredential; proxyUrl?: string }>,
  timeoutMs = 5_000,
): Promise<void> {
  const byAccount = new Map<string, { cred: OAuthCredential; proxyUrl?: string }>();
  const entries = [...pendingPurgeTimers.entries()];
  pendingPurgeTimers.clear();
  for (const [key, entry] of entries) {
    clearTimeout(entry.timer);
    byAccount.set(key, { cred: entry.cred, proxyUrl: entry.proxyUrl });
  }
  if (extraAccounts) {
    for (const item of extraAccounts) {
      byAccount.set(anchorCacheKey(item.cred), item);
    }
  }
  if (byAccount.size === 0) return;
  const work = Promise.allSettled(
    [...byAccount.values()].map((item) => purgeDeletedOAuthSessions(item.cred, 0, item.proxyUrl)),
  );
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      work,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, timeoutMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Best-effort async retirement of a `scheduled-*` thread: soft-delete immediately and
 * schedule a debounced hard-purge (`max_age_days: 0`). Never throws.
 */
export function retireOAuthTaskSessionAsync(
  cred: OAuthCredential,
  sessionId: string,
  proxyUrl?: string,
): void {
  const cleanId = sessionId.trim();
  if (!cleanId) return;
  void softDeleteOAuthSession(cred, cleanId, proxyUrl)
    .then(() => {
      scheduleOAuthSessionPurge(cred, proxyUrl);
    })
    .catch((err) => {
      console.warn(
        JSON.stringify({
          event: "task_lane_retire_delete_failed",
          threadId: cleanId,
          message: err instanceof Error ? err.message.slice(0, 200) : String(err).slice(0, 200),
        }),
      );
    });
}

/**
 * Parses AWS Quick run timestamps (which are UTC ISO-8601 strings, often without a trailing `Z`,
 * e.g. `"2026-12-03T11:44:21.888459"`) into epoch milliseconds. Returns `null` if invalid.
 */
export function parseQuickUtcTimestamp(raw: unknown): number | null {
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) {
    return raw < 1e12 ? raw * 1000 : raw;
  }
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const hasZone = /(?:Z|[+-]\d{2}:?\d{2})$/i.test(trimmed);
  const iso = hasZone ? trimmed : `${trimmed}Z`;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : null;
}

/**
 * Pure filter selecting expired orphan `scheduled-<anchorAgentId>--*` thread IDs from `api/runs`.
 * Triple safety fence:
 *   1. Strictly matches ONLY our anchor's thread prefix (`scheduled-<anchorAgentId>--`).
 *   2. Skips any thread currently tracked in-memory (`isTracked(tid) === true`, protecting active hot stateful sessions).
 *   3. Skips any thread without a valid timestamp or newer than `minAgeMs` (at least 30 min idle).
 */
export function selectExpiredOrphanAnchorRunIds(
  rawRuns: unknown,
  anchorAgentId: string,
  opts: {
    minAgeMs: number;
    now?: number;
    maxDelete?: number;
    isTracked?: (threadId: string) => boolean;
  },
): string[] {
  const cleanAnchor = anchorAgentId.trim();
  if (!cleanAnchor) return [];
  const prefix = `scheduled-${cleanAnchor}--`;
  const now = opts.now ?? Date.now();
  const minAgeMs = Math.max(60_000, Math.trunc(opts.minAgeMs));
  const maxDelete = Math.max(1, Math.trunc(opts.maxDelete ?? 20));

  const rec = asRecord(rawRuns);
  const list = Array.isArray(rawRuns)
    ? rawRuns
    : Array.isArray(rec?.runs)
      ? rec.runs
      : Array.isArray(rec?.items)
        ? rec.items
        : [];

  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of list) {
    if (out.length >= maxDelete) break;
    const row = asRecord(item);
    if (!row) continue;
    const tid = String(row.thread_id || row.session_id || row.id || "").trim();
    if (!tid || !tid.startsWith(prefix) || seen.has(tid)) continue;
    if (row.deleted_at !== undefined && row.deleted_at !== null) continue;
    if (opts.isTracked?.(tid)) continue;
    const ts = parseQuickUtcTimestamp(row.updated_at ?? row.started_at ?? row.created_at);
    if (ts === null) continue;
    if (now - ts < minAgeMs) continue;
    seen.add(tid);
    out.push(tid);
  }
  return out;
}

const SCHEDULED_TASK_THREAD_RE = /^scheduled-(task-[a-z0-9-]+?)--/i;

/**
 * Pure filter selecting backing `store/sessions` task-thread IDs safe to delete during manual
 * `clear-cloud-sessions`:
 *   - Class A: all `scheduled-<gatewayAnchorId>--*` threads owned by this gateway's anchors.
 *   - Class B (ONLY when `aliveScheduledAgentIds` is provided from a complete, non-truncated
 *     `listScheduledAgentsDetailed` call): dead-anchor orphans matching `scheduled-task-<id>--*`
 *     whose `<id>` is no longer in `aliveScheduledAgentIds` (parent task already deleted, invisible
 *     to `api/runs` & desktop UI).
 *
 * Strictly exempts `home`, non-task sessions, AWS built-in agents (`scheduled-feed-agent*`,
 * `scheduled-profile-synthesis-agent*`), and any still-alive user-created scheduled task.
 */
export function selectStoreSessionTaskIdsForManualClear(
  rawSessions: unknown,
  opts: {
    gatewayAnchorIds: readonly string[];
    aliveScheduledAgentIds?: ReadonlySet<string>;
  },
): string[] {
  const rec = asRecord(rawSessions);
  const list = Array.isArray(rawSessions)
    ? rawSessions
    : Array.isArray(rec?.sessions)
      ? rec.sessions
      : Array.isArray(rec?.items)
        ? rec.items
        : [];
  const gatewayPrefixesLower = opts.gatewayAnchorIds
    .map((id) => id.trim().toLowerCase())
    .filter(Boolean)
    .map((id) => `scheduled-${id}--`);
  const aliveIdsLower = opts.aliveScheduledAgentIds
    ? new Set(
        [...opts.aliveScheduledAgentIds]
          .map((id) => id.trim().toLowerCase())
          .filter(Boolean),
      )
    : undefined;

  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of list) {
    const row = asRecord(item);
    if (!row) continue;
    if (row.deleted_at !== undefined && row.deleted_at !== null) continue;
    const id = typeof row.id === "string" ? row.id.trim() : "";
    const idLower = id.toLowerCase();
    if (!id || idLower === "home" || seen.has(id)) continue;
    // Class A: explicitly belongs to a gateway anchor prefix (regardless of session_type)
    if (gatewayPrefixesLower.some((pfx) => idLower.startsWith(pfx))) {
      seen.add(id);
      out.push(id);
      continue;
    }
    // Class B: dead-anchor orphan `scheduled-task-<id>--*` (requires confirmed complete alive-agent set)
    if (!aliveIdsLower) continue;
    if (row.session_type !== "task") continue;
    const match = SCHEDULED_TASK_THREAD_RE.exec(id);
    if (!match) continue;
    const ownerTaskIdLower = match[1]!.toLowerCase();
    // Never delete AWS built-in system scheduled agents (`scheduled-task-*-agent`).
    if (ownerTaskIdLower.endsWith("-agent")) continue;
    if (aliveIdsLower.has(ownerTaskIdLower)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

/**
 * Off-hot-path orphan sweeper: discovers and retires expired `scheduled-<anchorAgentId>--*` threads
 * left behind by prior crashes, `kill -9`, proxy timeouts, or `api/runs` pagination roll-off.
 * Merges `GET store/sessions?limit=200` and `GET api/runs` under the same triple safety fence
 * (strictly this gateway's anchor prefix only, skips tracked threads, requires >= 30m idle).
 */
export async function sweepOrphanAnchorRunsAsync(
  cred: OAuthCredential,
  anchorAgentId: string,
  opts: {
    proxyUrl?: string;
    minAgeMs: number;
    maxDelete?: number;
    isTracked?: (threadId: string) => boolean;
  },
): Promise<number> {
  try {
    const maxDelete = Math.max(1, Math.trunc(opts.maxDelete ?? 20));
    const [storeRes, runsRes] = await Promise.allSettled([
      listOAuthStoreSessions(cred, 200, opts.proxyUrl),
      callOAuthQbsEvent(cred, "api/runs", "GET", {}, opts.proxyUrl),
    ]);
    const merged: string[] = [];
    const seen = new Set<string>();
    const collect = (raw: unknown) => {
      const ids = selectExpiredOrphanAnchorRunIds(raw, anchorAgentId, {
        minAgeMs: opts.minAgeMs,
        maxDelete,
        isTracked: opts.isTracked,
      });
      for (const tid of ids) {
        if (merged.length >= maxDelete) break;
        if (!seen.has(tid)) {
          seen.add(tid);
          merged.push(tid);
        }
      }
    };
    if (storeRes.status === "fulfilled") collect(storeRes.value);
    if (runsRes.status === "fulfilled" && merged.length < maxDelete) collect(runsRes.value);
    if (merged.length === 0) return 0;
    let deleted = 0;
    for (const tid of merged) {
      try {
        await softDeleteOAuthSession(cred, tid, opts.proxyUrl);
        deleted += 1;
      } catch {
        // best effort per thread
      }
    }
    if (deleted > 0) {
      scheduleOAuthSessionPurge(cred, opts.proxyUrl);
    }
    return deleted;
  } catch {
    return 0;
  }
}
