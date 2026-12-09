import crypto from "node:crypto";

/**
 * Observability for `<tool_call>` blocks that could not be turned into a client tool call.
 *
 * Both the batch parser (`parseToolCallsFromText`) and the streaming filter hand an unrecoverable block
 * back to the client as plain text. That is the right fallback, but it used to be silent, so a model that
 * keeps emitting broken JSON or an undeclared tool name looked exactly like a model that chose to answer
 * in prose. This records one structured event per distinct block: reason, sanitized tool name, block size
 * and a short hash. The block body is never logged (it can contain file contents or secrets).
 *
 * Switch: `TOOL_CALL_PARSE_LOG=false` turns the event off. Parsing behaviour is unchanged either way.
 */

const seen = new Set<string>();
const MAX_SEEN = 512;

export function isToolCallParseLogEnabled(): boolean {
  const raw = process.env.TOOL_CALL_PARSE_LOG?.trim().toLowerCase();
  return !(raw === "false" || raw === "0" || raw === "off");
}

export function classifyToolCallParseFailure(parsed: unknown, allowed?: boolean): string {
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return "bad_json";
  const p = parsed as Record<string, unknown>;
  if (typeof p.name !== "string" || !p.name.trim()) return "missing_name";
  if (allowed === false) return "undeclared_name";
  const args = p.arguments ?? p.input ?? p.parameters;
  if (args !== undefined && args !== null && typeof args !== "object" && typeof args !== "string") {
    return "args_not_object";
  }
  return allowed === true ? "rejected_by_normalizer" : "undeclared_or_rejected";
}

export function logToolCallParseFailure(
  path: "batch" | "stream",
  rawBlock: string,
  parsed: unknown,
  allowed?: boolean,
): void {
  if (!isToolCallParseLogEnabled()) return;
  const key = crypto.createHash("sha1").update(rawBlock).digest("hex").slice(0, 12);
  // Cold replays re-parse the same historical text every turn; report each distinct block once.
  if (seen.has(key)) return;
  if (seen.size >= MAX_SEEN) seen.clear();
  seen.add(key);
  const name =
    parsed && typeof parsed === "object" && typeof (parsed as Record<string, unknown>).name === "string"
      ? String((parsed as Record<string, unknown>).name).trim().slice(0, 64).replace(/[^\w.:-]/g, "_")
      : "";
  console.warn(
    JSON.stringify({
      event: "tool_call_parse_failed",
      path,
      reason: classifyToolCallParseFailure(parsed, allowed),
      ...(name ? { tool: name } : {}),
      blockChars: rawBlock.length,
      key,
    }),
  );
}

/** Test hook: forget which blocks were already reported. */
export function resetToolCallParseLogForTests(): void {
  seen.clear();
}
