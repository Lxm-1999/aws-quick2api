export const TOOL_CALL_OPEN = "<tool_call>";
export const TOOL_CALL_CLOSE = "</tool_call>";

export function lruGet(cache: Map<string, string>, key: string): string | undefined {
  const hit = cache.get(key);
  if (hit !== undefined) {
    cache.delete(key);
    cache.set(key, hit);
  }
  return hit;
}

export function lruSet(cache: Map<string, string>, key: string, value: string, maxSize: number): void {
  if (cache.size >= maxSize) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.set(key, value);
}

export interface FenceState {
  char: "`" | "~" | null;
  len: number;
  linePrefix: string;
}

function capLinePrefix(line: string): string {
  if (line.length <= 96) return line;
  const head = line.slice(0, 64);
  const restHasBacktick = line.indexOf("`", 64) !== -1;
  const restHasNonSpace = /\S/.test(line.slice(64));
  return `${head}${restHasBacktick ? "`" : restHasNonSpace ? "x" : ""}`;
}

export function updateFenceStateForSegment(state: FenceState, segment: string): void {
  if (!segment) return;
  const nlIdx = segment.indexOf("\n");
  if (nlIdx === -1) {
    state.linePrefix = capLinePrefix(state.linePrefix + segment);
    return;
  }
  const combined = state.linePrefix + segment;
  const lines = combined.split("\n");
  state.linePrefix = capLinePrefix(lines.pop() ?? "");
  for (const line of lines) {
    applyFenceLine(state, line);
  }
}

function applyFenceLine(state: FenceState, line: string): void {
  const m = /^\s*(`{3,}|~{3,})(.*)$/.exec(line);
  if (!m) return;
  const marker = m[1]!;
  const rest = m[2] ?? "";
  const ch = marker[0] as "`" | "~";
  if (state.char === null) {
    // Opening fence: backtick fences cannot contain backticks in info string per CommonMark
    if (ch === "`" && rest.includes("`")) return;
    state.char = ch;
    state.len = marker.length;
  } else if (state.char === ch && marker.length >= state.len && rest.trim() === "") {
    // Closing fence: same char, >= opening length, no trailing info text
    state.char = null;
    state.len = 0;
  }
}

export function isInsideOpenFence(state: FenceState): boolean {
  return state.char !== null;
}
