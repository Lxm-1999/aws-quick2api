import type { ParsedProtocolTurn } from "./types.js";

/**
 * Main gate for the automatic file-level session cleanup. Pure and protocol-agnostic: it reads only
 * structural markers (roles, item types, block types) from the tail of the raw request body and never
 * reads, returns or logs any text. Anything it cannot read is refused (fail closed): a wrong answer
 * can only disable the cleanup, never widen it.
 *
 * The shapes are derived from the protocol adapters (anthropic.ts, openai-chat.ts, openai-responses.ts)
 * and the protocol contracts, not observed on real client traffic.
 */
export type TailShape = "fresh" | "after_tool_use" | "unreadable";
export type TailKind = "user" | "assistant" | "assistant_tool" | "tool_result";
export type TrimGateReason = "not_zcode" | "no_tools" | "tail_unreadable" | "tool_loop_tail";

type ItemKind = TailKind | "skip" | "unknown";

const MAX_TAIL_KINDS = 4;
const CALL_OUTPUT_ITEM = /(^|_)call_output$/;
const CALL_ITEM = /(^|_)call$/;
const TOOL_USE_BLOCK = /(^|_)tool_use$/;
const TOOL_RESULT_BLOCK = /(^|_)tool_result$/;

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function hasBlock(content: unknown, re: RegExp): boolean {
  return Array.isArray(content) && content.some((b) => isObject(b) && typeof b.type === "string" && re.test(b.type));
}

function kindOf(item: unknown): ItemKind {
  if (!isObject(item)) return "skip";
  const role = typeof item.role === "string" ? item.role.trim().toLowerCase() : "";
  const type = typeof item.type === "string" ? item.type : "";
  if (role === "system" || role === "developer") return "skip";
  // OpenAI Chat tool results, and the legacy `function` role (fail closed: treated as a tool result).
  if (role === "tool" || role === "function") return "tool_result";
  if (!role) {
    // OpenAI Responses items carry no role.
    if (type === "reasoning" || type === "item_reference") return "skip";
    if (CALL_OUTPUT_ITEM.test(type)) return "tool_result";
    if (CALL_ITEM.test(type)) return "assistant_tool";
  }
  if (role === "assistant") {
    const hasToolCalls = Array.isArray(item.tool_calls) && item.tool_calls.length > 0;
    const hasLegacyCall = isObject(item.function_call);
    if (hasToolCalls || hasLegacyCall || hasBlock(item.content, TOOL_USE_BLOCK) || hasBlock(item.content, TOOL_RESULT_BLOCK)) {
      return "assistant_tool";
    }
    return "assistant";
  }
  if (role === "user" || (!role && type === "message")) {
    // Anthropic puts tool results inside a user message.
    return hasBlock(item.content, TOOL_RESULT_BLOCK) ? "tool_result" : "user";
  }
  return "unknown";
}

function tailItems(rawBody: unknown): unknown[] | undefined {
  if (!isObject(rawBody)) return undefined;
  if (Array.isArray(rawBody.messages)) return rawBody.messages;
  if (Array.isArray(rawBody.input)) return rawBody.input;
  return undefined;
}

/**
 * Scan from the tail: the first tool result / tool-calling assistant means a tool loop is in flight
 * (`after_tool_use`); the first plain assistant (not the very last entry) or only user entries mean a
 * fresh user turn. Prefilled assistant tails, unknown entries before a verdict, and empty bodies are unreadable.
 */
export function classifyTail(rawBody: unknown): { shape: TailShape; tailKinds: TailKind[] } {
  const items = tailItems(rawBody);
  const tailKinds: TailKind[] = [];
  if (!items) return { shape: "unreadable", tailKinds };
  let shape: TailShape | undefined;
  for (let i = items.length - 1; i >= 0; i -= 1) {
    const kind = kindOf(items[i]);
    if (kind === "skip") continue;
    if (kind === "unknown") {
      if (shape === undefined) shape = "unreadable";
      break;
    }
    const isFirst = tailKinds.length === 0;
    if (tailKinds.length < MAX_TAIL_KINDS) tailKinds.push(kind);
    if (shape === undefined) {
      if (kind === "tool_result" || kind === "assistant_tool") shape = "after_tool_use";
      else if (kind === "assistant") shape = isFirst ? "unreadable" : "fresh";
    }
    if (shape !== undefined && tailKinds.length >= MAX_TAIL_KINDS) break;
  }
  if (shape === undefined) shape = tailKinds.length === 0 ? "unreadable" : "fresh";
  return { shape, tailKinds };
}

export interface TrimGateResult {
  allowed: boolean;
  reason?: TrimGateReason;
  tail: TailShape;
  tailKinds: TailKind[];
}

export function evaluateTrimGate(
  turn: Pick<ParsedProtocolTurn, "clientKind" | "tools" | "toolChoice" | "rawBody">,
): TrimGateResult {
  const { shape, tailKinds } = classifyTail(turn.rawBody);
  const result = (allowed: boolean, reason?: TrimGateReason): TrimGateResult => ({
    allowed,
    ...(reason ? { reason } : {}),
    tail: shape,
    tailKinds,
  });
  if ((turn.clientKind ?? "unknown") !== "zcode") return result(false, "not_zcode");
  // Same predicate as the "client tools are active" check in turn-failover.ts.
  if (!(Array.isArray(turn.tools) && turn.tools.length > 0 && turn.toolChoice !== "none")) return result(false, "no_tools");
  if (shape === "unreadable") return result(false, "tail_unreadable");
  if (shape === "after_tool_use") return result(false, "tool_loop_tail");
  return result(true);
}
