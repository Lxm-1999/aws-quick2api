"""Live round-trip check against a running gateway (real upstream).

Env: GW_BASE (e.g. http://127.0.0.1:3999), GW_KEY (gateway client key). The key is never printed.
For each target model runs a 2-turn parallel tool-use round trip over Converse (raw eventstream),
the Anthropic SDK and the OpenAI SDK, and reports stop reasons, TTFB, output rate and cache tokens.
"""
import os, sys, json, time, zlib, struct, http.client, urllib.parse

BASE = os.environ['GW_BASE']
KEY = os.environ['GW_KEY']
MODELS = ['claude-sonnet-5-5-max', 'claude-opus-5-5-high']
PROMPT = 'Call get_weather for Paris and get_time for Tokyo. Issue both tool calls in the same turn, then summarize the results in one sentence.'
SCHEMA = {'type': 'object', 'properties': {'city': {'type': 'string'}}, 'required': ['city']}
TOOLS = [
    {'name': 'get_weather', 'description': 'Current weather for a city', 'schema': SCHEMA},
    {'name': 'get_time', 'description': 'Current local time for a city', 'schema': SCHEMA},
]


def run_tool(name, args):
    city = str(args.get('city', '?'))
    if name == 'get_weather':
        return 'Weather in %s: 18C, cloudy' % city
    if name == 'get_time':
        return 'Local time in %s: 21:05 JST' % city
    return 'unknown tool'


def decode_frames(buf):
    frames = []
    off = 0
    while off + 16 <= len(buf):
        total, hlen = struct.unpack('>II', buf[off:off + 8])
        if off + total > len(buf):
            break
        frame = buf[off:off + total]
        if struct.unpack('>I', frame[8:12])[0] != zlib.crc32(frame[:8]):
            raise ValueError('prelude crc mismatch')
        if struct.unpack('>I', frame[-4:])[0] != zlib.crc32(frame[:-4]):
            raise ValueError('message crc mismatch')
        h = 12
        headers = {}
        while h < 12 + hlen:
            nl = frame[h]
            h += 1
            name = frame[h:h + nl].decode()
            h += nl
            h += 1
            vl = struct.unpack('>H', frame[h:h + 2])[0]
            h += 2
            headers[name] = frame[h:h + vl].decode()
            h += vl
        body = frame[12 + hlen:total - 4]
        frames.append((headers, json.loads(body) if body else {}))
        off += total
    return frames, off


def converse_stream(model, messages):
    body = {
        'messages': messages,
        'inferenceConfig': {'maxTokens': 4096},
        'toolConfig': {'tools': [{'toolSpec': {'name': t['name'], 'description': t['description'], 'inputSchema': {'json': t['schema']}}} for t in TOOLS]},
    }
    u = urllib.parse.urlparse(BASE)
    conn = http.client.HTTPConnection(u.hostname, u.port, timeout=240)
    t0 = time.time()
    conn.request('POST', '/model/%s/converse-stream' % model, json.dumps(body), {'content-type': 'application/json', 'authorization': 'Bearer ' + KEY})
    resp = conn.getresponse()
    if resp.status != 200:
        raise RuntimeError('http %d %s' % (resp.status, resp.read()[:300]))
    ctype = resp.getheader('content-type')
    buf = b''
    ttfb = None
    blocks = {}
    stop = None
    usage = None
    while True:
        chunk = resp.read1(65536)
        if not chunk:
            break
        if ttfb is None:
            ttfb = time.time() - t0
        buf += chunk
        frames, used = decode_frames(buf)
        buf = buf[used:]
        for hd, p in frames:
            if hd.get(':message-type') == 'exception':
                raise RuntimeError('exception frame %s %s' % (hd.get(':exception-type'), p))
            et = hd.get(':event-type')
            idx = p.get('contentBlockIndex', 0)
            if et == 'contentBlockStart':
                tu = (p.get('start') or {}).get('toolUse')
                blocks[idx] = {'kind': 'tool', 'id': tu['toolUseId'], 'name': tu['name'], 'input': ''} if tu else {'kind': 'text', 'text': ''}
            elif et == 'contentBlockDelta':
                d = p.get('delta') or {}
                if 'text' in d:
                    blocks.setdefault(idx, {'kind': 'text', 'text': ''})['text'] += d['text']
                elif 'toolUse' in d:
                    blocks[idx]['input'] += d['toolUse'].get('input', '')
            elif et == 'messageStop':
                stop = p.get('stopReason')
            elif et == 'metadata':
                usage = p.get('usage')
    total = time.time() - t0
    content = []
    for idx in sorted(blocks):
        b = blocks[idx]
        if b['kind'] == 'tool':
            content.append({'toolUse': {'toolUseId': b['id'], 'name': b['name'], 'input': json.loads(b['input'] or '{}')}})
        elif b['text']:
            content.append({'text': b['text']})
    return {'content': content, 'stop': stop, 'usage': usage, 'ttfb': ttfb, 'total': total, 'ctype': ctype}


def summ(stop, usage, ttfb, total, out_tokens=None):
    rate = None
    if out_tokens and total:
        rate = round(out_tokens / total, 1)
    return {'stop': stop, 'ttfb_s': round(ttfb, 2) if ttfb else None, 'total_s': round(total, 2), 'out_tok_per_s': rate, 'usage': usage}


def rt_converse(model):
    msgs = [{'role': 'user', 'content': [{'text': PROMPT}]}]
    r1 = converse_stream(model, msgs)
    uses = [b['toolUse'] for b in r1['content'] if 'toolUse' in b]
    out = {'ctype': r1['ctype'], 'tool_calls': len(uses), 'turn1': summ(r1['stop'], r1['usage'], r1['ttfb'], r1['total'], (r1['usage'] or {}).get('outputTokens'))}
    if not uses:
        out['ok'] = False
        out['error'] = 'no toolUse emitted'
        return out
    msgs.append({'role': 'assistant', 'content': r1['content']})
    msgs.append({'role': 'user', 'content': [{'toolResult': {'toolUseId': u['toolUseId'], 'content': [{'text': run_tool(u['name'], u['input'])}]}} for u in uses]})
    r2 = converse_stream(model, msgs)
    text = ''.join(b.get('text', '') for b in r2['content'])
    out['turn2'] = summ(r2['stop'], r2['usage'], r2['ttfb'], r2['total'], (r2['usage'] or {}).get('outputTokens'))
    out['final_text'] = text[:200]
    out['ok'] = len(uses) >= 2 and r1['stop'] == 'tool_use' and r2['stop'] == 'end_turn' and ('18' in text or '21:05' in text)
    # Cache: repeat the identical turn-1 request and compare cache-read tokens.
    r3 = converse_stream(model, [{'role': 'user', 'content': [{'text': PROMPT}]}])
    out['repeat_turn1'] = summ(r3['stop'], r3['usage'], r3['ttfb'], r3['total'], (r3['usage'] or {}).get('outputTokens'))
    return out


def rt_anthropic(model):
    import anthropic
    c = anthropic.Anthropic(base_url=BASE, api_key=KEY, max_retries=0, timeout=240)
    tools = [{'name': t['name'], 'description': t['description'], 'input_schema': t['schema']} for t in TOOLS]

    def call(m):
        t0 = time.time()
        ttfb = None
        with c.messages.stream(model=model, max_tokens=4096, tools=tools, messages=m) as s:
            for _ev in s:
                if ttfb is None:
                    ttfb = time.time() - t0
            fin = s.get_final_message()
        return fin, ttfb, time.time() - t0

    msgs = [{'role': 'user', 'content': PROMPT}]
    f1, ttfb1, tot1 = call(msgs)
    uses = [b for b in f1.content if b.type == 'tool_use']
    u1 = f1.usage.model_dump()
    out = {'tool_calls': len(uses), 'turn1': summ(f1.stop_reason, u1, ttfb1, tot1, u1.get('output_tokens'))}
    if not uses:
        out['ok'] = False
        out['error'] = 'no tool_use emitted'
        return out
    asst = []
    for b in f1.content:
        if b.type == 'text' and b.text:
            asst.append({'type': 'text', 'text': b.text})
        elif b.type == 'tool_use':
            asst.append({'type': 'tool_use', 'id': b.id, 'name': b.name, 'input': b.input})
    msgs.append({'role': 'assistant', 'content': asst})
    msgs.append({'role': 'user', 'content': [{'type': 'tool_result', 'tool_use_id': b.id, 'content': run_tool(b.name, b.input)} for b in uses]})
    f2, ttfb2, tot2 = call(msgs)
    text = ''.join(b.text for b in f2.content if b.type == 'text')
    u2 = f2.usage.model_dump()
    out['turn2'] = summ(f2.stop_reason, u2, ttfb2, tot2, u2.get('output_tokens'))
    out['final_text'] = text[:200]
    out['ok'] = len(uses) >= 2 and f1.stop_reason == 'tool_use' and f2.stop_reason == 'end_turn' and ('18' in text or '21:05' in text)
    return out


def rt_openai(model):
    import openai
    c = openai.OpenAI(base_url=BASE + '/v1', api_key=KEY, max_retries=0, timeout=240)
    tools = [{'type': 'function', 'function': {'name': t['name'], 'description': t['description'], 'parameters': t['schema']}} for t in TOOLS]

    def call(m):
        t0 = time.time()
        ttfb = None
        text = ''
        calls = {}
        finish = None
        usage = None
        for ch in c.chat.completions.create(model=model, messages=m, tools=tools, stream=True, stream_options={'include_usage': True}):
            if ttfb is None:
                ttfb = time.time() - t0
            if ch.usage:
                usage = ch.usage.model_dump()
            if not ch.choices:
                continue
            c0 = ch.choices[0]
            if c0.delta.content:
                text += c0.delta.content
            for tc in (c0.delta.tool_calls or []):
                e = calls.setdefault(tc.index, {'id': '', 'name': '', 'args': ''})
                if tc.id:
                    e['id'] = tc.id
                if tc.function and tc.function.name:
                    e['name'] = tc.function.name
                if tc.function and tc.function.arguments:
                    e['args'] += tc.function.arguments
            if c0.finish_reason:
                finish = c0.finish_reason
        return text, [calls[i] for i in sorted(calls)], finish, usage, ttfb, time.time() - t0

    msgs = [{'role': 'user', 'content': PROMPT}]
    t1, calls, fin1, us1, ttfb1, tot1 = call(msgs)
    out = {'tool_calls': len(calls), 'turn1': summ(fin1, us1, ttfb1, tot1, (us1 or {}).get('completion_tokens'))}
    if not calls:
        out['ok'] = False
        out['error'] = 'no tool_calls emitted'
        return out
    msgs.append({'role': 'assistant', 'content': t1 or None, 'tool_calls': [{'id': e['id'], 'type': 'function', 'function': {'name': e['name'], 'arguments': e['args'] or '{}'}} for e in calls]})
    for e in calls:
        msgs.append({'role': 'tool', 'tool_call_id': e['id'], 'content': run_tool(e['name'], json.loads(e['args'] or '{}'))})
    t2, calls2, fin2, us2, ttfb2, tot2 = call(msgs)
    out['turn2'] = summ(fin2, us2, ttfb2, tot2, (us2 or {}).get('completion_tokens'))
    out['final_text'] = t2[:200]
    out['ok'] = len(calls) >= 2 and fin1 == 'tool_calls' and fin2 == 'stop' and not calls2 and ('18' in t2 or '21:05' in t2)
    return out


def main():
    results = {}
    all_ok = True
    for model in MODELS:
        results[model] = {}
        for name, fn in (('converse_stream', rt_converse), ('anthropic_sdk', rt_anthropic), ('openai_sdk', rt_openai)):
            try:
                r = fn(model)
            except Exception as e:
                r = {'ok': False, 'error': '%s: %s' % (type(e).__name__, str(e)[:300])}
            all_ok = all_ok and bool(r.get('ok'))
            results[model][name] = r
            print('done', model, name, 'ok=%s' % r.get('ok'), file=sys.stderr)
    print(json.dumps(results, indent=1, default=str))
    sys.exit(0 if all_ok else 1)


main()
