/**
 * Shared environment parsers. Semantics are copied verbatim from config.ts so every consumer
 * interprets env values identically. config.ts can migrate to these helpers in a later change;
 * this module intentionally has no dependency on config.ts.
 */

/** Parse a non-negative integer env value; empty/undefined or an invalid/negative value falls back. */
export function parseIntEnv(val: string | undefined, fallback: number): number {
  if (val === undefined || val === "") return fallback;
  const n = Number.parseInt(val, 10);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

/** Parse a boolean env value: true/1/yes -> true, false/0/no -> false, anything else falls back. */
export function parseBoolEnv(val: string | undefined, fallback: boolean): boolean {
  if (val === undefined || val === "") return fallback;
  const v = val.trim().toLowerCase();
  if (v === "true" || v === "1" || v === "yes") return true;
  if (v === "false" || v === "0" || v === "no") return false;
  return fallback;
}
