import test from 'node:test';
import assert from 'node:assert/strict';
import { Agent } from '../src/agent.js';
import { detectLang } from '../src/lang.js';
import { business, clock, tempStore, mockLlm } from './helpers.js';

const collect = async (gen) => {
  const out = [];
  for await (const x of gen) out.push(x);
  return out;
};

test('language detection for short phone phrases', () => {
  assert.equal(detectLang('Hola, quiero una cita para mañana'), 'es');
  assert.equal(detectLang('Hi, I need a tire change tomorrow'), 'en');
  assert.equal(detectLang('¿Cuánto cuesta?'), 'es');
  assert.equal(detectLang('ok', 'es'), 'en');
  assert.equal(detectLang('', 'es'), 'es');
});

test('books an appointment in Spanish through tool calls', async () => {
  const store = tempStore();
  const session = { callerPhone: '+15595550101', lang: 'en', events: [], callSid: 'CA1' };
  const llm = mockLlm([
    { toolCalls: [{ name: 'check_availability', args: { date: '2026-12-22', service_id: 'tire-change' } }] },
    { text: 'Mañana tengo a las diez, a las once o a la una. ¿Cuál le queda mejor?' },
    { toolCalls: [{ name: 'book_appointment', args: { customer_name: 'María López', service_id: 'tire-change', date: '2026-12-22', time: '10:00' } }] },
    { text: 'Listo, María. Su cita es mañana a las diez de la mañana.' },
  ]);
  const agent = new Agent({ business, store, llm, session, clock });

  const first = await collect(agent.respond('Hola, necesito cambiar una llanta mañana'));
  assert.equal(session.lang, 'es');
  assert.equal(first[0].text, 'Un momento, déjeme revisar.'); // filler while the lookup runs
  assert.equal(first.length, 3); // filler + two sentences streamed separately
  assert.ok(first.every((p) => p.lang === 'es'));
  // The tool result went back to the model with real free times.
  const toolMsg = llm.calls[1].find((m) => m.role === 'tool');
  assert.deepEqual(JSON.parse(toolMsg.content).free_start_time_ranges, ['8:00 AM to 5:30 PM']);

  await collect(agent.respond('Sí, correcto, a nombre de María López'));
  const [booking] = store.activeBookings();
  assert.equal(booking.customerName, 'María López');
  assert.equal(booking.date, '2026-12-22');
  assert.equal(booking.time, '10:00');
  assert.equal(booking.phone, '+15595550101'); // defaults to the caller's number
  assert.equal(booking.language, 'es');
  assert.deepEqual(session.events, [{ type: 'booking', id: booking.id }]);
  // System prompt knows today's date in the shop timezone.
  assert.match(llm.calls[0][0].content, /Right now it is Monday 2026-12-21/);
  assert.match(llm.calls[0][0].content, /Tuesday 2026-12-22 \(tomorrow\): open 08:00-18:00/);
  assert.match(llm.calls[0][0].content, /Sunday 2026-12-27: CLOSED/);
});

test('refuses a taken slot and offers alternatives', async () => {
  const store = tempStore();
  store.addBooking({ date: '2026-12-22', time: '10:00', minutes: 30, customerName: 'X', phone: '1' });
  const session = { callerPhone: '+15595550102', lang: 'en', events: [], callSid: 'CA2' };
  const llm = mockLlm([
    { toolCalls: [{ name: 'book_appointment', args: { customer_name: 'Joe', service_id: 'oil-change', date: '2026-12-22', time: '10:00' } }] },
    { text: 'That time just got taken. I have ten thirty instead.' },
  ]);
  const agent = new Agent({ business, store, llm, session, clock });
  await collect(agent.respond("Yes, that's right"));
  const result = JSON.parse(llm.calls[1].find((m) => m.role === 'tool').content);
  assert.equal(result.booked, false);
  assert.equal(result.reason, 'that time is already taken');
  assert.ok(result.other_times_that_day.length > 0);
  assert.equal(store.activeBookings().length, 1);
});

test('booking is blocked until the caller clearly says yes', async () => {
  const store = tempStore();
  const session = { callerPhone: '+15595550105', lang: 'en', events: [], callSid: 'CA6' };
  const book = { name: 'book_appointment', args: { customer_name: 'Ana', service_id: 'oil-change', date: '2026-12-22', time: '09:30' } };
  const llm = mockLlm([
    { toolCalls: [book] },
    { text: 'So that is an oil change tomorrow at nine thirty for Ana. Is that right?' },
    { toolCalls: [book] },
    { text: 'You are all set.' },
  ]);
  const agent = new Agent({ business, store, llm, session, clock });
  await collect(agent.respond('Ana'));
  const refused = JSON.parse(llm.calls[1].find((m) => m.role === 'tool').content);
  assert.equal(refused.booked, false);
  assert.match(refused.reason, /not confirmed/);
  assert.equal(store.activeBookings().length, 0);
  await collect(agent.respond('Yes, correct'));
  assert.equal(store.activeBookings().length, 1);
});

test('yes detection: clear yes vs hedges', async () => {
  const { isClearYes } = await import('../src/tools.js');
  for (const t of ['Yes', 'yeah that works', 'Sí', 'sí.', 'Sí, correcto', 'Claro que sí', 'Está bien', 'Perfecto', 'ok', 'Órale']) assert.ok(isClearYes(t), t);
  for (const t of ['No, eso es todo', 'Carlos Ruiz', 'Sí, pero mejor a las diez', 'Yes but actually make it Friday', 'wait', '']) assert.ok(!isClearYes(t), t);
});

test('availability returns full ranges and checks an exact time', async () => {
  const store = tempStore();
  store.addBooking({ date: '2026-12-22', time: '12:00', minutes: 60, customerName: 'X', phone: '1' });
  const session = { callerPhone: '+1', lang: 'en', events: [], callSid: 'CA7' };
  const llm = mockLlm([{ toolCalls: [{ name: 'check_availability', args: { date: '2026-12-22', time: '09:30' } }] }, { text: 'Yes.' }]);
  const agent = new Agent({ business, store, llm, session, clock });
  await collect(agent.respond('Is 9:30 tomorrow free?'));
  const r = JSON.parse(llm.calls[1].find((m) => m.role === 'tool').content);
  assert.deepEqual(r.free_start_time_ranges, ['8:00 AM to 11:30 AM', '1:00 PM to 5:30 PM']);
  assert.equal(r.requested_time.available, true);
  assert.equal(r.requested_time.spoken, '9:30 AM');
});

test('transfer to owner: only when set up and the shop is open', async () => {
  const transfer = { name: 'transfer_to_owner', args: { reason: 'wants Ramón' } };
  const run = async (ownerNumber, clockFn) => {
    const session = { callerPhone: '+1', lang: 'en', events: [], callSid: 'CA9' };
    const llm = mockLlm([{ toolCalls: [transfer] }, { text: 'Connecting you now.' }]);
    const agent = new Agent({ business, store: tempStore(), llm, session, clock: clockFn, ownerNumber });
    await collect(agent.respond('Can I talk to Ramón?'));
    return { session, result: JSON.parse(llm.calls[1].find((m) => m.role === 'tool').content) };
  };
  const open = await run('+15595550999', clock); // Monday 9:00 AM
  assert.equal(open.result.transferring, true);
  assert.equal(open.session.endRequested, 'transfer');
  const noNumber = await run('', clock);
  assert.equal(noNumber.result.transferring, false);
  assert.ok(!noNumber.session.endRequested);
  const closed = await run('+15595550999', () => new Date('2026-12-27T19:00:00Z')); // Sunday
  assert.equal(closed.result.transferring, false);
  assert.match(closed.result.reason, /closed/);
});

test('only the caller can cancel their own appointment', async () => {
  const store = tempStore();
  const mine = store.addBooking({ date: '2026-12-23', time: '11:00', minutes: 30, customerName: 'Ana', phone: '(559) 555-0103', service: 'Oil change' });
  const other = store.addBooking({ date: '2026-12-23', time: '12:00', minutes: 30, customerName: 'Bo', phone: '+15595550999' });
  const session = { callerPhone: '+15595550103', lang: 'en', events: [], callSid: 'CA3' };
  const llm = mockLlm([
    { toolCalls: [{ name: 'find_my_appointments' }] },
    { text: 'I see your oil change Wednesday at eleven. Cancel it?' },
    { toolCalls: [{ name: 'cancel_appointment', args: { booking_id: other.id } }, { name: 'cancel_appointment', args: { booking_id: mine.id } }] },
    { text: 'Done, it is cancelled.' },
  ]);
  const agent = new Agent({ business, store, llm, session, clock });
  await collect(agent.respond('I need to cancel my appointment'));
  const found = JSON.parse(llm.calls[1].find((m) => m.role === 'tool').content);
  assert.equal(found.appointments.length, 1);
  assert.equal(found.appointments[0].booking_id, mine.id);
  await collect(agent.respond('Yes cancel it'));
  const ids = store.activeBookings().map((b) => b.id);
  assert.deepEqual(ids, [other.id]); // someone else's booking untouched
});

test('take_message and end_call', async () => {
  const store = tempStore();
  const session = { callerPhone: '+15595550104', lang: 'en', events: [], callSid: 'CA4' };
  const llm = mockLlm([
    { toolCalls: [{ name: 'take_message', args: { caller_name: 'Luis', message: 'Wants a quote for a transmission', urgent: false } }] },
    { text: "Got it, I'll pass that to Ramón." },
    { toolCalls: [{ name: 'end_call', args: { reason: 'caller done' } }] },
    { text: 'Thanks for calling, bye!' },
  ]);
  const agent = new Agent({ business, store, llm, session, clock });
  await collect(agent.respond('Can Ramón call me about a transmission quote?'));
  assert.equal(store.data.messages[0].message, 'Wants a quote for a transmission');
  assert.equal(store.data.messages[0].callbackPhone, '+15595550104');
  await collect(agent.respond("That's all, thanks"));
  assert.equal(session.endRequested, 'caller done');
});

test('exactly one system message, language note rides on the last caller turn', async () => {
  const session = { callerPhone: '+1', lang: 'en', events: [], callSid: 'CA8' };
  const llm = mockLlm([{ text: 'Claro.' }]);
  const agent = new Agent({ business, store: tempStore(), llm, session, clock });
  await collect(agent.respond('Hola, ¿están abiertos hoy?'));
  const sent = llm.calls[0];
  assert.equal(sent.filter((m) => m.role === 'system').length, 1); // Gemini keeps only one
  assert.match(sent.at(-1).content, /responda en español/);
  assert.equal(agent.history[0].content, 'Hola, ¿están abiertos hoy?'); // stored history stays clean
});

test('interruption keeps only what the caller heard', async () => {
  const store = tempStore();
  const session = { callerPhone: '+1', lang: 'en', events: [], callSid: 'CA5' };
  const llm = mockLlm([{ text: 'We are open Monday to Friday from eight to six. Saturday from nine to three.' }]);
  const agent = new Agent({ business, store, llm, session, clock });
  await collect(agent.respond('What are your hours?'));
  agent.onInterrupt('We are open Monday to Friday');
  assert.equal(agent.history.at(-1).content, 'We are open Monday to Friday...');
});
