# aws-quick2api

English | **[简体中文](./README.md)**

[![Release](https://img.shields.io/github/v/release/kuk-888/aws-quick2api?display_name=tag&sort=semver&style=flat-square)](https://github.com/kuk-888/aws-quick2api/releases)
[![GHCR](https://img.shields.io/badge/GHCR-aws--quick2api-2496ED?logo=docker&logoColor=white&style=flat-square)](https://github.com/kuk-888/aws-quick2api/pkgs/container/aws-quick2api)
[![Community: LINUX DO](https://img.shields.io/badge/Community-LINUX%20DO-1f2937?style=flat-square)](https://linux.do)
[![Telegram](https://img.shields.io/badge/Telegram-Group-26A5E4?logo=telegram&logoColor=white&style=flat-square)](https://t.me/+-2B2GA8qESpjYWZl)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg?style=flat-square)](./LICENSE)

Self-hosted **OpenAI & Anthropic dual-protocol API gateway** for **AWS Quick**. Adapts your own legitimate AWS Quick account into standard APIs for **Claude Code, Codex CLI, Cursor, Windsurf, Cline, Cherry Studio**, and more — with Sonnet 5.5 support, an optional **experimental Opus 5.5 task-lane route (`quick-opus55`)**, and a built-in Web Console (`aws-quick-admin`). Runs on Docker, Linux, macOS, and Windows with no desktop app required.

> **Compliance & Disclaimer**: Independent third-party open-source project intended strictly as an **OpenAI / Anthropic protocol compatibility & WebSocket / EventStream gateway study and personal self-hosting tool**, not affiliated with, authorized by, or endorsed by Amazon Web Services (AWS) or Anthropic. This repository provides no accounts, credentials, or proprietary binaries, and makes no guarantee regarding upstream availability or underlying model routing (actual routed models and quotas depend entirely on your own subscription and upstream policies). Authenticate exclusively with your own legitimate account and comply with upstream Terms of Service — do not use for commercial relay, resale, bulk registration, or any non-compliant purpose. Users assume full legal and compliance responsibility.

> [!TIP]
> **Community & Feedback**: Join the [**Telegram Community Group**](https://t.me/+-2B2GA8qESpjYWZl) for release announcements, setup help, and discussions, or open a [**GitHub Issue**](https://github.com/kuk-888/aws-quick2api/issues).

---

## Key Features

| Capability | Summary |
| :--- | :--- |
| **Dual-Protocol API** | Standard OpenAI (Chat / Responses) and Anthropic (Messages) APIs with SSE streaming, tool calling, extended thinking, web search, and multi-image / PDF parsing. |
| **Coding Clients Ready** | Natively tested on **Claude Code, Codex CLI, Cursor, Windsurf, Cline, Roo / Kilo Code, Cherry Studio**, and 11+ clients with large-context & massive MCP support. |
| **Multi-Tier & Opus 5.5 Lane** | Supports `quick-fast` / `quick-balanced` / `quick-smart` (`quick-balanced` recommended daily), an opt-in **experimental Opus 5.5 task lane (`quick-opus55`)**, aliases, and effort overrides. |
| **Headless Web OAuth** | One-command Docker deployment with a built-in **2-step OAuth PKCE wizard** (90-day auto-refresh), browser Cookie import, and batch JSON backup/restore. |
| **Incognito & 1–3s Warm Reuse** | Native incognito keeps cloud history clean while persistent WS incremental reuse achieves **1.2–3.2s** multi-turn TTFT, out-of-band large uploads, and seamless failover. |
| **Security & Web Console** | Bilingual `/dashboard` with group scheduling, per-account proxies, scoped `sk-aq-...` sub-keys, default-deny cloud sandbox guard, streaming PII redaction, and **one-click Web self-update**. |

<br>

<details>
<summary>Advanced Technical Details & Endpoints (For Developers & Operators)</summary>

- **Standard Endpoints**: OpenAI (`/v1/chat/completions`, `/v1/responses`, `/v1/models`) and Anthropic (`/v1/messages`, `/v1/messages/count_tokens`), with streaming `stop` / `stop_sequences` truncation and Base64 / SSRF-checked remote image inputs.

- **Large Context & Extreme MCP Toolsets**: `59.6 KB` single-frame safe budget (`44 KB` inline system + tool-bridge slot with 8-tier progressive schema compaction and dynamic wire-byte budgeting) supporting Claude Code `2.1.x`, deferred `ToolSearch`, `100–350+` MCP tools, 196 KB Auto-Mode classifiers, and Codex CLI `apply_patch`; OAuth accounts stream oversized contexts via native out-of-band `.txt` uploads with speculative parallel WS dialing; large streaming requests emit early keepalive heartbeats to prevent Cloudflare `524` timeouts and support standard `stop` / `stop_sequences` truncation.
- **Cross-Client Compatibility & Anti-False-Positive Hygiene**: Declarative `ClientProfileRegistry` covering 11 IDE/CLI ecosystems (including DeepSeek Harness, Antigravity / Gemini / GitHub Copilot, MiMo), unambiguous case-insensitive tool-name canonicalization, RFC-8259 invalid backslash / Windows path auto-repair, streaming `<decision>`/`<artifact>` XML-to-Markdown sanitizer, whitelist IDE prompt diet (`SANITIZE_CLIENT_SYSTEM_PROMPT=whitelist`), auto-provisioned `Coding Assistant` custom agents, and transparent cold retry on cloud-tool hijacks.
- **High-Availability Scheduling & Proxy Stack**: `quota-aware` (shields `<15%` accounts, spreads active concurrency first, and rotates per-group), `least-busy`, and `round-robin` scheduling with zero-cold-start brief-backoff failover on 401/429/502/503/529; zero-dependency per-account outbound proxies supporting `http://`, `https://`, `socks5://`, `socks5h://`, and provider shorthands while honoring global proxy and `NO_PROXY`.
- **Default-On Security Hardening**: `ALLOW_CLOUD_SANDBOX_TOOLS=false` by default to block cross-session cloud sandbox workspace access with strict current-thread attachment path allowlists; `sub-key + IP HMAC + context tag` session/frame isolation; per-slot dynamic streaming upstream account PII redactor (covering text, thinking, and tool calls); high-entropy key protection against shared-NAT lockout DoS; and configurable reverse-proxy IP trust (`TRUST_PROXY`).

</details>

---

## Architecture

```mermaid
flowchart LR
  C["OpenAI / Anthropic Clients<br/>Claude Code / Cursor / Cherry Studio / Cline"] -->|"HTTP / SSE"| G
  subgraph G["aws-quick2api (Node.js + TypeScript)"]
    A["Auth & Sub-Keys"] --> P["Protocol Layer<br/>OpenAI & Anthropic"]
    P --> E["Execution Engine"]
    W["Web Console (/dashboard)"] -.-> A
  end
  E -->|"Local Session (optional)"| O["Amazon Quick (macOS)"]
  E -->|"HTTPS / WSS (+ Optional Proxy)"| Q["AWS Quick Cloud"]
```

---

## Screenshots

### Overview Dashboard

![Overview](./docs/screenshots/overview.png)

### Credentials & Quota Pool

![Credentials & Quota Pool](./docs/screenshots/credentials.png)

<details>
<summary>More Console Views (Client Sub-Keys / Model Access / Routing & Incognito)</summary>

#### Client Sub-Keys & Quick Connect
![Sub-Keys](./docs/screenshots/subkeys.png)

#### Model Access Control
![Models](./docs/screenshots/models.png)

#### Routing, Affinity & Incognito
![Routing](./docs/screenshots/routing.png)

</details>

---

## Adding Credentials

Open the Web Console (`http://127.0.0.1:3456/dashboard`) and click **+ Add Credential**:

1. **OAuth PKCE Wizard (Recommended · 90-day auto-refresh)**: Follow the built-in 2-step wizard (Step 1 discovers your account's tenant/cell; Step 2 authorizes access and stores a 90-day refresh token).

![OAuth 2-Step Wizard](./docs/screenshots/oauth-wizard.png)

2. **Web Cookie Import (`Copy as cURL`)**: In a browser signed in to `quick.aws.com`, open DevTools (`F12`) → **Network** → right-click any `quick.aws.com` request → **Copy as cURL**, then paste it into the **Cookie Import** tab.

| Step 1: Copy as cURL | Step 2: Paste & Import |
| :---: | :---: |
| ![Copy as cURL](./docs/screenshots/cookie-step1-curl.png) | ![Cookie Import](./docs/screenshots/cookie-step2-import.png) |

---

## Model Mapping & Observed Routing

| Model ID | Mode | Default Effort | Observed Routed Model | Best For |
| :--- | :--- | :--- | :--- | :--- |
| `quick-fast` | `fast` | `off` | `claude-haiku-5-5` | Fast everyday Q&A and high concurrency |
| **`quick-balanced`** | `balanced` | `off` | `claude-sonnet-5-5` | **Recommended Default**: best balance for Claude Code / IDE tool workflows |
| `quick-balanced-think` | `balanced` | `medium` | `claude-sonnet-5-5` | Daily coding with extended thinking |
| `quick-smart` | `smart` | `off` | `claude-sonnet-5` (trial default) / `opus-5-5` (plan-dependent) | Complex reasoning & architecture (trial accounts currently default to `sonnet-5`; prefer `quick-balanced` daily) |
| `quick-smart-think` | `smart` | `high` | `claude-sonnet-5` (trial default) / `opus-5-5` (plan-dependent) | Deep reasoning with high thinking effort |
| `quick-advanced` | `advanced` | `high` | Plan-dependent | Advanced workflows (hide in Console if unavailable on your plan) |
| **`quick-opus55`** | `smart` (task lane) | `off` (upgradeable) | `claude-opus-5-5` (upstream-dependent) | **Experimental (opt-in)**: recommended route for trying Opus 5.5 on trial accounts; hot-enable in Console or set `TASK_LANE_ENABLED=true`, see [task-lane-opus55.md](./docs/task-lane-opus55.md) |

> **Quick Picking Guide**:
> - **Start with `quick-balanced`**: routes to the newer `claude-sonnet-5-5`, delivering the best tool-calling reliability and low latency for Claude Code, Codex CLI, and Cursor.
> - **Trying Opus 5.5 on Trial Accounts**: trial accounts currently route `smart` to `claude-sonnet-5` by default; to try `claude-opus-5-5`, hot-enable the opt-in `quick-opus55` task lane in Console → **Routing & Strategy** (availability and routed models depend on upstream AWS Quick policies).
> - **Dynamic Server-Side Routing**: underlying models are assigned by AWS Quick based on mode and your subscription; thinking-enabled turns display the live observed model on line 1 of the thinking block and in console traces.

<br>

<details>
<summary>Model Aliases, Reasoning Effort Overrides & Routing Headers (Advanced)</summary>

- **Automatic Client Aliases**: accepts common Claude names (`claude-sonnet-4-6`, `claude-opus-4-6`, `claude-fable-5-2` / `fable`), Codex CLI models (`gpt-5-codex`, `gpt-5.1/5.2/5.3-codex*`, `codex-latest` → `quick-smart`; `codex-mini*` → `quick-fast`), and parenthetical hints (`quick-balanced(Sonnet)`, `quick-smart(max)`).
- **Per-Request Effort Overrides**: supports `off` / `low` / `medium` / `high` / `max` via `reasoning_effort`, `reasoning.effort`, `thinking.enabled`, `output_config.effort`, `enable_thinking`, `-max` suffixes, or bracket syntax (`quick-smart[effort=max]`).
- **Observability**: with `SHOW_ROUTED_MODEL_IN_THINKING=true` (default), thinking turns show `routed=` / `routed≈` while plain `effort=off` replies stay clean; every response includes `x-quick-mode`, `x-quick-effort`, `x-quick-routed-model` (on observed slots), OpenAI `system_fingerprint`, and console logs (hot-toggle `true` / `always` / `false`).

</details>

---

## Quick Start

### Option 1: Docker Compose (Recommended · amd64 / arm64)

```bash
git clone https://github.com/kuk-888/aws-quick2api.git
cd aws-quick2api
cp .env.example .env
docker compose up -d
```

> Pulls the multi-arch GHCR image `ghcr.io/kuk-888/aws-quick2api:latest` by default (set a strong random `ADMIN_PASSWORD` in `.env` for remote servers).

### Option 2: Run from Source (Node.js `>= 22.13.0`)

```bash
git clone https://github.com/kuk-888/aws-quick2api.git
cd aws-quick2api
npm install
cp .env.example .env
npm start
```

### Connect in 3 Steps

1. **Add an Account**: open `http://127.0.0.1:3456/dashboard`, set your admin password, and click **+ Add Credential** to finish the 2-step web OAuth wizard.
2. **Copy Your Key**: copy the auto-generated `sk-aq-...` key from **Sub-Keys** in the sidebar.
3. **Configure Your Client**: point Claude Code, Codex CLI, Cursor, or Cherry Studio to the matching endpoint:

| Endpoint | URL |
| :--- | :--- |
| **Web Console** | `http://127.0.0.1:3456/dashboard` |
| **OpenAI Clients (Base URL)** | `http://127.0.0.1:3456/v1` |
| **Anthropic / Claude Code (Base URL)** | `http://127.0.0.1:3456` |

<br>

<details>
<summary>Copy-Paste 3-Line Snippets for Claude Code & Codex CLI</summary>

**Claude Code (paste in terminal)**:

```bash
export ANTHROPIC_BASE_URL="http://127.0.0.1:3456"
export ANTHROPIC_AUTH_TOKEN="<your sk-aq-... sub-key>"
claude --model quick-balanced
```

**Codex CLI (add to `~/.codex/config.toml` and export key)**:

```toml
model_provider = "aws_quick"
model = "quick-balanced"

[model_providers.aws_quick]
name = "AWS Quick Gateway"
base_url = "http://127.0.0.1:3456/v1"
env_key = "OPENAI_API_KEY"
wire_api = "responses"
```

```bash
export OPENAI_API_KEY="<your sk-aq-... sub-key>"
codex
```

</details>

<details>
<summary>Lossless Upgrades & One-Click Web Self-Update</summary>

All runtime state lives in `./data/` (credential pool `pool-state.json` mirrored to writable `.env`, sub-keys `gateway-keys.json`, model toggles, usage ledger, and metadata-only traces) so upgrades never lose accounts or settings:

- **One-Click Web Self-Update (Docker & Source, zero `docker.sock`)**: click the version pill in the Web Console → **Update & Restart** (enforces `SHA256SUMS.txt` + `depsHash` checks with 5-second crash auto-rollback and one-click manual rollback).
- **Docker CLI Upgrade**: keep `./.env` and `./data`, then run `docker compose pull && docker compose up -d`.
- **Source CLI Upgrade**: keep `.env` and `data/`, then run `git pull && npm ci && npm run build` and restart (`npm start` or `node dist/src/bootstrap.js`).
- **Build Locally**: comment out `image:` and uncomment `build: .` in `docker-compose.yml`, then run `docker compose up -d --build`.
- **One-time step when upgrading Docker from `<= v0.1.15`**: `v0.1.16+` runs as non-root UID/GID `1000:1000`; run `chown -R 1000:1000 data .env` once before upgrading.

</details>

---

## Environment Variables

See [.env.example](./.env.example) for the full template. Most setups only need these **5 core variables** (many can also be hot-toggled in Console):

| Variable | Default | Description |
| :--- | :--- | :--- |
| `HOST` / `PORT` | `127.0.0.1` / `3456` | Bind host and port (`0.0.0.0` inside Docker) |
| `ADMIN_PASSWORD` | - | Console password (**required on remote servers**; if unset, first-time setup is localhost-only) |
| `GATEWAY_TOKEN` | - | Optional bootstrap API key (leave unset to auto-generate a random `sk-aq-...` key; placeholders are rejected) |
| `INCOGNITO` | `true` | Native incognito mode (zero AWS cloud history; hot-toggleable). Set `false` on personal single-user instances for cross-disconnect cloud resume |
| `TASK_LANE_ENABLED` | `false` | Enable experimental Opus 5.5 task-lane route (`quick-opus55`; hot-toggleable in Console), see [task-lane-opus55.md](./docs/task-lane-opus55.md) |

<br>

<details>
<summary>All Advanced, Proxy & Security Environment Variables</summary>

| Variable | Default | Description |
| :--- | :--- | :--- |
| `ENABLE_DASHBOARD` | `true` | Enable Web Console (`false` disables all console routes) |
| `QUICK_TOKENS` | `local-outpost` | Upstream credentials (recommended: add via Console OAuth / Cookie wizard after startup) |
| `DISABLED_MODELS` | - | Comma-separated model IDs to hide (e.g. `quick-advanced` if unavailable on your plan) |
| `WEB_SEARCH_ENABLED` | `true` | Enable AWS Quick native web search |
| `SHOW_ROUTED_MODEL_IN_THINKING` | `true` | Thinking-block routed-model header (`true` on thinking turns / `always` / `false`; hot-toggleable) |
| `SANITIZE_CLIENT_SYSTEM_PROMPT` | `whitelist` | IDE prompt policy (hot-toggleable): `whitelist` (default: keeps plain chat verbatim while extracting only workspace/rule files from 11 heavy IDEs), `false` (minimal), `strip` (clean) |
| `HTTPS_PROXY` / `HTTP_PROXY` / `ALL_PROXY` | - | Global default outbound proxy (respects IPv6/wildcard `NO_PROXY`; per-account HTTP/SOCKS5 proxies override in Console) |
| `ALLOW_CLOUD_SANDBOX_TOOLS` | `false` | Default-deny upstream cloud sandbox tools for multi-tenant isolation (opt-in only for single-tenant private setups) |
| `REDACT_UPSTREAM_ACCOUNT_PII` | `true` | Per-slot dynamic streaming redaction of upstream account email / distinctive name / 12-digit ID |
| `TRUST_PROXY` | `loopback` | Reverse-proxy IP trust policy: `loopback` / `private` / `cloudflare` / `all` / `off` or custom IPs/CIDRs |
| `MAX_INFLIGHT_PER_KEY` / `RATE_LIMIT_COOLDOWN_MAX_MS` | `4` / `300000` | Max concurrent requests per slot (`1–16`) and exponential 429 cooldown cap in ms (default 5 min) |
| `WARM_SESSION_TTL_MS` / `PARKED_WS_IDLE_TTL_MS` / `MAX_WARM_SESSIONS` | `3600000` / `3600000` / `256` | Warm session cache & parked 16-thread WS keepalive TTL (60 min direct OAuth; capped at 25 min for proxied/Cookie accounts) |
| `TASK_LANE_STATEFUL` / `TASK_LANE_AUTO_CLEANUP` / `TASK_LANE_ANCHOR_NAME` | `true` / `true` / `q2a-opus-anchor` | Experimental `quick-opus55` state & cleanup controls (**note: auto-cleanup also empties the account's cloud trash on AWS Quick**) |
| `TASK_LANE_ANCHOR_PROMPT` / `TASK_LANE_TOOL_SPEC_EVERY` / `PROACTIVE_WORKSPACE_TOOLS` / `TOOL_BRIDGE_EXTRA_NOTE` | default / `6` / `true` / - | Optional prompt & tool-bridge strategy overrides (all hot-configurable in Console → **Routing & Strategy**) |
| `AWS_QUICK_LOCALE` / `AWS_QUICK_APP_VERSION` | `en-US` / `1.2.4759` | Upstream locale and desktop version header override |
| `UPDATE_CHECK_REPO` / `DISABLE_SELF_UPDATE` | `kuk-888/aws-quick2api` / `false` | Release check repo (`off` to disable) and toggle to disable Web Console self-update endpoints |

</details>
---

## Known Limitations

- **Sampling parameters (`temperature`, `top_p`, `max_tokens`, `stop`, `seed`)**: Not enforced upstream; accepted for client compatibility and reported via response headers.
- **`response_format` & `n > 1`**: Structured JSON output is soft-bridged across all three APIs (OpenAI Chat `response_format`, Responses `text.format`, Anthropic `output_config.format` without returning `400`); `n > 1` is not supported and returns an explicit `400` error.
- **Attachments**: Image inputs (PNG/JPG/WebP/GIF, up to 10 per turn; exceeding returns `400`) and PDF/document inputs (Anthropic `document`, OpenAI Chat `file`, Responses `input_file`; up to 5 per turn; exceeding returns `400`) are supported. With both OAuth and Web Cookie credentials, multi-image turns (≥2 images or >20 KB) and binary files like PDFs upload natively out-of-band at full resolution (up to 10 MB per file; upload failures return explicit errors without silent downgrade); other credentials and single tiny images use `sharp` inline compression. Audio attachments are not supported yet.
- **Non-chat endpoints**: Embeddings, image generation, TTS, and Whisper are not supported.

---

## Community

- For bug reports and feature requests, please open an issue on [GitHub Issues](https://github.com/kuk-888/aws-quick2api/issues).
- Join our [Telegram Community Group](https://t.me/+-2B2GA8qESpjYWZl) for discussions and support.
- Thanks to the [LINUX DO](https://linux.do) community for providing an open and friendly technical exchange platform.

---

## License

[MIT](./LICENSE)
