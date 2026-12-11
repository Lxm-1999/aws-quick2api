import { classifyClient, sanitizeUserAgent } from "../utils/user-agent.js";

/**
 * Client identification from the User-Agent header only. Pure: no I/O, never reads the turn or any
 * request content. The UA is self-reported, so this is a routing hint, not authentication.
 */
export type ClientKind = "zcode" | "claude-code" | "codex" | "unknown";

/** Real ZCode UAs look like `ZCode/4.2.0 ai-sdk/provider-utils/4.0.27 runtime/node.js/24`; anchored on purpose. */
export const ZCODE_UA = /^ZCode\//i;

/** Keys must equal the literals `classifyClient` returns. Every other label maps to "unknown". */
export const UA_LABEL_TO_KIND: Record<string, ClientKind> = {
  "Claude Code": "claude-code",
  Codex: "codex",
};

export function detectClientKind(rawUa: string | string[] | undefined): ClientKind {
  const ua = sanitizeUserAgent(rawUa);
  if (!ua) return "unknown";
  // Must run before classifyClient: it labels a real ZCode UA "AI SDK".
  if (ZCODE_UA.test(ua)) return "zcode";
  const kind = UA_LABEL_TO_KIND[classifyClient(ua)];
  return kind ?? "unknown";
}
