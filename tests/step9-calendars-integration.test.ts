import 'dotenv/config';
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import { closeDb, getSystemDb, withTenantDb } from '../server/src/db/index.js';
import {
  activities,
  agencies,
  availabilityRules,
  bookings,
  calendarConnections,
  calendarHosts,
  calendars,
  dateOverrides,
  users,
  workspaceMemberships,
  workspaces,
} from '../server/src/db/schema.js';
import { hashPassword } from '../server/src/crypto.js';
import { createApp } from '../server/src/app.js';
import { setCalendarSyncAdapterForTests } from '../server/src/calendars/sync-adapters.js';
import { closeRedis, getRedis } from '../server/src/redis.js';
import { closeQueue } from '../server/src/queue.js';

const HAS_DB = Boolean(process.env.DATABASE_URL && process.env.REDIS_URL);

test(
  'Step 9 Calendars: RLS (6 tables), concurrent double-booking GiST race (1 ok, 1 409), class capacity, OAuth2 encrypted sync & Contact 360 timeline',
  { skip: !HAS_DB ? 'DATABASE_URL or REDIS_URL not configured' : false },
  async () => {
    const sysDb = getSystemDb();
    const runTag = crypto.randomBytes(4).toString('hex');
    const createdStateKeys: string[] = [];

    let agencyAId = '';
    let agencyBId = '';
    let userAId = '';
    let userBId = '';
    let server: ReturnType<ReturnType<typeof createApp>['listen']> | null = null;

    // Pick a deterministic Wednesday well in the future (2027-01-13)
    const testDate = '2027-01-13';
    const busyStartIso = `${testDate}T15:00:00.000Z`; // 10:00 EST
    const busyEndIso = `${testDate}T15:30:00.000Z`; // 10:30 EST

    const fakeGoogleRawToken = `ya29_secret_test_${runTag}`;
    const fakeGoogleRefresh = `1//refresh_test_${runTag}`;
    let deletedExternalEventId = '';

    setCalendarSyncAdapterForTests('google', {
      provider: 'google',
      getAuthorizeUrl: ({ state, redirectUri }) =>
        `https://accounts.google.test/o/oauth2/auth?state=${encodeURIComponent(state)}&redirect_uri=${encodeURIComponent(redirectUri)}`,
      exchangeCode: async () => ({
        accessToken: fakeGoogleRawToken,
        refreshToken: fakeGoogleRefresh,
        expiresAt: new Date(Date.now() + 3600_000),
        accountEmail: `host-a-${runTag}@gmail.test`,
      }),
      refreshAccessToken: async () => ({
        accessToken: fakeGoogleRawToken,
        expiresAt: new Date(Date.now() + 3600_000),
      }),
      getBusyBlocks: async () => [
        { startsAt: new Date(busyStartIso), endsAt: new Date(busyEndIso) },
      ],
      createEvent: async () => ({
        externalEventId: `gev_${runTag}`,
        conferenceUrl: `https://meet.google.com/abc-${runTag.slice(0, 4)}-xyz`,
      }),
      deleteEvent: async ({ externalEventId }) => {
        deletedExternalEventId = externalEventId;
      },
      renewWatchChannel: async () => ({
        webhookChannelId: `chan_${runTag}`,
        webhookExpiresAt: new Date(Date.now() + 7 * 86_400_000),
      }),
    });

    try {
      const [agA] = await sysDb.insert(agencies).values({ name: `S9 Ag A ${runTag}`, slug: `s9-ag-a-${runTag}` }).returning();
      const [agB] = await sysDb.insert(agencies).values({ name: `S9 Ag B ${runTag}`, slug: `s9-ag-b-${runTag}` }).returning();
      agencyAId = agA.id;
      agencyBId = agB.id;
      const [wsA] = await sysDb.insert(workspaces).values({ agencyId: agA.id, name: 'S9 WS A', slug: `s9-ws-a-${runTag}` }).returning();
      const [wsB] = await sysDb.insert(workspaces).values({ agencyId: agB.id, name: 'S9 WS B', slug: `s9-ws-b-${runTag}` }).returning();
      const pw = `Step9Test_${runTag}!`;
      const [uA] = await sysDb.insert(users).values({ email: `s9-a-${runTag}@example.test`, passwordHash: hashPassword(pw), fullName: 'Host A' }).returning();
      const [uB] = await sysDb.insert(users).values({ email: `s9-b-${runTag}@example.test`, passwordHash: hashPassword(pw), fullName: 'Host B' }).returning();
      userAId = uA.id;
      userBId = uB.id;
      await sysDb.insert(workspaceMemberships).values([
        { workspaceId: wsA.id, userId: uA.id, role: 'owner' },
        { workspaceId: wsB.id, userId: uB.id, role: 'owner' },
      ]);

      const app = createApp();
      server = app.listen(0, '127.0.0.1');
      await new Promise<void>((r) => server!.once('listening', r));
      const addr = server.address() as { port: number };
      const base = `http://127.0.0.1:${addr.port}`;

      const loginA = await fetch(`${base}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: uA.email, password: pw }),
      });
      assert.equal(loginA.status, 200);
      const cookieA = loginA.headers.get('set-cookie')!.split(';')[0];

      // 1. Public widget asset serves with cross-origin CORP header
      const widgetRes = await fetch(`${base}/book-widget.js`);
      assert.equal(widgetRes.status, 200);
      assert.equal(widgetRes.headers.get('cross-origin-resource-policy'), 'cross-origin');

      // 2. Connect Google Calendar via OAuth2 + Redis state + AES-256-GCM encryption
      const authRes = await fetch(`${base}/api/calendar-connections/google/authorize`, {
        method: 'POST',
        headers: { Cookie: cookieA },
      });
      assert.equal(authRes.status, 200);
      const authData = (await authRes.json()) as { authorizeUrl: string; state: string };
      createdStateKeys.push(`lp:cal_oauth:${authData.state}`);

      const cbRes = await fetch(
        `${base}/api/calendar/oauth/google/callback?code=fake_code&state=${encodeURIComponent(authData.state)}&format=json`
      );
      assert.equal(cbRes.status, 200);

      // Verify raw token is encrypted at rest and never exposed via admin API
      const [rawConnRow] = await withTenantDb({ userId: uA.id, workspaceId: wsA.id }, (tx) =>
        tx.select().from(calendarConnections).where(eq(calendarConnections.workspaceId, wsA.id))
      );
      assert.ok(rawConnRow?.accessTokenEncrypted);
      assert.ok(!rawConnRow.accessTokenEncrypted!.includes(fakeGoogleRawToken));

      const connsApi = await fetch(`${base}/api/calendar-connections`, { headers: { Cookie: cookieA } });
      const connsJson = (await connsApi.json()) as { connections: Array<Record<string, unknown>> };
      assert.equal(connsJson.connections.length, 1);
      assert.equal(connsJson.connections[0].accessTokenEncrypted, undefined);

      // Renew watch channel
      const renewRes = await fetch(`${base}/api/calendar-connections/${rawConnRow.id}/renew`, {
        method: 'POST',
        headers: { Cookie: cookieA },
      });
      assert.equal(renewRes.status, 200);
      const renewJson = (await renewRes.json()) as { connection: { webhookChannelId: string } };
      assert.equal(renewJson.connection.webhookChannelId, `chan_${runTag}`);

      // 3. Create Personal 1:1 Calendar (with Google Meet)
      const createCalRes = await fetch(`${base}/api/calendars`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookieA },
        body: JSON.stringify({
          name: `Discovery ${runTag}`,
          calendarType: 'personal',
          timezone: 'America/New_York',
          durationMinutes: 30,
          slotIncrementMinutes: 30,
          minNoticeMinutes: 0,
          bookingHorizonDays: 120,
          autoConference: 'google_meet',
        }),
      });
      assert.equal(createCalRes.status, 201);
      const { calendar: cal } = (await createCalRes.json()) as { calendar: { id: string; slug: string } };

      // Add a date override on another day so all 6 Step 9 tables have rows for RLS testing
      await withTenantDb({ userId: uA.id, workspaceId: wsA.id }, (tx) =>
        tx.insert(dateOverrides).values({
          workspaceId: wsA.id,
          calendarId: cal.id,
          overrideDate: '2027-01-20',
          isUnavailable: true,
          reason: 'Team Offsite',
        })
      );

      // Public hosted booking page HTML renders cleanly
      const bookHtmlRes = await fetch(`${base}/book/${encodeURIComponent(cal.slug)}`);
      assert.equal(bookHtmlRes.status, 200);
      assert.ok((await bookHtmlRes.text()).includes(`Discovery ${runTag}`));

      // 4. Verify external Google busy block (10:00 EST / 15:00Z) is EXCLUDED from /slots
      const slotsRes = await fetch(
        `${base}/api/public/calendars/${encodeURIComponent(cal.slug)}/slots?date=${testDate}&tz=America/New_York`
      );
      assert.equal(slotsRes.status, 200);
      const slotsJson = (await slotsRes.json()) as { slots: Array<{ startsAt: string; calendarLocalTime: string }> };
      assert.ok(!slotsJson.slots.some((s) => s.startsAt === busyStartIso));
      const raceSlot = slotsJson.slots.find((s) => s.calendarLocalTime === '11:00');
      assert.ok(raceSlot, '11:00 EST slot should be free');

      // 5. CONCURRENT DOUBLE-BOOKING RACE TEST (1 must succeed 201, 1 must conflict 409 via Postgres GiST / lock!)
      const racePayload = (n: number) =>
        fetch(`${base}/api/public/calendars/${encodeURIComponent(cal.slug)}/book`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            startsAt: raceSlot.startsAt,
            visitorTimezone: 'America/New_York',
            visitorName: `Racer ${n}`,
            visitorEmail: `racer${n}-${runTag}@example.test`,
          }),
        });

      const [r1, r2] = await Promise.all([racePayload(1), racePayload(2)]);
      const statuses = [r1.status, r2.status].sort();
      assert.deepEqual(statuses, [201, 409], `Expected [201, 409] from race, got ${statuses.join(', ')}`);

      const winnerRes = r1.status === 201 ? r1 : r2;
      const winnerJson = (await winnerRes.json()) as {
        booking: { id: string; contactId: string; conferenceUrl: string | null };
        manageToken: string;
        manageUrl: string;
      };
      assert.ok(winnerJson.booking.conferenceUrl?.startsWith('https://meet.google.com/'));

      // 6. Strict RLS Isolation across ALL 6 Step 9 tables (Workspace B sees ZERO rows from Workspace A)
      await withTenantDb({ userId: uB.id, workspaceId: wsB.id }, async (tx) => {
        assert.equal((await tx.select().from(calendars)).length, 0);
        assert.equal((await tx.select().from(calendarHosts)).length, 0);
        assert.equal((await tx.select().from(availabilityRules)).length, 0);
        assert.equal((await tx.select().from(dateOverrides)).length, 0);
        assert.equal((await tx.select().from(calendarConnections)).length, 0);
        assert.equal((await tx.select().from(bookings)).length, 0);
      });

      // 7. Tokenized reschedule, no_show status & cancel + Contact 360° timeline events
      const manageGet = await fetch(`${base}/api/public/bookings/manage/${winnerJson.manageToken}`);
      assert.equal(manageGet.status, 200);
      const managePage = await fetch(`${base}/book/manage/${winnerJson.manageToken}`);
      assert.equal(managePage.status, 200);

      const newSlot = slotsJson.slots.find((s) => s.calendarLocalTime === '14:00');
      assert.ok(newSlot);
      const reschedRes = await fetch(
        `${base}/api/public/bookings/manage/${winnerJson.manageToken}/reschedule`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ startsAt: newSlot.startsAt }),
        }
      );
      assert.equal(reschedRes.status, 200);

      const noShowRes = await fetch(`${base}/api/bookings/${winnerJson.booking.id}/status`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookieA },
        body: JSON.stringify({ status: 'no_show', reason: 'Did not join call' }),
      });
      assert.equal(noShowRes.status, 200);

      const cancelRes = await fetch(
        `${base}/api/public/bookings/manage/${winnerJson.manageToken}/cancel`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ reason: 'Rescheduling next week' }),
        }
      );
      assert.equal(cancelRes.status, 200);
      assert.equal(deletedExternalEventId, `gev_${runTag}`);

      const timeline = await withTenantDb({ userId: uA.id, workspaceId: wsA.id }, (tx) =>
        tx.select().from(activities).where(eq(activities.contactId, winnerJson.booking.contactId))
      );
      assert.ok(timeline.some((a) => a.activityType === 'call_booked'));
      assert.ok(timeline.some((a) => a.summary.includes('rescheduled')));
      assert.ok(timeline.some((a) => a.summary.includes('no_show')));
      assert.ok(timeline.some((a) => a.summary.includes('cancelled')));

      // 8. Class/Group capacity race (capacity = 2, 3 simultaneous bookings -> [201, 201, 409])
      const classCalRes = await fetch(`${base}/api/calendars`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookieA },
        body: JSON.stringify({
          name: `Webinar ${runTag}`,
          calendarType: 'class_group',
          timezone: 'America/New_York',
          durationMinutes: 60,
          slotIncrementMinutes: 60,
          capacity: 2,
          minNoticeMinutes: 0,
          bookingHorizonDays: 120,
        }),
      });
      assert.equal(classCalRes.status, 201);
      const { calendar: classCal } = (await classCalRes.json()) as { calendar: { slug: string } };
      const classStart = `${testDate}T18:00:00.000Z`;
      const [c1, c2, c3] = await Promise.all(
        [1, 2, 3].map((n) =>
          fetch(`${base}/api/public/calendars/${encodeURIComponent(classCal.slug)}/book`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              startsAt: classStart,
              visitorTimezone: 'America/New_York',
              visitorName: `Seat ${n}`,
              visitorEmail: `seat${n}-${runTag}@example.test`,
            }),
          })
        )
      );
      const classStatuses = [c1.status, c2.status, c3.status].sort();
      assert.deepEqual(classStatuses, [201, 201, 409], `Expected [201, 201, 409], got ${classStatuses.join(', ')}`);
    } finally {
      setCalendarSyncAdapterForTests('google', null);
      if (server) {
        server.closeAllConnections?.();
        server.close();
      }
      for (const k of createdStateKeys) {
        await getRedis().del(k).catch(() => undefined);
      }
      await sysDb
        .transaction(async (tx) => {
          await tx.execute(sql`ALTER TABLE lp_v2.activities DISABLE TRIGGER activities_immutable_trg`);
          if (agencyAId) await tx.delete(agencies).where(eq(agencies.id, agencyAId));
          if (agencyBId) await tx.delete(agencies).where(eq(agencies.id, agencyBId));
          if (userAId) await tx.delete(users).where(eq(users.id, userAId));
          if (userBId) await tx.delete(users).where(eq(users.id, userBId));
          await tx.execute(sql`ALTER TABLE lp_v2.activities ENABLE TRIGGER activities_immutable_trg`);
        })
        .catch(() => undefined);
      await Promise.all([closeQueue(), closeRedis(), closeDb()]);
    }
  }
);
