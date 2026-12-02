import crypto from "node:crypto";
import { normalizeSystemPromptForHash, normalizeUserTurnForHash } from "../utils/hash.js";

function shortHash(prefix: string, raw: string): string {
  const hex = crypto.createHash("sha256").update(raw).digest("hex").slice(0, 16);
  return `${prefix}_${hex}`;
}

/**
 * Derive a deterministic conversation key / local replay anchor:
 *  1. Explicit client session header (`x-session-id`, `session-id`, `x-session-affinity`, etc.)
 *  2. Explicit body cache/session field (`prompt_cache_key`, `metadata.session_id`, Claude Code `metadata.user_id`)
 *  3. Implicit anchor hash of `systemPrompt + firstUserTurnText` (keeps multi-turn chats on a stable
 *     conversation key even when the client sends no session headers!)
 */
export function deriveConversationKey(params: {
  headers: Record<string, string | string[] | undefined>;
  rawBody: Record<string, unknown>;
  systemPrompt?: string;
  firstUserText?: string;
}): string | undefined {
  const { headers, rawBody, systemPrompt, firstUserText } = params;

  const headerCandidates = [
    "x-session-id",
    "session-id",
    "session_id",
    "x-session-affinity",
    "x-conversation-id",
    "openai-conversation-id"
  ];
  for (const h of headerCandidates) {
    const val = headers[h];
    const str = Array.isArray(val) ? val[0] : val;
    if (typeof str === "string" && str.trim()) {
      return shortHash("hdr", str.trim());
    }
  }

  if (typeof rawBody.prompt_cache_key === "string" && rawBody.prompt_cache_key.trim()) {
    return shortHash("pck", rawBody.prompt_cache_key.trim());
  }

  if (rawBody.metadata && typeof rawBody.metadata === "object" && !Array.isArray(rawBody.metadata)) {
    const meta = rawBody.metadata as Record<string, unknown>;
    for (const k of ["session_id", "conversation_id"]) {
      if (typeof meta[k] === "string" && (meta[k] as string).trim()) {
        return shortHash("meta", (meta[k] as string).trim());
      }
    }
    if (typeof meta.user_id === "string" && meta.user_id.trim()) {
      // Combine `metadata.user_id` with the first user turn anchor (stripping volatile IDE metadata
      // envelopes and timestamps) so the same conversation keeps one key across turns while separate
      // windows and parallel subagents get distinct keys.
      const rawFirst = (firstUserText || "").trim();
      const effectiveFirst = normalizeUserTurnForHash(rawFirst) || rawFirst;
      if (effectiveFirst) {
        return shortHash("meta", `${meta.user_id.trim()}\0${effectiveFirst.slice(0, 1024)}`);
      }
      return shortHash("meta", meta.user_id.trim());
    }
  }

  if (typeof rawBody.user === "string" && rawBody.user.trim()) {
    // Combine `user` + first message anchor so one user's separate chat windows don't collide unnecessarily,
    // while the same chat window keeps a stable key even when clients mutate dynamic system prompts or IDE metadata.
    const rawFirst = (firstUserText || "").trim();
    const trimmedFirst = normalizeUserTurnForHash(rawFirst) || rawFirst;
    const sysAnchor = trimmedFirst.length >= 16 ? "" : normalizeSystemPromptForHash(systemPrompt || "").slice(0, 512);
    const anchor = `${rawBody.user.trim()}\0${sysAnchor}\0${trimmedFirst.slice(0, 1024)}`;
    return shortHash("usr", anchor);
  }

  const rawFirstImplicit = (firstUserText || "").trim();
  const strippedFirstImplicit = normalizeUserTurnForHash(rawFirstImplicit);
  const trimmedFirst = strippedFirstImplicit || rawFirstImplicit;
  if (trimmedFirst) {
    // When the first user message is substantive (>= 16 chars), anchor on it alone so dynamic
    // system prompt edits (timestamps, memory lists, todo states in Witan/Agent clients)
    // never break the conversation key or warm thread reuse.
    const sysAnchor = trimmedFirst.length >= 16 ? "" : normalizeSystemPromptForHash(systemPrompt || "").slice(0, 512);
    const anchor = `${sysAnchor}\0${trimmedFirst.slice(0, 1024)}`;
    return shortHash("anc", anchor);
  }

  return undefined;
}
