// End-to-end: a fake "Twilio" talks to the real HTTP + WebSocket server.
import test from 'node:test';
import assert from 'node:assert/strict';
import WebSocket from 'ws';
import { createServer } from '../src/server.js';
import { computeSignature, isValidSignature } from '../src/twilio-signature.js';
import { business, clock, tempStore, mockLlm } from './helpers.js';

function start(llm, store = tempStore()) {
  const { server } = createServer({ business, store, llm, publicUrl: '', log: () => {}, clock });
  return new Promise((resolve) => server.listen(0, () => resolve({ server, store, port: server.address().port })));
}

const post = (port, path, params = {}) => fetch(`http://127.0.0.1:${port}${path}`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
  body: new URLSearchParams(params),
});

// Collects messages until the server sends {type:'text', last:true} (or 'end').
function untilReplyDone(ws, { wantEnd = false } = {}) {
  return new Promise((resolve) => {
    const got = [];
    const onMsg = (raw) => {
      const m = JSON.parse(raw.toString());
      got.push(m);
      const done = wantEnd ? m.type === 'end' : m.type === 'text' && m.last === true;
      if (done) {
        ws.off('message', onMsg);
        resolve(got);
      }
    };
    ws.on('message', onMsg);
  });
}

test('POST /voice returns ConversationRelay TwiML with both languages', async () => {
  const { server, port } = await start(mockLlm([]));
  const res = await post(port, '/voice', { CallSid: 'CA9', From: '+15595550110' });
  const body = await res.text();
  server.close();
  assert.equal(res.headers.get('content-type'), 'text/xml');
  assert.match(body, /<ConversationRelay url="ws:\/\/127\.0\.0\.1:\d+\/relay"/);
  assert.match(body, /<Language code="en-US"/);
  assert.match(body, /<Language code="es-US"/);
  assert.match(body, /transcriptionLanguage="multi"/);
  assert.match(body, /action="http:\/\/127\.0\.0\.1:\d+\/connect-action"/);
});

test('a full Spanish call over the relay: setup, prompt, tokens, booking, hang up', async () => {
  const llm = mockLlm([
    { text: '¡Claro! ¿Para qué día la quiere?' },
    { toolCalls: [{ name: 'book_appointment', args: { customer_name: 'Pedro', service_id: 'flat-repair', date: '2026-12-22', time: '11:00' } }] },
    { toolCalls: [{ name: 'end_call', args: { reason: 'booked' } }], text: 'Listo, Pedro, mañana a las once. ¡Hasta luego!' },
  ]);
  const { server, store, port } = await start(llm);
  const ws = new WebSocket(`ws://127.0.0.1:${port}/relay`);
  await new Promise((r) => ws.on('open', r));

  ws.send(JSON.stringify({ type: 'setup', callSid: 'CA10', from: '+15595550111', to: '+15595550000', direction: 'inbound' }));
  let reply = untilReplyDone(ws);
  ws.send(JSON.stringify({ type: 'prompt', voicePrompt: 'Hola, quiero una cita para arreglar una llanta', lang: 'es-US', last: true }));
  let msgs = await reply;
  const texts = msgs.filter((m) => m.type === 'text' && m.token);
  assert.ok(texts.length >= 2);
  assert.ok(texts.every((m) => m.lang === 'es-US'));
  assert.equal(msgs.at(-1).last, true);

  reply = untilReplyDone(ws, { wantEnd: true });
  ws.send(JSON.stringify({ type: 'prompt', voicePrompt: 'Sí, correcto. Me llamo Pedro', lang: 'es-US', last: true }));
  msgs = await reply;
  const end = msgs.find((m) => m.type === 'end');
  assert.equal(JSON.parse(end.handoffData).reason, 'booked');
  ws.close();
  await new Promise((r) => setTimeout(r, 50));
  server.close();

  const [b] = store.activeBookings();
  assert.equal(b.customerName, 'Pedro');
  assert.equal(b.phone, '+15595550111');
  const call = store.getCall('CA10');
  assert.ok(call.transcript.some((t) => t.role === 'caller' && /llanta/.test(t.text)));
  assert.ok(call.transcript.some((t) => t.role === 'agent'));
});

test('partial prompts are ignored and an interrupt cancels the answer', async () => {
  const llm = mockLlm([{ text: 'This is a long answer that should get cut off.', delayMs: 300 }, { text: 'Sure, Saturday works.' }]);
  const { server, port } = await start(llm);
  const ws = new WebSocket(`ws://127.0.0.1:${port}/relay`);
  await new Promise((r) => ws.on('open', r));
  const seen = [];
  ws.on('message', (raw) => seen.push(JSON.parse(raw.toString())));
  ws.send(JSON.stringify({ type: 'setup', callSid: 'CA11', from: '+1' }));
  ws.send(JSON.stringify({ type: 'prompt', voicePrompt: 'What about', last: false }));
  ws.send(JSON.stringify({ type: 'prompt', voicePrompt: 'What about Saturday?', lang: 'en-US', last: true }));
  await new Promise((r) => setTimeout(r, 50));
  ws.send(JSON.stringify({ type: 'interrupt', utteranceUntilInterrupt: '', durationUntilInterruptMs: 10 }));
  await new Promise((r) => setTimeout(r, 400));
  assert.equal(seen.filter((m) => m.type === 'text' && /cut off/.test(m.token)).length, 0);
  assert.equal(llm.calls.length, 1); // the partial prompt never reached the model
  const done = untilReplyDone(ws);
  ws.send(JSON.stringify({ type: 'prompt', voicePrompt: 'Saturday please', lang: 'en-US', last: true }));
  const msgs = await done;
  assert.ok(msgs.some((m) => /Saturday works/.test(m.token)));
  ws.close();
  server.close();
});

test('LLM failure speaks an apology instead of dead air', async () => {
  const { server, port } = await start(mockLlm([{ error: 'boom' }]));
  const ws = new WebSocket(`ws://127.0.0.1:${port}/relay`);
  await new Promise((r) => ws.on('open', r));
  ws.send(JSON.stringify({ type: 'setup', callSid: 'CA12', from: '+1' }));
  const done = untilReplyDone(ws);
  ws.send(JSON.stringify({ type: 'prompt', voicePrompt: 'Hello?', lang: 'en-US', last: true }));
  const msgs = await done;
  assert.ok(msgs.some((m) => /technical trouble/.test(m.token)));
  ws.close();
  server.close();
});

test('connect-action texts back a caller who dropped before anything happened', async () => {
  const logs = [];
  const store = tempStore();
  const { server } = createServer({ business, store, llm: mockLlm([]), publicUrl: '', log: (l) => logs.push(l), clock });
  await new Promise((r) => server.listen(0, r));
  const port = server.address().port;
  store.upsertCall('CA13', { from: '+15595550113', language: 'es' });
  const res = await post(port, '/connect-action', { CallSid: 'CA13', From: '+15595550113', SessionStatus: 'completed' });
  assert.equal(res.status, 200);
  await new Promise((r) => setTimeout(r, 20));
  server.close();
  assert.ok(logs.some((l) => l.includes('[sms dry-run] to +15595550113') && l.includes('se cortó')));
});

test('a transfer hand-off rings the owner, and a missed transfer returns to the AI in Spanish', async () => {
  process.env.SHOP_FORWARD_NUMBER = '+15595550999';
  try {
    const store = tempStore();
    const { server, port } = await start(mockLlm([]), store);
    store.upsertCall('CA14', { from: '+15595550114', language: 'es' });
    const dial = await (await post(port, '/connect-action', {
      CallSid: 'CA14', From: '+15595550114', SessionStatus: 'completed', HandoffData: JSON.stringify({ reason: 'transfer' }),
    })).text();
    assert.match(dial, /<Dial timeout="20" action="[^"]*\/after-transfer\?lang=es">\+15595550999<\/Dial>/);
    const back = await (await post(port, '/after-transfer?lang=es', { CallSid: 'CA14', DialCallStatus: 'no-answer' })).text();
    assert.match(back, /<ConversationRelay[^>]*welcomeGreeting="Ramón no pudo contestar/);
    const answered = await (await post(port, '/after-transfer?lang=es', { CallSid: 'CA14', DialCallStatus: 'completed' })).text();
    assert.match(answered, /<Hangup\/>/);
    server.close();
  } finally {
    delete process.env.SHOP_FORWARD_NUMBER;
  }
});

test('dashboard renders bookings and escapes HTML', async () => {
  const store = tempStore();
  store.addBooking({ date: '2026-12-22', time: '10:00', minutes: 30, customerName: '<script>x</script>', service: 'Oil change', phone: '+15595550199', status: 'confirmed' });
  const { server, port } = await start(mockLlm([]), store);
  const html = await (await fetch(`http://127.0.0.1:${port}/dashboard`)).text();
  server.close();
  assert.match(html, /Upcoming appointments \(1\)/);
  assert.ok(!html.includes('<script>x</script>'));
  assert.match(html, /•••-0199/); // phone numbers are masked
});

test('Twilio signature check accepts valid and rejects tampered requests', () => {
  const url = 'https://example.com/voice';
  const params = { CallSid: 'CA1', From: '+15595550100' };
  const sig = computeSignature('secret-token', url, params);
  assert.equal(isValidSignature('secret-token', sig, url, params), true);
  assert.equal(isValidSignature('secret-token', sig, url, { ...params, From: '+1999' }), false);
  assert.equal(isValidSignature('other-token', sig, url, params), false);
  assert.equal(isValidSignature('secret-token', undefined, url, params), false);
});
