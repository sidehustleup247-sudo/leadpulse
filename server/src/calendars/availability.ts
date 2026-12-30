export type CalendarType =
  | 'personal'
  | 'round_robin'
  | 'collective'
  | 'class_group'
  | 'service_menu';

export type RoundRobinMode = 'equal' | 'max_availability';

export interface CalendarHostInput {
  userId: string;
  displayName?: string;
  weight?: number;
  priority?: number;
  lastAssignedAt?: Date | string | null;
}

export interface AvailabilityRuleInput {
  hostUserId?: string | null;
  dayOfWeek: number; // 0 (Sun) - 6 (Sat)
  startTime: string; // HH:MM
  endTime: string; // HH:MM
  isActive?: boolean;
}

export interface DateOverrideInput {
  hostUserId?: string | null;
  overrideDate: string; // YYYY-MM-DD
  isUnavailable: boolean;
  startTime?: string | null;
  endTime?: string | null;
  reason?: string;
}

export interface BusyIntervalInput {
  hostUserId?: string | null;
  startsAt: Date | string;
  endsAt: Date | string;
  status?: 'confirmed' | 'rescheduled' | 'cancelled' | 'no_show';
  enforceExclusive?: boolean;
  calendarId?: string;
}

export interface ServiceMenuItem {
  id: string;
  name: string;
  durationMinutes: number;
  priceCents: number;
}

export interface AvailabilitySolverInput {
  calendar: {
    id?: string;
    calendarType: CalendarType;
    roundRobinMode?: RoundRobinMode;
    timezone: string;
    durationMinutes: number;
    slotIncrementMinutes: number;
    bufferBeforeMinutes?: number;
    bufferAfterMinutes?: number;
    minNoticeMinutes?: number;
    bookingHorizonDays?: number;
    dailyCap?: number | null;
    capacity?: number;
    serviceMenu?: ServiceMenuItem[];
  };
  hosts: CalendarHostInput[];
  rules: AvailabilityRuleInput[];
  overrides?: DateOverrideInput[];
  existingBookings?: BusyIntervalInput[];
  externalBusy?: BusyIntervalInput[];
  targetDate: string; // YYYY-MM-DD
  visitorTimezone?: string;
  serviceId?: string | null;
  now?: Date;
  matchVisitorDate?: boolean;
}

export interface AvailableSlot {
  startsAt: string; // ISO UTC
  endsAt: string; // ISO UTC
  calendarDate: string;
  calendarLocalTime: string; // HH:MM in calendar tz
  calendarTimezone: string;
  visitorDate: string;
  visitorLocalTime: string; // HH:MM in visitor tz
  visitorTimezone: string;
  offsetMinutesCalendar: number;
  ambiguousOccurrence: 'first' | 'second' | null;
  availableHostIds: string[];
  recommendedHostId: string | null;
  seatsRemaining: number;
  durationMinutes: number;
  priceCents: number;
}

export interface ZonedParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
  weekday: number; // 0 Sun .. 6 Sat
}

const WEEKDAY_MAP: Record<string, number> = {
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
};

const dtfCache = new Map<string, Intl.DateTimeFormat>();

function getFormatter(timeZone: string): Intl.DateTimeFormat {
  let fmt = dtfCache.get(timeZone);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat('en-US', {
      timeZone,
      hourCycle: 'h23',
      weekday: 'short',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
    dtfCache.set(timeZone, fmt);
  }
  return fmt;
}

export function isValidIanaTimezone(tz: string): boolean {
  if (!tz || typeof tz !== 'string') return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

export function getZonedParts(date: Date, timeZone: string): ZonedParts {
  const parts = getFormatter(timeZone).formatToParts(date);
  let year = 0;
  let month = 0;
  let day = 0;
  let hour = 0;
  let minute = 0;
  let second = 0;
  let weekday = 0;
  for (const p of parts) {
    if (p.type === 'year') year = Number(p.value);
    else if (p.type === 'month') month = Number(p.value);
    else if (p.type === 'day') day = Number(p.value);
    else if (p.type === 'hour') hour = Number(p.value) === 24 ? 0 : Number(p.value);
    else if (p.type === 'minute') minute = Number(p.value);
    else if (p.type === 'second') second = Number(p.value);
    else if (p.type === 'weekday') weekday = WEEKDAY_MAP[p.value] ?? 0;
  }
  return { year, month, day, hour, minute, second, weekday };
}

export function formatDateKey(year: number, month: number, day: number): string {
  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

export function formatTimeHHMM(hour: number, minute: number): string {
  return `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
}

export function parseDateKey(dateKey: string): { year: number; month: number; day: number } {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateKey);
  if (!m) throw new Error(`Invalid date key: ${dateKey}`);
  return { year: Number(m[1]), month: Number(m[2]), day: Number(m[3]) };
}

export function parseHHMM(hhmm: string): { hour: number; minute: number } {
  const m = /^(\d{2}):(\d{2})$/.exec(hhmm);
  if (!m) throw new Error(`Invalid HH:MM time: ${hhmm}`);
  const hour = Number(m[1]);
  const minute = Number(m[2]);
  if (hour < 0 || hour > 23 || minute < 0 || minute > 59) {
    throw new Error(`Out-of-range HH:MM time: ${hhmm}`);
  }
  return { hour, minute };
}

export function addDaysToDateKey(dateKey: string, deltaDays: number): string {
  const { year, month, day } = parseDateKey(dateKey);
  const d = new Date(Date.UTC(year, month - 1, day + deltaDays));
  return formatDateKey(d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate());
}

export function getDateWeekday(dateKey: string): number {
  const { year, month, day } = parseDateKey(dateKey);
  return new Date(Date.UTC(year, month - 1, day)).getUTCDay();
}

/**
 * Signed timezone offset in minutes (local - UTC), e.g., EST = -300, EDT = -240, IST = +330.
 */
export function getOffsetMinutesAt(utcDate: Date, timeZone: string): number {
  const p = getZonedParts(utcDate, timeZone);
  const localAsUtcMs = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  const truncatedUtcMs = Math.floor(utcDate.getTime() / 1000) * 1000;
  return Math.round((localAsUtcMs - truncatedUtcMs) / 60_000);
}

/**
 * Resolves a local wall-clock timestamp `(YYYY-MM-DD, HH:MM)` in `timeZone` to exact UTC Date(s).
 * - Normal time: returns [exactUtc]
 * - DST spring-forward skipped hour (e.g. America/New_York 2026-03-08 02:30): returns []
 * - DST fall-back ambiguous hour (e.g. America/New_York 2026-11-01 01:30): returns [firstUtc, secondUtc]
 */
export function resolveLocalWallTimesToUtc(dateKey: string, hhmm: string, timeZone: string): Date[] {
  const { year, month, day } = parseDateKey(dateKey);
  const { hour, minute } = parseHHMM(hhmm);
  const guessMs = Date.UTC(year, month - 1, day, hour, minute, 0, 0);

  const offsets = new Set<number>();
  for (const deltaHours of [-36, -24, -12, -3, 0, 3, 12, 24, 36]) {
    offsets.add(getOffsetMinutesAt(new Date(guessMs + deltaHours * 3_600_000), timeZone));
  }

  const hits: number[] = [];
  for (const offMin of offsets) {
    const candMs = guessMs - offMin * 60_000;
    const p = getZonedParts(new Date(candMs), timeZone);
    if (p.year === year && p.month === month && p.day === day && p.hour === hour && p.minute === minute) {
      if (!hits.includes(candMs)) hits.push(candMs);
    }
  }
  hits.sort((a, b) => a - b);
  return hits.map((ms) => new Date(ms));
}

function compareLocalToTarget(p: ZonedParts, target: { year: number; month: number; day: number; hour: number; minute: number }): number {
  const a = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, 0);
  const b = Date.UTC(target.year, target.month - 1, target.day, target.hour, target.minute, 0);
  return a - b;
}

/**
 * Resolves a rule window boundary (`start` or `end`) to an exact UTC instant.
 * If the boundary falls inside a spring-forward gap (nonexistent wall time),
 * returns the exact first UTC instant at or after the skipped wall time.
 */
export function resolveWindowBoundUtc(
  dateKey: string,
  hhmm: string,
  timeZone: string,
  bound: 'start' | 'end'
): Date {
  const exact = resolveLocalWallTimesToUtc(dateKey, hhmm, timeZone);
  if (exact.length > 0) {
    return bound === 'start' ? exact[0] : exact[exact.length - 1];
  }

  // Nonexistent local time (spring-forward gap): binary search exact transition instant
  const { year, month, day } = parseDateKey(dateKey);
  const { hour, minute } = parseHHMM(hhmm);
  const target = { year, month, day, hour, minute };
  const guessMs = Date.UTC(year, month - 1, day, hour, minute, 0, 0);
  let lo = guessMs - 20 * 3_600_000;
  let hi = guessMs + 20 * 3_600_000;
  while (hi - lo > 60_000) {
    const mid = Math.floor((lo + hi) / 120_000) * 60_000;
    const p = getZonedParts(new Date(mid), timeZone);
    if (compareLocalToTarget(p, target) < 0) lo = mid;
    else hi = mid;
  }
  return new Date(hi);
}

function toMs(val: Date | string): number {
  return val instanceof Date ? val.getTime() : new Date(val).getTime();
}

function dateDiffDays(fromDateKey: string, toDateKey: string): number {
  const a = parseDateKey(fromDateKey);
  const b = parseDateKey(toDateKey);
  return Math.round((Date.UTC(b.year, b.month - 1, b.day) - Date.UTC(a.year, a.month - 1, a.day)) / 86_400_000);
}

function getHostWindowsForDate(
  dateKey: string,
  hostUserId: string | null,
  rules: AvailabilityRuleInput[],
  overrides: DateOverrideInput[]
): Array<{ startTime: string; endTime: string }> {
  // Host-specific overrides take precedence over calendar-wide overrides for this date
  const hostDateOverrides = hostUserId
    ? overrides.filter((o) => o.overrideDate === dateKey && o.hostUserId === hostUserId)
    : [];
  const calDateOverrides = overrides.filter((o) => o.overrideDate === dateKey && !o.hostUserId);
  const chosenOverrides = hostDateOverrides.length > 0 ? hostDateOverrides : calDateOverrides;

  if (chosenOverrides.length > 0) {
    if (chosenOverrides.some((o) => o.isUnavailable)) {
      return [];
    }
    return chosenOverrides
      .filter((o) => o.startTime && o.endTime && o.endTime > o.startTime)
      .map((o) => ({ startTime: o.startTime!, endTime: o.endTime! }));
  }

  const dow = getDateWeekday(dateKey);
  const activeRules = rules.filter((r) => r.isActive !== false);
  const hostHasAnyRules = hostUserId
    ? activeRules.some((r) => r.hostUserId === hostUserId)
    : false;

  const matching = activeRules.filter((r) => {
    if (r.dayOfWeek !== dow) return false;
    if (hostHasAnyRules) return r.hostUserId === hostUserId;
    return !r.hostUserId;
  });

  return matching
    .filter((r) => r.endTime > r.startTime)
    .map((r) => ({ startTime: r.startTime, endTime: r.endTime }));
}

export function pickRoundRobinHost(
  hosts: CalendarHostInput[],
  availableHostIds: string[],
  mode: RoundRobinMode,
  dayBookingCountsByHost: Map<string, number>
): string | null {
  if (availableHostIds.length === 0) return null;
  const hostMap = new Map(hosts.map((h) => [h.userId, h]));

  const sorted = [...availableHostIds].sort((aId, bId) => {
    const a = hostMap.get(aId);
    const b = hostMap.get(bId);
    if (mode === 'max_availability') {
      const aCount = dayBookingCountsByHost.get(aId) ?? 0;
      const bCount = dayBookingCountsByHost.get(bId) ?? 0;
      if (aCount !== bCount) return aCount - bCount;
    }
    const aTime = a?.lastAssignedAt ? toMs(a.lastAssignedAt) : 0;
    const bTime = b?.lastAssignedAt ? toMs(b.lastAssignedAt) : 0;
    if (aTime !== bTime) return aTime - bTime;
    const aWeight = a?.weight ?? 1;
    const bWeight = b?.weight ?? 1;
    if (aWeight !== bWeight) return bWeight - aWeight;
    const aPrio = a?.priority ?? 0;
    const bPrio = b?.priority ?? 0;
    if (aPrio !== bPrio) return aPrio - bPrio;
    return aId.localeCompare(bId);
  });

  return sorted[0] ?? null;
}

function overlapsWithBuffers(
  slotStartMs: number,
  slotEndMs: number,
  busyStartMs: number,
  busyEndMs: number,
  bufferBeforeMs: number,
  bufferAfterMs: number
): boolean {
  return slotStartMs - bufferBeforeMs < busyEndMs && slotEndMs + bufferAfterMs > busyStartMs;
}

/**
 * Pure, zero-dependency, DST-accurate IANA timezone availability solver.
 */
export function computeAvailableSlots(input: AvailabilitySolverInput): AvailableSlot[] {
  const calTz = isValidIanaTimezone(input.calendar.timezone) ? input.calendar.timezone : 'UTC';
  const visitorTz =
    input.visitorTimezone && isValidIanaTimezone(input.visitorTimezone)
      ? input.visitorTimezone
      : calTz;
  const now = input.now ?? new Date();
  const minNoticeMs = Math.max(0, input.calendar.minNoticeMinutes ?? 0) * 60_000;
  const horizonDays = Math.max(1, input.calendar.bookingHorizonDays ?? 60);
  const bufferBeforeMs = Math.max(0, input.calendar.bufferBeforeMinutes ?? 0) * 60_000;
  const bufferAfterMs = Math.max(0, input.calendar.bufferAfterMinutes ?? 0) * 60_000;
  const incrementMs = Math.max(5, input.calendar.slotIncrementMinutes || 30) * 60_000;
  const dailyCap = input.calendar.dailyCap ?? null;
  const capacity = Math.max(1, input.calendar.capacity ?? 1);
  const rrMode: RoundRobinMode = input.calendar.roundRobinMode ?? 'equal';

  let durationMinutes = Math.max(5, input.calendar.durationMinutes || 30);
  let priceCents = 0;
  if (input.calendar.calendarType === 'service_menu' && input.serviceId && input.calendar.serviceMenu) {
    const svc = input.calendar.serviceMenu.find((s) => s.id === input.serviceId);
    if (svc) {
      durationMinutes = Math.max(5, svc.durationMinutes);
      priceCents = Math.max(0, svc.priceCents);
    }
  }
  const durationMs = durationMinutes * 60_000;

  const hosts: CalendarHostInput[] =
    input.hosts.length > 0 ? input.hosts : [{ userId: '__calendar__', displayName: 'Host' }];
  const overrides = input.overrides ?? [];
  const confirmedBookings = (input.existingBookings ?? []).filter(
    (b) => !b.status || b.status === 'confirmed'
  );
  const externalBusy = input.externalBusy ?? [];

  const todayInCal = (() => {
    const p = getZonedParts(now, calTz);
    return formatDateKey(p.year, p.month, p.day);
  })();

  const calendarDatesToEval =
    input.matchVisitorDate && visitorTz !== calTz
      ? [
          addDaysToDateKey(input.targetDate, -1),
          input.targetDate,
          addDaysToDateKey(input.targetDate, 1),
        ]
      : [input.targetDate];

  const earliestAllowedMs = now.getTime() + minNoticeMs;

  // Build local-date booking counts per host and for whole calendar (for dailyCap & max_availability RR)
  const dayCountsByDateHost = new Map<string, Map<string, number>>();
  const dayCountsByDateTotal = new Map<string, number>();

  for (const b of confirmedBookings) {
    const bStart = new Date(toMs(b.startsAt));
    const p = getZonedParts(bStart, calTz);
    const dKey = formatDateKey(p.year, p.month, p.day);
    dayCountsByDateTotal.set(dKey, (dayCountsByDateTotal.get(dKey) ?? 0) + 1);
    const hId = b.hostUserId ?? '__calendar__';
    if (!dayCountsByDateHost.has(dKey)) dayCountsByDateHost.set(dKey, new Map());
    const hMap = dayCountsByDateHost.get(dKey)!;
    hMap.set(hId, (hMap.get(hId) ?? 0) + 1);
  }

  const slotMap = new Map<number, AvailableSlot>();

  for (const calDate of calendarDatesToEval) {
    const daysAhead = dateDiffDays(todayInCal, calDate);
    if (daysAhead < 0 || daysAhead > horizonDays) continue;

    const hostBookingCounts = dayCountsByDateHost.get(calDate) ?? new Map<string, number>();
    const totalBookingsForCalDate = dayCountsByDateTotal.get(calDate) ?? 0;

    if (input.calendar.calendarType === 'class_group' && dailyCap !== null && totalBookingsForCalDate >= dailyCap) {
      continue;
    }

    // Collect candidate UTC start instants from each host's windows on this date
    const hostWindows = new Map<string, Array<{ startMs: number; endMs: number }>>();
    for (const host of hosts) {
      const realHostId = host.userId === '__calendar__' ? null : host.userId;
      const rawWins = getHostWindowsForDate(calDate, realHostId, input.rules, overrides);
      const utcWins = rawWins
        .map((w) => ({
          startMs: resolveWindowBoundUtc(calDate, w.startTime, calTz, 'start').getTime(),
          endMs: resolveWindowBoundUtc(calDate, w.endTime, calTz, 'end').getTime(),
        }))
        .filter((w) => w.endMs - w.startMs >= durationMs);
      hostWindows.set(host.userId, utcWins);
    }

    const candidateStartsMs = new Set<number>();
    for (const wins of hostWindows.values()) {
      for (const w of wins) {
        for (let t = w.startMs; t + durationMs <= w.endMs; t += incrementMs) {
          if (t < earliestAllowedMs) continue;
          // Ensure candidate slot truly starts on calDate in calendar timezone
          const sp = getZonedParts(new Date(t), calTz);
          const sDate = formatDateKey(sp.year, sp.month, sp.day);
          if (sDate !== calDate) continue;
          candidateStartsMs.add(t);
        }
      }
    }

    const sortedStarts = Array.from(candidateStartsMs).sort((a, b) => a - b);
    for (const startMs of sortedStarts) {
      const endMs = startMs + durationMs;
      const calParts = getZonedParts(new Date(startMs), calTz);
      const calLocalTime = formatTimeHHMM(calParts.hour, calParts.minute);
      const visParts = getZonedParts(new Date(startMs), visitorTz);
      const visitorDate = formatDateKey(visParts.year, visParts.month, visParts.day);
      if (input.matchVisitorDate && visitorTz !== calTz && visitorDate !== input.targetDate) {
        continue;
      }

      if (input.calendar.calendarType === 'class_group') {
        // Class/Group allows multiple bookings on the exact same slot up to capacity
        const hostId = hosts[0].userId;
        const wins = hostWindows.get(hostId) ?? [];
        const fitsWindow = wins.some((w) => startMs >= w.startMs && endMs <= w.endMs);
        if (!fitsWindow) continue;

        // External busy blocks still block the instructor completely
        const realHostId = hostId === '__calendar__' ? null : hostId;
        const blockedExternally = externalBusy.some((eb) => {
          if (eb.hostUserId && realHostId && eb.hostUserId !== realHostId) return false;
          return overlapsWithBuffers(startMs, endMs, toMs(eb.startsAt), toMs(eb.endsAt), bufferBeforeMs, bufferAfterMs);
        });
        if (blockedExternally) continue;

        // Count overlapping bookings for this calendar class slot
        const matchingSeats = confirmedBookings.filter((b) => {
          if (input.calendar.id && b.calendarId && b.calendarId !== input.calendar.id) return false;
          const bStart = toMs(b.startsAt);
          const bEnd = toMs(b.endsAt);
          return startMs < bEnd && endMs > bStart;
        }).length;

        const seatsRemaining = capacity - matchingSeats;
        if (seatsRemaining <= 0) continue;

        const occurrences = resolveLocalWallTimesToUtc(calDate, calLocalTime, calTz);
        const ambiguousOccurrence: 'first' | 'second' | null =
          occurrences.length > 1
            ? occurrences[0].getTime() === startMs
              ? 'first'
              : 'second'
            : null;

        slotMap.set(startMs, {
          startsAt: new Date(startMs).toISOString(),
          endsAt: new Date(endMs).toISOString(),
          calendarDate: calDate,
          calendarLocalTime: calLocalTime,
          calendarTimezone: calTz,
          visitorDate,
          visitorLocalTime: formatTimeHHMM(visParts.hour, visParts.minute),
          visitorTimezone: visitorTz,
          offsetMinutesCalendar: getOffsetMinutesAt(new Date(startMs), calTz),
          ambiguousOccurrence,
          availableHostIds: realHostId ? [realHostId] : [],
          recommendedHostId: realHostId,
          seatsRemaining,
          durationMinutes,
          priceCents,
        });
        continue;
      }

      // Check availability per host for personal / round_robin / collective / service_menu
      const freeHostIds: string[] = [];
      for (const host of hosts) {
        const wins = hostWindows.get(host.userId) ?? [];
        if (!wins.some((w) => startMs >= w.startMs && endMs <= w.endMs)) continue;

        if (dailyCap !== null) {
          const cnt =
            host.userId === '__calendar__'
              ? totalBookingsForCalDate
              : hostBookingCounts.get(host.userId) ?? 0;
          if (cnt >= dailyCap) continue;
        }

        const realHostId = host.userId === '__calendar__' ? null : host.userId;

        const blockedByBooking = confirmedBookings.some((b) => {
          if (b.enforceExclusive === false && b.calendarId !== input.calendar.id) {
            return false;
          }
          if (realHostId && b.hostUserId && b.hostUserId !== realHostId) return false;
          return overlapsWithBuffers(startMs, endMs, toMs(b.startsAt), toMs(b.endsAt), bufferBeforeMs, bufferAfterMs);
        });
        if (blockedByBooking) continue;

        const blockedExternally = externalBusy.some((eb) => {
          if (eb.hostUserId && realHostId && eb.hostUserId !== realHostId) return false;
          return overlapsWithBuffers(startMs, endMs, toMs(eb.startsAt), toMs(eb.endsAt), bufferBeforeMs, bufferAfterMs);
        });
        if (blockedExternally) continue;

        freeHostIds.push(host.userId);
      }

      if (input.calendar.calendarType === 'collective') {
        if (freeHostIds.length !== hosts.length) continue;
      } else {
        if (freeHostIds.length === 0) continue;
      }

      const realFreeIds = freeHostIds.filter((id) => id !== '__calendar__');
      const recommendedHostId =
        input.calendar.calendarType === 'round_robin'
          ? pickRoundRobinHost(hosts, realFreeIds, rrMode, hostBookingCounts)
          : realFreeIds[0] ?? null;

      const occurrences = resolveLocalWallTimesToUtc(calDate, calLocalTime, calTz);
      const ambiguousOccurrence: 'first' | 'second' | null =
        occurrences.length > 1
          ? occurrences[0].getTime() === startMs
            ? 'first'
            : 'second'
          : null;

      slotMap.set(startMs, {
        startsAt: new Date(startMs).toISOString(),
        endsAt: new Date(endMs).toISOString(),
        calendarDate: calDate,
        calendarLocalTime: calLocalTime,
        calendarTimezone: calTz,
        visitorDate,
        visitorLocalTime: formatTimeHHMM(visParts.hour, visParts.minute),
        visitorTimezone: visitorTz,
        offsetMinutesCalendar: getOffsetMinutesAt(new Date(startMs), calTz),
        ambiguousOccurrence,
        availableHostIds: realFreeIds,
        recommendedHostId,
        seatsRemaining: 1,
        durationMinutes,
        priceCents,
      });
    }
  }

  return Array.from(slotMap.entries())
    .sort((a, b) => a[0] - b[0])
    .map(([, slot]) => slot);
}
