/**
 * Amazon Bedrock Runtime `InvokeModel` / `InvokeModelWithResponseStream` for Anthropic models
 * (`POST /model/{modelId}/invoke` and `POST /model/{modelId}/invoke-with-response-stream`).
 *
 * This is the path `AnthropicBedrock` clients and Claude Code's Bedrock mode actually use, and it is a
 * different wire shape from Converse: the request body IS the Anthropic Messages body (plus Bedrock's
 * `anthropic_version` marker), the non-streaming response IS an Anthropic `message` object, and the
 * streaming response is a binary event stream whose every `chunk` event carries base64-encoded text of
 * an Anthropic SSE event (`event: content_block_delta\ndata: {...}\n\n`).
 *
 * The gateway therefore only has to (a) take the model from the URL path, (b) drop `anthropic_version`,
 * and (c) re-wrap the Anthropic stream it already produces. Tool calls, `tool_result`, thinking and stop
 * reasons need no translation at all — they are already in the client's native format.
 */
import { GatewayError, type GatewayStreamEvent, type ParsedProtocolTurn } from "../core/types.js";
import { anthropicMessagesAdapter } from "./anthropic.js";
import { isRecord, type ProtocolAdapter } from "./common.js";
import {
  encodeEventStreamFrame,
  formatConverseError,
  normalizeBedrockModelId,
} from "./converse.js";

type Rec = Record<string, unknown>;

export interface InvokeRouteMatch {
  /** Model ID with Bedrock decoration (region profile, vendor prefix, `-v1:0` suffix) removed. */
  modelId: string;
  rawModelId: string;
  stream: boolean;
}

/** `/model/{id}/invoke[-with-response-stream]`, with an optional `/v1` prefix and URL-encoded ids. */
export function matchInvokeRoute(route: string): InvokeRouteMatch | null {
  const parts = route.split("/");
  if (parts[1] === "v1") parts.splice(1, 1);
  if (parts.length !== 4 || parts[0] !== "" || parts[1] !== "model") return null;
  const action = parts[3];
  if (action !== "invoke" && action !== "invoke-with-response-stream") return null;
  let rawModelId: string;
  try {
    rawModelId = decodeURIComponent(parts[2] ?? "");
  } catch {
    return null;
  }
  const modelId = normalizeBedrockModelId(rawModelId);
  if (!modelId || modelId.length > 256) return null;
  return { modelId, rawModelId, stream: action === "invoke-with-response-stream" };
}

/**
 * InvokeModel body -> the Anthropic Messages body the shared parser expects.
 *
 * `model` comes from the path (Bedrock has no `model` field in the body), and `anthropic_version` is a
 * Bedrock-only marker that the Anthropic parser would otherwise reject as an unknown field — it is
 * validated loosely (any string) because clients pin their own dated version.
 */
export function invokeToAnthropicBody(body: unknown, match: InvokeRouteMatch): Rec {
  if (!isRecord(body)) {
    throw new GatewayError("Request body must be a JSON object.", 400, "invalid_request_error");
  }
  const out: Rec = { ...body, model: match.modelId };
  delete out.anthropic_version;
  // Anthropic-on-Bedrock requires `max_tokens`; when a client omits it the request must not be cut short,
  // so use the same generous default the Converse layer uses.
  if (out.max_tokens === undefined || out.max_tokens === null) out.max_tokens = 1_000_000;
  if (match.stream) out.stream = true;
  return out;
}

export function parseInvokeRequest(
  body: unknown,
  match: InvokeRouteMatch,
  headers: Record<string, string | string[] | undefined> = {},
  signal?: AbortSignal,
): ParsedProtocolTurn {
  const turn = anthropicMessagesAdapter.parse(invokeToAnthropicBody(body, match), headers, signal);
  turn.stream = match.stream;
  return turn;
}

/**
 * One `chunk` event of `InvokeModelWithResponseStream`: `chunk.bytes` is base64 of a bare Anthropic JSON
 * event — the `data:` payload only, with no `event:` line and no `data: ` prefix.
 *
 * Decoding path (verified against the installed `anthropic` 0.76.0 Bedrock client, not guessed):
 * `lib/bedrock/_stream_decoder.py` parses each event-stream frame with `EventStreamJSONParser`, calls
 * `chunk.get("bytes").decode()`, and wraps the result as `ServerSentEvent(data=..., event="completion")`.
 * `_streaming.py` then calls `sse.json()` on it — a plain `json.loads` of that string. Handing it
 * `event: message_start\ndata: {...}` therefore dies with `json.JSONDecodeError: Expecting value:
 * line 1 column 1`, which is exactly what this function used to send (measured: 6 chunks, every
 * decoded payload began `event: `).
 */
export function invokeChunkFrame(anthropicSseEvent: string): Buffer {
  const payload = anthropicEventJson(anthropicSseEvent);
  const encoded = Buffer.from(payload, "utf8").toString("base64");
  return encodeEventStreamFrame(
    [
      [":event-type", "chunk"],
      [":content-type", "application/json"],
      [":message-type", "event"],
    ],
    Buffer.from(JSON.stringify({ bytes: encoded }), "utf8"),
  );
}

/**
 * Extracts the JSON object from one Anthropic SSE event block: the first `data:` line's value.
 * A bare JSON string (no `event:`/`data:` framing) is returned unchanged, so the adapter also accepts
 * an already-unwrapped event. Falls back to the input when no `data:` line exists, which keeps a
 * malformed block visible to the client instead of silently sending an empty event.
 */
export function anthropicEventJson(anthropicSseEvent: string): string {
  const dataLines = anthropicSseEvent
    .split(/\r?\n/)
    .filter((line) => line.startsWith("data:"))
    .map((line) => line.slice("data:".length).trim());
  if (dataLines.length === 0) return anthropicSseEvent.trim();
  // A multi-line `data:` payload is joined with newlines per the SSE spec.
  return dataLines.join("\n");
}

/**
 * Per-request adapter for `/model/{modelId}/invoke[-with-response-stream]`.
 *
 * Frames travel through `pipeSseStream` as latin1 strings (one char per byte) and are written back as
 * bytes, exactly like the Converse adapter.
 */
export function createInvokeAdapter(match: InvokeRouteMatch): ProtocolAdapter {
  return {
    errorFormat: "converse",
    parse: (body, headers, signal) => parseInvokeRequest(body, match, headers, signal),
    async collectJson(events: AsyncIterable<GatewayStreamEvent>, turn: ParsedProtocolTurn) {
      // InvokeModel returns the Anthropic `message` object verbatim — no translation layer at all.
      return anthropicMessagesAdapter.collectJson(events, turn);
    },
    async *streamSse(events: AsyncIterable<GatewayStreamEvent>, turn: ParsedProtocolTurn) {
      for await (const chunk of anthropicMessagesAdapter.streamSse(events, turn)) {
        yield invokeChunkFrame(chunk).toString("latin1");
      }
    },
    formatSseErrorFrame: (err) => {
      // Bedrock reports a mid-stream failure as a modeled exception event, same as ConverseStream.
      const { body } = formatConverseError(err);
      const exceptionType =
        err.status === 400 || err.status === 422
          ? "validationException"
          : err.status === 429
            ? "throttlingException"
            : err.status === 503
              ? "serviceUnavailableException"
              : "internalServerException";
      return exceptionFrameForInvoke(exceptionType, body.message).toString("latin1");
    },
  };
}

function exceptionFrameForInvoke(exceptionType: string, message: string): Buffer {
  return encodeEventStreamFrame(
    [
      [":exception-type", exceptionType],
      [":content-type", "application/json"],
      [":message-type", "exception"],
    ],
    Buffer.from(JSON.stringify({ message }), "utf8"),
  );
}
