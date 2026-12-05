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

/** Lifecycle categories. `fact` is the legacy default; other kinds enable scoped digest budgets. */
export type MemoryFactKind = "profile" | "preference" | "rule" | "fact" | "procedure" | "episode";
/** Only `active` facts are injected into the digest; others are retained but not surfaced. */
export type MemoryFactStatus = "active" | "candidate" | "archived" | "superseded";
export type MemoryFactOrigin = "user" | "agent" | "imported" | "inferred";

export interface MemoryFact {
  id: string;
  /** Isolation boundary (e.g. one gateway client key). Facts never leak across scopes. */
  scope: string;
  text: string;
  createdAt: number;
  updatedAt: number;
  /** Conversation key the fact was first seen in (diagnostics only). */
  source?: string;
  /** Optional lifecycle metadata. All fields are optional so pre-upgrade files stay valid. */
  kind?: MemoryFactKind;
  status?: MemoryFactStatus;
  origin?: MemoryFactOrigin;
  /** Pinned facts survive dedupe/cleanup and are injected first. */
  pinned?: boolean;
  /**
   * Optional expiry (epoch ms). Absent = never expires. Set when a fact is scoped to a task rather
   * than a standing preference. Pinned facts ignore it.
   */
  expiresAt?: number;
}

const FACT_KINDS: ReadonlySet<string> = new Set<MemoryFactKind>(["profile", "preference", "rule", "fact", "procedure", "episode"]);
const FACT_STATUSES: ReadonlySet<string> = new Set<MemoryFactStatus>(["active", "candidate", "archived", "superseded"]);
const FACT_ORIGINS: ReadonlySet<string> = new Set<MemoryFactOrigin>(["user", "agent", "imported", "inferred"]);

/** Fill in lifecycle defaults for a fact loaded from an older file. */
function withLifecycleDefaults(f: MemoryFact): MemoryFact {
  return {
    kind: FACT_KINDS.has(f.kind ?? "") ? f.kind! : "fact",
    status: FACT_STATUSES.has(f.status ?? "") ? f.status! : "active",
    origin: FACT_ORIGINS.has(f.origin ?? "") ? f.origin! : "user",
    ...(typeof f.pinned === "boolean" ? { pinned: f.pinned } : {}),
    ...f,
  };
}

/** Only active facts reach the injected digest; pinned facts sort ahead of the rest. */
function isDigestActive(f: MemoryFact): boolean {
  return (f.status ?? "active") === "active";
}

/**
 * Expiry check for optional per-fact TTLs.
 *
 * Without this, a fact lives until the scope hits its count cap — so a preference recorded for one
 * task ("use branch X for this refactor") keeps being injected months later. Pinned facts never
 * expire: pinning is the explicit "keep this forever" signal. A fact with no `expiresAt` also never
 * expires, so existing stores keep their current behaviour.
 */
function isExpiredFact(f: MemoryFact, now = Date.now()): boolean {
  if (f.pinned) return false;
  return typeof f.expiresAt === "number" && Number.isFinite(f.expiresAt) && f.expiresAt <= now;
}

export interface MemoryStoreOptions {
  dataDir?: string;
  /** Max facts kept per scope; oldest (by updatedAt) are dropped beyond this. */
  maxFactsPerScope?: number;
  /** Max characters stored for a single fact. */
  maxFactChars?: number;
  flushDelayMs?: number;
  /** Char budget for the block injected into a cold turn (`MEMORY_BLOCK_CHARS`, default 8000). */
  blockChars?: number;
}

const DEFAULT_MAX_FACTS_PER_SCOPE = 200;
const DEFAULT_MAX_FACT_CHARS = 300;
const DEFAULT_FLUSH_DELAY_MS = 750;
/**
 * Character budget for the injected memory block on one cold turn.
 *
 * Raised from the old hardcoded 2000: the store keeps up to 200 facts × 300 chars, so 2000 covered
 * roughly six of them and silently dropped the rest on every cold turn. 8000 is still a small slice
 * of a 64KB upstream frame and leaves the transcript untouched.
 */
export const DEFAULT_BLOCK_CHARS = 8_000;
export const MEMORY_BLOCK_OPEN = "[GATEWAY MEMORY]";
export const MEMORY_BLOCK_CLOSE = "[/GATEWAY MEMORY]";

/**
 * Explicit directives only: "记住 …", "请记住：…", "remember that …", "don't forget …".
 *
 * The English branch deliberately does NOT match `remember to <verb>`. "Remember to run the tests" is
 * an instruction to perform an action, not a fact to store, and matching it captured ZCode's own
 * compaction prompt ("If so, remember to follow these instructions when creating the above summary.
 * Examples of instructions include: …") as three separate memory facts, which were then injected into
 * the front of every cold turn. `remember that <clause>` and bare `remember <noun phrase>` still work.
 */
const DIRECTIVE_RE =
  /(?:请?(?:你)?(?:务必)?记住|记一下|记下|别忘了|不要忘记|remember(?:\s+that)?|don'?t\s+forget|keep\s+in\s+mind(?:\s+that)?)\s*[:：,，]?\s*([^\n]+)/gi;

/**
 * Explicit FORGET directives — a separate regex, never merged into DIRECTIVE_RE. "别忘了 X" /
 * "don't forget X" are REMEMBER commands (the linguistic negation is an intensifier, not removal),
 * so they are excluded here. A lookup phrased as a question ("忘记密码怎么办？") is also rejected.
 */
const FORGET_RE =
  /(?:请?(?:你)?(?:把)?(?:忘掉|忘记|忘了|别记住|不要记住|不要再记住|从记忆里删掉|清除记忆|forget(?:\s+about)?|stop\s+remembering|remove\s+from\s+memory)\s*[:：,，]?\s*([^\n]+))/gi;
/**
 * Veto a FORGET match only when a remember/rhetorical marker sits *immediately* in front of the
 * matched keyword (the `lead` window, mirroring extractMemoryFacts). This used to be tested against
 * the whole message, so an unrelated "别忘了 X" clause vetoed a genuine "忘掉 Y" and dropped the
 * entire request. Anchoring at end-of-lead keeps the veto local to the match it belongs to.
 */
const ANTI_FORGET_RE = /(?:别|不要|don'?t|do\s+not|为(?:什么|何)(?:要|会)?|why)\s*$/i;

/**
 * Fragments that prove the text is agent/tool scaffolding rather than a human asking for a fact.
 *
 * A directive inside documentation about directives is not a directive. These appear when the client
 * (or a prompt template) is describing how to summarize, format, or parse something — the ZCode
 * compaction prompt in particular embeds `<example>`, `## Compact Instructions` and `<summary>`.
 * Matching any of them anywhere in the captured body rejects the fact.
 */
const SCAFFOLDING_MARKERS: readonly RegExp[] = [
  /<\/?(?:example|summary|analysis|tool_call|tool_result|system-reminder|user_preferences|mcp_servers)\b/i,
  /#{1,3}\s*(?:compact|summari[sz]ation)\s+instructions?\b/i,
  /\b(?:compact|summari[sz]ation)\s+instructions?\b/i,
  /\bcreating\s+the\s+above\s+summary\b/i,
  /\bthis\s+structure\s+and\s+ensuring\b/i,
  /\bwhen\s+(?:summari[sz]ing|creating\s+the\s+above)\b/i,
  /\bthe\s+mistakes\s+you\s+made\s+and\s+how\s+you\s+fixed\s+them\b/i,
  /\bfollow\s+these\s+instructions\b/i,
];

function looksLikeScaffolding(body: string): boolean {
  return SCAFFOLDING_MARKERS.some((re) => re.test(body));
}

/**
 * Decide whether the directive keyword at `index` is an ORDER to the listener or only a MENTION.
 *
 * Structure, not a word list: a real directive is an imperative clause. In an imperative clause the
 * verb is either at the start of the clause or preceded only by a vocative / a time or topic phrase
 * ("以后请记住…", "对了，记住…", "for the deploy, remember that…"). In a mention the verb sits inside
 * a subordinate clause with its own subject or condition — "if the user asks you to remember…",
 * "he said “记住…”", "你是怎么记住的". Those mentions were stored as facts and injected into every
 * cold turn, replaying a third party's instructions to the model as if they were the user's.
 *
 * The test looks at the text between the last clause boundary and the keyword (the "preamble") and
 * asks whether that preamble is a complete clause that the directive merely continues. It is one
 * when it ends in a finite verb / marker that makes the keyword its object or complement
 * ("asks you to", "说「", "是怎么", "有没有"), or when it is an unfinished conditional
 * ("如果", "if you"). Everything else — empty, a vocative, a topic, a time phrase — is an imperative.
 */
const CLAUSE_BOUNDARY_RE = /[.!?。！？…；;\n]|[,，、:：]\s*|\s+-\s+/;
/**
 * A preamble that already has its own subject + verb: the keyword is what that clause talks about,
 * not an order to the listener. Anchored at the END of the preamble (the nearest words).
 */
const GOVERNING_PREAMBLE_RE =
  /(?:\b(?:asks?|asked|asking|told|tells?|instruct\w*|wants?|wanted|ordered|reminds?|reminded|means?|meant|said|says?|mentioned|mentions|discuss\w*|describ\w*|explain\w*|remember\w*|forget\w*|do|does|did|can|could|would|will|should|have|has|had|is|are|was|were|about|how|why|whether|to|the\s+user|users?|they|he|she|we|it|this|that)\b|我(?:是|有|曾|刚|之前|问|让|叫|跟|对)|你(?:是|有没有|之前|刚才|曾经|怎么|如何)|是(?:怎么|如何|不是|否)|有没有|会不会|能不能|要不要|为什么|怎么|如何|如果|假如|假设|要是|万一|当|每当|无论|不管|比如|例如|他说|她说|他们说|让我|叫我|请我|跟我说|对我说|用户|客户端|系统|提示词|指令)[“"「『'`\s:：，,]*$/i;
/** The keyword opens a QUOTATION: "…said “记住 X”". A quoted order is a report, never an order. */
const QUOTE_OPEN_RE = /[“"「『‘`]\s*$/;
/** First-person statement or yes/no question about remembering ("I remember …", "Do you remember …"). */
/**
 * A preamble whose nearest subject makes the clause a STATEMENT or a QUESTION, not an order:
 * first person ("I remember …", "我们记得…"), a third party, or an inverted auxiliary ("Do you
 * remember …", "Did he remember"). Second person is deliberately NOT here on its own: "你要记住…",
 * "you should remember …", "请你记住" are imperatives with an explicit addressee and must store.
 */
const STATEMENT_SUBJECT_RE =
  /(?:\b(?:i|we|he|she|they|it|the\s+user|users?|people|anyone|someone|everybody|one)\b[^.,;:!?]{0,24}|\b(?:do|does|did|can|could|would|will|have|has|had|is|are|was|were)\s+(?:you|i|we|he|she|they|it|the\s+user)\b[^.,;:!?]{0,24}|我(?:们)?(?:记得|记住|问|让|叫|跟|对|请|想|要问)|我们(?:记得|记住))\s*$/i;
/**
 * A reported-speech preamble about a THIRDPERSON: "我问了他记住…", "我让它记住…". The listener is
 * not the one being ordered. (First person "让我记住" is an order to me and is handled by the
 * directive path; here the object is 他/她/它/他们.)
 */
const THIRD_PERSON_OBJECT_RE = /(?:他|她|它|他们|她们|它们|对方|助手|the\s+assistant|him|her|them|it)\s*$/;
/** "记住什么/啥/哪个" is a fronted object question, never an order. */
const FRONTED_OBJECT_QUESTION_RE = /^(?:什么|啥|哪个|哪些|多少|who|what|which|how\s+much|how\s+many)\b/i;

export function isAddressedDirective(text: string, index: number, following = ""): boolean {
  if (FRONTED_OBJECT_QUESTION_RE.test(following.trimStart())) return false;
  const lead = text.slice(0, index);
  const boundary = CLAUSE_BOUNDARY_RE.exec(lead);
  // Preamble = text after the last clause boundary, minus trailing punctuation/whitespace.
  const preamble = (boundary ? lead.slice(boundary.index + boundary[0].length) : lead)
    .replace(/[\s:：“"「『'`]+$/, "");
  if (QUOTE_OPEN_RE.test(lead)) return false;
  if (!preamble) return true; // directive opens the message or clause
  if (THIRD_PERSON_OBJECT_RE.test(preamble)) return false;
  return !GOVERNING_PREAMBLE_RE.test(preamble) && !STATEMENT_SUBJECT_RE.test(preamble);
}

/**
 * Fold only whitespace, NOT case. Case used to be folded here, which silently merged two distinct
 * facts (`API_KEY 是 abc` / `api_key 是 xyz`) and kept the OLD text — the newer value was lost, and a
 * restart dropped the duplicate again on load. Case is meaningful in code identifiers, paths and
 * proper nouns, so two facts differing only in case must stay two facts.
 */
function normalize(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/**
 * Zero-dependency token set for relevance ranking. Latin words are lowercased; Chinese runs are
 * split into overlapping bigrams (no dictionary/segmenter dependency), which is enough to match
 * "发布暗号" against a fact containing "发布暗号 X-9". Common question/function words are skipped so
 * they cannot dominate the score.
 */
const MEMORY_STOPWORDS = new Set([
  "的", "是", "了", "吗", "呢", "什么", "怎么", "多少", "谁", "啊", "请", "你", "我",
  "the", "what", "is", "are", "of", "a", "an", "to", "for", "and", "or", "my", "me", "please",
]);

export function memoryTokens(text: string): Set<string> {
  const out = new Set<string>();
  const lower = text.toLowerCase();
  for (const word of lower.match(/[a-z0-9_]+/g) ?? []) {
    if (word.length >= 2 && !MEMORY_STOPWORDS.has(word)) out.add(word);
  }
  for (const run of lower.match(/[\u4e00-\u9fff]{2,}/g) ?? []) {
    for (let i = 0; i + 1 < run.length; i += 1) {
      const bigram = run.slice(i, i + 2);
      if (!MEMORY_STOPWORDS.has(bigram)) out.add(bigram);
    }
  }
  return out;
}

/**
 * Memory isolation boundary: a project id when the turn carries one, otherwise `master`.
 *
 * Projects are identified by the hash of their workspace path, NOT by a gateway client key. That is
 * what lets a new key, a new window and a different upstream account all read the same project memory;
 * two different projects never share facts. Legacy `<key>:proj_xxx` / bare `<key>` scopes are migrated
 * on load (see `load`) so nothing silently disappears.
 */
export const MASTER_MEMORY_SCOPE = "master";
const PROJECT_SCOPE_RE = /:?(proj_[a-f0-9]{12})$/i;

/** Extract the project id from a turn scope (`gk_x:proj_abc` -> `proj_abc`), or `master`. */
export function memoryScopeOf(scope: string): string {
  const match = PROJECT_SCOPE_RE.exec(scope.trim());
  return match?.[1]?.toLowerCase() ?? MASTER_MEMORY_SCOPE;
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
    // An order to the listener, not a mention of remembering (a client prompt, a quotation, a
    // meta question). See `isAddressedDirective`.
    if (!isAddressedDirective(userText, m.index, m[1] ?? "")) continue;
    let body = (m[1] ?? "").trim();
    // "remember to <verb>" is an instruction to act, not a fact. This is the single pattern that
    // captured the client's compaction prompt as three garbage facts.
    if (/^to\s+\w+/i.test(body) && /remember/i.test(m[0])) continue;
    // A question is a lookup, never a fact to store.
    if (/[?？]\s*$/.test(body) || /(?:是什么|是啥|是谁|多少|吗|呢)\s*[。.!！]?$/.test(body)) continue;
    // Drop trailing reply-instructions such as "。只回 OK。" — they are not part of the fact.
    body = body.replace(/[。.!！]?\s*(?:只回|只需回复|只要回复|reply\s+with|just\s+reply)[^\n]*$/i, "").trim();
    body = body.replace(/[。.!！;；]+$/, "").trim();
    if (body.length < 2) continue;
    // Unexpanded template variables ("${code}", "{{name}}", "%VAR%") mean the sender's script never
    // filled the value in; storing the literal placeholder would poison later recall.
    if (/\$\{[^}]*\}|\{\{[^}]*\}\}|%[A-Za-z_][A-Za-z0-9_]*%/.test(body)) continue;
    // Agent/prompt scaffolding: a directive quoted inside documentation about directives.
    if (looksLikeScaffolding(body)) continue;
    out.push(body.length > maxFactChars ? `${body.slice(0, maxFactChars)}…` : body);
  }
  return out;
}

/** Extract explicit FORGET targets from a user message. Never matches remember/question forms. */
export function extractForgetQueries(userText: string): string[] {
  const out: string[] = [];
  if (!userText) return out;
  FORGET_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = FORGET_RE.exec(userText)) !== null) {
    // Veto only the matches that are actually remember/rhetorical forms, using the few characters
    // in front of the keyword (not the whole message — a "别忘了 X" elsewhere must not veto "忘掉 Y").
    const lead = userText.slice(Math.max(0, m.index - 8), m.index);
    if (ANTI_FORGET_RE.test(lead)) {
      // The greedy body captured the rest of the line, possibly including a genuine "忘掉 Y" after
      // this vetoed "别忘了 X". Resume scanning just past the keyword so that match is not lost.
      FORGET_RE.lastIndex = m.index + (m[0].length - (m[1] ?? "").length);
      continue;
    }
    let body = (m[1] ?? "").trim();
    // A question is a lookup, never a removal instruction.
    if (/[?？]\s*$/.test(body) || /(?:是什么|是啥|是谁|多少|吗|呢|怎么办)\s*[。.!！?？]?$/.test(body)) continue;
    body = body.replace(/[。.!！;；]+$/, "").trim();
    if (body.length < 2) continue;
    if (looksLikeScaffolding(body)) continue;
    out.push(body.length > DEFAULT_MAX_FACT_CHARS ? `${body.slice(0, DEFAULT_MAX_FACT_CHARS)}…` : body);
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
  private readonly blockChars: number;

  constructor(opts: MemoryStoreOptions = {}) {
    const dir = opts.dataDir || process.env.DATA_DIR?.trim() || process.cwd();
    this.filePath = path.join(dir, "memory-store.json");
    this.maxFactsPerScope =
      opts.maxFactsPerScope && opts.maxFactsPerScope > 0 ? opts.maxFactsPerScope : DEFAULT_MAX_FACTS_PER_SCOPE;
    this.maxFactChars =
      opts.maxFactChars && opts.maxFactChars > 0 ? opts.maxFactChars : DEFAULT_MAX_FACT_CHARS;
    this.blockChars = opts.blockChars && opts.blockChars > 0 ? opts.blockChars : DEFAULT_BLOCK_CHARS;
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
      let migrated = 0;
      for (const f of parsed.facts ?? []) {
        if (f && typeof f.id === "string" && typeof f.scope === "string" && typeof f.text === "string") {
          // Migrate legacy scopes to the project model: `<key>:proj_xxx` -> `proj_xxx` (the project
          // hash is the real identity), and a bare client key -> `master` (it carried no project
          // signal, so there is no project to attach it to). Ids stay stable; a duplicate text in the
          // target scope is dropped rather than stored twice.
          const scope = memoryScopeOf(f.scope);
          if (scope !== f.scope) migrated += 1;
          const dup = [...this.facts.values()].some(
            (e) => e.scope === scope && normalize(e.text) === normalize(f.text),
          );
          if (dup) continue;
          this.facts.set(f.id, withLifecycleDefaults({ ...f, scope }));
        }
      }
      if (migrated > 0) {
        this.dirty = true;
        this.scheduleFlush();
        console.warn(JSON.stringify({ event: "memory_store_scopes_migrated", migrated, file: this.filePath }));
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
  add(
    scope: string,
    text: string,
    source?: string,
    lifecycle?: { kind?: MemoryFactKind; status?: MemoryFactStatus; origin?: MemoryFactOrigin; pinned?: boolean },
  ): MemoryFact | undefined {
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
    const fact = withLifecycleDefaults({
      id: crypto.randomBytes(6).toString("hex"),
      scope,
      text: stored,
      createdAt: now,
      updatedAt: now,
      ...(source ? { source } : {}),
      ...(lifecycle ?? {}),
    });
    this.facts.set(fact.id, fact);
    this.enforceLimits(scope);
    this.scheduleFlush();
    return fact;
  }

  /**
   * Change a fact's lifecycle status (e.g. promote a candidate to active, or archive an outdated
   * one). Archived/superseded facts stay on disk but drop out of the injected digest.
   */
  setStatus(id: string, status: MemoryFactStatus): boolean {
    const f = this.facts.get(id);
    if (!f || !FACT_STATUSES.has(status)) return false;
    f.status = status;
    f.updatedAt = Date.now();
    this.scheduleFlush();
    return true;
  }

  /**
   * Strip client/tool boilerplate before scanning for directives. Shared by ingest and forget so a
   * "remember"/"forget" word inside tool output or an injected reminder can never trigger an action.
   */
  private cleanUserText(userText: string): string {
    return (userText ?? "")
      .replace(/\[TOOL_RESULT\b[^\]]*\]:?[\s\S]*?(?:\[\/TOOL_RESULT\]|$)/gi, " ")
      .replace(/<tool_result\b[\s\S]*?(?:<\/tool_result>|$)/gi, " ")
      .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/gi, " ")
      .replace(new RegExp(`${MEMORY_BLOCK_OPEN.replace(/[[\]]/g, "\\$&")}[\\s\\S]*?${MEMORY_BLOCK_CLOSE.replace(/[[\]/]/g, "\\$&")}`, "g"), " ");
  }

  /** Extract explicit "remember …" directives from a user message and store them. */
  ingestUserText(scope: string, userText: string, source?: string): number {
    let n = 0;
    const cleaned = this.cleanUserText(userText);
    for (const t of extractMemoryFacts(cleaned, this.maxFactChars)) {
      if (this.add(scope, t, source)) n += 1;
    }
    return n;
  }

  /**
   * Apply explicit "forget/忘掉 X" directives: remove facts in this scope whose text matches the
   * target. Matching is case-insensitive substring OR >=2 shared token/bigram overlap, so "忘掉发布
   * 暗号" finds "发布暗号 X-9" without a fuzzy clear-all. Only concrete matched facts are removed.
   */
  forgetUserText(scope: string, userText: string): number {
    const cleaned = this.cleanUserText(userText);
    const queries = extractForgetQueries(cleaned);
    if (queries.length === 0) return 0;
    let removed = 0;
    for (const fact of this.list(scope)) {
      const factText = fact.text.toLowerCase();
      const factTokens = memoryTokens(fact.text);
      const matches = queries.some((q) => {
        const needle = q.toLowerCase().replace(/[。.!！;；,，、]$/, "").trim();
        if (needle.length >= 2 && factText.includes(needle)) return true;
        const qTokens = memoryTokens(q);
        let overlap = 0;
        for (const t of qTokens) if (factTokens.has(t)) overlap += 1;
        return overlap >= 2;
      });
      if (matches && this.remove(fact.id)) removed += 1;
    }
    return removed;
  }

  /** Newest first. Expired facts are pruned lazily here, the single read path every caller uses. */
  list(scope: string): MemoryFact[] {
    const now = Date.now();
    const out: MemoryFact[] = [];
    let pruned = false;
    for (const f of this.facts.values()) {
      if (f.scope !== scope) continue;
      if (isExpiredFact(f, now)) {
        this.facts.delete(f.id);
        pruned = true;
        continue;
      }
      out.push(f);
    }
    if (pruned) this.scheduleFlush();
    return out.sort((a, b) => b.updatedAt - a.updatedAt);
  }

  remove(id: string): boolean {
    const ok = this.facts.delete(id);
    if (ok) this.scheduleFlush();
    return ok;
  }

  /**
   * Lightweight local duplicate detection: facts in the same scope sharing a large token overlap
   * (Jaccard >= threshold) are candidate pairs. Purely local (no model call, no quota), pinned facts
   * are never suggested for removal, and the caller decides whether to merge/archive/supersede.
   */
  findDuplicates(scope: string, threshold = 0.6): Array<{ keep: string; duplicate: string; similarity: number }> {
    const tokens = new Map<string, Set<string>>();
    for (const f of this.facts.values()) {
      if (f.scope === scope && isDigestActive(f)) tokens.set(f.id, memoryTokens(f.text));
    }
    const ids = [...tokens.keys()];
    const pairs: Array<{ keep: string; duplicate: string; similarity: number }> = [];
    for (let i = 0; i < ids.length; i += 1) {
      for (let j = i + 1; j < ids.length; j += 1) {
        const a = tokens.get(ids[i]!)!;
        const b = tokens.get(ids[j]!)!;
        if (a.size === 0 || b.size === 0) continue;
        let intersection = 0;
        for (const t of a) if (b.has(t)) intersection += 1;
        const union = a.size + b.size - intersection;
        const similarity = union > 0 ? intersection / union : 0;
        if (similarity < threshold) continue;
        const fa = this.facts.get(ids[i]!)!;
        const fb = this.facts.get(ids[j]!)!;
        // Keep the pinned one, or the most recently updated; suggest the other as the duplicate.
        const keep = fa.pinned && !fb.pinned ? fa : fb.pinned && !fa.pinned ? fb : fa.updatedAt >= fb.updatedAt ? fa : fb;
        const dup = keep.id === fa.id ? fb : fa;
        pairs.push({ keep: keep.id, duplicate: dup.id, similarity: Number(similarity.toFixed(3)) });
      }
    }
    return pairs.sort((x, y) => y.similarity - x.similarity);
  }

  /**
   * Text block to put in front of a cold-replayed transcript. Empty string when the scope has no
   * facts.
   *
   * Selection is by version, not blindly by recency: a re-stated fact has its `updatedAt` refreshed
   * by `add()`, so recent-first ordering naturally surfaces the facts the user keeps coming back to.
   * The previous 2000-char default was hardcoded at the call site and covered roughly 6 facts while
   * the store keeps up to 200 — the rest were dropped silently on EVERY cold turn.
   *
   * Two shapes are deliberately handled instead of dropping the whole block:
   *   · a single fact longer than the whole budget: it is truncated (with a marker) rather than
   *     returning an empty block, because "I have no memory" is a lie the model then acts on;
   *   · a fact containing newlines: internal breaks become "; " so the `- ` list stays one item per
   *     fact, otherwise the model reads a multi-line fact as several separate instructions.
   */
  buildBlock(
    scope: string,
    maxChars = this.blockChars,
    query = "",
    onlyIfRelevant = false,
    alwaysInject = false,
  ): string {
    // Candidate/archived/superseded facts are retained on disk but never injected into the digest.
    const facts = this.list(scope).filter(isDigestActive);
    if (facts.length === 0) return "";
    // Relevance ranking: bias the budget towards facts that overlap the current question, so a
    // related fact parked at position 50 is not silently omitted in favour of a recent but unrelated
    // one. Recency remains the tie-break and the fallback when the query matches nothing.
    const qTokens = memoryTokens(query);
    let anyHit = false;
    if (qTokens.size > 0) {
      const score = (f: MemoryFact): number => {
        const tokens = memoryTokens(f.text);
        let hits = 0;
        for (const t of qTokens) if (tokens.has(t)) hits += 1;
        return hits;
      };
      const scored = facts.map((f) => ({ f, s: score(f) }));
      anyHit = scored.some((x) => x.s > 0);
      if (anyHit) {
        scored.sort((a, b) => b.s - a.s || b.f.updatedAt - a.f.updatedAt);
        for (let i = 0; i < facts.length; i += 1) facts[i] = scored[i]!.f;
      }
    }
    // WHEN to inject is decided by the caller through `onlyIfRelevant`:
    //   · cold turn (new conversation, account switch, first turn after a restart) → the block is
    //     present. The upstream thread holds nothing yet, so without it the model genuinely does not
    //     know what the user told it before. Word overlap cannot decide relevance here: asked "which
    //     package manager" the stored answer "use pnpm" shares no token with the question, and
    //     dropping the block for that would be the exact "it forgot" the store exists to prevent.
    //   · warm turn → only when the question touches a stored fact. The thread already carries the
    //     block from the cold turn; re-sending 8KB per message only bloats it.
    // No query means the caller is rendering the digest itself (dashboard preview, tests), so the
    // relevance gate is skipped: there is no question to be relevant TO.
    if (!alwaysInject && onlyIfRelevant && qTokens.size > 0 && !anyHit) return "";
    // One neutral line. The old header was three lines of prose explaining that the block was "not
    // an attempt to impersonate a system message" — which read to the model exactly like the thing it
    // denied, and it opened answers with a paragraph arguing about the block instead of the question.
    const header =
      `${MEMORY_BLOCK_OPEN}\n`
      + "Notes the user asked this gateway to remember (saved locally, one per line):\n";
    const reserved = header.length + MEMORY_BLOCK_CLOSE.length + 4;
    const budget = Math.max(80, maxChars - reserved);
    const lines: string[] = [];
    let used = 0;
    let omitted = 0;
    for (const f of facts) {
      // Neutráliase the block sentinels. A fact is user-authored text, so it must never be able to
      // forge a second `[GATEWAY MEMORY]` opening or, worse, close the real block early and have the
      // rest of its text read as top-level instructions. Measured: a stored fact containing
      // `[/GATEWAY MEMORY]` produced a block with two closings, i.e. a real prompt-injection surface.
      const body = f.text
        .replace(/\s*\r?\n\s*/g, "; ")
        .replace(/\[(\/?)GATEWAY\s+MEMORY\]/gi, "($1GATEWAY MEMORY)")
        .trim();
      let line = `- ${body}`;
      if (used + line.length + 1 > budget) {
        // Never store an unusable block: if nothing fits yet, keep a truncated form of the newest fact.
        if (lines.length === 0) {
          const room = budget - 60;
          if (room > 20) {
            line = `- ${body.slice(0, room)}…[truncated to fit]`;
            lines.push(line);
            used += line.length + 1;
            omitted = facts.length - 1;
            break;
          }
        }
        omitted += 1;
        continue;
      }
      lines.push(line);
      used += line.length + 1;
    }
    if (lines.length === 0) return "";
    // Say when facts were dropped. Silently pretending the block is complete makes the model state
    // things it does not actually have, which is worse than admitting the budget was hit.
    const tail = omitted > 0 ? `\n(+${omitted} more stored fact(s) omitted for space; ask the user if one is needed)\n` : "\n";
    return `${header}${lines.join("\n")}${tail}${MEMORY_BLOCK_CLOSE}\n\n`;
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
