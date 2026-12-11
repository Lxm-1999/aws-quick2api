import type { NormalizedTool } from '../core/types.js';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { QUICK_APP_VERSION, QUICK_DESKTOP_USER_AGENT } from './oauth-client.js';
import { assertSafeWsHost } from './host-policy.js';
import type { CloudSessionMeta, QuickQuotaUsage } from './types.js';

const OUTPOST_SURFACE_TYPE =
  process.platform === 'win32' ? 'QUICK_WORK_DESKTOP_WINDOWS' : 'QUICK_WORK_DESKTOP_MAC';

export interface SncsSession {
  jwt: string;
  actorArn?: string;
  wsHost: string;
  tenantUrl: string;
  wsPath?: string;
  accountId?: string;
  region?: string;
  provider?: string;
  usableUntil?: number;
}

const DEFAULT_AGENT_PATH = '/Applications/Amazon Quick.app/Contents/Resources/agent/quickwork-agent';
const DEFAULT_RESOURCES_PATH = '/Applications/Amazon Quick.app/Contents/Resources';
const SESSION_SKEW_MS = 30_000;

/**
 * Detects a half-written PyInstaller bundle. The agent imports `zoneinfo` at startup, so a bundle
 * whose `_internal/tzdata` is missing (or holds no zone files) dies with
 * `FileNotFoundError: ..._internal\\tzdata\\zoneinfo\\UTC` before it ever prints `OUTPOST_PORT:`.
 * Amazon Quick's updater can leave exactly that state behind (it rewrites `_internal` in place),
 * and the previous probe order picked it first, so every local-tool discovery failed.
 *
 * Only a bundle that is provably a PyInstaller layout is judged: without an `_internal` sibling
 * directory the packaging may simply be different, so the candidate stays acceptable.
 */
export function isAgentBundleTruncated(agentPath: string): boolean {
  const internalDir = path.join(path.dirname(agentPath), '_internal');
  try {
    if (!fs.statSync(internalDir).isDirectory()) return false;
  } catch {
    return false;
  }
  const tzRoot = path.join(internalDir, 'tzdata');
  try {
    if (!fs.statSync(tzRoot).isDirectory()) return false;
  } catch {
    return true;
  }
  let entries: string[];
  try {
    entries = fs.readdirSync(tzRoot);
  } catch {
    return false;
  }
  if (entries.length === 0) return true;
  const zoneinfo = path.join(tzRoot, 'zoneinfo');
  try {
    return fs.readdirSync(zoneinfo).length === 0;
  } catch {
    // tzdata holds files directly instead of a zoneinfo subdir; treat as intact.
    return false;
  }
}

/**
 * Resolves the agent executable path. An explicit path (QUICKWORK_AGENT_PATH) always wins;
 * on Windows the installed Amazon Quick / Quickwork locations are probed in order, because the
 * macOS default never exists there and the outpost (41 local tools) would silently never start.
 * Truncated bundles are skipped while an intact install exists, and reported clearly when none is.
 */
export function resolveAgentPath(explicit?: string): string {
  if (explicit?.trim()) return explicit.trim();

  if (process.platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA || '';
    const programFiles = process.env.PROGRAMFILES || '';
    const candidates = [
      localAppData && path.join(localAppData, 'quickwork', 'agent', 'quickwork-agent.exe'),
      localAppData && path.join(localAppData, 'shared', 'agent', 'quickwork-agent.exe'),
      programFiles && path.join(programFiles, 'Amazon Quick', 'resources', 'agent', 'quickwork-agent.exe'),
      DEFAULT_AGENT_PATH,
    ].filter((p): p is string => Boolean(p));
    const present = candidates.filter((candidate) => fs.existsSync(candidate));
    for (const candidate of present) {
      if (!isAgentBundleTruncated(candidate)) return candidate;
    }
    if (present.length > 0) {
      throw new Error(
        'quickwork-agent install is incomplete (missing _internal/tzdata zone files) at: ' +
          present.join(', ') + '. Reinstall Amazon Quick, or set QUICKWORK_AGENT_PATH to an intact agent executable.',
      );
    }
    throw new Error(
      'quickwork-agent not found. Tried: ' + candidates.join(', ') + '. ' +
        'Install Amazon Quick / Quickwork agent or set QUICKWORK_AGENT_PATH to the agent executable.',
    );
  }

  return DEFAULT_AGENT_PATH;
}

const LOCAL_LIST_TIMEOUT_MS = 15_000;
const LOCAL_INVOKE_TIMEOUT_MS = 120_000;

export interface OutpostLocalToolDefinition {
  name?: string;
  description?: string;
  input_schema?: unknown;
  inputSchema?: unknown;
}

export interface OutpostLocalToolsResponse {
  outpost_id?: string;
  outpost_name?: string;
  outpost_type?: string;
  tools: OutpostLocalToolDefinition[];
}

/**
 * Maps outpost tool definitions (`input_schema` / `inputSchema`) onto the project's
 * `NormalizedTool`. Tolerates missing fields and never throws.
 */
export function normalizeOutpostToolDefinitions(defs: unknown): NormalizedTool[] {
  if (!Array.isArray(defs)) return [];
  const out: NormalizedTool[] = [];
  for (const raw of defs) {
    if (!raw || typeof raw !== 'object') continue;
    const def = raw as OutpostLocalToolDefinition;
    const name = typeof def.name === 'string' ? def.name.trim() : '';
    if (!name) continue;
    const schema = def.input_schema ?? def.inputSchema;
    const normalized: NormalizedTool = {
      name,
      inputSchema:
        schema && typeof schema === 'object' && !Array.isArray(schema)
          ? (schema as Record<string, unknown>)
          : {},
    };
    if (typeof def.description === 'string' && def.description) {
      normalized.description = def.description;
    }
    out.push(normalized);
  }
  return out;
}

/** Builds the exact JSON body for `POST /local/invoke_tool`. Exported for testing. */
export function buildInvokeLocalToolBody(
  toolName: string,
  args: Record<string, unknown>,
): { tool_name: string; arguments: Record<string, unknown> } {
  return { tool_name: toolName, arguments: args };
}

/** Parses a local endpoint response as JSON, falling back to plain text. */
async function parseLocalResponse(resp: Response): Promise<unknown> {
  const text = await resp.text();
  if (!text) return undefined;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return text;
  }
}

/**
 * Manages a headless `quickwork-agent --outpost-only` child process,
 * caches the active SNCS JWT session, and queries live account quota (`profile/usage`).
 */
export class OutpostHandle {
  private child: ChildProcessWithoutNullStreams;
  private readonly port: number;
  readonly instanceToken: string;

  private cachedSession: SncsSession | null = null;
  private cachedOutpostId: string | null = null;
  private inFlightSession: Promise<SncsSession> | null = null;
  private importedToken: { jwt: string; wsHost: string; outpostId?: string; expiresAt?: number } | null = null;

  setImportedToken(input: { jwt: string; wsHost?: string; outpostId?: string; expiresAt?: number } | null): void {
    if (!input || !input.jwt.trim()) {
      this.importedToken = null;
      return;
    }
    this.importedToken = {
      jwt: input.jwt.trim(),
      wsHost: (input.wsHost || this.cachedSession?.wsHost || '').trim(),
      outpostId: input.outpostId?.trim(),
      expiresAt: input.expiresAt,
    };
  }

  private constructor(child: ChildProcessWithoutNullStreams, port: number, instanceToken: string) {
    this.child = child;
    this.port = port;
    this.instanceToken = instanceToken;
  }

  static async start(opts?: { agentPath?: string; port?: number; timeoutMs?: number }): Promise<OutpostHandle> {
    const agentPath = resolveAgentPath(opts?.agentPath);
    const port = opts?.port ?? 18780;
    const timeoutMs = opts?.timeoutMs ?? 20_000;

    if (!fs.existsSync(agentPath)) {
      throw new Error(`quickwork-agent not found at ${agentPath}. Install Amazon Quick.app first.`);
    }

    const instanceToken = crypto.randomBytes(32).toString('hex');
    const resourcesPath = path.resolve(path.dirname(agentPath), '..');

    const rawPath = process.env.PATH || process.env.Path || '';
    const childPath =
      process.platform === 'win32'
        ? rawPath
        : [rawPath, '/usr/bin', '/bin'].filter(Boolean).join(path.delimiter);
    const childTmp = process.env.TMPDIR || process.env.TEMP || process.env.TMP || os.tmpdir();
    const winEnv: Record<string, string> = {};
    if (process.platform === 'win32') {
      for (const k of [
        'USERPROFILE',
        'USERNAME',
        'SystemRoot',
        'SYSTEMROOT',
        'WINDIR',
        'COMSPEC',
        'PATHEXT',
        'TEMP',
        'TMP',
        'APPDATA',
        'LOCALAPPDATA',
      ]) {
        const v = process.env[k];
        if (typeof v === 'string' && v) winEnv[k] = v;
      }
    }

    const child = spawn(agentPath, ['--outpost-only', '--manifest', 'desktop', '--port', String(port)], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: {
        HOME: process.env.HOME || process.env.USERPROFILE || os.homedir(),
        PATH: childPath,
        USER: process.env.USER || process.env.USERNAME || '',
        TMPDIR: childTmp,
        LANG: process.env.LANG || 'en_US.UTF-8',
        PYTHONUTF8: '1',
        QUICKWORK_BUILD_STAGE: 'prod',
        QUICKWORK_CLOUD_MODE: '1',
        QUICKWORK_OUTPOST_PORT: String(port),
        QUICKWORK_RESOURCES_PATH: fs.existsSync(resourcesPath) ? resourcesPath : DEFAULT_RESOURCES_PATH,
        ...winEnv,
        ...(process.env.HTTPS_PROXY ? { HTTPS_PROXY: process.env.HTTPS_PROXY } : {}),
        ...(process.env.HTTP_PROXY ? { HTTP_PROXY: process.env.HTTP_PROXY } : {}),
      },
    });

    child.stderr?.resume();
    child.stdin.on('error', () => {});
    child.stdin.write(`${instanceToken}\n`);

    await new Promise<void>((resolve, reject) => {
      let settled = false;
      let buf = '';
      const onData = (chunk: Buffer) => {
        buf += chunk.toString('utf8');
        if (buf.includes('OUTPOST_PORT:')) {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          child.stdout.off('data', onData);
          child.off('exit', onExit);
          child.off('error', onError);
          child.stdout?.resume();
          child.stderr?.resume();
          resolve();
        }
      };
      const onExit = (code: number | null) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        child.stdout.off('data', onData);
        child.off('error', onError);
        reject(new Error(`quickwork-agent exited early with code ${code}`));
      };
      const onError = (err: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        child.stdout.off('data', onData);
        child.off('exit', onExit);
        reject(err);
      };
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        child.stdout.off('data', onData);
        child.off('exit', onExit);
        child.off('error', onError);
        try {
          child.kill('SIGKILL');
        } catch {
          // ignore
        }
        reject(new Error('Timed out waiting for OUTPOST_PORT'));
      }, timeoutMs);
      child.stdout.on('data', onData);
      child.once('exit', onExit);
      child.once('error', onError);
    });

    child.on('error', () => {});
    return new OutpostHandle(child, port, instanceToken);
  }

  async getSncsSession(forceRefresh = false): Promise<SncsSession> {
    if (this.importedToken) {
      return {
        jwt: this.importedToken.jwt,
        wsHost: this.importedToken.wsHost,
        tenantUrl: this.importedToken.wsHost ? `https://${this.importedToken.wsHost}` : '',
        provider: 'imported-token',
        usableUntil: this.importedToken.expiresAt ? Math.floor(this.importedToken.expiresAt / 1000) : undefined,
      };
    }
    if (!forceRefresh && this.cachedSession) {
      const expMs = this.cachedSession.usableUntil ? this.cachedSession.usableUntil * 1000 : Date.now() + 60_000;
      if (Date.now() + SESSION_SKEW_MS < expMs) {
        return this.cachedSession;
      }
    }
    if (this.inFlightSession) return this.inFlightSession;

    this.inFlightSession = (async () => {
      const resp = await fetch(`http://127.0.0.1:${this.port}/auth/sncs-session`, {
        headers: { Authorization: `Bearer ${this.instanceToken}` },
        signal: AbortSignal.timeout(15_000),
      });
      if (!resp.ok) {
        const text = await resp.text().catch(() => '');
        throw new Error(`Outpost /auth/sncs-session failed (${resp.status}): ${text}`);
      }
      const body = (await resp.json()) as Record<string, unknown>;
      const session: SncsSession = {
        jwt: String(body.id_token || ''),
        actorArn: body.actor_arn ? String(body.actor_arn) : undefined,
        wsHost: String(body.ws_host || ''),
        tenantUrl: String(body.tenant_url || (body.ws_host ? `https://${body.ws_host}` : '')),
        wsPath: body.ws_path ? String(body.ws_path) : undefined,
        accountId: body.aws_account_id ? String(body.aws_account_id) : undefined,
        region: body.region ? String(body.region) : undefined,
        provider: body.provider ? String(body.provider) : undefined,
        usableUntil: typeof body.usable_until === 'number' ? body.usable_until : undefined,
      };
      this.cachedSession = session;
      return session;
    })().finally(() => {
      this.inFlightSession = null;
    });

    return this.inFlightSession;
  }

  async getOutpostId(): Promise<string> {
    if (this.importedToken?.outpostId) return this.importedToken.outpostId;
    if (this.cachedOutpostId) return this.cachedOutpostId;
    const resp = await fetch(`http://127.0.0.1:${this.port}/local/outpost-id`, {
      headers: { Authorization: `Bearer ${this.instanceToken}` },
      signal: AbortSignal.timeout(15_000),
    });
    if (!resp.ok) {
      throw new Error(`Outpost /local/outpost-id failed (${resp.status})`);
    }
    const body = (await resp.json()) as { outpostId?: string };
    if (!body.outpostId) {
      throw new Error('Missing outpostId from /local/outpost-id');
    }
    this.cachedOutpostId = body.outpostId;
    return body.outpostId;
  }

  async getProfileUsage(): Promise<QuickQuotaUsage> {
    const [session, outpostId] = await Promise.all([this.getSncsSession(), this.getOutpostId()]);
    const safeHost = assertSafeWsHost(session.wsHost);
    const resp = await fetch(`https://${safeHost}/integration/quick-work/qbs-event`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${session.jwt}`,
        'User-Agent': QUICK_DESKTOP_USER_AGENT,
        'x-amzn-qs-internal-trace-id': crypto.randomUUID(),
      },
      signal: AbortSignal.timeout(30_000),
      body: JSON.stringify({
        eventType: 'invokeAgent',
        eventBody: {
          invokeAgent: {
            path: 'profile/usage',
            queryParams: {
              surfaceType: OUTPOST_SURFACE_TYPE,
              appVersion: QUICK_APP_VERSION,
              _method: 'GET',
            },
            body: {},
            outpostId,
          },
        },
      }),
    });
    if (!resp.ok) {
      throw new Error(`profile/usage failed with HTTP ${resp.status}`);
    }
    const envelope = (await resp.json()) as {
      eventResponse?: { invokeAgentResponse?: { body?: string } | string };
    };
    const rawInv = envelope?.eventResponse?.invokeAgentResponse;
    const apiResp = typeof rawInv === 'string' ? (JSON.parse(rawInv) as { body?: string }) : rawInv;
    const usageJson = typeof apiResp?.body === 'string' ? (JSON.parse(apiResp.body) as QuickQuotaUsage) : {};
    return usageJson;
  }

  async listCloudSessions(limit = 50): Promise<CloudSessionMeta[]> {
    const [session, outpostId] = await Promise.all([this.getSncsSession(), this.getOutpostId()]);
    const safeHost = assertSafeWsHost(session.wsHost);
    const resp = await fetch(`https://${safeHost}/integration/quick-work/qbs-event`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${session.jwt}`,
        'User-Agent': QUICK_DESKTOP_USER_AGENT,
        'x-amzn-qs-internal-trace-id': crypto.randomUUID(),
      },
      signal: AbortSignal.timeout(30_000),
      body: JSON.stringify({
        eventType: 'invokeAgent',
        eventBody: {
          invokeAgent: {
            path: 'api/ws-rpc',
            queryParams: {
              surfaceType: OUTPOST_SURFACE_TYPE,
              appVersion: QUICK_APP_VERSION,
              _method: 'POST',
            },
            body: {
              type: 'session_list',
              payload: {
                limit,
                profileGeneration: 0,
                includePromotedSessions: true,
                pageRequestId: Date.now(),
              },
            },
            outpostId,
          },
        },
      }),
    });
    if (!resp.ok) {
      throw new Error(`session_list failed with HTTP ${resp.status}`);
    }
    const envelope = (await resp.json()) as {
      eventResponse?: { invokeAgentResponse?: { body?: string } | string };
    };
    const rawInv = envelope?.eventResponse?.invokeAgentResponse;
    const apiResp = typeof rawInv === 'string' ? (JSON.parse(rawInv) as { body?: string }) : rawInv;
    const body = typeof apiResp?.body === 'string' ? (JSON.parse(apiResp.body) as { frames?: Array<{ type?: string; payload?: { sessions?: CloudSessionMeta[] } }> }) : {};
    const frame = (body.frames || []).find((f) => f.type === 'session_list');
    return (frame?.payload?.sessions || []).map((s) => ({
      id: String(s.id),
      title: String(s.title || '(Untitled)'),
      created_at: Number(s.created_at || 0),
      updated_at: Number(s.updated_at || 0),
      message_count: Number(s.message_count || 0),
    }));
  }

  /**
   * Local outpost HTTP call authenticated with the agent's own instance token.
   * Never includes the token in error messages.
   */
  private async localRequest(
    method: 'GET' | 'POST',
    endpoint: string,
    body?: Record<string, unknown>,
    timeoutMs = LOCAL_LIST_TIMEOUT_MS,
    signal?: AbortSignal,
  ): Promise<unknown> {
    let resp: Response;
    try {
      resp = await fetch(`http://127.0.0.1:${this.port}${endpoint}`, {
        method,
        headers: {
          Authorization: `Bearer ${this.instanceToken}`,
          ...(body ? { 'Content-Type': 'application/json' } : {}),
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
        // Caller signal (client disconnect) is merged with the timeout so an abort frees the agent-side request.
        signal: signal ? AbortSignal.any([AbortSignal.timeout(timeoutMs), signal]) : AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      throw new Error(`Outpost ${endpoint} request failed: ${detail}`);
    }
    if (!resp.ok) {
      const text = await resp.text().catch(() => '');
      throw new Error(`Outpost ${endpoint} failed (${resp.status}): ${text.slice(0, 500)}`);
    }
    return parseLocalResponse(resp);
  }

  /** GET /local/list_tools — list locally available agent tools. */
  async listLocalTools(): Promise<OutpostLocalToolsResponse> {
    const data = await this.localRequest('GET', '/local/list_tools');
    if (!data || typeof data !== 'object' || !Array.isArray((data as OutpostLocalToolsResponse).tools)) {
      return { tools: [] };
    }
    return data as OutpostLocalToolsResponse;
  }

  /** POST /local/invoke_tool — invoke a local tool by name. */
  async invokeLocalTool(toolName: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> {
    return this.localRequest(
      'POST',
      '/local/invoke_tool',
      buildInvokeLocalToolBody(toolName, args),
      LOCAL_INVOKE_TIMEOUT_MS,
      signal,
    );
  }

  isAlive(): boolean {
    return this.child.exitCode === null && this.child.signalCode === null && !this.child.killed;
  }

  onExit(cb: () => void): void {
    if (!this.isAlive()) {
      cb();
      return;
    }
    this.child.once('exit', () => cb());
  }

  stop(): void {
    if (!this.child.killed) {
      this.child.kill('SIGTERM');
    }
  }
}
