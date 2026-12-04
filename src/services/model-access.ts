import { existsSync, readFileSync } from "node:fs";
import { atomicWriteTextSync } from "../core/atomic-store.js";
import path from "node:path";
import type { SDKModel } from "../aws-quick/types.js";
import { persistDisabledModelsToEnvFile } from "../core/config.js";
import { classifyModelQuotaPool } from "../core/key-pool.js";
import { GatewayError, type GatewayConfig } from "../core/types.js";
import { normalizeBaseModelId as normalizeCanonicalBaseModelId } from "../utils/hash.js";
import {
  DEFAULT_MODEL,
  resolveEffectiveCapabilityModelId,
  resolveGateModelIds,
  resolveKnownModelId,
  resolveModelSelection,
} from "./model-catalog.js";

export interface ManagedModelEntry {
  id: string;
  displayName: string;
  pool: "auto" | "api";
  parameters: string[];
  parameterSpecs: Array<{ id: string; values: string[] }>;
  enabled: boolean;
}

/**
 * Normalize a requested model string (e.g. `quick-balanced[effort=high]` or `quick-smart-think`)
 * into its canonical base model ID (`quick-balanced`, `quick-smart-think`).
 */
export function normalizeBaseModelId(rawModel: string | undefined): string {
  const known = rawModel ? resolveKnownModelId(rawModel) : null;
  if (known) return known;
  const norm = normalizeCanonicalBaseModelId(rawModel || DEFAULT_MODEL);
  return norm || DEFAULT_MODEL;
}

/**
 * Per-model & batch Enable/Disable Access Controller (`DISABLED_MODELS`).
 * Filters disabled models out of `GET /v1/models` and rejects inference calls with HTTP 403.
 */
export class ModelAccessController {
  private readonly disabledSet = new Set<string>();
  private readonly explicitlyEnabledThink = new Set<string>();
  private readonly envFilePath?: string;
  private readonly stateFilePath?: string;

  constructor(config: Pick<GatewayConfig, "disabledModels" | "envFilePath"> & Partial<Pick<GatewayConfig, "dataDir">>) {
    this.envFilePath = config.envFilePath;
    this.stateFilePath = config.dataDir ? path.join(config.dataDir, "model-access.json") : undefined;
    let loadedFromState = false;
    if (this.stateFilePath && existsSync(this.stateFilePath)) {
      try {
        const parsed = JSON.parse(readFileSync(this.stateFilePath, "utf8")) as {
          disabledModels?: unknown;
          explicitlyEnabledThink?: unknown;
        };
        if (Array.isArray(parsed?.disabledModels)) {
          loadedFromState = true;
          for (const m of parsed.disabledModels) {
            if (typeof m === "string") {
              const norm = normalizeBaseModelId(m);
              if (norm) this.disabledSet.add(norm);
            }
          }
          if (Array.isArray(parsed.explicitlyEnabledThink)) {
            for (const m of parsed.explicitlyEnabledThink) {
              if (typeof m === "string") {
                const norm = normalizeBaseModelId(m);
                if (norm) this.explicitlyEnabledThink.add(norm);
              }
            }
          }
        }
      } catch {
        // Fall back to env bootstrap on parse error
      }
    }
    if (!loadedFromState) {
      for (const m of config.disabledModels) {
        const norm = normalizeBaseModelId(m);
        if (norm) this.disabledSet.add(norm);
      }
    }
  }

  private isCanonicalDisabled(norm: string): boolean {
    if (this.disabledSet.has(norm)) return true;
    if (
      norm === "quick-smart-think" &&
      this.disabledSet.has("quick-smart") &&
      !this.explicitlyEnabledThink.has("quick-smart-think")
    ) {
      return true;
    }
    if (
      norm === "quick-balanced-think" &&
      this.disabledSet.has("quick-balanced") &&
      !this.explicitlyEnabledThink.has("quick-balanced-think")
    ) {
      return true;
    }
    return false;
  }

  private findDisabledModelId(rawModel: string, rawBody?: Record<string, unknown>): string | null {
    const norm = normalizeBaseModelId(rawModel);
    if (this.isCanonicalDisabled(norm)) return norm;
    if (resolveKnownModelId(rawModel)) {
      try {
        const { selection } = resolveModelSelection(rawModel, rawBody ?? {});
        // Check the named real-model entry AS WELL AS its legacy bucket: gating on the real id alone
        // let a caller escape `DISABLED_MODELS=quick-smart-think` by naming
        // `us.anthropic.claude-sonnet-5-think` instead.
        //
        // EXCEPT when the resolver already downgraded an implicit `adaptive+omitted` request: there the
        // `-think` bucket is exactly what the gateway is trying to avoid, and `server.ts` relies on this
        // check FAILING so it can fall back to the base bucket. Reporting the downgraded-away id here
        // turned a designed fallback into a hard 403 ("implicit adaptive+omitted must fall back to
        // quick-smart instead of 403 when quick-smart-think is disabled").
        const ids = selection.implicitAdaptiveOmitted
          ? [resolveEffectiveCapabilityModelId({ model: selection.model, agentMode: selection.agentMode, thinkingEffort: selection.thinkingEffort })]
          : resolveGateModelIds(selection);
        for (const id of ids) {
          if (this.isCanonicalDisabled(id)) return id;
        }
      } catch {
        // Unknown model handling happens in assertModelExists
      }
    }
    return null;
  }

  isModelEnabled(rawModel: string, rawBody?: Record<string, unknown>): boolean {
    return this.findDisabledModelId(rawModel, rawBody) === null;
  }

  assertModelAllowed(rawModel: string, rawBody?: Record<string, unknown>): void {
    const blocked = this.findDisabledModelId(rawModel, rawBody);
    if (blocked) {
      throw new GatewayError(
        `Model '${blocked}' is currently disabled by gateway administrator.`,
        403,
        "model_disabled",
        "model"
      );
    }
  }

  filterOpenAiModels<T extends { id: string }>(models: readonly T[]): T[] {
    return models.filter((m) => this.isModelEnabled(m.id));
  }

  buildAdminCatalog(liveModels: readonly SDKModel[]): ManagedModelEntry[] {
    const seen = new Set<string>();
    const list: ManagedModelEntry[] = [];

    for (const m of liveModels) {
      if (!m.id) continue;
      const canonicalDisplayId = m.id === "default" ? "auto" : m.id;
      const norm = normalizeBaseModelId(canonicalDisplayId);
      if (seen.has(norm)) continue;
      seen.add(norm);
      const parameterSpecs = (m.parameters ?? []).map((p) => ({
        id: p.id,
        values: (p.values ?? []).map((v) =>
          typeof v === "object" && v !== null && "value" in v ? String(v.value) : String(v)
        )
      }));
      list.push({
        id: canonicalDisplayId,
        displayName: m.displayName || canonicalDisplayId,
        pool: classifyModelQuotaPool(canonicalDisplayId),
        parameters: parameterSpecs.map((p) =>
          p.values.length > 0 ? `${p.id}=[${p.values.join("|")}]` : p.id
        ),
        parameterSpecs,
        enabled: !this.isCanonicalDisabled(norm)
      });
    }

    for (const disId of this.disabledSet) {
      if (seen.has(disId)) continue;
      list.push({
        id: disId,
        displayName: disId,
        pool: classifyModelQuotaPool(disId),
        parameters: [],
        parameterSpecs: [],
        enabled: false
      });
    }

    return list;
  }

  applyBatchUpdate(params: {
    action: "enable" | "disable" | "enable_all" | "set_only_enabled";
    models?: readonly string[];
    allCatalogIds?: readonly string[];
  }): { disabledCount: number; disabledModels: string[] } {
    const targets = (params.models ?? []).map((m) => normalizeBaseModelId(m)).filter(Boolean);

    if (params.action === "enable_all") {
      this.disabledSet.clear();
      this.explicitlyEnabledThink.clear();
    } else if (params.action === "enable") {
      for (const id of targets) {
        this.disabledSet.delete(id);
        if (id === "quick-smart-think" || id === "quick-balanced-think") {
          this.explicitlyEnabledThink.add(id);
        }
      }
    } else if (params.action === "disable") {
      for (const id of targets) {
        this.disabledSet.add(id);
        if (id === "quick-smart" || id === "quick-smart-think") {
          this.explicitlyEnabledThink.delete("quick-smart-think");
        }
        if (id === "quick-balanced" || id === "quick-balanced-think") {
          this.explicitlyEnabledThink.delete("quick-balanced-think");
        }
      }
    } else if (params.action === "set_only_enabled") {
      const keepSet = new Set(targets);
      const universe = (params.allCatalogIds ?? []).map((m) => normalizeBaseModelId(m)).filter(Boolean);
      this.disabledSet.clear();
      this.explicitlyEnabledThink.clear();
      for (const id of universe) {
        if (!keepSet.has(id)) this.disabledSet.add(id);
      }
      if (keepSet.has("quick-smart-think") && !keepSet.has("quick-smart")) {
        this.explicitlyEnabledThink.add("quick-smart-think");
      }
      if (keepSet.has("quick-balanced-think") && !keepSet.has("quick-balanced")) {
        this.explicitlyEnabledThink.add("quick-balanced-think");
      }
    }

    const sorted = [...this.disabledSet].sort();
    if (this.stateFilePath) {
      try {
        atomicWriteTextSync(
          this.stateFilePath,
          `${JSON.stringify(
            {
              version: 1,
              disabledModels: sorted,
              ...(this.explicitlyEnabledThink.size > 0
                ? { explicitlyEnabledThink: [...this.explicitlyEnabledThink].sort() }
                : {}),
              updatedAt: new Date().toISOString(),
            },
            null,
            2,
          )}\n`,
        );
      } catch (err) {
        console.warn("[model-access] Failed to persist model-access.json:", err instanceof Error ? err.message : String(err));
      }
    } else {
      persistDisabledModelsToEnvFile(this.envFilePath, sorted);
    }
    return { disabledCount: sorted.length, disabledModels: sorted };
  }

  disabledSnapshot(): string[] {
    return [...this.disabledSet].sort();
  }

  /**
   * Replace the whole disabled set directly (used by configuration profiles, where the full catalog
   * is deliberately not required). Existing think-variant overrides are cleared so the new list is
   * authoritative. Persists through the same path as batch updates.
   */
  setDisabledModels(models: readonly string[]): { disabledCount: number; disabledModels: string[] } {
    this.disabledSet.clear();
    this.explicitlyEnabledThink.clear();
    for (const id of models) {
      const norm = normalizeBaseModelId(id);
      if (norm) this.disabledSet.add(norm);
    }
    const sorted = [...this.disabledSet].sort();
    if (this.stateFilePath) {
      try {
        atomicWriteTextSync(
          this.stateFilePath,
          `${JSON.stringify({ version: 1, disabledModels: sorted, updatedAt: new Date().toISOString() }, null, 2)}\n`,
        );
      } catch (err) {
        console.warn("[model-access] Failed to persist model-access.json:", err instanceof Error ? err.message : String(err));
      }
    } else {
      persistDisabledModelsToEnvFile(this.envFilePath, sorted);
    }
    return { disabledCount: sorted.length, disabledModels: sorted };
  }
}
