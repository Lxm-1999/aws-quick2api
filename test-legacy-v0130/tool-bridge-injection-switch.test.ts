import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { loadConfigFromEnv, buildUpdatedPoolEnvContent } from "../src/core/config.js";

describe("TOOL_BRIDGE_INJECTION_ENABLED switch", () => {
  it("defaults to true so normal requests keep the tool bridge", () => {
    assert.equal(loadConfigFromEnv({}).toolBridgeInjectionEnabled, true);
  });

  it("parses explicit true/false", () => {
    assert.equal(
      loadConfigFromEnv({ TOOL_BRIDGE_INJECTION_ENABLED: "true" }).toolBridgeInjectionEnabled,
      true,
    );
    assert.equal(
      loadConfigFromEnv({ TOOL_BRIDGE_INJECTION_ENABLED: "false" }).toolBridgeInjectionEnabled,
      false,
    );
  });

  it("round-trips through persisted pool env content", () => {
    const content = buildUpdatedPoolEnvContent("", {
      activeKeys: [],
      disabledKeys: [],
      keyLabels: {},
      keyAutoDisabled: {},
      lbStrategy: "round-robin",
      autoDisableExhaustedKeys: true,
      toolBridgeInjectionEnabled: false,
    });
    assert.match(content, /TOOL_BRIDGE_INJECTION_ENABLED=false/);
  });
});
