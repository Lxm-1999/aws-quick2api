export interface UpstreamAccountIdentity {
  email?: string;
  name?: string;
  accountId?: string;
}

type BoundaryMode = "none" | "digit" | "word";

interface RedactionTarget {
  needleLower: string;
  replacement: string;
  boundary: BoundaryMode;
}

const GENERIC_COMMON_WORDS: ReadonlySet<string> = new Set([
  "admin",
  "administrator",
  "user",
  "test",
  "testing",
  "demo",
  "guest",
  "owner",
  "root",
  "default",
  "support",
  "team",
  "service",
  "account",
  "builder",
  "quick",
  "aws",
  "amazon",
  "claude",
  "assistant",
  "bot",
  "dev",
  "developer",
  "engineer",
  "manager",
  "system",
  "anonymous",
  "unknown",
  "workspace",
  "production",
  "staging",
  "local",
  "client",
  "server",
  "proxy",
  "gateway",
  "master",
  "main",
  "alex",
  "alice",
  "bob",
  "charlie",
  "david",
  "john",
  "jane",
  "doe",
  "mike",
  "michael",
  "james",
  "robert",
  "mary",
  "chris",
  "mark",
  "paul",
  "kevin",
  "jason",
  "peter",
  "tom",
  "jack",
  "sam",
  "ben",
  "dan",
  "max",
  "leo",
  "chen",
  "wang",
  "zhang",
  "li",
  "liu",
  "yang",
  "huang",
  "wu",
  "zhou",
  "xu",
  "sun",
  "ma",
  "zhu",
  "hu",
  "guo",
  "lin",
  "he",
  "gao",
  "luo",
  "smith",
  "johnson",
  "williams",
  "brown",
  "jones",
  "miller",
  "davis",
  "garcia",
  "wilson",
  "taylor",
  "moore",
  "martin",
  "lee",
  "clark",
  "lewis",
  "walker",
  "hall",
  "allen",
  "young",
  "king",
  "wright",
  "scott",
  "green",
  "baker",
  "adams",
  "nelson",
  "hill",
  // Common English & programming identifiers (>=6 chars) to avoid false-positive code redaction
  "string",
  "number",
  "object",
  "boolean",
  "function",
  "return",
  "import",
  "export",
  "config",
  "module",
  "package",
  "python",
  "script",
  "docker",
  "github",
  "google",
  "openai",
  "anthropic",
  "cursor",
  "helper",
  "runner",
  "stream",
  "buffer",
  "parser",
  "filter",
  "router",
  "logger",
  "worker",
  "thread",
  "session",
  "secret",
  "passwd",
  "public",
  "private",
  "common",
  "shared",
  "global",
  "static",
  "manual",
  "normal",
  "simple",
  "custom",
  "sample",
  "example",
  "status",
  "result",
  "output",
  "prompt",
  "memory",
  "search",
  "update",
  "delete",
  "create",
  "remove",
  "insert",
  "select",
  "format",
  "render",
  "layout",
  "header",
  "footer",
  "button",
  "dialog",
  "window",
  "screen",
  "widget",
  "plugin",
  "editor",
  "studio",
  "coding",
  "devops",
  "deploy",
  "backup",
  "metric",
  "health",
  "bridge",
  "policy",
  "scheme",
  "schema",
  "source",
  "target",
  "origin",
  "branch",
  "commit",
  "author",
  "handle",
  "cookie",
  "domain",
  "subnet",
  "region",
  "bucket",
  "upload",
  "report",
  "office",
  "center",
  "portal",
  "market",
  "online",
  "mobile",
  "secure",
  "safety",
  "shield",
  "verify",
  "access",
  "permit",
  "enable",
  "active",
  "paused",
  "closed",
  "failed",
  "passed",
  "second",
  "minute",
  "weekly",
  "annual",
  "summer",
  "winter",
  "spring",
  "autumn",
  "monday",
  "friday",
  "sunday",
  "coffee",
  "orange",
  "purple",
  "yellow",
  "silver",
  "golden",
  "rocket",
  "planet",
  "dragon",
  "shadow",
  "hunter",
  "knight",
  "wizard",
  "player",
  "singer",
  "writer",
  "reader",
  "viewer",
  "sender",
  "caller",
  "vendor",
  "member",
  "person",
  "people",
  "friend",
  "family",
  "school",
  "garden",
  "forest",
  "castle",
  "island",
  "valley",
  "desert",
  "harbor",
  "animal",
  "flower",
  "golang",
  "nodejs",
  "nextjs",
  "ubuntu",
  "debian",
  "centos",
  "fedora",
  "darwin",
  "iphone",
  "chrome",
  "safari",
  "firefox",
  "vscode",
  "cloud",
  "digital",
  "systems",
  "network",
  "project",
  "product",
  "company",
  "solution",
  "solutions",
  "enterprise",
  "software",
  "hardware",
  "platform",
  "security",
  "research",
  "analytics",
  "marketing",
  "finance",
  "commerce",
  "trading",
  "academy",
  "institute",
  "official",
  "personal",
  "business",
  "creative",
  "partner",
  "general",
  "primary",
  "central",
  "express",
  "premium",
  "standard",
  "ultimate",
  "starter",
  "sandbox",
  "preview",
  "release",
  "version",
  "control",
  "monitor",
  "storage",
  "compute",
  "connect",
  "lambda",
  "vector",
  "kernel",
  "socket",
  "struct",
  "backend",
  "frontend",
  "senior",
  "architect",
  "database",
  "engine",
  "agent",
  "model",
  "token",
  "cache",
  "queue",
  "stack",
  "graph",
  "array",
  "tuple",
  "class",
  "const",
  "async",
  "await",
  "yield",
  "mutex",
  "codec",
  "parse",
  "build",
  "fetch",
  "query",
  "index",
  "value",
  "error",
  "event",
  "debug",
  "trace",
  "bench",
  "patch",
  "merge",
  "delta",
  "chunk",
  "frame",
  "guard",
  "scope",
  "state",
  "store",
  "table",
  "field",
  "label",
  "group",
  "route",
  "limit",
  "quota",
  "retry",
  "count",
  "total",
  "score",
  "level",
  "ratio",
  "width",
  "height",
  "color",
  "image",
  "audio",
  "video",
  "input",
  "reply",
  "title",
  "notes",
  "draft",
  "check",
  "valid",
  "empty",
  "false",
  "other",
  "first",
  "final",
  "super",
  "inner",
  "outer",
  "upper",
  "lower",
  "split",
  "slice",
  "shift",
  "match",
  "regex",
  "junior",
  "staff",
  "leader",
  "intern",
  "tester",
  "coder",
  "hacker",
]);

const GENERIC_CJK_NAMES: ReadonlySet<string> = new Set([
  "管理员",
  "系统管理员",
  "测试",
  "测试用户",
  "测试账号",
  "用户",
  "默认",
  "默认用户",
  "账号",
  "匿名",
  "访客",
  "开发者",
  "助手",
  "客服",
  "运营",
  "团队",
  "前端",
  "后端",
  "全栈",
  "研发",
  "运维",
  "产品",
  "设计",
  "算法",
  "架构",
  "数据",
  "安全",
  "云端",
  "开发",
  "管理",
  "经理",
  "总监",
  "员工",
  "成员",
  "同事",
  "客户",
  "老板",
  "实习",
  "技术",
  "工程",
  "平台",
  "系统",
  "服务",
  "接口",
  "业务",
  "项目",
  "公司",
  "企业",
  "部门",
  "小组",
  "官方",
  "个人",
  "通用",
  "标准",
  "示例",
]);

const EMAIL_LITERAL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const AWS_ACCOUNT_ID_RE = /^\d{12}$/;

function isDigitChar(ch: string): boolean {
  if (!ch) return false;
  const c = ch.charCodeAt(0);
  return c >= 48 && c <= 57;
}

function isWordChar(ch: string): boolean {
  if (!ch) return false;
  const c = ch.charCodeAt(0);
  return (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95;
}

function passesBoundary(mode: BoundaryMode, before: string, after: string): boolean {
  if (mode === "none") return true;
  if (mode === "digit") return !isDigitChar(before) && !isDigitChar(after);
  return !isWordChar(before) && !isWordChar(after);
}

/**
 * Determines whether an upstream account display `name` is distinctive enough to redact safely
 * without risking false-positive corruption of ordinary code identifiers or generic English words.
 */
export function isHighDistinctivenessAccountName(rawName: string | undefined): boolean {
  const norm = (rawName || "").trim().replace(/\s+/g, " ");
  if (!norm || norm.length > 120) return false;
  if (EMAIL_LITERAL_RE.test(norm)) return false;

  // 1. Non-ASCII / CJK names (>= 2 non-ASCII letters, excluding generic labels)
  const nonAsciiLetters = norm.match(/[\p{L}]/gu)?.filter((ch) => ch.charCodeAt(0) > 127) ?? [];
  if (nonAsciiLetters.length >= 2) {
    return !GENERIC_CJK_NAMES.has(norm);
  }

  // 2. Multi-word full name (e.g. "Jane Q. Vance", "Johnathan Miller"): >= 6 chars, not all generic placeholders
  const words = norm.split(" ").filter(Boolean);
  if (words.length >= 2) {
    if (norm.length < 6) return false;
    const allGeneric = words.every((w) => {
      const lw = w.toLowerCase().replace(/[^a-z0-9]/g, "");
      return !lw || lw.length <= 1 || GENERIC_COMMON_WORDS.has(lw);
    });
    return !allGeneric;
  }

  // 3a. Single ASCII handle containing digits or separators (`nova_158`, `alex_104`, `bob99`): >= 5 chars,
  // excluding trivial placeholder stems like `test1`, `user01`, `admin1`, `demo2`.
  const lower = norm.toLowerCase();
  if (norm.length >= 5 && /[a-z]/i.test(norm) && /[0-9_.-]/.test(norm)) {
    const stem = lower.replace(/[0-9_.-]+/g, "");
    if (stem.length >= 2 && !GENERIC_COMMON_WORDS.has(stem)) {
      return true;
    }
    // Even if stem is a common first name (e.g. `alex_104`, `chris99`), allow when paired with >=2 digits
    // (excluding generic coding/placeholder prefixes like `test01`, `user02`, `item10`).
    if (
      stem.length >= 3 &&
      /\d{2,}/.test(norm) &&
      !/^(?:test|user|admin|demo|guest|dev|bot|root|temp|sample|item|node|data|host|port|line|file|page|step|case|task|part|code|cell|slot)$/.test(
        stem,
      )
    ) {
      return true;
    }
    return false;
  }

  // Single pure-alphabetic ASCII words (no digits/separators, single token) are intentionally NOT
  // redacted to guarantee zero false-positive corruption of ordinary English prose or code identifiers.
  return false;
}

function buildTargets(
  identity: UpstreamAccountIdentity,
  callerContainsLower: (needleLower: string) => boolean,
): RedactionTarget[] {
  const out: RedactionTarget[] = [];
  const seen = new Set<string>();

  const add = (raw: string | undefined, replacement: string, boundary: BoundaryMode) => {
    const trimmed = (raw || "").trim();
    if (!trimmed) return;
    const needleLower = trimmed.toLowerCase();
    if (seen.has(needleLower)) return;
    // User-originated echo exemption: never redact strings the caller explicitly supplied in their own prompt.
    if (callerContainsLower(needleLower)) return;
    seen.add(needleLower);
    out.push({ needleLower, replacement, boundary });
  };

  const email = (identity.email || "").trim();
  if (email.length >= 6 && EMAIL_LITERAL_RE.test(email)) {
    add(email, "[REDACTED_EMAIL]", "none");
  }

  const accountId = (identity.accountId || "").trim();
  if (AWS_ACCOUNT_ID_RE.test(accountId)) {
    add(accountId, "[REDACTED_ACCOUNT_ID]", "digit");
  }

  const rawName = (identity.name || "").trim().replace(/\s+/g, " ");
  if (rawName) {
    if (rawName.length >= 6 && EMAIL_LITERAL_RE.test(rawName)) {
      add(rawName, "[REDACTED_EMAIL]", "none");
    } else if (isHighDistinctivenessAccountName(rawName)) {
      const hasNonAscii = /[^\x00-\x7f]/.test(rawName);
      add(rawName, "[REDACTED_NAME]", hasNonAscii ? "none" : "word");
    }
  }

  // Longest-first ordering ensures full email wins over any overlapping substring.
  out.sort((a, b) => b.needleLower.length - a.needleLower.length);
  return out;
}

class StreamingPiiChannel {
  private pending = "";
  private prevChar = "";
  private readonly jsonMode: boolean;
  private inJsonString = false;
  private jsonEscaped = false;

  constructor(jsonMode = false) {
    this.jsonMode = jsonMode;
  }

  private advanceJsonState(text: string): void {
    if (!this.jsonMode || !text) return;
    for (let i = 0; i < text.length; i += 1) {
      const ch = text[i]!;
      if (this.inJsonString) {
        if (this.jsonEscaped) {
          this.jsonEscaped = false;
        } else if (ch === "\\") {
          this.jsonEscaped = true;
        } else if (ch === '"') {
          this.inJsonString = false;
        }
      } else if (ch === '"') {
        this.inJsonString = true;
      }
    }
  }

  feed(
    chunk: string,
    targets: readonly RedactionTarget[],
    maxTargetLen: number,
    onRedacted: () => void,
    isEof = false,
  ): string {
    if (!chunk && !isEof) return "";
    if (targets.length === 0) {
      const out = this.pending ? this.pending + chunk : chunk;
      this.pending = "";
      if (out) {
        this.prevChar = out[out.length - 1]!;
        this.advanceJsonState(out);
      }
      return out;
    }

    const buf = this.pending ? this.pending + chunk : chunk;
    this.pending = "";
    if (!buf) return "";

    const fullOrigLen = buf.length;
    let workEnd = fullOrigLen;

    // In `jsonMode`, track per-char JSON string/escape state so (1) escaped chars like `\n` in
    // `hi\nova_158` never match or corrupt JSON escapes, and (2) `\uXXXX` escapes inside JSON strings
    // are decoded for matching (holding back incomplete trailing `\` / `\uXXX` across chunk boundaries).
    let escapedAtOrig: Uint8Array | null = null;
    let inStringAtOrig: Uint8Array | null = null;
    if (this.jsonMode) {
      escapedAtOrig = new Uint8Array(fullOrigLen);
      inStringAtOrig = new Uint8Array(fullOrigLen);
      let inStr = this.inJsonString;
      let esc = this.jsonEscaped;
      for (let i = 0; i < fullOrigLen; i += 1) {
        const ch = buf[i]!;
        if (inStr) {
          inStringAtOrig[i] = 1;
          if (esc) {
            escapedAtOrig[i] = 1;
            esc = false;
          } else if (ch === "\\") {
            esc = true;
          } else if (ch === '"') {
            inStr = false;
          }
        } else if (ch === '"') {
          inStr = true;
        }
      }
      if (!isEof && inStr) {
        // Hold back an incomplete trailing escape (`\` or `\u` + 0..3 hex digits) inside a JSON string.
        const minCheck = Math.max(0, fullOrigLen - 5);
        for (let k = fullOrigLen - 1; k >= minCheck; k -= 1) {
          if (buf[k] === "\\" && inStringAtOrig[k] === 1 && escapedAtOrig[k] === 0) {
            const rem = buf.slice(k + 1);
            if (rem === "" || /^u[0-9a-fA-F]{0,3}$/.test(rem)) {
              workEnd = k;
            }
            break;
          }
        }
      }
    }

    const workBuf = workEnd === fullOrigLen ? buf : buf.slice(0, workEnd);
    const origLen = workBuf.length;
    if (origLen === 0) {
      this.pending = buf;
      return "";
    }

    let matchBuf = workBuf;
    let matchToOrigStart: Int32Array | null = null;
    let escapedAtMatch: Uint8Array | null = escapedAtOrig;

    if (this.jsonMode && workBuf.includes("\\u")) {
      const chars: string[] = [];
      const starts: number[] = [];
      const escFlags: number[] = [];
      for (let i = 0; i < origLen; i += 1) {
        if (
          workBuf[i] === "\\" &&
          inStringAtOrig![i] === 1 &&
          escapedAtOrig![i] === 0 &&
          i + 5 < origLen &&
          workBuf[i + 1] === "u"
        ) {
          const hex = workBuf.slice(i + 2, i + 6);
          if (/^[0-9a-fA-F]{4}$/.test(hex)) {
            chars.push(String.fromCharCode(parseInt(hex, 16)));
            starts.push(i);
            escFlags.push(0);
            i += 5;
            continue;
          }
        }
        chars.push(workBuf[i]!);
        starts.push(i);
        escFlags.push(escapedAtOrig![i]!);
      }
      matchBuf = chars.join("");
      matchToOrigStart = Int32Array.from(starts);
      escapedAtMatch = Uint8Array.from(escFlags);
    }

    const matchLen = matchBuf.length;
    const bufLower = matchBuf.toLowerCase();
    const lowerLen = bufLower.length;

    // Fast path (99.999%): 1:1 UTF-16 code-unit length with no `\uXXXX` decoding; slow path handles
    // case-expanding Unicode characters (e.g. Turkish U+0130 `İ` -> `i\u0307`) and `\uXXXX` remapping.
    let lowerToOrigStart: Int32Array | null = null;
    let lowerToMatchIdx: Int32Array | null = null;
    if (lowerLen !== matchLen || matchToOrigStart) {
      lowerToOrigStart = new Int32Array(lowerLen + 1);
      lowerToMatchIdx = new Int32Array(lowerLen + 1);
      let lo = 0;
      for (let i = 0; i < matchLen; i += 1) {
        const chLow = matchBuf[i]!.toLowerCase();
        const oStart = matchToOrigStart ? matchToOrigStart[i]! : i;
        for (let j = 0; j < chLow.length && lo < lowerLen; j += 1) {
          lowerToOrigStart[lo] = oStart;
          lowerToMatchIdx[lo] = i;
          lo += 1;
        }
      }
      lowerToOrigStart[lowerLen] = origLen;
      lowerToMatchIdx[lowerLen] = matchLen;
    }
    const toOrigStart = (lIdx: number): number => (lowerToOrigStart ? lowerToOrigStart[lIdx]! : lIdx);
    const toMatchIdx = (lIdx: number): number => (lowerToMatchIdx ? lowerToMatchIdx[lIdx]! : lIdx);
    const splitsSingleChar = (lIdx: number, lEnd: number): boolean => {
      if (!lowerToMatchIdx) return false;
      if (lIdx > 0 && lowerToMatchIdx[lIdx] === lowerToMatchIdx[lIdx - 1]) return true;
      if (lEnd > 0 && lEnd < lowerLen && lowerToMatchIdx[lEnd] === lowerToMatchIdx[lEnd - 1]) return true;
      return false;
    };
    const alignSurrogateBoundary = (origIdx: number, minOrig: number): number => {
      if (origIdx > minOrig && origIdx < origLen) {
        const prevCode = buf.charCodeAt(origIdx - 1);
        if (prevCode >= 0xd800 && prevCode <= 0xdbff) {
          return origIdx - 1;
        }
      }
      return origIdx;
    };

    let out = "";
    let cursor = 0;

    while (cursor < lowerLen) {
      let bestPos = -1;
      let bestTarget: RedactionTarget | null = null;
      let needMoreAt = -1;
      const cursorOrig = toOrigStart(cursor);
      const cursorMatch = toMatchIdx(cursor);

      for (const target of targets) {
        let searchFrom = cursor;
        while (searchFrom < lowerLen) {
          const idx = bufLower.indexOf(target.needleLower, searchFrom);
          if (idx === -1) break;
          const end = idx + target.needleLower.length;
          if (splitsSingleChar(idx, end)) {
            searchFrom = idx + 1;
            continue;
          }
          const idxMatch = toMatchIdx(idx);
          const endMatch = toMatchIdx(end);
          if (this.jsonMode && escapedAtMatch && escapedAtMatch[idxMatch] === 1) {
            searchFrom = idx + 1;
            continue;
          }
          const before = idxMatch > cursorMatch ? matchBuf[idxMatch - 1]! : this.prevChar;
          if (end === lowerLen && !isEof && target.boundary !== "none") {
            // Trailing boundary char hasn't arrived yet — check leading boundary first.
            const leadingOk =
              target.boundary === "digit" ? !isDigitChar(before) : !isWordChar(before);
            if (leadingOk && (needMoreAt === -1 || idx < needMoreAt)) {
              needMoreAt = idx;
            }
            break;
          }
          const after = endMatch < matchLen ? matchBuf[endMatch]! : "";
          if (passesBoundary(target.boundary, before, after)) {
            if (
              bestPos === -1 ||
              idx < bestPos ||
              (idx === bestPos && target.needleLower.length > bestTarget!.needleLower.length)
            ) {
              bestPos = idx;
              bestTarget = target;
            }
            break;
          }
          searchFrom = idx + 1;
        }
      }

      if (bestPos !== -1 && bestTarget && !isEof) {
        // Defer committing a shorter match if a longer overlapping target (e.g. full name vs email)
        // starts at <= bestPos and still matches the remaining suffix of `bufLower`.
        const startCheck = Math.max(cursor, lowerLen - Math.max(0, maxTargetLen - 1));
        for (let p = startCheck; p <= bestPos; p += 1) {
          const rem = bufLower.slice(p);
          let hasLongerPrefix = false;
          for (const t of targets) {
            if (t.needleLower.length > rem.length && t.needleLower.startsWith(rem)) {
              hasLongerPrefix = true;
              break;
            }
          }
          if (hasLongerPrefix) {
            if (needMoreAt === -1 || p < needMoreAt) {
              needMoreAt = p;
            }
            break;
          }
        }
      }

      if (bestPos !== -1 && bestTarget && (needMoreAt === -1 || bestPos < needMoreAt)) {
        const bestOrig = toOrigStart(bestPos);
        if (bestOrig > cursorOrig) {
          const plain = buf.slice(cursorOrig, bestOrig);
          out += plain;
          this.advanceJsonState(plain);
        }
        const replacement =
          this.jsonMode && !this.inJsonString && bestTarget.replacement === "[REDACTED_ACCOUNT_ID]"
            ? '"[REDACTED_ACCOUNT_ID]"'
            : bestTarget.replacement;
        out += replacement;
        onRedacted();
        this.prevChar = replacement[replacement.length - 1]!;
        cursor = bestPos + bestTarget.needleLower.length;
        continue;
      }

      if (needMoreAt !== -1 && !isEof) {
        const needOrig = alignSurrogateBoundary(toOrigStart(needMoreAt), cursorOrig);
        if (needOrig > cursorOrig) {
          const emitted = buf.slice(cursorOrig, needOrig);
          out += emitted;
          this.prevChar = emitted[emitted.length - 1]!;
          this.advanceJsonState(emitted);
        }
        this.pending = buf.slice(needOrig);
        return out;
      }

      break;
    }

    const tailOrigStart = toOrigStart(cursor);
    const tail = workBuf.slice(tailOrigStart);
    if (!tail) {
      if (workEnd < fullOrigLen) this.pending = buf.slice(workEnd);
      return out;
    }
    if (isEof) {
      out += tail;
      this.prevChar = tail[tail.length - 1]!;
      this.advanceJsonState(tail);
      return out;
    }

    // Minimal suffix holdback: retain ONLY the longest suffix of `tail` that is a proper prefix
    // of any target AND passes its leading boundary (0 bytes held for ordinary tokens -> zero jitter).
    const tailLower = bufLower.slice(cursor);
    const tailCursorMatch = toMatchIdx(cursor);
    const maxHold = Math.min(tailLower.length, Math.max(0, maxTargetLen - 1));
    let holdLen = 0;
    for (let len = maxHold; len >= 1; len -= 1) {
      const startLower = lowerLen - len;
      if (lowerToMatchIdx && startLower > 0 && lowerToMatchIdx[startLower] === lowerToMatchIdx[startLower - 1]) {
        continue;
      }
      const startMatch = toMatchIdx(startLower);
      if (this.jsonMode && escapedAtMatch && escapedAtMatch[startMatch] === 1) {
        continue;
      }
      const before = startMatch > tailCursorMatch ? matchBuf[startMatch - 1]! : this.prevChar;
      const suffix = tailLower.slice(tailLower.length - len);
      let isPrefix = false;
      for (const t of targets) {
        if (t.needleLower.length > len && t.needleLower.startsWith(suffix)) {
          const leadingOk =
            t.boundary === "none" ||
            (t.boundary === "digit" ? !isDigitChar(before) : !isWordChar(before));
          if (leadingOk) {
            isPrefix = true;
            break;
          }
        }
      }
      if (isPrefix) {
        holdLen = len;
        break;
      }
    }

    if (holdLen > 0) {
      const emitOrigEnd = alignSurrogateBoundary(toOrigStart(lowerLen - holdLen), tailOrigStart);
      if (emitOrigEnd > tailOrigStart) {
        const emitted = buf.slice(tailOrigStart, emitOrigEnd);
        out += emitted;
        this.prevChar = emitted[emitted.length - 1]!;
        this.advanceJsonState(emitted);
      }
      this.pending = buf.slice(emitOrigEnd);
    } else {
      out += tail;
      this.prevChar = tail[tail.length - 1]!;
      this.advanceJsonState(tail);
      if (workEnd < fullOrigLen) {
        this.pending = buf.slice(workEnd);
      }
    }
    return out;
  }
}

export interface AccountPiiRedactorOptions {
  enabled: boolean;
  initialIdentity?: UpstreamAccountIdentity;
  /** Raw caller-supplied prompt/system text used for user-originated echo exemption. */
  callerInputText?: string;
  /** Lazy un-concatenated caller prompt segments (avoids multi-MB string concatenation on every turn). */
  callerInputParts?: readonly (string | undefined)[];
}

const STREAMING_AWS_ARN_RE = /\barn:aws(?:-[a-z0-9-]+)?:[a-z0-9-]+:[a-z0-9-]*:\d{12}:[^\s"'`<>)}\]\\]+/gi;
const STREAMING_S3_USER_PATH_RE = /\/data\/s3files\/users\/[0-9a-f-]{16,64}/gi;
const STREAMING_PATTERN_PREFIXES = ["arn:aws", "/data/s3files/users/"] as const;
const MAX_STREAMING_PATTERN_TOKEN_LEN = 180;

/**
 * Lightweight streaming filter for cloud-internal AWS ARNs and `/data/s3files/users/<uuid>` paths
 * that must never leak to clients even when account identity hints are empty or partial.
 * Zero holdback on normal text; only holds trailing bytes if a chunk ends inside a partial
 * `arn:aws...` or `/data/s3files/users/...` prefix/token.
 */
class StreamingCloudPatternFilter {
  private pending = "";

  feed(
    chunk: string,
    callerContains: (needleLower: string) => boolean,
    onRedacted: () => void,
    isEof: boolean,
  ): string {
    const buf = this.pending ? this.pending + chunk : chunk;
    this.pending = "";
    if (!buf) return "";

    const lower = buf.toLowerCase();
    const hasArnPrefix = lower.includes("arn:aws");
    const hasS3Prefix = lower.includes("/data/s3files/users/");

    let safeEnd = buf.length;
    if (!isEof) {
      // 1) If an active `arn:aws...` or `/data/s3files/users/...` token reaches the end of `buf`
      // without a closing delimiter yet, hold it back until the delimiter or EOF arrives.
      if (hasArnPrefix) {
        const lastArn = lower.lastIndexOf("arn:aws");
        if (lastArn >= 0 && buf.length - lastArn <= MAX_STREAMING_PATTERN_TOKEN_LEN) {
          const tail = buf.slice(lastArn);
          if (!/[\s"'`<>)}\]\\]/.test(tail)) {
            safeEnd = Math.min(safeEnd, lastArn);
          }
        }
      }
      if (hasS3Prefix) {
        const lastS3 = lower.lastIndexOf("/data/s3files/users/");
        if (lastS3 >= 0 && buf.length - lastS3 <= 96) {
          const afterPrefix = buf.slice(lastS3 + "/data/s3files/users/".length);
          if (/^[0-9a-f-]*$/i.test(afterPrefix)) {
            safeEnd = Math.min(safeEnd, lastS3);
          }
        }
      }
      // 2) Check if the remaining suffix before `safeEnd` is a proper prefix of `"arn:aws"` or `"/data/s3files/users/"`.
      if (safeEnd === buf.length) {
        for (const pfx of STREAMING_PATTERN_PREFIXES) {
          const maxLen = Math.min(buf.length, pfx.length - 1);
          for (let len = maxLen; len >= 1; len -= 1) {
            if (pfx.startsWith(lower.slice(buf.length - len))) {
              safeEnd = Math.min(safeEnd, buf.length - len);
              break;
            }
          }
        }
      }
    }

    const work = safeEnd === buf.length ? buf : buf.slice(0, safeEnd);
    if (safeEnd < buf.length) {
      this.pending = buf.slice(safeEnd);
    }
    if (!work) return "";

    const workLower = work.toLowerCase();
    let out = work;
    if (workLower.includes("arn:aws")) {
      out = out.replace(STREAMING_AWS_ARN_RE, (match) => {
        if (callerContains(match.toLowerCase())) return match;
        onRedacted();
        return "[REDACTED_ARN]";
      });
    }
    if (out.toLowerCase().includes("/data/s3files/users/")) {
      out = out.replace(STREAMING_S3_USER_PATH_RE, (match) => {
        if (callerContains(match.toLowerCase())) return match;
        onRedacted();
        return "/data/s3files/users/[REDACTED_USER_ID]";
      });
    }
    return out;
  }
}

/**
 * Per-slot, O(N) streaming upstream account PII redactor.
 *
 * Dynamically binds ONLY the currently leased upstream AWS Quick account's `{ email, name, accountId }`
 * (and updates live if the WS `connected` frame supplies fresher identity fields), redacting cross-chunk
 * occurrences across `text_delta`, `thinking_delta`, and `tool_call` string arguments with minimal
 * prefix holdback (0ms on normal text), user-echo exemption, and a `didRedact()` flag so redacted turns
 * skip warm-pool parking to prevent client/upstream history drift.
 */
export class StreamingAccountPiiRedactor {
  private readonly enabled: boolean;
  private readonly callerRawParts: string[];
  private callerLowerParts: string[] | null = null;
  private identity: UpstreamAccountIdentity = {};
  private targets: RedactionTarget[] = [];
  private maxTargetLen = 0;
  private redactedAny = false;
  private readonly textChannel = new StreamingPiiChannel();
  private readonly textPatternFilter = new StreamingCloudPatternFilter();
  private readonly thinkingChannel = new StreamingPiiChannel();
  private readonly thinkingPatternFilter = new StreamingCloudPatternFilter();
  private readonly toolDeltaChannels = new Map<number, StreamingPiiChannel>();
  private readonly toolPatternFilters = new Map<number, StreamingCloudPatternFilter>();

  constructor(options: AccountPiiRedactorOptions) {
    this.enabled = Boolean(options.enabled);
    const parts: string[] = [];
    if (this.enabled) {
      if (options.callerInputText) parts.push(options.callerInputText);
      if (options.callerInputParts) {
        for (const p of options.callerInputParts) {
          if (p) parts.push(p);
        }
      }
    }
    this.callerRawParts = parts;
    if (this.enabled && options.initialIdentity) {
      this.updateIdentity(options.initialIdentity);
    }
  }

  private readonly callerContainsLower = (needleLower: string): boolean => {
    if (!needleLower || this.callerRawParts.length === 0) return false;
    if (this.callerLowerParts === null) {
      this.callerLowerParts = this.callerRawParts.map((p) => p.toLowerCase());
    }
    for (const part of this.callerLowerParts) {
      if (part.includes(needleLower)) return true;
    }
    return false;
  };

  updateIdentity(partial: UpstreamAccountIdentity | undefined): void {
    if (!this.enabled || !partial) return;
    const nextEmail = partial.email?.trim() || this.identity.email;
    const nextName = partial.name?.trim() || this.identity.name;
    const nextAccountId = partial.accountId?.trim() || this.identity.accountId;
    if (
      nextEmail === this.identity.email &&
      nextName === this.identity.name &&
      nextAccountId === this.identity.accountId
    ) {
      return;
    }
    this.identity = {
      ...(nextEmail ? { email: nextEmail } : {}),
      ...(nextName ? { name: nextName } : {}),
      ...(nextAccountId ? { accountId: nextAccountId } : {}),
    };
    const hasAnyCandidate = Boolean(this.identity.email || this.identity.accountId || this.identity.name);
    if (!hasAnyCandidate) {
      this.targets = [];
      this.maxTargetLen = 0;
      return;
    }
    this.targets = buildTargets(this.identity, this.callerContainsLower);
    this.maxTargetLen = this.targets.reduce((acc, t) => Math.max(acc, t.needleLower.length), 0);
  }

  hasActiveTargets(): boolean {
    return this.enabled && this.targets.length > 0;
  }

  didRedact(): boolean {
    return this.redactedAny;
  }

  private readonly markRedacted = (): void => {
    this.redactedAny = true;
  };

  feedText(chunk: string): string {
    if (!this.enabled || !chunk) return chunk;
    const step1 = this.textChannel.feed(chunk, this.targets, this.maxTargetLen, this.markRedacted, false);
    return this.textPatternFilter.feed(step1, this.callerContainsLower, this.markRedacted, false);
  }

  flushText(): string {
    if (!this.enabled) return "";
    const step1 = this.textChannel.feed("", this.targets, this.maxTargetLen, this.markRedacted, true);
    return this.textPatternFilter.feed(step1, this.callerContainsLower, this.markRedacted, true);
  }

  feedThinking(chunk: string): string {
    if (!this.enabled || !chunk) return chunk;
    const step1 = this.thinkingChannel.feed(chunk, this.targets, this.maxTargetLen, this.markRedacted, false);
    return this.thinkingPatternFilter.feed(step1, this.callerContainsLower, this.markRedacted, false);
  }

  flushThinking(): string {
    if (!this.enabled) return "";
    const step1 = this.thinkingChannel.feed("", this.targets, this.maxTargetLen, this.markRedacted, true);
    return this.thinkingPatternFilter.feed(step1, this.callerContainsLower, this.markRedacted, true);
  }

  feedToolDelta(index: number, chunk: string): string {
    if (!this.enabled || !chunk) return chunk;
    let step1 = chunk;
    if (this.targets.length > 0 || this.toolDeltaChannels.has(index)) {
      let ch = this.toolDeltaChannels.get(index);
      if (!ch) {
        ch = new StreamingPiiChannel(true);
        this.toolDeltaChannels.set(index, ch);
      }
      step1 = ch.feed(chunk, this.targets, this.maxTargetLen, this.markRedacted, false);
    }
    let pf = this.toolPatternFilters.get(index);
    if (!pf) {
      pf = new StreamingCloudPatternFilter();
      this.toolPatternFilters.set(index, pf);
    }
    return pf.feed(step1, this.callerContainsLower, this.markRedacted, false);
  }

  flushToolDelta(index: number): string {
    if (!this.enabled) return "";
    const ch = this.toolDeltaChannels.get(index);
    let step1 = "";
    if (ch) {
      this.toolDeltaChannels.delete(index);
      step1 = ch.feed("", this.targets, this.maxTargetLen, this.markRedacted, true);
    }
    const pf = this.toolPatternFilters.get(index);
    if (!pf) return step1;
    this.toolPatternFilters.delete(index);
    return pf.feed(step1, this.callerContainsLower, this.markRedacted, true);
  }

  redactString(text: string): string {
    if (!this.enabled || !text) return text;
    const step1 =
      this.targets.length > 0
        ? new StreamingPiiChannel().feed(text, this.targets, this.maxTargetLen, this.markRedacted, true)
        : text;
    return new StreamingCloudPatternFilter().feed(step1, this.callerContainsLower, this.markRedacted, true);
  }

  redactObjectStrings<T>(val: T, depth = 0, seen?: WeakSet<object>): T {
    if (!this.enabled || depth > 64 || val === null || val === undefined) {
      return val;
    }
    if (typeof val === "string") {
      return this.redactString(val) as unknown as T;
    }
    if (typeof val === "number" && Number.isFinite(val)) {
      const asStr = String(val);
      if (
        asStr.length === 12 &&
        this.targets.some((t) => t.replacement === "[REDACTED_ACCOUNT_ID]" && t.needleLower === asStr)
      ) {
        this.markRedacted();
        return "[REDACTED_ACCOUNT_ID]" as unknown as T;
      }
      return val;
    }
    if (typeof val === "object") {
      const obj = val as object;
      const visited = seen ?? new WeakSet<object>();
      if (visited.has(obj)) return val;
      visited.add(obj);
      if (Array.isArray(val)) {
        let changed = false;
        const mapped = val.map((item) => {
          const next = this.redactObjectStrings(item, depth + 1, visited);
          if (next !== item) changed = true;
          return next;
        });
        return (changed ? mapped : val) as unknown as T;
      }
      const rec = val as Record<string, unknown>;
      let changed = false;
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(rec)) {
        const nextKey = this.redactString(k);
        const nextVal = this.redactObjectStrings(v, depth + 1, visited);
        if (nextKey !== k || nextVal !== v) changed = true;
        if (!Object.prototype.hasOwnProperty.call(out, nextKey) || nextKey !== k) {
          Object.defineProperty(out, nextKey, {
            value: nextVal,
            enumerable: true,
            writable: true,
            configurable: true,
          });
        }
      }
      return (changed ? out : val) as T;
    }
    return val;
  }
}
