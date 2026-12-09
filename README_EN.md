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

- **🔌 Full OpenAI & Anthropic Compatibility**: Exposes OpenAI (`/v1/chat/completions`, `/v1/responses`, `/v1/models`) and Anthropic (`/v1/messages`, `/v1/messages/count_tokens`) endpoints with SSE streaming, tool/function calling (MCP), extended thinking, native web search, and multi-image / PDF parsing.
- **💻 Ready for Modern AI Coding Clients**: Natively tested across 11+ clients including **Claude Code, Codex CLI, Cursor, Windsurf, Cline, Roo Code, Kilo Code, OpenCode, ZCode, and Cherry Studio** — with automatic tool-name normalization, JSON escape repair, large-scale MCP toolset support, and auto-managed Coding Agents.
- **🚀 Multi-Tier Routing & Experimental Opus 5.5 Lane**: Supports `quick-fast` / `quick-balanced` / `quick-smart` tiers (`quick-balanced` recommended for daily coding; see routing table below) plus an opt-in **experimental Opus 5.5 task-lane route (`quick-opus55`)**, common Claude / Codex aliases, and per-request thinking effort overrides (`off` to `max`).
- **🌐 Headless Setup · 2-Step Web OAuth**: Deploy anywhere via a single Docker command; add accounts through the built-in **2-step OAuth PKCE wizard** (90-day auto-refresh, automatic tenant & profile discovery), browser `Copy as cURL` Cookie import, or batch JSON backup/restore.
- **⚡ Incognito Privacy & 1–3s Warm Follow-Ups**: Native incognito mode keeps your AWS Quick sidebar clean while dedicated WebSocket keepalive & incremental reuse deliver **1.2–3.2s** multi-turn TTFT, automatic out-of-band uploads for oversized contexts, Cloudflare anti-524 heartbeats, and seamless multi-account failover.
- **🛡️ Multi-Tenant Isolation & Built-in Web Console**: Bilingual (EN/ZH) Light/Dark dashboard at `/dashboard` featuring quota-aware pool scheduling, per-account HTTP/SOCKS5 proxies, strict account-group & `sk-aq-...` sub-key scoping (model allowlist, concurrency, quota, expiry), default-deny cloud sandbox isolation, streaming upstream account PII redaction, metadata-only traces, and **one-click lossless Web self-update**.

<details>
<summary>Advanced Technical Details (For Developers & Operators)</summary>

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

| Model ID | Mode | Default Reasoning | Observed Routed Model | Best For |
| :--- | :--- | :--- | :--- | :--- |
| `quick-fast` | `fast` | `off` | `us.anthropic.claude-haiku-5-5` | Fast everyday Q&A and high concurrency |
| `quick-balanced` | `balanced` | `off` | `us.anthropic.claude-sonnet-5-5` | **Recommended daily default for Claude Code / IDE tool workflows** |
| `quick-balanced-think` | `balanced` | `medium` | `us.anthropic.claude-sonnet-5-5` | Balanced tasks with thinking enabled |
| `quick-smart` | `smart` | `off` | `us.anthropic.claude-sonnet-5` / `us.anthropic.claude-opus-5-5` (dynamic) | Complex reasoning and architecture tasks |
| `quick-smart-think` | `smart` | `high` | `us.anthropic.claude-sonnet-5` / `us.anthropic.claude-opus-5-5` (dynamic) | Deep reasoning with high thinking effort |
| `quick-advanced` | `advanced` | `high` | Account-dependent | Requires Advanced entitlement; disable if unavailable on your plan |
| `quick-opus55` | `smart` (task lane) | `off` (upgradeable per request) | `us.anthropic.claude-opus-5-5` (upstream-dependent) | **Opt-in (experimental)**: disabled by default; enable via `TASK_LANE_ENABLED=true` or Console hot toggle, see [task-lane-opus55.md](./docs/task-lane-opus55.md) |

> **Dynamic Routing (Important)**: Underlying models are assigned server-side by AWS Quick and cannot be pinned from the client. In live probes, `fast` typically lands on `claude-haiku-5-5` (1M context), `balanced` on `claude-sonnet-5-5`, and **`smart` is dynamically routed by AWS Quick to `claude-sonnet-5` or `claude-opus-5-5`** depending on upstream routing policies. **Client Model Tip**: `quick-balanced` (typically routed to the newer `claude-sonnet-5-5`) delivers the best balance of tool-calling reliability and low latency, making it the recommended daily default for Claude Code and IDE clients; use `quick-smart` / `quick-smart-think` when your subscription routes `smart` to `claude-opus-5-5` or for dedicated deep-reasoning turns. With `SHOW_ROUTED_MODEL_IN_THINKING=true` (default), line 1 of the opening thinking block surfaces mode, thinking effort, and the live observed routed model (`routed=` / `routed≈`; non-streaming responses always show exact `routed=`) on thinking-enabled turns (`effort != off` or upstream thinking) while keeping plain `effort=off` replies clean. Every request exposes `x-quick-mode` and `x-quick-effort` HTTP response headers (non-streaming requests and streaming requests on observed slots also return `x-quick-routed-model`; for the very first streaming turn on an unobserved cold slot before `turn_usage`, see the thinking header or console trace logs), OpenAI `system_fingerprint`, and console request logs. Hot-toggleable in **Routing & Strategy** (`true` / `always` / `false`).
>
> **Aliases & Overrides**: Common Claude aliases (`claude-sonnet-4-6`, `claude-opus-4-6`, `claude-fable-5-2` / `fable`, etc.), Codex CLI default models (`gpt-5-codex`, `gpt-5.1-codex*`, `gpt-5.2-codex*`, `gpt-5.3-codex*`, `codex-latest` -> `quick-smart`; `codex-mini*` -> `quick-fast`), and parenthetical hints (e.g. `quick-balanced(Sonnet)`, `quick-smart(max)`) are accepted automatically. Reasoning effort (`off` / `low` / `medium` / `high` / `max`) can be overridden and passed through natively via `reasoning_effort`, `reasoning.effort`, `thinking.enabled`, `output_config.effort`, `enable_thinking`, `-max` suffixes, or bracket syntax (`quick-smart[effort=max]`).

---

## Quick Start

### Requirements
- Node.js `>= 22.13.0` (or Docker)

### Run Locally

```bash
git clone https://github.com/kuk-888/aws-quick2api.git
cd aws-quick2api
npm install
npm test

cp .env.example .env
# Optional: set a strong random ADMIN_PASSWORD in .env (required on remote servers). Leave GATEWAY_TOKEN unset:
# a random sk-aq-... key is generated on first start (copy it from Console -> Sub-Keys). Placeholder values are rejected at startup.
npm start
```

### Run with Docker Compose

Uses the published multi-arch (`linux/amd64`, `linux/arm64`) GHCR image (`ghcr.io/kuk-888/aws-quick2api:latest`) by default:

```bash
cp .env.example .env
docker compose up -d
```

To upgrade later:

```bash
docker compose pull && docker compose up -d
```

To build from local source instead, comment out `image:` and uncomment `build: .` in `docker-compose.yml`, then run `docker compose up -d --build`.

> **Lossless Upgrades & One-Click Web Self-Update (Zero Data Loss)**: All runtime state is decoupled from the code/image — upstream pool credentials and routing settings persist atomically in `./data/pool-state.json` (with debounced best-effort mirroring back to writable `.env` on structural edits and OAuth rotations), while client sub-keys (`gateway-keys.json`), model toggles (`model-access.json`), usage ledger (`usage-ledger.json`), metadata-only request audit logs (`request-traces.json`), and admin sessions stay in `./data/`:
> - **One-Click Web Self-Update (Docker & Source, zero `docker.sock`)**: Once running under the `bootstrap.js` supervisor (pull the latest Docker image once, or start host installs via `npm start` / `node dist/src/bootstrap.js`), click the version pill in the Web Console → **Update & Restart**. Every update verifies `SHA256SUMS.txt`, checks the native dependency fingerprint (`depsHash`), flushes state cleanly, restarts in-place (~2–5s), and auto-rolls back if the new release crashes within startup grace (manual rollback is also one click away; releases that bump native dependencies like `sharp`/`ws` are safely blocked with terminal upgrade commands).
> - **Docker CLI Upgrade**: Keep `./.env` and `./data`, then run `docker compose pull && docker compose up -d` (a newer built-in image automatically supersedes any older cached hot-update);
> - **Source CLI Upgrade**: Keep `.env` and `data/`, then run `git pull && npm ci && npm run build` and restart (using `npm start` or `node dist/src/bootstrap.js`);
> - **One-time permission step only when upgrading Docker from `<= v0.1.15`**: `v0.1.16+` runs as non-root (`node`, UID/GID `1000:1000`) with `cap_drop: [ALL]`. If your existing `./data` or `.env` is owned by `root`, run `chown -R 1000:1000 data .env` once before upgrading.

- **Web Console**: `http://127.0.0.1:3456/dashboard`
- **OpenAI Base URL**: `http://127.0.0.1:3456/v1`
- **Anthropic Base URL**: `http://127.0.0.1:3456`

---

## Environment Variables

See [.env.example](./.env.example) for the full template:

| Variable | Default | Description |
| :--- | :--- | :--- |
| `HOST` / `PORT` | `127.0.0.1` / `3456` | Bind host and port (`0.0.0.0` inside Docker) |
| `GATEWAY_TOKEN` | - | Optional bootstrap bearer token(s), comma-separated. Seeded once into the console and tagged `.env`; afterwards the console is authoritative: deleting it there revokes it permanently (not re-created on restart), while removing/changing it in `.env` removes/replaces that key on next restart. Unset = a random key is auto-generated. Placeholder values (e.g. `sk-aq-change-me`) are rejected at startup |
| `ENABLE_DASHBOARD` | `true` | Enable Web Console (`false` disables all console routes) |
| `ADMIN_PASSWORD` | - | Console login password (required on remote servers; if unset, first-time setup is restricted to localhost `127.0.0.1`/`::1`) |
| `QUICK_TOKENS` | `local-outpost` | Upstream credentials (can also be added via OAuth/Cookie in Console) |
| `DISABLED_MODELS` | - | Comma-separated model IDs to hide (e.g. `quick-advanced` if unavailable on your plan) |
| `INCOGNITO` | `true` | Native incognito mode (zero AWS cloud history; hot-toggleable in Console). Keep `true` for **multi-credential routing / zero cloud history**; set `false` for **personal / high-concurrency** workloads (e.g. Claude Code subagents) so turns still resume via cloud `thread_id` even if a parked WS disconnects or is evicted |
| `WEB_SEARCH_ENABLED` | `true` | Enable AWS Quick native web search |
| `SHOW_ROUTED_MODEL_IN_THINKING` | `true` | Controls the routed-model & effort header inside thinking/reasoning blocks (compatibility alias `SHOW_THINKING_METADATA`; hot-toggleable in Console → **Routing & Strategy**, persisted to `pool-state.json`; downstream-only and never replayed upstream, zero content-filter impact): `true` (default: shows `routed=`/`routed≈` only on thinking-enabled turns, keeping plain `effort=off` and explicitly disabled thinking replies clean), `always` (forces display on every turn including `effort=off` and disabled thinking), `false` (off; `x-quick-*` HTTP headers & trace logs still remain) |
| `AWS_QUICK_LOCALE` | `en-US` | Locale sent to upstream |
| `AWS_QUICK_APP_VERSION` | `1.2.4759` | Desktop client version header override |
| `HTTPS_PROXY` / `HTTP_PROXY` / `ALL_PROXY` | - | Global default outbound proxy (case-insensitive, respects `NO_PROXY`; per-account `http://`, `https://`, `socks5://` and shorthand proxies can override in Console) |
| `SANITIZE_CLIENT_SYSTEM_PROMPT` | `whitelist` | 3 primary modes (hot-configurable in Console; `whitelist` by default): `whitelist` (whitelist diet: preserves plain chat & bespoke business prompts while extracting ONLY workspace env, official project rule files (`CLAUDE.md`/`CLAUDE.local.md`/`.claude/rules`, `AGENTS.md`/`AGENTS.override.md`/`AGENTS.local.md`, `.cursor/rules`, `.windsurf/rules`, `.clinerules`/`.cline/rules`, `.roo/rules`, `.kilo/rules`/`.kilocode/rules`, `GEMINI.md`/`.agents/rules`/`.agent/rules`, `.github/copilot-instructions.md`/`.github/instructions/`), custom `<skills>`, and `ToolSearch` index from 11 heavy coding IDE shells — **recommended for heavy IDEs / shared hubs / `smart`**), `false` (100% verbatim on plain chat; on tool turns only strips conflicting 3rd-party CLI/IDE brand identity lines & Codex boilerplate while keeping all business rules), `strip` (drop client `system` prose while preserving `<tool_call>` definitions & structured JSON constraints); legacy `true` remains silently supported for backward compatibility |
| `TASK_LANE_ANCHOR_PROMPT` / `TASK_LANE_TOOL_SPEC_EVERY` / `PROACTIVE_WORKSPACE_TOOLS` / `TOOL_BRIDGE_EXTRA_NOTE` | default / `6` / `true` / - | Optional prompt & tool-bridge controls (all hot-configurable in Console → **Routing & Strategy → Prompt & Tool Strategy**): custom `prompt_override` for Opus 5.5 anchor, periodic full tool-schema refresh interval (`0` = drift-only), proactive local-workspace lookup hint toggle, and optional ≤600-char extra preference note |
| `MAX_INFLIGHT_PER_KEY` / `RATE_LIMIT_COOLDOWN_MAX_MS` | `4` / `300000` | Max concurrent in-flight requests per account (`1–16`, default `4`, leaving headroom under upstream's 5-WS limit) and max exponential 429 cooldown cap in ms (default `300000` / 5 min; `0` uses default) |
| `TRUST_PROXY` | `loopback` | Client IP proxy trust policy: `loopback` (default: `127.0.0.1`/`::1`), `private` (Docker bridge / LAN multi-hop ingress), `cloudflare`, `all` (trusts private/Docker multi-hop proxies & Cloudflare CIDRs while blocking direct public non-CF spoofing of `X-Forwarded-For`/`CF-Connecting-IP`), `off`, or comma-separated proxy IPs/CIDRs |
| `WARM_SESSION_TTL_MS` / `PARKED_WS_IDLE_TTL_MS` / `MAX_WARM_SESSIONS` | `3600000` / `3600000` / `256` | Warm session cache & parked single-WS (16-thread multiplexed) idle keepalive TTL (60 min for direct OAuth; automatically capped at 25 min for proxied or Web Cookie/Outpost accounts to avoid proxy idle disconnects) |
| `UPDATE_CHECK_REPO` | `kuk-888/aws-quick2api` | GitHub `owner/repo` for non-blocking release check in Console (set `off` to disable) |
| `DISABLE_SELF_UPDATE` | `false` | Set to `true` to completely disable Web Console one-click hot-update & rollback endpoints |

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
