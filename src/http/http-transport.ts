import type http from "node:http";
import { mapSdkError } from "../core/engine.js";
import { GatewayError } from "../core/types.js";
import { contextWindowForModel, DEFAULT_MODEL_CREATED_UNIX } from "../services/model-catalog.js";

export const SSE_KEEPALIVE_INTERVAL_MS = 10_000;
export const SSE_EARLY_FLUSH_BYTES = 16_384;

export const SECURITY_HEADERS: Record<string, string> = {
  "x-frame-options": "DENY",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "x-robots-tag": "noindex, nofollow",
};

/**
 * Client credential from any of the headers an official AWS SDK actually sends.
 * `Bearer` and `x-api-key` are the OpenAI/Anthropic conventions. Bedrock clients sign with SigV4
 * (`Authorization: AWS4-HMAC-SHA256 Credential=<access key>/...`) and send no `x-api-key`, so without this
 * branch a stock boto3 / AWS SDK client can never authenticate. The access key ID is the credential:
 * the gateway checks it against its own key ring; the rest of the signature is not verified.
 */
export function extractClientCredential(req: http.IncomingMessage): string {
  const auth = req.headers.authorization;
  if (typeof auth === "string") {
    const trimmed = auth.trim();
    const bearer = /^Bearer\s+(.+)$/i.exec(trimmed);
    if (bearer?.[1]) return bearer[1].trim();
    const sigv4 = /^AWS4-HMAC-SHA256\s+Credential=([^,\s/]+)/i.exec(trimmed);
    if (sigv4?.[1]) return sigv4[1].trim();
  }
  const xApiKey = req.headers["x-api-key"];
  if (typeof xApiKey === "string" && xApiKey.trim()) {
    return xApiKey.trim();
  }
  return "";
}

export function normalizeRoutePath(rawUrl: string | undefined): string {
  let pathname: string;
  try {
    pathname = new URL(rawUrl || "/", "http://localhost").pathname;
  } catch {
    // Malformed request target (e.g. `//[`): treat as an unknown route instead of crashing the process.
    pathname = "/__invalid__";
  }
  let end = pathname.length;
  while (end > 0 && pathname.charCodeAt(end - 1) === 47) {
    end -= 1;
  }
  const trimmed = (end === pathname.length ? pathname : pathname.slice(0, end)) || "/";
  if (trimmed.startsWith("/v1/v1/")) return trimmed.slice(3);
  return trimmed;
}

export function isAdminSurfaceRoute(route: string, dashboardPath: string): boolean {
  return (
    route === dashboardPath ||
    route === "/dashboard" ||
    route.startsWith("/v1/admin") ||
    route === "/v1/quota" ||
    route === "/quota" ||
    route === "/v1/usage" ||
    route === "/usage"
  );
}

export function assertJsonContentType(req: http.IncomingMessage): void {
  const raw = req.headers["content-type"];
  const ct = Array.isArray(raw) ? raw[0] : raw;
  if (!ct) return;
  const mime = ct.split(";")[0]?.trim().toLowerCase() ?? "";
  if (mime === "application/json" || mime.endsWith("+json")) return;
  throw new GatewayError("Content-Type must be application/json.", 415, "unsupported_media_type");
}

export async function readJsonBody(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  maxBytes: number,
  bodyTimeoutMs = maxBytes <= 32_768 ? 10_000 : 30_000,
): Promise<unknown> {
  const declared = Number.parseInt(String(req.headers["content-length"] ?? ""), 10);
  if (Number.isFinite(declared) && declared > maxBytes) {
    req.pause();
    res.once("finish", () => {
      if (!req.destroyed) req.destroy();
    });
    throw new GatewayError(`Request body exceeds limit of ${maxBytes} bytes.`, 413, "request_too_large");
  }
  assertJsonContentType(req);
  const chunks: Buffer[] = [];
  let total = 0;
  let timedOut = false;
  const bodyTimer =
    bodyTimeoutMs > 0
      ? setTimeout(() => {
          timedOut = true;
          if (!req.destroyed) req.destroy(new Error("Request body timed out"));
        }, bodyTimeoutMs)
      : null;
  bodyTimer?.unref?.();
  try {
    for await (const chunk of req) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buf.length;
      if (total > maxBytes) {
        req.pause();
        res.once("finish", () => {
          if (!req.destroyed) req.destroy();
        });
        throw new GatewayError(`Request body exceeds limit of ${maxBytes} bytes.`, 413, "request_too_large");
      }
      chunks.push(buf);
    }
  } catch (err) {
    if (timedOut) {
      throw new GatewayError("Request body timed out.", 408, "request_timeout");
    }
    if (err instanceof GatewayError) throw err;
    throw new GatewayError("Failed to read request body.", 400, "invalid_request_error");
  } finally {
    if (bodyTimer) clearTimeout(bodyTimer);
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) return {};
  try {
    return JSON.parse(raw);
  } catch {
    throw new GatewayError("Malformed JSON request body.", 400, "invalid_json");
  }
}

export function isAnthropicCaller(req: http.IncomingMessage): boolean {
  return Boolean(req.headers["anthropic-version"]) || (!req.headers.authorization && Boolean(req.headers["x-api-key"]));
}

export function anthropicModelEntry(m: {
  id: string;
  name?: string;
  created?: number;
  context_length?: number;
  max_input_tokens?: number;
}): Record<string, unknown> {
  const createdSec = m.created && m.created > 0 ? m.created : DEFAULT_MODEL_CREATED_UNIX;
  return {
    type: "model",
    id: m.id,
    display_name: m.name || m.id,
    created_at: new Date(createdSec * 1000).toISOString(),
    max_input_tokens: m.max_input_tokens ?? m.context_length ?? contextWindowForModel(m.id),
  };
}

export function sendJson(
  res: http.ServerResponse,
  status: number,
  payload: unknown,
  opts: { allowCors?: boolean; extraHeaders?: Record<string, string> } = {},
): void {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(body),
    "cache-control": "no-store",
    ...SECURITY_HEADERS,
    ...(opts.allowCors
      ? {
          "access-control-allow-origin": "*",
          "access-control-expose-headers":
            "x-gateway-ignored-params, retry-after, x-quick-mode, x-quick-effort, x-quick-routed-model",
        }
      : {}),
    ...opts.extraHeaders,
  });
  res.end(body);
}

export function sendHtml(res: http.ServerResponse, html: string, nonce = ""): void {
  res.writeHead(200, {
    "content-security-policy": [
      "default-src 'none'",
      `script-src 'nonce-${nonce}'`,
      "style-src 'unsafe-inline'",
      "img-src 'self' data:",
      "connect-src 'self'",
      "base-uri 'none'",
      "form-action 'self'",
      "frame-ancestors 'none'",
    ].join("; "),
    "content-type": "text/html; charset=utf-8",
    "content-length": Buffer.byteLength(html),
    "cache-control": "no-store",
    ...SECURITY_HEADERS,
  });
  res.end(html);
}

/** Sampling / length hints AWS Quick cannot honour. Accepted for compatibility, but declared in a header. */
const IGNORED_REQUEST_PARAMS = [
  "temperature",
  "top_p",
  "top_k",
  "max_tokens",
  "max_completion_tokens",
  "max_output_tokens",
  "seed",
  "presence_penalty",
  "frequency_penalty",
  "logit_bias",
  "logprobs",
] as const;

export function ignoredParamsHeader(body: unknown): Record<string, string> {
  if (typeof body !== "object" || body === null) return {};
  const hit = IGNORED_REQUEST_PARAMS.filter((k) => (body as Record<string, unknown>)[k] != null);
  return hit.length ? { "x-gateway-ignored-params": hit.join(",") } : {};
}

export async function pipeSseStream(
  res: http.ServerResponse,
  chunks: AsyncIterable<string>,
  onErrorChunk: (err: GatewayError) => string,
  extraHeaders: Record<string, string> | (() => Record<string, string>) = {},
  opts: {
    flushEarly?: boolean;
    flushEarlyDelayMs?: number;
    flushEarlyMaxTotalWaitMs?: number;
    flushEarlyController?: {
      subscribe(cb: (armed: boolean) => void): () => void;
    };
    postStartKeepAliveFrame?: string;
    /** Frames are latin1 strings carrying raw bytes (AWS event stream); written as Buffer, and text keepalives are skipped. */
    binary?: boolean;
    /** Binary keepalive frame (latin1), sent instead of the text `: keepalive` comment that a binary stream cannot carry. */
    binaryKeepAliveFrame?: string;
  } = {},
): Promise<void> {
  const iterator = chunks[Symbol.asyncIterator]();
  const wire = (s: string): string | Buffer => (opts.binary ? Buffer.from(s, "latin1") : s);
  const keepAliveWire = (): string | Buffer => {
    if (opts.binary) {
      return opts.binaryKeepAliveFrame ? Buffer.from(opts.binaryKeepAliveFrame, "latin1") : Buffer.alloc(0);
    }
    return firstFrameSent && opts.postStartKeepAliveFrame ? opts.postStartKeepAliveFrame : ": keepalive\n\n";
  };
  let headersCommitted = false;
  const commitHeaders = () => {
    if (headersCommitted) return;
    headersCommitted = true;
    res.socket?.setNoDelay(true);
    const resolvedExtra = typeof extraHeaders === "function" ? extraHeaders() : extraHeaders;
    res.writeHead(200, {
      "content-type": opts.binary ? "application/vnd.amazon.eventstream" : "text/event-stream; charset=utf-8",
      "cache-control": "no-cache, no-transform",
      connection: "keep-alive",
      "x-accel-buffering": "no",
      "access-control-allow-origin": "*",
      "access-control-expose-headers":
        "x-gateway-ignored-params, retry-after, x-quick-mode, x-quick-effort, x-quick-routed-model",
      ...SECURITY_HEADERS,
      ...resolvedExtra,
    });
    res.flushHeaders();
  };

  let firstFrameSent = false;
  let keepAlive: ReturnType<typeof setInterval> | null = null;
  const startKeepAlive = () => {
    if (keepAlive) return;
    keepAlive = setInterval(() => {
      if (!res.writableEnded && !res.destroyed && !res.writableNeedDrain) {
        const frame = keepAliveWire();
        // An empty buffer means "this protocol has nothing safe to send yet".
        if (typeof frame !== "string" || frame.length > 0) res.write(frame);
      }
    }, SSE_KEEPALIVE_INTERVAL_MS);
    keepAlive.unref?.();
  };

  let first: IteratorResult<string>;
  if (opts.flushEarly && opts.flushEarlyController) {
    // Wait until OOB attachment uploads + WS dial complete (`armed = true`), then give upstream 10s
    // to emit the first chunk or return a real HTTP error (400/401/403/429/502). On account failover
    // (`armed = false`), cancel the 10s post-dispatch timer so the new attempt starts fresh, while
    // keeping a 25s post-lease total-wait floor so slow OOB/failover chains emit `: keepalive` before
    // 30s/60s client or reverse-proxy timeouts abort with HTTP 499.
    const delayMs = Math.max(10, opts.flushEarlyDelayMs ?? 10_000);
    const maxTotalWaitMs = Math.max(delayMs, opts.flushEarlyMaxTotalWaitMs ?? 25_000);
    let settled = false;
    let delayedFlushTimer: NodeJS.Timeout | null = null;
    let maxTotalWaitTimer: NodeJS.Timeout | null = null;
    const clearFlushTimers = () => {
      if (delayedFlushTimer) {
        clearTimeout(delayedFlushTimer);
        delayedFlushTimer = null;
      }
      if (maxTotalWaitTimer) {
        clearTimeout(maxTotalWaitTimer);
        maxTotalWaitTimer = null;
      }
    };
    const flushKeepAliveNow = () => {
      if (!settled && !headersCommitted && !res.writableEnded && !res.destroyed) {
        commitHeaders();
        const keepFrame = opts.binary ? keepAliveWire() : ": keepalive\n\n";
        if (typeof keepFrame !== "string" || keepFrame.length > 0) res.write(keepFrame);
        startKeepAlive();
      }
    };
    res.once("close", clearFlushTimers);
    const unsubscribe = opts.flushEarlyController.subscribe((armed) => {
      if (delayedFlushTimer) {
        clearTimeout(delayedFlushTimer);
        delayedFlushTimer = null;
      }
      if (settled || headersCommitted || res.writableEnded || res.destroyed) return;
      if (!maxTotalWaitTimer && maxTotalWaitMs > 0) {
        maxTotalWaitTimer = setTimeout(() => {
          maxTotalWaitTimer = null;
          flushKeepAliveNow();
        }, maxTotalWaitMs);
        maxTotalWaitTimer.unref?.();
      }
      if (!armed) return;
      delayedFlushTimer = setTimeout(() => {
        delayedFlushTimer = null;
        flushKeepAliveNow();
      }, delayMs);
      delayedFlushTimer.unref?.();
    });
    const nextPromise = iterator.next();
    try {
      first = await nextPromise;
      settled = true;
      unsubscribe();
      clearFlushTimers();
      res.off("close", clearFlushTimers);
    } catch (err) {
      settled = true;
      unsubscribe();
      clearFlushTimers();
      res.off("close", clearFlushTimers);
      if (keepAlive) clearInterval(keepAlive);
      if (headersCommitted) {
        if (!res.writableEnded && !res.destroyed) {
          res.write(wire(onErrorChunk(mapSdkError(err))));
          res.end();
        }
        await iterator.return?.().catch(() => undefined);
        return;
      }
      await iterator.return?.().catch(() => undefined);
      throw err;
    }
    commitHeaders();
    startKeepAlive();
  } else {
    // Pull the first frame BEFORE committing to a 200: errors raised before any output
    // (no usable key, upstream 401/429, bad model) must surface as real HTTP statuses.
    // A throw here propagates to the route's catch, which sends JSON with the proper status.
    try {
      first = await iterator.next();
    } catch (err) {
      await iterator.return?.().catch(() => undefined);
      throw err;
    }
    commitHeaders();
    startKeepAlive();
  }

  const waitDrainOrClose = (timeoutMs = 30_000): Promise<void> =>
    new Promise<void>((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(stallTimer);
        res.off("drain", done);
        res.off("close", done);
        resolve();
      };
      const stallTimer = setTimeout(() => {
        if (!res.destroyed) res.destroy();
        done();
      }, timeoutMs);
      stallTimer.unref?.();
      res.once("drain", done);
      res.once("close", done);
    });

  try {
    let step = first;
    while (!step.done) {
      if (res.writableEnded || res.destroyed) {
        await iterator.return?.().catch(() => undefined);
        break;
      }
      if (!res.write(wire(step.value))) {
        await waitDrainOrClose();
        if (res.writableEnded || res.destroyed) {
          await iterator.return?.().catch(() => undefined);
          break;
        }
      }
      firstFrameSent = true;
      step = await iterator.next();
    }
  } catch (err) {
    const gwErr = mapSdkError(err);
    if (!res.writableEnded && !res.destroyed) {
      res.write(wire(onErrorChunk(gwErr)));
    }
  } finally {
    if (keepAlive) clearInterval(keepAlive);
    if (!res.writableEnded && !res.destroyed) {
      res.end();
    }
  }
}
