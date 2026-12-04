import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import type { NormalizedTool } from '../core/types.js';
import { QUICK_APP_VERSION, QUICK_DESKTOP_USER_AGENT } from './oauth-client.js';
import { assertSafeWsHost } from './outpost-singleton.js';
import type { CloudSessionMeta, QuickQuotaUsage } from './types.js';

const OUTPOST_SURFACE_TYPE =
  process.platform === 'win32' ? 'QUICK_WORK_DESKTOP_WINDOWS' : 'QUICK_WORK_DESKTOP_MAC';
const LOCAL_REQUEST_TIMEOUT_MS = 15_000;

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
const PORT_PROBE_TIMEOUT_MS = 400;

/**
 * Is something already listening on the outpost port?
 *
 * The agent authenticates each process with its own `instanceToken` (handed over on stdin), so an
 * agent started by ANOTHER gateway process can never be reused here — a second spawn is doomed to
 * fail on the busy port. But it only finds out AFTER loading its Python module graph, which costs
 * 6-9s of CPU per attempt (measured 2026-12-04: `module_graph +6098ms`, then exit code 1). Checking
 * the port first turns that into a millisecond failure.
 */
function isOutpostPortBusy(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect(port, '127.0.0.1');
    let settled = false;
    const finish = (busy: boolean) => {
      if (settled) return;
      settled = true;
      resolve(busy);
    };
    socket.setTimeout(PORT_PROBE_TIMEOUT_MS);
    // A connection that is ACCEPTED means a listener owns the port.
    socket.once('connect', () => {
      socket.destroy();
      finish(true);
    });
    socket.once('error', () => finish(false));
    socket.once('timeout', () => {
      socket.destroy();
      finish(false);
    });
  });
}

/** Shape returned by the outpost agent's `GET /local/list_tools` endpoint. */
export interface OutpostLocalToolDefinition {
  name: string;
  description?: string;
  input_schema?: Record<string, unknown>;
  inputSchema?: Record<string, unknown>;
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
export function normalizeOutpostToolDefinitions(
  defs: unknown,
): NormalizedTool[] {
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

/** Builds the exact JSON body for `POST /local/allowed_folders`. Exported for testing. */
export function buildAllowLocalFolderBody(folderPath: string): { path: string } {
  return { path: folderPath };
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
 * Resolves the agent executable path. `opts.agentPath` always wins; otherwise
 * platform-specific candidate locations are probed in order.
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
    for (const candidate of candidates) {
      if (fs.existsSync(candidate)) return candidate;
    }
    throw new Error(
      `quickwork-agent not found. Tried: ${candidates.join(', ')}. ` +
        'Install Amazon Quick / Quickwork agent or set QUICKWORK_AGENT_PATH to the agent executable.',
    );
  }

  return DEFAULT_AGENT_PATH;
}

/**
 * Builds the child-process environment.
 *
 * INHERITS the parent environment first. Rebuilding from scratch dropped variables the frozen
 * agent needs, which killed it on boot:
 *   - `pathlib.Path.home()` on Windows reads `USERPROFILE`, not `HOME`, so an empty inherited
 *     `USERPROFILE` produced `RuntimeError: Could not determine home directory.`
 *   - `QUICKWORK_BUILD_STAGE` must survive for the stage gate (`get_profile_stage` raises without it).
 * Both were verified by running the shipped agent directly: with the parent env it listens on the
 * outpost port and reaches the cloud; without it, it exits with code 1.
 */
export function buildAgentEnv(port: number, resourcesPath: string): NodeJS.ProcessEnv {
  const base: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: process.env.HOME || process.env.USERPROFILE || '',
    PATH: `${process.env.PATH || ''}${path.delimiter}/usr/bin${path.delimiter}/bin`,
    USER: process.env.USER || process.env.USERNAME || '',
    TMPDIR: process.env.TMPDIR || process.env.TEMP || '/tmp',
    LANG: process.env.LANG || 'en_US.UTF-8',
    PYTHONUTF8: '1',
    QUICKWORK_BUILD_STAGE: process.env.QUICKWORK_BUILD_STAGE || 'prod',
    QUICKWORK_CLOUD_MODE: '1',
    QUICKWORK_OUTPOST_PORT: String(port),
    QUICKWORK_RESOURCES_PATH: fs.existsSync(resourcesPath) ? resourcesPath : DEFAULT_RESOURCES_PATH,
    ...(process.env.HTTPS_PROXY ? { HTTPS_PROXY: process.env.HTTPS_PROXY } : {}),
    ...(process.env.HTTP_PROXY ? { HTTP_PROXY: process.env.HTTP_PROXY } : {}),
  };
  if (process.platform === 'win32') {
    // `USERPROFILE` is what Python's pathlib resolves on Windows; never leave it empty.
    base.USERPROFILE = process.env.USERPROFILE || base.HOME || '';
    base.LOCALAPPDATA = process.env.LOCALAPPDATA || '';
    base.APPDATA = process.env.APPDATA || '';
    base.SystemRoot = process.env.SystemRoot || '';
    base.TEMP = process.env.TEMP || process.env.TMP || '';
    base.TMP = process.env.TMP || process.env.TEMP || '';
  }
  return base;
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

  getAuthSource(): 'imported' | 'outpost' {
    return this.importedToken ? 'imported' : 'outpost';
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

    const instanceToken = crypto.randomBytes(32).toString('hex');
    const resourcesPath = path.resolve(path.dirname(agentPath), '..');

    // Fail fast instead of booting a Python runtime that is going to die on a busy port. The one
    // legitimate "busy" case is our own previous child that has not released the port yet; that is
    // handled by `getSharedOutpost()` keeping the live handle, so a busy port here is always foreign.
    if (await isOutpostPortBusy(port)) {
      throw new Error(`Outpost port ${port} is already in use by another process`);
    }

    const child = spawn(agentPath, ['--outpost-only', '--manifest', 'desktop', '--port', String(port)], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: buildAgentEnv(port, resourcesPath),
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

  /**
   * Shared helper for local outpost HTTP calls. Attaches the Bearer token,
   * enforces a uniform timeout, and throws a sanitized error on failure.
   * Never includes the token in error messages.
   */
  private async localRequest(
    method: 'GET' | 'POST',
    endpoint: string,
    body?: Record<string, unknown>,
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
        signal: AbortSignal.timeout(LOCAL_REQUEST_TIMEOUT_MS),
      });
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      throw new Error(`Outpost ${endpoint} request failed: ${detail}`);
    }
    if (!resp.ok) {
      const text = await resp.text().catch(() => '');
      throw new Error(`Outpost ${endpoint} failed (${resp.status}): ${text}`);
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
  async invokeLocalTool(toolName: string, args: Record<string, unknown>): Promise<unknown> {
    return this.localRequest('POST', '/local/invoke_tool', buildInvokeLocalToolBody(toolName, args));
  }

  /** GET /local/allowed_folders — list folders the agent may access. */
  async getAllowedFolders(): Promise<unknown> {
    return this.localRequest('GET', '/local/allowed_folders');
  }

  /** POST /local/allowed_folders — allow a local folder. */
  async allowLocalFolder(folderPath: string): Promise<unknown> {
    return this.localRequest('POST', '/local/allowed_folders', buildAllowLocalFolderBody(folderPath));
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
