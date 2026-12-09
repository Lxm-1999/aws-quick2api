/**
 * Amazon Bedrock Runtime `Converse` / `ConverseStream` protocol layer
 * (`POST /model/{modelId}/converse` and `POST /model/{modelId}/converse-stream`).
 *
 * Requests are translated into the Anthropic Messages shape and run through the same pipeline as `/v1/messages`
 * (cloud-tool-hijack guards, truncated tool-call rejection, `max_tokens` / stop-sequence handling, usage), and the
 * result is translated back: `toolUse` / `toolResult` blocks, `stopReason`, `usage`, and for `converse-stream` the
 * binary `application/vnd.amazon.eventstream` framing that the AWS SDKs expect.
 */
import { GatewayError, type GatewayStreamEvent, type ParsedProtocolTurn } from "../core/types.js";
import { anthropicMessagesAdapter, parseAnthropicMessagesRequest } from "./anthropic.js";
import { isRecord, type ProtocolAdapter } from "./common.js";

type Rec = Record<string, unknown>;

/** `inferenceConfig.maxTokens` is optional in Converse; an absent value must not make the gateway cut the answer short. */
export const CONVERSE_DEFAULT_MAX_TOKENS = 1_000_000;

export interface ConverseRouteMatch {
  /** Model ID with Bedrock decoration (region profile, vendor prefix, `-v1:0` suffix) removed. */
  modelId: string;
  rawModelId: string;
  stream: boolean;
}

/**
 * Bedrock vendor prefixes (`anthropic.`, `amazon.`, `meta.`, …).
 *
 * Only a known vendor name is stripped. A blanket "strip up to the first dot" rule would corrupt IDs
 * that legitimately contain a dot (`claude-opus-4.6` -> `6`), and those dot forms are exactly what a
 * client may keep sending after the gateway has accepted them once.
 */
const BEDROCK_VENDOR_PREFIX_RE =
  /^(?:anthropic|amazon|meta|mistral|cohere|ai21|stability|deepseek|writer|nvidia|qwen|qwen3|luma|twelvelabs|moonshot|minimax|zhipu|google)\./i;

/** `us.anthropic.claude-sonnet-5-5-max-v1:0` / inference-profile ARN -> `claude-sonnet-5-5-max`. */
export function normalizeBedrockModelId(raw: string): string {
  let id = raw.trim();
  if (id.startsWith("arn:")) id = id.slice(id.lastIndexOf("/") + 1);
  id = id.replace(/^(?:us-gov|us|eu|apac|global|jp|au|ca)\./i, "");
  id = id.replace(BEDROCK_VENDOR_PREFIX_RE, "");
  id = id.replace(/-v\d+(?::\d+)?$/i, "");
  return id || raw.trim();
}

export function matchConverseRoute(route: string): ConverseRouteMatch | null {
  const parts = route.split("/");
  if (parts[1] === "v1") parts.splice(1, 1);
  if (parts.length !== 4 || parts[0] !== "" || parts[1] !== "model") return null;
  const action = parts[3];
  if (action !== "converse" && action !== "converse-stream") return null;
  let rawModelId: string;
  try {
    rawModelId = decodeURIComponent(parts[2] ?? "");
  } catch {
    return null;
  }
  const modelId = normalizeBedrockModelId(rawModelId);
  if (!modelId || modelId.length > 256) return null;
  return { modelId, rawModelId, stream: action === "converse-stream" };
}

// ---------------------------------------------------------------------------------------------
// Request: Converse -> Anthropic Messages
// ---------------------------------------------------------------------------------------------

function invalid(message: string, param?: string): never {
  throw new GatewayError(message, 400, "invalid_request_error", param);
}

const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);

const IMAGE_MIME: Record<string, string> = {
  png: "image/png",
  jpeg: "image/jpeg",
  jpg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
};

const DOCUMENT_MIME: Record<string, string> = {
  pdf: "application/pdf",
  csv: "text/csv",
  doc: "application/msword",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xls: "application/vnd.ms-excel",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  html: "text/html",
  txt: "text/plain",
  md: "text/markdown",
};

function sourceBytes(holder: Rec, path: string): string {
  const bytes = isRecord(holder.source) ? str(holder.source.bytes) : undefined;
  if (!bytes) invalid(`${path}.source.bytes (base64) is required; s3Location sources are not supported.`, path);
  return bytes;
}

function convertImage(image: Rec, path: string): Rec {
  const mime = IMAGE_MIME[(str(image.format) ?? "").toLowerCase()];
  if (!mime) invalid(`${path}.format must be one of png, jpeg, gif, webp.`, path);
  return { type: "image", source: { type: "base64", media_type: mime, data: sourceBytes(image, path) } };
}

function convertDocument(doc: Rec, path: string): Rec {
  const mime = DOCUMENT_MIME[(str(doc.format) ?? "").toLowerCase()];
  if (!mime) invalid(`${path}.format must be one of ${Object.keys(DOCUMENT_MIME).join(", ")}.`, path);
  return {
    type: "document",
    title: str(doc.name) ?? "document",
    source: { type: "base64", media_type: mime, data: sourceBytes(doc, path) },
  };
}

function convertToolResult(result: Rec, path: string): Rec {
  const id = str(result.toolUseId);
  if (!id) invalid(`${path}.toolUseId is required.`, path);
  const raw = result.content;
  if (!Array.isArray(raw)) invalid(`${path}.content must be an array.`, path);
  const content: Rec[] = [];
  raw.forEach((item: unknown, i: number) => {
    const p = `${path}.content[${i}]`;
    if (!isRecord(item)) invalid(`${p} must be an object.`, p);
    if (typeof item.text === "string") content.push({ type: "text", text: item.text });
    else if (item.json !== undefined) content.push({ type: "text", text: JSON.stringify(item.json) });
    else if (isRecord(item.image)) content.push(convertImage(item.image, `${p}.image`));
    else if (isRecord(item.document)) {
      content.push({
        type: "text",
        text: `[Document "${str(item.document.name) ?? "document"}" omitted: documents inside toolResult are not supported]`,
      });
    } else invalid(`${p} must contain one of text, json, image, document.`, p);
  });
  return {
    type: "tool_result",
    tool_use_id: id,
    content,
    ...(result.status === "error" ? { is_error: true } : {}),
  };
}

/** Returns `null` for blocks that carry no model-visible content (e.g. `cachePoint`). */
function convertBlock(block: unknown, path: string): Rec | null {
  if (!isRecord(block)) invalid(`${path} must be an object.`, path);
  if (typeof block.text === "string") return { type: "text", text: block.text };
  if (isRecord(block.image)) return convertImage(block.image, `${path}.image`);
  if (isRecord(block.document)) return convertDocument(block.document, `${path}.document`);
  if (isRecord(block.toolUse)) {
    const id = str(block.toolUse.toolUseId);
    const name = str(block.toolUse.name);
    if (!id || !name) invalid(`${path}.toolUse requires toolUseId and name.`, path);
    return { type: "tool_use", id, name, input: isRecord(block.toolUse.input) ? block.toolUse.input : {} };
  }
  if (isRecord(block.toolResult)) return convertToolResult(block.toolResult, `${path}.toolResult`);
  if (isRecord(block.reasoningContent)) {
    const reasoning = block.reasoningContent;
    if (isRecord(reasoning.reasoningText) && typeof reasoning.reasoningText.text === "string") {
      return {
        type: "thinking",
        thinking: reasoning.reasoningText.text,
        signature: str(reasoning.reasoningText.signature) ?? "",
      };
    }
    if (typeof reasoning.redactedContent === "string") {
      return { type: "redacted_thinking", data: reasoning.redactedContent };
    }
    invalid(`${path}.reasoningContent must contain reasoningText or redactedContent.`, path);
  }
  if (isRecord(block.guardContent)) {
    const guarded = isRecord(block.guardContent.text) ? str(block.guardContent.text.text) : undefined;
    return guarded ? { type: "text", text: guarded } : null;
  }
  if (block.cachePoint !== undefined) return null;
  invalid(
    `${path} has no supported member (text, image, document, toolUse, toolResult, reasoningContent).`,
    path,
  );
}

function convertMessages(raw: unknown): Rec[] {
  if (!Array.isArray(raw) || raw.length === 0) invalid("`messages` must be a non-empty array.", "messages");
  const out: Rec[] = [];
  for (let i = 0; i < raw.length; i++) {
    const message: unknown = raw[i];
    const path = `messages[${i}]`;
    if (!isRecord(message)) invalid(`${path} must be an object.`, path);
    const role = message.role;
    if (role !== "user" && role !== "assistant") invalid(`${path}.role must be "user" or "assistant".`, `${path}.role`);
    if (!Array.isArray(message.content) || message.content.length === 0) {
      invalid(`${path}.content must be a non-empty array.`, `${path}.content`);
    }
    const blocks: Rec[] = [];
    message.content.forEach((block: unknown, j: number) => {
      const converted = convertBlock(block, `${path}.content[${j}]`);
      if (converted) blocks.push(converted);
    });
    if (blocks.length === 0) invalid(`${path}.content has no model-visible blocks.`, `${path}.content`);
    out.push({ role, content: blocks });
  }
  return out;
}

function convertSystem(raw: unknown): Rec[] | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (!Array.isArray(raw)) invalid("`system` must be an array of content blocks.", "system");
  const out: Rec[] = [];
  raw.forEach((block: unknown, i: number) => {
    const path = `system[${i}]`;
    if (!isRecord(block)) invalid(`${path} must be an object.`, path);
    if (typeof block.text === "string") out.push({ type: "text", text: block.text });
    else if (isRecord(block.guardContent)) {
      const guarded = isRecord(block.guardContent.text) ? str(block.guardContent.text.text) : undefined;
      if (guarded) out.push({ type: "text", text: guarded });
    } else if (block.cachePoint === undefined) invalid(`${path} must contain text, guardContent or cachePoint.`, path);
  });
  return out.length > 0 ? out : undefined;
}

function convertToolConfig(raw: unknown): { tools?: Rec[]; tool_choice?: Rec } {
  if (raw === undefined || raw === null) return {};
  if (!isRecord(raw)) invalid("`toolConfig` must be an object.", "toolConfig");
  const tools: Rec[] = [];
  if (raw.tools !== undefined) {
    if (!Array.isArray(raw.tools)) invalid("`toolConfig.tools` must be an array.", "toolConfig.tools");
    raw.tools.forEach((entry: unknown, i: number) => {
      const path = `toolConfig.tools[${i}]`;
      if (!isRecord(entry)) invalid(`${path} must be an object.`, path);
      if (entry.cachePoint !== undefined) return;
      const spec = entry.toolSpec;
      const name = isRecord(spec) ? str(spec.name)?.trim() : undefined;
      if (!isRecord(spec) || !name) invalid(`${path}.toolSpec.name is required.`, path);
      const schema =
        isRecord(spec.inputSchema) && isRecord(spec.inputSchema.json)
          ? spec.inputSchema.json
          : { type: "object", properties: {} };
      tools.push({
        name,
        ...(typeof spec.description === "string" ? { description: spec.description } : {}),
        input_schema: schema,
      });
    });
  }
  let toolChoice: Rec | undefined;
  const choice = raw.toolChoice;
  if (choice !== undefined && choice !== null) {
    if (!isRecord(choice)) invalid("`toolConfig.toolChoice` must be an object.", "toolConfig.toolChoice");
    if (isRecord(choice.auto)) toolChoice = { type: "auto" };
    else if (isRecord(choice.any)) toolChoice = { type: "any" };
    else if (isRecord(choice.tool) && typeof choice.tool.name === "string") {
      toolChoice = { type: "tool", name: choice.tool.name };
    } else invalid("`toolConfig.toolChoice` must be one of auto, any, tool.", "toolConfig.toolChoice");
  }
  return {
    ...(tools.length > 0 ? { tools } : {}),
    ...(tools.length > 0 && toolChoice ? { tool_choice: toolChoice } : {}),
  };
}

export function converseToAnthropicBody(body: unknown, match: ConverseRouteMatch): Rec {
  if (!isRecord(body)) invalid("Request body must be a JSON object.");
  const inference = body.inferenceConfig;
  if (inference !== undefined && inference !== null && !isRecord(inference)) {
    invalid("`inferenceConfig` must be an object.", "inferenceConfig");
  }
  const inf: Rec = isRecord(inference) ? inference : {};

  let maxTokens = CONVERSE_DEFAULT_MAX_TOKENS;
  const rawMax = inf.maxTokens;
  if (rawMax !== undefined && rawMax !== null) {
    if (typeof rawMax !== "number" || !Number.isInteger(rawMax) || rawMax < 1 || rawMax > 1_000_000) {
      invalid("`inferenceConfig.maxTokens` must be an integer between 1 and 1000000.", "inferenceConfig.maxTokens");
    }
    maxTokens = rawMax;
  }

  const out: Rec = {
    model: match.modelId,
    max_tokens: maxTokens,
    messages: convertMessages(body.messages),
    stream: match.stream,
  };
  const system = convertSystem(body.system);
  if (system) out.system = system;
  if (typeof inf.temperature === "number") out.temperature = inf.temperature;
  if (typeof inf.topP === "number") out.top_p = inf.topP;
  if (Array.isArray(inf.stopSequences)) {
    const stops = inf.stopSequences.filter((s: unknown): s is string => typeof s === "string" && s.length > 0);
    if (stops.length > 0) out.stop_sequences = stops;
  }
  Object.assign(out, convertToolConfig(body.toolConfig));
  const extra = body.additionalModelRequestFields;
  if (isRecord(extra)) {
    if (isRecord(extra.thinking)) out.thinking = extra.thinking;
    if (isRecord(extra.output_config)) out.output_config = extra.output_config;
  }
  return out;
}

export function parseConverseRequest(
  body: unknown,
  match: ConverseRouteMatch,
  headers: Record<string, string | string[] | undefined> = {},
  signal?: AbortSignal,
): ParsedProtocolTurn {
  const turn = parseAnthropicMessagesRequest(converseToAnthropicBody(body, match), headers, signal);
  turn.stream = match.stream;
  return turn;
}

// ---------------------------------------------------------------------------------------------
// Response: Anthropic Messages -> Converse
// ---------------------------------------------------------------------------------------------

const STOP_REASONS: Record<string, string> = {
  end_turn: "end_turn",
  tool_use: "tool_use",
  max_tokens: "max_tokens",
  stop_sequence: "stop_sequence",
};

export function converseStopReason(anthropicStopReason: unknown): string {
  return typeof anthropicStopReason === "string" ? (STOP_REASONS[anthropicStopReason] ?? "end_turn") : "end_turn";
}

const count = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0);

export function converseUsage(anthropicUsage: unknown): Rec {
  const u: Rec = isRecord(anthropicUsage) ? anthropicUsage : {};
  const inputTokens = count(u.input_tokens);
  const outputTokens = count(u.output_tokens);
  const cacheReadInputTokens = count(u.cache_read_input_tokens);
  const cacheWriteInputTokens = count(u.cache_creation_input_tokens);
  return {
    inputTokens,
    outputTokens,
    totalTokens: inputTokens + outputTokens + cacheReadInputTokens + cacheWriteInputTokens,
    cacheReadInputTokens,
    cacheWriteInputTokens,
  };
}

export function anthropicMessageToConverse(message: Rec, latencyMs: number): Rec {
  const content: Rec[] = [];
  const blocks: unknown[] = Array.isArray(message.content) ? message.content : [];
  for (const block of blocks) {
    if (!isRecord(block)) continue;
    if (block.type === "text") {
      if (typeof block.text === "string" && block.text) content.push({ text: block.text });
    } else if (block.type === "thinking") {
      content.push({
        reasoningContent: {
          reasoningText: { text: str(block.thinking) ?? "", signature: str(block.signature) ?? "" },
        },
      });
    } else if (block.type === "tool_use") {
      content.push({
        toolUse: { toolUseId: block.id, name: block.name, input: isRecord(block.input) ? block.input : {} },
      });
    }
  }
  if (content.length === 0) content.push({ text: "" });
  return {
    output: { message: { role: "assistant", content } },
    stopReason: converseStopReason(message.stop_reason),
    usage: converseUsage(message.usage),
    metrics: { latencyMs },
  };
}

// ---------------------------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------------------------

/** Maps a gateway status onto the Bedrock Runtime exception vocabulary (`x-amzn-errortype`). */
export function converseErrorTypeFor(status: number): string {
  if (status === 400 || status === 405 || status === 413 || status === 415 || status === 422) return "ValidationException";
  if (status === 401 || status === 403) return "AccessDeniedException";
  if (status === 404) return "ResourceNotFoundException";
  if (status === 408 || status === 504) return "ModelTimeoutException";
  if (status === 429) return "ThrottlingException";
  if (status === 503) return "ServiceUnavailableException";
  return status >= 500 ? "InternalServerException" : "ValidationException";
}

export function formatConverseError(err: GatewayError): { type: string; body: { message: string } } {
  return { type: converseErrorTypeFor(err.status), body: { message: err.message } };
}

/** Exception names that are valid inside a `ConverseStream` response. */
function streamExceptionTypeFor(status: number): string {
  if (status === 400 || status === 422) return "validationException";
  if (status === 429) return "throttlingException";
  if (status === 503) return "serviceUnavailableException";
  return "internalServerException";
}

// ---------------------------------------------------------------------------------------------
// AWS binary event stream framing
// ---------------------------------------------------------------------------------------------

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

/** CRC-32 (IEEE 802.3), as used by the AWS event stream prelude and message checksums. */
export function crc32(data: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < data.length; i++) crc = CRC_TABLE[(crc ^ data[i]!) & 0xff]! ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function encodeStringHeader(name: string, value: string): Buffer {
  const n = Buffer.from(name, "utf8");
  const v = Buffer.from(value, "utf8");
  const out = Buffer.alloc(1 + n.length + 1 + 2 + v.length);
  let o = out.writeUInt8(n.length, 0);
  o += n.copy(out, o);
  o = out.writeUInt8(7, o); // header value type 7 = string
  o = out.writeUInt16BE(v.length, o);
  v.copy(out, o);
  return out;
}

/** `total length | headers length | prelude CRC | headers | payload | message CRC` (all big-endian). */
export function encodeEventStreamFrame(headers: ReadonlyArray<readonly [string, string]>, payload: Buffer): Buffer {
  const headerBytes = Buffer.concat(headers.map(([name, value]) => encodeStringHeader(name, value)));
  const total = 12 + headerBytes.length + payload.length + 4;
  const frame = Buffer.alloc(total);
  frame.writeUInt32BE(total, 0);
  frame.writeUInt32BE(headerBytes.length, 4);
  frame.writeUInt32BE(crc32(frame.subarray(0, 8)), 8);
  headerBytes.copy(frame, 12);
  payload.copy(frame, 12 + headerBytes.length);
  frame.writeUInt32BE(crc32(frame.subarray(0, total - 4)), total - 4);
  return frame;
}

function eventFrame(eventType: string, payload: Rec): Buffer {
  return encodeEventStreamFrame(
    [
      [":event-type", eventType],
      [":content-type", "application/json"],
      [":message-type", "event"],
    ],
    Buffer.from(JSON.stringify(payload), "utf8"),
  );
}

function exceptionFrame(err: GatewayError): Buffer {
  return encodeEventStreamFrame(
    [
      [":exception-type", streamExceptionTypeFor(err.status)],
      [":content-type", "application/json"],
      [":message-type", "exception"],
    ],
    Buffer.from(JSON.stringify({ message: err.message }), "utf8"),
  );
}

/**
 * A no-op event that only exists to keep the socket warm while the upstream is still silent.
 *
 * `ConverseStream` has no keepalive member, and the AWS SDKs give a stream a read timeout (botocore
 * 60s by default): an account failover, an out-of-band `.txt` upload or a long pre-text thinking pass
 * can exceed it, and the client then aborts a turn that is still alive. Unmodeled event types are
 * surfaced in the SDK's event union as `unknown` members rather than errors, so a private
 * `gatewayKeepalive` event is safe to interleave and is ignored by every client.
 */
export function keepAliveFrame(): Buffer {
  return encodeEventStreamFrame(
    [
      [":event-type", "gatewayKeepalive"],
      [":content-type", "application/json"],
      [":message-type", "event"],
    ],
    Buffer.from("{}", "utf8"),
  );
}

// ---------------------------------------------------------------------------------------------
// Streaming: Anthropic SSE (produced by the shared adapter) -> Converse event stream
// ---------------------------------------------------------------------------------------------

export class ConverseStreamTranslator {
  private readonly openTools = new Set<number>();
  private readonly toolsWithInput = new Set<number>();
  /** Block indexes already announced, so a repeated `content_block_start` never opens a block twice. */
  private readonly openBlocks = new Set<number>();
  private usage: unknown;
  private readonly startedAt = Date.now();

  push(chunk: string): Buffer[] {
    const out: Buffer[] = [];
    for (const block of chunk.split("\n\n")) {
      let event = "";
      let data = "";
      for (const line of block.split("\n")) {
        if (line.startsWith("event:")) event = line.slice(6).trim();
        else if (line.startsWith("data:")) data += line.slice(5).trim();
      }
      if (!data) continue;
      let payload: unknown;
      try {
        payload = JSON.parse(data);
      } catch {
        continue;
      }
      if (isRecord(payload)) this.translate(event || str(payload.type) || "", payload, out);
    }
    return out;
  }

  private translate(event: string, payload: Rec, out: Buffer[]): void {
    const index = typeof payload.index === "number" ? payload.index : 0;
    if (event === "message_start") {
      out.push(eventFrame("messageStart", { role: "assistant" }));
    } else if (event === "content_block_start") {
      const block = isRecord(payload.content_block) ? payload.content_block : {};
      // One `contentBlockStart` per index: a repeated start would make a client open a second block
      // on the same index and lose the deltas it already accumulated.
      if (this.openBlocks.has(index) || this.openTools.has(index)) return;
      this.openBlocks.add(index);
      if (block.type === "tool_use") {
        this.openTools.add(index);
        out.push(
          eventFrame("contentBlockStart", {
            contentBlockIndex: index,
            start: { toolUse: { toolUseId: block.id, name: block.name } },
          }),
        );
      } else {
        // Bedrock opens EVERY block with `contentBlockStart`; for text and reasoning blocks the
        // `start` member is simply empty (`ContentBlockStart` only models `toolUse`). Skipping it for
        // text would leave clients tracking a delta for a block index that never started, which is
        // exactly what the Anthropic-on-Bedrock SDK layers translate on.
        out.push(eventFrame("contentBlockStart", { contentBlockIndex: index, start: {} }));
      }
    } else if (event === "content_block_delta") {
      const delta = this.convertDelta(index, isRecord(payload.delta) ? payload.delta : {});
      if (delta) out.push(eventFrame("contentBlockDelta", { contentBlockIndex: index, delta }));
    } else if (event === "content_block_stop") {
      if (this.openTools.delete(index) && !this.toolsWithInput.has(index)) {
        // A tool call without arguments must still carry a parseable `input` payload.
        out.push(eventFrame("contentBlockDelta", { contentBlockIndex: index, delta: { toolUse: { input: "{}" } } }));
      }
      this.toolsWithInput.delete(index);
      this.openBlocks.delete(index);
      out.push(eventFrame("contentBlockStop", { contentBlockIndex: index }));
    } else if (event === "message_delta") {
      const delta = isRecord(payload.delta) ? payload.delta : {};
      this.usage = payload.usage;
      out.push(eventFrame("messageStop", { stopReason: converseStopReason(delta.stop_reason) }));
    } else if (event === "message_stop") {
      out.push(eventFrame("metadata", { usage: converseUsage(this.usage), metrics: { latencyMs: Date.now() - this.startedAt } }));
    } else if (event === "error") {
      const error = isRecord(payload.error) ? payload.error : {};
      out.push(exceptionFrame(new GatewayError(str(error.message) ?? "Upstream error.", 500, "upstream_error")));
    }
  }

  private convertDelta(index: number, delta: Rec): Rec | null {
    switch (delta.type) {
      case "text_delta":
        return typeof delta.text === "string" && delta.text ? { text: delta.text } : null;
      case "thinking_delta":
        return typeof delta.thinking === "string" && delta.thinking ? { reasoningContent: { text: delta.thinking } } : null;
      case "signature_delta":
        return typeof delta.signature === "string" && delta.signature
          ? { reasoningContent: { signature: delta.signature } }
          : null;
      case "input_json_delta":
        if (typeof delta.partial_json !== "string" || !delta.partial_json) return null;
        this.toolsWithInput.add(index);
        return { toolUse: { input: delta.partial_json } };
      default:
        return null;
    }
  }
}

/**
 * Builds the per-request adapter for `/model/{modelId}/converse[-stream]`.
 *
 * The shared `pipeSseStream` writer is string based, so binary event stream frames travel as latin1 strings
 * (one char per byte, lossless) and are converted back to bytes when written with `binary: true`.
 */
export function createConverseAdapter(match: ConverseRouteMatch): ProtocolAdapter {
  return {
    errorFormat: "converse",
    parse: (body, headers, signal) => parseConverseRequest(body, match, headers, signal),
    async collectJson(events: AsyncIterable<GatewayStreamEvent>, turn: ParsedProtocolTurn) {
      const startedAt = Date.now();
      const message = await anthropicMessagesAdapter.collectJson(events, turn);
      return anthropicMessageToConverse(message, Date.now() - startedAt);
    },
    async *streamSse(events: AsyncIterable<GatewayStreamEvent>, turn: ParsedProtocolTurn) {
      const translator = new ConverseStreamTranslator();
      for await (const chunk of anthropicMessagesAdapter.streamSse(events, turn)) {
        for (const frame of translator.push(chunk)) yield frame.toString("latin1");
      }
    },
    formatSseErrorFrame: (err) => exceptionFrame(err).toString("latin1"),
  };
}
