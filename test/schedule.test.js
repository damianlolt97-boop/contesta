import test from 'node:test';
import assert from 'node:assert/strict';
import { localNow, resolveDate, resolveTime, openSlots, isBookable, weekdayOf, addDays } from '../src/schedule.js';
import { business, MONDAY_9AM } from './helpers.js';

const now = localNow(business.timezone, MONDAY_9AM);

test('local time is computed in the shop timezone', () => {
  assert.deepEqual(now, { date: '2026-12-21', time: '09:00', weekday: 'mon' });
});

test('date words resolve in English and Spanish', () => {
  assert.equal(resolveDate('today', now.date), '2026-12-21');
  assert.equal(resolveDate('mañana', now.date), '2026-12-22');
  assert.equal(resolveDate('this Friday', now.date), '2026-12-25');
  assert.equal(resolveDate('el sábado', now.date), '2026-12-26');
  assert.equal(resolveDate('monday', now.date), '2026-12-21');
  assert.equal(resolveDate('2027-01-05', now.date), '2027-01-05');
  assert.equal(resolveDate('someday', now.date), null);
  assert.equal(weekdayOf(addDays('2026-12-31', 1)), 'fri');
});

test('times normalize from many spoken forms', () => {
  assert.equal(resolveTime('2pm'), '14:00');
  assert.equal(resolveTime('2:30 PM'), '14:30');
  assert.equal(resolveTime('14:00'), '14:00');
  assert.equal(resolveTime('12 am'), '00:00');
  assert.equal(resolveTime('12pm'), '12:00');
  assert.equal(resolveTime('3 de la tarde'), '15:00');
  assert.equal(resolveTime('noon-ish'), null);
});

test('open slots skip past times, closed days and taken times', () => {
  const today = openSlots(business, '2026-12-21', [], now);
  assert.equal(today[0], '09:30'); // 9:00 now + 30 min buffer
  assert.equal(today.at(-1), '17:30');
  assert.deepEqual(openSlots(business, '2026-12-27', [], now), []); // Sunday closed
  const taken = [{ date: '2026-12-22', time: '10:00', minutes: 60, status: 'confirmed' }];
  const tue = openSlots(business, '2026-12-22', taken, now);
  assert.ok(!tue.includes('10:00') && !tue.includes('10:30') && tue.includes('11:00'));
  // A 60-minute service can't start in the last half hour.
  assert.ok(!openSlots(business, '2026-12-22', [], now, 60).includes('17:30'));
});

test('isBookable explains why a time fails', () => {
  assert.equal(isBookable(business, '2026-12-27', '10:00', 30, [], now).reason, 'closed that day');
  assert.equal(isBookable(business, '2026-12-22', '19:00', 30, [], now).reason, 'outside business hours');
  assert.equal(isBookable(business, '2026-12-21', '09:10', 30, [], now).reason, 'that time has passed');
  assert.match(isBookable(business, '2027-02-01', '10:00', 30, [], now).reason, /days ahead/);
  const taken = [{ date: '2026-12-22', time: '10:00', minutes: 30, status: 'confirmed' }];
  assert.equal(isBookable(business, '2026-12-22', '10:00', 30, taken, now).reason, 'that time is already taken');
  assert.equal(isBookable(business, '2026-12-22', '10:30', 30, taken, now).ok, true);
});
