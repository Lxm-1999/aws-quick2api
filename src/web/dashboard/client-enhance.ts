/**
 * "AWS Quick 增强" console section: the gateway-local capabilities that are NOT part of upstream
 * v0.1.32's own UI — local tool autonomy.
 *
 * Rendered inside the "路由与亲和策略" pane as one collapsible box (`#aqEnhanceBox`) so the console
 * keeps upstream's six top-level tabs while still exposing the local features.
 *
 * All endpoints used here already exist in `admin-routes.ts`; this module is presentation + wiring
 * only, no server behaviour is duplicated.
 */
export const DASHBOARD_CLIENT_ENHANCE_SCRIPT = `
    // ── AWS Quick 增强：折叠区开关 ─────────────────────────────────────────────
    (function wireAqEnhanceCollapse() {
      const box = $("aqEnhanceBox");
      const btn = $("aqEnhanceToggleBtn");
      const body = $("aqEnhanceBody");
      if (!box || !btn || !body) return;
      const stored = (() => {
        try { return localStorage.getItem("aq_enhance_open") === "1"; } catch { return false; }
      })();
      function apply(open) {
        box.classList.toggle("open", open);
        btn.setAttribute("aria-expanded", open ? "true" : "false");
        body.style.display = open ? "block" : "none";
        try { localStorage.setItem("aq_enhance_open", open ? "1" : "0"); } catch {}
      }
      apply(stored);
      btn.onclick = () => apply(!box.classList.contains("open"));
    })();

    // ── 本地工具自主 ─────────────────────────────────────────────────────────
    // One switch for the whole capability: discovery, gateway-side execution and the round cap.
    // The probe only reports HOW MANY tools are available — individual names stay out of the UI.
    async function aqLoadOutpostTools(force) {
      const status = $("outpostToolsStatus");
      const on = $("cfgOutpostToolsEnabled") ? $("cfgOutpostToolsEnabled").checked : false;
      if (!on) { aqSyncOutpostControls(); return; }
      if (status) { status.textContent = tr("正在探测…", "Probing..."); status.style.color = "var(--fg-muted)"; }
      try {
        const data = await api("/v1/admin/outpost/local-tools" + (force ? "?force=1" : ""));
        const tools = Array.isArray(data.tools) ? data.tools : [];
        if (status) {
          status.textContent = tools.length
            ? tools.length + tr(" 个工具可用", " tools available")
            : tr("暂未发现本地工具（本地 agent 可能未就绪）", "No local tools yet (local agent may be unavailable)");
          status.style.color = tools.length ? "var(--fg-muted)" : "var(--warn, var(--fg-muted))";
        }
      } catch (e) {
        if (status) {
          status.textContent = tr("探测失败：", "Probe failed: ") + String(e.message || "").slice(0, 120);
          status.style.color = "var(--err)";
        }
      }
    }
    function aqFillOutpost(features) {
      if (!features) return;
      // Backend keeps two flags (discover / execute); the console shows one. Either one off = off.
      if ($("cfgOutpostToolsEnabled")) {
        $("cfgOutpostToolsEnabled").checked =
          features.outpostLocalToolsEnabled === true && features.outpostLocalToolsExecute === true;
      }
      if ($("cfgOutpostMaxRounds") && Number.isSafeInteger(features.outpostLocalToolMaxRounds)) {
        $("cfgOutpostMaxRounds").value = String(features.outpostLocalToolMaxRounds);
      }
      aqSyncOutpostControls();
    }
    function aqSyncOutpostControls() {
      const on = $("cfgOutpostToolsEnabled") ? $("cfgOutpostToolsEnabled").checked : false;
      if ($("outpostRefreshBtn")) $("outpostRefreshBtn").disabled = !on;
      if ($("cfgOutpostMaxRounds")) $("cfgOutpostMaxRounds").disabled = !on;
      const status = $("outpostToolsStatus");
      if (status && !on) {
        status.textContent = tr("已关闭：不发现、不代执行本地工具。", "Off: local tools are neither discovered nor executed.");
        status.style.color = "var(--fg-muted)";
      }
    }
    async function aqSaveOutpost(patch) {
      try {
        const res = await api("/v1/admin/settings", { method: "POST", body: JSON.stringify(patch) });
        const features = (res && (res.features || (res.settings && res.settings.features))) || null;
        if (features) aqFillOutpost(features);
        return features;
      } catch (e) { notify(e.message, true); return null; }
    }
    if ($("cfgOutpostToolsEnabled")) {
      $("cfgOutpostToolsEnabled").onchange = async () => {
        const on = $("cfgOutpostToolsEnabled").checked;
        aqSyncOutpostControls();
        const features = await aqSaveOutpost({ outpostLocalToolsEnabled: on, outpostLocalToolsExecute: on });
        if (!features) return;
        notify(on
          ? tr("已开启本地工具自主：网关发现并代执行本地工具。", "Local tool autonomy enabled: the gateway discovers and runs local tools.")
          : tr("已关闭本地工具自主。", "Local tool autonomy disabled."));
        if (on) void aqLoadOutpostTools(true);
      };
    }
    if ($("cfgOutpostMaxRounds")) {
      let outpostRoundsTimer = null;
      const commitRounds = () => {
        const raw = Number($("cfgOutpostMaxRounds").value);
        const rounds = Number.isFinite(raw) ? Math.max(1, Math.min(32, Math.round(raw))) : 12;
        $("cfgOutpostMaxRounds").value = String(rounds);
        void aqSaveOutpost({ outpostLocalToolMaxRounds: rounds });
      };
      $("cfgOutpostMaxRounds").addEventListener("input", () => {
        if (outpostRoundsTimer) clearTimeout(outpostRoundsTimer);
        outpostRoundsTimer = setTimeout(() => { outpostRoundsTimer = null; commitRounds(); }, 600);
      });
      $("cfgOutpostMaxRounds").addEventListener("change", () => {
        if (outpostRoundsTimer) { clearTimeout(outpostRoundsTimer); outpostRoundsTimer = null; }
        commitRounds();
      });
    }
    if ($("outpostRefreshBtn")) $("outpostRefreshBtn").onclick = () => void aqLoadOutpostTools(true);

    // console 数据每轮刷新都会带回 features；提供单一入口把开关状态同步到界面。
    window.__syncAqEnhance = function (features) {
      aqFillOutpost(features);
    };

    // 首次渲染：只在折叠区展开时拉数据，避免给每次打开路由页都加请求。
    (function bootAqEnhance() {
      const box = $("aqEnhanceBox");
      if (!box || !box.classList.contains("open")) return;
      void aqLoadOutpostTools(false);
    })();
    document.addEventListener("click", function (ev) {
      const t = ev.target;
      if (!t || !t.closest) return;
      if (!t.closest("#aqEnhanceToggleBtn")) return;
      window.setTimeout(function () {
        const box = $("aqEnhanceBox");
        if (!box || !box.classList.contains("open")) return;
        void aqLoadOutpostTools(false);
      }, 30);
    });
`;
