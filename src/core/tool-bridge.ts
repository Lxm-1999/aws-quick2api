// Thin barrel re-exporting all tool-bridge modules for backward compatibility.
export {
  compactOverflowingSystemPromptForCustomSlot,
  deepSanitizeClientSystemPrompt,
  extractCompactCustomSkillsFromRaw,
  normalizeSystemReminderTagsForUpstream,
  sanitizeClientSystemPromptForQuick,
  stripHighRiskClientHeaders,
  trimRedundantIdeBoilerplateWhenToolsActive,
} from "./tool-bridge/prompt-sanitize.js";

export { extractWhitelistClientSystemPrompt } from "./system-prompt-strategies.js";

export {
  aliasToolNameForUpstream,
  unaliasToolNameFromUpstream,
  UPSTREAM_COLLIDING_TOOL_NAME_RE,
} from "./tool-call-normalizer.js";

export {
  buildFastClientToolPromptReminder,
  buildGatewayRunToolsLine,
  buildToolBridgePrompt,
  CLOUD_LOCAL_HIJACK_TOOL_NAMES,
  formatHistoryToolCall,
  isCloudLocalHijackTool,
  isLikelyCloudToolHijackReply,
} from "./tool-bridge/schema-budget.js";

export { parseToolCallsFromText } from "./tool-bridge/json-repair.js";

// Local customization: outpost local-tool bridge helpers (client tools win on name conflicts).
export {
  GATEWAY_RUN_MARK,
  gatewayRunNames,
  mergeOutpostBridgeTools,
  outpostToolNames,
  resolveBridgeTools,
} from "./tool-bridge/outpost.js";

export {
  StreamingToolCallFilter,
  type StreamingToolCallEvent,
  type StreamingToolCallFilterOptions,
  type StreamingToolCallOrderedItem,
} from "./tool-bridge/stream-filter.js";
