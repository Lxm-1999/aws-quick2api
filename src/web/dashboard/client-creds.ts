/**
 * Dashboard credential pool UI fragment: status multi-select & search filtering,
 * credentials table rendering, batch actions, viewport-fixed action dropdowns,
 * group assignment modal, batch proxy modal, account groups manager, and snippet copy.
 */
export const DASHBOARD_CLIENT_CREDS_SCRIPT = `    const selectedCredIds = new Set();
    const selectedCredStatuses = new Set();
    const VALID_CRED_STATUSES = new Set(CRED_STATUS_DEFS.map((d) => d.key));
    function persistCredStatusSelection() {
      lsSet("aq_cred_statuses_v2", JSON.stringify([...selectedCredStatuses]));
    }
    (function restoreCredStatuses() {
      const raw = lsGet("aq_cred_statuses_v2");
      if (raw) {
        try {
          const arr = JSON.parse(raw);
          if (Array.isArray(arr)) {
            arr.forEach((k) => { if (VALID_CRED_STATUSES.has(k)) selectedCredStatuses.add(k); });
          }
        } catch {}
      }
    })();

    const CRED_BATCH_SIZE = 5;
    const busySyncIds = new Set();
    const queuedSyncIds = new Set();
    const busyClearIds = new Set();
    const queuedClearIds = new Set();
    const justSyncedIds = new Set();
    const justSyncedTimers = new Map();
    let activeCredBatch = null;

    function setCredPanelLoading() {
      const box = $("credPanelBox");
      if (!box) return;
      box.classList.toggle("is-loading", busySyncIds.size > 0 || busyClearIds.size > 0 || queuedSyncIds.size > 0 || queuedClearIds.size > 0);
    }

    function markSlotsJustDone(ids) {
      if (!Array.isArray(ids)) return;
      ids.forEach((id) => {
        if (!id) return;
        const prev = justSyncedTimers.get(id);
        if (prev) clearTimeout(prev);
        justSyncedIds.add(id);
        const timer = setTimeout(() => {
          justSyncedIds.delete(id);
          justSyncedTimers.delete(id);
          document.querySelectorAll("tr.row-just-synced").forEach((trEl) => {
            if (trEl.dataset && trEl.dataset.slotId === id) {
              trEl.classList.remove("row-just-synced");
            }
          });
        }, 900);
        justSyncedTimers.set(id, timer);
      });
    }

    function sortTargetIdsByVisualOrder(ids) {
      const unique = [...new Set((ids || []).filter(Boolean))];
      if (unique.length <= 1) return unique;
      const rank = new Map();
      let idx = 0;
      getFilteredCreds().forEach((s) => {
        if (!rank.has(s.slotId)) rank.set(s.slotId, idx++);
      });
      (poolSlotsCache || []).forEach((s) => {
        if (!rank.has(s.slotId)) rank.set(s.slotId, idx++);
      });
      return unique.sort((a, b) => (rank.has(a) ? rank.get(a) : 999999) - (rank.has(b) ? rank.get(b) : 999999));
    }

    function syncCredBatchHeaderUi() {
      const syncBtns = Array.from(document.querySelectorAll("[data-sync-quota]"));
      const caretBtn = $("credSyncMoreBtn");
      const stopCredBtn = $("credCancelBatchBtn");
      const stopOvBtn = $("ovCancelBatchBtn");
      const stopRoutingBtn = $("routingCancelBatchBtn");
      const stopRoutingRowBtn = $("routingRowCancelBatchBtn");
      const credSplit = $("credSyncSplit");
      const ovSplit = $("ovSyncSplit");
      const routingSplit = $("routingAgentSyncSplit");
      const routingSyncBtn = $("syncAgentPromptAllBtn");
      const routingRowSplit = $("routingRowAgentSyncSplit");
      const routingRowSyncBtn = $("routingRowAgentSyncBtn");
      const recheckBtn = $("credBatchRecheckBtn");
      const bulkRecheckBtn = $("credBulkRecheckBtn");
      const syncAgentsBtn = $("credSyncAgentsBtn");
      const bulkSyncAgentsBtn = $("credBulkSyncAgentsBtn");
      const clearBtn = $("credClearSessionsBtn");

      if (activeCredBatch) {
        if (typeof closeCredSyncMenu === "function") closeCredSyncMenu();
        const d = activeCredBatch.done;
        const t = activeCredBatch.total;
        const progText = activeCredBatch.cancelled
          ? tr("正在收尾...", "Stopping...")
          : activeCredBatch.kind === "recheck"
            ? tr("重测中 (" + d + "/" + t + ")...", "Checking (" + d + "/" + t + ")...")
            : activeCredBatch.kind === "clear"
              ? tr("清理中 (" + d + "/" + t + ")...", "Clearing (" + d + "/" + t + ")...")
              : activeCredBatch.kind === "agents"
                ? tr("智能体 (" + d + "/" + t + ")...", "Agents (" + d + "/" + t + ")...")
                : tr("同步中 (" + d + "/" + t + ")...", "Syncing (" + d + "/" + t + ")...");
        syncBtns.forEach((b) => {
          b.disabled = true;
          b.textContent = progText;
        });
        if (credSplit) credSplit.classList.add("is-batching");
        if (ovSplit) ovSplit.classList.add("is-batching");
        if (caretBtn) caretBtn.style.display = "none";
        const stopBtns = activeCredBatch.kind === "agents"
          ? [stopCredBtn, stopOvBtn, stopRoutingBtn, stopRoutingRowBtn]
          : [stopCredBtn, stopOvBtn];
        stopBtns.forEach((sb) => {
          if (!sb) return;
          sb.style.display = "inline-flex";
          sb.disabled = Boolean(activeCredBatch.cancelled);
          sb.textContent = activeCredBatch.cancelled ? tr("停止中", "Stopping") : tr("停止", "Stop");
        });
        if (activeCredBatch.kind === "agents") {
          const agentProg = activeCredBatch.cancelled
            ? tr("正在收尾...", "Stopping...")
            : tr("同步中 (" + d + "/" + t + ")...", "Syncing (" + d + "/" + t + ")...");
          if (routingSplit) routingSplit.classList.add("is-batching");
          if (routingSyncBtn) {
            routingSyncBtn.disabled = true;
            routingSyncBtn.textContent = agentProg;
          }
          if (routingRowSplit) {
            routingRowSplit.style.display = "inline-flex";
            routingRowSplit.classList.add("is-batching");
          }
          if (routingRowSyncBtn) {
            routingRowSyncBtn.disabled = true;
            routingRowSyncBtn.textContent = agentProg;
          }
        } else {
          if (routingSplit) routingSplit.classList.remove("is-batching");
          if (stopRoutingBtn) stopRoutingBtn.style.display = "none";
          if (routingSyncBtn) {
            routingSyncBtn.disabled = true;
            routingSyncBtn.textContent = tr("同步存量", "Sync All");
          }
          if (routingRowSplit) {
            routingRowSplit.style.display = "none";
            routingRowSplit.classList.remove("is-batching");
          }
          if (stopRoutingRowBtn) stopRoutingRowBtn.style.display = "none";
        }
        if (recheckBtn) recheckBtn.disabled = true;
        if (bulkRecheckBtn) {
          bulkRecheckBtn.disabled = true;
          bulkRecheckBtn.textContent = activeCredBatch.kind === "recheck"
            ? tr("重测 (" + d + "/" + t + ")", "Recheck (" + d + "/" + t + ")")
            : tr("重测", "Recheck");
        }
        if (syncAgentsBtn) syncAgentsBtn.disabled = true;
        if (bulkSyncAgentsBtn) {
          bulkSyncAgentsBtn.disabled = true;
          bulkSyncAgentsBtn.textContent = activeCredBatch.kind === "agents"
            ? tr("同步智能体 (" + d + "/" + t + ")", "Sync Agents (" + d + "/" + t + ")")
            : tr("同步智能体", "Sync Agents");
        }
        if (clearBtn) clearBtn.disabled = true;
        return;
      }

      if (credSplit) credSplit.classList.remove("is-batching");
      if (ovSplit) ovSplit.classList.remove("is-batching");
      if (routingSplit) routingSplit.classList.remove("is-batching");
      if (routingRowSplit) {
        routingRowSplit.style.display = "none";
        routingRowSplit.classList.remove("is-batching");
      }
      if (caretBtn) {
        caretBtn.style.display = "";
        caretBtn.disabled = false;
      }
      [stopCredBtn, stopOvBtn, stopRoutingBtn, stopRoutingRowBtn].forEach((sb) => {
        if (!sb) return;
        sb.style.display = "none";
        sb.disabled = false;
        sb.textContent = tr("停止", "Stop");
      });
      if (routingSyncBtn) {
        routingSyncBtn.disabled = false;
        routingSyncBtn.textContent = tr("同步存量", "Sync All");
      }
      syncBtns.forEach((b) => {
        b.disabled = false;
        if (b.id === "credSyncQuotaBtn") {
          b.textContent = getCredSyncBtnText();
        } else {
          b.textContent = tr("同步最新额度", "Sync Quotas");
        }
      });
      if (recheckBtn) recheckBtn.disabled = false;
      if (bulkRecheckBtn) {
        bulkRecheckBtn.disabled = false;
        bulkRecheckBtn.textContent = tr("重测", "Recheck");
      }
      if (syncAgentsBtn) syncAgentsBtn.disabled = false;
      if (bulkSyncAgentsBtn) {
        bulkSyncAgentsBtn.disabled = false;
        bulkSyncAgentsBtn.textContent = tr("同步智能体", "Sync Agents");
      }
      if (clearBtn) clearBtn.disabled = false;
    }

    window.cancelActiveCredBatch = () => {
      if (!activeCredBatch || activeCredBatch.cancelled) return;
      activeCredBatch.cancelled = true;
      try { activeCredBatch.abortController?.abort(); } catch {}
      queuedSyncIds.clear();
      queuedClearIds.clear();
      syncCredBatchHeaderUi();
      setCredPanelLoading();
      renderCredTable();
    };
    if ($("credCancelBatchBtn")) $("credCancelBatchBtn").onclick = window.cancelActiveCredBatch;
    if ($("ovCancelBatchBtn")) $("ovCancelBatchBtn").onclick = window.cancelActiveCredBatch;
    if ($("routingCancelBatchBtn")) $("routingCancelBatchBtn").onclick = window.cancelActiveCredBatch;
    if ($("routingRowCancelBatchBtn")) $("routingRowCancelBatchBtn").onclick = window.cancelActiveCredBatch;
    function fmtRelTime(ms) {
      if (!ms || !Number.isFinite(ms)) return "—";
      const sec = Math.max(0, Math.floor((Date.now() - ms) / 1000));
      if (sec < 5) return tr("刚刚", "Just now");
      if (sec < 60) return sec + tr(" 秒前", "s ago");
      const min = Math.floor(sec / 60);
      if (min < 60) return min + tr(" 分钟前", "m ago");
      const hr = Math.floor(min / 60);
      if (hr < 24) return hr + tr(" 小时前", "h ago");
      const day = Math.floor(hr / 24);
      return day + tr(" 天前", "d ago");
    }
    function fmtShortDate(ms) {
      if (!ms || !Number.isFinite(ms)) return "";
      const d = new Date(ms);
      const pad = (n) => String(n).padStart(2, "0");
      return pad(d.getMonth() + 1) + "-" + pad(d.getDate()) + " " + pad(d.getHours()) + ":" + pad(d.getMinutes());
    }
    function getFilteredCreds() {
      const kw = ($("credSearchInput") ? $("credSearchInput").value : "").trim().toLowerCase();
      const grp = $("credGroupFilter") ? $("credGroupFilter").value : "all";
      const legacySt = $("credStatusFilter") ? $("credStatusFilter").value : "all";
      const sortBy = $("credSortFilter") ? $("credSortFilter").value : "newest";
      const useMulti = selectedCredStatuses.size > 0;
      const list = poolSlotsCache.filter((s) => {
        if (grp === "__ungrouped__" && s.group) return false;
        if (grp && grp.startsWith("group:") && (s.group || "") !== grp.slice(6)) return false;
        if (useMulti) {
          if (!selectedCredStatuses.has(classifySlotStatus(s))) return false;
        } else if (legacySt && legacySt !== "all") {
          const cat = classifySlotStatus(s);
          if (legacySt === "healthy" && cat !== "healthy") return false;
          else if (legacySt === "disabled" && s.enabled) return false;
          else if (legacySt === "abnormal" && (cat === "healthy" || cat === "manual_disabled")) return false;
          else if (VALID_CRED_STATUSES.has(legacySt) && cat !== legacySt) return false;
        }
        if (kw) {
          const idt = s.identity || {};
          const planRaw = s.quota && s.quota.membershipType ? String(s.quota.membershipType) : "";
          const planLabel = typeof shortPlan === "function" ? shortPlan(planRaw) : planRaw;
          const hay = ((s.label || "") + " " + (s.group || "") + " " + (s.maskedKey || "") + " " + (s.maskedProxy || "") + " " + (s.chatAgentId || "") + " " + (idt.userEmail || "") + " " + (idt.displayName || "") + " " + planRaw + " " + planLabel).toLowerCase();
          if (!hay.includes(kw)) return false;
        }
        return true;
      });
      const getSlotPlanSortMeta = (s) => {
        const raw = s && s.quota && s.quota.membershipType ? String(s.quota.membershipType) : "";
        const neat = (typeof shortPlan === "function" ? shortPlan(raw) : raw)
          .replace(/[_-]+/g, " ")
          .replace(/\\s+tier$/i, "")
          .trim()
          .toLowerCase();
        if (!neat) return { rank: 0, name: "" };
        if (/enterprise/i.test(neat)) return { rank: 5, name: neat };
        if (/pro|plus|paid|advanced/i.test(neat)) return { rank: 4, name: neat };
        if (/trial/i.test(neat)) return { rank: 3, name: neat };
        return { rank: 2, name: neat };
      };
      list.sort((a, b) => {
        if (sortBy === "oldest") return (a.addedAt || 0) - (b.addedAt || 0);
        if (sortBy === "quota") {
          const ra = a.quota && a.quota.premiumApiPool && a.quota.premiumApiPool.remainingPercent != null ? a.quota.premiumApiPool.remainingPercent : -1;
          const rb = b.quota && b.quota.premiumApiPool && b.quota.premiumApiPool.remainingPercent != null ? b.quota.premiumApiPool.remainingPercent : -1;
          if (rb !== ra) return rb - ra;
          return (b.addedAt || 0) - (a.addedAt || 0);
        }
        if (sortBy === "requests") {
          const diff = (b.totalSelected || 0) - (a.totalSelected || 0);
          if (diff !== 0) return diff;
          return (b.addedAt || 0) - (a.addedAt || 0);
        }
        if (sortBy === "plan") {
          const pa = getSlotPlanSortMeta(a);
          const pb = getSlotPlanSortMeta(b);
          if (pb.rank !== pa.rank) return pb.rank - pa.rank;
          if (pa.name !== pb.name) return pa.name.localeCompare(pb.name);
          const ra = a.quota && a.quota.premiumApiPool && a.quota.premiumApiPool.remainingPercent != null ? a.quota.premiumApiPool.remainingPercent : -1;
          const rb = b.quota && b.quota.premiumApiPool && b.quota.premiumApiPool.remainingPercent != null ? b.quota.premiumApiPool.remainingPercent : -1;
          if (rb !== ra) return rb - ra;
          return (b.addedAt || 0) - (a.addedAt || 0);
        }
        return (b.addedAt || 0) - (a.addedAt || 0);
      });
      return list;
    }
    function isCredFilterActive() {
      const kw = ($("credSearchInput") ? $("credSearchInput").value : "").trim();
      const grp = $("credGroupFilter") ? $("credGroupFilter").value : "all";
      const legacySt = $("credStatusFilter") ? $("credStatusFilter").value : "all";
      return kw.length > 0 || (grp && grp !== "all") || selectedCredStatuses.size > 0 || (legacySt && legacySt !== "all");
    }
    function getCredSyncBtnText(filteredLen) {
      if (selectedCredIds.size > 0) {
        return tr("刷新所选 (" + selectedCredIds.size + ")", "Sync Selected (" + selectedCredIds.size + ")");
      }
      if (isCredFilterActive()) {
        const cnt = typeof filteredLen === "number" ? filteredLen : getFilteredCreds().length;
        return tr("刷新筛选 (" + cnt + ")", "Sync Filtered (" + cnt + ")");
      }
      const enabledCount = poolSlotsCache.filter((s) => s.enabled).length;
      return enabledCount > 0
        ? tr("刷新已启用 (" + enabledCount + ")", "Sync Enabled (" + enabledCount + ")")
        : tr("刷新已启用", "Sync Enabled");
    }

    function renderCredStatusMs() {
      const dd = $("credStatusMs");
      const lbl = $("credStatusMsLabel");
      const menu = $("credStatusMsMenu");
      if (!dd || !lbl || !menu) return;
      const counts = {};
      CRED_STATUS_DEFS.forEach((d) => { counts[d.key] = 0; });
      poolSlotsCache.forEach((s) => {
        const c = classifySlotStatus(s);
        counts[c] = (counts[c] || 0) + 1;
      });
      dd.classList.toggle("has-filter", selectedCredStatuses.size > 0);
      if (selectedCredStatuses.size === 0) {
        lbl.textContent = tr("全部状态", "All Statuses");
      } else if (selectedCredStatuses.size === 1) {
        const onlyKey = [...selectedCredStatuses][0];
        const def = CRED_STATUS_DEFS.find((d) => d.key === onlyKey);
        const name = def ? tr(def.zh, def.en) : onlyKey;
        lbl.textContent = name + " (" + (counts[onlyKey] || 0) + ")";
      } else {
        const matchedSum = [...selectedCredStatuses].reduce((a, k) => a + (counts[k] || 0), 0);
        lbl.textContent = tr("已选 " + selectedCredStatuses.size + " 项状态 (" + matchedSum + ")", selectedCredStatuses.size + " statuses (" + matchedSum + ")");
      }
      menu.innerHTML =
        '<div class="ms-head">' +
          '<button type="button" class="ms-preset" data-click="msCredStatusPreset" data-arg="all">' + esc(tr("全部", "All")) + '</button>' +
          '<button type="button" class="ms-preset" data-click="msCredStatusPreset" data-arg="issues">' + esc(tr("仅看异常", "Issues Only")) + '</button>' +
          '<button type="button" class="ms-preset" data-click="msCredStatusPreset" data-arg="dead">' + esc(tr("仅看冻结", "Suspended")) + '</button>' +
        '</div>' +
        CRED_STATUS_DEFS.map((d) => {
          const checked = selectedCredStatuses.has(d.key) ? "checked" : "";
          const cnt = counts[d.key] || 0;
          return '<label class="ms-item">' +
            '<input type="checkbox" ' + checked + ' data-change="toggleCredStatusFilter" data-arg="' + esc(d.key) + '" />' +
            '<span class="dot ' + d.dot + '"></span>' +
            '<span class="ms-item-lbl">' + esc(tr(d.zh, d.en)) + '</span>' +
            '<span class="ms-count mono">' + cnt + '</span>' +
          '</label>';
        }).join("");
    }
    function closeCredStatusMs() {
      const dd = $("credStatusMs");
      const trig = $("credStatusMsTrigger");
      if (dd) dd.classList.remove("open");
      if (trig) trig.setAttribute("aria-expanded", "false");
    }
    window.toggleCredStatusFilter = (key, checked) => {
      if (!VALID_CRED_STATUSES.has(key)) return;
      if (checked) selectedCredStatuses.add(key);
      else selectedCredStatuses.delete(key);
      if ($("credStatusFilter")) $("credStatusFilter").value = "all";
      persistCredStatusSelection();
      renderCredStatusMs();
      renderCredTable();
    };
    window.msCredStatusPreset = (preset) => {
      selectedCredStatuses.clear();
      if (preset === "issues") {
        ["account_suspended", "token_revoked", "monthly_exhausted", "cooldown"].forEach((k) => selectedCredStatuses.add(k));
      } else if (preset === "dead") {
        selectedCredStatuses.add("account_suspended");
      }
      if ($("credStatusFilter")) $("credStatusFilter").value = "all";
      persistCredStatusSelection();
      renderCredStatusMs();
      renderCredTable();
    };
    if ($("credStatusMsTrigger")) {
      $("credStatusMsTrigger").addEventListener("click", (ev) => {
        ev.stopPropagation();
        const dd = $("credStatusMs");
        const menu = $("credStatusMsMenu");
        if (!dd || !menu) return;
        const willOpen = !dd.classList.contains("open");
        if (typeof window.__closeAllPopovers === "function") window.__closeAllPopovers("statusMs");
        if (!willOpen) { closeCredStatusMs(); return; }
        renderCredStatusMs();
        dd.classList.add("open");
        $("credStatusMsTrigger").setAttribute("aria-expanded", "true");
        const rect = $("credStatusMsTrigger").getBoundingClientRect();
        const mw = menu.offsetWidth || 248;
        const mh = menu.offsetHeight || 240;
        const left = Math.max(8, Math.min(rect.left, window.innerWidth - mw - 8));
        const top = rect.bottom + 4 + mh > window.innerHeight - 8 && rect.top - mh - 4 > 8
          ? rect.top - mh - 4
          : rect.bottom + 4;
        menu.style.left = Math.round(left) + "px";
        menu.style.top = Math.round(top) + "px";
      });
    }

    function closeCredSyncMenu() {
      const sp = $("credSyncSplit");
      const btn = $("credSyncMoreBtn");
      if (sp) sp.classList.remove("open");
      if (btn) btn.setAttribute("aria-expanded", "false");
    }
    if ($("credSyncMoreBtn")) {
      $("credSyncMoreBtn").addEventListener("click", (ev) => {
        ev.stopPropagation();
        const sp = $("credSyncSplit");
        const menu = $("credSyncMenu");
        if (!sp || !menu) return;
        const willOpen = !sp.classList.contains("open");
        if (typeof window.__closeAllPopovers === "function") window.__closeAllPopovers("syncMenu");
        if (!willOpen) { closeCredSyncMenu(); return; }
        const enabledCnt = poolSlotsCache.filter((s) => s.enabled).length;
        const totalCnt = poolSlotsCache.length;
        if ($("credSyncEnabledOnlyBtn")) {
          $("credSyncEnabledOnlyBtn").textContent = tr("仅刷新已启用账号 (" + enabledCnt + ")", "Sync Enabled Only (" + enabledCnt + ")");
        }
        if ($("credSyncAllIncludeDisabledBtn")) {
          $("credSyncAllIncludeDisabledBtn").textContent = tr("刷新全部账号含停用 (" + totalCnt + ")", "Sync All incl. Disabled (" + totalCnt + ")");
        }
        sp.classList.add("open");
        $("credSyncMoreBtn").setAttribute("aria-expanded", "true");
        const rect = $("credSyncMoreBtn").getBoundingClientRect();
        const mw = menu.offsetWidth || 215;
        const mh = menu.offsetHeight || 86;
        const left = Math.max(8, Math.min(rect.right - mw, window.innerWidth - mw - 8));
        const top = rect.bottom + 4 + mh > window.innerHeight - 8 && rect.top - mh - 4 > 8
          ? rect.top - mh - 4
          : rect.bottom + 4;
        menu.style.left = Math.round(left) + "px";
        menu.style.top = Math.round(top) + "px";
      });
    }

    if ($("credResetFiltersBtn")) {
      $("credResetFiltersBtn").onclick = () => {
        if ($("credSearchInput")) $("credSearchInput").value = "";
        if ($("credGroupFilter")) { $("credGroupFilter").value = "all"; syncSelectUi($("credGroupFilter")); }
        if ($("credStatusFilter")) $("credStatusFilter").value = "all";
        if ($("credSortFilter")) {
          $("credSortFilter").value = "newest";
          lsSet("aq_cred_sort", "newest");
          syncSelectUi($("credSortFilter"));
        }
        selectedCredStatuses.clear();
        persistCredStatusSelection();
        renderCredStatusMs();
        renderCredTable();
      };
    }

    function renderCredTable() {
      closeCredRowMenu();
      const filtered = getFilteredCreds();
      const filterActive = isCredFilterActive();
      renderCredStatusMs();
      if ($("credResetFiltersBtn")) {
        $("credResetFiltersBtn").style.display = filterActive ? "inline-flex" : "none";
      }
      const validIds = new Set(poolSlotsCache.map((s) => s.slotId));
      for (const id of [...selectedCredIds]) { if (!validIds.has(id)) selectedCredIds.delete(id); }
      const hasSel = selectedCredIds.size > 0;
      if ($("credBatchBar")) $("credBatchBar").classList.toggle("has-selection", hasSel);
      if ($("credFilterRow")) $("credFilterRow").style.display = hasSel ? "none" : "";
      if ($("credBulkRow")) $("credBulkRow").style.display = hasSel ? "" : "none";
      if ($("credBulkCount")) {
        $("credBulkCount").textContent = tr("已选 " + selectedCredIds.size + " 项", selectedCredIds.size + " selected");
      }
      if ($("credSelSummary")) {
        $("credSelSummary").textContent = filterActive
          ? tr("筛选出 " + filtered.length + " / " + poolSlotsCache.length + " 个凭证", "Showing " + filtered.length + " / " + poolSlotsCache.length)
          : tr("共 " + poolSlotsCache.length + " 个凭证", poolSlotsCache.length + " credentials");
      }
      if (activeCredBatch) {
        syncCredBatchHeaderUi();
      } else if ($("credSyncQuotaBtn") && !$("credSyncQuotaBtn").disabled) {
        $("credSyncQuotaBtn").textContent = getCredSyncBtnText(filtered.length);
      }
      if ($("credBatchRecheckBtn") && !$("credBatchRecheckBtn").disabled) {
        $("credBatchRecheckBtn").textContent = hasSel
          ? tr("重测所选凭证 (" + selectedCredIds.size + ")", "Recheck Selected (" + selectedCredIds.size + ")")
          : (filterActive
            ? tr("重测筛选凭证 (" + filtered.length + ")", "Recheck Filtered (" + filtered.length + ")")
            : tr("重测异常凭证", "Recheck Abnormal"));
      }
      if ($("credClearSessionsBtn") && !$("credClearSessionsBtn").disabled) {
        $("credClearSessionsBtn").textContent = hasSel
          ? tr("清理所选会话 (" + selectedCredIds.size + ")", "Clear Selected (" + selectedCredIds.size + ")")
          : (filterActive
            ? tr("清理筛选会话 (" + filtered.length + ")", "Clear Filtered (" + filtered.length + ")")
            : tr("清理云端会话", "Clear Cloud Sessions"));
      }
      if ($("credSyncAgentsBtn") && !$("credSyncAgentsBtn").disabled) {
        $("credSyncAgentsBtn").textContent = hasSel
          ? tr("同步云端智能体 (" + selectedCredIds.size + ")", "Sync Cloud Agents (" + selectedCredIds.size + ")")
          : (filterActive
            ? tr("同步筛选智能体 (" + filtered.length + ")", "Sync Filtered Agents (" + filtered.length + ")")
            : tr("同步云端智能体", "Sync Cloud Agents"));
      }
      if ($("credPurgeSuspendedBtn")) {
        const suspendedCnt = poolSlotsCache.filter((s) => classifySlotStatus(s) === "account_suspended").length;
        $("credPurgeSuspendedBtn").textContent = tr("清理冻结凭证 (" + suspendedCnt + ")", "Purge Suspended (" + suspendedCnt + ")");
        $("credPurgeSuspendedBtn").disabled = suspendedCnt === 0;
      }
      if ($("credSelectAllCb")) {
        $("credSelectAllCb").checked = filtered.length > 0 && filtered.every((s) => selectedCredIds.has(s.slotId));
      }
      $("credTableBody").innerHTML = filtered.length ? filtered.map((s) => {
        const checked = selectedCredIds.has(s.slotId) ? "checked" : "";
        const isSyncing = busySyncIds.has(s.slotId);
        const isQueued = !isSyncing && queuedSyncIds.has(s.slotId);
        const isClearing = busyClearIds.has(s.slotId);
        const isQueuedClear = !isClearing && queuedClearIds.has(s.slotId);
        const isJustDone = !isSyncing && !isClearing && justSyncedIds.has(s.slotId);
        const cat = classifySlotStatus(s);
        const rowCls = [!s.enabled ? 'row-disabled' : '', (isSyncing || isClearing) ? 'row-busy' : (isJustDone ? 'row-just-synced' : '')].filter(Boolean).join(' ');
        const quickActionBtn = cat === "account_suspended"
          ? '<button class="btn-xs btn-danger" data-click="deleteKey" data-arg="' + esc(s.slotId) + '" title="' + esc(tr('该 AWS 账户已被风控冻结，无法恢复，点击直接移除', 'AWS account suspended / on hold — click to remove')) + '">' + esc(tr('删除冻结号', 'Delete')) + '</button>'
          : cat === "token_revoked"
            ? '<button class="btn-xs btn-revoked" data-click="reauthorizeSlot" data-arg="' + esc(s.slotId) + '" title="' + esc(tr('打开网页授权弹窗并保留原备注、分组与代理重新登录救活', 'Re-authorize via OAuth while keeping label, group & proxy')) + '">' + esc(tr('重登救活', 'Re-auth')) + '</button>'
            : (s.cooldownRemainingMs > 0
              ? '<button class="btn-xs" data-click="clearKeyCd" data-arg="' + esc(s.slotId) + '">' + esc(tr('解封冷却', 'Unblock')) + '</button>'
              : '');
        return '<tr class="' + rowCls + '" data-slot-id="' + esc(s.slotId) + '">' +
          '<td><input type="checkbox" ' + checked + ' data-change="toggleCredSelect" data-arg="' + esc(s.slotId) + '" aria-label="' + esc(tr("选择账号 ", "Select ") + (s.label || s.slotId)) + '" /></td>' +
          '<td><label class="switch"><input type="checkbox" ' + (s.enabled ? 'checked' : '') + ' data-change="toggleKey" data-arg="' + esc(s.slotId) + '" aria-label="' + esc(tr("启停账号 ", "Toggle ") + (s.label || s.slotId)) + '" /><span class="slider"></span></label></td>' +
          '<td title="' + esc(tr("凭证指纹: ", "Key: ") + s.maskedKey) + '">' + buildAccountInfoHtml(s, true) + '</td>' +
          '<td>' + buildPlanAndAgentHtml(s) + '</td>' +
          '<td>' + buildQuotaCellWithRefreshHtml(s, isSyncing, isQueued) + '</td>' +
          buildCredRunCellHtml(s, isClearing, isQueuedClear) +
          '<td class="ops-cell"><div class="ops-row">' +
            quickActionBtn +
            '<button class="btn-xs" data-click="jumpToAccountLogs" data-arg="' + esc(s.slotId) + '" title="' + esc(tr('查看该账号的实时请求日志', 'View request logs for this account')) + '">' + esc(tr('日志', 'Logs')) + '</button>' +
            '<button type="button" class="btn-xs row-menu-btn" data-click="toggleCredRowMenu" data-pass="1" data-arg="' + esc(s.slotId) + '" aria-haspopup="true" aria-expanded="false" title="' + esc(tr('修改备注、出口代理、自定义智能体等', 'Edit label, proxy, custom agent')) + '">' +
              '<span>' + esc(tr('管理', 'Manage')) + '</span>' +
              '<svg class="act-dd-chev" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="6 9 12 15 18 9"/></svg>' +
            '</button>' +
          '</div></td>' +
        '</tr>';
      }).join("") : '<tr><td colspan="7" style="text-align:center;color:var(--fg-muted);padding:28px;">' + esc(poolSlotsCache.length ? tr("当前筛选条件下无匹配凭证", "No matching credentials") : tr("暂无凭证，点击右上角「+ 添加凭证」导入第一个账号", "No credentials yet — click + Add Key to import your first account")) + '</td></tr>';
      if (typeof renderOverviewAccounts === "function") renderOverviewAccounts(poolSlotsCache);
    }

    window.toggleCredSelect = (slotId, checked) => {
      if (checked) selectedCredIds.add(slotId);
      else selectedCredIds.delete(slotId);
      renderCredTable();
    };
    if ($("credSelectAllCb")) {
      $("credSelectAllCb").onchange = (ev) => {
        const checked = ev.target.checked;
        getFilteredCreds().forEach((s) => { if (checked) selectedCredIds.add(s.slotId); else selectedCredIds.delete(s.slotId); });
        renderCredTable();
      };
    }
    if ($("credSearchInput")) $("credSearchInput").oninput = renderCredTable;
    if ($("credGroupFilter")) $("credGroupFilter").onchange = () => {
      if (typeof syncSelectUi === "function") syncSelectUi($("credGroupFilter"));
      renderCredTable();
    };
    const restoreSelectPref = (sel, key) => {
      if (!sel) return;
      const saved = lsGet(key);
      if (saved && Array.from(sel.options || []).some((o) => o.value === saved)) {
        sel.value = saved;
        if (typeof syncSelectUi === "function") syncSelectUi(sel);
      }
    };
    restoreSelectPref($("credStatusFilter"), "aq_cred_status");
    restoreSelectPref($("credSortFilter"), "aq_cred_sort");
    if ($("credStatusFilter")) $("credStatusFilter").onchange = () => {
      lsSet("aq_cred_status", $("credStatusFilter").value);
      renderCredTable();
    };
    if ($("credSortFilter")) $("credSortFilter").onchange = () => {
      lsSet("aq_cred_sort", $("credSortFilter").value);
      if (typeof syncSelectUi === "function") syncSelectUi($("credSortFilter"));
      renderCredTable();
    };
    if ($("ovManageCredsBtn")) $("ovManageCredsBtn").onclick = () => switchTab("credentials");
    window.jumpToAbnormalCreds = () => {
      selectedCredStatuses.clear();
      ["account_suspended", "token_revoked", "monthly_exhausted", "cooldown"].forEach((k) => selectedCredStatuses.add(k));
      persistCredStatusSelection();
      if ($("credStatusFilter")) $("credStatusFilter").value = "all";
      renderCredStatusMs();
      switchTab("credentials");
      renderCredTable();
    };

    if ($("credExportBtn")) {
      $("credExportBtn").onclick = async () => {
        const selected = [...selectedCredIds];
        const filterActive = selected.length === 0 && isCredFilterActive();
        const ids = selected.length > 0
          ? selected
          : (filterActive ? getFilteredCreds().map((s) => s.slotId) : poolSlotsCache.map((s) => s.slotId));
        if (!ids.length) return notify(tr("当前没有可导出的凭证。", "No credentials available to export."), true);
        const scopeDesc = selected.length > 0
          ? tr("已勾选的 " + ids.length + " 条凭证", ids.length + " selected credential(s)")
          : (filterActive
            ? tr("当前筛选出的 " + ids.length + " 条凭证", ids.length + " filtered credential(s)")
            : tr("全部 " + ids.length + " 条凭证", "all " + ids.length + " credential(s)"));
        const ok = await uiConfirm({
          title: tr("导出凭证备份 (JSON)", "Export Credentials Backup"),
          desc: tr("确认导出" + scopeDesc + "为 JSON 文件吗？导出的文件包含上游认证凭据，请妥善保管、切勿外泄。", "Export " + scopeDesc + " to a JSON file? The file contains upstream credentials—store it securely."),
          okText: tr("确认导出", "Export JSON")
        });
        if (!ok) return;
        try {
          const res = await api("/v1/admin/keys/export", { method: "POST", body: JSON.stringify({ slotIds: ids }) });
          const items = Array.isArray(res.credentials) ? res.credentials : [];
          const blob = new Blob([JSON.stringify(items, null, 2)], { type: "application/json" });
          const url = URL.createObjectURL(blob);
          const a = document.createElement("a");
          a.href = url;
          a.download = "aws-quick2api-credentials-" + new Date().toISOString().slice(0, 10) + ".json";
          document.body.appendChild(a);
          a.click();
          document.body.removeChild(a);
          URL.revokeObjectURL(url);
          notify(tr("已导出 " + (res.credentials ? res.credentials.length : ids.length) + " 条凭证备份（JSON）。", "Exported " + ids.length + " credential(s)."));
        } catch (e) { notify(e.message, true); }
      };
    }
    if ($("credClearSelBtn")) {
      $("credClearSelBtn").onclick = () => {
        selectedCredIds.clear();
        renderCredTable();
      };
    }
    if ($("credBulkSyncAgentsBtn")) {
      $("credBulkSyncAgentsBtn").onclick = () => { if ($("credSyncAgentsBtn")) $("credSyncAgentsBtn").click(); };
    }
    if ($("credBulkRecheckBtn")) {
      $("credBulkRecheckBtn").onclick = () => { if ($("credBatchRecheckBtn")) $("credBatchRecheckBtn").click(); };
    }
    if ($("credBulkExportBtn")) {
      $("credBulkExportBtn").onclick = () => { if ($("credExportBtn")) $("credExportBtn").click(); };
    }

    async function runCredBatch(action) {
      const ids = [...selectedCredIds];
      if (!ids.length) return notify(tr("请先勾选要批量操作的凭证。", "Select at least one credential first."), true);
      if (action === "delete") {
        const ok = await uiConfirm({
          title: tr("批量移除凭证", "Delete Selected Credentials"),
          desc: tr("确认从网关移除已勾选的 " + ids.length + " 条凭证吗？此操作不可撤销。", "Remove " + ids.length + " selected credential(s) from the pool?"),
          okText: tr("确认移除", "Delete"),
          danger: true
        });
        if (!ok) return;
      } else if (action === "disable") {
        const ok = await uiConfirm({
          title: tr("批量停用凭证", "Disable Selected Credentials"),
          desc: tr("确认批量停用已勾选的 " + ids.length + " 条凭证吗？停用后这些账号将立即停止承接新请求并关闭其停泊热会话。", "Disable " + ids.length + " selected credential(s)? They will immediately stop serving traffic and close parked warm sessions."),
          okText: tr("确认停用", "Disable"),
          danger: true
        });
        if (!ok) return;
      } else if (action === "enable") {
        const ok = await uiConfirm({
          title: tr("批量启用凭证", "Enable Selected Credentials"),
          desc: tr("确认批量启用已勾选的 " + ids.length + " 条凭证并同步其最新额度状态吗？", "Enable " + ids.length + " selected credential(s) and sync their latest quotas?"),
          okText: tr("确认启用", "Enable")
        });
        if (!ok) return;
      }
      try {
        const r = await api("/v1/admin/keys/batch", { method: "POST", body: JSON.stringify({ action, slotIds: ids }) });
        if (action === "delete") ids.forEach((id) => selectedCredIds.delete(id));
        const verb = action === "enable" ? tr("已批量启用 ", "Enabled ") : action === "disable" ? tr("已批量停用 ", "Disabled ") : tr("已批量移除 ", "Removed ");
        notify(verb + (r.affected ?? ids.length) + tr(" 条凭证。", " credential(s)."));
        if (action === "enable") {
          await executeQuotaSync({ explicitIds: ids, skipConfirm: true, silentToast: true });
        } else {
          await loadConsoleData("");
        }
      } catch (e) { notify(e.message, true); }
    }
    if ($("credBatchEnableBtn")) $("credBatchEnableBtn").onclick = () => void runCredBatch("enable");
    if ($("credBatchDisableBtn")) $("credBatchDisableBtn").onclick = () => void runCredBatch("disable");
    if ($("credBatchDeleteBtn")) $("credBatchDeleteBtn").onclick = () => void runCredBatch("delete");
    if ($("credPurgeSuspendedBtn")) {
      $("credPurgeSuspendedBtn").onclick = async () => {
        const ids = poolSlotsCache.filter((s) => classifySlotStatus(s) === "account_suspended").map((s) => s.slotId);
        if (!ids.length) {
          return notify(tr("当前没有已被风控冻结的凭证。", "No suspended credentials to purge."));
        }
        const ok = await uiConfirm({
          title: tr("一键清理风控冻结凭证 (" + ids.length + " 项)", "Purge Suspended Credentials (" + ids.length + ")"),
          desc: tr("确认永久移除全部 " + ids.length + " 个已被 AWS 风控冻结（403 Account on Hold，无法救活）的凭证吗？此操作不可撤销。", "Permanently delete all " + ids.length + " AWS-suspended (403 Account on Hold) credential(s)? This cannot be undone."),
          okText: tr("确认清理", "Purge All"),
          danger: true,
        });
        if (!ok) return;
        try {
          const r = await api("/v1/admin/keys/batch", { method: "POST", body: JSON.stringify({ action: "delete", slotIds: ids }) });
          ids.forEach((id) => selectedCredIds.delete(id));
          notify(tr("已清理 " + (r.affected ?? ids.length) + " 个风控冻结凭证。", "Purged " + (r.affected ?? ids.length) + " suspended credential(s)."));
          await loadConsoleData("");
        } catch (e) { notify(e.message, true); }
      };
    }

    // Click-to-toggle Action Dropdowns (viewport-fixed, mutually exclusive with all popovers)
    function closeAllActDds(except) {
      document.querySelectorAll(".act-dd.open").forEach((x) => {
        if (x !== except) {
          x.classList.remove("open");
          const t = x.querySelector(".act-dd-trigger");
          if (t) t.setAttribute("aria-expanded", "false");
        }
      });
    }
    var credRowMenuEl = null;
    var credRowMenuTrigger = null;
    function closeCredRowMenu() {
      if (credRowMenuEl) {
        credRowMenuEl.classList.remove("open");
        credRowMenuEl.style.display = "none";
      }
      if (credRowMenuTrigger) {
        credRowMenuTrigger.classList.remove("open");
        credRowMenuTrigger.setAttribute("aria-expanded", "false");
        credRowMenuTrigger = null;
      }
    }
    window.toggleCredRowMenu = (btn) => {
      if (!btn) return;
      const slotId = btn.dataset.arg || "";
      const wasSame = credRowMenuTrigger === btn && credRowMenuEl && credRowMenuEl.classList.contains("open");
      if (typeof window.__closeAllPopovers === "function") window.__closeAllPopovers();
      if (wasSame) return;
      const slot = poolSlotsCache.find((x) => x.slotId === slotId);
      if (!slot) return;
      if (!credRowMenuEl) {
        credRowMenuEl = document.createElement("div");
        credRowMenuEl.id = "credRowMenu";
        credRowMenuEl.className = "act-dd-menu";
        credRowMenuEl.setAttribute("role", "menu");
        document.body.appendChild(credRowMenuEl);
      }
      credRowMenuEl.innerHTML =
        '<button type="button" class="act-dd-item" role="menuitem" data-click="editLabel" data-arg="' + esc(slot.slotId) + '" data-arg2="' + esc(slot.label || "") + '">' + esc(tr("编辑备注", "Edit Label")) + '</button>' +
        '<button type="button" class="act-dd-item" role="menuitem" data-click="editProxy" data-arg="' + esc(slot.slotId) + '" data-arg2="' + esc(slot.maskedProxy || "") + '">' + esc(tr("配置出口代理", "Configure Proxy")) + '</button>' +
        '<button type="button" class="act-dd-item" role="menuitem" data-click="editChatAgent" data-arg="' + esc(slot.slotId) + '" data-arg2="' + esc(slot.chatAgentId || "") + '">' + esc(tr("绑定自定义智能体", "Bind Custom Agent")) + '</button>' +
        '<div class="act-dd-sep"></div>' +
        '<button type="button" class="act-dd-item danger" role="menuitem" data-click="deleteKey" data-arg="' + esc(slot.slotId) + '">' + esc(tr("移除凭证", "Remove Credential")) + '</button>';
      credRowMenuEl.style.display = "block";
      credRowMenuEl.classList.add("open");
      credRowMenuTrigger = btn;
      btn.classList.add("open");
      btn.setAttribute("aria-expanded", "true");
      const rect = btn.getBoundingClientRect();
      const mw = credRowMenuEl.offsetWidth || 164;
      const mh = credRowMenuEl.offsetHeight || 152;
      const left = Math.max(8, Math.min(rect.right - mw, window.innerWidth - mw - 8));
      const top = rect.bottom + 4 + mh > window.innerHeight - 8 && rect.top - mh - 4 > 8
        ? rect.top - mh - 4
        : rect.bottom + 4;
      credRowMenuEl.style.left = Math.round(left) + "px";
      credRowMenuEl.style.top = Math.round(top) + "px";
    };
    document.addEventListener("click", (ev) => {
      if (credRowMenuTrigger && (ev.target === credRowMenuTrigger || credRowMenuTrigger.contains(ev.target))) return;
      if (credRowMenuEl && credRowMenuEl.contains(ev.target)) {
        setTimeout(closeCredRowMenu, 0);
        return;
      }
      closeCredRowMenu();
    });
    function openActDd(dd) {
      if (!dd) return;
      const trig = dd.querySelector(".act-dd-trigger");
      const menu = dd.querySelector(".act-dd-menu");
      if (!trig || !menu) return;
      if (typeof window.__closeAllPopovers === "function") window.__closeAllPopovers("actDd");
      closeAllActDds(dd);
      dd.classList.add("open");
      trig.setAttribute("aria-expanded", "true");
      const rect = trig.getBoundingClientRect();
      menu.style.minWidth = Math.max(172, Math.round(rect.width)) + "px";
      const mw = menu.offsetWidth || 176;
      const mh = menu.offsetHeight || 160;
      const alignRight = dd.getAttribute("data-align") === "right";
      const rawLeft = alignRight ? (rect.right - mw) : rect.left;
      const left = Math.max(8, Math.min(rawLeft, window.innerWidth - mw - 8));
      const top = rect.bottom + 4 + mh > window.innerHeight - 8 && rect.top - mh - 4 > 8
        ? rect.top - mh - 4
        : rect.bottom + 4;
      menu.style.left = Math.round(left) + "px";
      menu.style.top = Math.round(top) + "px";
    }
    document.querySelectorAll(".act-dd").forEach((dd) => {
      const trig = dd.querySelector(".act-dd-trigger");
      if (trig) {
        trig.addEventListener("click", (ev) => {
          ev.stopPropagation();
          if (dd.classList.contains("open")) {
            dd.classList.remove("open");
            trig.setAttribute("aria-expanded", "false");
          } else {
            openActDd(dd);
          }
        });
      }
      dd.querySelectorAll(".act-dd-item").forEach((item) => {
        item.addEventListener("click", () => {
          dd.classList.remove("open");
          if (trig) trig.setAttribute("aria-expanded", "false");
        });
      });
    });

    // Reusable Dropdown Modal for Assigning Account Group (Single & Batch)
    let assignGroupResolver = null;
    function syncAssignGroupNewInputVisibility() {
      const sel = $("assignGroupSelect");
      const wrap = $("assignGroupNewWrap");
      const inp = $("assignGroupNewInput");
      if (!sel || !wrap) return;
      const isNew = sel.value === "__new__";
      wrap.style.display = isNew ? "" : "none";
      if (isNew && inp) setTimeout(() => inp.focus(), 30);
    }
    window.closeAssignGroupModal = (val) => {
      if ($("assignGroupModal")) $("assignGroupModal").classList.remove("open");
      const fn = assignGroupResolver;
      assignGroupResolver = null;
      if (fn) fn(val === undefined ? null : val);
    };
    function openAssignGroupPicker(opts) {
      const modal = $("assignGroupModal");
      const sel = $("assignGroupSelect");
      const newInp = $("assignGroupNewInput");
      if (!modal || !sel) return Promise.resolve(null);
      if ($("assignGroupModalTitle")) $("assignGroupModalTitle").textContent = opts.title || tr("设置账号分组", "Assign Account Group");
      if ($("assignGroupModalDesc")) $("assignGroupModalDesc").textContent = opts.desc || tr("选择目标分组、移回全局池，或直接新建分组并分配。", "Choose an existing group, move back to the global pool, or create a new group.");
      if ($("assignGroupConfirmBtn")) $("assignGroupConfirmBtn").textContent = opts.okText || tr("确认分组", "Apply Group");

      const definedGroups = (accountGroupsCache || []).filter((g) => typeof g === "string" || g.defined !== false);
      const curVal = (opts.currentGroup || "").trim();
      sel.innerHTML = "";
      const addOpt = (value, label) => {
        const o = document.createElement("option");
        o.value = value;
        o.textContent = label;
        sel.appendChild(o);
      };
      addOpt("", tr("未分组（全局凭证池）", "Ungrouped (Global Pool)"));
      const seen = new Set();
      for (const g of definedGroups) {
        const name = typeof g === "string" ? g : g.name;
        if (!name || seen.has(name)) continue;
        seen.add(name);
        const cnt = typeof g === "object" && typeof g.totalAccounts === "number" ? g.totalAccounts : null;
        const suffix = cnt !== null ? tr("（" + cnt + " 个账号）", " (" + cnt + " acct" + (cnt === 1 ? "" : "s") + ")") : "";
        addOpt(name, name + suffix);
      }
      if (curVal && !seen.has(curVal)) {
        addOpt(curVal, curVal);
      }
      addOpt("__new__", tr("+ 新建分组并分配...", "+ Create new group..."));
      sel.value = curVal || "";
      if (newInp) newInp.value = "";
      enhanceSelect(sel);
      syncAssignGroupNewInputVisibility();
      modal.classList.add("open");
      return new Promise((resolve) => {
        assignGroupResolver = resolve;
      });
    }
    if ($("assignGroupSelect")) {
      $("assignGroupSelect").addEventListener("change", syncAssignGroupNewInputVisibility);
    }
    function submitAssignGroupModal() {
      const sel = $("assignGroupSelect");
      const newInp = $("assignGroupNewInput");
      if (!sel) return;
      if (sel.value === "__new__") {
        const name = (newInp ? newInp.value : "").trim();
        if (!name) {
          notify(tr("请输入新分组名称。", "Please enter a new group name."), true);
          if (newInp) newInp.focus();
          return;
        }
        window.closeAssignGroupModal(name);
        return;
      }
      window.closeAssignGroupModal(sel.value || "");
    }
    if ($("assignGroupConfirmBtn")) {
      $("assignGroupConfirmBtn").onclick = () => submitAssignGroupModal();
    }
    if ($("assignGroupNewInput")) {
      $("assignGroupNewInput").addEventListener("keydown", (ev) => {
        if (ev.isComposing || ev.keyCode === 229) return;
        if (ev.key === "Enter") { ev.preventDefault(); submitAssignGroupModal(); }
      });
    }

    if ($("credBatchGroupBtn")) {
      $("credBatchGroupBtn").onclick = async () => {
        const ids = [...selectedCredIds];
        if (!ids.length) return notify(tr("请先勾选要设置分组的凭证。", "Select at least one credential first."), true);
        const next = await openAssignGroupPicker({
          title: tr("批量设置账号分组 (" + ids.length + " 项)", "Set Account Group (" + ids.length + " selected)"),
          desc: tr("将所选 " + ids.length + " 个账号一键归入目标分组，或选「未分组」移回全局池。", "Assign " + ids.length + " selected account(s) to a group, or choose Ungrouped for the global pool."),
          currentGroup: "",
          okText: tr("确认分组", "Apply Group"),
        });
        if (next === null) return;
        try {
          const targetGroup = next.trim() || null;
          const r = await api("/v1/admin/keys/batch", {
            method: "POST",
            body: JSON.stringify({ action: "set-group", slotIds: ids, group: targetGroup }),
          });
          if (Array.isArray(r.groups)) { accountGroupsCache = r.groups; syncGroupDropdowns(); }
          notify(
            targetGroup
              ? tr("已将 " + (r.affected ?? ids.length) + " 个账号归入分组「" + targetGroup + "」。", "Assigned " + (r.affected ?? ids.length) + " account(s) to group '" + targetGroup + "'.")
              : tr("已将 " + (r.affected ?? ids.length) + " 个账号移回未分组。", "Ungrouped " + (r.affected ?? ids.length) + " account(s)."),
          );
          await loadConsoleData("");
        } catch (e) { notify(e.message, true); }
      };
    }

    let batchProxyTargetIds = [];
    function updateBatchProxyPreview() {
      const el = $("batchProxyPreview");
      if (!el) return;
      const n = batchProxyTargetIds.length;
      const raw = $("batchProxyTextarea") ? $("batchProxyTextarea").value : "";
      const lines = raw.split(/\\r?\\n/).map((s) => s.trim()).filter(Boolean);
      if (!lines.length) {
        el.textContent = tr("当前留空：点击确认将清空 " + n + " 个账号的独立代理并切换为直连。", "Empty: confirming will clear proxies on " + n + " account(s) to direct.");
      } else if (lines.length === 1) {
        el.textContent = tr("已识别 1 条代理：将统一应用到全部 " + n + " 个目标账号。", "1 proxy detected: will be applied to all " + n + " target account(s).");
      } else {
        const per = Math.ceil(n / lines.length);
        el.textContent = tr("已识别 " + lines.length + " 条代理：将按轮询均匀分配给 " + n + " 个账号（每条约 " + per + " 个）。", lines.length + " proxies detected: round-robin across " + n + " account(s) (~" + per + " each).");
      }
    }
    if ($("batchProxyTextarea")) {
      $("batchProxyTextarea").addEventListener("input", updateBatchProxyPreview);
    }
    window.closeBatchProxyModal = () => {
      if ($("batchProxyModal")) $("batchProxyModal").classList.remove("open");
      batchProxyTargetIds = [];
    };
    async function submitBatchProxy(proxyUrls) {
      const ids = [...batchProxyTargetIds];
      if (!ids.length) return;
      const isClearing = proxyUrls.length === 1 && proxyUrls[0] === "";
      const confirmBtn = $("batchProxyConfirmBtn");
      const clearBtn = $("batchProxyClearAllBtn");
      if (confirmBtn) confirmBtn.disabled = true;
      if (clearBtn) clearBtn.disabled = true;
      try {
        const r = await api("/v1/admin/keys/batch", {
          method: "POST",
          body: JSON.stringify({ action: "set-proxy", slotIds: ids, proxyUrls }),
        });
        window.closeBatchProxyModal();
        const changedCount = typeof r.changed === "number" ? r.changed : (r.affected ?? ids.length);
        notify(
          isClearing
            ? tr("已清空 " + (r.affected ?? ids.length) + " 个账号的代理并切为直连（实际变更 " + changedCount + " 个），正在后台重建预热池。", "Cleared proxy to direct on " + (r.affected ?? ids.length) + " account(s) (" + changedCount + " changed); rebuilding standby pool.")
            : tr("已为 " + (r.affected ?? ids.length) + " 个账号应用代理配置（" + (proxyUrls.length > 1 ? "按 " + proxyUrls.length + " 条地址轮询分配，" : "") + "实际变更 " + changedCount + " 个）。", "Applied proxy config to " + (r.affected ?? ids.length) + " account(s) (" + (proxyUrls.length > 1 ? "round-robin across " + proxyUrls.length + " URLs, " : "") + changedCount + " changed)."),
        );
        await loadConsoleData("");
      } catch (e) {
        notify(e.message, true);
      } finally {
        if (confirmBtn) confirmBtn.disabled = false;
        if (clearBtn) clearBtn.disabled = false;
      }
    }
    if ($("credBatchProxyBtn")) {
      $("credBatchProxyBtn").onclick = () => {
        const selected = [...selectedCredIds];
        const filterActive = selected.length === 0 && isCredFilterActive();
        const fallbackIds = filterActive
          ? getFilteredCreds().map((k) => k.slotId)
          : (poolSlotsCache || []).filter((k) => k.enabled).map((k) => k.slotId);
        const ids = selected.length ? selected : fallbackIds;
        if (!ids.length) {
          return notify(
            filterActive
              ? tr("当前筛选结果为空，没有可配置代理的账号。", "No matching filtered accounts to update proxy.")
              : tr("请先勾选凭证或至少启用 1 个账号。", "Select credentials or enable at least one account first."),
            true,
          );
        }
        batchProxyTargetIds = ids;
        const scopeLabel = selected.length
          ? tr("已勾选的 " + ids.length + " 个账号", ids.length + " selected account(s)")
          : filterActive
            ? tr("当前筛选展示的 " + ids.length + " 个账号（未勾选时按筛选结果生效）", ids.length + " filtered account(s) (default when none selected)")
            : tr("全部 " + ids.length + " 个已启用账号（未勾选时默认作用于全部启用号）", "all " + ids.length + " enabled account(s) (default when none selected)");
        if ($("batchProxyModalTitle")) {
          $("batchProxyModalTitle").textContent = tr("批量设置代理 (" + ids.length + " 项)", "Batch Set Proxy (" + ids.length + ")");
        }
        if ($("batchProxyModalDesc")) {
          $("batchProxyModalDesc").innerHTML = tr(
            "作用范围：<strong>" + esc(scopeLabel) + "</strong>。<br/>输入 1 行统一设置；输入多行（每行一个，可填 <code>direct</code> / <code>直连</code> 混排）自动轮询均匀分配；留空或点左下角按钮一键清空改为直连。",
            "Scope: <strong>" + esc(scopeLabel) + "</strong>.<br/>Enter 1 URL to apply to all, or multiple lines (use <code>direct</code> to mix direct connections) for automatic round-robin; leave empty or click Clear to Direct."
          );
        }
        if ($("batchProxyTextarea")) $("batchProxyTextarea").value = "";
        updateBatchProxyPreview();
        if ($("batchProxyModal")) $("batchProxyModal").classList.add("open");
        setTimeout(() => { if ($("batchProxyTextarea")) $("batchProxyTextarea").focus(); }, 30);
      };
    }
    if ($("batchProxyConfirmBtn")) {
      $("batchProxyConfirmBtn").onclick = async () => {
        const raw = $("batchProxyTextarea") ? $("batchProxyTextarea").value : "";
        const lines = raw.split(/\\r?\\n/).map((s) => s.trim()).filter(Boolean);
        if (!lines.length) {
          const n = batchProxyTargetIds.length;
          const ok = await uiConfirm({
            title: tr("确认清空代理为直连", "Confirm Clear Proxies to Direct"),
            desc: tr("输入框为空，确认清空这 " + n + " 个账号的独立出口代理并切换为直连吗？", "Textarea is empty. Clear per-account proxies on " + n + " account(s) and switch to direct?"),
            okText: tr("确认清空", "Clear to Direct"),
          });
          if (!ok) return;
          void submitBatchProxy([""]);
          return;
        }
        void submitBatchProxy(lines);
      };
    }
    if ($("batchProxyClearAllBtn")) {
      $("batchProxyClearAllBtn").onclick = async () => {
        const n = batchProxyTargetIds.length;
        const ok = await uiConfirm({
          title: tr("一键清空代理为直连", "Clear Proxies to Direct"),
          desc: tr("确认清空这 " + n + " 个账号的独立出口代理并切换为直连吗？不会中断正在生成的对话。", "Clear per-account proxies on " + n + " account(s) and switch to direct? Active streams will not be interrupted."),
          okText: tr("确认清空", "Clear to Direct"),
        });
        if (!ok) return;
        void submitBatchProxy([""]);
      };
    }

    function renderGroupsModalList() {
      const box = $("groupsModalList");
      if (!box) return;
      const list = accountGroupsCache || [];
      if (!list.length) {
        box.innerHTML = '<div style="padding:18px;text-align:center;color:var(--fg-muted);font-size:12px;border:1px dashed var(--border);border-radius:6px;">' + esc(tr("暂未创建账号分组，请在上方输入名称创建。", "No account groups yet. Create one above.")) + '</div>';
        return;
      }
      box.innerHTML = list.map((g) => {
        const isOrphaned = g.defined === false && (g.boundKeys || 0) > 0;
        const metaText = isOrphaned
          ? tr("已删分组 · 仍有 " + g.boundKeys + " 个子密钥绑定（请求将严格返回 503，需解绑或重建）", "Deleted group · " + g.boundKeys + " sub-key(s) still bound (returns 503 until rebound)")
          : tr("账号 ", "Accounts ") + g.enabledAccounts + "/" + g.totalAccounts + tr("（健康 ", " (healthy ") + g.healthyAccounts + tr("）· 绑定子密钥 ", ") · Bound keys ") + (g.boundKeys || 0);
        const actionsHtml = isOrphaned
          ? '<button type="button" class="btn-xs" data-click="recreateOrphanGroupUi" data-arg="' + esc(g.name) + '">' + esc(tr("重建分组", "Recreate")) + '</button>' +
            '<button type="button" class="btn-xs" data-click="jumpToClientKeysFromGroups">' + esc(tr("去解绑", "Sub-Keys")) + '</button>'
          : '<button type="button" class="btn-xs" data-click="renameAccountGroupUi" data-arg="' + esc(g.name) + '">' + esc(tr("重命名", "Rename")) + '</button>' +
            '<button type="button" class="btn-xs btn-danger" data-click="deleteAccountGroupUi" data-arg="' + esc(g.name) + '">' + esc(tr("删除", "Delete")) + '</button>';
        return '<div style="display:flex;align-items:center;justify-content:space-between;gap:10px;padding:10px 12px;border:1px solid ' + (isOrphaned ? 'rgba(245,158,11,0.45)' : 'var(--border)') + ';border-radius:6px;background:var(--subtle);">' +
          '<div style="min-width:0;flex:1;">' +
            '<div style="display:flex;align-items:center;gap:6px;min-width:0;">' +
              '<span style="font-weight:600;font-size:13px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;" title="' + esc(g.name) + '">' + esc(g.name) + '</span>' +
              (isOrphaned ? '<span class="tag tag-warn">' + esc(tr("孤立绑定", "Orphaned")) + '</span>' : '') +
            '</div>' +
            '<div class="mono" style="font-size:11px;color:var(--fg-muted);margin-top:3px;">' + esc(metaText) + '</div>' +
          '</div>' +
          '<div style="display:flex;gap:6px;flex-shrink:0;">' + actionsHtml + '</div>' +
        '</div>';
      }).join("");
    }
    window.closeGroupsModal = () => { if ($("groupsModal")) $("groupsModal").classList.remove("open"); };
    window.jumpToClientKeysFromGroups = () => {
      window.closeGroupsModal();
      const btn = document.querySelector('.nav-item[data-tab="clientkeys"]');
      if (btn) btn.click();
    };
    window.recreateOrphanGroupUi = async (name) => {
      try {
        const r = await api("/v1/admin/groups", { method: "POST", body: JSON.stringify({ name }) });
        accountGroupsCache = r.groups || [];
        syncGroupDropdowns();
        renderGroupsModalList();
        notify(tr("已重建分组「" + r.name + "」，请为其分配上游账号。", "Recreated group '" + r.name + "'. Assign accounts to restore traffic."));
      } catch (e) { notify(e.message, true); }
    };
    async function refreshGroupsFromApi() {
      const r = await api("/v1/admin/groups");
      accountGroupsCache = r.groups || [];
      syncGroupDropdowns();
      renderGroupsModalList();
    }
    if ($("credManageGroupsBtn")) {
      $("credManageGroupsBtn").onclick = async () => {
        try { await refreshGroupsFromApi(); } catch (e) { notify(e.message, true); }
        if ($("newGroupNameInput")) $("newGroupNameInput").value = "";
        if ($("groupsModal")) $("groupsModal").classList.add("open");
      };
    }
    if ($("newGroupNameInput")) {
      $("newGroupNameInput").onkeydown = (ev) => {
        if (ev.isComposing || ev.keyCode === 229) return;
        if (ev.key === "Enter") {
          ev.preventDefault();
          if ($("createGroupSubmitBtn") && !$("createGroupSubmitBtn").disabled) $("createGroupSubmitBtn").click();
        }
      };
    }
    if ($("createGroupSubmitBtn")) {
      $("createGroupSubmitBtn").onclick = async () => {
        const btn = $("createGroupSubmitBtn");
        if (btn.disabled) return;
        const name = ($("newGroupNameInput") ? $("newGroupNameInput").value : "").trim();
        if (!name) return notify(tr("请输入分组名称。", "Please enter a group name."), true);
        btn.disabled = true;
        try {
          const r = await api("/v1/admin/groups", { method: "POST", body: JSON.stringify({ name }) });
          accountGroupsCache = r.groups || [];
          syncGroupDropdowns();
          renderGroupsModalList();
          if ($("newGroupNameInput")) $("newGroupNameInput").value = "";
          notify(tr("已创建分组「" + r.name + "」。", "Created group '" + r.name + "'."));
        } catch (e) { notify(e.message, true); }
        finally { btn.disabled = false; }
      };
    }
    window.renameAccountGroupUi = async (oldName) => {
      const next = await uiPrompt({
        title: tr("重命名分组 · " + oldName, "Rename Group · " + oldName),
        desc: tr("重命名后，组内所有账号与绑定该分组的子密钥会自动同步更新。", "All accounts and sub-keys bound to this group will be updated automatically."),
        value: oldName,
        okText: tr("保存名称", "Rename"),
      });
      if (next === null || !next.trim() || next.trim() === oldName) return;
      try {
        const r = await api("/v1/admin/groups/" + encodeURIComponent(oldName), {
          method: "PATCH",
          body: JSON.stringify({ name: next.trim() }),
        });
        accountGroupsCache = r.groups || [];
        syncGroupDropdowns();
        renderGroupsModalList();
        notify(tr("已将分组重命名为「" + r.newName + "」。", "Renamed group to '" + r.newName + "'."));
        await Promise.all([loadConsoleData(""), loadClientKeys()]);
      } catch (e) { notify(e.message, true); }
    };
    window.deleteAccountGroupUi = async (name) => {
      const ok = await uiConfirm({
        title: tr("删除分组 · " + name, "Delete Group · " + name),
        desc: tr("删除分组不会删除账号，但会将组内账号移回未分组；已绑定该分组的子密钥在重新绑定前将无法调度任何账号（绝不回退全局池）。", "Accounts in this group will be ungrouped (not deleted). Sub-keys bound to this group will fail with 503 until rebound (never falls back to global pool)."),
        okText: tr("确认删除", "Delete"),
        danger: true,
      });
      if (!ok) return;
      try {
        const r = await api("/v1/admin/groups/" + encodeURIComponent(name), { method: "DELETE" });
        accountGroupsCache = r.groups || [];
        syncGroupDropdowns();
        renderGroupsModalList();
        notify(tr("已删除分组「" + name + "」。", "Deleted group '" + name + "'."));
        await loadConsoleData("");
      } catch (e) { notify(e.message, true); }
    };
    if ($("credBatchRecheckBtn")) {
      $("credBatchRecheckBtn").onclick = async () => {
        if (activeCredBatch) return;
        const filterActive = isCredFilterActive();
        const scopeSlots = filterActive ? getFilteredCreds() : poolSlotsCache;
        const isRecheckable = (s) => {
          if (!s.enabled && !s.autoDisabledKind) return false;
          if (classifySlotStatus(s) === "account_suspended") return false;
          return true;
        };
        const recheckableSlots = scopeSlots.filter(isRecheckable);
        const abnormalIds = recheckableSlots
          .filter((s) => !s.enabled || s.lastSyncError || s.cooldownRemainingMs > 0)
          .map((s) => s.slotId);
        const rawIds = selectedCredIds.size > 0
          ? [...selectedCredIds]
          : (abnormalIds.length ? abnormalIds : recheckableSlots.map((s) => s.slotId));
        const ids = sortTargetIdsByVisualOrder(rawIds);
        if (!ids.length) {
          return notify(filterActive ? tr("当前筛选结果为空，没有可检测的凭证。", "No matching credentials to check.") : tr("当前没有可检测的凭证。", "No credentials to check."), true);
        }
        const ok = await uiConfirm({
          title: tr("重测并复活凭证 (" + ids.length + " 项)", "Recheck & Revive (" + ids.length + " accounts)"),
          desc: tr("确认按 5 个一批依次对这 " + ids.length + " 条凭证清除冷却、尝试重新激活并检测上游连通性吗？（仍返回 401/403 的账号会自动重新熔断停用，中途可随时点停止）", "Progressively clear cooldowns, re-activate, and probe upstream health in batches of 5 for " + ids.length + " credential(s)? Accounts still returning 401/403 will be auto-disabled again."),
          okText: tr("开始重测", "Recheck Now")
        });
        if (!ok || activeCredBatch) return;
        activeCredBatch = { kind: "recheck", total: ids.length, done: 0, cancelled: false, abortController: new AbortController() };
        ids.forEach((id) => queuedSyncIds.add(id));
        syncCredBatchHeaderUi();
        setCredPanelLoading();
        renderCredTable();
        let totalOk = 0;
        let totalFailed = 0;
        let hardErr = "";
        let wasCancelled = false;
        let doneCount = 0;
        try {
          for (let offset = 0; offset < ids.length; offset += CRED_BATCH_SIZE) {
            if (!activeCredBatch || activeCredBatch.cancelled) break;
            const chunk = ids.slice(offset, offset + CRED_BATCH_SIZE);
            chunk.forEach((id) => {
              queuedSyncIds.delete(id);
              busySyncIds.add(id);
            });
            syncCredBatchHeaderUi();
            setCredPanelLoading();
            renderCredTable();
            try {
              const r = await api("/v1/admin/keys/batch", {
                method: "POST",
                body: JSON.stringify({ action: "recheck", slotIds: chunk }),
                signal: activeCredBatch && activeCredBatch.abortController ? activeCredBatch.abortController.signal : undefined,
              });
              totalOk += Number(r.okCount || 0);
              totalFailed += Number(r.failedCount || 0);
              if (Array.isArray(r.groups)) {
                accountGroupsCache = r.groups;
                syncGroupDropdowns();
              }
              if (Array.isArray(r.keyPool)) {
                poolSlotsCache = r.keyPool;
                updateAccountFilterDropdown(poolSlotsCache);
              }
              chunk.forEach((id) => busySyncIds.delete(id));
              markSlotsJustDone(chunk);
              if (activeCredBatch) activeCredBatch.done += chunk.length;
              syncCredBatchHeaderUi();
              setCredPanelLoading();
              renderCredTable();
            } catch (chunkErr) {
              chunk.forEach((id) => busySyncIds.delete(id));
              if ((chunkErr && chunkErr.name === "AbortError") || (activeCredBatch && activeCredBatch.cancelled)) break;
              hardErr = chunkErr && chunkErr.message ? chunkErr.message : String(chunkErr);
              break;
            }
          }
        } finally {
          wasCancelled = Boolean(activeCredBatch && activeCredBatch.cancelled);
          doneCount = activeCredBatch ? activeCredBatch.done : 0;
          busySyncIds.clear();
          queuedSyncIds.clear();
          activeCredBatch = null;
          syncCredBatchHeaderUi();
          setCredPanelLoading();
          renderCredTable();
        }
        void loadConsoleData("");
        if (hardErr) {
          notify(hardErr, true);
        } else if (wasCancelled) {
          notify(
            tr(
              "已停止后续重测：已完成 " + doneCount + " / " + ids.length + " 个账号（正常 " + totalOk + " 个" + (totalFailed > 0 ? "，异常 " + totalFailed + " 个" : "") + "）。",
              "Recheck stopped: " + doneCount + " / " + ids.length + " checked (" + totalOk + " healthy" + (totalFailed > 0 ? ", " + totalFailed + " failed" : "") + ")."
            )
          );
        } else {
          notify(
            totalFailed > 0
              ? tr("批量检测完成：" + totalOk + " 个正常，" + totalFailed + " 个异常/停用。", "Checked: " + totalOk + " healthy, " + totalFailed + " failed.")
              : tr("批量检测完成：" + totalOk + " 个账号全部正常。", "Checked: " + totalOk + " healthy."),
            totalFailed > 0 && totalOk === 0
          );
        }
      };
    }

    function bindSnippetCopy(btnId, preId) {
      const btn = $(btnId);
      if (!btn) return;
      btn.onclick = async () => {
        const text = $(preId) ? $(preId).textContent : "";
        if (!text) return;
        const orig = btn.dataset.origLabel || btn.textContent;
        btn.dataset.origLabel = orig;
        const ok = await copyPlainText(text);
        if (ok) {
          btn.textContent = tr("✓ 已复制", "✓ Copied");
          notify(tr("已复制接入配置到剪贴板。", "Snippet copied."));
          setTimeout(() => { btn.textContent = orig; }, 2000);
        } else {
          notify(tr("复制失败，请手动选中复制。", "Copy failed."), true);
        }
      };
    }
    bindSnippetCopy("copyShareSnippetBtn", "snippetShare");
    bindSnippetCopy("copyOpenaiSnippetBtn", "snippetOpenai");
    bindSnippetCopy("copyClaudeSnippetBtn", "snippetClaude");
`;
