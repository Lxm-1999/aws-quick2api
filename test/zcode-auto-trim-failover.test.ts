import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { inspectZCodeSession } from '../src/core/zcode-session-hygiene.js';
import { loadConfigFromEnv } from '../src/core/config.js';
import { GatewayError } from '../src/core/types.js';
import type { ClientKind } from '../src/core/client-detect.js';
import { REWIND_HINT_MARKER } from '../src/core/client-rewind-hint.js';

/**
 * End-to-end: the every-account content-filter soft-fail branch in turn-failover must read the live
 * routing-panel switch (`zcodeAutoTrimOnFilter`) and, when on, clean the caller's ZCode session.
 * Uses a throwaway sqlite fixture; NEVER touches the real ~/.zcode database.
 */
const KEY_A = 'web:unit-test-web-id-a|mbtc-fake-cookie-unit-a|aws-ds-access-token=unit-tok-a';
const KEY_B = 'web:unit-test-web-id-b|mbtc-fake-cookie-unit-b|aws-ds-access-token=unit-tok-b';
const SID = 'sess_unit1';
const NOTICE = '[gateway] Upstream content safety check blocked this reply';
const CLEANUP_FAILED = '自动清理未成功';

function fixture(): { db: string; dir: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zcode-autotrim-fo-'));
  const db = path.join(dir, 'db.sqlite');
  const script = `
import sqlite3, json, sys
db, sid = sys.argv[1], sys.argv[2]
con = sqlite3.connect(db)
con.executescript('''
CREATE TABLE session (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, workspace_id TEXT, parent_id TEXT,
  slug TEXT NOT NULL, directory TEXT NOT NULL, path TEXT, title TEXT NOT NULL, version TEXT NOT NULL,
  task_type TEXT DEFAULT 'interactive', title_source TEXT DEFAULT 'first_input', owner_project_path TEXT,
  time_created INTEGER, time_updated INTEGER, time_archived INTEGER, time_deleted INTEGER);
CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, time_created INTEGER,
  time_updated INTEGER, data TEXT NOT NULL, sequence INTEGER);
CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT NOT NULL, session_id TEXT NOT NULL,
  time_created INTEGER, time_updated INTEGER, data TEXT NOT NULL, sequence INTEGER);
''')
con.execute('INSERT INTO session (id,project_id,slug,directory,title,version,time_created,time_updated) VALUES (?,?,?,?,?,?,?,?)',
            (sid, 'p', 's', 'D:/t', 't', '0.1', 1, 1))
for i, (role, txt) in enumerate([('system', 'sys'), ('user', 'trigger long context'), ('assistant', 'answer'), ('user', 'follow up')]):
    mid = 'msg_%d' % i
    con.execute('INSERT INTO message (id,session_id,time_created,time_updated,data,sequence) VALUES (?,?,?,?,?,?)',
                (mid, sid, 1, 1, json.dumps({'role': role}), i))
    con.execute('INSERT INTO part (id,message_id,session_id,time_created,time_updated,data,sequence) VALUES (?,?,?,?,?,?,?)',
                ('part_%d' % i, mid, sid, 1, 1, json.dumps({'type': 'text', 'text': txt}), i))
con.commit()
con.close()`;
  const py = spawnSync(process.platform === 'win32' ? 'python' : 'python3', ['-X', 'utf8', '-c', script, db, SID], {
    encoding: 'utf8',
  });
  assert.equal(py.status, 0, `fixture setup failed: ${py.stderr}`);
  return { db, dir };
}

const ENV_KEYS = [
  'GW_ZCODE_DB',
  'GW_SIDECAR_DIR',
  'CONTENT_FILTER_RECOVERY',
  'CONTENT_FILTER_SOFT_FAIL',
  'ZCODE_AUTO_TRIM_ON_FILTER',
];

async function withZcodeEnv<T>(db: string, fn: () => Promise<T>): Promise<T> {
  const prev: Record<string, string | undefined> = {};
  for (const k of ENV_KEYS) prev[k] = process.env[k];
  process.env.GW_ZCODE_DB = db;
  process.env.GW_SIDECAR_DIR = path.join(path.dirname(db), 'sidecar');
  process.env.CONTENT_FILTER_RECOVERY = 'true';
  delete process.env.CONTENT_FILTER_SOFT_FAIL;
  delete process.env.ZCODE_AUTO_TRIM_ON_FILTER;
  try {
    return await fn();
  } finally {
    for (const k of ENV_KEYS) {
      if (prev[k] === undefined) delete process.env[k];
      else process.env[k] = prev[k];
    }
  }
}

type TailOpt = 'fresh' | 'after_tool_use_anthropic' | 'after_tool_use_chat' | 'after_tool_use_responses' | 'missing';

interface SoftFailResult {
  texts: string[];
  errCode?: string;
  errMessage?: string;
  calls: number;
  /** JSON events the engine wrote through console.warn during the run. */
  events: Array<Record<string, unknown>>;
}

// Request-body tails are built from the protocol adapters' source (anthropic.ts, openai-chat.ts,
// openai-responses.ts), NOT taken from real client request bodies.
function rawBodyFor(tail: TailOpt): Record<string, unknown> {
  switch (tail) {
    case 'missing':
      return {};
    case 'after_tool_use_anthropic':
      return {
        messages: [
          { role: 'user', content: 'x' },
          { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_1', name: 'Read', input: {} }] },
          { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'ok' }] },
        ],
      };
    case 'after_tool_use_chat':
      return {
        messages: [
          { role: 'user', content: 'x' },
          {
            role: 'assistant',
            content: null,
            tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'Read', arguments: '{}' } }],
          },
          { role: 'tool', tool_call_id: 'call_1', content: 'ok' },
        ],
      };
    case 'after_tool_use_responses':
      return {
        input: [
          { type: 'message', role: 'user', content: 'x' },
          { type: 'function_call', call_id: 'call_1', name: 'Read', arguments: '{}' },
          { type: 'function_call_output', call_id: 'call_1', output: 'ok' },
        ],
      };
    default:
      return { messages: [{ role: 'user', content: 'x' }] };
  }
}

async function runSoftFail(opts: {
  panelAutoTrim?: boolean;
  zcodeSessionId?: string;
  clientKind?: ClientKind | 'omit';
  tools?: 'one' | 'none';
  toolChoice?: 'auto' | 'none';
  tail?: TailOpt;
}): Promise<SoftFailResult> {
  const { executeTurnWithPoolCore } = await import('../src/core/engine/turn-failover.js');
  const { UpstreamKeyPool } = await import('../src/core/key-pool.js');
  const { WarmSessionPool } = await import('../src/core/warm-session-pool.js');

  const pool = new UpstreamKeyPool({
    quickTokens: [KEY_A, KEY_B],
    disabledQuickTokens: [],
    keyLabels: {},
    keyProxies: {},
    keyAddedAt: {},
    keyAutoDisabled: {},
    keyCooldownMs: 30_000,
    lbStrategy: 'quota-aware',
    sessionAffinityEnabled: false,
    sessionAffinityTtlMs: 3_600_000,
    autoDisableExhaustedKeys: true,
    incognitoMode: true,
    autoEnsureCodingAgent: false,
  } as unknown as ConstructorParameters<typeof UpstreamKeyPool>[0]);
  // Hot switch exactly like the routing panel does, after the pool is already running.
  if (opts.panelAutoTrim !== undefined) pool.updateSettings({ zcodeAutoTrimOnFilter: opts.panelAutoTrim });

  const out: SoftFailResult = { texts: [], calls: 0, events: [] };
  const turn = {
    requestedModel: 'quick-balanced',
    stream: true,
    systemPrompt: '',
    fullTranscriptText: 'Write a short poem about spring.',
    incrementalUserText: 'Write a short poem about spring.',
    tools: opts.tools === 'none' ? [] : [{ name: 'Read', inputSchema: { type: 'object', properties: {} } }],
    toolChoice: (opts.toolChoice ?? 'auto') as 'auto' | 'none',
    trailingToolResults: [],
    estimatedInputTokens: 12,
    rawBody: rawBodyFor(opts.tail ?? 'fresh'),
    ...(opts.clientKind === 'omit' ? {} : { clientKind: opts.clientKind ?? 'zcode' }),
    zcodeSessionId: opts.zcodeSessionId,
  };
  const deps = {
    warmPool: new WarmSessionPool({}),
    autoEnsureCodingAgent: false,
    getAutoEnsureFailure: () => undefined,
    ensureCodingAgentForKey: async () => undefined,
    scheduleStandbyWarmup: () => {},
    executeTurnWithLease: async function* (
      _t: unknown,
      _lease: { apiKey: string },
      _inc: unknown,
      _onExecMeta: unknown,
    ) {
      out.calls += 1;
      (_onExecMeta as ((m: unknown) => void) | undefined)?.({ execMode: 'cloud' });
      throw new GatewayError('blocked by content filter', 400, 'content_filter');
      // eslint-disable-next-line no-unreachable
      yield { type: 'done', stopReason: 'stop' };
    },
  };
  const origWarn = console.warn;
  console.warn = (...args: unknown[]) => {
    const first = args[0];
    if (typeof first === 'string' && first.startsWith('{')) {
      try {
        out.events.push(JSON.parse(first) as Record<string, unknown>);
        return;
      } catch {
        // not a JSON event: fall through to the real logger
      }
    }
    origWarn(...args);
  };
  try {
    for await (const ev of executeTurnWithPoolCore(
      deps as unknown as Parameters<typeof executeTurnWithPoolCore>[0],
      turn as unknown as Parameters<typeof executeTurnWithPoolCore>[1],
      pool,
      () => {},
    )) {
      const e = ev as { type: string; text?: string };
      if (e.type === 'text' && typeof e.text === 'string') out.texts.push(e.text);
    }
  } catch (e) {
    out.errCode = (e as { code?: string }).code;
    out.errMessage = (e as { message?: string }).message;
  } finally {
    console.warn = origWarn;
    pool.dispose();
  }
  return out;
}

async function seqs(): Promise<number[]> {
  const ins = await inspectZCodeSession(SID);
  return (ins.messages ?? []).map((m) => m.seq);
}

describe('zcode auto-trim wired into the content-filter soft-fail (end to end)', () => {
  it('default (switch untouched): every-account block cleans the ZCode session and still ends with a normal notice', async () => {
    const { db, dir } = fixture();
    try {
      await withZcodeEnv(db, async () => {
        assert.deepEqual(await seqs(), [0, 1, 2, 3]);
        const r = await runSoftFail({ zcodeSessionId: SID });
        assert.equal(r.errCode, undefined, 'soft-fail must not abort the conversation');
        assert.equal(r.texts.length, 1, JSON.stringify(r.texts));
        assert.ok(r.texts[0]!.includes(NOTICE));
        assert.ok(!r.texts[0]!.includes(CLEANUP_FAILED), 'a successful cleanup must not claim failure');
        assert.deepEqual(await seqs(), [0, 1, 2], 'the triggering last user message is removed');
      });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('panel switch OFF (hot, after the pool is running): session is left untouched, notice still sent', async () => {
    const { db, dir } = fixture();
    try {
      await withZcodeEnv(db, async () => {
        const r = await runSoftFail({ zcodeSessionId: SID, panelAutoTrim: false });
        assert.equal(r.errCode, undefined);
        assert.ok(r.texts[0]!.includes(NOTICE));
        assert.ok(!r.texts[0]!.includes(CLEANUP_FAILED));
        assert.deepEqual(await seqs(), [0, 1, 2, 3], 'nothing deleted while the switch is off');
      });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('panel switch ON explicitly behaves like the default', async () => {
    const { db, dir } = fixture();
    try {
      await withZcodeEnv(db, async () => {
        const r = await runSoftFail({ zcodeSessionId: SID, panelAutoTrim: true });
        assert.ok(r.texts[0]!.includes(NOTICE));
        assert.deepEqual(await seqs(), [0, 1, 2]);
      });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('no local ZCode database: silent skip, no false cleanup-failed message', async () => {
    const { dir } = fixture();
    try {
      await withZcodeEnv(path.join(dir, 'missing.sqlite'), async () => {
        const r = await runSoftFail({ zcodeSessionId: SID });
        assert.equal(r.errCode, undefined);
        assert.ok(r.texts[0]!.includes(NOTICE));
        assert.ok(!r.texts[0]!.includes(CLEANUP_FAILED), r.texts[0]);
      });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('session id unknown to ZCode, or no x-session-id at all: silent skip, other sessions untouched', async () => {
    const { db, dir } = fixture();
    try {
      await withZcodeEnv(db, async () => {
        const unknown = await runSoftFail({ zcodeSessionId: 'sess_not_in_db' });
        assert.ok(unknown.texts[0]!.includes(NOTICE));
        assert.ok(!unknown.texts[0]!.includes(CLEANUP_FAILED));
        const none = await runSoftFail({});
        assert.ok(none.texts[0]!.includes(NOTICE));
        assert.ok(!none.texts[0]!.includes(CLEANUP_FAILED));
        assert.deepEqual(await seqs(), [0, 1, 2, 3]);
      });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('zcode auto-trim gate and rewind hint wired into the content-filter path (end to end)', () => {
  async function runInFixture(
    opts: Parameters<typeof runSoftFail>[0],
    hardFail = false,
  ): Promise<{ r: SoftFailResult; seq: number[] }> {
    const { db, dir } = fixture();
    try {
      return await withZcodeEnv(db, async () => {
        if (hardFail) process.env.CONTENT_FILTER_SOFT_FAIL = 'false';
        const r = await runSoftFail({ zcodeSessionId: SID, ...opts });
        return { r, seq: await seqs() };
      });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  const count = (s: string, needle: string): number => s.split(needle).length - 1;
  const skippedEvent = (r: SoftFailResult) => r.events.find((e) => e.event === 'zcode_auto_trim_skipped');

  for (const kind of ['claude-code', 'codex', 'unknown', 'omit'] as const) {
    it(`client ${kind}: no file-level cleanup, session untouched, notice carries exactly one rewind hint`, async () => {
      const { r, seq } = await runInFixture({ clientKind: kind });
      assert.equal(r.errCode, undefined);
      assert.equal(r.texts.length, 1, JSON.stringify(r.texts));
      const text = r.texts[0]!;
      assert.ok(text.includes(NOTICE));
      assert.equal(count(text, REWIND_HINT_MARKER), 1);
      assert.ok(!text.includes(CLEANUP_FAILED));
      assert.ok(!text.includes('已自动清理'));
      assert.deepEqual(seq, [0, 1, 2, 3], 'nothing deleted for a non-ZCode client');
      if (kind === 'claude-code') assert.ok(text.includes('/rewind'));
      else assert.ok(!text.includes('/rewind'));
      if (kind === 'codex') assert.ok(text.includes('Codex'));
      const skipped = skippedEvent(r);
      assert.ok(skipped, 'a skipped event is logged because x-session-id was present');
      assert.equal(skipped!.clientKind, kind === 'omit' ? 'unknown' : kind);
      assert.equal(skipped!.reason, 'not_zcode');
      assert.ok(!JSON.stringify(skipped).includes(SID), 'the event never carries the session id');
    });
  }

  it('ZCode without declared tools, or with tool_choice none: gate blocks the cleanup', async () => {
    const noTools = await runInFixture({ tools: 'none' });
    assert.equal(skippedEvent(noTools.r)!.reason, 'no_tools');
    assert.deepEqual(noTools.seq, [0, 1, 2, 3]);
    assert.equal(count(noTools.r.texts[0]!, REWIND_HINT_MARKER), 1);

    const choiceNone = await runInFixture({ toolChoice: 'none' });
    assert.equal(skippedEvent(choiceNone.r)!.reason, 'no_tools');
    assert.deepEqual(choiceNone.seq, [0, 1, 2, 3]);
  });

  for (const tail of ['after_tool_use_anthropic', 'after_tool_use_chat', 'after_tool_use_responses'] as const) {
    it(`ZCode with a tool loop in flight (${tail}): gate blocks the cleanup`, async () => {
      const { r, seq } = await runInFixture({ tail });
      const skipped = skippedEvent(r);
      assert.ok(skipped);
      assert.equal(skipped!.reason, 'tool_loop_tail');
      assert.equal(skipped!.tail, 'after_tool_use');
      assert.ok(Array.isArray(skipped!.tailKinds) && (skipped!.tailKinds as unknown[]).includes('tool_result'));
      assert.deepEqual(seq, [0, 1, 2, 3]);
      assert.equal(count(r.texts[0]!, REWIND_HINT_MARKER), 1);
    });
  }

  it('ZCode with an unreadable request body: fail closed', async () => {
    const { r, seq } = await runInFixture({ tail: 'missing' });
    assert.equal(skippedEvent(r)!.reason, 'tail_unreadable');
    assert.deepEqual(seq, [0, 1, 2, 3]);
  });

  it('ZCode with a fresh user tail: cleaned, no rewind hint next to the cleanup note, soft-fail log carries the metadata', async () => {
    const { r, seq } = await runInFixture({});
    assert.deepEqual(seq, [0, 1, 2]);
    assert.ok(!r.texts[0]!.includes(REWIND_HINT_MARKER), 'cleanup note and rewind hint are mutually exclusive');
    assert.equal(skippedEvent(r), undefined);
    const soft = r.events.find((e) => e.event === 'content_filter_soft_fail');
    assert.ok(soft);
    assert.equal(soft!.clientKind, 'zcode');
    assert.equal(soft!.toolCount, 1);
    assert.equal(soft!.tail, 'fresh');
    assert.deepEqual(soft!.tailKinds, ['user']);
  });

  it('hard 400 content_filter (soft-fail disabled) carries the same hint exactly once and keeps the error code', async () => {
    const { r, seq } = await runInFixture({ clientKind: 'claude-code' }, true);
    assert.equal(r.errCode, 'content_filter');
    assert.equal(r.texts.length, 0);
    assert.ok(r.errMessage!.includes('blocked by content filter'));
    assert.equal(count(r.errMessage!, REWIND_HINT_MARKER), 1);
    assert.ok(r.errMessage!.includes('/rewind'));
    assert.deepEqual(seq, [0, 1, 2, 3]);
  });
});

describe('zcode auto-trim switch persistence', () => {
  const KEY = 'ws1.example.com|tok_seed_1';

  function setup(): { tmpDir: string; dataDir: string; envPath: string } {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aq2a-autotrim-state-'));
    const dataDir = path.join(tmpDir, 'data');
    fs.mkdirSync(dataDir, { recursive: true });
    const envPath = path.join(tmpDir, '.env');
    fs.writeFileSync(envPath, `QUICK_TOKENS=${KEY}\n`, 'utf8');
    return { tmpDir, dataDir, envPath };
  }

  it('defaults ON, persists to pool-state.json, and the persisted value survives a restart', async () => {
    const { UpstreamKeyPool } = await import('../src/core/key-pool.js');
    const { tmpDir, dataDir, envPath } = setup();
    const mk = (extra: Record<string, string> = {}) =>
      new UpstreamKeyPool(loadConfigFromEnv({ QUICK_TOKENS: KEY, DATA_DIR: dataDir, ...extra }, envPath));
    try {
      const pool1 = mk();
      assert.equal(pool1.getSettings().zcodeAutoTrimOnFilter, true, 'default ON');
      pool1.updateSettings({ zcodeAutoTrimOnFilter: false });
      await pool1.flushStateAsync();
      pool1.dispose();
      const state = JSON.parse(fs.readFileSync(path.join(dataDir, 'pool-state.json'), 'utf8')) as Record<string, unknown>;
      assert.equal(state.zcodeAutoTrimOnFilter, false);

      const pool2 = mk();
      assert.equal(pool2.getSettings().zcodeAutoTrimOnFilter, false, 'restart keeps the panel choice');
      pool2.updateSettings({ zcodeAutoTrimOnFilter: true });
      await pool2.flushStateAsync();
      pool2.dispose();

      // A persisted panel value wins over the env seed.
      const pool3 = mk({ ZCODE_AUTO_TRIM_ON_FILTER: 'false' });
      assert.equal(pool3.getSettings().zcodeAutoTrimOnFilter, true);
      pool3.dispose();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('ZCODE_AUTO_TRIM_ON_FILTER seeds the default only when nothing is persisted yet', async () => {
    const { UpstreamKeyPool } = await import('../src/core/key-pool.js');
    const { tmpDir, dataDir, envPath } = setup();
    try {
      const off = new UpstreamKeyPool(
        loadConfigFromEnv({ QUICK_TOKENS: KEY, DATA_DIR: dataDir, ZCODE_AUTO_TRIM_ON_FILTER: 'false' }, envPath),
      );
      assert.equal(off.getSettings().zcodeAutoTrimOnFilter, false);
      off.dispose();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
