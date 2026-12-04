/**
 * Outpost local-tool bridge helpers (local customization).
 *
 * Split out of the legacy monolithic `tool-bridge.ts`: upstream v0.1.31 decomposed that file into
 * `tool-bridge/{prompt-sanitize,schema-budget,json-repair,stream-filter,shared}.ts`, so these
 * functions live in their own module instead of being re-grown inside the barrel.
 *
 * The rule that matters here and is easy to get backwards: **client tools win on name conflicts.**
 * Outpost tools only fill the gaps the client has no tool for, both for listing order and for
 * execution ownership.
 */
import { mergeToolSchemas } from "../tool-merge.js";
import type { NormalizedTool } from "../types.js";

/**
 * Merge outpost-discovered local tools into the caller-declared tools for the bridge prompt only.
 *
 * CLIENT TOOLS WIN ON NAME CONFLICTS — do not reverse this. Live-measured 2026-12-02: putting the
 * 41 outpost schemas first (a) lets them displace a client's native tools on a name clash and break
 * its native loop, and (b) pushes 41 unfamiliar schemas to the front of the block where they hit the
 * compaction gate and get squeezed to bare names — the model then refuses to call them. Ordering
 * does not change total size or the cloud persona, so the "41 first prevents risk control" theory
 * was wrong. Execution still dispatches by name in `wrapWithLocalToolLoop`; this function only
 * decides listing order and collision ownership. Neither input array is mutated.
 */
export function mergeOutpostBridgeTools(
  turnTools: readonly NormalizedTool[],
  outpostTools: readonly NormalizedTool[],
): NormalizedTool[] {
  return mergeToolSchemas(turnTools, outpostTools, {
    secondOverridesFirst: false,
    secondGroupLastWins: false,
  });
}

/**
 * Resolve the effective bridge tool set. When `enabled` is false the provider is never called
 * (avoids probing an absent agent on ordinary requests); injected test providers stay untouched.
 *
 * `onOutpostTools` exposes the RAW outpost list so callers can compute which names the gateway
 * executes (see `outpostToolNames`) without a second discovery round-trip.
 */
export async function resolveBridgeTools(
  enabled: boolean,
  turnTools: readonly NormalizedTool[],
  provider: () => Promise<NormalizedTool[]>,
  onOutpostTools?: (outpostTools: readonly NormalizedTool[]) => void,
): Promise<NormalizedTool[]> {
  if (!enabled) return [...turnTools];
  const outpostTools = await provider();
  onOutpostTools?.(outpostTools);
  return mergeOutpostBridgeTools(turnTools, outpostTools);
}

/**
 * Names of the outpost tools the gateway executes.
 *
 * A name the client declared belongs to the client's native loop, so it is NOT handed to the
 * gateway even when an outpost tool shares it — execution must follow the listing collision rule
 * (`mergeOutpostBridgeTools`, client wins). Announcing a colliding name as gateway-executed would
 * be a false promise: the client, not the gateway, will run it.
 */
export function outpostToolNames(
  outpostTools: readonly NormalizedTool[],
  turnTools: readonly NormalizedTool[],
): Set<string> {
  const clientNames = new Set(turnTools.map((t) => t.name).filter(Boolean));
  return new Set(
    outpostTools.map((t) => t.name).filter((n): n is string => Boolean(n) && !clientNames.has(n)),
  );
}

/**
 * Marker kept for callers/tests; the marker itself is NOT injected into descriptions any more.
 *
 * Prepending it to 41 descriptions cost ~450 bytes of a schema block squeezed against a 24KB wire
 * ceiling and pushed a 60-tool set over the compaction contract (24041 > 24000). The gateway-run
 * tool NAMES are announced in the prompt body instead, which costs one line regardless of count.
 */
export const GATEWAY_RUN_MARK = "▸";

/** Names of gateway-executed tools announced in the prompt body (never inside the schema budget). */
export function gatewayRunNames(tools: readonly NormalizedTool[], outpostNames: ReadonlySet<string>): string[] {
  return tools.map((t) => t.name).filter((n): n is string => Boolean(n) && outpostNames.has(n));
}
