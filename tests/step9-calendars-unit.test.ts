import test from 'node:test';
import assert from 'node:assert/strict';
import {
  computeAvailableSlots,
  resolveLocalWallTimesToUtc,
  resolveWindowBoundUtc,
} from '../server/src/calendars/availability.js';

test('DST Spring-Forward (America/New_York 2026-03-08): skips nonexistent 02:00-02:59 hour cleanly', () => {
  // 02:00 and 02:30 do not exist on America/New_York spring-forward Sunday
  assert.deepEqual(resolveLocalWallTimesToUtc('2026-03-08', '02:00', 'America/New_York'), []);
  assert.deepEqual(resolveLocalWallTimesToUtc('2026-03-08', '02:30', 'America/New_York'), []);

  // Normal instants before and after spring-forward
  const pre = resolveLocalWallTimesToUtc('2026-03-08', '01:30', 'America/New_York');
  assert.equal(pre.length, 1);
  assert.equal(pre[0].toISOString(), '2026-03-08T06:30:00.000Z'); // EST UTC-5

  const post = resolveLocalWallTimesToUtc('2026-03-08', '03:00', 'America/New_York');
  assert.equal(post.length, 1);
  assert.equal(post[0].toISOString(), '2026-03-08T07:00:00.000Z'); // EDT UTC-4

  // Window bound starting inside the skipped hour advances to exact transition instant 03:00 EDT
  const gapStart = resolveWindowBoundUtc('2026-03-08', '02:15', 'America/New_York', 'start');
  assert.equal(gapStart.toISOString(), '2026-03-08T07:00:00.000Z');

  // Availability solver across 00:00-05:00 should produce 8 real 30-min slots (4 elapsed hours, NOT 5!)
  const slots = computeAvailableSlots({
    calendar: {
      calendarType: 'personal',
      timezone: 'America/New_York',
      durationMinutes: 30,
      slotIncrementMinutes: 30,
      minNoticeMinutes: 0,
      bookingHorizonDays: 60,
    },
    hosts: [{ userId: 'h1' }],
    rules: [{ dayOfWeek: 0, startTime: '00:00', endTime: '05:00' }],
    targetDate: '2026-03-08',
    now: new Date('2026-03-01T00:00:00.000Z'),
  });

  assert.equal(slots.length, 8);
  const localTimes = slots.map((s) => s.calendarLocalTime);
  assert.deepEqual(localTimes, ['00:00', '00:30', '01:00', '01:30', '03:00', '03:30', '04:00', '04:30']);
  assert.ok(!localTimes.some((t) => t.startsWith('02:')));
  // Slot 01:30 EST ends exactly 30 real minutes later at 07:00Z (03:00 EDT)
  assert.equal(slots[3].startsAt, '2026-03-08T06:30:00.000Z');
  assert.equal(slots[3].endsAt, '2026-03-08T07:00:00.000Z');
  assert.equal(slots[3].offsetMinutesCalendar, -300);
  assert.equal(slots[4].offsetMinutesCalendar, -240);
});

test('DST Fall-Back (America/New_York 2026-11-01): handles repeated 01:00-01:59 hour with distinct UTC instants', () => {
  const repeated = resolveLocalWallTimesToUtc('2026-11-01', '01:30', 'America/New_York');
  assert.equal(repeated.length, 2);
  assert.equal(repeated[0].toISOString(), '2026-11-01T05:30:00.000Z'); // first occurrence EDT (UTC-4)
  assert.equal(repeated[1].toISOString(), '2026-11-01T06:30:00.000Z'); // second occurrence EST (UTC-5)

  // Window 00:00-04:00 covers 5 real elapsed hours = 10 unique 30-min slots
  const slots = computeAvailableSlots({
    calendar: {
      calendarType: 'personal',
      timezone: 'America/New_York',
      durationMinutes: 30,
      slotIncrementMinutes: 30,
      minNoticeMinutes: 0,
      bookingHorizonDays: 60,
    },
    hosts: [{ userId: 'h1' }],
    rules: [{ dayOfWeek: 0, startTime: '00:00', endTime: '04:00' }],
    targetDate: '2026-11-01',
    now: new Date('2026-10-25T00:00:00.000Z'),
  });

  assert.equal(slots.length, 10);
  assert.equal(new Set(slots.map((s) => s.startsAt)).size, 10);
  assert.deepEqual(
    slots.map((s) => `${s.calendarLocalTime}:${s.ambiguousOccurrence ?? '-'}`),
    [
      '00:00:-',
      '00:30:-',
      '01:00:first',
      '01:30:first',
      '01:00:second',
      '01:30:second',
      '02:00:-',
      '02:30:-',
      '03:00:-',
      '03:30:-',
    ]
  );
  assert.equal(slots[2].offsetMinutesCalendar, -240); // 01:00 EDT
  assert.equal(slots[4].offsetMinutesCalendar, -300); // 01:00 EST
});

test('Buffers, min notice, daily cap, horizon & date overrides work accurately', () => {
  // Base day: Wednesday 2026-06-10 in UTC, 09:00-12:00, 30-min slot, 15m before + 15m after buffer
  const baseInput = {
    calendar: {
      calendarType: 'personal' as const,
      timezone: 'UTC',
      durationMinutes: 30,
      slotIncrementMinutes: 30,
      bufferBeforeMinutes: 15,
      bufferAfterMinutes: 15,
      minNoticeMinutes: 120,
      bookingHorizonDays: 14,
      dailyCap: 2,
    },
    hosts: [{ userId: 'h1' }],
    rules: [{ dayOfWeek: 3, startTime: '09:00', endTime: '12:00' }],
    existingBookings: [
      { hostUserId: 'h1', startsAt: '2026-06-10T10:00:00Z', endsAt: '2026-06-10T10:30:00Z' },
    ],
    targetDate: '2026-06-10',
    now: new Date('2026-06-10T07:00:00Z'), // min notice -> >= 09:00Z
  };

  const slots = computeAvailableSlots(baseInput);
  // Existing 10:00-10:30 blocks 09:30-10:00 (bufferAfter 15m -> 10:15 > 10:00) AND 10:00-10:30 AND 10:30-11:00 (bufferBefore 15m -> 10:15 < 10:30)!
  assert.deepEqual(slots.map((s) => s.calendarLocalTime), ['09:00', '11:00', '11:30']);

  // Min notice pushes earliest allowed to 11:00
  const noticed = computeAvailableSlots({ ...baseInput, now: new Date('2026-06-10T09:00:00Z') });
  assert.deepEqual(noticed.map((s) => s.calendarLocalTime), ['11:00', '11:30']);

  // Daily cap reached (2 existing bookings on 2026-06-10) -> 0 slots
  const capped = computeAvailableSlots({
    ...baseInput,
    existingBookings: [
      ...baseInput.existingBookings,
      { hostUserId: 'h1', startsAt: '2026-06-10T11:00:00Z', endsAt: '2026-06-10T11:30:00Z' },
    ],
  });
  assert.equal(capped.length, 0);

  // Horizon exceeded -> 0 slots
  const beyondHorizon = computeAvailableSlots({
    ...baseInput,
    now: new Date('2026-05-01T00:00:00Z'),
  });
  assert.equal(beyondHorizon.length, 0);

  // Date override unavailable -> 0 slots
  const blackedOut = computeAvailableSlots({
    ...baseInput,
    overrides: [{ overrideDate: '2026-06-10', isUnavailable: true, reason: 'Holiday' }],
  });
  assert.equal(blackedOut.length, 0);

  // Date override custom hours -> 13:00-14:00 only
  const customHours = computeAvailableSlots({
    ...baseInput,
    overrides: [
      { overrideDate: '2026-06-10', isUnavailable: false, startTime: '13:00', endTime: '14:00' },
    ],
  });
  assert.deepEqual(customHours.map((s) => s.calendarLocalTime), ['13:00', '13:30']);
});

test('Collective, Round-Robin (equal vs max_availability), Class/Group capacity & Service Menu', () => {
  const now = new Date('2026-06-01T00:00:00Z');
  const rules = [{ dayOfWeek: 3, startTime: '09:00', endTime: '11:00' }];

  // Collective requires BOTH h1 and h2 free
  const collective = computeAvailableSlots({
    calendar: {
      calendarType: 'collective',
      timezone: 'UTC',
      durationMinutes: 60,
      slotIncrementMinutes: 60,
      minNoticeMinutes: 0,
    },
    hosts: [{ userId: 'h1' }, { userId: 'h2' }],
    rules,
    existingBookings: [
      { hostUserId: 'h2', startsAt: '2026-06-10T09:00:00Z', endsAt: '2026-06-10T10:00:00Z' },
    ],
    targetDate: '2026-06-10',
    now,
  });
  assert.deepEqual(collective.map((s) => s.calendarLocalTime), ['10:00']);

  // Round-robin EQUAL picks oldest lastAssignedAt (h2)
  const rrEqual = computeAvailableSlots({
    calendar: {
      calendarType: 'round_robin',
      roundRobinMode: 'equal',
      timezone: 'UTC',
      durationMinutes: 60,
      slotIncrementMinutes: 60,
      minNoticeMinutes: 0,
    },
    hosts: [
      { userId: 'h1', lastAssignedAt: '2026-06-09T12:00:00Z' },
      { userId: 'h2', lastAssignedAt: '2026-06-08T12:00:00Z' },
    ],
    rules,
    targetDate: '2026-06-10',
    now,
  });
  assert.equal(rrEqual[0].recommendedHostId, 'h2');

  // Round-robin MAX_AVAILABILITY picks host with fewest bookings today (h1 has 0, h2 has 1)
  const rrMax = computeAvailableSlots({
    calendar: {
      calendarType: 'round_robin',
      roundRobinMode: 'max_availability',
      timezone: 'UTC',
      durationMinutes: 60,
      slotIncrementMinutes: 60,
      minNoticeMinutes: 0,
    },
    hosts: [
      { userId: 'h1', lastAssignedAt: '2026-06-09T12:00:00Z' },
      { userId: 'h2', lastAssignedAt: '2026-06-01T00:00:00Z' },
    ],
    rules,
    existingBookings: [
      { hostUserId: 'h2', startsAt: '2026-06-10T10:00:00Z', endsAt: '2026-06-10T11:00:00Z' },
    ],
    targetDate: '2026-06-10',
    now,
  });
  assert.equal(rrMax[0].recommendedHostId, 'h1');

  // Class/Group tracks seats remaining and hides full slots
  const classSlots = computeAvailableSlots({
    calendar: {
      id: 'cal-class',
      calendarType: 'class_group',
      timezone: 'UTC',
      durationMinutes: 60,
      slotIncrementMinutes: 60,
      capacity: 2,
      minNoticeMinutes: 0,
    },
    hosts: [{ userId: 'h1' }],
    rules,
    existingBookings: [
      { calendarId: 'cal-class', startsAt: '2026-06-10T09:00:00Z', endsAt: '2026-06-10T10:00:00Z', enforceExclusive: false },
      { calendarId: 'cal-class', startsAt: '2026-06-10T10:00:00Z', endsAt: '2026-06-10T11:00:00Z', enforceExclusive: false },
      { calendarId: 'cal-class', startsAt: '2026-06-10T10:00:00Z', endsAt: '2026-06-10T11:00:00Z', enforceExclusive: false },
    ],
    targetDate: '2026-06-10',
    now,
  });
  assert.equal(classSlots.length, 1);
  assert.equal(classSlots[0].calendarLocalTime, '09:00');
  assert.equal(classSlots[0].seatsRemaining, 1);

  // Service Menu uses selected service duration & price
  const svcSlots = computeAvailableSlots({
    calendar: {
      calendarType: 'service_menu',
      timezone: 'UTC',
      durationMinutes: 30,
      slotIncrementMinutes: 60,
      minNoticeMinutes: 0,
      serviceMenu: [{ id: 'vip', name: 'Deep Audit', durationMinutes: 90, priceCents: 15000 }],
    },
    hosts: [{ userId: 'h1' }],
    rules,
    serviceId: 'vip',
    targetDate: '2026-06-10',
    now,
  });
  assert.equal(svcSlots.length, 1);
  assert.equal(svcSlots[0].durationMinutes, 90);
  assert.equal(svcSlots[0].priceCents, 15000);
});

test('Cross-timezone visitor date mapping (America/New_York host viewed from Asia/Kolkata UTC+5:30)', () => {
  // 2026-06-10 20:00 EDT = 2026-06-11 00:00Z = 2026-06-11 05:30 IST
  const slots = computeAvailableSlots({
    calendar: {
      calendarType: 'personal',
      timezone: 'America/New_York',
      durationMinutes: 30,
      slotIncrementMinutes: 30,
      minNoticeMinutes: 0,
    },
    hosts: [{ userId: 'h1' }],
    rules: [{ dayOfWeek: 3, startTime: '19:00', endTime: '21:00' }], // Wednesday evening NY
    targetDate: '2026-06-11', // Thursday morning in India!
    visitorTimezone: 'Asia/Kolkata',
    matchVisitorDate: true,
    now: new Date('2026-06-01T00:00:00Z'),
  });

  assert.ok(slots.length >= 4);
  assert.ok(slots.every((s) => s.visitorDate === '2026-06-11'));
  assert.equal(slots[0].calendarDate, '2026-06-10');
  assert.equal(slots[0].calendarLocalTime, '19:00');
  assert.equal(slots[0].visitorLocalTime, '04:30');
});
