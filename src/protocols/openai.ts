/**
 * Barrel re-export preserving the public OpenAI protocol API across split submodules:
 * - `./openai-shared.js`: content/file/tool/tool-choice/structured-output parsers & usage/error formatters
 * - `./openai-chat.js`: `/v1/chat/completions` parser & SSE/JSON adapter
 * - `./openai-responses.js`: `/v1/responses` parser, V4A `apply_patch_call` helper & SSE/JSON adapter
 */
export {
  formatOpenAiError,
  parseOpenAiToolChoice,
  parseOpenAiTools,
} from "./openai-shared.js";
export {
  openAiChatAdapter,
  parseChatCompletionsRequest,
} from "./openai-chat.js";
export {
  openAiResponsesAdapter,
  parseResponsesRequest,
} from "./openai-responses.js";
