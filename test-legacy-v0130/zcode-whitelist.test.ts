import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { MinimalCompatStrategy, WhitelistDietStrategy } from "../src/core/system-prompt-strategies.js";

const pad = (s: string, n: number): string => (s + " ").repeat(n);

const ZCODE_PROMPT = [
  "# Harness\n" + pad("Text you output outside of tool use is displayed to the user as Github-flavored markdown in a terminal.", 12),
  "# Session-specific guidance\n" + pad("When the user types a slash command, invoke it via Skill.", 8),
  "# Memory\nYou have a persistent file-based memory at C:/__HOME__/x/.zcode/cli/memories/projects/p/memory/. Add a one-line pointer in MEMORY.md.\n" +
    pad("Each memory is one file holding one fact, with frontmatter.", 6),
  "# Context management\n" + pad("When the conversation grows long, some of the context is summarized.", 10),
  "# Finishing work\n" + pad("Ending your turn means your work stops there until asked to continue.", 14),
  "# Memory, notes and feedback\n" + pad("Save only what is applicable and durable.", 16),
  "# Project Rules\nAlways answer in Chinese. Never edit .env without asking.\n",
  "Primary working directory: C:/__HOME__/x/proj\nPlatform: win32",
  "Deferred tools are loaded via LocalToolSearch and invoked with DeferredToolCall.\n<available-deferred-tools>\nWebFetch\nWebSearch\n</available-deferred-tools>",
].join("\n\n");

const ctx = { sysText: ZCODE_PROMPT, rawSystemPrompt: ZCODE_PROMPT, hasTools: true };

describe("ZCode prompt under whitelist vs false", () => {
  it("whitelist drops ZCode's own boilerplate sections but keeps user rules, cwd and deferred-tool index", () => {
    const out = new WhitelistDietStrategy().transform(ctx);
    for (const gone of ["# Harness", "# Session-specific guidance", "# Context management", "# Finishing work", "# Memory, notes and feedback"]) {
      assert.ok(!out.sysText.includes(gone), `${gone} must be dropped`);
    }
    for (const kept of ["Always answer in Chinese", "Primary working directory", "LocalToolSearch", "DeferredToolCall", "# Memory\n"]) {
      assert.ok(out.sysText.includes(kept), `${kept} must be kept`);
    }
    assert.equal(out.compactionEvent?.reason, "whitelist_ide_diet");
    assert.ok(out.sysText.length < ZCODE_PROMPT.length * 0.6, "must shrink the prompt substantially");
  });

  it("false mode keeps the ZCode prompt verbatim", () => {
    assert.equal(new MinimalCompatStrategy().transform(ctx).sysText, ZCODE_PROMPT);
  });

  it("whitelist leaves a business prompt that reuses ZCode-style headings untouched", () => {
    const business = [
      "You are a customer-support assistant for an online store. Answer politely and concisely.",
      "# Finishing work\nWhen the ticket is resolved, thank the customer and close the conversation.",
      "Never discuss internal pricing. ".repeat(6),
    ].join("\n");
    const out = new WhitelistDietStrategy().transform({ sysText: business, rawSystemPrompt: business, hasTools: true });
    assert.ok(out.sysText.includes("# Finishing work"));
    assert.ok(out.sysText.includes("thank the customer"));
    assert.equal(out.compactionEvent, undefined);
  });
});
