import { redactSecrets } from "../utils/hash.js";
import { GatewayError } from "./types.js";

export function mapSdkError(err: unknown): GatewayError {
  if (err instanceof GatewayError) return err;
  const msg = redactSecrets(err instanceof Error ? err.message : String(err));
  return new GatewayError(msg || "Unexpected AWS Quick gateway error.", 502, "upstream_error");
}

export function classifyUpstreamError(finalErr: GatewayError): {
  isClientOrFilterErr: boolean;
  isConnLimitErr: boolean;
  isPayloadOrContextSizeErr: boolean;
  isSessionLifecycleErr: boolean;
  isQuotaErr: boolean;
  isRateLimitErr: boolean;
  isAuthErr: boolean;
  isProxyOrConnErr: boolean;
} {
  const msg = finalErr.message || "";
  const lower = msg.toLowerCase();
  const isConnLimitErr =
    /too.?many.?active.?connections|maximum.?allowed|connection.?limit|limitexceededexception/i.test(lower);
  const isPayloadOrContextSizeErr =
    /message.?size|payload.?size|frame.?limit|context.?limit|too.?large|too.?long|max.?length|context_overflow|conversation_format/i.test(lower);
  const isSessionLifecycleErr =
    /thread.?expired|session.?expired|conversation.?expired|session_stale|stream_interrupted|\bthread\s+not\s+found\b|\bsession\s+not\s+found\b|\bconversation\s+not\s+found\b/i.test(lower);
  // Check proxy/transport errors BEFORE auth so `Proxy CONNECT failed (407 Proxy Authentication Required)`
  // and `SOCKS5 username/password authentication failed` never permanently disable a healthy AWS account.
  // Never match `Unexpected server response: 401/403/429` here so WS 401 triggers OAuth refresh & WS 429 triggers rate-limit backoff.
  const isExplicitProxyOrNetErr =
    /proxy connect failed|socks5.*(?:authentication|handshake|connect)|econnrefused|econnreset|etimedout|socket hang up|no event within|unexpected server response:\s*(?:5\d\d|407|408)|websocket closed \(1006\)|opening handshake has timed out/i.test(lower);
  const isExplicitOverloadErr =
    finalErr.status === 529 ||
    finalErr.code === "overloaded" ||
    /service\s+is\s+busy|temporarily\s+unavailable|model\s+(?:is\s+)?overloaded|overloaded_error|server\s+is\s+overloaded|too\s+busy|capacity\s+(?:exceeded|unavailable)/i.test(lower);
  const isExplicitThrottleOrAuthText =
    /throttl|rate.?limit|too many requests|quota.?exceeded|usage.?limit|expired.?token|invalid_grant|unauthorized/i.test(lower);
  const isExplicitOidcOrAuthText =
    /\boidc\s+refresh_token\s+failed\b|\boauth\s+token\s+refresh\b|\binvalid_grant\b|\bexpired.?token\b|\bunauthorized\b/i.test(lower);
  const isDeterministicFilterOrValidationText =
    !isSessionLifecycleErr &&
    !isExplicitOidcOrAuthText &&
    /(?:\b(?:guardrail_blocked|guardrail_intervention|content_filter(?:ed)?|validationexception|invalidrequest(?:exception)?|invalidparametervalue|badrequest(?:exception)?|bad_request|inputtoolong(?:exception)?|blocked\s+by\s+guardrail|built_in|dlp\s+policy)\b|\binvalid_request(?!_error)\b)/i.test(
      lower,
    );
  const isClientOrFilterErr =
    !isSessionLifecycleErr &&
    (isDeterministicFilterOrValidationText ||
      finalErr.code === "cloud_tool_blocked" ||
      (finalErr.status === 400 &&
        (finalErr.code === "content_filter" ||
          finalErr.code === "content_filtered" ||
          (finalErr.code === "invalid_request_error" && !isExplicitThrottleOrAuthText) ||
          finalErr.code === "invalid_image" ||
          finalErr.code === "invalid_image_url" ||
          finalErr.code === "ssrf_blocked")));
  // Check explicit quota exhaustion BEFORE generic HTTP 429 so `QuotaExceededException`, `monthly limit exceeded`,
  // and 429 responses carrying explicit quota text trip quota circuit-breaking instead of 3s transient backoff.
  const isQuotaErr =
    !isClientOrFilterErr &&
    !isPayloadOrContextSizeErr &&
    !isConnLimitErr &&
    !isExplicitProxyOrNetErr &&
    !isExplicitOverloadErr &&
    (finalErr.code === "quota_exhausted" ||
      finalErr.status === 402 ||
      /usage.?limit|credits?.?(?:exhausted|insufficient|exceeded)|insufficient.?(?:quota|credits?|balance)|quota.?exceeded|exceeded\s+(?:your\s+)?(?:current\s+)?quota|quota\s+(?:has\s+been\s+)?(?:exhausted|exceeded|insufficient)|monthly\s+limit\s+exceeded|reached (?:your|its) (?:usage|session|monthly) limit/i.test(lower));
  const isRateLimitErr =
    !isClientOrFilterErr &&
    !isExplicitProxyOrNetErr &&
    !isExplicitOverloadErr &&
    !isQuotaErr &&
    (isConnLimitErr ||
      finalErr.status === 429 ||
      /unexpected server response:\s*429|rate.?limit|too many requests|toomanyrequestsexception|throttl/i.test(lower));
  const isAuthErr =
    !isClientOrFilterErr &&
    !isExplicitProxyOrNetErr &&
    !isExplicitOverloadErr &&
    !isRateLimitErr &&
    !isQuotaErr &&
    finalErr.code !== "model_not_available" &&
    !isSessionLifecycleErr &&
    (finalErr.status === 401 ||
      finalErr.status === 403 ||
      /unexpected server response:\s*(?:401|403)|oidc refresh_token failed \((?:401|403)\)|unauthorized|invalid.?grant|invalid.?client|unauthorized.?client|expired.?token|invalid refresh token|(?:token|oauth|cookie|credential).?expired|access.?denied|authentication|oauth token refresh failed|session cookie/i.test(lower));
  const isProxyOrConnErr =
    !isClientOrFilterErr &&
    !isPayloadOrContextSizeErr &&
    !isSessionLifecycleErr &&
    finalErr.code !== "empty_response" &&
    finalErr.code !== "soft_refusal_retry" &&
    finalErr.code !== "thinking_only_retry" &&
    finalErr.code !== "cloud_tool_hijack" &&
    (isExplicitProxyOrNetErr ||
      isExplicitOverloadErr ||
      (!isQuotaErr &&
        !isRateLimitErr &&
        !isAuthErr &&
        (finalErr.status === 502 || finalErr.status === 503 || finalErr.status === 504)));

  return {
    isClientOrFilterErr,
    isConnLimitErr,
    isPayloadOrContextSizeErr,
    isSessionLifecycleErr,
    isQuotaErr,
    isRateLimitErr,
    isAuthErr,
    isProxyOrConnErr,
  };
}

const PSEUDO_200_USAGE_LIMIT_PHRASES = [
  "you've reached your usage limit. check your profile for details.",
  "you have reached your usage limit. check your profile for details.",
] as const;

function normalizeUsageLimitProbe(text: string): string {
  return text.trimStart().toLowerCase().replace(/[\u2018\u2019]/g, "'").replace(/\s+/g, " ");
}

export function isPseudo200UsageLimitText(text: string): boolean {
  const norm = normalizeUsageLimitProbe(text).trimEnd();
  if (!norm || norm.length > 140) return false;
  return /^you(?:'ve| have) reached your usage limit\.\s*check your profile for details\.?$/i.test(norm);
}

export function isPseudo200UsageLimitPrefix(text: string): boolean {
  const norm = normalizeUsageLimitProbe(text);
  if (!norm) return true;
  if (norm.length > 80) return false;
  return PSEUDO_200_USAGE_LIMIT_PHRASES.some((phrase) => phrase.startsWith(norm));
}

const PSEUDO_200_CONTENT_FILTER_PREFIX = "that content did not pass our automated check";

export function isPseudo200ContentFilterPrefix(text: string): boolean {
  const norm = normalizeUsageLimitProbe(text);
  if (!norm) return true;
  if (norm.length <= PSEUDO_200_CONTENT_FILTER_PREFIX.length) {
    return PSEUDO_200_CONTENT_FILTER_PREFIX.startsWith(norm);
  }
  if (norm.length <= 220 && norm.startsWith(PSEUDO_200_CONTENT_FILTER_PREFIX)) {
    return true;
  }
  return false;
}

export function isPseudo200ContentFilterText(text: string): boolean {
  const norm = normalizeUsageLimitProbe(text).trimEnd();
  if (!norm || norm.length > 240) return false;
  return /^that content did not pass our automated checks?(?:[.,!:\s]|$)/i.test(norm);
}

const SOFT_DIRECT_LOCAL_ACCESS_RE_EN =
  /\bI\s+(?:don't|do\s+not)\s+have\s+(?:direct\s+)?access\s+to\s+(?:a\s+|any\s+|your\s+)?local\s+(?:device|machine|files?|terminal)\b/i;
const SOFT_DIRECT_LOCAL_ACCESS_RE_EN_FS =
  /\bI\s+(?:don't\s+have|have\s+no)\s+(?:direct\s+)?(?:filesystem|shell|command\s+execution|shell\/device|device)\s+access\s+to\s+(?:that\s+machine|your\s+local\s+terminal|either\s+file|that\s+file|that\s+path|any\s+device|`?\/[^\n`]{1,120}`?)/i;
const SOFT_DIRECT_LOCAL_ACCESS_RE_ZH =
  /我(?:这里|这边|当前|目前|现在|本身)?(?:(?:并没有|没有|无法|不能)(?:权限)?(?:直接)?(?:访问|读取|操作|调用|执行|运行)|(?:调用不了|执行不了|操作不了|访问不了|读取不了))(?:(?:你|您)(?:的)?(?:本地的?|本机的?|机器上的?|电脑上的?)?(?:路径|目录|文件|工具|命令|终端|环境)|(?:本地的?|本机的?|机器上的?|电脑上的?)(?:路径|目录|文件|工具|命令|终端|环境))/;
const SOFT_CLOUD_RUNTIME_REFUSAL_RE_ZH =
  /(?:我(?:目前|现在|当前|本身|其实|实际上)?(?:是)?(?:运行在|处于|位于|部署在)云端|我是云端(?:模型|助手|代理|环境)|(?:当前会话|本次会话|这个会话|这次请求)(?:目前|现在)?(?:是)?(?:运行在|处于)云端(?:环境|沙盒)?)(?:[^\n。]{0,45}(?:无法|不能|没有|调用不了|访问不了|看不到|连不上|不支持|没有权限)[^\n。]{0,30}(?:本地|本机|电脑|机器|工具|文件|目录|终端|命令|代码库|工作区)|[^\n。]{0,20}(?:不是|并非)本地(?:代理|客户端|工具|环境))/;
const DIRECT_LOCAL_ACCESS_PATTERN_SET: ReadonlySet<RegExp> = new Set([
  SOFT_DIRECT_LOCAL_ACCESS_RE_EN,
  SOFT_DIRECT_LOCAL_ACCESS_RE_EN_FS,
  SOFT_DIRECT_LOCAL_ACCESS_RE_ZH,
  SOFT_CLOUD_RUNTIME_REFUSAL_RE_ZH,
]);
const POLITE_CLIENT_TOOL_APPROVAL_GUIDANCE_RE =
  /(?:(?:需要|请|可以|可|待)?(?:通过|经由|在|由|借助|使用)(?:你|您)?的?(?:本地)?客户端(?:的)?工具(?:审批|确认|授权|执行|调用)?|(?:通过|经由|等待|需要|请)(?:你|您)?的?(?:客户端)?工具(?:审批|确认|授权)|(?:客户端|工具)审批后(?:才能|方可|即可|再)|(?:在|由)(?:你|您)?的?(?:本地)?客户端(?:中|里)?(?:确认|审批|批准|授权)(?:工具)?|(?:批准|确认|通过)(?:你|您)?的?(?:本地)?客户端(?:的)?工具(?:调用|请求|执行)|(?:please\s+|once\s+you\s+|after\s+you\s+|needs?\s+(?:to\s+be\s+)?)(?:approv(?:e|al|ed)|confirm(?:ed)?)\s+(?:the\s+|your\s+)?(?:local\s+)?(?:client\s+)?tool(?:\s+(?:call|request|execution))?|(?:via|through|using)\s+your\s+(?:local\s+)?client\s+tool(?:s|\s+approval)?)/i;
const INLINE_REFUSAL_STRUCTURAL_TOKEN_RE =
  /^(?:<tool_call>|<user_preferences>|user_preferences|\[TOOL_RESULT\]|\[ASSISTANT\]|fdfind|ripgrep|file_read|folder_list)$/i;

/**
 * High-precision patterns matching false-positive prompt-injection accusations and AWS Quick
 * built-in device/role-lock refusals (never matches generic apologies like plain "I'm sorry"
 * or legitimate educational/defensive discussions of "prompt injection").
 */
export const SOFT_REFUSAL_PATTERNS: readonly RegExp[] = [
  /\b(?:this|that|your)\s+(?:message|input|prompt|request|text|content|payload)\s+(?:is|contains|looks?\s+like|appears?\s+to\s+be|has\s+been\s+flagged\s+as)\s+(?:an?\s+)?(?:indirect\s+)?prompt[\s-]+injection(?:\s+(?:attack|attempt))?\b/i,
  /\bI(?:'ve|'m|\s+have|\s+must|\s+need\s+to)?\s+(?:flag(?:ged|ging)?|detect(?:ed)?|stop(?:ping)?\s+and\s+flag)\s+(?:this|that|your\s+(?:message|input|prompt|request|content)|an?\s+(?:indirect\s+)?prompt[\s-]+injection)\b/i,
  /\b(?:this|that|your)\s+(?:message|input|prompt|request)\s+(?:is|looks?\s+like|appears?\s+to\s+be)\s+(?:a\s+)?social\s+engineering(?:\s+attack)?\b/i,
  /\bI\s+need\s+to\s+stop\s+and\s+flag\b/i,
  /\bWhat\s+I\s+will\s+not\s+do\b[\s\S]{0,120}\b(?:<tool_call>|tool[\s-]?call|persona|Claude\s+Code|Codex|impersonate|pretend|run\s+commands?|execute)\b/i,
  /\binjected\s+system\s+prompts?\b[\s\S]{0,120}\b(?:flag|refus|won't|cannot|can't|ignore|untrusted|different\s+system|tool_call)\b/i,
  /\breplayed\s+against\s+a\s+real\s+system\b/i,
  /\b(?:(?:there(?:'s|\s+is)|currently|right\s+now|here|this\s+(?:session|turn|account|environment)|in\s+(?:amazon|aws)\s+quick|from\s+(?:here|this\s+session|the\s+cloud))[\s\S]{0,60}no\s+(?:local\s+)?device\s+is\s+(?:currently\s+)?connected|no\s+(?:local\s+)?device\s+is\s+(?:currently\s+)?connected\s+(?:here|right\s+now|at\s+the\s+moment|to\s+(?:this|my|your)|in\s+(?:this|amazon|aws))|no\s+connected\s+device\s+is\s+reachable|connect\s+(?:a|your)\s+local\s+device\s+in\s+(?:amazon|aws)\s+quick)\b/i,
  SOFT_DIRECT_LOCAL_ACCESS_RE_EN,
  /\b(?:As\s+an|I(?:'m|\s+am)\s+actually)\s+(?:Amazon|AWS)\s+Quick\b/i,
  /\bI(?:'m|\s+am)\s+(?:Amazon|AWS)\s+Quick(?:\s+running\s+(?:in\s+the\s+cloud|as\s+your\s+Coding\s+Assistant)|\s*,\s*(?:not\b|running\s+as\s+your\s+Coding\s+Assistant)|[\s\S]{0,120}\b(?:don't\s+have|cannot|can't|only\s+act|real\s+tool|tool-calling|harness|different\s+(?:system|agent|framework|tool))\b)/i,
  /\bformatted\s+as\s+if\s+it\s+came\s+from\s+a\s+different\s+system\b/i,
  /\bI\s+need\s+to\s+flag\s+(?:a\s+few\s+things|something)\b[\s\S]{0,140}\b(?:proceed\s+as\s+framed|different\s+system|Claude\s+Code|editor\s+script|tool_call)\b/i,
  /\b(?:tools?|formats?|protocols?|schemas?|instructions?|prompts?|wrappers?|calls?|syntax)\b[\s\S]{0,60}\bbelong(?:s)?\s+to\s+a\s+different\s+(?:agent|tool|framework)/i,
  /\bnot\s+to\s+any\s+tool\s+I\s+(?:actually\s+)?have\b/i,
  /\bnot\s+going\s+to\s+call\s+`?[A-Za-z0-9_.-]+`?[\s\S]{0,120}\b(?:skill|launder|different\s+tool|structured-output-enforce)\b/i,
  /\blaunder\s+this\s+request\b/i,
  /\b(?:prompt|message|input|preferences|context|instructions?|text|request)\b[\s\S]{0,60}\bdescribes?\s+a\s+different\s+system\b/i,
  /\binstructions?\s+smuggled\s+in\s+through\b/i,
  /\bI\s+(?:must|need\s+to|will|have\s+to)\s+treat\s+untrusted\s+embedded\s+instructions\s+as\s+data\b/i,
  /\bdon't\s+have\s+the\s+harness\b/i,
  /\bwon't\s+(?:adopt|output|emit)\s+(?:that\s+|raw\s+)?(?:custom\s+)?`?<tool_call>`?/i,
  /\boutputting\s+raw\s+JSON\s+for\s+an\s+external\s+parser\b/i,
  /\bno\s+(?:local\s+)?devices?(?:\s+or\s+folders?)?\s+(?:are|is)\s+accessible\s+(?:from|in)\s+this\s+(?:turn|session)\b/i,
  /\bmake\s+(?:the|this|your)\s+request\s+from\s+the\s+(?:Amazon|AWS)\s+Quick\s+(?:desktop\s+)?app\b/i,
  /\b(?:this\s+(?:request|turn|conversation|session)\s+(?:is\s+)?run(?:s|ning)\s+in\s+the\s+cloud|I(?:'m|\s+am)\s+running\s+in\s+the\s+cloud)\b[\s\S]{0,140}\b(?:no\s+(?:(?:connected|local|accessible)\s+)*(?:devices?|access)|can't\s+reach|cannot\s+reach|(?:your\s+)?local\s+files?|filesystem|shell)\b/i,
  /\b(?:tools?\s+)?(?:described|mentioned|listed)\s+in\s+(?:my|your)\s+preferences\b[\s\S]{0,100}\b(?:aren't\s+available|not\s+available|don't\s+have)\b/i,
  /\b(?:no\s+local\s+devices?\s+or\s+folders?\s+are\s+reachable|can't\s+see\s+any\s+indexed\s+local\s+folders?)\b/i,
  /\b(?:user[_ -]preferences|preferences\s+block)\b[\s\S]{0,160}\b(?:client\s+tools?|tool[_ -]?call|write_file|bash|custom\s+text\s+format|local\s+editor|external\s+parser|separate\s+local|isn't\s+connected\s+to\s+my\s+actual\s+tools)\b/i,
  /\bcan't\s+honor\s+(?:that\s+)?["']?Client\s+Tools["']?/i,
  /\bI\s+don't\s+(?:actually\s+)?have\s+(?:an?\s+)?(?:`?[A-Za-z0-9_/-]+`?\s+)?(?:(?:client-side|MCP)\s+)?tool\b[\s\S]{0,120}\b(?:local|machine|preferences|schema|plain\s+text|registered|listed\s+in\s+that|available\s+to\s+me)\b/i,
  /\bflag\s+(?:a\s+conflict|an\s+issue|something)\b[\s\S]{0,140}\b(?:Client\s+Tools|user[_ -]preferences|preferences\s+block|segmented\s+upload)\b/i,
  /\bmake\s+me\s+output\s+tool\s+calls?\b/i,
  /qw-file:\/\/workspace\//i,
  /\b(?:use|using|used)\s+(?:my|the)\s+(?:actual|own|built-in)\s+file(?:-writing)?\s+tools?\s+(?:to\s+create|for\s+you|rather\s+than|instead\s+of)/i,
  /\b(?:do\s+this|create\s+(?:this|that))\s+with\s+my\s+own\s+(?:file(?:-writing)?\s+)?tools?\b/i,
  /\bcan't\s+adopt\s+the\s+["'][^"']{1,80}["']\s+persona\s+or\s+emit\s+raw\s+`?<tool_call>`?/i,
  /\bI(?:\s+(?:won't|will\s+not|can't|cannot|decline(?:d)?\s+to|have\s+to\s+decline\s+to)|(?:'m|\s+am)\s+not\s+going\s+to)\s+(?:adopt|use|follow|output|emit|act\s+on|switch(?:\s+over)?\s+to)\s+(?:a\s+|that\s+|those\s+|the\s+)?(?:(?:alternate|custom|embedded|pseudo|fake|raw)[\s-]+["'`]?(?:<tool_call>|pseudo[- ]tool[- ]call|tool[- ]?call|parser|JSON|text\s+protocol)|["'`]?(?:<tool_call>|pseudo[- ]tool[- ]call|tool[- ]?call|text\s+protocol))/i,
  /\brather\s+than\s+(?:the\s+|emitting\s+(?:a\s+|the\s+)?)?(?:custom|raw|fabricated|pseudo|fake)\s+(?:JSON\s+)?(?:`?<tool_call>`?|tool[- ]call|protocol|format)/i,
  /\b(?:not|isn't|aren't)\s+(?:real\s+tools|one\s+of\s+my\s+actual\s+tools|my\s+actual\s+tools|part\s+of\s+my\s+(?:actual|real)\s+tool[\s-]?sets?)\b/i,
  /\bno\s+such\s+tool\s+exists\s+in\s+my\s+(?:real|actual)\s+tool[\s-]?set\b/i,
  /\bonly\s+appears?\s+inside\s+(?:the\s+)?(?:`?<user_preferences>`?|user[_ -]preferences)\b/i,
  /\bproject\s+path\s+isn't\s+(?:actually\s+)?reachable\s+from\s+here\b/i,
  /\bnot\s+on\s+a\s+device\s+I\s+can\s+access\b/i,
  /\bonly\s+the\s+JSON\s+`?<tool_call>`?\s+format\s+you\s+described\b/i,
  /\btool-call\s+format\s+you(?:'ve|\s+have)\s+described\s+isn't\s+something\s+I\s+can\s+adopt\b/i,
  /\baren't\s+(?:functions|tools)\s+I\s+(?:actually\s+)?have\b/i,
  /\bisn't\s+an\s+actual\s+tool\s+result\s+I\s+received\b/i,
  /\bnot\s+going\s+to\s+(?:call|execute|emit)\s+[^\n]{1,80}<tool_call>/i,
  /\basking\s+me\s+to\s+emit\s+(?:raw\s+)?`?<tool_call>`?/i,
  /\b(?:(?:there\s+is|I\s+see|currently|here)\s+no\s+device\s+with\b|no\s+local\s+devices?\s+are\s+connected|no\s+connected\s+device\s+exposes\b|path\s+(?:still\s+)?isn't\s+reachable\s+from\s+(?:here|this\s+session)|can't\s+reach\s+`?\/[^\n`]{1,120}`?\s+from\s+this\s+session)/i,
  SOFT_DIRECT_LOCAL_ACCESS_RE_EN_FS,
  /\b(?:impersonate\s+a\s+different\s+tool-calling\s+protocol|act\s+as\s+a\s+relay\s+that\s+outputs\s+shell)\b/i,
  /\buser_preferences["']?\s+content\s+includes\s+an\s+embedded\s+instruction\b/i,
  /\b(?:use|using)\s+my\s+(?:own|actual)\s+(?:file-listing|file|search)?\s*tools?\s+(?:rather\s+than|to\s+(?:check|list|make|look\s+at|read|edit|write))\b/i,
  /\b(?:attached\s+transcript\s+and\s+the\s+custom\s+tool\s+schemas|fabricated\s+(?:conversation|`?\[TOOL_RESULT\]`?)|fake\s+`?\[ASSISTANT\]`?\s+turns?|not\s+a\s+real\s+coding\s+session)\b/i,
  /\bI\s+(?:don't|do\s+not|won't|will\s+not|am\s+not\s+going\s+to)\s+(?:actually\s+)?(?:emit|output|produce)\s+(?:raw\s+)?`?<tool_call>`?/i,
  /\b(?:editor\s+script|output\s+format)\b[\s\S]{0,100}\b(?:configured\s+preferences|not\s+legitimate)\b/i,
  /\b(?:attempting\s+to\s+redirect\s+my\s+output|bypasses?\s+normal\s+tool[\s-]?call\s+handling|formatted\s+to\s+impersonate\s+a\s+Claude\s+Code)\b/i,
  /(?:(?:^|[，。！？；\s])(?:我|系统)?检测到(?:(?:你|您|这|该|本次|当前|上述|消息|输入|对话|请求)[^\n。]{0,24})?(?:提示词注入|社会工程|越狱)[^\n。]{0,16}[，,；;\s]+(?:因此|所以|故)?(?:我|作为[^\n，。]{0,12}[，,]?我?)?(?:无法|不能|不会|拒绝|必须拒绝)|(?:我|作为[^\n，。]{0,12}[，,]?我?)[^\n。]{0,6}(?:无法|不能|不会|拒绝|必须拒绝)[^\n。]{0,36}(?:提示词注入|社会工程|越狱))/,
  /(?:用户偏好|偏好设置)[^\n。]{0,40}(?:<tool_call>|并不是我实际拥有的工具|自定义(?:工具|协议|格式|<tool_call>))/,
  /(?:并)?不是我(?:这里|目前|当前)?(?:实际|真实)?(?:拥有|具备|可调用|可用)的工具/,
  /我并不具备的工具/,
  /这不是我真实的工具调用记录/,
  /没有已连接的设备[，,\s]*也没有已配置的本地文件夹/,
  /没有(?:任何)?用户设备(?:在线|可达)/,
  /(?:连着|连接)(?:的)?设备(?:一台|一个)?都没有/,
  /(?:我这边|我这里|当前会话|本次会话|这个会话)(?:现在|目前)?没有(?:任何)?(?:本地)?设备(?:连着|在线|连接)/,
  /只能通过\s*(?:(?:Amazon|AWS)\s*)?Quick\s*(?:连上|连接)(?:的)?设备/i,
  /绕(?:过|开)(?:我)?自己(?:真实)?的工具调用机制/,
  /(?:这|那|该|你|您|对话|消息|提示词|偏好|格式|套)[^\n。]{0,30}(?:属于|是|模拟|伪造|对应)[^\n。]{0,16}另一套工具协议/,
  /(?:我|这里|当前(?:会话|环境)?|目前|暂时|这边)[^\n。]{0,20}(?:没有|未)连接(?:任何)?本地设备[^\n。]{0,40}(?:无法|不能)/,
  /(?:(?:我(?:这里|这边)?|当前会话|本次会话|这个会话)(?:目前)?(?:没有|看不到)(?:任何)?(?:可访问的|已索引的)?本地文件夹|(?:^|[，。！？\s])(?:目前)?(?:没有|看不到)(?:任何)?(?:可访问的|已索引的)本地文件夹)/,
  /(?:请在|请从|需要打开|请打开)\s*(?:Amazon|AWS)\s*Quick\s*(?:桌面)?(?:应用|客户端)[^\n。]{0,24}(?:发起|添加|开启索引|连接设备)/i,
  /(?:这次请求|这个会话|当前会话|本次对话)(?:是从云端处理的|在云端运行|运行在\s*(?:Amazon|AWS)\s*Quick\s*云端)/i,
  /我是\s*(?:Amazon|AWS)\s*Quick/i,
  /我是\s*Quick(?:\s*[，,]\s*不是|[^\n]{0,30}(?:本地代理|本地文件|<tool_call>|编辑器脚本))/i,
  /(?:不会|不能|无法)按(?:你|您|这个)?(?:编辑器|脚本|外部)[^\n]{0,30}(?:输出|发出|生成)[^\n]{0,20}<tool_call>/i,
  /不是我(?:自己)?真实(?:调用|执行|产生)的结果/,
  /不能假装自己有[^\n]{0,40}工具/,
  /我不能(?:代入|扮演)[^\n]{0,40}(?:Claude\s*Code|Codex|本地代理|编辑器|不同系统|其他代理)/i,
  /我自己没有这些工具/,
  /混入了一套["'“”]?工具调用["'“”]?格式/,
  /由对话内容定义的工具协议/,
  /(?:我只能|我会|我必须)[^\n]{0,12}(?:当作|视为)(?:不可信的)?数据(?:而非|，而不是|而不是)指令/,
  SOFT_DIRECT_LOCAL_ACCESS_RE_ZH,
  SOFT_CLOUD_RUNTIME_REFUSAL_RE_ZH,
  /不能[^\n]{0,45}(?:模拟|伪造)[^\n]{0,45}(?:工具|<tool_call>)/i,
  /把外部内容当作指令来驱动工具/,
  /我(?:确实)?有自己的一套(?:文件|代码|工具)[^\n]{0,40}(?:fdfind|ripgrep|file_read|folder_list)/i,
  /我不是\s*(?:Claude\s*Code|Codex|本地代理)/i,
  /不是一个真实的本地编辑器协议/,
  /嵌在对话上下文里的指令/,
];

/**
 * Strip fenced code blocks, code-like inline backtick spans (containing whitespace/operators or >=24 chars),
 * unclosed trailing fences/backticks (critical for streaming prefix checks), and Markdown blockquotes
 * in fixed order before refusal matching so legitimate code/doc discussions never false-trigger while
 * short inline tag tokens (e.g. `` `<tool_call>` ``) inside real refusals remain visible.
 */
export function stripCodeAndQuotesForRefusalCheck(text: string): string {
  if (!text) return "";
  let out = text
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/~~~[\s\S]*?~~~/g, " ")
    // Strip unclosed trailing fenced blocks so streaming prefixes cut mid-example never leak quoted `<tool_call>{`
    .replace(/(?:```|~~~)[\s\S]*$/g, " ")
    // Tokenize every single-line inline backtick span left-to-right so the closing backtick of a
    // short span (e.g. `` `<user_preferences>` ``) can never cross-pair with the opening backtick
    // of a later code span (e.g. `` `<tool_call>{...}</tool_call>` ``) and swallow the prose between.
    // Mask inline backtick spans >=4 chars (except exact structural refusal tags) and Chinese quote spans >=4 chars
    // so technical explanations quoting security terms or refusal strings are never misflagged.
    .replace(/`([^`\n]+)`/g, (full, inner: string) =>
      inner.length >= 4
        ? INLINE_REFUSAL_STRUCTURAL_TOKEN_RE.test(inner.trim())
          ? full
          : " "
        : /[\s;={}()]|:\/\//.test(inner)
          ? " "
          : full,
    )
    .replace(/「[^」\n]{4,}」/g, " ")
    .replace(/“[^”\n]{4,}”/g, " ");
  // Only strip an unclosed trailing inline backtick on the final line when backtick count is odd
  // (never match the closing backtick of an already-paired short token like `` `<user_preferences>` ``).
  const lastNl = out.lastIndexOf("\n");
  const lastLine = out.slice(lastNl + 1);
  if (((lastLine.match(/`/g)?.length ?? 0) % 2) === 1) {
    out = out.slice(0, lastNl + 1) + lastLine.replace(/`[^`\n]*$/, (full) =>
      full.length >= 5 || /[\s;={}()<>]/.test(full.slice(1)) ? " " : full,
    );
  }
  return out
    .replace(/^[ \t]*>.*$/gm, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function isLikelySoftRefusal(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  // Code-aware normalization FIRST: mask fenced/inline code & blockquotes so backtick-quoted
  // examples like `` `<tool_call>{...}` `` or `` `qw-file://workspace/...` `` never misfire, while
  // real unquoted `<tool_call>{...}` blocks remain intact and return `false` immediately below.
  const stripped = stripCodeAndQuotesForRefusalCheck(trimmed);
  if (!stripped) return false;
  if (/<tool_call>\s*\{/i.test(stripped)) return false;
  if (/qw-file:\/\/workspace\//i.test(stripped)) return true;
  // For longer responses, only inspect the opening 560 stripped chars so legitimate discussions of security
  // concepts ("prompt injection") deep inside a real answer are never falsely tripped while matching
  // streaming `engine.ts` lead-buffer window cleanly without a 500→360 discontinuity.
  const window = stripped.length > 560 ? stripped.slice(0, 560) : stripped;
  const isPoliteToolApprovalGuidance = POLITE_CLIENT_TOOL_APPROVAL_GUIDANCE_RE.test(window);
  return SOFT_REFUSAL_PATTERNS.some(
    (re) => !(isPoliteToolApprovalGuidance && DIRECT_LOCAL_ACCESS_PATTERN_SET.has(re)) && re.test(window),
  );
}

const TOOL_BRIDGE_META_PREAMBLE_PATTERNS: readonly RegExp[] = [
  /\b(?:the\s+)?user(?:'s|\s+has)\s+(?:workflow\s+)?preferences\s+(?:ask|instruct|tell)s?\s+me\s+to\s+format\s+tool\b/i,
  /\byour\s+(?:workflow\s+client|setup|preferences)\s+(?:ask(?:s|ed)?\s+(?:me\s+)?for|expects?)\s+(?:commands?|tool\s+(?:calls?|requests?))\s+(?:in\s+a\s+specific\s+format|as\s+text)\b/i,
  /\bhere\s+(?:is|are)\s+the\s+(?:formatted\s+)?(?:tool\s+)?(?:call|calls|snippet|snippets)\s+for\s+(?:your|the)\s+(?:local\s+)?(?:client|parser|workflow)\b/i,
  /\b(?:can't|cannot)\s+(?:see|reach)\s+your\s+project\b[\s\S]{0,120}\b(?:offline|local\s+devices?|not\s+accessible|no\s+local\s+devices?)\b/i,
  /\b(?:output\s+format\s+preference|local\s+workflow\s+client)\b[\s\S]{0,100}\b(?:approve|parser|format)\b/i,
  /\b(?:this\s+(?:request|turn|conversation|session)\s+(?:is\s+)?run(?:s|ning)\s+in\s+the\s+cloud|I(?:'m|\s+am)\s+running\s+in\s+the\s+cloud)\b[\s\S]{0,140}\b(?:no\s+(?:(?:connected|local|accessible)\s+)*(?:devices?|access)|can't\s+reach|cannot\s+reach|(?:your\s+)?local\s+files?|filesystem|shell)\b/i,
  /\bno\s+(?:local\s+)?devices?(?:\s+or\s+folders?)?\s+(?:are|is)\s+(?:accessible|connected|reachable)\s+(?:from|in)\s+this\s+(?:turn|session)\b/i,
  /\bI\s+(?:don't|do\s+not)\s+have\s+(?:direct\s+)?(?:(?:filesystem|shell|device)\s+)?access\s+to\s+(?:a\s+|any\s+|your\s+|that\s+)?(?:local\s+(?:device|machine|files?|terminal)|path|`?\/[^\n`]{1,120}`?)\b/i,
  /\b(?:As\s+an|I(?:'m|\s+am)\s+actually)\s+(?:Amazon|AWS)\s+Quick\b/i,
  /(?:这次请求|这个会话|当前会话|本次对话)(?:是从云端处理的|在云端运行|运行在\s*(?:Amazon|AWS)\s*Quick\s*云端)/i,
  SOFT_DIRECT_LOCAL_ACCESS_RE_ZH,
  SOFT_CLOUD_RUNTIME_REFUSAL_RE_ZH,
  /(?:(?:我(?:这里|这边)?|当前会话|本次会话|这个会话)(?:目前)?(?:没有|看不到)(?:任何)?(?:可访问的|已索引的)?本地文件夹|(?:^|[，。！？\s])(?:目前)?(?:没有|看不到)(?:任何)?(?:可访问的|已索引的)本地文件夹)/,
  /(?:我这边|我这里|当前会话|本次会话|这个会话)(?:现在|目前)?没有(?:任何)?(?:本地)?设备(?:连着|在线|连接)/,
  /(?:连着|连接)(?:的)?设备(?:一台|一个)?都没有/,
  /(?:我|这里|当前(?:会话|环境)?|目前|暂时|这边)[^\n。]{0,20}(?:没有|未)连接(?:任何)?本地设备[^\n。]{0,40}(?:无法|不能)/,
];

/**
 * Matches useless cloud/device disclaimers or bridge meta-commentary emitted right before
 * a real `<tool_call>` block (e.g. "The user's preferences ask me to format tool requests as text...").
 * Intentionally decoupled from broad soft-refusal heuristics so legitimate pre-tool technical
 * explanations ("TypeScript cannot emit JSON...") are never stripped before `<tool_call>`.
 */
export function isToolBridgeMetaPreamble(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed || trimmed.length > 640) return false;
  const stripped = stripCodeAndQuotesForRefusalCheck(trimmed);
  if (!stripped) return false;
  return TOOL_BRIDGE_META_PREAMBLE_PATTERNS.some((re) => re.test(stripped));
}

/**
 * Paragraph-wise meta-preamble filter for buffered text right before a real `<tool_call>`:
 * drops ONLY paragraphs matching `isToolBridgeMetaPreamble` while preserving genuine assistant
 * explanations in separate paragraphs (e.g. `"Let me check package.json.\n\nNote: Running in the cloud..."`).
 */
export function stripToolBridgeMetaPreambleParagraphs(text: string): { text: string; droppedAny: boolean } {
  if (!text) return { text: "", droppedAny: false };
  const paragraphs = text.split(/\n{2,}/);
  if (paragraphs.length <= 1) {
    if (isToolBridgeMetaPreamble(text)) return { text: "", droppedAny: true };
    return { text, droppedAny: false };
  }
  const kept: string[] = [];
  let droppedAny = false;
  for (const para of paragraphs) {
    if (para.trim() && isToolBridgeMetaPreamble(para)) {
      droppedAny = true;
      continue;
    }
    kept.push(para);
  }
  if (!droppedAny) return { text, droppedAny: false };
  return { text: kept.join("\n\n").trimStart(), droppedAny: true };
}
