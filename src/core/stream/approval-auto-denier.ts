import { GatewayError } from "../types.js";

export const MAX_APPROVAL_DENIALS_PER_TURN = 8;

export type ApprovalFrameResult =
  | { handled: false }
  | { handled: true; exceeded: true; kind: string; error: GatewayError }
  | { handled: true; exceeded: false; kind: string; outboundFrame: Record<string, unknown> | null };

/**
 * Pure per-turn state machine that auto-declines interactive cloud connector / tool approval /
 * skill auto-install / Graph consent prompts (emitted either top-level or wrapped inside
 * `evType === "status"`), enforcing a hard per-turn cap to prevent infinite approval loops.
 *
 * Without an immediate denial reply, upstream parks the turn waiting for UI approval and hangs
 * until the idle timeout fires.
 */
export class ApprovalAutoDenier {
  private readonly maxDenials: number;
  private denialsCount = 0;

  constructor(maxDenials = MAX_APPROVAL_DENIALS_PER_TURN) {
    this.maxDenials = maxDenials;
  }

  private consumeBudget(kind: string): GatewayError | null {
    this.denialsCount += 1;
    if (this.denialsCount > this.maxDenials) {
      return new GatewayError(
        `AWS Quick exceeded maximum interactive approval requests (${this.maxDenials}) in one turn (${kind}).`,
        502,
        "upstream_error",
      );
    }
    return null;
  }

  handleFrame(
    ev: Record<string, unknown>,
    evType: string,
    payload: Record<string, unknown>,
    fallbackSessionId: string,
  ): ApprovalFrameResult {
    const statusSubType = evType === "status" && typeof payload.type === "string" ? payload.type.toLowerCase() : "";

    if (evType === "permission_request" || statusSubType === "permission_request") {
      const budgetErr = this.consumeBudget("permission_request");
      if (budgetErr) return { handled: true, exceeded: true, kind: "permission_request", error: budgetErr };
      const pick = (...keys: string[]): string | undefined => {
        for (const k of keys) {
          const v = payload[k] ?? ev[k];
          if (typeof v === "string" && v) return v;
        }
        return undefined;
      };
      const connectorId = pick("connector_id", "connectorId");
      const actionId = pick("action_id", "actionId");
      const paramsHash = pick("params_hash", "paramsHash");
      const toolUseId = pick("call_tool_use_id", "callToolUseId", "tool_use_id", "toolUseId");
      const agentId = pick("agent_id", "agentId");
      const conversationId = pick("conversation_id", "conversationId");
      return {
        handled: true,
        exceeded: false,
        kind: "permission_request",
        outboundFrame: {
          type: "permission_denied",
          connectorId: connectorId ?? "",
          actionId: actionId ?? "",
          sessionId: fallbackSessionId,
          ...(paramsHash ? { paramsHash } : {}),
          ...(agentId ? { agentId } : {}),
          ...(conversationId ? { conversationId } : {}),
          ...(toolUseId ? { toolUseId } : {}),
        },
      };
    }

    if (evType === "approval_requested" || statusSubType === "approval_requested") {
      const budgetErr = this.consumeBudget("approval_requested");
      if (budgetErr) return { handled: true, exceeded: true, kind: "approval_requested", error: budgetErr };
      const approvalId = typeof payload.approval_id === "string" ? payload.approval_id : "";
      return {
        handled: true,
        exceeded: false,
        kind: "approval_requested",
        outboundFrame: approvalId
          ? {
              type: "approval_decision",
              payload: { approval_id: approvalId, decision: "denied", session_id: fallbackSessionId },
            }
          : null,
      };
    }

    if (evType === "auto_install_request" || statusSubType === "auto_install_request") {
      const budgetErr = this.consumeBudget("auto_install_request");
      if (budgetErr) return { handled: true, exceeded: true, kind: "auto_install_request", error: budgetErr };
      const resolvedDecision = typeof payload.decision === "string" ? payload.decision : "";
      const connectors = Array.isArray(payload.connectors) ? payload.connectors : [];
      const skills = Array.isArray(payload.skills) ? payload.skills : [];
      const requestId = typeof payload.request_id === "string" ? payload.request_id : "";
      const shouldSend =
        (!resolvedDecision || resolvedDecision === "pending") && (connectors.length > 0 || skills.length > 0);
      return {
        handled: true,
        exceeded: false,
        kind: "auto_install_request",
        outboundFrame: shouldSend
          ? {
              type: "auto_install_decision",
              payload: {
                request_id: requestId,
                session_id: (typeof payload.session_id === "string" && payload.session_id) || fallbackSessionId,
                agent_id: typeof payload.agent_id === "string" ? payload.agent_id : "",
                connectors,
                skills,
                unavailable_connectors:
                  typeof payload.unavailable_connectors === "number" ? payload.unavailable_connectors : 0,
                signature: typeof payload.signature === "string" ? payload.signature : "",
                approved: false,
              },
            }
          : null,
      };
    }

    if (evType === "graph_auth_request" || statusSubType === "graph_auth_request") {
      const budgetErr = this.consumeBudget("graph_auth_request");
      if (budgetErr) return { handled: true, exceeded: true, kind: "graph_auth_request", error: budgetErr };
      const requestId = typeof payload.request_id === "string" ? payload.request_id : "";
      const authUrl = typeof payload.auth_url === "string" ? payload.auth_url : "";
      return {
        handled: true,
        exceeded: false,
        kind: "graph_auth_request",
        outboundFrame:
          requestId && authUrl
            ? {
                type: "graph_auth_response",
                payload: {
                  request_id: requestId,
                  session_id: (typeof payload.session_id === "string" && payload.session_id) || fallbackSessionId,
                  error: "cancelled",
                },
              }
            : null,
      };
    }

    return { handled: false };
  }
}
