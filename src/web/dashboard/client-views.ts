/**
 * Dashboard secondary views fragment: real-time request logs & chat-block inspector drawer,
 * model access control table & batch toggles, and client gateway sub-keys management.
 */
export const DASHBOARD_CLIENT_VIEWS_SCRIPT = `    // ==================== REQUEST LOGS & CHAT-BLOCK INSPECTOR ====================
    function execModeLabel(mode) {
      if (mode === "incognito") return tr("无痕隐私", "Incognito");
      if (mode === "cloud") return tr("云端留存", "Cloud Saved");
      if (mode === "parked_tool_resume") return tr("增量续跑", "Incremental");
      if (mode === "warm_incremental") return tr("增量复用", "Incremental");
      if (mode === "fresh") return tr("标准会话", "Standard");
      return "—";
    }

    function convDotIdx(conv) {
      let h = 2166136261;
      const s = String(conv || "");
      for (let i = 0; i < s.length; i++) {
        h ^= s.charCodeAt(i);
        h = Math.imul(h, 16777619);
      }
      return (h >>> 0) % 8;
    }

    function renderLogsTable() {
      const accFilter = $("logAccountFilter").value;
      const typeFilter = $("logFilterSelect").value;
      const kw = $("logSearchInput").value.trim().toLowerCase();

      const filtered = logsCache.filter((r) => {
        if (accFilter !== "all" && r.slotId !== accFilter) return false;
        if (typeFilter === "running" && r.status !== "running") return false;
        if (typeFilter === "tools" && !(r.emittedToolCallsCount > 0 || r.execMode === "parked_tool_resume")) return false;
        if (typeFilter === "thinking" && !r.hasThinking) return false;
        if (typeFilter === "error" && (r.status !== "error" || Number(r.httpStatus) === 499)) return false;
        if (typeFilter === "aborted" && !(r.status === "error" && Number(r.httpStatus) === 499)) return false;
        if (kw) {
          const conv = String((r.fingerprint && r.fingerprint.conversation) || "").toLowerCase();
          const hay = (r.requestedModel + " " + (r.accountLabel || "") + " " + (r.accountGroup || "") + " " + (r.maskedKey || "") + " " + (r.clientKeyName || "") + " " + (r.client || "") + " " + (r.userAgent || "") + (conv ? (" " + conv + " #" + conv) : "")).toLowerCase();
          if (!hay.includes(kw)) return false;
        }
        return true;
      });
      $("navLogCount").textContent = logsCache.length;
      const logFilterActive = accFilter !== "all" || typeFilter !== "all" || kw.length > 0;
      if ($("logResetFiltersBtn")) $("logResetFiltersBtn").style.display = logFilterActive ? "inline-flex" : "none";
      if ($("logFilterSummary")) {
        $("logFilterSummary").textContent = logFilterActive
          ? tr("筛选出 " + filtered.length + " / " + logsCache.length + " 条", "Showing " + filtered.length + " / " + logsCache.length)
          : tr("共 " + logsCache.length + " 条", logsCache.length + " logs");
      }

      $("logsTableBody").innerHTML = filtered.length ? filtered.map((r) => {
        const stHtml = r.status === "running"
          ? '<span class="status-line" style="color:var(--warn);"><span class="dot dot-pulse"></span>' + esc(tr("生成中", "Running")) + '</span>'
          : r.status === "error"
            ? (Number(r.httpStatus) === 499
              ? '<span class="status-line" style="color:var(--fg-muted);" title="' + esc(tr("客户端主动断开连接（如测活探针首包断连或取消生成），非网关故障", "Client closed connection early (e.g. health probe or user cancelled), not a gateway error")) + '"><span class="dot dot-off"></span>499</span>'
              : '<span class="status-line" style="color:var(--err);"><span class="dot dot-err"></span>' + r.httpStatus + '</span>')
            : '<span class="status-line"><span class="dot dot-ok"></span>200</span>';

        const modeBadge = renderModePillHtml(r.execMode);

        const m = r.metrics || {};
        const ctxWin = Number(m.contextWindow || 0);
        const ctxTot = Number(m.totalTokens || 0) || ((m.inputTokens || 0) + (m.outputTokens || 0) + (m.cacheReadTokens || 0) + (m.cacheWriteTokens || 0));
        const ctxPct = typeof m.contextPercent === "number" && Number.isFinite(m.contextPercent) && m.contextPercent > 0
          ? m.contextPercent
          : (ctxWin > 0 && ctxTot > 0 ? Math.round((ctxTot / ctxWin) * 1000) / 10 : null);
        const fmtCtxWinShort = (w) => {
          const n = Number(w || 0);
          if (!n) return "";
          if (n >= 1000000 && n % 1000000 === 0) return (n / 1000000) + "M";
          if (n >= 1000000) return (n / 1000000).toFixed(1) + "M";
          if (n >= 1000) return Math.round(n / 1000) + "K";
          return String(n);
        };

        const sigItems = [];
        if (ctxPct != null && Number.isFinite(ctxPct) && (ctxWin > 0 || ctxTot > 0)) {
          const displayPct = Math.min(100, Math.max(0, ctxPct));
          const lvl = displayPct >= 80 ? " err" : displayPct >= 65 ? " warn" : "";
          const ringCirc = 34.56;
          const clampedPct = Math.min(100, Math.max(2, displayPct));
          const ringOffset = (ringCirc * (1 - clampedPct / 100)).toFixed(2);
          const ctxTitle = tr("上下文窗口占用 ", "Context Window ") + displayPct.toFixed(1) + '%' + (ctxWin > 0 ? (' / ' + fmtCtxWinShort(ctxWin)) : '') + (ctxTot > 0 ? (' (' + fmt(ctxTot) + ' tokens)') : '') + (displayPct >= 80 ? tr(" · 建议新开线程", " · Consider new thread") : "");
          sigItems.push(
            '<span class="ctx-meter mono' + lvl + '" title="' + esc(ctxTitle) + '">' +
              '<svg class="ctx-ring" viewBox="0 0 16 16" aria-hidden="true">' +
                '<circle class="ctx-ring-bg" cx="8" cy="8" r="5.5"/>' +
                '<circle class="ctx-ring-fg" cx="8" cy="8" r="5.5" stroke-dasharray="34.56" stroke-dashoffset="' + ringOffset + '" transform="rotate(-90 8 8)"/>' +
              '</svg>' +
              '<span>' + displayPct.toFixed(1) + '%</span>' +
            '</span>'
          );
        }
        if (r.emittedToolCallsCount > 0) {
          const callTip = tr("本轮实际调用 " + r.emittedToolCallsCount + " 次工具" + (r.toolCount > 0 ? ("（共挂载 " + r.toolCount + " 个）") : ""), "Invoked " + r.emittedToolCallsCount + " tool(s) this turn" + (r.toolCount > 0 ? (" (" + r.toolCount + " attached)") : ""));
          sigItems.push('<span class="pill" title="' + esc(callTip) + '">' + esc(tr("调用 ×", "Calls ×")) + r.emittedToolCallsCount + '</span>');
        }
        if (r.hasThinking) sigItems.push('<span class="pill">' + esc(tr("思考", "Think") + (r.thinkingEffort && r.thinkingEffort !== "off" ? " " + r.thinkingEffort : "")) + '</span>');
        if (r.warmFallbackToCold) sigItems.push('<span class="pill pill-warn">' + esc(tr("热转冷", "Warm→Cold")) + '</span>');
        if (r.usedDefaultSystemAgent) sigItems.push('<span class="pill pill-warn">' + esc(tr("未绑Agent", "Default Agent")) + '</span>');

        const acctMetaParts = [];
        if (modeBadge) acctMetaParts.push(modeBadge);
        if (r.usedProxy) acctMetaParts.push('<span>' + esc(tr("代理", "Proxy")) + '</span>');
        if (r.accountGroup) acctMetaParts.push('<span>' + esc(tr("组:", "Grp:") + r.accountGroup) + '</span>');
        if (r.accountFailoverCount > 0) acctMetaParts.push('<span style="color:var(--warn);">' + esc(tr("切号×", "Failover ×") + r.accountFailoverCount) + '</span>');

        const ctxSubParts = [];
        if (r.outputChars > 0) ctxSubParts.push(esc(tr("输出 ", "Out ") + fmt(r.outputChars) + tr(" 字", " ch")));
        if (r.toolCount > 0 && r.emittedToolCallsCount === 0) ctxSubParts.push(esc(r.toolCount + tr(" 工具", " tools")));
        if (ctxSubParts.length === 0) ctxSubParts.push(esc(tr("上下文 ", "Ctx ") + fmt(r.transcriptTotalChars || 0) + tr(" 字", " ch")));
        const convRaw = (r.fingerprint && r.fingerprint.conversation) ? String(r.fingerprint.conversation).trim() : "";
        if (convRaw) {
          const convShort = convRaw.length > 8 ? convRaw.slice(0, 8) : convRaw;
          const isConvActive = kw === ("#" + convRaw.toLowerCase()) || kw === convRaw.toLowerCase();
          const convTip = isConvActive
            ? tr("当前已按此会话筛选 · 点击取消筛选", "Filtering by this session · click to clear")
            : tr("会话指纹 #" + convRaw + " · 点击一键筛选同会话请求", "Session #" + convRaw + " · click to filter same-session requests");
          ctxSubParts.unshift(
            '<button type="button" class="conv-hash-chip mono' + (isConvActive ? ' active' : '') + '" data-click="filterLogByConv" data-arg="' + esc(convRaw) + '" title="' + esc(convTip) + '"><span class="conv-dot conv-dot-' + convDotIdx(convRaw) + '" aria-hidden="true"></span>#' + esc(convShort) + '</button>'
          );
        }

        const routedShort = m.resolvedModel ? String(m.resolvedModel).replace(/^us\\.anthropic\\./, "") : "";
        const routedCls = routedShort.toLowerCase().includes("opus")
          ? "routed-opus"
          : routedShort.toLowerCase().includes("sonnet")
            ? "routed-sonnet"
            : routedShort.toLowerCase().includes("haiku")
              ? "routed-haiku"
              : "routed-other";
        const routedPillHtml = routedShort ? '<span class="routed-pill ' + routedCls + '">→ ' + esc(routedShort) + '</span>' : '';
        const acctTitle = r.accountLabel || r.maskedKey || "—";

        return '<tr class="clickable-row" data-click="openTrace" data-arg="' + esc(r.id) + '">' +
          '<td class="mono" style="white-space:nowrap;color:var(--fg-muted);">' + new Date(r.startedAt).toLocaleTimeString() + '</td>' +
          '<td>' + stHtml + '</td>' +
          '<td><div class="cell-stack"><div class="mono" style="font-weight:500;">' + esc(r.requestedModel) + routedPillHtml + '</div>' +
            '<div style="font-size:11px;color:var(--fg-faint);">' + esc(r.protocol) + (r.stream ? ' · SSE' : ' · JSON') + (r.client ? (' · ' + esc(r.client)) : '') + (r.clientKeyName ? (' · ' + esc(r.clientKeyName)) : '') + (r.clientIp ? (' · ' + esc(r.clientIp)) : '') + '</div></div></td>' +
          '<td><div class="cell-stack">' +
            '<div class="acct-cell-name" title="' + esc(acctTitle) + '">' + esc(acctTitle) + '</div>' +
            (acctMetaParts.length ? '<div class="cell-meta-line">' + acctMetaParts.join('<span class="meta-dot">·</span>') + '</div>' : '') +
          '</div></td>' +
          '<td style="max-width:260px;white-space:normal;"><div class="cell-stack">' +
            (sigItems.length ? '<div class="sig-row">' + sigItems.join("") + '</div>' : '') +
            '<div class="cell-meta-line">' + ctxSubParts.join('<span class="meta-dot">·</span>') + '</div>' +
          '</div></td>' +
          renderLatencyCellHtml(r.ttftMs, r.durationMs) +
          renderTokenCellHtml(m.inputTokens, m.cacheReadTokens, m.cacheWriteTokens, m.outputTokens) +
        '</tr>';
      }).join("") : '<tr><td colspan="7" style="text-align:center;color:var(--fg-muted);padding:32px;">' + esc(logsCache.length === 0 ? tr('当前暂无内存实时日志（服务重启会清空内存日志；历史累计与最近 10 条请求见「总览监控」）', 'No in-memory logs yet (restarts clear memory logs; historical stats & latest 10 requests remain in Overview)') : tr('当前筛选条件下无匹配日志', 'No matching request logs')) + '</td></tr>';
    }

    window.filterLogByConv = (conv) => {
      const target = String(conv || "").trim();
      if (!target) return;
      const inp = $("logSearchInput");
      if (!inp) return;
      const cur = inp.value.trim().toLowerCase();
      const token = "#" + target;
      if (cur === token.toLowerCase() || cur === target.toLowerCase()) {
        inp.value = "";
      } else {
        inp.value = token;
      }
      if (openTraceId) window.closeTraceDrawer();
      renderLogsTable();
    };

    async function fetchLogs() {
      try {
        const data = await api("/v1/admin/logs");
        logsCache = data.logs || [];
        renderLogsTable();
        if (openTraceId) {
          const detail = await api("/v1/admin/logs/" + openTraceId).catch(() => null);
          if (detail) {
            openTraceDetail = detail;
            renderDrawerContent();
          }
        }
      } catch {}
    }

    window.openTrace = async (id) => {
      openTraceId = id;
      $("traceDrawer").classList.add("open");
      $("drTitle").textContent = tr("加载中 ", "Loading ") + id + "...";
      $("drBody").innerHTML = '<div style="color:var(--fg-muted);">' + esc(tr("正在读取...", "Loading...")) + '</div>';
      try {
        openTraceDetail = await api("/v1/admin/logs/" + id);
        renderDrawerContent();
      } catch (e) {
        $("drBody").innerHTML = '<div style="color:var(--err);">' + esc(tr("读取失败: ", "Failed to load: ")) + esc(e.message) + '</div>';
      }
    };

    window.closeTraceDrawer = () => {
      openTraceId = null;
      openTraceDetail = null;
      $("traceDrawer").classList.remove("open");
    };

    $("drRefreshBtn").onclick = async () => {
      if (!openTraceId) return;
      await window.openTrace(openTraceId);
      notify(tr("已刷新请求详情。", "Request detail refreshed."));
    };

    function renderDrawerContent() {
      const d = openTraceDetail;
      if (!d) return;
      const m = d.metrics || {};
      const dur = d.durationMs != null ? (d.durationMs / 1000).toFixed(2) + "s" : tr("进行中", "Running");
      const ttft = d.ttftMs != null ? (d.ttftMs / 1000).toFixed(2) + "s" : "—";
      $("drTitle").textContent = d.requestedModel + " · " + (d.status === "running" ? tr("生成中...", "Running...") : ("HTTP " + d.httpStatus));
      $("drSubtitle").textContent = d.id + " · " + new Date(d.startedAt).toLocaleString() + " · " + (d.accountLabel || d.maskedKey || "—") + (d.clientIp ? " · IP " + d.clientIp : "");

      const sentChars = d.upstreamSentChars || 0;
      const totalChars = d.transcriptTotalChars || 0;
      const savedNote = (d.execMode === "parked_tool_resume" || d.execMode === "warm_incremental")
        ? (tr('仅发增量 ', 'Sent delta ') + fmt(sentChars) + tr(' 字 (客户端带全量 ', ' ch (skipped ') + fmt(totalChars) + tr(' 字未重传)', ' ch full context)'))
        : (tr('全量发送 ', 'Full send ') + fmt(sentChars) + tr(' 字', ' ch'));
      const fp = d.fingerprint || {};
      const row = (k, v) => '<div class="kv-item"><span>' + k + '</span><strong class="mono">' + v + '</strong></div>';
      const tools = d.toolNames || [];

      const fmtCtxWin = (w) => {
        const n = Number(w || 0);
        if (!n) return "";
        if (n >= 1000000 && n % 1000000 === 0) return (n / 1000000) + "M";
        if (n >= 1000000) return (n / 1000000).toFixed(1) + "M";
        if (n >= 1000) return Math.round(n / 1000) + "K";
        return String(n);
      };
      const ctxWin = Number(m.contextWindow || 0);
      const ctxTot = Number(m.totalTokens || 0) || ((m.inputTokens || 0) + (m.outputTokens || 0) + (m.cacheReadTokens || 0) + (m.cacheWriteTokens || 0));
      const ctxPct = typeof m.contextPercent === "number"
        ? m.contextPercent
        : (ctxWin > 0 && ctxTot > 0 ? Math.round((ctxTot / ctxWin) * 1000) / 10 : null);
      const ctxRowHtml = (ctxWin > 0 && ctxPct != null)
        ? row(
            esc(tr('上游上下文水位', 'Upstream Context')),
            '<span style="color:' + (ctxPct >= 80 ? 'var(--err)' : ctxPct >= 65 ? 'var(--warn)' : 'inherit') + ';">' +
              esc(ctxPct.toFixed(1) + '% / ' + fmtCtxWin(ctxWin) + ' (' + fmtTok(ctxTot) + ')' + (ctxPct >= 80 ? tr(' · 下轮自动换新线程', ' · rotates next turn') : '')) +
            '</span>'
          )
        : '';

      const fallbackEvents = [];
      if (d.warmFallbackToCold) fallbackEvents.push(tr('热会话失效回退冷重放', 'Warm thread fell back to cold replay'));
      if (d.accountFailoverCount > 0) fallbackEvents.push(tr('跨号故障切换 ×' + d.accountFailoverCount, 'Account failover ×' + d.accountFailoverCount));
      if (d.usedDefaultSystemAgent) fallbackEvents.push(tr('未绑定 Custom Agent（回落默认助手）', 'No custom Agent (default SYSTEM assistant)'));
      const fallbackHtml = fallbackEvents.length
        ? row(esc(tr('回退与异常处理', 'Fallbacks & Notices')), '<span style="color:var(--warn);">' + esc(fallbackEvents.join(' · ')) + '</span>')
        : '';

      const isClientAbort = Number(d.httpStatus) === 499 || /request aborted by client|client closed request/i.test(String(d.errorMessage || ""));
      const buildErrorDiagHtml = (errMsg) => {
        if (isClientAbort) {
          return '<div class="diag-banner info"><strong>' + esc(tr("状态说明：客户端主动断开连接 (HTTP 499)", "Notice: Client Closed Connection (HTTP 499)")) + '</strong>' +
            esc(tr("客户端在响应完成前主动关闭了连接（常见于聚合平台测活探针收到首包后断连，或用户手动停止生成）。此状态属客户端侧正常中断，非网关或上游账号故障。", "The client closed the connection before completion (commonly from health probes disconnecting after first token or a user cancelling generation). This is normal client-side behavior, not a gateway or upstream failure.")) + '</div>';
        }
        if (!errMsg) return "";
        const em = String(errMsg);
        if (/sso-oauth:CreateToken|anonymous is not authorized to perform:\\s*sso-oauth|account\\s+(?:is\\s+)?(?:suspended|on\\s+hold)/i.test(em)) {
          return '<div class="diag-banner err"><strong>' + esc(tr("诊断结论：AWS 账户已风控冻结 (Account on Hold)", "Diagnosis: AWS Account Suspended / On Hold")) + '</strong>' +
            esc(tr("AWS 已撤销该账号的 OIDC 令牌签发权限（403 sso-oauth:CreateToken），无法通过重新登录救活。网关已自动永久停用该账号，建议在「凭证与额度池」直接删除。", "AWS revoked OIDC token minting for this account (403 sso-oauth:CreateToken). It cannot be refreshed—the gateway auto-disabled it and you can safely delete it in Credentials.")) + '</div>';
        }
        if (/invalid_grant|invalid refresh token/i.test(em)) {
          return '<div class="diag-banner warn"><strong>' + esc(tr("诊断结论：OAuth 刷新令牌已失效 (400 invalid_grant)", "Diagnosis: OAuth Refresh Token Revoked (400 invalid_grant)")) + '</strong>' +
            esc(tr("该账号密码可能已变更或授权已吊销，但账户本身通常完好。请在「凭证与额度池」点击该行的「重新授权救活」即可恢复。", "The refresh token expired or was revoked, though the account itself is usually intact. Click Re-authorize on that row in Credentials to recover.")) + '</div>';
        }
        if (/content_filter|content moderation/i.test(em)) {
          return '<div class="diag-banner warn"><strong>' + esc(tr("诊断结论：触发上游内容审核拦截", "Diagnosis: Triggered Upstream Content Filter")) + '</strong>' +
            esc(tr("上游 AWS Quick 拒绝了本次内容，建议用户自行调整提问措辞、新开会话，或在「路由与亲和策略」将系统提示词兼容模式切为「白名单瘦身」。", "AWS Quick blocked this reply. Rephrase your prompt, start a new session, or switch System Prompt Compatibility to Whitelist Diet in Routing & Affinity.")) + '</div>';
        }
        if (/429|rate limit|throttl|quota/i.test(em)) {
          return '<div class="diag-banner warn"><strong>' + esc(tr("诊断结论：触发上游限流或额度耗尽", "Diagnosis: Upstream Rate Limit or Quota Exhausted")) + '</strong>' +
            esc(tr("账号已进入短时冷却或等待周期重置；若配置了多账号，新请求会自动切往其他健康账号。", "Account entered cooldown or is awaiting quota reset. Subsequent requests automatically fail over to other healthy accounts.")) + '</div>';
        }
        return "";
      };

      $("drBody").innerHTML =
        '<div class="kv-grid">' +
          '<div class="kv-item"><span>' + esc(tr('执行模式 & 网络实发', 'Execution Mode & Payload')) + '</span><strong>' + esc(execModeLabel(d.execMode)) + '</strong><span style="margin-top:2px;">' + esc(savedNote) + '</span></div>' +
          '<div class="kv-item"><span>' + esc(tr('首包 TTFT / 总耗时 & Tokens', 'TTFT / Total & Tokens')) + '</span><strong class="mono">' + ttft + ' / ' + dur + '</strong><span class="mono" style="margin-top:2px;">' + esc(tr('新发入 ', 'In ')) + fmtTok(m.inputTokens) + esc(tr(' · 缓存读 ', ' · Cache ')) + fmtTok(m.cacheReadTokens) + esc(tr(' · 输出 ', ' · Out ')) + fmtTok(m.outputTokens) + '</span></div>' +
          ctxRowHtml +
          row(esc(tr('调用 Key / 账号分组', 'Client Key / Account Group')), esc(d.clientKeyName || '—') + ' / ' + esc(d.accountGroup || tr('全局凭证池（未分组）', 'Global Pool (Ungrouped)'))) +
          row(esc(tr('消息数 / 附图', 'Messages / Images')), fmt(d.messageCount || 0) + ' / ' + fmt(d.imageCount || 0)) +
          row(esc(tr('输出字数 / 思考 / 工具调用', 'Output Chars / Thinking / Tool Calls')), fmt(d.outputChars || 0) + ' / ' + (d.hasThinking ? tr('有', 'Yes') : tr('无', 'No')) + (d.thinkingEffort ? ' (' + esc(d.thinkingEffort) + ')' : '') + ' / ' + (d.emittedToolCallsCount || 0)) +
          row(
            esc(tr('会话指纹', 'Conversation Hash')),
            fp.conversation
              ? '<button type="button" class="conv-hash-chip mono" data-click="filterLogByConv" data-arg="' + esc(fp.conversation) + '" title="' + esc(tr("点击按此会话筛选请求日志", "Click to filter logs by this session")) + '"><span class="conv-dot conv-dot-' + convDotIdx(fp.conversation) + '" aria-hidden="true"></span>#' + esc(fp.conversation) + '</button>'
              : '—'
          ) +
          row(esc(tr('前缀指纹 (上轮 → 本轮)', 'Prefix Hash (Prev → Cur)')), esc(fp.priorPrefix || '—') + ' → ' + esc(fp.currentPrefix || '—')) +
          row(esc(tr('挂载工具', 'Attached Tools')), tools.length ? esc(tools.join(', ')) : tr('无', 'None')) +
          row(esc(tr('客户端', 'Client')), esc(d.client || '—')) +
          row('User-Agent', esc(d.userAgent || '—')) +
          row(esc(tr('结束原因', 'Stop Reason')), esc(d.stopReason || '—')) +
          fallbackHtml +
        '</div>' +
        buildErrorDiagHtml(d.errorMessage) +
        (d.errorMessage
          ? (isClientAbort
            ? '<div><span class="field-lbl" style="color:var(--fg-muted);">' + esc(tr('原始中断说明', 'Abort Message')) + '</span><pre class="code-block mono" style="border-color:var(--border-strong);color:var(--fg-muted);">' + esc(d.errorMessage) + '</pre></div>'
            : '<div><span class="field-lbl" style="color:var(--err);">' + esc(tr('原始错误信息', 'Raw Error Message')) + '</span><pre class="code-block mono" style="border-color:var(--err);color:var(--err);">' + esc(d.errorMessage) + '</pre></div>')
          : '') +
        '<div style="font-size:12px;color:var(--fg-muted);">' + esc(tr('指纹是单向短哈希，仅用于判断两次请求是否属于同一对话前缀，无法还原内容。', 'Hashes are one-way 8-char fingerprints used only to match conversation prefixes; content cannot be reconstructed.')) + '</div>';
    }

    $("logAccountFilter").onchange = renderLogsTable;
    $("logFilterSelect").onchange = renderLogsTable;
    $("logSearchInput").oninput = renderLogsTable;
    if ($("logResetFiltersBtn")) {
      $("logResetFiltersBtn").onclick = () => {
        if ($("logSearchInput")) $("logSearchInput").value = "";
        if ($("logAccountFilter")) { $("logAccountFilter").value = "all"; syncSelectUi($("logAccountFilter")); }
        if ($("logFilterSelect")) { $("logFilterSelect").value = "all"; syncSelectUi($("logFilterSelect")); }
        renderLogsTable();
      };
    }
    $("manualRefreshLogsBtn").onclick = async () => {
      await fetchLogs();
      notify(tr("已刷新实时请求日志。", "Request logs refreshed."));
    };
    $("clearLogsBtn").onclick = async () => {
      const ok = await uiConfirm({
        title: tr("清空请求日志", "Clear Request Logs"),
        desc: tr("确定清空内存中的请求日志吗？（仅含元数据，不影响历史总览统计）", "Clear in-memory request logs? (Metadata only)"),
        okText: tr("确认清空", "Clear"),
        danger: true
      });
      if (!ok) return;
      await api("/v1/admin/logs/clear", { method: "POST", body: "{}" });
      notify(tr("已清空实时请求日志。", "Request logs cleared."));
      await fetchLogs();
    };
    window.__syncLivePollBtn = () => {
      const dot = $("livePollDot");
      const lbl = $("livePollLabel");
      if (dot) dot.className = "dot " + (liveLogsPoll ? "dot-ok" : "dot-off");
      if (lbl) lbl.textContent = liveLogsPoll ? tr("实时 3s", "Live 3s") : tr("已暂停", "Paused");
    };
    window.__syncLivePollBtn();
    $("livePollLogsBtn").onclick = () => {
      liveLogsPoll = !liveLogsPoll;
      window.__syncLivePollBtn();
      notify(liveLogsPoll ? tr("已开启日志实时轮询（每 3 秒）。", "Live log polling enabled (3s).") : tr("已暂停日志实时轮询。", "Live log polling paused."));
    };

    setInterval(() => {
      if (liveLogsPoll && $("appShell").style.display !== "none" && (activeTab === "logs" || openTraceId)) {
        fetchLogs();
      }
    }, 3000);

    // ==================== MODEL ACCESS CONTROL ====================
    function getFilteredModels() {
      const kw = ($("modelSearchInput") ? $("modelSearchInput").value : "").trim().toLowerCase();
      return modelsCatalogCache.filter((m) => {
        if (kw && !(m.id.toLowerCase().includes(kw) || (m.displayName || "").toLowerCase().includes(kw))) return false;
        return true;
      });
    }

    function modelRoleLabel(id) {
      if (id === "quick-fast") return tr("轻量极速 · 日常问答", "Fast · Everyday tasks");
      if (id === "quick-balanced") return tr("均衡主力 · 代码与通用", "Balanced · Coding & general");
      if (id === "quick-balanced-think") return tr("均衡主力 · 深度思考", "Balanced · Deep thinking");
      if (id === "quick-smart") return tr("旗舰推理 · 复杂任务", "Flagship · Complex reasoning");
      if (id === "quick-smart-think") return tr("旗舰推理 · 深度思考", "Flagship · Deep thinking");
      if (id === "quick-advanced") return tr("高级工作流 · 需高阶权限", "Advanced · Paid tier");
      if (id === "quick-opus55") return tr("旗舰任务 · Opus 5.5", "Flagship Task · Opus 5.5");
      return "—";
    }

    function renderModelsTable() {
      const filtered = getFilteredModels();
      const validIds = new Set(modelsCatalogCache.map((m) => m.id));
      for (const id of [...selectedModelIds]) { if (!validIds.has(id)) selectedModelIds.delete(id); }
      const enabledTotal = modelsCatalogCache.filter((m) => m.enabled).length;
      const kw = ($("modelSearchInput") ? $("modelSearchInput").value : "").trim();
      const hasSel = selectedModelIds.size > 0;
      $("navModelCount").textContent = enabledTotal + "/" + modelsCatalogCache.length;
      if ($("modelBatchBar")) $("modelBatchBar").classList.toggle("has-selection", hasSel);
      if ($("modelFilterRow")) $("modelFilterRow").style.display = hasSel ? "none" : "";
      if ($("modelBulkRow")) $("modelBulkRow").style.display = hasSel ? "" : "none";
      if ($("modelBulkCount")) {
        $("modelBulkCount").textContent = tr("已选 " + selectedModelIds.size + " 项", selectedModelIds.size + " selected");
      }
      if ($("modelSelSummary")) {
        $("modelSelSummary").textContent = kw
          ? tr("筛选出 " + filtered.length + " / " + modelsCatalogCache.length + " 个模型（已启用 " + enabledTotal + "）", "Showing " + filtered.length + " / " + modelsCatalogCache.length + " (" + enabledTotal + " enabled)")
          : tr("已启用 " + enabledTotal + " / " + modelsCatalogCache.length + " 个模型", enabledTotal + " / " + modelsCatalogCache.length + " enabled");
      }

      $("modelSelectAllCb").checked = filtered.length > 0 && filtered.every((m) => selectedModelIds.has(m.id));

      $("modelsManageBody").innerHTML = filtered.length ? filtered.map((m) => {
        const checked = selectedModelIds.has(m.id) ? "checked" : "";
        const paramsStr = (m.parameters || []).length ? m.parameters.join(", ") : "—";
        return '<tr class="' + (!m.enabled ? 'row-disabled' : '') + '">' +
          '<td><input type="checkbox" ' + checked + ' data-change="toggleModelSelect" data-arg="' + esc(m.id) + '" /></td>' +
          '<td><label class="switch"><input type="checkbox" ' + (m.enabled ? 'checked' : '') + ' data-change="toggleSingleModel" data-arg="' + esc(m.id) + '" /><span class="slider"></span></label></td>' +
          '<td class="mono" style="font-weight:500;">' + esc(m.id) + '</td>' +
          '<td>' + esc(m.displayName) + '</td>' +
          '<td style="color:var(--fg-muted);font-size:12px;">' + esc(modelRoleLabel(m.id)) + '</td>' +
          '<td class="mono" style="color:var(--fg-muted);">' + esc(paramsStr) + '</td>' +
        '</tr>';
      }).join("") : '<tr><td colspan="6" style="text-align:center;color:var(--fg-muted);padding:24px;">' + esc(tr("无匹配模型", "No matching models")) + '</td></tr>';
      renderModelAliasesRef();
    }

    function renderModelAliasesRef() {
      const tbody = $("modelAliasesBodyRows");
      if (!tbody) return;
      const hasOpus55 = modelsCatalogCache.some((m) => m.id === "quick-opus55");
      const rows = [
        {
          target: "quick-fast",
          aliases: ["claude-haiku-4-5", "claude-haiku-5-5", "codex-mini", "gpt-luna"],
          note: tr("含 haiku / fast / codex-mini 关键词自动命中", "Matches haiku / fast / codex-mini aliases")
        },
        {
          target: "quick-balanced",
          aliases: ["claude-sonnet-4-6", "claude-sonnet-5-5", "auto", "default", "gpt-terra"],
          note: tr("默认主力；带 -think 后缀映射至 quick-balanced-think", "Default primary; -think variants route to quick-balanced-think")
        },
        {
          target: "quick-smart",
          aliases: hasOpus55
            ? ["claude-opus-4-6", "claude-fable-5-2", "gpt-5.3-codex", "codex-latest", "gpt-sol"]
            : ["claude-opus-4-6", "claude-opus-5-5", "claude-opus-5.5", "claude-fable-5-2", "gpt-5.3-codex", "codex-latest"],
          note: hasOpus55
            ? tr("通用 Opus / Codex 别名；带 -think 映至 quick-smart-think", "General Opus / Codex aliases; -think routes to quick-smart-think")
            : tr("所有 Opus / Codex 别名；带 -think 映至 quick-smart-think", "All Opus / Codex aliases; -think routes to quick-smart-think")
        },
        {
          target: "quick-advanced",
          aliases: ["quick-advanced", "gpt-max"],
          note: tr("含 advanced / gpt-max 关键词（需订阅权限）", "Matches advanced / gpt-max (requires tier access)")
        }
      ];
      if (hasOpus55) {
        rows.push({
          target: "quick-opus55",
          aliases: ["claude-opus-5-5", "claude-opus-5.5", "us.anthropic.claude-opus-5-5", "quick-opus55-think"],
          note: tr("任务通道开启时直通；关闭后自动回落 quick-smart", "Direct while task lane is ON; falls back to quick-smart when OFF")
        });
      }
      if ($("modelAliasesCount")) {
        $("modelAliasesCount").textContent = tr(rows.length + " 组", rows.length + " groups");
      }
      if ($("modelAliasesSummary")) {
        $("modelAliasesSummary").textContent = tr(
          "直接传 Claude / Codex 官方模型名自动映射 · 均受白名单与禁用规则管控",
          "Pass Claude / Codex model IDs directly · enforced by allowlists & disables"
        );
      }
      tbody.innerHTML = rows.map((r) => (
        '<tr>' +
          '<td class="mono" style="font-weight:500;">' + esc(r.target) + '</td>' +
          '<td><div class="alias-chips">' + r.aliases.map((a) => '<span class="alias-chip">' + esc(a) + '</span>').join("") + '</div></td>' +
          '<td style="color:var(--fg-muted);font-size:12px;">' + esc(r.note) + '</td>' +
        '</tr>'
      )).join("");
      if ($("modelAliasesFoot")) {
        $("modelAliasesFoot").innerHTML = tr(
          '支持前缀剥离（如 <code>quick/</code>）与思考强度后缀（<code>-low</code> / <code>-medium</code> / <code>-high</code> / <code>-max</code> / <code>-thinking</code> / <code>[effort=...]</code>）；所有别名均严格受上方启停开关与子密钥白名单管控。',
          'Supports provider prefixes (e.g. <code>quick/</code>) and effort suffixes (<code>-low</code> / <code>-medium</code> / <code>-high</code> / <code>-max</code> / <code>-thinking</code> / <code>[effort=...]</code>); all aliases obey the toggles above and sub-key allowlists.'
        );
      }
    }
    if ($("modelAliasesToggleBtn") && $("modelAliasesBox")) {
      $("modelAliasesToggleBtn").onclick = () => {
        const isOpen = $("modelAliasesBox").classList.toggle("open");
        $("modelAliasesToggleBtn").setAttribute("aria-expanded", isOpen ? "true" : "false");
      };
    }

    function syncPgModelOptions() {
      const pgSel = $("pgModel");
      if (!pgSel || !modelsCatalogCache.length) return;
      const enabledModels = modelsCatalogCache.filter((m) => m.enabled);
      const list = enabledModels.length ? enabledModels : modelsCatalogCache;
      const prev = pgSel.value;
      pgSel.innerHTML = list.map((m) => '<option value="' + esc(m.id) + '">' + esc(m.id) + '</option>').join("");
      pgSel.value = list.some((m) => m.id === prev) ? prev : list[0].id;
      syncSelectUi(pgSel);
    }

    async function loadModelsCatalog(showToast = false) {
      $("refreshModelsBtn").disabled = true;
      $("refreshModelsBtn").textContent = tr("加载中...", "Loading...");
      try {
        const res = await api("/v1/admin/models");
        modelsCatalogCache = res.models || [];
        renderModelsTable();
        syncPgModelOptions();
        if (showToast) {
          notify(tr("已刷新上游模型目录（共 " + modelsCatalogCache.length + " 个模型）。", "Refreshed model catalog (" + modelsCatalogCache.length + " models)."));
        }
      } catch (e) {
        notify(tr("加载模型目录失败: ", "Failed to load catalog: ") + e.message, true);
      } finally {
        $("refreshModelsBtn").disabled = false;
        $("refreshModelsBtn").textContent = tr("刷新目录", "Refresh Catalog");
      }
    }

    window.toggleModelSelect = (id, checked) => {
      if (checked) selectedModelIds.add(id);
      else selectedModelIds.delete(id);
      renderModelsTable();
    };

    $("modelSelectAllCb").onchange = (ev) => {
      const checked = ev.target.checked;
      getFilteredModels().forEach((m) => {
        if (checked) selectedModelIds.add(m.id);
        else selectedModelIds.delete(m.id);
      });
      renderModelsTable();
    };
    if ($("modelClearSelBtn")) {
      $("modelClearSelBtn").onclick = () => {
        selectedModelIds.clear();
        renderModelsTable();
      };
    }

    $("modelSearchInput").oninput = renderModelsTable;
    $("refreshModelsBtn").onclick = () => void loadModelsCatalog(true);

    async function runModelBatch(action, modelsList, msg) {
      try {
        await api("/v1/admin/models/batch", {
          method: "POST",
          body: JSON.stringify({
            action,
            models: modelsList,
            allCatalogIds: modelsCatalogCache.map((m) => m.id)
          })
        });
        await loadModelsCatalog();
        if (msg) notify(msg);
      } catch (e) { notify(e.message, true); }
    }

    window.toggleSingleModel = (id, enabled) => {
      runModelBatch(enabled ? "enable" : "disable", [id], enabled ? tr("已启用模型: ", "Enabled model: ") + id : tr("已禁用模型: ", "Disabled model: ") + id);
    };

    $("batchEnableBtn").onclick = async () => {
      if (!selectedModelIds.size) return notify(tr("请先勾选要操作的模型。", "Select at least one model first."), true);
      const ok = await uiConfirm({
        title: tr("批量启用模型", "Enable Selected Models"),
        desc: tr("确认批量启用已勾选的 " + selectedModelIds.size + " 个对外开放模型吗？", "Enable " + selectedModelIds.size + " selected model(s) for API clients?"),
        okText: tr("确认启用", "Enable")
      });
      if (!ok) return;
      runModelBatch("enable", [...selectedModelIds], tr("已批量启用 ", "Enabled ") + selectedModelIds.size + tr(" 个模型。", " models."));
    };
    $("batchDisableBtn").onclick = async () => {
      if (!selectedModelIds.size) return notify(tr("请先勾选要操作的模型。", "Select at least one model first."), true);
      const ok = await uiConfirm({
        title: tr("批量禁用模型", "Disable Selected Models"),
        desc: tr("确认批量禁用已勾选的 " + selectedModelIds.size + " 个模型吗？禁用后客户端调用这些模型将被拒绝。", "Disable " + selectedModelIds.size + " selected model(s)? Clients requesting them will be rejected."),
        okText: tr("确认禁用", "Disable"),
        danger: true
      });
      if (!ok) return;
      runModelBatch("disable", [...selectedModelIds], tr("已批量禁用 ", "Disabled ") + selectedModelIds.size + tr(" 个模型。", " models."));
    };
    $("batchWhitelistBtn").onclick = async () => {
      if (!selectedModelIds.size) return notify(tr("请先勾选要保留启用的白名单模型。", "Select models for the whitelist first."), true);
      const ok = await uiConfirm({
        title: tr("应用模型白名单", "Apply Model Whitelist"),
        desc: tr("确定仅保留已勾选的 " + selectedModelIds.size + " 个模型对外开放，并禁用其余所有模型吗？", "Keep only the " + selectedModelIds.size + " selected models enabled and disable all others?"),
        okText: tr("确认应用", "Apply")
      });
      if (!ok) return;
      runModelBatch("set_only_enabled", [...selectedModelIds], tr("已应用白名单模式，仅开放勾选的 ", "Whitelist applied: ") + selectedModelIds.size + tr(" 个模型。", " models enabled."));
    };
    $("batchEnableAllBtn").onclick = async () => {
      const ok = await uiConfirm({
        title: tr("全部恢复启用", "Enable All Models"),
        desc: tr("确认将所有上游模型恢复为对外开放状态吗？", "Re-enable all upstream models for API clients?"),
        okText: tr("确认恢复", "Enable All")
      });
      if (!ok) return;
      runModelBatch("enable_all", [], tr("已恢复启用全部模型。", "All models enabled."));
    };

    // ==================== CLIENT GATEWAY SUB-KEYS MANAGEMENT ====================
    let selectedCkConnectId = "";
    let activeCkConnectTab = "share";
    const ckRevealedCache = {};

    window.setCkConnectTab = (tab) => {
      activeCkConnectTab = tab || "share";
      document.querySelectorAll("#ckConnectSeg button").forEach((b) => b.classList.toggle("active", b.dataset.arg === activeCkConnectTab));
      if ($("ckPaneShare")) $("ckPaneShare").style.display = activeCkConnectTab === "share" ? "flex" : "none";
      if ($("ckPaneOpenai")) $("ckPaneOpenai").style.display = activeCkConnectTab === "openai" ? "flex" : "none";
      if ($("ckPaneAnthropic")) $("ckPaneAnthropic").style.display = activeCkConnectTab === "anthropic" ? "flex" : "none";
      if ($("ckPaneTest")) $("ckPaneTest").style.display = activeCkConnectTab === "test" ? "flex" : "none";
    };

    function renderCkConnectSnippets(ck, rawToken) {
      const originBase = location.origin + basePath;
      const keyStr = rawToken || tr("<请先创建或选择一把子密钥>", "<SELECT_OR_CREATE_SUB_KEY>");
      const allowedList = ck && !ck.allowAllModels && (ck.allowedModels || []).length
        ? ck.allowedModels
        : ["quick-fast", "quick-balanced", "quick-balanced-think", "quick-smart", "quick-smart-think"];
      const sampleModel = allowedList[0] || "quick-balanced";
      if ($("ckConnectTitle")) {
        $("ckConnectTitle").textContent = ck
          ? tr("快捷接入与在线测试 · 当前密钥：", "Quick Connect & Test · ") + ck.name
          : tr("快捷接入、分享与在线测试", "Quick Connect, Share & Test");
      }
      if ($("snippetShare")) {
        $("snippetShare").textContent =
          tr("接口地址 (Base URL): ", "Base URL: ") + originBase + "/v1\\n" +
          "API Key: " + keyStr + "\\n" +
          tr("可用模型: ", "Models: ") + allowedList.join(" | ");
      }
      if ($("snippetOpenai")) {
        $("snippetOpenai").textContent =
          "Base URL: " + originBase + "/v1\\n" +
          "API Key : " + keyStr + "\\n\\n" +
          "curl " + originBase + "/v1/chat/completions \\\\\\n" +
          "  -H \\\"Authorization: Bearer " + keyStr + "\\\" \\\\\\n" +
          "  -H \\\"Content-Type: application/json\\\" \\\\\\n" +
          "  -d '{\\\"model\\\":\\\"" + sampleModel + "\\\",\\\"messages\\\":[{\\\"role\\\":\\\"user\\\",\\\"content\\\":\\\"Hello\\\"}]}'";
      }
      if ($("snippetClaude")) {
        $("snippetClaude").textContent =
          "export ANTHROPIC_BASE_URL=\\\"" + originBase + "\\\"\\n" +
          "export ANTHROPIC_AUTH_TOKEN=\\\"" + keyStr + "\\\"\\n" +
          "export ANTHROPIC_API_KEY=\\\"" + keyStr + "\\\"\\n\\n" +
          "curl " + originBase + "/v1/messages \\\\\\n" +
          "  -H \\\"x-api-key: " + keyStr + "\\\" \\\\\\n" +
          "  -H \\\"anthropic-version: 2023-06-01\\\" \\\\\\n" +
          "  -H \\\"content-type: application/json\\\" \\\\\\n" +
          "  -d '{\\\"model\\\":\\\"" + sampleModel + "\\\",\\\"max_tokens\\\":512,\\\"messages\\\":[{\\\"role\\\":\\\"user\\\",\\\"content\\\":\\\"Hello\\\"}]}'";
      }
    }

    window.selectCkForConnect = async (id, showToast = true) => {
      const found = clientKeysCache.find((k) => k.id === id);
      if (!found) {
        renderCkConnectSnippets(null, "");
        return;
      }
      selectedCkConnectId = id;
      renderClientKeysTable();
      try {
        if (!ckRevealedCache[id]) {
          const res = await api("/v1/admin/client-keys/" + id + "/reveal");
          ckRevealedCache[id] = res.token;
        }
        renderCkConnectSnippets(found, ckRevealedCache[id]);
        if (showToast) {
          notify(tr("已将密钥 「" + found.name + "」 的真实地址与 Key 填入下方接入示例。", "Loaded real URL & key for '" + found.name + "' into connect snippets."));
          if ($("ckConnectPanel")) $("ckConnectPanel").scrollIntoView({ behavior: "smooth", block: "nearest" });
        }
      } catch (e) {
        if (showToast) notify(e.message, true);
      }
    };

    async function loadClientKeys() {
      try {
        const res = await api("/v1/admin/client-keys");
        clientKeysCache = res.clientKeys || [];
        if (Array.isArray(res.groups)) {
          accountGroupsCache = res.groups;
          syncGroupDropdowns();
        }
        $("navClientKeyCount").textContent = clientKeysCache.length;
        renderClientKeysTable();
        const curExists = clientKeysCache.some((k) => k.id === selectedCkConnectId);
        if (!curExists && clientKeysCache.length > 0) {
          const preferred = clientKeysCache.find((k) => k.enabled) || clientKeysCache[0];
          void window.selectCkForConnect(preferred.id, false);
        } else if (curExists) {
          const found = clientKeysCache.find((k) => k.id === selectedCkConnectId);
          renderCkConnectSnippets(found, ckRevealedCache[selectedCkConnectId] || "");
        } else {
          renderCkConnectSnippets(null, "");
        }
      } catch (e) { notify(e.message, true); }
    }

    window.copyCkToken = async (id) => {
      try {
        const res = await api("/v1/admin/client-keys/" + id + "/reveal");
        const found = clientKeysCache.find((k) => k.id === id);
        try {
          await navigator.clipboard.writeText(res.token);
          notify(tr("已复制网关密钥 「", "Copied token for '") + (found ? found.name : id) + tr("」 的完整 Token！", "'!"));
        } catch {
          await uiPrompt({
            title: tr("复制完整网关密钥", "Copy Gateway Key"),
            desc: tr("浏览器剪贴板受限，请直接复制下方完整密钥：", "Clipboard restricted. Copy the full token below:"),
            value: res.token,
            okText: tr("关闭", "Close")
          });
        }
      } catch (e) { notify(e.message, true); }
    };

    window.resetCkUsedCount = async (id) => {
      const ok = await uiConfirm({
        title: tr("重置子密钥计数", "Reset Request Counter"),
        desc: tr("确定将该子密钥的已用请求次数归零重置吗？", "Reset used request count to 0 for this sub-key?"),
        okText: tr("确认重置", "Reset")
      });
      if (!ok) return;
      try {
        await api("/v1/admin/client-keys/" + id, {
          method: "PATCH",
          body: JSON.stringify({ resetRequests: true })
        });
        notify(tr("已重置该子密钥的调用次数计数。", "Request counter reset."));
        await loadClientKeys();
      } catch (e) { notify(e.message, true); }
    };

    function toLocalDatetimeInputVal(isoStr) {
      if (!isoStr) return "";
      const d = new Date(isoStr);
      if (isNaN(d.getTime())) return "";
      const pad = (n) => String(n).padStart(2, "0");
      return d.getFullYear() + "-" + pad(d.getMonth() + 1) + "-" + pad(d.getDate()) + "T" + pad(d.getHours()) + ":" + pad(d.getMinutes());
    }

    let ckActiveExpDays = 0;
    function syncCkPresetHighlight(explicitPreset) {
      const perIpVal = $("ckPerIpConcInput") ? $("ckPerIpConcInput").value.trim() : "";
      const maxConcVal = $("ckMaxConcInput") ? $("ckMaxConcInput").value.trim() : "";
      const expVal = $("ckExpiresInput") ? $("ckExpiresInput").value.trim() : "";
      const normPerIp = perIpVal === "0" ? "" : perIpVal;
      const normMaxConc = maxConcVal === "0" ? "" : maxConcVal;

      let matchedPreset = explicitPreset || "";
      if (!matchedPreset) {
        if (normPerIp === "" && normMaxConc === "" && expVal === "") matchedPreset = "personal";
        else if (normPerIp === "2" && normMaxConc === "24" && expVal !== "") matchedPreset = "public";
        else if (normPerIp === "4" && normMaxConc === "" && expVal === "") matchedPreset = "team";
      }

      document.querySelectorAll('#clientKeyModal .ck-preset-btn[data-click="applyCkPreset"]').forEach((btn) => {
        const isOn = btn.dataset.arg === matchedPreset;
        btn.classList.toggle("active", isOn);
        btn.setAttribute("aria-pressed", isOn ? "true" : "false");
      });
      document.querySelectorAll('#clientKeyModal button[data-click="setCkPerIpConc"]').forEach((btn) => {
        btn.classList.toggle("active", (btn.dataset.arg || "") === normPerIp);
      });
      document.querySelectorAll('#clientKeyModal button[data-click="setCkMaxConc"]').forEach((btn) => {
        btn.classList.toggle("active", (btn.dataset.arg || "") === normMaxConc);
      });
      document.querySelectorAll('#clientKeyModal button[data-click="setCkExpDays"]').forEach((btn) => {
        const argDays = Number(btn.dataset.arg || "0");
        const isOn = expVal === "" ? argDays === 0 : (ckActiveExpDays > 0 && argDays === ckActiveExpDays);
        btn.classList.toggle("active", isOn);
      });
    }

    window.setCkMaxConc = (v) => {
      $("ckMaxConcInput").value = v === "" ? "" : String(v);
      syncCkPresetHighlight();
    };
    window.setCkPerIpConc = (v) => {
      if ($("ckPerIpConcInput")) $("ckPerIpConcInput").value = v === "" ? "" : String(v);
      syncCkPresetHighlight();
    };
    window.setCkExpDays = (days) => {
      days = Number(days);
      ckActiveExpDays = days > 0 ? days : 0;
      if (!days) {
        $("ckExpiresInput").value = "";
        syncCkPresetHighlight();
        return;
      }
      const target = new Date(Date.now() + days * 86400 * 1000);
      $("ckExpiresInput").value = toLocalDatetimeInputVal(target.toISOString());
      syncCkPresetHighlight();
    };
    window.applyCkPreset = (kind) => {
      if (kind === "personal") {
        ckActiveExpDays = 0;
        if ($("ckPerIpConcInput")) $("ckPerIpConcInput").value = "";
        $("ckMaxConcInput").value = "";
        $("ckExpiresInput").value = "";
      } else if (kind === "public") {
        ckActiveExpDays = 7;
        if ($("ckPerIpConcInput")) $("ckPerIpConcInput").value = "2";
        $("ckMaxConcInput").value = "24";
        const target = new Date(Date.now() + 7 * 86400 * 1000);
        $("ckExpiresInput").value = toLocalDatetimeInputVal(target.toISOString());
      } else if (kind === "team") {
        ckActiveExpDays = 0;
        if ($("ckPerIpConcInput")) $("ckPerIpConcInput").value = "4";
        $("ckMaxConcInput").value = "";
        $("ckExpiresInput").value = "";
      }
      if ($("ckClearLegacyMaxReq") && $("ckLegacyMaxReqRow") && $("ckLegacyMaxReqRow").style.display !== "none") {
        $("ckClearLegacyMaxReq").checked = true;
      }
      syncCkPresetHighlight(kind);
    };
    if ($("ckPerIpConcInput")) $("ckPerIpConcInput").addEventListener("input", () => syncCkPresetHighlight());
    if ($("ckMaxConcInput")) $("ckMaxConcInput").addEventListener("input", () => syncCkPresetHighlight());
    if ($("ckExpiresInput")) $("ckExpiresInput").addEventListener("input", () => { ckActiveExpDays = 0; syncCkPresetHighlight(); });

    function renderClientKeysTable() {
      $("clientKeysBody").innerHTML = clientKeysCache.length ? clientKeysCache.map((k) => {
        const grpInfo = k.accountGroup ? (accountGroupsCache || []).find((g) => g.name === k.accountGroup) : null;
        const grpDegraded = Boolean(k.accountGroup && (!grpInfo || grpInfo.defined === false || grpInfo.healthyAccounts === 0));
        const grpSuffix = grpInfo
          ? (grpInfo.defined === false
            ? tr(" · 已删", " · deleted")
            : grpInfo.healthyAccounts === 0
              ? tr(" · 无可用号", " · 0 healthy")
              : " (" + grpInfo.healthyAccounts + ")")
          : tr(" · 无账号", " · empty");
        const groupBadgeHtml = k.accountGroup
          ? '<div style="margin-top:4px;"><span class="pill ' + (grpDegraded ? 'pill-warn' : 'pill-blue') + '" title="' + esc(tr("严格分组隔离：仅调度该分组内账号，绝不跨组或回退全局池", "Strict pool isolation: only schedules accounts in this group")) + '">' + esc(tr("分组: ", "Group: ") + k.accountGroup + grpSuffix) + '</span></div>'
          : '<div style="margin-top:4px;font-size:11px;color:var(--fg-muted);">' + esc(tr("凭证池：全局凭证池", "Pool: Global")) + '</div>';
        const scopeHtml = (k.allowAllModels
          ? '<span class="pill pill-ok">' + esc(tr("跟随全局已启用模型 (不限)", "All enabled models")) + '</span>'
          : ('<div><span class="pill pill-warn">' + esc(tr("仅限指定 " + k.allowedModels.length + " 个模型", k.allowedModels.length + " models allowed")) + '</span>' +
             '<div class="mono" style="font-size:11px;color:var(--fg-muted);margin-top:3px;max-width:260px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;" title="' + esc(k.allowedModels.join(", ")) + '">' +
               esc(k.allowedModels.join(", ")) +
             '</div></div>')) + groupBadgeHtml;

        const st = k.stats || {};
        const reqLimitStr = k.maxRequests != null
          ? (tr('已用 ', 'Used ') + fmt(st.requests) + ' / ' + fmt(k.maxRequests) + tr(' 次', ' reqs'))
          : (tr('累计 ', 'Total ') + fmt(st.requests) + tr(' 次', ' reqs'));
        const expStr = k.expiresAt
          ? (k.isExpired ? (tr('已于 ', 'Expired ') + new Date(k.expiresAt).toLocaleString() + tr(' 过期', '')) : (tr('至 ', 'Until ') + new Date(k.expiresAt).toLocaleString()))
          : tr('永不过期', 'Never expires');

        const limitColor = (k.isExpired || k.isQuotaExhausted) ? 'var(--err)' : 'var(--fg)';
        const rateBadges = [];
        if (k.perIpMaxConcurrent != null) rateBadges.push(tr('单IP≤', 'IP≤') + k.perIpMaxConcurrent + tr('并发', ' conc'));
        if (k.maxConcurrent != null) rateBadges.push(tr('总并发≤', 'Total≤') + k.maxConcurrent);
        const rateSummaryHtml = rateBadges.length
          ? '<div style="display:flex;gap:4px;flex-wrap:wrap;margin-bottom:3px;">' + rateBadges.map((b) => '<span class="pill">' + esc(b) + '</span>').join('') + '</div>'
          : '<div style="font-size:11px;color:var(--fg-muted);">' + esc(tr('并发：不限', 'Concurrency: Unlimited')) + '</div>';
        const limitHtml = '<div style="color:' + limitColor + ';font-size:12px;">' +
          rateSummaryHtml +
          '<div class="mono">' + esc(reqLimitStr) + (k.isQuotaExhausted ? ' <span class="pill pill-err">' + esc(tr('次数耗尽', 'Exhausted')) + '</span>' : '') + '</div>' +
          '<div style="font-size:11px;color:' + (k.isExpired ? 'var(--err)' : 'var(--fg-muted)') + ';">' + esc(expStr) + '</div>' +
        '</div>';

        const lastTime = st.lastUsedAt ? new Date(st.lastUsedAt).toLocaleString() : tr("尚未使用", "Never used");
        const isPicked = k.id === selectedCkConnectId;
        const rowCls = [(!k.enabled || k.isExpired || k.isQuotaExhausted) ? 'row-disabled' : '', isPicked ? 'row-picked' : ''].filter(Boolean).join(' ');
        return '<tr class="' + rowCls + '">' +
          '<td><label class="switch"><input type="checkbox" ' + (k.enabled ? 'checked' : '') + ' data-change="toggleCkEnabled" data-arg="' + esc(k.id) + '" /><span class="slider"></span></label></td>' +
          '<td style="font-weight:500;">' + esc(k.name) + (k.source === 'env' ? ' <span class="pill" style="margin-left:4px;" title="' + esc(tr('来自 .env 的 GATEWAY_TOKEN；在这里删除即永久撤销，重启不会再生成', 'From GATEWAY_TOKEN in .env; deleting it here revokes it permanently and it will not be re-created on restart')) + '">.env</span>' : '') + (isPicked ? ' <span class="pill pill-ok" style="margin-left:4px;">' + esc(tr('当前接入', 'Active')) + '</span>' : '') + '</td>' +
          '<td><span class="mono" style="cursor:pointer;text-decoration:underline dotted;text-underline-offset:3px;" title="' + esc(tr('点击在下方回显真实接入示例', 'Click to load real connect snippets below')) + '" data-click="selectCkForConnect" data-arg="' + esc(k.id) + '">' + esc(k.maskedToken) + '</span> <button class="btn-xs" style="margin-left:6px;" data-click="copyCkToken" data-arg="' + esc(k.id) + '">' + esc(tr('复制', 'Copy')) + '</button></td>' +
          '<td>' + scopeHtml + '</td>' +
          '<td>' + limitHtml + '</td>' +
          '<td class="mono" style="font-size:11.5px;"><div>' + esc(tr('入 ', 'In ')) + fmtTok(st.inputTokens) + esc(tr(' / 出 ', ' / Out ')) + fmtTok(st.outputTokens) + '</div><div style="color:var(--fg-muted);">' + esc(lastTime) + '</div></td>' +
          '<td class="ops-cell"><div class="ops-stack">' +
            '<button class="btn-xs" data-click="selectCkForConnect" data-arg="' + esc(k.id) + '">' + esc(tr('接入', 'Connect')) + '</button>' +
            '<button class="btn-xs" data-click="openEditCkModal" data-arg="' + esc(k.id) + '">' + esc(tr('编辑', 'Edit')) + '</button>' +
            '<button class="btn-xs" data-click="rotateCk" data-arg="' + esc(k.id) + '" title="' + esc(tr('新建一把密钥，把对话历史迁过去', 'Issue a new key and move the conversation history to it')) + '">' + esc(tr('轮换', 'Rotate')) + '</button>' +
            (k.maxRequests != null && st.requests > 0 ? '<button class="btn-xs" data-click="resetCkUsedCount" data-arg="' + esc(k.id) + '">' + esc(tr('重置次数', 'Reset')) + '</button>' : '') +
            '<button class="btn-xs btn-danger" data-click="deleteCk" data-arg="' + esc(k.id) + '">' + esc(tr('删除', 'Delete')) + '</button>' +
          '</div></td>' +
        '</tr>';
      }).join("") : '<tr><td colspan="7" style="text-align:center;color:var(--fg-muted);padding:24px;">' + esc(tr("暂无网关密钥", "No sub-keys")) + '</td></tr>';
    }

    function renderCkChecklist() {
      const kw = $("ckModelSearch").value.trim().toLowerCase();
      const list = modelsCatalogCache.filter((m) =>
        !kw || m.id.toLowerCase().includes(kw) || (m.displayName || "").toLowerCase().includes(kw)
      );
      $("ckPickedCountLabel").textContent = tr("已选 ", "Picked ") + ckPickedModels.size + " / " + modelsCatalogCache.length;

      $("ckModelsChecklist").innerHTML = list.length ? list.map((m) => {
        const isChecked = ckPickedModels.has(m.id);
        const checkedAttr = isChecked ? "checked" : "";
        return '<label class="ck-card ' + (isChecked ? 'picked' : '') + '">' +
          '<input type="checkbox" style="flex-shrink:0;" ' + checkedAttr + ' data-change="onCkModelTick" data-arg="' + esc(m.id) + '" />' +
          '<div class="ck-card-info">' +
            '<div class="ck-card-id mono" title="' + esc(m.id) + '">' + esc(m.id) + '</div>' +
            '<div class="ck-card-name" title="' + esc(m.displayName) + '">' + esc(m.displayName) + '</div>' +
          '</div>' +
        '</label>';
      }).join("") : '<div style="grid-column:1/-1;color:var(--fg-muted);padding:16px;text-align:center;font-size:12px;">' + esc(tr("无匹配模型", "No matching models")) + '</div>';
    }

    window.onCkModelTick = (id, checked) => {
      if (checked) ckPickedModels.add(id);
      else ckPickedModels.delete(id);
      renderCkChecklist();
    };

    $("ckScopeSelect").onchange = () => {
      const isCustom = $("ckScopeSelect").value === "custom";
      $("ckModelsPickerWrap").style.display = isCustom ? "block" : "none";
      if (isCustom) {
        renderCkChecklist();
        $("ckModelsPickerWrap").scrollIntoView({ block: "nearest" });
      }
    };
    $("ckModelSearch").oninput = renderCkChecklist;
    $("ckPickAllBtn").onclick = () => {
      modelsCatalogCache.forEach((m) => ckPickedModels.add(m.id));
      renderCkChecklist();
    };
    $("ckPickNoneBtn").onclick = () => {
      ckPickedModels.clear();
      renderCkChecklist();
    };

    function renderCkGroupWarn() {
      const box = $("ckGroupWarnBox");
      const sel = $("ckGroupSelect");
      if (!box || !sel) return;
      const gName = (sel.value || "").trim();
      if (!gName) {
        box.style.display = "none";
        box.innerHTML = "";
        return;
      }
      const gInfo = accountGroupsCache.find((g) => g.name === gName);
      if (gInfo && gInfo.defined === false) {
        box.style.display = "block";
        box.innerHTML = '<span class="tag tag-warn">' + esc(tr("⚠ 该分组已被删除，请求将直接返回 503，请切换或解绑分组", "⚠ Group deleted — requests will fail with 503; select another group or unbind")) + '</span>';
      } else if (!gInfo || (gInfo.enabledAccounts || 0) === 0) {
        box.style.display = "block";
        box.innerHTML = '<span class="tag tag-warn">' + esc(tr("⚠ 当前分组内暂无已启用账号，请求将立即返回 503", "⚠ No enabled accounts in this group — requests will fail with 503")) + '</span>';
      } else if ((gInfo.healthyAccounts || 0) === 0) {
        box.style.display = "block";
        box.innerHTML = '<span class="tag tag-warn">' + esc(tr("⚠ 当前分组内暂无健康可用账号（全冷却或耗尽）", "⚠ No healthy accounts currently available in this group")) + '</span>';
      } else {
        box.style.display = "none";
        box.innerHTML = "";
      }
    }
    if ($("ckGroupSelect")) {
      $("ckGroupSelect").onchange = renderCkGroupWarn;
    }

    $("openCreateCkModalBtn").onclick = async () => {
      if (modelsCatalogCache.length === 0) await loadModelsCatalog();
      editingCkId = null;
      $("ckModalTitle").textContent = tr("创建网关子密钥", "Create Client Sub-Key");
      $("ckNameInput").value = "";
      $("ckTokenInput").value = "";
      $("ckMaxConcInput").value = "";
      if ($("ckPerIpConcInput")) $("ckPerIpConcInput").value = "";
      $("ckExpiresInput").value = "";
      if ($("ckLegacyMaxReqRow")) $("ckLegacyMaxReqRow").style.display = "none";
      if ($("ckClearLegacyMaxReq")) $("ckClearLegacyMaxReq").checked = false;
      $("ckTokenFieldWrap").style.display = "block";
      $("ckScopeSelect").value = "all";
      syncSelectUi($("ckScopeSelect"));
      if ($("ckGroupSelect")) {
        syncGroupDropdowns("");
        renderCkGroupWarn();
      }
      ckPickedModels.clear();
      modelsCatalogCache.filter((m) => m.enabled).forEach((m) => ckPickedModels.add(m.id));
      $("ckModelsPickerWrap").style.display = "none";
      renderCkChecklist();
      ckActiveExpDays = 0;
      syncCkPresetHighlight();
      $("clientKeyModal").classList.add("open");
    };

    window.openEditCkModal = async (id) => {
      if (modelsCatalogCache.length === 0) await loadModelsCatalog();
      const found = clientKeysCache.find((k) => k.id === id);
      if (!found) return;
      editingCkId = id;
      $("ckModalTitle").textContent = tr("编辑子密钥配置 · ", "Edit Sub-Key · ") + found.name;
      $("ckNameInput").value = found.name;
      $("ckMaxConcInput").value = found.maxConcurrent != null ? String(found.maxConcurrent) : "";
      if ($("ckPerIpConcInput")) $("ckPerIpConcInput").value = found.perIpMaxConcurrent != null ? String(found.perIpMaxConcurrent) : "";
      $("ckExpiresInput").value = toLocalDatetimeInputVal(found.expiresAt);
      if ($("ckLegacyMaxReqRow")) {
        if (found.maxRequests != null) {
          $("ckLegacyMaxReqRow").style.display = "flex";
          if ($("ckLegacyMaxReqText")) {
            $("ckLegacyMaxReqText").textContent = tr(
              "旧版次数上限：已用 " + (found.stats?.requests || 0) + " / " + found.maxRequests + " 次",
              "Legacy cap: " + (found.stats?.requests || 0) + " / " + found.maxRequests + " reqs",
            );
          }
          if ($("ckClearLegacyMaxReq")) $("ckClearLegacyMaxReq").checked = false;
        } else {
          $("ckLegacyMaxReqRow").style.display = "none";
          if ($("ckClearLegacyMaxReq")) $("ckClearLegacyMaxReq").checked = false;
        }
      }
      $("ckTokenFieldWrap").style.display = "none";
      $("ckScopeSelect").value = found.allowAllModels ? "all" : "custom";
      syncSelectUi($("ckScopeSelect"));
      if ($("ckGroupSelect")) {
        syncGroupDropdowns(found.accountGroup || "");
        renderCkGroupWarn();
      }
      ckPickedModels.clear();
      (found.allowedModels || []).forEach((m) => ckPickedModels.add(m));
      $("ckModelsPickerWrap").style.display = found.allowAllModels ? "none" : "block";
      renderCkChecklist();
      ckActiveExpDays = 0;
      syncCkPresetHighlight();
      $("clientKeyModal").classList.add("open");
    };

    window.closeCkModal = () => { $("clientKeyModal").classList.remove("open"); };

    $("saveCkModalBtn").onclick = async () => {
      const name = $("ckNameInput").value.trim() || tr("网关子密钥", "Sub-Key");
      const allowAllModels = $("ckScopeSelect").value === "all";
      const allowedModels = [...ckPickedModels];
      const accountGroup = $("ckGroupSelect") ? ($("ckGroupSelect").value.trim() || null) : null;
      const maxConcRaw = $("ckMaxConcInput").value.trim();
      const maxConcurrent = maxConcRaw ? Number(maxConcRaw) : null;
      const perIpConcRaw = $("ckPerIpConcInput") ? $("ckPerIpConcInput").value.trim() : "";
      const perIpMaxConcurrent = perIpConcRaw ? Number(perIpConcRaw) : null;
      const expRaw = $("ckExpiresInput").value.trim();
      const expiresAt = expRaw ? new Date(expRaw).toISOString() : null;

      if (!allowAllModels && allowedModels.length === 0) {
        return notify(tr("自定义模型白名单模式下，请至少勾选 1 个模型。", "Select at least one model under custom allowlist mode."), true);
      }
      $("saveCkModalBtn").disabled = true;
      try {
        if (editingCkId) {
          const clearLegacyCap = Boolean($("ckClearLegacyMaxReq") && $("ckClearLegacyMaxReq").checked);
          await api("/v1/admin/client-keys/" + editingCkId, {
            method: "PATCH",
            body: JSON.stringify({
              name,
              allowAllModels,
              allowedModels,
              accountGroup,
              maxConcurrent,
              perIpMaxConcurrent,
              expiresAt,
              ...(clearLegacyCap ? { maxRequests: null } : {}),
            })
          });
          notify(tr("已保存密钥 「" + name + "」 的权限与限流配置。", "Saved sub-key '" + name + "'."));
        } else {
          const customToken = $("ckTokenInput").value.trim();
          const created = await api("/v1/admin/client-keys", {
            method: "POST",
            body: JSON.stringify({
              name,
              customToken: customToken || undefined,
              allowAllModels,
              allowedModels,
              accountGroup,
              maxConcurrent,
              perIpMaxConcurrent,
              expiresAt
            })
          });
          notify(tr("已创建子密钥 「" + name + "」: ", "Created sub-key '" + name + "': ") + created.rawToken);
        }
        closeCkModal();
        await loadClientKeys();
      } catch (e) { notify(e.message, true); }
      finally { $("saveCkModalBtn").disabled = false; }
    };

    window.toggleCkEnabled = async (id, enabled) => {
      try {
        await api("/v1/admin/client-keys/" + id, { method: "PATCH", body: JSON.stringify({ enabled }) });
        notify(enabled ? tr("已启用该网关子密钥。", "Gateway sub-key enabled.") : tr("已停用该网关子密钥。", "Gateway sub-key disabled."));
        await loadClientKeys();
      } catch (e) { notify(e.message, true); await loadClientKeys(); }
    };

    window.deleteCk = async (id) => {
      const target = clientKeysCache.find((k) => k.id === id);
      const fromEnv = !!target && target.source === 'env';
      const ok = await uiConfirm({
        title: tr("删除网关子密钥", "Delete Gateway Sub-Key"),
        desc: fromEnv
          ? tr("该密钥来自 .env 的 GATEWAY_TOKEN。删除后立即失效，且重启不会再自动生成；如需彻底清理，也请从 .env 中移除该令牌。", "This key comes from GATEWAY_TOKEN in .env. Deleting it revokes it immediately and it will NOT be re-created on restart; also remove the token from .env to clean up.")
          : tr("确定删除这把网关子密钥吗？使用该密钥的外部客户端将立即无法访问。", "Delete this sub-key? Clients using it will lose access immediately."),
        okText: tr("确认删除", "Delete"),
        danger: true
      });
      if (!ok) return;
      try {
        await api("/v1/admin/client-keys/" + id, { method: "DELETE" });
        notify(tr("已删除该网关子密钥。", "Gateway sub-key deleted."));
        await loadClientKeys();
      } catch (e) { notify(e.message, true); }
    };

    /**
     * Rotate a sub-key: issue a replacement and migrate this key's conversation ledger to it.
     * Rotating because a key leaked must NOT cost the user their history — that was the original
     * bug (new key started with zero replay, i.e. "the gateway forgot everything"). The old key is
     * disabled rather than deleted so the operator can verify first.
     */
    window.rotateCk = async (id) => {
      const target = clientKeysCache.find((k) => k.id === id);
      const ok = await uiConfirm({
        title: tr("轮换网关子密钥", "Rotate Gateway Sub-Key"),
        desc: tr(
          "将新建一把子密钥，并把「" + (target ? target.name : id) + "」的对话账本迁移过去。旧密钥默认停用（不删除），确认无误后可手动删除。",
          "A new sub-key will be issued and this key's conversation ledger will move to it. The old key is disabled (not deleted) so you can verify first."
        ),
        okText: tr("确认轮换", "Rotate"),
        danger: false
      });
      if (!ok) return;
      try {
        const res = await api("/v1/admin/client-keys/" + id + "/rotate", {
          method: "POST",
          body: JSON.stringify({}),
        });
        const raw = res && res.rawToken ? String(res.rawToken) : "";
        notify(
          raw
            ? tr("已轮换。新密钥：" + raw + "（请立即保存）", "Rotated. New key: " + raw + " (save it now)")
            : tr("已轮换。", "Rotated.")
        );
        await loadClientKeys();
      } catch (e) { notify(e.message, true); }
    };
`;
