import {
  DEFAULT_CODING_AGENT_DESCRIPTION,
  DEFAULT_CODING_AGENT_INSTRUCTIONS,
  DEFAULT_CODING_AGENT_NAME,
  LEGACY_CODING_AGENT_NAMES,
  normalizeChatAgentShortId,
  type QuickChatAgentInfo,
} from "../../aws-quick/ws-transport.js";
import { redactSecrets } from "../../utils/hash.js";
import type { UpstreamKeyPool } from "../key-pool.js";
import { GatewayError } from "../types.js";
import type { WarmSessionPool } from "../warm-session-pool.js";
import type { AutoEnsureFailureRecord } from "./engine-helpers.js";

export interface CodingAgentSyncHost {
  warmPool: WarmSessionPool;
  listChatAgentsForKey(apiKey: string, proxyUrl?: string): Promise<QuickChatAgentInfo[]>;
  createAndPublishCodingAgentForKey(
    apiKey: string,
    opts?: { name?: string; description?: string; instructions?: string },
    proxyUrl?: string,
  ): Promise<{ agentId: string; name: string }>;
  updateAndPublishAgentForKey(
    apiKey: string,
    agentId: string,
    opts: { instructions: string; name?: string; description?: string },
    proxyUrl?: string,
  ): Promise<{ agentId: string }>;
  scheduleStandbyWarmup(
    keyPool: UpstreamKeyPool | undefined,
    slotId: string,
    delayMs?: number,
    opts?: { ignoreBackoff?: boolean },
  ): void;
}

export interface SyncCodingAgentOptions {
  mode?: "create" | "upgrade";
  name?: string;
  description?: string;
  instructions?: string;
  setAsDefault?: boolean;
}

export interface SyncCodingAgentResult {
  agentId: string;
  name: string;
  action: "upgraded" | "created" | "unchanged";
  boundAsDefault: boolean;
  previousName?: string;
}

export class CodingAgentSyncManager {
  private readonly host: CodingAgentSyncHost;
  private readonly ensuringAgentBySlot = new Map<string, Promise<string | undefined>>();
  private readonly autoEnsureFailedSlots = new Map<string, AutoEnsureFailureRecord>();

  constructor(host: CodingAgentSyncHost) {
    this.host = host;
  }

  getFailureRecord(slotId: string): AutoEnsureFailureRecord | undefined {
    return this.autoEnsureFailedSlots.get(slotId);
  }

  rekeySlot(oldSlotId: string, newSlotId: string): void {
    const oldEnsureFail = this.autoEnsureFailedSlots.get(oldSlotId);
    if (oldEnsureFail !== undefined) {
      this.autoEnsureFailedSlots.delete(oldSlotId);
      this.autoEnsureFailedSlots.set(newSlotId, oldEnsureFail);
    }
    const oldEnsuring = this.ensuringAgentBySlot.get(oldSlotId);
    if (oldEnsuring !== undefined) {
      this.ensuringAgentBySlot.delete(oldSlotId);
      if (!this.ensuringAgentBySlot.has(newSlotId)) {
        this.ensuringAgentBySlot.set(newSlotId, oldEnsuring);
      }
    }
  }

  /**
   * Finds an existing custom agent on the account (preferring `Coding Assistant` / legacy names,
   * otherwise any existing non-SYSTEM custom agent) or creates & publishes one, then binds it to `slotId`.
   * Deduplicates concurrent calls per `slotId` and fails open on errors.
   */
  async ensureCodingAgentForKey(
    apiKey: string,
    rawSlotId: string,
    keyPool: UpstreamKeyPool,
    proxyUrl?: string,
    opts?: { forceCreate?: boolean },
  ): Promise<string | undefined> {
    const slotId = keyPool.resolveSlotId(rawSlotId);
    const existingPromise = this.ensuringAgentBySlot.get(slotId);
    if (existingPromise && !opts?.forceCreate) {
      return existingPromise;
    }

    const work = (async (): Promise<string | undefined> => {
      try {
        const templatePrompt = keyPool.getSettings().customAgentPrompt || DEFAULT_CODING_AGENT_INSTRUCTIONS;
        const isDefaultTemplate = templatePrompt.trim() === DEFAULT_CODING_AGENT_INSTRUCTIONS.trim();
        if (!opts?.forceCreate) {
          const agents = await this.host.listChatAgentsForKey(apiKey, proxyUrl);
          const customAgents = agents.filter((a) => !a.isSystem);
          const knownNames = new Set(LEGACY_CODING_AGENT_NAMES.map((n) => n.toLowerCase()));
          const preferred = customAgents.find((a) => knownNames.has(a.name.trim().toLowerCase()));
          if (preferred) {
            const chosenId = normalizeChatAgentShortId(preferred.shortId || preferred.agentId);
            const prevBound = normalizeChatAgentShortId(
              keyPool.allManagedKeys().find((k) => k.slotId === slotId)?.chatAgentId || "",
            );
            // Only self-heal a legacy/reset default coding agent whose instructions are genuinely empty;
            // NEVER overwrite non-empty user-customized agent instructions.
            const liveInstructions = String(
              (preferred as { systemPrompt?: unknown; instructions?: unknown }).systemPrompt ??
              (preferred as { instructions?: unknown }).instructions ??
              "",
            ).trim();
            let repairedEmpty = false;
            if (liveInstructions.length === 0 && templatePrompt.trim().length > 0) {
              try {
                await this.host.updateAndPublishAgentForKey(
                  apiKey,
                  chosenId,
                  { instructions: templatePrompt },
                  proxyUrl,
                );
                repairedEmpty = true;
                console.warn(
                  JSON.stringify({
                    event: "coding_agent_empty_instructions_repaired",
                    slotId,
                    agentId: chosenId,
                  }),
                );
              } catch (repairErr) {
                console.warn(
                  JSON.stringify({
                    event: "coding_agent_empty_instructions_repair_failed",
                    slotId,
                    agentId: chosenId,
                    reason: redactSecrets(
                      repairErr instanceof Error ? repairErr.message : String(repairErr || "unknown"),
                    ).slice(0, 160),
                  }),
                );
              }
            }
            const effectiveIsAutoManaged =
              repairedEmpty
                ? isDefaultTemplate
                : liveInstructions.length === 0 || liveInstructions === DEFAULT_CODING_AGENT_INSTRUCTIONS.trim();
            const liveSlotId = keyPool.resolveSlotId(slotId);
            keyPool.updateSlotMeta(liveSlotId, { chatAgentId: chosenId, chatAgentAutoManaged: effectiveIsAutoManaged });
            // `updateSlotMeta` already invalidates warm sessions when `chatAgentId` changes; only invalidate
            // manually when we repaired empty instructions in-place on an unchanged `chosenId`.
            if (repairedEmpty && chosenId === prevBound) {
              this.host.warmPool.invalidateSlot(liveSlotId, { keepStandby: true });
            }
            this.autoEnsureFailedSlots.delete(slotId);
            this.autoEnsureFailedSlots.delete(liveSlotId);
            return chosenId;
          }
        }
        const created = await this.host.createAndPublishCodingAgentForKey(
          apiKey,
          { instructions: templatePrompt },
          proxyUrl,
        );
        const createdId = normalizeChatAgentShortId(created.agentId);
        const liveSlotId = keyPool.resolveSlotId(slotId);
        keyPool.updateSlotMeta(liveSlotId, { chatAgentId: createdId, chatAgentAutoManaged: isDefaultTemplate });
        this.autoEnsureFailedSlots.delete(slotId);
        this.autoEnsureFailedSlots.delete(liveSlotId);
        return createdId;
      } catch (err) {
        const prev = this.autoEnsureFailedSlots.get(slotId);
        const failCount = (prev?.count || 0) + 1;
        this.autoEnsureFailedSlots.set(slotId, { failedAt: Date.now(), count: failCount });
        console.warn(
          JSON.stringify({
            event: "ensure_coding_agent_failed",
            slotId,
            failCount,
            reason: redactSecrets(err instanceof Error ? err.message : String(err || "unknown")).slice(0, 200),
          }),
        );
        return undefined;
      }
    })();

    this.ensuringAgentBySlot.set(slotId, work);
    void work.finally(() => {
      for (const [k, v] of this.ensuringAgentBySlot) {
        if (v === work) this.ensuringAgentBySlot.delete(k);
      }
    });
    return work;
  }

  /**
   * Batch/one-click cloud agent sync for an account:
   * - `mode: "create"` (default): creates and publishes a brand-new cloud agent with the requested
   *   `name`, `description`, and `instructions` without touching any existing cloud agents;
   * - `mode: "upgrade"`: upgrades an existing agent matching `name` (or legacy `Quick2API Bridge`
   *   when targeting default `Coding Assistant`) in-place, or creates a new one if none matches;
   * - When `setAsDefault !== false` (default `true`), binds the resulting `agentId` to `slotId`
   *   and immediately invalidates warm sessions / parked WebSockets for `slotId` so active
   *   conversations hot-switch cleanly to the new agent on the very next turn.
   */
  async syncCodingAgentForKey(
    apiKey: string,
    rawSlotId: string,
    keyPool: UpstreamKeyPool,
    proxyUrl?: string,
    opts?: SyncCodingAgentOptions,
  ): Promise<SyncCodingAgentResult> {
    const slotId = keyPool.resolveSlotId(rawSlotId);
    const mode = opts?.mode === "upgrade" ? "upgrade" : "create";
    const setAsDefault = opts?.setAsDefault !== false;
    const targetName = (opts?.name || "").trim() || DEFAULT_CODING_AGENT_NAME;
    const targetDesc =
      typeof opts?.description === "string" && opts.description.trim()
        ? opts.description.trim()
        : DEFAULT_CODING_AGENT_DESCRIPTION;
    const targetInstructions =
      (opts?.instructions || "").trim() ||
      (keyPool.getSettings().customAgentPrompt || DEFAULT_CODING_AGENT_INSTRUCTIONS).trim();
    const isDefaultAutoCodingAgent =
      LEGACY_CODING_AGENT_NAMES.some((n) => n.toLowerCase() === targetName.toLowerCase()) &&
      targetInstructions === DEFAULT_CODING_AGENT_INSTRUCTIONS.trim();

    if (targetName.length > 120) {
      throw new GatewayError("Agent `name` must be 120 characters or fewer.", 400, "invalid_request_error");
    }
    if (targetDesc.length > 500) {
      throw new GatewayError("Agent `description` must be 500 characters or fewer.", 400, "invalid_request_error");
    }
    if (targetInstructions.length > 16_000) {
      throw new GatewayError("Agent `instructions` must be 16,000 characters or fewer.", 400, "invalid_request_error");
    }

    const currentBoundId = normalizeChatAgentShortId(
      keyPool.allManagedKeys().find((k) => k.slotId === slotId)?.chatAgentId || "",
    );

    if (mode === "upgrade") {
      const agents = await this.host.listChatAgentsForKey(apiKey, proxyUrl);
      const customAgents = agents.filter((a) => !a.isSystem);
      const targetNameLow = targetName.toLowerCase();
      const matchNames = new Set<string>([targetNameLow]);
      if (targetNameLow === DEFAULT_CODING_AGENT_NAME.toLowerCase()) {
        for (const n of LEGACY_CODING_AGENT_NAMES) matchNames.add(n.toLowerCase());
      }

      const boundMatch = currentBoundId
        ? customAgents.find(
            (a) =>
              (normalizeChatAgentShortId(a.shortId || a.agentId) === currentBoundId ||
                a.agentId === currentBoundId) &&
              matchNames.has(a.name.trim().toLowerCase()),
          )
        : undefined;
      const candidate =
        boundMatch || customAgents.find((a) => matchNames.has(a.name.trim().toLowerCase()));

      if (candidate) {
        const chosenId = normalizeChatAgentShortId(candidate.shortId || candidate.agentId);
        const isUpToDate =
          candidate.name.trim() === targetName &&
          candidate.description.trim() === targetDesc &&
          candidate.systemPrompt.trim() === targetInstructions;
        if (!isUpToDate) {
          await this.host.updateAndPublishAgentForKey(
            apiKey,
            chosenId,
            {
              name: targetName,
              description: targetDesc,
              instructions: targetInstructions,
            },
            proxyUrl,
          );
        }
        const liveSlotId = keyPool.resolveSlotId(slotId);
        const bindingChanged = setAsDefault && chosenId !== currentBoundId;
        if (setAsDefault) {
          keyPool.updateSlotMeta(liveSlotId, {
            chatAgentId: chosenId,
            chatAgentAutoManaged: isDefaultAutoCodingAgent,
          });
          this.autoEnsureFailedSlots.delete(slotId);
          this.autoEnsureFailedSlots.delete(liveSlotId);
        }
        // Only invalidate manually for in-place instruction/name upgrades when binding didn't change
        // (`updateSlotMeta` already emits `onSlotInvalidated` on `chatAgentId` change).
        if (!isUpToDate && !bindingChanged) {
          this.host.warmPool.invalidateSlot(liveSlotId, { keepStandby: true });
          if (!this.host.warmPool.hasOpenStandby(liveSlotId, keyPool.getSettings().incognitoMode)) {
            this.host.scheduleStandbyWarmup(keyPool, liveSlotId, 300, { ignoreBackoff: true });
          }
        }
        return {
          agentId: chosenId,
          name: targetName,
          action: isUpToDate ? "unchanged" : "upgraded",
          boundAsDefault: setAsDefault,
          ...(candidate.name.trim() !== targetName ? { previousName: candidate.name.trim() } : {}),
        };
      }
    }

    const created = await this.host.createAndPublishCodingAgentForKey(
      apiKey,
      {
        name: targetName,
        description: targetDesc,
        instructions: targetInstructions,
      },
      proxyUrl,
    );
    const createdId = normalizeChatAgentShortId(created.agentId);
    const liveSlotId = keyPool.resolveSlotId(slotId);
    if (setAsDefault) {
      // `updateSlotMeta` already emits `onSlotInvalidated` -> warm invalidation & standby check.
      keyPool.updateSlotMeta(liveSlotId, {
        chatAgentId: createdId,
        chatAgentAutoManaged: isDefaultAutoCodingAgent,
      });
      this.autoEnsureFailedSlots.delete(slotId);
      this.autoEnsureFailedSlots.delete(liveSlotId);
    }
    return {
      agentId: createdId,
      name: targetName,
      action: "created",
      boundAsDefault: setAsDefault,
    };
  }
}
