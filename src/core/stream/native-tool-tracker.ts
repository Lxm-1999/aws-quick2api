export const DEFAULT_NATIVE_TOOL_KEY = "__default__";

export interface ActiveNativeToolEntry {
  name: string;
  salvageCandidate: boolean;
}

export interface NativeToolArgumentsCandidate {
  entryKey: string | undefined;
  name: string;
  id: string | undefined;
  rawArgs: unknown;
}

export interface FinishedNativeTool {
  payloadToolId: string | undefined;
  finishedToolName: string | undefined;
  wasSalvageCandidate: boolean;
}

/**
 * Pure per-turn tracker for upstream native cloud tool lifecycles
 * (`tool_start` -> `tool_arguments` -> `tool_result` / `tool_error`),
 * supporting salvage matching and unclosed-tool detection at EOF.
 */
export class NativeToolTracker {
  private readonly activeTools = new Map<string, ActiveNativeToolEntry>();
  private lastActiveKey: string | undefined;

  registerStart(toolId: string | undefined, toolName: string | undefined, salvageCandidate: boolean): string {
    const toolKey = toolId ?? DEFAULT_NATIVE_TOOL_KEY;
    this.activeTools.set(toolKey, {
      name: toolName || "",
      salvageCandidate,
    });
    this.lastActiveKey = toolKey;
    return toolKey;
  }

  resolveArgumentsCandidate(payload: Record<string, unknown>): NativeToolArgumentsCandidate {
    const payloadToolId =
      typeof payload.tool_id === "string" && payload.tool_id.trim()
        ? payload.tool_id.trim()
        : undefined;
    const fallbackEntryKey =
      payloadToolId && this.activeTools.has(payloadToolId)
        ? payloadToolId
        : this.lastActiveKey && this.activeTools.has(this.lastActiveKey)
          ? this.lastActiveKey
          : this.activeTools.has(DEFAULT_NATIVE_TOOL_KEY)
            ? DEFAULT_NATIVE_TOOL_KEY
            : this.activeTools.keys().next().value;
    const matchedEntry = fallbackEntryKey ? this.activeTools.get(fallbackEntryKey) : undefined;
    const name =
      typeof payload.tool_name === "string" && payload.tool_name.trim()
        ? payload.tool_name
        : typeof payload.name === "string" && payload.name.trim()
          ? payload.name
          : matchedEntry?.name || "";
    const id =
      payloadToolId ??
      (fallbackEntryKey && fallbackEntryKey !== DEFAULT_NATIVE_TOOL_KEY ? fallbackEntryKey : undefined);
    const rawArgs =
      payload.arguments !== undefined
        ? payload.arguments
        : payload.input !== undefined
          ? payload.input
          : payload.parameters;
    return { entryKey: fallbackEntryKey, name, id, rawArgs };
  }

  markSalvaged(entryKey: string | undefined): void {
    if (!entryKey) return;
    const entry = this.activeTools.get(entryKey);
    if (entry) entry.salvageCandidate = false;
  }

  finishTool(payload: Record<string, unknown>): FinishedNativeTool {
    const payloadToolId =
      typeof payload.tool_id === "string" && payload.tool_id.trim()
        ? payload.tool_id.trim()
        : undefined;
    let resolvedKey: string | undefined;
    if (payloadToolId && this.activeTools.has(payloadToolId)) {
      resolvedKey = payloadToolId;
    } else if (!payloadToolId) {
      if (this.lastActiveKey && this.activeTools.has(this.lastActiveKey)) {
        resolvedKey = this.lastActiveKey;
      } else if (this.activeTools.has(DEFAULT_NATIVE_TOOL_KEY)) {
        resolvedKey = DEFAULT_NATIVE_TOOL_KEY;
      } else {
        resolvedKey = this.activeTools.keys().next().value;
      }
    } else if (this.activeTools.has(DEFAULT_NATIVE_TOOL_KEY)) {
      const defEntry = this.activeTools.get(DEFAULT_NATIVE_TOOL_KEY)!;
      const payloadName = typeof payload.tool_name === "string" ? payload.tool_name.trim() : "";
      if (!payloadName || defEntry.name === payloadName) {
        resolvedKey = DEFAULT_NATIVE_TOOL_KEY;
      }
    }
    const resolvedEntry = resolvedKey ? this.activeTools.get(resolvedKey) : undefined;
    if (resolvedKey) {
      this.activeTools.delete(resolvedKey);
      if (this.lastActiveKey === resolvedKey) {
        const remainingKeys = [...this.activeTools.keys()];
        this.lastActiveKey = remainingKeys.length > 0 ? remainingKeys[remainingKeys.length - 1] : undefined;
      }
    }
    const finishedToolName =
      typeof payload.tool_name === "string" && payload.tool_name.trim()
        ? payload.tool_name
        : resolvedEntry?.name || undefined;
    const wasSalvageCandidate = Boolean(resolvedEntry?.salvageCandidate);
    return { payloadToolId, finishedToolName, wasSalvageCandidate };
  }

  findUnclosedSalvageCandidate(): ActiveNativeToolEntry | undefined {
    for (const entry of this.activeTools.values()) {
      if (entry.salvageCandidate) {
        return entry;
      }
    }
    return undefined;
  }
}
