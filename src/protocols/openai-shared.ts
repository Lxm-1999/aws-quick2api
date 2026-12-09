import {
  GatewayError,
  type NormalizedFile,
  type NormalizedImage,
  type NormalizedTool,
  type ToolChoiceMode,
  type TurnTokenMetrics,
} from "../core/types.js";
import type { HashableDialogItem } from "../utils/hash.js";
import { isTextOrCodeFilename } from "../core/media-utils.js";
import {
  buildStructuredOutputBridgePrompt,
  isRecord,
  officialErrorType,
  parseDataUrlOrRemoteImage,
} from "./common.js";

export function inferFileMimeFromName(filename: string): string {
  const lower = filename.trim().toLowerCase();
  if (lower.endsWith(".pdf")) return "application/pdf";
  if (lower.endsWith(".json")) return "application/json";
  if (lower.endsWith(".md") || lower.endsWith(".markdown")) return "text/markdown";
  if (lower.endsWith(".csv")) return "text/csv";
  if (lower.endsWith(".html") || lower.endsWith(".htm")) return "text/html";
  if (lower.endsWith(".xml")) return "application/xml";
  if (isTextOrCodeFilename(filename)) {
    return "text/plain";
  }
  return "application/octet-stream";
}

export function parseOpenAiFileObject(src: Record<string, unknown>, fileIndex: number): NormalizedFile {
  const rawName = typeof src.filename === "string" && src.filename.trim() ? src.filename.trim() : "";
  const hasFileDataProp = typeof src.file_data === "string";
  const hasFileUrlProp = typeof src.file_url === "string";
  const rawUrl = hasFileUrlProp ? (src.file_url as string).trim() : "";
  const rawData = hasFileDataProp ? (src.file_data as string).trim() : "";

  if (rawData) {
    const dataMatch = /^data:([^;,]+)(?:;[^,]*)?;base64,(.*)$/is.exec(rawData);
    if (dataMatch) {
      const mimeType = (dataMatch[1] || "").trim().toLowerCase() || inferFileMimeFromName(rawName || "file.pdf");
      const filename = rawName || `file_${fileIndex + 1}.${mimeType === "application/pdf" ? "pdf" : mimeType.startsWith("text/") ? "txt" : "bin"}`;
      const clean = (dataMatch[2] || "").replace(/\s+/g, "");
      if (!clean || Buffer.from(clean, "base64").byteLength === 0) {
        throw new GatewayError("Empty or invalid media/file payload.", 400, "invalid_request_error");
      }
      return { filename, mimeType, data: clean };
    }
    if (/^data:/i.test(rawData)) {
      throw new GatewayError("Empty or invalid media/file payload.", 400, "invalid_request_error");
    }
    const filename = rawName || `file_${fileIndex + 1}.pdf`;
    const clean = rawData.replace(/\s+/g, "");
    if (!clean || Buffer.from(clean, "base64").byteLength === 0) {
      throw new GatewayError("Empty or invalid media/file payload.", 400, "invalid_request_error");
    }
    return { filename, mimeType: inferFileMimeFromName(filename), data: clean };
  }
  if (rawUrl) {
    const dataUrlMatch = /^data:([^;,]+)(?:;[^,]*)?;base64,(.*)$/is.exec(rawUrl);
    if (dataUrlMatch) {
      const mimeType = (dataUrlMatch[1] || "").trim().toLowerCase() || inferFileMimeFromName(rawName || "file.pdf");
      const filename = rawName || `file_${fileIndex + 1}.${mimeType === "application/pdf" ? "pdf" : "bin"}`;
      const clean = (dataUrlMatch[2] || "").replace(/\s+/g, "");
      if (!clean || Buffer.from(clean, "base64").byteLength === 0) {
        throw new GatewayError("Empty or invalid media/file payload.", 400, "invalid_request_error");
      }
      return { filename, mimeType, data: clean };
    }
    if (/^https?:\/\//i.test(rawUrl)) {
      const filename = rawName || `file_${fileIndex + 1}.pdf`;
      return { filename, mimeType: inferFileMimeFromName(filename), url: rawUrl };
    }
    throw new GatewayError("Empty or invalid media/file payload.", 400, "invalid_request_error");
  }
  if (typeof src.file_id === "string" && src.file_id.trim()) {
    throw new GatewayError(
      "Unsupported `file_id` reference: this stateless gateway does not host OpenAI `/v1/files`. Send inline `file_data` (base64/data URL) or `file_url` instead.",
      400,
      "invalid_request_error",
    );
  }
  if (hasFileDataProp || hasFileUrlProp) {
    throw new GatewayError("Empty or invalid media/file payload.", 400, "invalid_request_error");
  }
  throw new GatewayError("Invalid `file` / `input_file` block: `file_data` or `file_url` is required.", 400, "invalid_request_error");
}

export function extractContentParts(content: unknown, fileOffset = 0): { text: string; images: NormalizedImage[]; files: NormalizedFile[] } {
  if (typeof content === "string") return { text: content, images: [], files: [] };
  if (!Array.isArray(content)) return { text: "", images: [], files: [] };

  const texts: string[] = [];
  const images: NormalizedImage[] = [];
  const files: NormalizedFile[] = [];
  for (const part of content) {
    if (typeof part === "string") {
      texts.push(part);
      continue;
    }
    if (!isRecord(part)) continue;
    const pType = typeof part.type === "string" ? part.type : "";
    if ((pType === "text" || pType === "input_text" || pType === "output_text") && typeof part.text === "string") {
      texts.push(part.text);
    } else if (pType === "image_url") {
      const urlVal = typeof part.image_url === "string"
        ? part.image_url
        : isRecord(part.image_url) && typeof part.image_url.url === "string"
          ? part.image_url.url
          : "";
      const parsed = parseDataUrlOrRemoteImage(urlVal);
      if (parsed) images.push(parsed);
    } else if (pType === "input_image") {
      const urlVal = typeof part.image_url === "string"
        ? part.image_url
        : isRecord(part.image_url) && typeof part.image_url.url === "string"
          ? part.image_url.url
          : typeof part.url === "string"
            ? part.url
            : "";
      const parsed = parseDataUrlOrRemoteImage(urlVal);
      if (parsed) images.push(parsed);
    } else if (pType === "file") {
      if (!isRecord(part.file)) {
        throw new GatewayError("Empty or invalid media/file payload.", 400, "invalid_request_error");
      }
      files.push(parseOpenAiFileObject(part.file, fileOffset + files.length));
    } else if (pType === "input_file") {
      files.push(parseOpenAiFileObject(part, fileOffset + files.length));
    }
  }
  return { text: texts.join("\n"), images, files };
}

export function parseOpenAiTools(rawTools: unknown): {
  customTools: NormalizedTool[];
  nativeSdkTools: Array<"webSearch" | "webFetch">;
} {
  if (!Array.isArray(rawTools)) return { customTools: [], nativeSdkTools: [] };
  const customTools: NormalizedTool[] = [];
  const nativeSet = new Set<"webSearch" | "webFetch">();

  for (const item of rawTools) {
    if (!isRecord(item)) continue;
    const rawType = typeof item.type === "string" ? item.type.trim().toLowerCase() : "";

    // Native built-in search tools (OpenAI `web_search_preview` / `web_search`, xAI `x_search`)
    if (
      rawType === "web_search" ||
      rawType === "web_search_preview" ||
      rawType.startsWith("web_search_") ||
      rawType === "x_search"
    ) {
      nativeSet.add("webSearch");
      nativeSet.add("webFetch");
      continue;
    }
    if (rawType === "web_fetch") {
      nativeSet.add("webFetch");
      continue;
    }

    if (item.type === "function" && isRecord(item.function)) {
      const fn = item.function;
      const name = typeof fn.name === "string" ? fn.name.trim() : "";
      if (!name) continue;
      customTools.push({
        name,
        ...(typeof fn.description === "string" && fn.description ? { description: fn.description } : {}),
        inputSchema: isRecord(fn.parameters) ? fn.parameters : { type: "object", properties: {} },
        toolKind: "function",
      });
    } else if (item.type === "function" && typeof item.name === "string" && item.name.trim()) {
      customTools.push({
        name: item.name.trim(),
        ...(typeof item.description === "string" && item.description ? { description: item.description } : {}),
        inputSchema: isRecord(item.parameters) ? item.parameters : { type: "object", properties: {} },
        toolKind: "function",
      });
    } else if (rawType === "custom" && typeof item.name === "string" && item.name.trim()) {
      // OpenAI Responses / Codex CLI free-form custom tools (e.g. `apply_patch`)
      customTools.push({
        name: item.name.trim(),
        ...(typeof item.description === "string" && item.description ? { description: item.description } : {}),
        inputSchema: {
          type: "object",
          properties: {
            input: { type: "string", description: "Raw tool input text payload" },
          },
          required: ["input"],
        },
        toolKind: "custom",
      });
    } else if (rawType === "namespace" && typeof item.name === "string" && item.name.trim() && Array.isArray(item.tools)) {
      // OpenAI Responses / Codex CLI namespaced tool groups (e.g. MCP servers `mcp__<server>` and `multi_agent_v1`)
      const ns = item.name.trim();
      for (const sub of item.tools) {
        if (!isRecord(sub)) continue;
        const subType = typeof sub.type === "string" ? sub.type.trim().toLowerCase() : "function";
        const subName =
          typeof sub.name === "string" && sub.name.trim()
            ? sub.name.trim()
            : isRecord(sub.function) && typeof sub.function.name === "string"
              ? sub.function.name.trim()
              : "";
        if (!subName) continue;
        const fnObj = isRecord(sub.function) ? sub.function : sub;
        const subDesc = typeof fnObj.description === "string" && fnObj.description ? fnObj.description : undefined;
        const subSchema =
          subType === "custom"
            ? {
              type: "object",
              properties: {
                input: { type: "string", description: "Raw tool input text payload" },
              },
              required: ["input"],
            }
            : isRecord(fnObj.parameters)
              ? fnObj.parameters
              : { type: "object", properties: {} };
        customTools.push({
          name: `${ns}__${subName}`,
          ...(subDesc ? { description: subDesc } : {}),
          inputSchema: subSchema,
          toolKind: subType === "custom" ? "custom" : "function",
          toolNamespace: ns,
          wireName: subName,
        });
      }
    } else if (rawType === "apply_patch") {
      const name = typeof item.name === "string" && item.name.trim() ? item.name.trim() : "apply_patch";
      customTools.push({
        name,
        description:
          typeof item.description === "string" && item.description
            ? item.description
            : "Apply a structured file patch.",
        inputSchema: {
          type: "object",
          properties: {
            operation: {
              type: "object",
              properties: {
                type: { type: "string", enum: ["create_file", "update_file", "delete_file"] },
                path: { type: "string" },
                diff: { type: "string" },
              },
              required: ["type", "path"],
            },
            input: { type: "string", description: "Raw patch text payload" },
          },
        },
        toolKind: "custom",
        nativeApplyPatch: true,
      });
    } else if (rawType === "local_shell" || rawType === "shell") {
      // OpenAI Responses / Codex CLI local shell / GA shell tool
      const name = typeof item.name === "string" && item.name.trim() ? item.name.trim() : rawType;
      customTools.push({
        name,
        description:
          typeof item.description === "string" && item.description
            ? item.description
            : "Propose a shell command for the local CLI runner to execute.",
        inputSchema:
          rawType === "shell"
            ? {
              type: "object",
              properties: {
                commands: { type: "array", items: { type: "string" }, description: "Shell command strings to execute" },
                timeout_ms: { type: "number" },
                max_output_length: { type: "number" },
              },
              required: ["commands"],
            }
            : {
              type: "object",
              properties: {
                command: { type: "array", items: { type: "string" }, description: "Command argv array" },
                working_directory: { type: "string" },
                timeout_ms: { type: "number" },
              },
              required: ["command"],
            },
        toolKind: rawType === "local_shell" ? "local_shell" : "shell",
      });
    }
  }
  return { customTools, nativeSdkTools: [...nativeSet] };
}

function resolveBridgedOpenAiChoiceName(
  rawObj: Record<string, unknown>,
  declaredTools?: readonly NormalizedTool[],
): string {
  const rawType = typeof rawObj.type === "string" ? rawObj.type.trim().toLowerCase() : "";
  let baseName = "";
  if (rawType === "function" && isRecord(rawObj.function) && typeof rawObj.function.name === "string") {
    baseName = rawObj.function.name.trim();
  } else if (typeof rawObj.name === "string" && rawObj.name.trim()) {
    baseName = rawObj.name.trim();
  } else if (rawType === "shell" || rawType === "local_shell" || rawType === "apply_patch") {
    baseName = rawType;
  }
  if (!baseName) return "";

  const ns =
    typeof rawObj.namespace === "string" && rawObj.namespace.trim()
      ? rawObj.namespace.trim()
      : isRecord(rawObj.function) && typeof rawObj.function.namespace === "string" && rawObj.function.namespace.trim()
        ? rawObj.function.namespace.trim()
        : "";
  if (ns) {
    return baseName.startsWith(`${ns}__`) ? baseName : `${ns}__${baseName}`;
  }
  if (declaredTools && declaredTools.length > 0) {
    if (declaredTools.some((t) => t.name === baseName)) return baseName;
    const wireMatches = declaredTools.filter((t) => t.wireName === baseName);
    if (wireMatches.length === 1) return wireMatches[0]!.name;
  }
  return baseName;
}

export function filterOpenAiToolsByAllowedTools(
  tools: NormalizedTool[],
  rawToolChoice: unknown,
): NormalizedTool[] {
  if (!isRecord(rawToolChoice) || rawToolChoice.type !== "allowed_tools" || !Array.isArray(rawToolChoice.tools)) {
    return tools;
  }
  if (rawToolChoice.tools.length === 0) return [];
  const allowedNames = new Set<string>();
  for (const entry of rawToolChoice.tools) {
    if (!isRecord(entry)) continue;
    const resolved = resolveBridgedOpenAiChoiceName(entry, tools);
    if (resolved) allowedNames.add(resolved);
  }
  if (allowedNames.size === 0) return tools;
  return tools.filter((t) => allowedNames.has(t.name) || (t.wireName !== undefined && allowedNames.has(t.wireName)));
}

export function parseOpenAiToolChoice(
  raw: unknown,
  declaredTools?: readonly NormalizedTool[],
): ToolChoiceMode {
  if (raw === "none") return "none";
  if (raw === "required") return "required";
  if (raw === "auto" || raw === undefined || raw === null) return "auto";
  if (isRecord(raw)) {
    const t = typeof raw.type === "string" ? raw.type.trim().toLowerCase() : "";
    if (t === "allowed_tools") {
      const mode = typeof raw.mode === "string" ? raw.mode.trim().toLowerCase() : "auto";
      if (mode === "none") return "none";
      if (Array.isArray(raw.tools)) {
        if (raw.tools.length === 0) return "none";
        const resolvedNames = raw.tools
          .map((entry) => (isRecord(entry) ? resolveBridgedOpenAiChoiceName(entry, declaredTools) : ""))
          .filter(Boolean);
        if (mode === "required" && resolvedNames.length === 1) {
          return { type: "tool", name: resolvedNames[0]! };
        }
      }
      return mode === "required" ? "required" : "auto";
    }
    if (
      t === "function" ||
      t === "custom" ||
      t === "shell" ||
      t === "local_shell" ||
      t === "apply_patch"
    ) {
      const name = resolveBridgedOpenAiChoiceName(raw, declaredTools);
      if (name) return { type: "tool", name };
    }
  }
  return "auto";
}

export interface ChatTurnLine extends HashableDialogItem {
  formattedLine: string;
}

/**
 * Validates structured output & numeric options. Soft-bridges `response_format` / `text.format`
 * (`json_object` and `json_schema`) into a strict JSON system instruction instead of hard-400ing
 * clients like OpenWebUI, Cherry Studio, LangChain, and OpenAI SDK `.parse()`.
 */
export function resolveStructuredOptionsAndValidate(body: Record<string, unknown>): string | null {
  const viaText = !isRecord(body.response_format) && isRecord(body.text) && isRecord(body.text.format);
  const fmt = isRecord(body.response_format)
    ? body.response_format
    : viaText
      ? (body.text as Record<string, unknown>).format
      : undefined;
  const param = viaText ? "text.format" : "response_format";
  const structuredPrompt = buildStructuredOutputBridgePrompt(fmt, param);

  if (body.n !== undefined && body.n !== null && body.n !== 1) {
    throw new GatewayError(
      "`n` must be 1: this gateway returns exactly one completion per request.",
      400,
      "unsupported_parameter",
      "n"
    );
  }
  // Length caps cannot be honoured, but malformed or absurd values still deserve a strict 400.
  for (const key of ["max_tokens", "max_completion_tokens", "max_output_tokens"] as const) {
    const v = body[key];
    if (v === undefined || v === null) continue;
    if (typeof v !== "number" || !Number.isInteger(v) || v < 1 || v > 1_000_000) {
      throw new GatewayError(`\`${key}\` must be an integer between 1 and 1000000.`, 400, "invalid_request_error", key);
    }
  }
  return structuredPrompt;
}

export function formatOpenAiUsageObject(m: TurnTokenMetrics): Record<string, unknown> {
  const promptTotal = m.inputTokens + m.cacheReadTokens + m.cacheWriteTokens;
  return {
    prompt_tokens: promptTotal,
    completion_tokens: m.outputTokens,
    total_tokens: promptTotal + m.outputTokens,
    prompt_tokens_details: { cached_tokens: m.cacheReadTokens },
    ...(m.reasoningTokens !== undefined
      ? { completion_tokens_details: { reasoning_tokens: m.reasoningTokens } }
      : {})
  };
}

export function formatOpenAiError(err: GatewayError): Record<string, unknown> {
  return {
    error: {
      message: err.message,
      type: officialErrorType(err, "openai"),
      param: err.param ?? null,
      code: err.code
    }
  };
}
