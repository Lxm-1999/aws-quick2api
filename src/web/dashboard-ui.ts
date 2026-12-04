/**
 * Precision Infrastructure Console (`GET /dashboard`).
 * Monochrome Geist/Linear engineering aesthetic:
 *  - Overview, Real-Time Request Logs (with Account Filter & Chat-Block Drawer),
 *  - Credentials & Quotas, Model Access Control (Single & Batch Enable/Disable),
 *  - Routing & Sticky Affinity, and Live Playground.
 */
import { DASHBOARD_STYLES } from "./dashboard/styles.js";
import { DASHBOARD_MARKUP } from "./dashboard/markup.js";
import { renderDashboardI18nScript } from "./dashboard/i18n.js";
import { DASHBOARD_CLIENT_CORE_SCRIPT } from "./dashboard/client-core.js";
import { DASHBOARD_CLIENT_CREDS_SCRIPT } from "./dashboard/client-creds.js";
import { DASHBOARD_CLIENT_VIEWS_SCRIPT } from "./dashboard/client-views.js";
import { DASHBOARD_CLIENT_ACCOUNTS_SCRIPT } from "./dashboard/client-accounts.js";
import { DASHBOARD_CLIENT_SETTINGS_SCRIPT } from "./dashboard/client-settings.js";
import { DASHBOARD_CLIENT_ENHANCE_SCRIPT } from "./dashboard/client-enhance.js";

export function renderDashboardHtml(dashboardPath = "/dashboard", nonce = ""): string {
  const serializedDashPath = JSON.stringify(dashboardPath).replace(/</g, "\\u003c");
  const clientScript = [
    renderDashboardI18nScript(serializedDashPath),
    DASHBOARD_CLIENT_CORE_SCRIPT,
    DASHBOARD_CLIENT_CREDS_SCRIPT,
    DASHBOARD_CLIENT_VIEWS_SCRIPT,
    DASHBOARD_CLIENT_ACCOUNTS_SCRIPT,
    DASHBOARD_CLIENT_SETTINGS_SCRIPT,
    DASHBOARD_CLIENT_ENHANCE_SCRIPT,
  ].join("\n");

  return `<!DOCTYPE html>
<html lang="zh-CN" data-theme="light">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <link rel="icon" type="image/svg+xml" href="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 64 64'%3E%3Crect x='2' y='2' width='60' height='60' rx='15' fill='%23F4F4F5' stroke='%23D4D4D8' stroke-width='2.5'/%3E%3Cpath d='M32 12L49 22V42L32 52L15 42V22Z' fill='none' stroke='%2318181B' stroke-width='4' stroke-linejoin='round'/%3E%3Cpath d='M16 37L29.5 29V35.5L48 25' fill='none' stroke='%2318181B' stroke-width='4' stroke-linecap='round' stroke-linejoin='round'/%3E%3C/svg%3E" />
  <title>aws-quick-admin</title>
  <style>
${DASHBOARD_STYLES}
  </style>
</head>
<body>
${DASHBOARD_MARKUP}

  <script nonce="${nonce}">
${clientScript}
  </script>
</body>
</html>`;
}
