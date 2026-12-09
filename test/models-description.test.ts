import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { AWS_QUICK_MODELS, formatOpenAiModelList } from "../src/services/model-catalog.js";

describe("/v1/models description field", () => {
  it("exposes the catalog description for every model that has one", () => {
    const list = formatOpenAiModelList(AWS_QUICK_MODELS);
    for (const m of AWS_QUICK_MODELS) {
      const entry = list.find((e) => e.id === m.id);
      assert.ok(entry, `${m.id} is listed`);
      if (m.description) assert.equal(entry.description, m.description, `${m.id} keeps its description`);
    }
  });

  it("claude-opus-5-5 explains bare name vs -high vs -max", () => {
    const list = formatOpenAiModelList(AWS_QUICK_MODELS);
    const opus = list.find((e) => e.id === "claude-opus-5-5");
    assert.ok(opus?.description, "alias entry carries a description");
    assert.match(opus.description, /Bare name/);
    assert.match(opus.description, /-high/);
    assert.match(opus.description, /-max/);
    assert.match(opus.description, /not measurably smarter/);
  });

  it("bare quick-balanced / quick-smart descriptions still say bare name means no thinking", () => {
    const list = formatOpenAiModelList(AWS_QUICK_MODELS);
    for (const id of ["quick-balanced", "quick-smart"]) {
      assert.match(list.find((e) => e.id === id)?.description ?? "", /Bare name = no thinking/);
    }
  });
});
