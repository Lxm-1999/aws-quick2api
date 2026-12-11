import type { ClientKind } from "./client-detect.js";

/**
 * "Take back the blocked message" hint appended to the gateway's block notices. Pure text, no I/O.
 * Taking a message back only stops LATER requests from carrying it; it never makes blocked text pass.
 *
 * Only clients with a documented way to go back get a dedicated block. Everything else (including ZCode
 * and unknown clients) gets the generic block, which names no command, shortcut or menu. Every block is
 * built by `compose`, so REWIND_HINT_MARKER is present exactly once and doubles as the de-dup key.
 */
export const REWIND_HINT_MARKER = "（可选）撤回被拦截的消息 / Optional: take back the blocked message";

interface RewindHintEntry {
  zh: string;
  en: string;
  /** Where the wording came from and when it was last checked. */
  source: string;
}

function compose(zh: string, en: string): string {
  return `\n\n${REWIND_HINT_MARKER}\n${zh}\n${en}`;
}

/** Keys are exactly the clients with a documented rewind path; adding one must come with evidence. */
export const REWIND_HINTS: Partial<Record<ClientKind, RewindHintEntry>> = {
  "claude-code": {
    zh:
      "若你使用的是 Claude Code：在输入框为空时连按两次 Esc，或输入 /rewind，选中被拦截的那条用户消息，" +
      "再选 Restore conversation（只回退对话、保留代码）；回退后请先发一条新消息再退出，否则被撤回的消息可能回来。" +
      "界面以你当前版本为准。",
    en:
      "If you use Claude Code: press Esc twice when the prompt input is empty, or run /rewind, select the blocked user message, " +
      "then choose Restore conversation (rolls back the conversation only and keeps your code). Send a new message before you exit, " +
      "otherwise the rolled-back message may come back. The exact UI may differ by version.",
    source: "https://code.claude.com/docs/en/checkpointing (re-fetched and checked 2026-12-11; not tried in a live client)",
  },
  codex: {
    zh:
      "若你使用的是 Codex：在输入框为空时连按两次 Esc，编辑上一条用户消息并从该处分叉对话。" +
      "界面以你当前版本为准。",
    en:
      "If you use Codex: press Esc twice when the prompt input is empty, edit the previous user message, " +
      "and fork the conversation from that point. The exact UI may differ by version.",
    source:
      "https://developers.openai.com/codex/cli/features (wording taken from an earlier fetch; NOT re-fetched on 2026-12-11, the fetch failed; re-check before release)",
  },
};

const GENERIC_HINT = compose(
  "如需把这条被拦截的消息从对话历史里撤回，请使用你所用客户端自带的『回到上一条消息』功能，或新开会话再继续；" +
    "撤回只是让之后的请求不再带上这条消息。",
  "To drop the blocked message from your history, use your client's own feature for going back to the previous message, " +
    "or start a new chat; this only stops later requests from carrying it.",
);

export function buildRewindHint(kind?: ClientKind): string {
  const entry =
    kind !== undefined && Object.prototype.hasOwnProperty.call(REWIND_HINTS, kind) ? REWIND_HINTS[kind] : undefined;
  return entry ? compose(entry.zh, entry.en) : GENERIC_HINT;
}

/** Appends the hint once; a message that already carries the marker is returned unchanged. */
export function appendRewindHint(message: string, kind?: ClientKind): string {
  if (message.includes(REWIND_HINT_MARKER)) return message;
  return message + buildRewindHint(kind);
}
