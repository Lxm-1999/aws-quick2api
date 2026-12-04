/**
 * Portable gateway configuration export/import.
 *
 * The export is a **metadata-only** snapshot: no upstream credentials or gateway sub-key tokens are
 * ever included. Secrets stay in their own stores and are deliberately not restorable from a config
 * file — an exported bundle may be shared or committed without leaking credentials. What IS portable:
 * switchable runtime settings and model permissions.
 */
import { isRecord } from "../protocols/common.js";

export const CONFIG_EXPORT_VERSION = 1;

/**
 * Switchable runtime settings. Mirrors the shape the export/import endpoints capture and apply; the
 * two must stay field-for-field compatible.
 */
export interface SwitchableSettings {
  lbStrategy?: string;
  outpostLocalToolsEnabled?: boolean;
  outpostLocalToolsExecute?: boolean;
  outpostLocalToolMaxRounds?: number;
  workspaceSyncEnabled?: boolean;
  disabledModels?: string[];
  contextBudget?: Record<string, number>;
}

export interface ConfigExportDocument {
  schemaVersion: number;
  exportedAt: string;
  /** Switchable runtime settings. */
  settings: SwitchableSettings;
  /** Disabled model ids (model permissions). */
  disabledModels: string[];
}

function sanitizePayload(raw: unknown): SwitchableSettings {
  if (!isRecord(raw)) return {};
  const out: SwitchableSettings = {};
  const str = (v: unknown): string | undefined => (typeof v === "string" && v.trim() ? v : undefined);
  const bool = (v: unknown): boolean | undefined => (typeof v === "boolean" ? v : undefined);
  const num = (v: unknown): number | undefined =>
    typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.floor(v) : undefined;
  const ls = str(raw.lbStrategy); if (ls !== undefined) out.lbStrategy = ls;
  for (const k of ["outpostLocalToolsEnabled", "outpostLocalToolsExecute", "workspaceSyncEnabled"] as const) {
    const v = bool(raw[k]); if (v !== undefined) out[k] = v;
  }
  for (const k of ["outpostLocalToolMaxRounds"] as const) {
    const v = num(raw[k]); if (v !== undefined) out[k] = v;
  }
  if (Array.isArray(raw.disabledModels)) {
    out.disabledModels = raw.disabledModels.filter((m): m is string => typeof m === "string" && Boolean(m.trim()));
  }
  if (isRecord(raw.contextBudget)) {
    const budget: Record<string, number> = {};
    for (const [k, v] of Object.entries(raw.contextBudget)) {
      if (!k || k === "__proto__" || k === "constructor" || k === "prototype") continue;
      const n = num(v); if (n !== undefined) budget[k] = n;
    }
    out.contextBudget = budget;
  }
  return out;
}

/** Validate and normalize an untrusted import body into a safe document. */
export function parseConfigExport(raw: unknown): ConfigExportDocument {
  if (!isRecord(raw)) throw new Error("Config export must be a JSON object.");
  if (raw.schemaVersion !== CONFIG_EXPORT_VERSION) {
    throw new Error(`Unsupported config export schemaVersion: ${String(raw.schemaVersion)} (expected ${CONFIG_EXPORT_VERSION}).`);
  }
  const settings = sanitizePayload(raw.settings);
  const disabledModels = Array.isArray(raw.disabledModels)
    ? raw.disabledModels.filter((m): m is string => typeof m === "string" && Boolean(m.trim()))
    : [];
  return {
    schemaVersion: CONFIG_EXPORT_VERSION,
    exportedAt: typeof raw.exportedAt === "string" ? raw.exportedAt : new Date().toISOString(),
    settings,
    disabledModels,
  };
}

/**
 * Build a portable export document. `captureSettings()` returns the live switchable settings and is
 * supplied by the caller so this module stays free of gateway server dependencies.
 */
export function buildConfigExport(opts: {
  captureSettings: () => SwitchableSettings;
  disabledModels: () => string[];
}): ConfigExportDocument {
  return {
    schemaVersion: CONFIG_EXPORT_VERSION,
    exportedAt: new Date().toISOString(),
    settings: opts.captureSettings(),
    disabledModels: opts.disabledModels(),
  };
}
