import dns from "node:dns";
import http from "node:http";
import https from "node:https";
import type { Readable } from "node:stream";
import { TextDecoder } from "node:util";
import zlib from "node:zlib";
import { redactSecrets } from "../utils/hash.js";
import { isPrivateOrReservedIp } from "../utils/ip-safety.js";
import { isSafePublicFetchUrl } from "./stream/cloud-tool-guard.js";

/**
 * Native gateway tool `url_fetch`: fetches one public http(s) URL from the gateway host and returns its text.
 *
 * Upstream AWS Quick ships its own cloud `url_fetch`. On turns that carry client tools the gateway turns
 * native web access off, so `CloudToolGuard` blocks that call (`Blocked built-in cloud workspace tool
 * 'url_fetch'`). The agent's local tools have no `url_fetch` either, and its Python sandbox has no network.
 * This module is the local replacement, shaped like `gateway-python.ts`: the model emits a `<tool_call>` for
 * `url_fetch`, the gateway runs it here (`src/server.ts` -> `wrapWithGatewayToolLoop`) and feeds the result
 * back. `GATEWAY_URL_FETCH_ENABLED=false` turns it off.
 *
 * Safety: the gateway is multi-tenant, so a model-chosen URL must never reach the host's own network.
 * - the URL must pass the same public-URL audit `CloudToolGuard` applies to the cloud tool;
 * - DNS is resolved at connect time and every address must be public (no rebinding window);
 * - every redirect hop is audited again.
 */
export const GATEWAY_URL_FETCH_TOOL_NAME = "url_fetch";

const DEFAULT_TIMEOUT_MS = 20_000;
const MIN_TIMEOUT_MS = 1_000;
const MAX_TIMEOUT_MS = 120_000;
const MAX_REDIRECTS = 5;
const MAX_BODY_BYTES = 2 * 1024 * 1024;
const MAX_OUTPUT_CHARS = 30_000;
const USER_AGENT = "Mozilla/5.0 (compatible; aws-quick2api-gateway/1.0)";
const BLOCKED_MESSAGE =
  "only public http(s) URLs are allowed (localhost, private/reserved addresses, credentials in the URL and non-http schemes are refused)";

/** The schema advertised to the model. */
export const GATEWAY_URL_FETCH_TOOL = {
  name: GATEWAY_URL_FETCH_TOOL_NAME,
  description:
    "Fetch one public http(s) web page or API URL from the user's own machine and return its text " +
    "(HTML is reduced to readable text). Private, loopback and intranet addresses are refused.",
  inputSchema: {
    type: "object",
    properties: {
      url: {
        type: "string",
        description: "Absolute http(s) URL to fetch.",
      },
    },
    required: ["url"],
  },
} as const;

export interface UrlFetchResult {
  ok: boolean;
  status: number | null;
  finalUrl: string;
  contentType: string;
  body: string;
  truncated: boolean;
  error?: string;
}

export interface UrlFetchDeps {
  /** URL policy; defaults to the CloudToolGuard public-URL audit. Tests inject a permissive one. */
  isAllowedUrl?: (url: string) => boolean;
  /** DNS lookup used when connecting; defaults to the public-address-only lookup. */
  lookup?: (hostname: string, options: unknown, callback: (...args: unknown[]) => void) => void;
}

interface RawResponse {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: Buffer;
  truncated: boolean;
}

export function isGatewayUrlFetchTool(name: string | undefined): boolean {
  return (name || "").trim() === GATEWAY_URL_FETCH_TOOL_NAME;
}

/** Whether the gateway declares and executes `url_fetch`. Read per call so tests can flip it. */
export function isGatewayUrlFetchEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const flag = (env.GATEWAY_URL_FETCH_ENABLED || "").trim().toLowerCase();
  return !(flag === "false" || flag === "0" || flag === "off" || flag === "no");
}

export function resolveGatewayUrlFetchTimeoutMs(env: NodeJS.ProcessEnv = process.env): number {
  const n = Number(env.GATEWAY_URL_FETCH_TIMEOUT_MS);
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_TIMEOUT_MS;
  return Math.min(MAX_TIMEOUT_MS, Math.max(MIN_TIMEOUT_MS, Math.floor(n)));
}

/** Pulls the target URL out of the model's arguments (`url`, with a few common aliases). */
export function extractUrlFetchUrl(args: Record<string, unknown> | undefined): string {
  for (const key of ["url", "uri", "href", "link"]) {
    const value = args?.[key];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  const urls = args?.urls;
  if (Array.isArray(urls) && typeof urls[0] === "string") return urls[0].trim();
  return "";
}

/** DNS lookup that only ever hands back public addresses, evaluated at the moment of connecting. */
export function safeLookup(hostname: string, options: unknown, callback: (...args: unknown[]) => void): void {
  const opts = (typeof options === "object" && options ? options : {}) as { all?: boolean; family?: number };
  const family = typeof options === "number" ? options : opts.family;
  dns.lookup(hostname, { all: true, ...(family ? { family } : {}) }, (err, addresses) => {
    if (err) {
      callback(err);
      return;
    }
    if (addresses.length === 0 || addresses.some((a) => isPrivateOrReservedIp(a.address))) {
      callback(new Error(`blocked: ${hostname} resolves to a non-public address`));
      return;
    }
    if (opts.all) callback(null, addresses);
    else callback(null, addresses[0].address, addresses[0].family);
  });
}

const NAMED_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  ldquo: '"',
  rdquo: '"',
  lsquo: "'",
  rsquo: "'",
  hellip: "...",
  mdash: "-",
  ndash: "-",
};

function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole: string, body: string) => {
    if (body[0] === "#") {
      const code = body[1] === "x" || body[1] === "X" ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
    }
    return NAMED_ENTITIES[body.toLowerCase()] ?? whole;
  });
}

/** Reduces an HTML document to readable text: drops scripts/styles/markup, keeps the title and line breaks. */
export function htmlToText(html: string): string {
  const title = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1];
  const body = html
    .replace(/<(script|style|noscript|svg|template)\b[\s\S]*?<\/\1>/gi, " ")
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<(?:br|\/(?:p|div|li|tr|h[1-6]|section|article|ul|ol|table))\b[^>]*>/gi, "\n")
    .replace(/<[^>]+>/g, " ");
  const text = decodeEntities(body)
    .replace(/[ \t\f\v\u00a0]+/g, " ")
    .replace(/ *\n */g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  const cleanTitle = title ? decodeEntities(title).replace(/\s+/g, " ").trim() : "";
  return cleanTitle ? `Title: ${cleanTitle}\n\n${text}` : text;
}

function decodeBody(buf: Buffer, contentType: string): string {
  let charset = /charset=["']?([\w.-]+)/i.exec(contentType)?.[1];
  if (!charset && /html|xml/i.test(contentType)) {
    charset = /<meta[^>]+charset=["']?([\w.-]+)/i.exec(buf.subarray(0, 2048).toString("latin1"))?.[1];
  }
  try {
    return new TextDecoder(charset || "utf-8").decode(buf);
  } catch {
    return buf.toString("utf8");
  }
}

function failure(finalUrl: string, error: string): UrlFetchResult {
  return { ok: false, status: null, finalUrl, contentType: "", body: "", truncated: false, error };
}

function errorMessage(err: unknown): string {
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  const message = redactSecrets(err instanceof Error ? err.message : String(err)).slice(0, 300);
  return [code, message].filter(Boolean).join(": ") || "request failed";
}

function requestOnce(
  url: URL,
  deadline: number,
  lookup: NonNullable<UrlFetchDeps["lookup"]>,
): Promise<RawResponse> {
  return new Promise<RawResponse>((resolve, reject) => {
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      reject(new Error("timed out"));
      return;
    }
    let settled = false;
    let timer: NodeJS.Timeout | undefined;
    const done = (fn: () => void): void => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      fn();
    };
    const options: http.RequestOptions = {
      method: "GET",
      lookup: lookup as never,
      headers: {
        "User-Agent": USER_AGENT,
        Accept: "text/html,application/xhtml+xml,application/json;q=0.9,text/plain;q=0.8,*/*;q=0.5",
        "Accept-Encoding": "gzip, deflate",
        "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8",
      },
    };
    const onResponse = (res: http.IncomingMessage): void => {
      const status = res.statusCode ?? 0;
      if (status >= 300 && status < 400 && res.headers.location) {
        res.resume();
        done(() => resolve({ status, headers: res.headers, body: Buffer.alloc(0), truncated: false }));
        return;
      }
      const encoding = String(res.headers["content-encoding"] || "").trim().toLowerCase();
      let stream: Readable = res;
      if (encoding === "gzip" || encoding === "x-gzip") stream = res.pipe(zlib.createGunzip());
      else if (encoding === "deflate") stream = res.pipe(zlib.createInflate());
      const chunks: Buffer[] = [];
      let total = 0;
      const finish = (truncated: boolean): void =>
        done(() => {
          res.destroy();
          resolve({ status, headers: res.headers, body: Buffer.concat(chunks), truncated });
        });
      stream.on("data", (chunk: Buffer) => {
        if (settled) return;
        const room = MAX_BODY_BYTES - total;
        if (chunk.length > room) {
          chunks.push(chunk.subarray(0, room));
          total += room;
          finish(true);
          return;
        }
        chunks.push(chunk);
        total += chunk.length;
      });
      stream.on("end", () => finish(false));
      stream.on("error", (err: Error) => done(() => reject(err)));
      res.on("error", (err: Error) => done(() => reject(err)));
    };
    const req =
      url.protocol === "https:" ? https.request(url, options, onResponse) : http.request(url, options, onResponse);
    timer = setTimeout(() => {
      const err = new Error(`timed out after ${Math.round(remaining)}ms`);
      req.destroy(err);
      done(() => reject(err));
    }, remaining);
    req.on("error", (err) => done(() => reject(err)));
    req.end();
  });
}

function buildResult(finalUrl: string, raw: RawResponse): UrlFetchResult {
  const contentType = String(raw.headers["content-type"] || "").toLowerCase();
  const textual = !contentType || /^text\/|json|xml|javascript|x-www-form-urlencoded|yaml|markdown/.test(contentType);
  let body: string;
  if (!textual) {
    body = `[gateway: non-text content (${contentType.split(";")[0]}, ${raw.body.length} bytes) not shown]`;
  } else {
    const decoded = decodeBody(raw.body, contentType);
    const isHtml = /html/.test(contentType) || (!contentType && /^\s*<(!doctype html|html)/i.test(decoded));
    body = isHtml ? htmlToText(decoded) : decoded.trim();
  }
  const capped = body.length > MAX_OUTPUT_CHARS;
  return {
    ok: raw.status >= 200 && raw.status < 300,
    status: raw.status,
    finalUrl,
    contentType,
    body: redactSecrets(capped ? body.slice(0, MAX_OUTPUT_CHARS) : body),
    truncated: raw.truncated || capped,
  };
}

/** Never throws: every failure comes back as `{ ok: false, error }` so the model sees what went wrong. */
export async function runGatewayUrlFetch(
  rawUrl: string,
  env: NodeJS.ProcessEnv = process.env,
  deps: UrlFetchDeps = {},
): Promise<UrlFetchResult> {
  const isAllowedUrl = deps.isAllowedUrl ?? isSafePublicFetchUrl;
  const lookup = deps.lookup ?? safeLookup;
  const deadline = Date.now() + resolveGatewayUrlFetchTimeoutMs(env);
  let current = (rawUrl || "").trim();
  if (!current) return failure("", "missing required `url` argument");
  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    if (!isAllowedUrl(current)) return failure(current, BLOCKED_MESSAGE);
    let raw: RawResponse;
    try {
      raw = await requestOnce(new URL(current), deadline, lookup);
    } catch (err) {
      return failure(current, errorMessage(err));
    }
    const location = raw.headers.location;
    if (raw.status >= 300 && raw.status < 400 && location) {
      try {
        current = new URL(location, current).toString();
      } catch {
        return failure(current, "invalid redirect location");
      }
      continue;
    }
    return buildResult(current, raw);
  }
  return failure(current, `too many redirects (more than ${MAX_REDIRECTS})`);
}

/** Format the fetch result as the text the model sees in the next round. */
export function formatUrlFetchResult(result: UrlFetchResult): string {
  if (result.error) {
    const parts = [`[gateway: url_fetch failed: ${result.error}]`];
    if (result.finalUrl) parts.push(`url: ${result.finalUrl}`);
    return parts.join("\n");
  }
  const parts = [`url: ${result.finalUrl}`, `status: ${result.status}${result.ok ? "" : " (not ok)"}`];
  if (result.contentType) parts.push(`content-type: ${result.contentType}`);
  parts.push("", result.body || "[no content]");
  if (result.truncated) parts.push("[gateway: content truncated]");
  return parts.join("\n");
}
