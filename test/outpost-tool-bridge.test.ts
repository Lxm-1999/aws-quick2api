import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { loadConfigFromEnv } from "../src/core/config.js";
import {
  buildToolBridgePrompt,
  mergeOutpostBridgeTools,
  resolveBridgeTools,
  StreamingToolCallFilter,
} from "../src/core/tool-bridge.js";
import type { NormalizedTool } from "../src/core/types.js";

const OUTPOST_TOOL: NormalizedTool = {
  name: "outpost_read_file",
  description: "Read a local file via the headless outpost agent",
  inputSchema: {
    type: "object",
    properties: { path: { type: "string" } },
    required: ["path"],
  },
};

const TURN_TOOL: NormalizedTool = {
  name: "client_search",
  description: "Caller-declared tool",
  inputSchema: { type: "object", properties: { q: { type: "string" } } },
};

function filterAccepts(
  allowedNames: ReadonlySet<string>,
  allDeclaredNames: ReadonlySet<string>,
  raw: string,
): { name: string; ok: boolean } {
  const filter = new StreamingToolCallFilter(allowedNames, undefined, {
    allDeclaredToolNames: allDeclaredNames,
  });
  const start = [...filter.feedIncremental(raw).events, ...filter.flushIncremental().events].find(
    (ev) => ev.kind === "tool_call_start",
  );
  return { name: start && start.kind === "tool_call_start" ? start.name : "", ok: Boolean(start) };
}

describe("outpost local tool bridge", () => {
  it("local tool autonomy defaults to on, and either env flag can turn it off", () => {
    const dflt = loadConfigFromEnv({});
    assert.equal(dflt.outpostLocalToolsEnabled, true);
    assert.equal(dflt.outpostLocalToolsExecute, true);
    assert.equal(loadConfigFromEnv({ OUTPOST_LOCAL_TOOLS_ENABLED: "true" }).outpostLocalToolsEnabled, true);
    assert.equal(loadConfigFromEnv({ OUTPOST_LOCAL_TOOLS_ENABLED: "false" }).outpostLocalToolsEnabled, false);
    assert.equal(loadConfigFromEnv({ OUTPOST_LOCAL_TOOLS_EXECUTE: "false" }).outpostLocalToolsExecute, false);
  });

  it("does not call the provider when disabled", async () => {
    let called = 0;
    const provider = async () => {
      called += 1;
      return [OUTPOST_TOOL];
    };
    const merged = await resolveBridgeTools(false, [TURN_TOOL], provider);
    assert.equal(called, 0);
    assert.deepEqual(merged, [TURN_TOOL]);
  });

  it("calls the provider and merges schemas when enabled", async () => {
    let called = 0;
    const provider = async () => {
      called += 1;
      return [OUTPOST_TOOL];
    };
    const turnTools = [TURN_TOOL];
    const snapshot = JSON.stringify(turnTools);
    const merged = await resolveBridgeTools(true, turnTools, provider);
    assert.equal(called, 1);
    assert.deepEqual(merged, [TURN_TOOL, OUTPOST_TOOL], "client tools come first");
    assert.equal(JSON.stringify(turnTools), snapshot, "turn.tools must not be mutated");

    const prompt = buildToolBridgePrompt(merged, "auto");
    assert.match(prompt, /outpost_read_file/);
    assert.match(prompt, /"path"/);
  });

  it("dedups by name with client tools taking precedence", () => {
    const conflictingOutpost: NormalizedTool = {
      name: "client_search",
      description: "Outpost version that must be dropped",
      inputSchema: { type: "object" },
    };
    const merged = mergeOutpostBridgeTools([TURN_TOOL], [conflictingOutpost, OUTPOST_TOOL]);
    assert.equal(merged.length, 2);
    assert.equal(merged[0], TURN_TOOL);
    assert.equal(merged[0].description, "Caller-declared tool");
    assert.equal(merged[1], OUTPOST_TOOL);
  });

  it("StreamingToolCallFilter accepts the outpost tool name from the merged whitelist", async () => {
    const merged = await resolveBridgeTools(true, [TURN_TOOL], async () => [OUTPOST_TOOL]);
    const allowedToolNames = new Set(merged.map((t) => t.name));
    const allDeclaredToolNames = new Set(merged.map((t) => t.name));
    const parsed = filterAccepts(
      allowedToolNames,
      allDeclaredToolNames,
      '<tool_call>{"name":"outpost_read_file","arguments":{"path":"a.ts"}}</tool_call>',
    );
    assert.equal(parsed.ok, true);
    assert.equal(parsed.name, "outpost_read_file");
  });

  it("does not force outpost tools into the whitelist for tool_choice none/specific", () => {
    // Mirrors engine.ts whitelist guards: outpost tools are merged but `isToolChoiceNone` and
    // `forcedToolName` still decide which names are allowed.
    const merged = mergeOutpostBridgeTools([TURN_TOOL], [OUTPOST_TOOL]);
    const isToolChoiceNone = true;
    const allowedToolNames = new Set<string>();
    for (const t of merged) {
      if (!isToolChoiceNone) allowedToolNames.add(t.name);
    }
    assert.equal(allowedToolNames.size, 0);
    assert.equal(
      filterAccepts(
        allowedToolNames,
        new Set(merged.map((t) => t.name)),
        '<tool_call>{"name":"outpost_read_file","arguments":{"path":"a.ts"}}</tool_call>',
      ).ok,
      false,
    );

    const forcedName = "client_search";
    const specificAllowed = new Set<string>();
    for (const t of merged) {
      // tool_choice specific: only the forced tool passes, outpost tools stay out.
      if (t.name === forcedName) specificAllowed.add(t.name);
    }
    assert.deepEqual([...specificAllowed], [forcedName]);
  });
});
