import type { NormalizedTool } from "./types.js";

export interface MergeToolSchemasOptions {
  /** True when a tool in `second` may override a same-named tool that came from `first`. */
  secondOverridesFirst: boolean;
  /** True when duplicate names within `second` let the LAST schema win (Map.set semantics). */
  secondGroupLastWins: boolean;
}

/**
 * Single implementation for merging two tool sets by name.
 *
 * Two callers used to carry near-identical Map/seen loops with a SUBTLE behavioural difference:
 * one kept the first duplicate and never let the second set override a client name, the other let
 * the second set always override.
 * A name always keeps the slot of its FIRST occurrence; only the winning schema is swapped in. The
 * two options make the override policy explicit instead of silently changing a caller's rule.
 * Shared invariant: a tool the CLIENT declared wins the schema, because it is the client's native
 * loop that executes it.
 *
 * DELIBERATE FIX (vs. the old `mergeOutpostBridgeTools`): duplicate names inside `second` used to be
 * pushed verbatim, so two tools with the same name both reached the prompt. This primitive keeps only
 * the FIRST occurrence (`secondGroupLastWins: false` still collapses duplicates rather than pushing
 * them all). Duplicate tool names are illegal for AWS Quick, which requires unique names, so keeping
 * the first is the correct behavior. The old comment claiming a "byte-for-byte reproduction" of both
 * callers was therefore inaccurate for this case.
 */
export function mergeToolSchemas(
  first: readonly NormalizedTool[],
  second: readonly NormalizedTool[],
  opts: MergeToolSchemasOptions,
): NormalizedTool[] {
  const out: NormalizedTool[] = [];
  const index = new Map<string, { slot: number; source: "first" | "second" }>();
  const add = (tool: NormalizedTool, source: "first" | "second"): void => {
    const name = tool?.name;
    if (typeof name !== "string" || !name) return;
    const existing = index.get(name);
    if (!existing) {
      index.set(name, { slot: out.length, source });
      out.push(tool);
      return;
    }
    // A duplicate inside `first` never overrides (both callers keep the first schema there).
    // Inside `second`, override only under the caller's policy.
    const override =
      source === "second" &&
      (existing.source === "first" ? opts.secondOverridesFirst : opts.secondGroupLastWins);
    if (override) out[existing.slot] = tool;
  };
  for (const tool of first) add(tool, "first");
  for (const tool of second) add(tool, "second");
  return out;
}
