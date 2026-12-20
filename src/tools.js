// The receptionist's actions. Definitions follow the OpenAI function-calling format,
// which both Gemini (OpenAI-compatible endpoint) and Nebius Token Factory accept.
import {
  localNow, resolveDate, resolveTime, openSlots, isBookable, serviceMinutes, toMin,
} from './schedule.js';
import { sendSms } from './sms.js';

export const TOOL_DEFS = [
  {
    type: 'function',
    function: {
      name: 'check_availability',
      description: 'Check free appointment times on a date. Returns free time ranges; pass "time" to check one exact time. Call before offering or confirming any time.',
      parameters: {
        type: 'object',
        properties: {
          date: { type: 'string', description: 'YYYY-MM-DD in the shop timezone (or "today"/"tomorrow").' },
          service_id: { type: 'string', description: 'Service id from the service list, if known.' },
          time: { type: 'string', description: 'Optional exact time the caller asked for, HH:MM 24-hour.' },
        },
        required: ['date'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'book_appointment',
      description: 'Book an appointment after the caller confirmed service, date, time and name.',
      parameters: {
        type: 'object',
        properties: {
          customer_name: { type: 'string' },
          service_id: { type: 'string' },
          date: { type: 'string', description: 'YYYY-MM-DD' },
          time: { type: 'string', description: 'HH:MM 24-hour, shop local time' },
          phone: { type: 'string', description: 'Only if different from the number they are calling from.' },
          notes: { type: 'string', description: 'Car, tire size, anything useful for the shop.' },
        },
        required: ['customer_name', 'service_id', 'date', 'time'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'find_my_appointments',
      description: "Look up the caller's upcoming appointments by the number they are calling from.",
      parameters: { type: 'object', properties: {} },
    },
  },
  {
    type: 'function',
    function: {
      name: 'cancel_appointment',
      description: 'Cancel one of the caller\'s appointments (id from find_my_appointments) after they confirm.',
      parameters: {
        type: 'object',
        properties: { booking_id: { type: 'string' } },
        required: ['booking_id'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'take_message',
      description: 'Leave a message for the owner (quotes, complaints, anything you cannot answer).',
      parameters: {
        type: 'object',
        properties: {
          caller_name: { type: 'string' },
          message: { type: 'string', description: 'Short summary in English, plus key words the caller used.' },
          callback_phone: { type: 'string' },
          urgent: { type: 'boolean' },
        },
        required: ['message'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'transfer_to_owner',
      description: 'Connect the caller live to the owner, when they ask for a person/the owner or it is urgent. If the owner is not available, take a message instead.',
      parameters: {
        type: 'object',
        properties: { reason: { type: 'string', description: 'Why, in a few words (for the owner).' } },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'end_call',
      description: 'Hang up after saying goodbye, when the caller is done.',
      parameters: {
        type: 'object',
        properties: { reason: { type: 'string' } },
      },
    },
  },
];

function spreadSlots(slots, max = 6) {
  if (slots.length <= max) return slots;
  const out = [];
  for (let i = 0; i < max; i++) out.push(slots[Math.round((i * (slots.length - 1)) / (max - 1))]);
  return [...new Set(out)];
}

// ['08:00','08:30','09:00','11:00'] -> [['08:00','09:00'], ['11:00','11:00']]
export function slotRanges(slots, step) {
  const ranges = [];
  for (const s of slots) {
    const last = ranges[ranges.length - 1];
    if (last && toMin(s) - toMin(last[1]) === step) last[1] = s;
    else ranges.push([s, s]);
  }
  return ranges;
}

// A booking needs the caller's latest words to be a clear yes (the model must read it back first).
// (?<!\p{L}) / (?!\p{L}) are accent-aware word boundaries (\b treats "í" as a non-letter).
const YES = /(?<!\p{L})(yes|yeah|yep|correct|right|sure|ok|okay|sounds good|that works|perfect|please do|s[ií]|claro|correcto|exacto|perfecto|est[aá] bien|as[ií] es|[oó]rale|va|dale|de acuerdo|por favor)(?!\p{L})/iu;
const HEDGE = /(^\s*no(?!\p{L}))|(?<!\p{L})(nope|wait|espere|but|pero|actually|mejor|instead|change|cambiar|different|otra|otro)(?!\p{L})/iu;
export const isClearYes = (text) => YES.test(String(text || '')) && !HEDGE.test(String(text || ''));

const fmt12 = (hhmm) => {
  const m = toMin(hhmm);
  const h = Math.floor(m / 60);
  return `${((h + 11) % 12) + 1}:${String(m % 60).padStart(2, '0')} ${h < 12 ? 'AM' : 'PM'}`;
};

// session: { callerPhone, lang, callSid, endRequested, events[] }
export function makeToolRunner({
  business, store, session, clock = () => new Date(), log = () => {}, ownerNumber = process.env.SHOP_FORWARD_NUMBER,
}) {
  const now = () => localNow(business.timezone, clock());
  const svc = (id) => business.services.find((s) => s.id === id);

  const handlers = {
    check_availability({ date, service_id, time }) {
      const n = now();
      const d = resolveDate(date, n.date);
      if (!d) return { error: `could not work out the date from "${date}"`, do_this: 'use the calendar in your instructions; if still unsure, ask the caller which day they mean (in plain words, never mention formats)' };
      const minutes = serviceMinutes(business, service_id);
      const slots = openSlots(business, d, store.activeBookings(), n, minutes);
      const result = { date: d };
      if (time) {
        const t = resolveTime(time);
        const check = t ? isBookable(business, d, t, minutes, store.activeBookings(), n) : { ok: false, reason: 'unclear time' };
        result.requested_time = { time: t, spoken: t ? fmt12(t) : time, available: check.ok, ...(check.ok ? {} : { reason: check.reason }) };
      }
      if (!slots.length) return { ...result, open: false, note: 'no free times that day (closed or full)' };
      return {
        ...result,
        // Ranges of start times, every 30 minutes, so "9:30" is clearly free inside "8:00 AM to 11:30 AM".
        free_start_time_ranges: slotRanges(slots, business.slotMinutes || 30).map(([a, b]) => (a === b ? fmt12(a) : `${fmt12(a)} to ${fmt12(b)}`)),
        suggestions: spreadSlots(slots, 3).map(fmt12),
      };
    },

    async book_appointment({ customer_name, service_id, date, time, phone, notes }) {
      if (!isClearYes(session.lastUserText)) {
        return {
          booked: false,
          reason: 'not confirmed yet: read the service, day, time and name back to the caller and ask if it is correct; book only after they clearly say yes',
        };
      }
      const n = now();
      const service = svc(service_id);
      if (!service) return { error: `unknown service_id "${service_id}"`, valid: business.services.map((s) => s.id) };
      const d = resolveDate(date, n.date);
      const t = resolveTime(time);
      if (!d || !t) return { booked: false, error: 'date or time unclear', do_this: 'ask the caller to repeat the day and time in plain words (never mention formats), then try again' };
      const check = isBookable(business, d, t, service.minutes || 30, store.activeBookings(), n);
      if (!check.ok) {
        const alt = spreadSlots(openSlots(business, d, store.activeBookings(), n, service.minutes)).map(fmt12);
        return { booked: false, reason: check.reason, other_times_that_day: alt };
      }
      const booking = store.addBooking({
        customerName: customer_name,
        serviceId: service.id,
        service: service.en,
        date: d,
        time: t,
        minutes: service.minutes || 30,
        phone: phone || session.callerPhone || '',
        notes: notes || '',
        language: session.lang,
        callSid: session.callSid,
      });
      session.events.push({ type: 'booking', id: booking.id });
      const text = session.lang === 'es'
        ? `${business.name}: Cita confirmada, ${service.es}, ${d} a las ${fmt12(t)}. Para cambiarla, llámenos.`
        : `${business.name}: Confirmed, ${service.en} on ${d} at ${fmt12(t)}. Call us to change it.`;
      const sms = await sendSms(booking.phone, text, { log });
      return { booked: true, booking_id: booking.id, date: d, time: fmt12(t), service: service.en, confirmation_text: sms.sent ? 'sent' : 'not sent' };
    },

    find_my_appointments() {
      const n = now();
      const list = store
        .findBookingsByPhone(session.callerPhone)
        .filter((b) => b.date >= n.date)
        .map((b) => ({ booking_id: b.id, service: b.service, date: b.date, time: fmt12(b.time), name: b.customerName }));
      return list.length ? { appointments: list } : { appointments: [], note: 'none found for this phone number' };
    },

    cancel_appointment({ booking_id }) {
      const mine = store.findBookingsByPhone(session.callerPhone).find((b) => b.id === booking_id);
      if (!mine) return { cancelled: false, reason: 'no appointment with that id for this caller' };
      store.cancelBooking(booking_id);
      session.events.push({ type: 'cancel', id: booking_id });
      return { cancelled: true, booking_id };
    },

    take_message({ caller_name, message, callback_phone, urgent }) {
      const msg = store.addMessage({
        callerName: caller_name || '',
        message,
        callbackPhone: callback_phone || session.callerPhone || '',
        urgent: Boolean(urgent),
        language: session.lang,
        callSid: session.callSid,
      });
      session.events.push({ type: 'message', id: msg.id });
      return { saved: true, note: `the owner (${business.ownerName}) will see it` };
    },

    transfer_to_owner({ reason }) {
      const n = now();
      const hours = business.hours[n.weekday];
      const openNow = hours && toMin(n.time) >= toMin(hours[0]) && toMin(n.time) < toMin(hours[1]);
      if (!ownerNumber) return { transferring: false, reason: 'live transfer is not set up for this shop', do_this: 'offer to take a message (mark it urgent if it is)' };
      if (!openNow) return { transferring: false, reason: 'the shop is closed right now', do_this: 'offer to take a message for when they open' };
      session.endRequested = 'transfer';
      session.events.push({ type: 'transfer', reason: reason || '' });
      return { transferring: true, do_this: `say one short sentence: you are connecting them with ${business.ownerName} now` };
    },

    end_call({ reason }) {
      session.endRequested = reason || 'done';
      return { ok: true, note: 'say a short goodbye now; the call ends after it' };
    },
  };

  return async function runTool(name, args) {
    const fn = handlers[name];
    if (!fn) return { error: `unknown tool ${name}` };
    try {
      const result = await fn(args || {});
      log(`[tool] ${name} ${JSON.stringify(args)} -> ${JSON.stringify(result)}`);
      return result;
    } catch (err) {
      log(`[tool] ${name} failed: ${err.message}`);
      return { error: 'internal error, apologize and offer to take a message' };
    }
  };
}
