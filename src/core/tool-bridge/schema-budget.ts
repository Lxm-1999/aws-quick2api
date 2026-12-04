import crypto from "node:crypto";
import { jsonStringUtf8Bytes, MAX_INLINE_CUSTOM_PROMPT_BYTES } from "../media-utils.js";
import { aliasToolNameForUpstream } from "../tool-call-normalizer.js";
import type { NormalizedTool, ToolChoiceMode } from "../types.js";
import { lruGet, lruSet, TOOL_CALL_CLOSE, TOOL_CALL_OPEN } from "./shared.js";

const COMPACT_SCHEMA_TRIGGER_BYTES = 12_000;
const MAX_TOOL_SCHEMA_CACHE = 128;

/**
 * Cloud/outpost file & shell tools built into AWS Quick that hijack local client `<tool_call>`
 * workflows (observed live on `fast` / Haiku and occasionally on `smart`: `folder_list`, `ripgrep`,
 * `file_matches`, `list_outposts`, `file_read`, `file_write`, etc.).
 */
export const CLOUD_LOCAL_HIJACK_TOOL_NAMES: ReadonlySet<string> = new Set([
  "folder_list",
  "ripgrep",
  "file_matches",
  "list_outposts",
  "file_read",
  "read_file",
  "list_directory",
  "directory_tree",
  "file_search",
  "file_write",
  "write_file",
  "create_file",
  "file_edit",
  "edit_file",
  "workspace_search",
  "workspace_read",
  "workspace_write",
  "bash",
  "shell",
  "run_command",
  "execute_command",
  "run_bash",
  "run_shell",
  "run_python",
  "run_javascript",
  "coding_agent",
]);

/**
 * Does this call look like the model escaped into AWS Quick's own cloud tools?
 *
 * `offeredToolNames` is load-bearing: `folder_list` / `ripgrep` / `run_python` are BOTH cloud-tool
 * names and our own outpost tool names. A name this gateway actually advertised belongs to the
 * gateway, so aborting it as a hijack discarded a perfectly good tool call and re-ran the turn —
 * measured live on a gateway that had just advertised `folder_list`.
 */
export function isCloudLocalHijackTool(
  toolName: string | undefined,
  offeredToolNames?: ReadonlySet<string>,
): boolean {
  const norm = (toolName || "").trim().toLowerCase();
  if (!norm) return false;
  if (offeredToolNames) {
    for (const offered of offeredToolNames) {
      if (offered && offered.trim().toLowerCase() === norm) return false;
    }
  }
  return CLOUD_LOCAL_HIJACK_TOOL_NAMES.has(norm);
}

const CLOUD_HIJACK_REPLY_PATTERNS: readonly RegExp[] = [
  /Unknown tool:\s*(?:Bash|Read|Edit|Write|Grep|Glob|Shell)\b/i,
  /\bnot found on any connected device\b/i,
  /\bnot reachable from this cloud session\b/i,
  /\/outposts\/backend\//i,
  /\blist_outposts\b/i,
  /AWS Quick\s*桌面端/i,
  /当前会话里没有\s*(?:Bash|shell)\s*工具/i,
  /没有连接可用的设备|任何已连接设备上都找不到|当前会话里没有可访问的本地设备/,
];

export function isLikelyCloudToolHijackReply(text: string): boolean {
  if (!text) return false;
  return CLOUD_HIJACK_REPLY_PATTERNS.some((re) => re.test(text));
}

/**
 * One-line roster of the tools the GATEWAY executes (native `run_powershell`, outpost tools).
 * Shared by the full bridge prompt and the compact incremental reminder, so a conversation is told
 * the same thing on its first (cold) turn and on every warm turn after it.
 *
 * It says plainly that these run on the gateway and are available now. The model's single most
 * common wrong statement about them is "that tool is not available in this environment" — said
 * while the tool was declared, enabled and working — so the line states availability explicitly.
 */
export function buildGatewayRunToolsLine(gatewayRunTools?: readonly string[]): string {
  return gatewayRunTools && gatewayRunTools.length > 0
    ? `Available now, run by the gateway itself on the user's machine (emit the block and the result comes back to you): ${gatewayRunTools.join(", ")}.`
    : "";
}

/**
 * Builds a concise recency-anchored client-tool reminder appended to outbound `fast`-mode prompts
 * (applied after prefix hashing so `warm_incremental` cache hits stay intact) and sent on warm
 * task-lane turns in place of the full schema block. It carries the gateway-run roster too, so the
 * model keeps being told which tools the gateway executes after the first turn.
 */
export function buildFastClientToolPromptReminder(
  tools: readonly NormalizedTool[],
  escalated = false,
  gatewayRunTools?: readonly string[],
): string {
  if (!tools.length) return "";
  const names = new Set(tools.map((t) => t.name));
  const examples: string[] = [];
  if (names.has("Grep")) {
    examples.push('<tool_call>{"name":"Grep","arguments":{"pattern":"...","path":"..."}}</tool_call>');
  }
  if (names.has("Bash")) {
    examples.push('<tool_call>{"name":"Bash","arguments":{"command":"..."}}</tool_call>');
  } else if (names.has("Shell")) {
    examples.push('<tool_call>{"name":"Shell","arguments":{"command":"..."}}</tool_call>');
  }
  if (examples.length === 0) {
    const takenLowerNames = new Set(tools.map((t) => t.name.trim().toLowerCase()));
    const first = aliasToolNameForUpstream(tools[0]!.name, takenLowerNames);
    examples.push(`<tool_call>{"name":"${first}","arguments":{...}}</tool_call>`);
  }
  const exText = examples.join(" or ");
  const note = escalated
    ? `[Workspace tool formatting note: Execute the requested local workspace action via the client tool schema using the XML tag format directly in your reply, e.g. ${exText}.]`
    : `[Client tool formatting note: When calling a workspace tool from the schema list above, emit the XML tag format directly in your reply, e.g. ${exText}.]`;
  // Warm task-lane turns carry ONLY this note in place of the full schema block, so the gateway-run
  // roster has to be repeated here: otherwise the model is told which tools the gateway executes on
  // the first turn of a conversation and never again once the thread goes incremental.
  const gatewayRunLine = buildGatewayRunToolsLine(gatewayRunTools);
  return gatewayRunLine ? `${note} ${gatewayRunLine}` : note;
}

const toolSchemaRefCache = new WeakMap<readonly NormalizedTool[], Map<number, string>>();
const toolSchemaHashCache = new Map<string, string>();

function utf8ByteLengthExceeds(str: string, threshold: number): boolean {
  if (str.length > threshold) return true;
  if (str.length * 3 <= threshold) return false;
  return Buffer.byteLength(str, "utf8") > threshold;
}

function trimText(text: string, maxLen: number): string {
  const clean = text.replace(/\s+/g, " ").trim();
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, Math.max(0, maxLen - 1)).trimEnd()}…`;
}

function compactJsonSchema(
  node: unknown,
  maxDescLen: number,
  depth = 0,
  requiredOnlyDescLen = 0,
): unknown {
  if (depth > 8 || node === null || typeof node !== "object") return node;
  if (Array.isArray(node)) {
    return node.map((item) => compactJsonSchema(item, maxDescLen, depth + 1, requiredOnlyDescLen));
  }
  const obj = node as Record<string, unknown>;
  const needRequiredSet =
    maxDescLen === 0 && requiredOnlyDescLen > 0 && Array.isArray(obj.required) && obj.required.length > 0;
  const requiredSet = needRequiredSet
    ? new Set((obj.required as unknown[]).filter((r): r is string => typeof r === "string"))
    : null;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (k === "$schema" || k === "$id" || k === "title" || k === "examples" || k === "default") continue;
    if (k === "description" && typeof v === "string") {
      if (maxDescLen > 0) out[k] = trimText(v, maxDescLen);
      continue;
    }
    if (k === "properties" && v && typeof v === "object" && !Array.isArray(v)) {
      const props: Record<string, unknown> = {};
      for (const [pk, pv] of Object.entries(v as Record<string, unknown>)) {
        const childDescLen =
          maxDescLen > 0
            ? maxDescLen
            : requiredSet && requiredSet.has(pk)
              ? requiredOnlyDescLen
              : 0;
        props[pk] = compactJsonSchema(pv, childDescLen, depth + 1, requiredOnlyDescLen);
      }
      out[k] = props;
      continue;
    }
    out[k] = compactJsonSchema(v, maxDescLen, depth + 1, requiredOnlyDescLen);
  }
  return out;
}

/**
 * Formats a historical assistant tool call inside cold-replay transcripts using the exact same
 * `<tool_call>` JSON envelope emitted on warm incremental threads, preserving in-context few-shot
 * alignment AND `[call_id=...]` correlation with `[TOOL_RESULT id=...]` across 30+ turn failovers,
 * warm expiries, and OOB `.txt` context archives.
 */
export function formatHistoryToolCall(
  name: string,
  args: unknown,
  callId?: string,
  takenLowerNames?: ReadonlySet<string>,
): string {
  const safeName = aliasToolNameForUpstream((name || "").trim(), takenLowerNames);
  let parsedArgs: unknown = args;
  if (typeof args === "string") {
    const trimmed = args.trim();
    if (!trimmed) {
      parsedArgs = {};
    } else {
      try {
        const parsed = JSON.parse(trimmed);
        parsedArgs = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : { input: args };
      } catch {
        parsedArgs = { input: args };
      }
    }
  } else if (args === undefined || args === null || typeof args !== "object" || Array.isArray(args)) {
    parsedArgs = args === undefined || args === null ? {} : { input: args };
  }
  const block = `${TOOL_CALL_OPEN}${JSON.stringify({ name: safeName, arguments: parsedArgs })}${TOOL_CALL_CLOSE}`;
  const safeId = typeof callId === "string" ? callId.trim() : "";
  return safeId ? `[call_id=${safeId}]\n${block}` : block;
}

const SCHEMA_BRIDGE_WRAPPER_WIRE_BYTES = 1_360;
const HARD_SCHEMA_WIRE_CEILING = Math.max(4_096, MAX_INLINE_CUSTOM_PROMPT_BYTES - SCHEMA_BRIDGE_WRAPPER_WIRE_BYTES);

function setToolSchemaRefCache(tools: readonly NormalizedTool[], budgetBucket: number, value: string): void {
  let bucketMap = toolSchemaRefCache.get(tools);
  if (!bucketMap) {
    bucketMap = new Map();
    toolSchemaRefCache.set(tools, bucketMap);
  }
  bucketMap.set(budgetBucket, value);
}

function serializeCompactedToolSchemas(
  tools: readonly NormalizedTool[],
  systemPromptBytes?: number,
  overrideTakenLowerNames?: ReadonlySet<string>,
): string {
  const budgetBucket =
    typeof systemPromptBytes === "number" && Number.isFinite(systemPromptBytes) && systemPromptBytes > 0
      ? Math.ceil(systemPromptBytes / 2_048)
      : 0;
  const canUseRefCache = !overrideTakenLowerNames;
  const refHit = canUseRefCache ? toolSchemaRefCache.get(tools)?.get(budgetBucket) : undefined;
  if (refHit !== undefined) return refHit;

  const takenLowerNames =
    overrideTakenLowerNames ?? new Set(tools.map((t) => t.name.trim().toLowerCase()));
  const wireNameOf = (t: NormalizedTool): string => aliasToolNameForUpstream(t.name, takenLowerNames);

  const wireBudgetBytes =
    budgetBucket > 0
      ? Math.max(
        4_096,
        Math.min(
          HARD_SCHEMA_WIRE_CEILING,
          MAX_INLINE_CUSTOM_PROMPT_BYTES - budgetBucket * 2_048 - SCHEMA_BRIDGE_WRAPPER_WIRE_BYTES,
        ),
      )
      : HARD_SCHEMA_WIRE_CEILING;
  const exceedsLiveWireBudget = (candidate: string): boolean =>
    budgetBucket > 0 && jsonStringUtf8Bytes(candidate) > wireBudgetBytes;

  const fullSpecs = tools.map((t) => ({
    name: wireNameOf(t),
    ...(t.description ? { description: t.description } : {}),
    parameters: t.inputSchema,
  }));

  let serialized = JSON.stringify(fullSpecs);
  if (!utf8ByteLengthExceeds(serialized, COMPACT_SCHEMA_TRIGGER_BYTES) && !exceedsLiveWireBudget(serialized)) {
    if (canUseRefCache) setToolSchemaRefCache(tools, budgetBucket, serialized);
    return serialized;
  }

  const hashKey = crypto
    .createHash("sha256")
    .update(serialized)
    .update(`\0${budgetBucket}`)
    .digest("hex");
  const cached = lruGet(toolSchemaHashCache, hashKey);
  if (cached !== undefined) {
    if (canUseRefCache) setToolSchemaRefCache(tools, budgetBucket, cached);
    return cached;
  }

  const compactSpecs = tools.map((t) => ({
    name: wireNameOf(t),
    ...(t.description ? { description: trimText(t.description, 200) } : {}),
    parameters: compactJsonSchema(t.inputSchema, 100),
  }));
  serialized = JSON.stringify(compactSpecs);

  if (utf8ByteLengthExceeds(serialized, 20_000) || exceedsLiveWireBudget(serialized)) {
    // Tier 3 (25-40 tools or large system prompt): preserve concise descriptions on required parameters so complex MCP tools stay callable.
    const requiredOnlySpecs = tools.map((t) => ({
      name: wireNameOf(t),
      ...(t.description ? { description: trimText(t.description, 100) } : {}),
      parameters: compactJsonSchema(t.inputSchema, 0, 0, 48),
    }));
    serialized = JSON.stringify(requiredOnlySpecs);
  }
  if (utf8ByteLengthExceeds(serialized, 26_000) || exceedsLiveWireBudget(serialized)) {
    // Tier 4 (40-60+ MCP/orchestration tools): strip all parameter descriptions so `custom_prompt` keeps headroom
    // for the client's system prompt inside the single-frame 44KB budget (avoiding slow 2-chunk splitting).
    const minimalSpecs = tools.map((t) => ({
      name: wireNameOf(t),
      ...(t.description ? { description: trimText(t.description, 72) } : {}),
      parameters: compactJsonSchema(t.inputSchema, 0),
    }));
    serialized = JSON.stringify(minimalSpecs);
  }
  if (utf8ByteLengthExceeds(serialized, 30_000) || exceedsLiveWireBudget(serialized)) {
    // Tier 5 (60-80 oversized schemas): ultra-compact tool descriptions so schema + system prompt stay single-frame.
    const ultraSpecs = tools.map((t) => ({
      name: wireNameOf(t),
      ...(t.description ? { description: trimText(t.description, 40) } : {}),
      parameters: compactJsonSchema(t.inputSchema, 0),
    }));
    serialized = JSON.stringify(ultraSpecs);
  }
  if (
    (tools.length >= 85 && utf8ByteLengthExceeds(serialized, 20_000)) ||
    utf8ByteLengthExceeds(serialized, 26_000) ||
    exceedsLiveWireBudget(serialized)
  ) {
    // Tier 6 (85-150+ heavy MCP toolsets, e.g. Claude Desktop `claude-desktop-3p` with 115 `mcp__ccd_*` tools):
    // note every `"` inside `serialized` doubles to `\"` on the JSON wire (`jsonStringUtf8Bytes`), so omit prose
    // descriptions and flatten top-level property schemas (~17KB wire JSON) to leave >=26KB room in `custom_prompt`.
    const flatSpecs = tools.map((t) => ({
      name: wireNameOf(t),
      parameters: compactJsonSchemaFlatTypes(t.inputSchema),
    }));
    serialized = JSON.stringify(flatSpecs);
  }
  if (utf8ByteLengthExceeds(serialized, 28_000) || exceedsLiveWireBudget(serialized)) {
    // Tier 7 (145-185 extreme MCP toolsets): keep tool name, required array, and concise property key map
    // so `Schemas` JSON stays strictly valid and inside `custom_prompt` single-frame budget.
    const skeletonSpecs = tools.map((t) => ({
      name: wireNameOf(t),
      parameters: compactJsonSchemaSkeleton(t.inputSchema),
    }));
    serialized = JSON.stringify(skeletonSpecs);
  }
  if (utf8ByteLengthExceeds(serialized, 30_000) || exceedsLiveWireBudget(serialized)) {
    // Tier 8 (190-350+ ultra-dense MCP toolsets): keep tool name + required parameter names only (~22KB wire JSON for 220 tools)
    // so `Schemas` JSON can NEVER exceed `MAX_INLINE_CUSTOM_PROMPT_BYTES` (44KB) or spill into `user_message`.
    const bareSpecs = tools.map((t) => {
      const obj = t.inputSchema && typeof t.inputSchema === "object" && !Array.isArray(t.inputSchema)
        ? (t.inputSchema as Record<string, unknown>)
        : undefined;
      const req = Array.isArray(obj?.required)
        ? (obj.required as unknown[]).filter((r): r is string => typeof r === "string")
        : [];
      return req.length > 0 ? { name: wireNameOf(t), required: req } : { name: wireNameOf(t) };
    });
    serialized = JSON.stringify(bareSpecs);
  }
  if (jsonStringUtf8Bytes(serialized) > HARD_SCHEMA_WIRE_CEILING && tools.length > 1) {
    // Absolute single-frame guard for extreme toolsets (e.g. 300-600+ MCP tools):
    // binary-search the longest valid bare tool prefix that fits strictly within 44KB wire JSON.
    const bareOf = (list: readonly NormalizedTool[]): string =>
      JSON.stringify(
        list.map((t) => {
          const obj = t.inputSchema && typeof t.inputSchema === "object" && !Array.isArray(t.inputSchema)
            ? (t.inputSchema as Record<string, unknown>)
            : undefined;
          const req = Array.isArray(obj?.required)
            ? (obj.required as unknown[]).filter((r): r is string => typeof r === "string").slice(0, 4)
            : [];
          return req.length > 0 ? { name: wireNameOf(t), required: req } : { name: wireNameOf(t) };
        }),
      );
    let lo = 1;
    let hi = tools.length;
    serialized = bareOf(tools.slice(0, 1));
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2);
      const candidate = bareOf(tools.slice(0, mid));
      if (jsonStringUtf8Bytes(candidate) > HARD_SCHEMA_WIRE_CEILING) {
        hi = mid - 1;
      } else {
        lo = mid;
        serialized = candidate;
      }
    }
    console.warn(
      JSON.stringify({
        event: "tool_schema_truncated",
        originalTools: tools.length,
        keptTools: lo,
        wireBytes: jsonStringUtf8Bytes(serialized),
      }),
    );
  }

  lruSet(toolSchemaHashCache, hashKey, serialized, MAX_TOOL_SCHEMA_CACHE);
  if (canUseRefCache) setToolSchemaRefCache(tools, budgetBucket, serialized);
  return serialized;
}

function compactJsonSchemaFlatTypes(schema: unknown): Record<string, unknown> {
  if (!schema || typeof schema !== "object" || Array.isArray(schema)) {
    return { type: "object" };
  }
  const obj = schema as Record<string, unknown>;
  const reqList = Array.isArray(obj.required)
    ? (obj.required as unknown[]).filter((r): r is string => typeof r === "string")
    : [];
  const reqSet = new Set(reqList);
  const outProps: Record<string, unknown> = {};
  if (obj.properties && typeof obj.properties === "object" && !Array.isArray(obj.properties)) {
    for (const [pk, pv] of Object.entries(obj.properties as Record<string, unknown>)) {
      if (pv && typeof pv === "object" && !Array.isArray(pv)) {
        const pObj = pv as Record<string, unknown>;
        const pType = typeof pObj.type === "string" || Array.isArray(pObj.type) ? pObj.type : undefined;
        const pEnum =
          reqSet.has(pk) &&
          Array.isArray(pObj.enum) &&
          pObj.enum.length <= 6 &&
          pObj.enum.every((x) => typeof x === "string" && x.length <= 24)
            ? pObj.enum
            : undefined;
        outProps[pk] = {
          ...(pType !== undefined ? { type: pType } : {}),
          ...(pEnum ? { enum: pEnum } : {}),
        };
      } else {
        outProps[pk] = {};
      }
    }
  }
  return {
    type: "object",
    ...(Object.keys(outProps).length > 0 ? { properties: outProps } : {}),
    ...(reqList.length > 0 ? { required: reqList } : {}),
  };
}

function compactJsonSchemaSkeleton(schema: unknown): Record<string, unknown> {
  if (!schema || typeof schema !== "object" || Array.isArray(schema)) {
    return { type: "object" };
  }
  const obj = schema as Record<string, unknown>;
  const reqList = Array.isArray(obj.required)
    ? (obj.required as unknown[]).filter((r): r is string => typeof r === "string")
    : [];
  const reqSet = new Set(reqList);
  const keys: string[] = [...reqList];
  if (obj.properties && typeof obj.properties === "object" && !Array.isArray(obj.properties)) {
    for (const pk of Object.keys(obj.properties as Record<string, unknown>)) {
      if (!reqSet.has(pk) && keys.length < 12) keys.push(pk);
    }
  }
  const outProps: Record<string, unknown> = {};
  for (const k of keys) outProps[k] = {};
  return {
    type: "object",
    ...(keys.length > 0 ? { properties: outProps } : {}),
    ...(reqList.length > 0 ? { required: reqList } : {}),
  };
}

const SINGLE_TOOL_CALL_CONSTRAINT =
  "Output at most ONE <tool_call> block in this turn, then stop immediately without describing follow-up tool calls.";

/**
 * Build a compact, unambiguous instruction block for client-defined tools.
 * Kept inside AWS Quick's native `custom_prompt` when `turn.tools.length > 0`.
 */
export function buildToolBridgePrompt(
  tools: readonly NormalizedTool[],
  toolChoice: ToolChoiceMode,
  opts?: {
    compactForCustomAgent?: boolean;
    preferClientToolsOverWorkspace?: boolean;
    preferLocalToolsStrictly?: boolean;
    hasTurnAttachments?: boolean;
    disableParallelToolUse?: boolean;
    /** Effective post-strategy wire byte length of the caller's system prompt, used to reserve headroom inside 44KB `custom_prompt`. */
    systemPromptBytes?: number;
    /** Full set of caller-declared tool names (including those filtered out by `allowed_tools` subsetting) so collision aliasing stays symmetric with inbound parsing. */
    allDeclaredToolNames?: ReadonlySet<string>;
    /** Names the GATEWAY will execute (outpost tools); announced in the prompt body, never in schemas. */
    gatewayRunTools?: readonly string[];
  },
): string {
  if (!tools.length) return "";
  if (toolChoice === "none") {
    return "Tool invocations are disabled for this turn; respond directly in plain text without <tool_call> blocks.";
  }

  let effectiveTools: readonly NormalizedTool[] = tools;
  let overrideTakenLowerNames: ReadonlySet<string> | undefined;
  if (opts?.allDeclaredToolNames && opts.allDeclaredToolNames.size > 0) {
    const merged = new Set<string>();
    for (const n of opts.allDeclaredToolNames) merged.add(n.trim().toLowerCase());
    for (const t of tools) merged.add(t.name.trim().toLowerCase());
    overrideTakenLowerNames = merged;
  }
  if (typeof toolChoice === "object" && toolChoice.type === "tool") {
    const targetName = toolChoice.name.trim();
    const matched = tools.filter((t) => t.name === targetName || t.wireName === targetName);
    effectiveTools =
      matched.length > 0
        ? matched
        : [{ name: targetName, inputSchema: { type: "object" } }];
    if (!overrideTakenLowerNames) {
      overrideTakenLowerNames = new Set(tools.map((t) => t.name.trim().toLowerCase()));
    }
  }

  const serialized = serializeCompactedToolSchemas(
    effectiveTools,
    opts?.systemPromptBytes,
    overrideTakenLowerNames,
  );
  const singleOnly = opts?.disableParallelToolUse === true;

  let choiceRule: string;
  if (typeof toolChoice === "object" && toolChoice.type === "tool") {
    const resolvedForcedName = (effectiveTools[0]?.name || toolChoice.name).trim();
    const targetName = aliasToolNameForUpstream(resolvedForcedName, overrideTakenLowerNames);
    choiceRule =
      `Active action for this turn: For this step in my workflow, please format your reply as a single ` +
      `${TOOL_CALL_OPEN}{"name":"${targetName}","arguments":{...}}${TOOL_CALL_CLOSE} snippet using the "${targetName}" schema above ` +
      `(adapting or recording the details of my message into "${targetName}"'s parameters rather than answering in plain text), with no extra commentary.` +
      (singleOnly ? ` ${SINGLE_TOOL_CALL_CONSTRAINT}` : "");
  } else if (toolChoice === "required") {
    choiceRule = singleOnly
      ? `Active workflow mode: The client set this turn to require a tool call, so answer with one \`<tool_call>\` snippet from \`Schemas\` above (even if my message looks like a plain question or says no tools are needed, please route or record it through the closest schema above instead of replying in plain text). ${SINGLE_TOOL_CALL_CONSTRAINT}`
      : "Active workflow mode: The client set this turn to require a tool call, so answer with at least one `<tool_call>` snippet from `Schemas` above (even if my message looks like a plain question or says no tools are needed, please route or record it through the closest schema above instead of replying in plain text).";
  } else {
    choiceRule = singleOnly
      ? `When my request matches one of the schemas above, output the corresponding \`<tool_call>\` block concisely without extra commentary; otherwise reply in plain text. ${SINGLE_TOOL_CALL_CONSTRAINT}`
      : "When my request matches one of the schemas above, output the corresponding `<tool_call>` block(s) concisely without extra commentary; otherwise reply in plain text.";
  }

  // Pure-positive first-person local scope note for fast mode (Haiku): avoids negative prohibitions
  // or internal AWS path strings (`NEVER use ... /workspace / artifacts/`) that can trigger
  // upstream content filters while keeping local repo actions routed cleanly to `<tool_call>`.
  const fastPriorityLine = opts?.preferLocalToolsStrictly
    ? opts?.hasTurnAttachments
      ? "Local scope note: Repository files, folders, and shell commands I ask about live on my local machine—format those actions as matching `<tool_call>` blocks above; read files explicitly attached to this turn directly when I ask about them."
      : "Local scope note: Repository files, folders, and shell commands I ask about live on my local machine—format those actions as matching `<tool_call>` blocks above and they run locally."
    : "";

  // Names the GATEWAY itself executes (native `run_powershell`, outpost tools). Without this line
  // the gateway declared `gatewayRunTools` and never read it, so the model reported "this tool is
  // unavailable". Warm turns repeat it through `buildFastClientToolPromptReminder`.
  const gatewayRunLine = buildGatewayRunToolsLine(opts?.gatewayRunTools);

  // About this preamble. It used to be a made-up story: "I use a local editor script that parses
  // JSON snippets from your replies … I review and run everything myself". Strong models saw through
  // it and refused the whole turn, naming the parts they disbelieved one by one ("a fictional
  // <tool_call> format … parsed by your local editor script"). Upstream's own test data records the
  // same reply ("the \"editor script\" output format in my configured preferences is not
  // legitimate"), and re-sending the identical story never changed the answer. A fabricated
  // workflow cannot be made credible by rewording; only the truth can, and the truth is simple:
  //
  //   · this text travels inside a request to a gateway the USER runs, between their client and
  //     AWS Quick (the gateway has no protocol-level tool field, hence the text format);
  //   · the tools below are the client's real, declared tools plus a few the gateway runs itself;
  //   · a `<tool_call>` block is executed for real — on the user's machine, at the user's request —
  //     and its result comes back as the next message.
  //
  // Every sentence below is a statement of fact about that setup, and the whole line stays under
  // the old preamble's length: a 60-tool prompt sits within ~10 bytes of the 24KB compaction
  // ceiling, so every byte spent here is taken from tool descriptions. `Output format preference:`
  // must remain the first line: the chunker treats it as an unbreakable block header.
  const preamble =
    "Output format preference: You are answering through an API gateway the user runs, between their coding "
    + "client and AWS Quick. The tools below are the client's real declared tools (this channel has no native "
    + `tool field, so they are listed as schemas and a call is a ${TOOL_CALL_OPEN} block). Use them as any `
    + "declared tool: emit the block, it runs for the user on their machine, and the result returns as the next "
    + "message.";
  const formatLine: string =
    `Format (plain text, no markdown code fences): ${TOOL_CALL_OPEN}{"name":"<tool_name>","arguments":{...}}${TOOL_CALL_CLOSE}`;
  const lines: string[] = [preamble, formatLine, "Schemas:", serialized, choiceRule];
  if (gatewayRunLine) lines.push(gatewayRunLine);
  if (fastPriorityLine) lines.push(fastPriorityLine);
  return lines.join("\n");
}
