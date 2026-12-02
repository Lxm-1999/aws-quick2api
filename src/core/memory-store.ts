/**
 * Gateway-side cross-conversation memory (the local counterpart of the upstream cloud memory).
 *
 * `SessionLedger` replays ONE conversation's history after an account swap or a restart. This store
 * is different: it keeps short durable FACTS the user explicitly asked to be remembered, and they
 * outlive any single conversation. Accounts only supply traffic; what the assistant "remembers" lives
 * here, so swapping accounts never changes it.
 *
 * Extraction is deterministic (explicit "remember ..." directives only). No upstream call is made,
 * so it costs no quota and cannot be fooled into storing arbitrary model output.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import fsPromises from "node:fs/promises";
import path from "node:path";
import { chmodBestEffort } from "./fs-chmod.js";
import { renameSyncWithRetry, renameWithRetry } from "./fs-rename.js";
import { chmodBestEffortSync } from "./fs-chmod.js";

export interface MemoryFact {
  id: string;
  /** Isolation boundary (e.g. one gateway client key). Facts never leak across scopes. */
  scope: string;
  text: string;
  createdAt: number;
  updatedAt: number;
  /** Conversation key the fact was first seen in (diagnostics only). */
  source?: string;
}

export interface MemoryStoreOptions {
  dataDir?: string;
  /** Max facts kept per scope; oldest (by updatedAt) are dropped beyond this. */
  maxFactsPerScope?: number;
  /** Max characters stored for a single fact. */
  maxFactChars?: number;
  flushDelayMs?: number;
}

const DEFAULT_MAX_FACTS_PER_SCOPE = 200;
const DEFAULT_MAX_FACT_CHARS = 300;
const DEFAULT_FLUSH_DELAY_MS = 750;
export const MEMORY_BLOCK_OPEN = "[GATEWAY MEMORY]";
export const MEMORY_BLOCK_CLOSE = "[/GATEWAY MEMORY]";

/** Explicit directives only: "记住 …", "请记住：…", "remember that …", "don't forget …". */
const DIRECTIVE_RE =
  /(?:请?(?:你)?(?:务必)?记住|记一下|记下|别忘了|不要忘记|remember(?:\s+that)?|don'?t\s+forget|keep\s+in\s+mind(?:\s+that)?)\s*[:：,，]?\s*([^\n]+)/gi;

function normalize(text: string): string {
  return text.replace(/\s+/g, " ").trim().toLowerCase();
}

/** Pull the facts out of one user message. Returns [] when there is no explicit directive. */
export function extractMemoryFacts(userText: string, maxFactChars = DEFAULT_MAX_FACT_CHARS): string[] {
  const out: string[] = [];
  if (!userText) return out;
  DIRECTIVE_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = DIRECTIVE_RE.exec(userText)) !== null) {
    // Back-references ("我之前让你记住的…", "you remembered …") describe a past request; they are not a
    // new one. Look at the few characters in front of the directive word.
    const lead = userText.slice(Math.max(0, m.index - 8), m.index);
    if (/(?:让|叫|之前|曾经|刚才|上次|已经|曾)\s*(?:你)?\s*$/.test(lead)) continue;
    let body = (m[1] ?? "").trim();
    // A question is a lookup, never a fact to store.
    if (/[?？]\s*$/.test(body) || /(?:是什么|是啥|是谁|多少|吗|呢)\s*[。.!！]?$/.test(body)) continue;
    // Drop trailing reply-instructions such as "。只回 OK。" — they are not part of the fact.
    body = body.replace(/[。.!！]?\s*(?:只回|只需回复|只要回复|reply\s+with|just\s+reply)[^\n]*$/i, "").trim();
    body = body.replace(/[。.!！;；]+$/, "").trim();
    if (body.length < 2) continue;
    // Unexpanded template variables ("${code}", "{{name}}", "%VAR%") mean the sender's script never
    // filled the value in; storing the literal placeholder would poison later recall.
    if (/\$\{[^}]*\}|\{\{[^}]*\}\}|%[A-Za-z_][A-Za-z0-9_]*%/.test(body)) continue;
    out.push(body.length > maxFactChars ? `${body.slice(0, maxFactChars)}…` : body);
  }
  return out;
}

/**
 * Text of the NEWEST user message in a raw request body (Anthropic/OpenAI `messages`, or Responses
 * `input`). Read from the body rather than from the hash-grouped `incrementalUserText`, which is only
 * set for turn index > 0 — a first-turn "remember …" would otherwise never be seen.
 * Returns "" when the last non-system message is not from the user (e.g. an assistant prefill).
 */
export function latestUserTextFromBody(body: unknown): string {
  const b = body as { messages?: unknown; input?: unknown } | undefined;
  const list = Array.isArray(b?.messages) ? b!.messages : Array.isArray(b?.input) ? b!.input : [];
  for (let i = (list as unknown[]).length - 1; i >= 0; i -= 1) {
    const m = (list as unknown[])[i] as { role?: unknown; content?: unknown } | null;
    if (!m || typeof m !== "object") continue;
    if (m.role === "system" || m.role === "developer") continue;
    if (m.role !== "user") return "";
    const c = m.content;
    if (typeof c === "string") return c;
    if (Array.isArray(c)) {
      return c
        .filter((p): p is { type: string; text: string } =>
          !!p && typeof p === "object" &&
          ((p as { type?: unknown }).type === "text" || (p as { type?: unknown }).type === "input_text") &&
          typeof (p as { text?: unknown }).text === "string")
        .map((p) => p.text)
        .join("\n");
    }
    return "";
  }
  return "";
}

export class MemoryStore {
  private readonly filePath: string;
  private readonly maxFactsPerScope: number;
  private readonly maxFactChars: number;
  private readonly flushDelayMs: number;
  private readonly facts = new Map<string, MemoryFact>();
  private flushTimer: NodeJS.Timeout | null = null;
  private flushInFlight = false;
  private dirty = false;

  constructor(opts: MemoryStoreOptions = {}) {
    const dir = opts.dataDir || process.env.DATA_DIR?.trim() || process.cwd();
    this.filePath = path.join(dir, "memory-store.json");
    this.maxFactsPerScope =
      opts.maxFactsPerScope && opts.maxFactsPerScope > 0 ? opts.maxFactsPerScope : DEFAULT_MAX_FACTS_PER_SCOPE;
    this.maxFactChars =
      opts.maxFactChars && opts.maxFactChars > 0 ? opts.maxFactChars : DEFAULT_MAX_FACT_CHARS;
    this.flushDelayMs =
      typeof opts.flushDelayMs === "number" && opts.flushDelayMs >= 0 ? opts.flushDelayMs : DEFAULT_FLUSH_DELAY_MS;
    this.load();
  }

  /** Move all facts to a new client scope (e.g. after a gateway sub-key rotation). */
  rekeyScope(oldScope: string, newScope: string): number {
    const from = oldScope.trim();
    const to = newScope.trim();
    if (!from || !to || from === to) return 0;
    let changed = 0;
    for (const fact of this.facts.values()) {
      if (fact.scope === from) {
        fact.scope = to;
        changed += 1;
      }
    }
    if (changed > 0) this.scheduleFlush();
    return changed;
  }

  private load(): void {
    try {
      if (!fs.existsSync(this.filePath)) return;
      const raw = fs.readFileSync(this.filePath, "utf8");
      if (!raw.trim()) return;
      const parsed = JSON.parse(raw) as { facts?: MemoryFact[] };
      for (const f of parsed.facts ?? []) {
        if (f && typeof f.id === "string" && typeof f.scope === "string" && typeof f.text === "string") {
          this.facts.set(f.id, f);
        }
      }
    } catch (err) {
      // A corrupt memory file must never take the gateway down.
      console.warn(
        JSON.stringify({
          event: "memory_store_load_failed",
          file: this.filePath,
          message: err instanceof Error ? err.message : String(err),
        }),
      );
    }
  }

  /** Store one fact. A fact already present in the scope is only refreshed (no duplicates). */
  add(scope: string, text: string, source?: string): MemoryFact | undefined {
    const clean = text.trim();
    if (!scope || clean.length < 2) return undefined;
    const stored = clean.length > this.maxFactChars ? `${clean.slice(0, this.maxFactChars)}…` : clean;
    const norm = normalize(stored);
    const now = Date.now();
    for (const f of this.facts.values()) {
      if (f.scope === scope && normalize(f.text) === norm) {
        f.updatedAt = now;
        this.scheduleFlush();
        return f;
      }
    }
    const fact: MemoryFact = {
      id: crypto.randomBytes(6).toString("hex"),
      scope,
      text: stored,
      createdAt: now,
      updatedAt: now,
      ...(source ? { source } : {}),
    };
    this.facts.set(fact.id, fact);
    this.enforceLimits(scope);
    this.scheduleFlush();
    return fact;
  }

  /** Extract explicit "remember …" directives from a user message and store them. */
  ingestUserText(scope: string, userText: string, source?: string): number {
    let n = 0;
    // Client-injected reminder blocks (ZCode appends them to user turns) are boilerplate, not user
    // intent; their "remember …" wording must never become a stored fact.
    // Tool output is serialized into the user turn as "[TOOL_RESULT id=…]: … [/TOOL_RESULT]" text (or an
    // unterminated tail when truncated). File contents and command output often contain "remember …"
    // wording, so it must never be scanned for directives.
    const cleaned = (userText ?? "")
      .replace(/\[TOOL_RESULT\b[^\]]*\]:?[\s\S]*?(?:\[\/TOOL_RESULT\]|$)/gi, " ")
      .replace(/<tool_result\b[\s\S]*?(?:<\/tool_result>|$)/gi, " ")
      .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/gi, " ")
      .replace(new RegExp(`${MEMORY_BLOCK_OPEN.replace(/[[\]]/g, "\\$&")}[\\s\\S]*?${MEMORY_BLOCK_CLOSE.replace(/[[\]/]/g, "\\$&")}`, "g"), " ");
    for (const t of extractMemoryFacts(cleaned, this.maxFactChars)) {
      if (this.add(scope, t, source)) n += 1;
    }
    return n;
  }

  /** Newest first. */
  list(scope: string): MemoryFact[] {
    return [...this.facts.values()]
      .filter((f) => f.scope === scope)
      .sort((a, b) => b.updatedAt - a.updatedAt);
  }

  remove(id: string): boolean {
    const ok = this.facts.delete(id);
    if (ok) this.scheduleFlush();
    return ok;
  }

  /**
   * Text block to put in front of a cold-replayed transcript. Empty string when the scope has no
   * facts. Newest facts first so a char budget keeps the most recent ones.
   */
  buildBlock(scope: string, maxChars = 2000): string {
    const facts = this.list(scope);
    if (facts.length === 0) return "";
    const lines: string[] = [];
    let used = MEMORY_BLOCK_OPEN.length + MEMORY_BLOCK_CLOSE.length + 80;
    for (const f of facts) {
      const line = `- ${f.text}`;
      if (used + line.length + 1 > maxChars) break;
      lines.push(line);
      used += line.length + 1;
    }
    if (lines.length === 0) return "";
    return (
      `${MEMORY_BLOCK_OPEN}\n` +
      `Facts the user previously asked you to remember (apply them when relevant):\n` +
      `${lines.join("\n")}\n` +
      `${MEMORY_BLOCK_CLOSE}\n\n`
    );
  }

  stats(): { facts: number; scopes: number; totalBytes: number; file: string } {
    let bytes = 0;
    const scopes = new Set<string>();
    for (const f of this.facts.values()) {
      bytes += Buffer.byteLength(f.text, "utf8");
      scopes.add(f.scope);
    }
    return { facts: this.facts.size, scopes: scopes.size, totalBytes: bytes, file: this.filePath };
  }

  private enforceLimits(scope: string): void {
    const inScope = this.list(scope);
    if (inScope.length <= this.maxFactsPerScope) return;
    for (const f of inScope.slice(this.maxFactsPerScope)) this.facts.delete(f.id);
  }

  private scheduleFlush(): void {
    this.dirty = true;
    if (this.flushTimer || this.flushInFlight) return;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null;
      void this.flushAsync();
    }, this.flushDelayMs);
    this.flushTimer.unref?.();
  }

  private payload(): string {
    return JSON.stringify({ version: 1, updatedAt: new Date().toISOString(), facts: [...this.facts.values()] });
  }

  private async flushAsync(): Promise<void> {
    if (!this.dirty || this.flushInFlight) return;
    this.dirty = false;
    this.flushInFlight = true;
    let written = false;
    try {
      await fsPromises.mkdir(path.dirname(this.filePath), { recursive: true });
      const tmp = `${this.filePath}.${crypto.randomBytes(4).toString("hex")}.tmp`;
      await fsPromises.writeFile(tmp, this.payload(), { encoding: "utf8", mode: 0o600 });
      await chmodBestEffort(tmp, 0o600);
      await renameWithRetry(tmp, this.filePath);
      written = true;
    } catch (err) {
      console.warn(
        JSON.stringify({
          event: "memory_store_flush_failed",
          file: this.filePath,
          message: err instanceof Error ? err.message : String(err),
        }),
      );
    } finally {
      this.flushInFlight = false;
      if (!written) this.dirty = true;
      if (this.dirty) this.scheduleFlush();
    }
  }

  /** Synchronous atomic write for shutdown and tests. */
  flush(): void {
    if (!this.dirty) return;
    this.dirty = false;
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    const tmp = `${this.filePath}.${crypto.randomBytes(4).toString("hex")}.tmp`;
    fs.writeFileSync(tmp, this.payload(), { encoding: "utf8", mode: 0o600 });
    chmodBestEffortSync(tmp, 0o600);
    renameSyncWithRetry(tmp, this.filePath);
  }

  close(): void {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    this.flush();
  }
}
