import crypto from "node:crypto";
import { fetchViaOptionalProxy } from "../utils/proxy-agent.js";
import { callOAuthQbsEvent } from "./oauth-qbs.js";
import {
  QUICK_DESKTOP_USER_AGENT,
  resolveOAuthAccessToken,
  sleepWithAbort,
  type OAuthCredential,
} from "./oauth-token-store.js";

export interface QuickFileAttachment {
  type: "file" | "image";
  name: string;
  size: number;
  mimeType: string;
  path: string;
  attachmentId: string;
  contentSha256: string;
}

export type DlpPollDecision =
  | { state: "ready" }
  | { state: "pending" }
  | { state: "failed"; reason: string };

/**
 * Evaluates a single `attachment-dlp-status` JSON payload using official AWS Quick semantics:
 * - `COMPLETED` / `COMPLETE` / `SUCCESS` / `SKIPPED` / `NOT_APPLICABLE`: ready unless `policyAction` blocks/denies.
 * - `FAILED` / `ERROR` / `REJECTED` / `BLOCKED`: terminal failure (do not proceed to `files/upload`).
 * - Anything else (`PENDING` / `IN_PROGRESS` / `SCANNING` / empty): keep polling.
 */
export function evaluateDlpPollResponse(dlpJson: {
  dlpJobStatus?: string;
  status?: string;
  policyAction?: string;
  action?: string;
  reason?: string;
  policyName?: string;
  message?: string;
}): DlpPollDecision {
  const status = String(dlpJson.dlpJobStatus || dlpJson.status || "").trim().toUpperCase();
  const action = String(dlpJson.policyAction || dlpJson.action || "").trim().toUpperCase();
  const extraDetail = [dlpJson.policyName, dlpJson.reason, dlpJson.message]
    .map((v) => (typeof v === "string" ? v.trim() : ""))
    .filter(Boolean)
    .join(" | ")
    .slice(0, 140);
  const suffix = extraDetail ? ` [${extraDetail}]` : "";
  if (action === "BLOCK" || action === "BLOCKED" || action === "DENY" || action === "REJECT") {
    return { state: "failed", reason: `Attachment blocked by AWS Quick DLP policy (${action})${suffix}.` };
  }
  if (status === "FAILED" || status === "ERROR" || status === "REJECTED" || status === "BLOCKED") {
    return { state: "failed", reason: `Attachment DLP scan failed (${status})${suffix}.` };
  }
  if (
    status === "COMPLETED" ||
    status === "COMPLETE" ||
    status === "SUCCESS" ||
    status === "SKIPPED" ||
    status === "NOT_APPLICABLE"
  ) {
    return { state: "ready" };
  }
  return { state: "pending" };
}

const MAX_DLP_POLL_ATTEMPTS = 70;
const DLP_POLL_DEADLINE_MS = 60_000;
const DLP_POLL_BACKOFF_SCHEDULE_MS = [150, 200, 250, 350, 500, 750, 1_000] as const;

/**
 * Wall-clock budget for the raw byte upload, from `ATTACHMENT_UPLOAD_TIMEOUT_MS` (default 180s).
 *
 * The old hard-coded 60s is not enough for the out-of-band archive of a long conversation: with the
 * session ledger restoring history, one turn can offload several hundred KB, and the upload then fails
 * as `Proxy HTTP request timed out after 60s` — a 504 the client cannot retry past, because the next
 * attempt offloads the same payload. Measured here: five such 504s in six minutes once the ledger
 * started restoring history.
 */
export function resolveAttachmentUploadTimeoutMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = Number.parseInt(env.ATTACHMENT_UPLOAD_TIMEOUT_MS?.trim() || "", 10);
  if (!Number.isFinite(raw) || raw <= 0) return 180_000;
  return Math.min(600_000, Math.max(10_000, raw));
}

function dlpPollDelayForAttempt(pollIndex: number): number {
  return DLP_POLL_BACKOFF_SCHEDULE_MS[Math.min(pollIndex, DLP_POLL_BACKOFF_SCHEDULE_MS.length - 1)]!;
}

/**
 * Upload any binary or UTF-8 file payload (images, PDFs, oversized `.txt` contexts) out-of-band via
 * AWS Quick's official 3-step AIDP attachment pipeline (`upload-attachment` -> `attachment-dlp-status`
 * -> `files/upload/{threadId}`), bypassing the 50KB WebSocket single-frame limit completely.
 */
// Official AWS Quick AIDP `upload-attachment` contentType allowlist (verified live against upstream enum).
const AWS_QUICK_UPLOAD_ALLOWED_MIMES = new Set([
  "application/zip",
  "video/x-ms-wmv",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  "text/rtf",
  "text/csv",
  "text/x-python-script",
  "video/x-m4v",
  "video/quicktime",
  "application/yaml",
  "application/vnd.ms-outlook",
  "application/json",
  "text/plain",
  "audio/x-m4a",
  "video/x-msvideo",
  "application/x-twbx",
  "video/webm",
  "text/html",
  "text/x-java-source",
  "text/javascript",
  "application/msword",
  "application/x-pbit",
  "text/xslt+xml",
  "application/vnd.ms-excel",
  "application/vnd.ms-powerpoint",
  "text/markdown",
  "application/pdf",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  "text/vtt",
  "application/x-pbix",
  "video/x-matroska",
  "image/png",
  "text/xml",
  "application/vnd.openxmlformats-officedocument.presentationml.template",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.template",
  "audio/mp4",
  "video/mpeg",
  "application/x-yaml",
  "image/jpeg",
  "video/mp4",
  "audio/mpeg",
]);

const AWS_QUICK_UPLOAD_MIME_ALIASES: Record<string, string> = {
  "image/jpg": "image/jpeg",
  "application/javascript": "text/javascript",
  "application/x-javascript": "text/javascript",
  "application/xml": "text/xml",
  "text/yaml": "application/yaml",
  "text/x-yaml": "application/yaml",
  "text/x-python": "text/x-python-script",
  "text/x-java": "text/x-java-source",
  "application/rtf": "text/rtf",
  "application/typescript": "text/plain",
  "application/x-typescript": "text/plain",
  "application/x-sh": "text/plain",
  "application/x-httpd-php": "text/plain",
  "application/toml": "text/plain",
  "application/sql": "text/plain",
  "application/graphql": "text/plain",
};

const AWS_QUICK_EXT_TO_MIME: Record<string, string> = {
  pdf: "application/pdf",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  json: "application/json",
  md: "text/markdown",
  markdown: "text/markdown",
  csv: "text/csv",
  xml: "text/xml",
  html: "text/html",
  htm: "text/html",
  yaml: "application/yaml",
  yml: "application/yaml",
  py: "text/x-python-script",
  java: "text/x-java-source",
  js: "text/javascript",
  mjs: "text/javascript",
  cjs: "text/javascript",
  rtf: "text/rtf",
  vtt: "text/vtt",
  zip: "application/zip",
  doc: "application/msword",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xls: "application/vnd.ms-excel",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ppt: "application/vnd.ms-powerpoint",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  txt: "text/plain",
  ts: "text/plain",
  tsx: "text/plain",
  jsx: "text/plain",
  css: "text/plain",
  scss: "text/plain",
  less: "text/plain",
  go: "text/plain",
  rs: "text/plain",
  c: "text/plain",
  cpp: "text/plain",
  h: "text/plain",
  hpp: "text/plain",
  sh: "text/plain",
  bash: "text/plain",
  zsh: "text/plain",
  sql: "text/plain",
  toml: "text/plain",
  ini: "text/plain",
  cfg: "text/plain",
  conf: "text/plain",
  log: "text/plain",
  env: "text/plain",
};

function sanitizeSmithyUploadError(raw: string): string {
  return raw
    .replace(/\s+/g, " ")
    .replace(/Member must satisfy enum value set:\s*\[[^\]]*(?:\]|$)/gi, "unsupported content type")
    .replace(/\d+\s+validation\s+errors?\s+detected:\s*/gi, "")
    .replace(/Value\s+'[^']+'\s+at\s+'[^']+'\s+failed to satisfy constraint:\s*/gi, "")
    .trim()
    .slice(0, 200);
}

/**
 * Normalizes a client-supplied MIME type into AWS Quick's strict `upload-attachment` enum:
 * - Maps known aliases (`image/jpg`, `application/xml`, `text/yaml`, etc.)
 * - Maps any non-allowlisted `text/*` subtype (e.g. `text/typescript`, `text/css`) to `text/plain`
 * - Resolves generic `application/octet-stream` using known file extensions
 * - Safely falls back to `text/plain` for any remaining non-allowlisted MIME (e.g. `Dockerfile`, `Makefile`)
 */
export function normalizeOAuthUploadContentType(mimeType: string, filename?: string): string {
  const base = (mimeType || "").split(";")[0]?.trim().toLowerCase() || "";
  const aliased = AWS_QUICK_UPLOAD_MIME_ALIASES[base] || base;
  if (aliased && AWS_QUICK_UPLOAD_ALLOWED_MIMES.has(aliased)) return aliased;
  if (aliased.startsWith("text/")) return "text/plain";
  const baseName = (filename || "").trim();
  const dotIdx = baseName.lastIndexOf(".");
  if (dotIdx > 0 && dotIdx < baseName.length - 1) {
    const ext = baseName.slice(dotIdx + 1).trim().toLowerCase();
    const mapped = ext ? AWS_QUICK_EXT_TO_MIME[ext] : undefined;
    if (mapped && AWS_QUICK_UPLOAD_ALLOWED_MIMES.has(mapped)) return mapped;
  }
  return "text/plain";
}

export async function uploadOAuthBinaryAttachment(
  cred: OAuthCredential,
  threadId: string,
  filename: string,
  content: Buffer | Uint8Array,
  mimeType: string,
  proxyUrl?: string,
  signal?: AbortSignal,
): Promise<QuickFileAttachment> {
  if (signal?.aborted) throw new Error("Attachment upload aborted by client.");
  let { accessToken } = await resolveOAuthAccessToken(cred, false, proxyUrl);
  const buf = Buffer.isBuffer(content) ? content : Buffer.from(content);
  if (buf.byteLength === 0) {
    throw new Error("upload-attachment failed (400): empty file (0 bytes) is not supported.");
  }
  const contentSha256 = crypto.createHash("sha256").update(buf).digest("hex");
  const normalizedMime = normalizeOAuthUploadContentType(mimeType, filename);

  // Step 1: Upload raw bytes (with 1 forced-refresh retry on 401 + up to 2 jittered retries on transient 429/5xx)
  const upUrl =
    `https://${cred.wsHost}/integration/quick-work/upload-attachment` +
    `?name=${encodeURIComponent(filename)}` +
    `&contentType=${encodeURIComponent(normalizedMime)}` +
    `&contentLength=${buf.byteLength}`;
  let upRes!: Awaited<ReturnType<typeof fetchViaOptionalProxy>>;
  let refreshedOnUpload401 = false;
  for (let attempt = 0; attempt < 3; attempt++) {
    if (signal?.aborted) throw new Error("Attachment upload aborted by client.");
    upRes = await fetchViaOptionalProxy(
      upUrl,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${accessToken}`,
          "User-Agent": QUICK_DESKTOP_USER_AGENT,
          "Content-Type": "application/octet-stream",
          "x-amzn-qs-internal-trace-id": crypto.randomUUID(),
        },
        body: buf,
        ...(signal ? { signal } : {}),
      },
      proxyUrl,
      { maxRetries: attempt === 0 ? 1 : 0, timeoutMs: resolveAttachmentUploadTimeoutMs() },
    );
    if (upRes.status === 401 && !refreshedOnUpload401) {
      await upRes.text().catch(() => "");
      refreshedOnUpload401 = true;
      ({ accessToken } = await resolveOAuthAccessToken(cred, true, proxyUrl, { failedAccessToken: accessToken }));
      attempt -= 1;
      continue;
    }
    if ((upRes.status === 429 || upRes.status >= 500) && attempt < 2) {
      await upRes.text().catch(() => "");
      await sleepWithAbort(400 * (attempt + 1) + Math.floor(Math.random() * 250), signal);
      continue;
    }
    break;
  }
  if (!upRes.ok) {
    const errBody = await upRes.text().catch(() => "");
    const detail = sanitizeSmithyUploadError(errBody);
    const err = new Error(`upload-attachment failed (${upRes.status})${detail ? `: ${detail}` : ""}`);
    if (upRes.status === 401 && refreshedOnUpload401) {
      (err as Error & { oauthAlreadyRefreshed?: boolean }).oauthAlreadyRefreshed = true;
    }
    throw err;
  }
  const upJson = (await upRes.json()) as { attachmentId?: string; id?: string };
  const attachmentId = (upJson.attachmentId || upJson.id || "").trim();
  if (!attachmentId) {
    throw new Error("upload-attachment returned empty attachmentId");
  }

  // Step 2: Poll DLP status (fast initial ramp 150->1000ms capped by 60s wall-clock deadline;
  // transient 429/5xx/network jitter retries; terminal FAILED/ERROR/BLOCK or timeout throws cleanly).
  const dlpUrl = `https://${cred.wsHost}/integration/quick-work/attachment-dlp-status?attachmentId=${encodeURIComponent(attachmentId)}`;
  const dlpDeadline = Date.now() + DLP_POLL_DEADLINE_MS;
  let dlpReady = false;
  let refreshedOnDlp401 = false;
  let consecutiveNetErrs = 0;
  for (let poll = 0; poll < MAX_DLP_POLL_ATTEMPTS && Date.now() < dlpDeadline; poll += 1) {
    if (signal?.aborted) throw new Error("Attachment DLP poll aborted by client.");
    let dlpRes: Awaited<ReturnType<typeof fetchViaOptionalProxy>>;
    try {
      dlpRes = await fetchViaOptionalProxy(
        dlpUrl,
        {
          method: "GET",
          headers: {
            Authorization: `Bearer ${accessToken}`,
            "User-Agent": QUICK_DESKTOP_USER_AGENT,
            "x-amzn-qs-internal-trace-id": crypto.randomUUID(),
          },
          ...(signal ? { signal } : {}),
        },
        proxyUrl,
        { maxRetries: 0 },
      );
      consecutiveNetErrs = 0;
    } catch (err) {
      consecutiveNetErrs += 1;
      if (signal?.aborted || consecutiveNetErrs >= 3 || poll + 1 >= MAX_DLP_POLL_ATTEMPTS || Date.now() >= dlpDeadline) throw err;
      const delayMs = consecutiveNetErrs === 1 ? 100 : 750 + Math.floor(Math.random() * 750);
      await sleepWithAbort(delayMs, signal);
      continue;
    }

    if (dlpRes.status === 401 && !refreshedOnDlp401) {
      await dlpRes.text().catch(() => "");
      refreshedOnDlp401 = true;
      ({ accessToken } = await resolveOAuthAccessToken(cred, true, proxyUrl, { failedAccessToken: accessToken }));
      continue;
    }
    if (dlpRes.status === 429 || dlpRes.status >= 500) {
      await dlpRes.text().catch(() => "");
      if (poll + 1 >= MAX_DLP_POLL_ATTEMPTS || Date.now() >= dlpDeadline) {
        throw new Error(`attachment-dlp-status failed (${dlpRes.status})`);
      }
      const jitterMs = 750 + Math.floor(Math.random() * 750);
      await sleepWithAbort(jitterMs, signal);
      continue;
    }
    if (!dlpRes.ok) {
      await dlpRes.text().catch(() => "");
      const err = new Error(`attachment-dlp-status failed (${dlpRes.status})`);
      if (dlpRes.status === 401 && refreshedOnDlp401) {
        (err as Error & { oauthAlreadyRefreshed?: boolean }).oauthAlreadyRefreshed = true;
      }
      throw err;
    }
    const dlpJson = (await dlpRes.json()) as {
      dlpJobStatus?: string;
      status?: string;
      policyAction?: string;
      action?: string;
    };
    const decision = evaluateDlpPollResponse(dlpJson);
    if (decision.state === "failed") {
      throw new Error(decision.reason);
    }
    if (decision.state === "ready") {
      dlpReady = true;
      break;
    }
    const remainingMs = dlpDeadline - Date.now();
    if (poll + 1 < MAX_DLP_POLL_ATTEMPTS && remainingMs > 0) {
      await sleepWithAbort(Math.min(dlpPollDelayForAttempt(poll), remainingMs), signal);
    }
  }
  if (!dlpReady) {
    throw new Error(`Attachment DLP scan timed out after ${Math.round(DLP_POLL_DEADLINE_MS / 1000)}s.`);
  }

  // Step 3: Bind attachment to the session workspace via qbs-event `files/upload/{threadId}`
  const bindData = (await callOAuthQbsEvent(
    cred,
    `files/upload/${threadId}`,
    "POST",
    { attachmentId },
    proxyUrl,
    signal,
  )) as { path?: string; files?: Array<{ path?: string }> };
  const serverPath = String(bindData?.path || bindData?.files?.[0]?.path || "").trim();
  if (!serverPath) {
    throw new Error("files/upload did not return a workspace serverPath");
  }

  return {
    type: normalizedMime.startsWith("image/") ? "image" : "file",
    name: filename,
    size: buf.byteLength,
    mimeType: normalizedMime,
    path: serverPath,
    attachmentId,
    contentSha256,
  };
}

/**
 * Upload an oversized UTF-8 text payload (>46KB) out-of-band via AWS Quick's official
 * 3-step AIDP attachment pipeline (`upload-attachment` -> `attachment-dlp-status` -> `files/upload/{threadId}`).
 */
export async function uploadOAuthTextAttachment(
  cred: OAuthCredential,
  threadId: string,
  filename: string,
  textContent: string,
  proxyUrl?: string,
  signal?: AbortSignal,
): Promise<QuickFileAttachment> {
  return uploadOAuthBinaryAttachment(
    cred,
    threadId,
    filename,
    Buffer.from(textContent, "utf8"),
    "text/plain",
    proxyUrl,
    signal,
  );
}

