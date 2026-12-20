import test from 'node:test';
import assert from 'node:assert/strict';
import { makeLlm } from '../src/llm.js';

const sse = (chunks) => new Response(new ReadableStream({
  start(c) {
    for (const ch of chunks) c.enqueue(new TextEncoder().encode(`data: ${typeof ch === 'string' ? ch : JSON.stringify(ch)}\n\n`));
    c.close();
  },
}), { status: 200 });

const collect = async (gen) => {
  const out = [];
  for await (const x of gen) out.push(x);
  return out;
};

test('parses streamed text and a Gemini-style tool call (no index, thought_signature kept)', async () => {
  const fetchImpl = async () => sse([
    { choices: [{ delta: { content: 'One ' } }] },
    { choices: [{ delta: { content: 'moment.' } }] },
    { choices: [{ delta: { tool_calls: [{ id: 'call_1', type: 'function', extra_content: { google: { thought_signature: 'SIG' } }, function: { name: 'check_availability', arguments: '{"date":"2026-12-22"}' } }] } }] },
    '[DONE]',
  ]);
  const llm = makeLlm({ baseUrl: 'http://x', apiKey: 'k', model: 'm', fetchImpl });
  const events = await collect(llm([{ role: 'user', content: 'hi' }]));
  assert.equal(events.filter((e) => e.type === 'text').map((e) => e.text).join(''), 'One moment.');
  const done = events.at(-1);
  assert.equal(done.toolCalls[0].name, 'check_availability');
  assert.deepEqual(done.toolCalls[0].args, { date: '2026-12-22' });
  assert.equal(done.toolCalls[0].extra_content.google.thought_signature, 'SIG');
});

test('assembles OpenAI-style tool call arguments split across chunks', async () => {
  const fetchImpl = async () => sse([
    { choices: [{ delta: { tool_calls: [{ index: 0, id: 'c1', function: { name: 'take_message', arguments: '{"mess' } }] } }] },
    { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: 'age":"call me"}' } }] } }] },
    '[DONE]',
  ]);
  const llm = makeLlm({ baseUrl: 'http://x', apiKey: 'k', model: 'm', fetchImpl });
  const done = (await collect(llm([]))).at(-1);
  assert.deepEqual(done.toolCalls[0].args, { message: 'call me' });
});

test('retries an overloaded model once, then falls back to the backup model', async () => {
  const seen = [];
  const fetchImpl = async (url, opts) => {
    const body = JSON.parse(opts.body);
    seen.push(body.model);
    assert.equal(body.reasoning_effort, body.model === 'main' ? 'none' : undefined);
    if (body.model === 'main') return new Response('busy', { status: 503 });
    return sse([{ choices: [{ delta: { content: 'ok' } }] }, '[DONE]']);
  };
  const llm = makeLlm({ baseUrl: 'http://x', apiKey: 'k', model: 'main', fallbackModel: 'backup', reasoningEffort: 'none', fetchImpl, retryDelayMs: 1 });
  const events = await collect(llm([]));
  assert.deepEqual(seen, ['main', 'main', 'backup']);
  assert.equal(events[0].text, 'ok');
});

test('does not retry a bad request', async () => {
  let n = 0;
  const fetchImpl = async () => {
    n++;
    return new Response('bad', { status: 400 });
  };
  const llm = makeLlm({ baseUrl: 'http://x', apiKey: 'k', model: 'main', fallbackModel: 'backup', fetchImpl });
  await assert.rejects(collect(llm([])), /HTTP 400/);
  assert.equal(n, 1);
});
