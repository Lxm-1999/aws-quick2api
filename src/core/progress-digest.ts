/**
 * Deterministic session-progress digest for oversized cold replays.
 *
 * When a cold replay exceeds the single-frame budget the whole transcript goes into an OOB `.txt`
 * attachment and only the session start, the opening of the latest request and the tail stay inline
 * (see `buildOutOfBandContextPrompt`). Everything settled in the middle of a long session - the todo
 * list, which files were already edited, what the user asked along the way - is then reachable only by
 * reading the attachment, which the model frequently skips, so late turns "forget" mid-session state.
 *
 * This extracts that state locally from the client's own tool calls and user turns in the transcript:
 * no upstream call, no account cost, same input -> same bytes (stable upstream prefix).
 *
 * Switch: `OOB_PROGRESS_DIGEST=false` restores the previous inline layout byte-for-byte.
 */

const TOOL_CALL_RE = /<tool_call>\s*(\{[\s\S]*?\})\s*<\/tool_call>/g;
const USER_BLOCK_RE =
  /(?:^|\n)\[USER\]:[ \t]*\r?\n([\s\S]*?)(?=\n\n\[(?:USER|ASSISTANT|TOOL_RESULT|SYSTEM)\b|$)/g;
const USER_NOISE_RE =
  /<(caller_context|system-reminder|context_note|total_tokens)\b[^>]*>[\s\S]*?<\/\1>|\[Context note\][\s\S]*?\[\/Context note\]|\[Image:[^\]\n]*\]/g;

const FILE_TOOLS = new Set(["Edit", "MultiEdit", "Write", "client_Write", "NotebookEdit", "str_replace_based_edit_tool"]);
const TODO_TOOLS = new Set(["TodoWrite", "todo_write"]);
const STATUS_LABEL: Record<string, string> = { completed: "done", in_progress: "doing", pending: "todo" };

const MAX_TODOS = 12;
const MAX_REQUESTS = 6;
const MAX_FILES = 10;

export interface SessionProgress {
  requests: string[];
  todos: Array<{ status: string; content: string }> | null;
  files: string[];
}

export function isProgressDigestEnabled(): boolean {
  const raw = process.env.OOB_PROGRESS_DIGEST?.trim().toLowerCase();
  return !(raw === "false" || raw === "0" || raw === "off");
}

function oneLine(s: string, max: number): string {
  const t = s.replace(/\s+/g, " ").trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
}

// `buildOutOfBandContextPrompt` is called ~15x per turn by the inline-window binary search on the same
// transcript string; parse once.
let cacheSrc: string | undefined;
let cacheParsed: SessionProgress | undefined;

export function parseSessionProgress(transcript: string): SessionProgress {
  if (transcript === cacheSrc && cacheParsed) return cacheParsed;
  let todos: SessionProgress["todos"] = null;
  const files: string[] = [];
  for (const m of transcript.matchAll(TOOL_CALL_RE)) {
    let call: unknown;
    try {
      call = JSON.parse(m[1]!);
    } catch {
      continue;
    }
    if (!call || typeof call !== "object") continue;
    const { name, arguments: args } = call as { name?: unknown; arguments?: unknown };
    if (typeof name !== "string" || !args || typeof args !== "object") continue;
    const a = args as Record<string, unknown>;
    if (TODO_TOOLS.has(name) && Array.isArray(a.todos)) {
      todos = a.todos
        .filter((t): t is Record<string, unknown> => Boolean(t) && typeof t === "object")
        .filter((t) => typeof t.content === "string" && t.content.trim() !== "")
        .map((t) => ({
          status: STATUS_LABEL[String(t.status)] ?? String(t.status ?? "todo"),
          content: oneLine(String(t.content), 140),
        }))
        .slice(0, MAX_TODOS);
    } else if (FILE_TOOLS.has(name)) {
      const p = a.file_path ?? a.path ?? a.notebook_path;
      if (typeof p === "string" && p.trim()) {
        const idx = files.indexOf(p);
        if (idx !== -1) files.splice(idx, 1);
        files.push(p);
      }
    }
  }

  const requests: string[] = [];
  for (const m of transcript.matchAll(USER_BLOCK_RE)) {
    const body = (m[1] ?? "").replace(USER_NOISE_RE, "");
    const line = body
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find((l) => l !== "" && !l.startsWith("[") && !l.startsWith("<") && !l.startsWith("推理要求"));
    if (!line) continue;
    const text = oneLine(line, 120);
    const idx = requests.indexOf(text);
    if (idx !== -1) requests.splice(idx, 1);
    requests.push(text);
  }

  const parsed: SessionProgress = {
    requests: requests.slice(-MAX_REQUESTS),
    todos: todos && todos.length > 0 ? todos : null,
    files: files.slice(-MAX_FILES),
  };
  cacheSrc = transcript;
  cacheParsed = parsed;
  return parsed;
}

export function renderProgressDigest(p: SessionProgress, maxChars: number): string {
  const sections: string[][] = [];
  if (p.todos) sections.push(["Latest todo list (client's last TodoWrite):", ...p.todos.map((t) => `- [${t.status}] ${t.content}`)]);
  if (p.requests.length) sections.push(["Recent user requests (oldest -> newest):", ...p.requests.map((r) => `- ${r}`)]);
  if (p.files.length) sections.push(["Files edited so far (most recent last):", ...p.files.map((f) => `- ${f}`)]);
  if (sections.length === 0) return "";

  const head =
    "[Session progress digest - extracted locally from the attached archive; re-read a file before relying on its contents]";
  const tail = "[/Session progress digest]";
  let used = head.length + tail.length + 2;
  if (used > maxChars) return "";
  const out: string[] = [head];
  for (const section of sections) {
    const kept: string[] = [];
    for (const line of section) {
      if (used + line.length + 1 > maxChars) break;
      kept.push(line);
      used += line.length + 1;
    }
    if (kept.length > 1) out.push(...kept);
    else if (kept.length === 1) used -= kept[0]!.length + 1; // a section title with no items is noise
  }
  if (out.length === 1) return "";
  out.push(tail);
  return out.join("\n");
}

export function buildSessionProgressDigest(transcript: string, maxChars: number): string {
  if (maxChars < 200 || !transcript) return "";
  return renderProgressDigest(parseSessionProgress(transcript), maxChars);
}
