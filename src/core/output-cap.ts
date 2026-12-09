/**
 * Client `max_tokens` / `max_completion_tokens` / `max_output_tokens` enforcement.
 *
 * Native APIs stop generation at the requested cap and report `stop_reason: max_tokens` (Anthropic) /
 * `finish_reason: length` (OpenAI) / `status: incomplete` (Responses). AWS Quick has no wire field for it, so the
 * gateway counts assistant prose as it streams and cuts at the boundary. Only prose is counted: thinking and
 * `<tool_call>` payloads never pass through this cap, so a tool call can never be cut in half by it.
 *
 * Token counts are an estimate (~4 chars per token, 1 token per CJK char) and deliberately never over-count wide
 * scripts, so a legitimate answer is not cut early. `ENFORCE_MAX_OUTPUT_TOKENS=false` restores the old behaviour
 * (cap accepted, validated, ignored).
 */

const CHARS_PER_TOKEN = 4;

export function isMaxOutputEnforced(env: NodeJS.ProcessEnv = process.env): boolean {
  const v = env.ENFORCE_MAX_OUTPUT_TOKENS?.trim().toLowerCase();
  return v !== "false" && v !== "0" && v !== "off" && v !== "no";
}

/** First valid positive-integer cap among `keys` (callers already range-validated the request). */
export function resolveMaxOutputTokens(
  body: Record<string, unknown>,
  keys: readonly string[],
): number | undefined {
  for (const key of keys) {
    const v = body[key];
    if (typeof v === "number" && Number.isInteger(v) && v >= 1) return v;
  }
  return undefined;
}

function tokenWeight(cp: number): number {
  if (
    (cp >= 0x2e80 && cp <= 0x9fff) ||
    (cp >= 0xac00 && cp <= 0xd7af) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xff00 && cp <= 0xffef) ||
    cp >= 0x20000
  ) {
    return 1;
  }
  return 1 / CHARS_PER_TOKEN;
}

export interface OutputCapFeedResult {
  /** Prefix of the chunk that still fits under the cap. */
  emit: string;
  /** True once more text arrived than the cap allows (generation must stop with `length`). */
  hit: boolean;
}

/**
 * Streaming cap. `hit` is only reported when text beyond the cap actually arrives, so a reply that ends exactly at
 * the limit stays a normal `end_turn` / `stop`, like the native APIs.
 */
export class OutputTokenCap {
  private used = 0;
  private exceeded = false;

  constructor(private readonly maxTokens: number) {}

  isHit(): boolean {
    return this.exceeded;
  }

  feed(chunk: string): OutputCapFeedResult {
    if (this.exceeded) return { emit: "", hit: true };
    let idx = 0;
    for (const ch of chunk) {
      const w = tokenWeight(ch.codePointAt(0) ?? 0);
      if (this.used + w > this.maxTokens + 1e-9) {
        this.exceeded = true;
        return { emit: chunk.slice(0, idx), hit: true };
      }
      this.used += w;
      idx += ch.length;
    }
    return { emit: chunk, hit: false };
  }
}
