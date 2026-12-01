import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { defaultClientProfileRegistry } from "../src/core/client-profiles.js";

const filler = " - Text you output outside of tool use is displayed to the user as Github-flavored markdown in a terminal.\n".repeat(4);

describe("zcode client profile", () => {
  it("detects a real ZCode-style system prompt that has no `You are ZCode` line", () => {
    const prompt = [
      "# Harness",
      filler,
      "# Memory",
      "You have a persistent file-based memory at C:\\Users\\x\\.zcode\\cli\\memories\\projects\\p\\memory/.",
      "# Finishing work",
      "Ending your turn means your work stops there until asked to continue.",
    ].join("\n");
    assert.ok(prompt.length >= 240);
    assert.equal(defaultClientProfileRegistry.isForeignCodingIdePrompt(prompt), true);
  });

  it("detects a ZCode prompt via deferred-tool names plus a section header", () => {
    const prompt = [
      "# Context management",
      filler,
      "Deferred tools are loaded via LocalToolSearch and invoked with DeferredToolCall.",
    ].join("\n");
    assert.equal(defaultClientProfileRegistry.isForeignCodingIdePrompt(prompt), true);
  });

  it("does not classify a prompt that hits only one ZCode marker", () => {
    const prompt = [
      "You are a customer-support assistant for an online store. Answer politely and concisely.",
      "# Finishing work",
      "When the ticket is resolved, thank the customer and close the conversation.",
      "Never discuss internal pricing. ".repeat(6),
    ].join("\n");
    assert.ok(prompt.length >= 240);
    assert.equal(defaultClientProfileRegistry.isForeignCodingIdePrompt(prompt), false);
  });

  it("does not classify a business prompt that merely mentions ZCode", () => {
    const prompt =
      "You are a support bot for Acme. Unlike ZCode, you only answer billing questions and never write code. ".repeat(4);
    assert.ok(prompt.length >= 240);
    assert.equal(defaultClientProfileRegistry.isForeignCodingIdePrompt(prompt), false);
  });

  it("still detects the explicit persona line", () => {
    assert.equal(
      defaultClientProfileRegistry.isForeignCodingIdePrompt("You are ZCode, an AI coding assistant.\n" + filler),
      true,
    );
  });
});
