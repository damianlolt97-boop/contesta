// Appointment slots in the shop's local time. Dates are 'YYYY-MM-DD', times are 'HH:MM' (24h),
// always in the business timezone, so no UTC conversion is needed anywhere.

const WEEKDAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];

export function localNow(timeZone, now = new Date()) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-US', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    })
      .formatToParts(now)
      .map((p) => [p.type, p.value]),
  );
  const date = `${parts.year}-${parts.month}-${parts.day}`;
  return { date, time: `${parts.hour}:${parts.minute}`, weekday: weekdayOf(date) };
}

export function weekdayOf(date) {
  const [y, m, d] = date.split('-').map(Number);
  return WEEKDAYS[new Date(Date.UTC(y, m - 1, d)).getUTCDay()];
}

export function addDays(date, n) {
  const [y, m, d] = date.split('-').map(Number);
  const t = new Date(Date.UTC(y, m - 1, d + n));
  return t.toISOString().slice(0, 10);
}

export const toMin = (hhmm) => {
  const [h, m] = hhmm.split(':').map(Number);
  return h * 60 + m;
};
export const toHHMM = (min) => `${String(Math.floor(min / 60)).padStart(2, '0')}:${String(min % 60).padStart(2, '0')}`;

const NAMED_DAYS = {
  sun: ['sunday', 'domingo'],
  mon: ['monday', 'lunes'],
  tue: ['tuesday', 'martes'],
  wed: ['wednesday', 'miercoles', 'miércoles'],
  thu: ['thursday', 'jueves'],
  fri: ['friday', 'viernes'],
  sat: ['saturday', 'sabado', 'sábado'],
};

// Accepts YYYY-MM-DD, today/tomorrow (and Spanish), or a weekday name (next occurrence, today counts).
export function resolveDate(input, today) {
  const s = String(input || '').trim().toLowerCase();
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
  if (['today', 'hoy'].includes(s)) return today;
  if (['tomorrow', 'mañana', 'manana'].includes(s)) return addDays(today, 1);
  for (const [key, names] of Object.entries(NAMED_DAYS)) {
    if (names.some((n) => s.includes(n))) {
      for (let i = 0; i < 7; i++) {
        const d = addDays(today, i);
        if (weekdayOf(d) === key) return d;
      }
    }
  }
  return null;
}

// Normalizes '2pm', '2:30 PM', '14:00', '2 de la tarde' → 'HH:MM' or null.
export function resolveTime(input) {
  const s = String(input || '').trim().toLowerCase();
  let m = s.match(/^(\d{1,2})(?::(\d{2}))?\s*(am|pm|a\.m\.|p\.m\.)?/);
  if (!m) return null;
  let h = Number(m[1]);
  const min = Number(m[2] || 0);
  const ampm = m[3] ? m[3][0] : null;
  const tarde = /tarde|noche/.test(s);
  if (ampm === 'p' || (tarde && h < 12)) h = h === 12 ? 12 : h + 12;
  if (ampm === 'a' && h === 12) h = 0;
  if (h > 23 || min > 59) return null;
  return toHHMM(h * 60 + min);
}

export function serviceMinutes(business, serviceId) {
  const svc = business.services.find((x) => x.id === serviceId);
  return svc?.minutes || business.slotMinutes || 30;
}

// Free start times on a date for a service, given existing bookings. Past times today are excluded.
export function openSlots(business, date, bookings, now, minutes) {
  const hours = business.hours[weekdayOf(date)];
  if (!hours) return [];
  const step = business.slotMinutes || 30;
  const length = minutes || step;
  const open = toMin(hours[0]);
  const close = toMin(hours[1]);
  const busy = bookings
    .filter((b) => b.date === date && b.status !== 'cancelled')
    .map((b) => [toMin(b.time), toMin(b.time) + (b.minutes || step)]);
  const earliest = date === now.date ? toMin(now.time) + 30 : -1;
  const slots = [];
  for (let t = open; t + length <= close; t += step) {
    if (t < earliest) continue;
    const end = t + length;
    if (busy.some(([a, b]) => t < b && end > a)) continue;
    slots.push(toHHMM(t));
  }
  return slots;
}

export function isBookable(business, date, time, minutes, bookings, now) {
  const hours = business.hours[weekdayOf(date)];
  if (!hours) return { ok: false, reason: 'closed that day' };
  const t = toMin(time);
  if (t < toMin(hours[0]) || t + minutes > toMin(hours[1])) return { ok: false, reason: 'outside business hours' };
  if (date < now.date || (date === now.date && t < toMin(now.time) + 30)) return { ok: false, reason: 'that time has passed' };
  const maxDate = addDays(now.date, business.bookingDaysAhead || 14);
  if (date > maxDate) return { ok: false, reason: `we only book up to ${business.bookingDaysAhead || 14} days ahead` };
  const clash = bookings.some(
    (b) => b.date === date && b.status !== 'cancelled' && t < toMin(b.time) + (b.minutes || 30) && t + minutes > toMin(b.time),
  );
  if (clash) return { ok: false, reason: 'that time is already taken' };
  return { ok: true };
}
