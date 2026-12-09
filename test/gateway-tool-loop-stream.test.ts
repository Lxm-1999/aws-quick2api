import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { wrapWithGatewayToolLoop } from '../src/core/gateway-tool-loop.js';
import type { GatewayStreamEvent } from '../src/core/types.js';

type Ev = GatewayStreamEvent;
type Call = Extract<Ev, { type: 'tool_calls' }>['calls'][number];

const GATEWAY_TOOL = 'run_python';
const gatewayCall = {
  id: 'call_gw_1',
  name: GATEWAY_TOOL,
  argumentsJson: '{"code":"print(6*7)"}',
  argsObject: { code: 'print(6*7)' },
} as unknown as Call;
const clientCall = {
  id: 'call_cl_1',
  name: 'Read',
  argumentsJson: '{"file_path":"/a"}',
  argsObject: { file_path: '/a' },
} as unknown as Call;

function gate() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

const TIMEOUT = Symbol('timeout');
function within<T>(p: Promise<T>, ms: number): Promise<T | typeof TIMEOUT> {
  return Promise.race([p, new Promise<typeof TIMEOUT>((resolve) => setTimeout(() => resolve(TIMEOUT), ms))]);
}

async function drain(iter: AsyncIterator<Ev>): Promise<Ev[]> {
  const out: Ev[] = [];
  for (;;) {
    const r = await iter.next();
    if (r.done) return out;
    out.push(r.value);
  }
}

function run(
  stream: boolean | undefined,
  rounds: Ev[][] | ((round: number) => AsyncIterable<Ev>),
  executed: string[] = [],
) {
  let round = 0;
  const createEvents = (): AsyncIterable<Ev> => {
    const n = round++;
    if (typeof rounds === 'function') return rounds(n);
    const events = rounds[n] ?? [];
    return (async function* () {
      yield* events;
    })();
  };
  return wrapWithGatewayToolLoop(
    { tools: [{ name: 'Read' }], fullTranscriptText: '[USER]: hi', ...(stream === undefined ? {} : { stream }) },
    {
      enabled: true,
      isGatewayTool: (name) => name === GATEWAY_TOOL,
      execute: async (call) => {
        executed.push(call.name);
        return '42';
      },
      createEvents,
    },
  );
}

describe('gateway-tool-loop: live streaming of the leading text', () => {
  it('a streaming turn delivers text before the round has finished', async () => {
    const g = gate();
    const iter = run(true, () =>
      (async function* () {
        yield { type: 'text', text: 'hello ' } as Ev;
        await g.promise;
        yield { type: 'text', text: 'world' } as Ev;
        yield { type: 'done', stopReason: 'stop' } as Ev;
      })(),
    )[Symbol.asyncIterator]();

    const first = await within(iter.next(), 2000);
    assert.notEqual(first, TIMEOUT, 'the first chunk must not wait for the end of the round');
    assert.deepEqual((first as IteratorResult<Ev>).value, { type: 'text', text: 'hello ' });
    g.release();
    const rest = await drain(iter);
    assert.deepEqual(rest, [
      { type: 'text', text: 'world' },
      { type: 'done', stopReason: 'stop' },
    ]);
  });

  it('a non-streaming turn is still buffered for the whole round', async () => {
    const g = gate();
    const iter = run(false, () =>
      (async function* () {
        yield { type: 'text', text: 'hello ' } as Ev;
        await g.promise;
        yield { type: 'done', stopReason: 'stop' } as Ev;
      })(),
    )[Symbol.asyncIterator]();

    const pending = iter.next();
    assert.equal(await within(pending, 150), TIMEOUT, 'nothing is delivered while the round is open');
    g.release();
    const first = await pending;
    assert.deepEqual(first.value, { type: 'text', text: 'hello ' });
    assert.deepEqual(await drain(iter), [{ type: 'done', stopReason: 'stop' }]);
  });

  it('a turn without a stream flag keeps the old buffering', async () => {
    const g = gate();
    const iter = run(undefined, () =>
      (async function* () {
        yield { type: 'text', text: 'a' } as Ev;
        await g.promise;
        yield { type: 'done', stopReason: 'stop' } as Ev;
      })(),
    )[Symbol.asyncIterator]();
    const pending = iter.next();
    assert.equal(await within(pending, 150), TIMEOUT);
    g.release();
    await pending;
    await drain(iter);
  });

  it('a gateway-only round never leaks its call, and the routed header is sent once', async () => {
    const executed: string[] = [];
    const out: Ev[] = [];
    for await (const ev of run(
      true,
      [
        [
          { type: 'thinking', text: '[AWS Quick] mode=fast' },
          { type: 'text', text: 'let me compute' },
          { type: 'tool_calls', calls: [gatewayCall] },
          { type: 'done', stopReason: 'tool_calls' },
        ],
        [
          { type: 'thinking', text: '[AWS Quick] mode=fast' },
          { type: 'text', text: '42' },
          { type: 'done', stopReason: 'stop' },
        ],
      ],
      executed,
    )) {
      out.push(ev);
    }
    assert.deepEqual(executed, [GATEWAY_TOOL], 'the gateway call ran exactly once');
    assert.equal(out.some((e) => e.type === 'tool_calls' || e.type === 'tool_call_end'), false, 'gateway call not forwarded');
    assert.deepEqual(
      out.filter((e) => e.type === 'text').map((e) => (e as { text: string }).text),
      ['let me compute', '42'],
    );
    assert.equal(out.filter((e) => e.type === 'thinking').length, 1, 'the routed header is not repeated');
    assert.equal(out.filter((e) => e.type === 'done').length, 1, 'only the final round ends the stream');
  });

  it('a client-tool round forwards its call without repeating the text already delivered', async () => {
    const out: Ev[] = [];
    for await (const ev of run(true, [
      [
        { type: 'text', text: 'reading' },
        { type: 'tool_calls', calls: [clientCall] },
        { type: 'done', stopReason: 'tool_calls' },
      ],
    ])) {
      out.push(ev);
    }
    assert.equal(out.filter((e) => e.type === 'text').length, 1, 'text delivered exactly once');
    assert.equal(out.filter((e) => e.type === 'tool_calls').length, 1, 'the client call is forwarded');
    assert.equal(out[out.length - 1]!.type, 'done');
  });

  it('a failure after live text still surfaces the error without replaying the text', async () => {
    const out: Ev[] = [];
    await assert.rejects(async () => {
      for await (const ev of run(true, () =>
        (async function* () {
          yield { type: 'text', text: 'partial' } as Ev;
          throw new Error('upstream broke');
        })(),
      )) {
        out.push(ev);
      }
    }, /upstream broke/);
    assert.deepEqual(out, [{ type: 'text', text: 'partial' }]);
  });
});
