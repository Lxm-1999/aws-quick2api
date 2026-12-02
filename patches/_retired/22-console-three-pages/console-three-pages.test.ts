import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { renderDashboardHtml } from "../src/web/dashboard-ui.js";

describe("console three feature pages", () => {
  it("exposes Quick Local Memory, Error Fallback Model and Local Tool Autonomy navigation and panels", () => {
    const html = renderDashboardHtml("/dashboard", "three-pages-nonce");

    for (const tab of ["memory", "auxmodel", "localtools"]) {
      assert.ok(html.includes(`data-tab="${tab}"`), `missing nav: ${tab}`);
      assert.ok(html.includes(`id="pane-${tab}"`), `missing pane: ${tab}`);
    }

    assert.ok(html.includes("Quick 本地记忆库"));
    assert.ok(html.includes("错误兜底模型"));
    assert.ok(html.includes("本地工具自主"));

    // The three feature entries live in one group, ordered memory → fallback → local tools.
    const navStart = html.indexOf('id="navGroupLbl"');
    assert.ok(navStart > 0, "missing nav group label");
    const navSlice = html.slice(navStart, html.indexOf("</nav>", navStart));
    const order = ["memory", "auxmodel", "localtools"].map((tab) => navSlice.indexOf(`data-tab="${tab}"`));
    assert.deepEqual(order.slice().sort((a, b) => a - b), order, "nav order must be memory, auxmodel, localtools");

    // Local Tool Autonomy: tool discovery/test + outbound tool settings + project roots.
    for (const id of [
      "outpostRefreshBtn", "outpostToolsBody", "outpostInvokeBtn", "outpostResult",
      "cfgOutpostToolsEnabled", "cfgOutpostExecuteEnabled",
      "cfgWorkspaceSyncEnabled", "cfgWorkspaceSyncRoots",
    ]) {
      assert.ok(html.includes(`id="${id}"`), `missing local tool control: ${id}`);
    }

    // Quick Local Memory: scope/project inputs + fact table.
    for (const id of [
      "memRefreshBtn", "memStats", "memScopeInput", "memProjectLabelInput",
      "memProjectRootInput", "memFactInput", "memAddBtn", "memFactsBody",
    ]) {
      assert.ok(html.includes(`id="${id}"`), `missing memory control: ${id}`);
    }

    // Error Fallback Model: four compact rows, manual save, single test button.
    for (const id of [
      "cfgAuxSmartEnabled", "cfgAuxModelBaseUrl", "cfgAuxModelApiKey", "cfgAuxModelProtocol",
      "cfgAuxModelId", "cfgAuxContextWindow", "cfgAuxMaxOutputTokens", "cfgAuxModelEffort",
      "auxReasoningLevels",
      "cfgAuxInputText", "cfgAuxInputImage", "cfgAuxInputVideo", "cfgAuxInputAudio", "cfgAuxInputPdf",
      "cfgAuxCapStructured", "cfgAuxCapSearch", "cfgAuxCapSystemMsg",
      "cfgAuxModelTrigger", "cfgAuxModelTimeoutMs", "cfgAuxModelMaxOutputChars", "cfgAuxModelEnabled",
      "auxModelTestBtn", "auxModelTestResult", "auxModelSaveBtn",
    ]) {
      assert.ok(html.includes(`id="${id}"`), `missing aux model control: ${id}`);
    }

    // Retired controls must stay gone so the page cannot drift back to the old layout.
    for (const retired of [
      "auxModelProviderTypeInput", "auxModelList", "auxModelAddBtn",
      "auxReasoningAddBtn", "cfgAuxReasoningMapping", "auxModelTestAllBtn", "auxModelTestResults",
      "auxModelSaveStatus",
    ]) {
      assert.equal(html.includes(`id="${retired}"`), false, `retired aux control still present: ${retired}`);
    }

    // Free API key shortcut for the fallback channel.
    assert.ok(html.includes("https://platform.agnes-ai.com/settings/apiKeys"));
    assert.ok(html.includes("获取免费 KEY"));

    // Account page must state the architecture.
    assert.ok(html.includes("账号只提供流量"));
  });
});
