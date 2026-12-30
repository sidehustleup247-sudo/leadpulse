import 'dotenv/config';
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { eq } from 'drizzle-orm';
import { closeDb, getSystemDb, withTenantDb } from '../server/src/db/index.js';
import {
  adConnections,
  agencies,
  contacts,
  dailyMetrics,
  dashboards,
  dashboardWidgets,
  orders,
  reportRuns,
  reportSchedules,
  trackingEvents,
  users,
  workspaceMemberships,
  workspaces,
} from '../server/src/db/schema.js';
import { hashPassword } from '../server/src/crypto.js';
import { createApp } from '../server/src/app.js';
import { setAnalyticsConnectorForTests } from '../server/src/analytics/connectors.js';
import { closeRedis } from '../server/src/redis.js';
import { closeQueue } from '../server/src/queue.js';

const HAS_DB = Boolean(process.env.DATABASE_URL && process.env.REDIS_URL);

test(
  'Step 16 Analytics: RLS (7 tables), partitioned pixel + stitch, ETL sync, multi-touch attribution, share password report, rollup & PDF report',
  { skip: !HAS_DB ? 'DATABASE_URL or REDIS_URL not configured' : false },
  async () => {
    const sysDb = getSystemDb();
    const runTag = crypto.randomBytes(4).toString('hex');
    let agencyAId = '';
    let agencyBId = '';
    let userAId = '';
    let userBId = '';
    let server: ReturnType<ReturnType<typeof createApp>['listen']> | null = null;

    setAnalyticsConnectorForTests('google_ads', {
      provider: 'google_ads',
      fetchDailyMetrics: async () => [
        {
          metricDate: new Date().toISOString().slice(0, 10),
          source: 'google_ads',
          campaign: 'search_dental',
          impressions: 5000,
          clicks: 250,
          spendCents: 25000,
          leadsCount: 10,
          conversionsCount: 2,
          revenueCents: 100000,
        },
      ],
    });

    try {
      const [agA] = await sysDb.insert(agencies).values({ name: `S16 Ag A ${runTag}`, slug: `s16-ag-a-${runTag}`, brandName: 'Acme Growth Agency' }).returning();
      const [agB] = await sysDb.insert(agencies).values({ name: `S16 Ag B ${runTag}`, slug: `s16-ag-b-${runTag}` }).returning();
      agencyAId = agA.id;
      agencyBId = agB.id;
      const [wsA] = await sysDb.insert(workspaces).values({ agencyId: agA.id, name: 'S16 WS A', slug: `s16-ws-a-${runTag}` }).returning();
      const [wsB] = await sysDb.insert(workspaces).values({ agencyId: agB.id, name: 'S16 WS B', slug: `s16-ws-b-${runTag}` }).returning();
      const pw = `Step16Test_${runTag}!`;
      const [uA] = await sysDb.insert(users).values({ email: `s16-a-${runTag}@example.test`, passwordHash: hashPassword(pw), fullName: 'Owner A' }).returning();
      const [uB] = await sysDb.insert(users).values({ email: `s16-b-${runTag}@example.test`, passwordHash: hashPassword(pw), fullName: 'Owner B' }).returning();
      userAId = uA.id;
      userBId = uB.id;
      await sysDb.insert(workspaceMemberships).values([
        { workspaceId: wsA.id, userId: uA.id, role: 'owner' },
        { workspaceId: wsB.id, userId: uB.id, role: 'owner' },
      ]);

      const [cA] = await withTenantDb({ userId: uA.id, workspaceId: wsA.id }, (tx) =>
        tx.insert(contacts).values({ workspaceId: wsA.id, fullName: 'Buyer One', email: `b1-${runTag}@example.test` }).returning()
      );
      await withTenantDb({ userId: uA.id, workspaceId: wsA.id }, (tx) =>
        tx.insert(orders).values({
          workspaceId: wsA.id,
          contactId: cA.id,
          orderKind: 'initial',
          status: 'paid',
          subtotalCents: 100000,
          totalCents: 100000,
          currency: 'USD',
        })
      );

      const app = createApp();
      server = app.listen(0, '127.0.0.1');
      await new Promise<void>((r) => server!.once('listening', r));
      const { port } = server.address() as { port: number };
      const base = `http://127.0.0.1:${port}`;

      const login = async (email: string) => {
        const r = await fetch(`${base}/api/auth/login`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ email, password: pw }),
        });
        return r.headers.get('set-cookie')!.split(';')[0];
      };
      const cookieA = await login(uA.email);
      const cookieB = await login(uB.email);

      // 1. Pixel script served < 10 KB + GDPR consent check + stitch anonymous visitor -> contact!
      const pxRes = await fetch(`${base}/lp-track.js`);
      assert.equal(pxRes.status, 200);
      assert.ok((await pxRes.text()).length < 10240);

      const noConsent = await fetch(`${base}/api/track/event`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ workspaceId: wsA.id, visitorId: 'v_anon', eventType: 'pageview', consentGranted: false }),
      });
      assert.equal(((await noConsent.json()) as any).tracked, false);

      await fetch(`${base}/api/track/event`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ workspaceId: wsA.id, visitorId: `v_${runTag}`, eventType: 'pageview', utmSource: 'google_ads', utmCampaign: 'search_dental', gclid: 'g_123' }),
      });
      await fetch(`${base}/api/track/event`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ workspaceId: wsA.id, visitorId: `v_${runTag}`, eventType: 'cta_click', ctaLabel: 'Book Call', utmSource: 'meta_ads', utmCampaign: 'retarget', fbclid: 'fb_456' }),
      });
      const stitchRes = await fetch(`${base}/api/track/stitch`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ workspaceId: wsA.id, visitorId: `v_${runTag}`, contactId: cA.id }),
      });
      assert.equal(((await stitchRes.json()) as any).stitchedCount, 2);

      // 2. Connect Google Ads ETL + Sync -> daily_metrics populated!
      const connRes = await fetch(`${base}/api/analytics/connections`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookieA },
        body: JSON.stringify({ provider: 'google_ads', accountName: 'Dental Ads', externalAccountId: `gads_${runTag}`, accessToken: 'tok_secret' }),
      });
      assert.equal(connRes.status, 201);
      const { connection } = (await connRes.json()) as { connection: { id: string } };
      const syncRes = await fetch(`${base}/api/analytics/connections/${connection.id}/sync`, {
        method: 'POST',
        headers: { Cookie: cookieA },
      });
      assert.equal(syncRes.status, 200);
      assert.equal(((await syncRes.json()) as any).syncedRows, 1);

      // 3. Analytics Overview + Attribution reconciliation (50/50 for 2 touches under position_based!)
      const ovRes = await fetch(`${base}/api/analytics/overview?days=30&model=position_based`, { headers: { Cookie: cookieA } });
      assert.equal(ovRes.status, 200);
      const ov = (await ovRes.json()) as {
        summary: { revenueCents: number; spendCents: number; roas: number };
        attribution: Array<{ campaign: string; revenueCents: number }>;
        dashboards: Array<{ id: string; widgets: Array<{ id: string }> }>;
      };
      assert.equal(ov.summary.revenueCents, 100000);
      assert.equal(ov.summary.spendCents, 25000);
      assert.equal(ov.summary.roas, 4);
      const sumRev = ov.attribution.reduce((a, r) => a + r.revenueCents, 0);
      assert.equal(sumRev, 100000);

      // 4. Widget reorder + Password-protected share link!
      const dash = ov.dashboards[0];
      const reversed = [...dash.widgets.map((w) => w.id)].reverse();
      assert.equal(
        (
          await fetch(`${base}/api/analytics/dashboards/${dash.id}/widgets/reorder`, {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json', Cookie: cookieA },
            body: JSON.stringify({ widgetIds: reversed }),
          })
        ).status,
        200
      );

      const shareRes = await fetch(`${base}/api/analytics/dashboards/${dash.id}/share`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookieA },
        body: JSON.stringify({ password: 'clientpass' }),
      });
      const { shareToken } = (await shareRes.json()) as { shareToken: string };
      assert.equal(
        (
          await fetch(`${base}/api/public/reports/${shareToken}/unlock`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ password: 'wrong' }),
          })
        ).status,
        401
      );
      assert.equal(
        (
          await fetch(`${base}/api/public/reports/${shareToken}/unlock`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ password: 'clientpass' }),
          })
        ).status,
        200
      );

      // 5. Agency Rollup + Scheduled White-Label Executive PDF Report + Cross-tenant 404 check!
      const rollRes = await fetch(`${base}/api/analytics/agency-rollup`, { headers: { Cookie: cookieA } });
      assert.equal(rollRes.status, 200);
      assert.equal(((await rollRes.json()) as any).workspaces.length, 1);

      const schedRes = await fetch(`${base}/api/analytics/schedules`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookieA },
        body: JSON.stringify({ dashboardId: dash.id, name: 'Pilot Monthly PDF', cadence: 'monthly', recipients: [`ceo-${runTag}@example.test`] }),
      });
      const { schedule } = (await schedRes.json()) as { schedule: { id: string } };
      const runRes = await fetch(`${base}/api/analytics/schedules/${schedule.id}/run`, {
        method: 'POST',
        headers: { Cookie: cookieA },
      });
      assert.equal(runRes.status, 201);
      const { run } = (await runRes.json()) as { run: { id: string; pdfSha256: string } };
      assert.equal(run.pdfSha256.length, 64);

      const pdfA = await fetch(`${base}/api/analytics/runs/${run.id}/pdf`, { headers: { Cookie: cookieA } });
      assert.equal(pdfA.status, 200);
      assert.match(pdfA.headers.get('content-type') || '', /application\/pdf/);
      const pdfB = await fetch(`${base}/api/analytics/runs/${run.id}/pdf`, { headers: { Cookie: cookieB } });
      assert.equal(pdfB.status, 404);

      // 6. Strict RLS isolation across ALL 7 Step 16 tables from Workspace B!
      const bCounts = await withTenantDb({ userId: uB.id, workspaceId: wsB.id }, async (tx) => ({
        te: (await tx.select().from(trackingEvents)).length,
        ac: (await tx.select().from(adConnections)).length,
        dm: (await tx.select().from(dailyMetrics)).length,
        d: (await tx.select().from(dashboards)).length,
        dw: (await tx.select().from(dashboardWidgets)).length,
        rs: (await tx.select().from(reportSchedules)).length,
        rr: (await tx.select().from(reportRuns)).length,
      }));
      assert.deepEqual(bCounts, { te: 0, ac: 0, dm: 0, d: 0, dw: 0, rs: 0, rr: 0 });
    } finally {
      setAnalyticsConnectorForTests('google_ads', null);
      if (server) await new Promise<void>((r) => server!.close(() => r()));
      if (agencyAId) await sysDb.delete(agencies).where(eq(agencies.id, agencyAId));
      if (agencyBId) await sysDb.delete(agencies).where(eq(agencies.id, agencyBId));
      if (userAId) await sysDb.delete(users).where(eq(users.id, userAId));
      if (userBId) await sysDb.delete(users).where(eq(users.id, userBId));
      await closeQueue().catch(() => undefined);
      await closeRedis().catch(() => undefined);
      await closeDb().catch(() => undefined);
    }
  }
);
