import 'dotenv/config';
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import { closeDb, getSystemDb, withTenantDb } from '../server/src/db/index.js';
import {
  agencies,
  reviewConnections,
  reviewReplyTemplates,
  reviewRequests,
  reviews,
  reviewWidgets,
  users,
  workspaceMemberships,
  workspaces,
} from '../server/src/db/schema.js';
import { hashPassword } from '../server/src/crypto.js';
import { createApp } from '../server/src/app.js';
import { setReviewProviderAdapterForTests } from '../server/src/reviews/providers.js';
import { closeRedis } from '../server/src/redis.js';
import { closeQueue } from '../server/src/queue.js';

const HAS_DB = Boolean(process.env.DATABASE_URL && process.env.REDIS_URL);

test(
  'Step 12 Reputation: RLS (5 tables), GBP sync + 5★ auto-reply, negative alert, human reply, non-gated /r/:token, QR SVG & review widget',
  { skip: !HAS_DB ? 'DATABASE_URL or REDIS_URL not configured' : false },
  async () => {
    const sysDb = getSystemDb();
    const runTag = crypto.randomBytes(4).toString('hex');
    let agencyAId = '';
    let agencyBId = '';
    let userAId = '';
    let userBId = '';
    let server: ReturnType<ReturnType<typeof createApp>['listen']> | null = null;
    const postedReplies: Array<{ externalReviewId: string; replyText: string }> = [];

    setReviewProviderAdapterForTests('google', {
      platform: 'google',
      fetchReviews: async () => [
        {
          externalReviewId: `rev_5_${runTag}`,
          reviewerName: 'Maya Five',
          rating: 5,
          comment: 'Best dental team ever!',
          reviewDate: new Date(),
        },
        {
          externalReviewId: `rev_2_${runTag}`,
          reviewerName: 'Sam Two',
          rating: 2,
          comment: 'Long wait time at reception.',
          reviewDate: new Date(),
        },
      ],
      postReply: async ({ externalReviewId, replyText }) => {
        postedReplies.push({ externalReviewId, replyText });
        return { ok: true };
      },
    });

    try {
      const [agA] = await sysDb.insert(agencies).values({ name: `S12 Ag A ${runTag}`, slug: `s12-ag-a-${runTag}` }).returning();
      const [agB] = await sysDb.insert(agencies).values({ name: `S12 Ag B ${runTag}`, slug: `s12-ag-b-${runTag}` }).returning();
      agencyAId = agA.id;
      agencyBId = agB.id;
      const [wsA] = await sysDb.insert(workspaces).values({ agencyId: agA.id, name: 'S12 WS A', slug: `s12-ws-a-${runTag}` }).returning();
      const [wsB] = await sysDb.insert(workspaces).values({ agencyId: agB.id, name: 'S12 WS B', slug: `s12-ws-b-${runTag}` }).returning();
      const pw = `Step12Test_${runTag}!`;
      const [uA] = await sysDb.insert(users).values({ email: `s12-a-${runTag}@example.test`, passwordHash: hashPassword(pw), fullName: 'S12 A' }).returning();
      const [uB] = await sysDb.insert(users).values({ email: `s12-b-${runTag}@example.test`, passwordHash: hashPassword(pw), fullName: 'S12 B' }).returning();
      userAId = uA.id;
      userBId = uB.id;
      await sysDb.insert(workspaceMemberships).values([
        { workspaceId: wsA.id, userId: uA.id, role: 'owner' },
        { workspaceId: wsB.id, userId: uB.id, role: 'owner' },
      ]);

      const app = createApp();
      server = app.listen(0, '127.0.0.1');
      await new Promise<void>((r) => server!.once('listening', r));
      const { port } = server.address() as { port: number };
      const base = `http://127.0.0.1:${port}`;

      const loginA = await fetch(`${base}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: uA.email, password: pw }),
      });
      const cookieA = loginA.headers.get('set-cookie')!.split(';')[0];

      // 1. Add GBP Connection w/ encrypted token + 5★ auto-reply enabled
      const rawToken = `gbp_secret_${runTag}`;
      const publicReviewUrl = `https://g.page/r/test-${runTag}/review`;
      const connRes = await fetch(`${base}/api/reviews/connections`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookieA },
        body: JSON.stringify({
          platform: 'google',
          accountName: `Acme Dental ${runTag}`,
          locationId: 'accounts/1/locations/2',
          reviewUrl: publicReviewUrl,
          accessToken: rawToken,
          autoReply5Star: true,
        }),
      });
      assert.equal(connRes.status, 201);
      const { connection: conn } = (await connRes.json()) as { connection: { id: string } };

      const [encRow] = await withTenantDb({ userId: uA.id, workspaceId: wsA.id }, (tx) =>
        tx.select().from(reviewConnections).where(eq(reviewConnections.id, conn.id))
      );
      assert.ok(encRow.accessTokenEncrypted && !encRow.accessTokenEncrypted.includes(rawToken));

      // 2. Sync reviews -> 5★ auto-replied, 2★ negative alert created
      const syncRes = await fetch(`${base}/api/reviews/connections/${conn.id}/sync`, {
        method: 'POST',
        headers: { Cookie: cookieA },
      });
      assert.equal(syncRes.status, 200);
      const syncJson = (await syncRes.json()) as { result: { insertedCount: number; negativeAlerts: number } };
      assert.equal(syncJson.result.insertedCount, 2);
      assert.equal(syncJson.result.negativeAlerts, 1);
      assert.ok(postedReplies.some((p) => p.externalReviewId === `rev_5_${runTag}`));

      // 3. Human-in-the-loop AI Draft + Publish reply for the 2★ review
      const [negRev] = await withTenantDb({ userId: uA.id, workspaceId: wsA.id }, (tx) =>
        tx.select().from(reviews).where(eq(reviews.externalReviewId, `rev_2_${runTag}`))
      );
      assert.equal(negRev.isNegativeAlert, true);
      const draftRes = await fetch(`${base}/api/reviews/${negRev.id}/draft-reply`, {
        method: 'POST',
        headers: { Cookie: cookieA },
      });
      assert.equal(draftRes.status, 200);
      const pubReplyRes = await fetch(`${base}/api/reviews/${negRev.id}/reply`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookieA },
        body: JSON.stringify({ replyText: 'Sorry Sam, please call our manager so we can make it right!' }),
      });
      assert.equal(pubReplyRes.status, 200);
      assert.ok(postedReplies.some((p) => p.externalReviewId === `rev_2_${runTag}`));

      // 4. Create Non-Gated Review Request & verify public link ALWAYS visible even after 1★ private feedback!
      const reqRes = await fetch(`${base}/api/reviews/requests`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookieA },
        body: JSON.stringify({
          connectionId: conn.id,
          channel: 'email',
          recipient: `patient-${runTag}@example.test`,
          businessName: `Acme Dental`,
        }),
      });
      assert.equal(reqRes.status, 201);
      const { trackingToken } = (await reqRes.json()) as { trackingToken: string };

      const publicPageRes = await fetch(`${base}/r/${trackingToken}`);
      assert.equal(publicPageRes.status, 200);
      const publicHtml = await publicPageRes.text();
      assert.ok(publicHtml.includes(publicReviewUrl), 'Direct public review link MUST always be visible');

      const fbRes = await fetch(`${base}/r/${trackingToken}/feedback`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ rating: '1', comment: 'Need callback' }).toString(),
      });
      assert.equal(fbRes.status, 200);
      const fbHtml = await fbRes.text();
      assert.ok(fbHtml.includes(publicReviewUrl), '1-star private feedback response must STILL offer public review link');

      // 5. Printable QR card SVG
      const qrRes = await fetch(`${base}/r/qr/${conn.id}?format=svg`);
      assert.equal(qrRes.status, 200);
      assert.ok((qrRes.headers.get('content-type') || '').includes('image/svg+xml'));

      // 6. Embeddable Review Widget & JSON-LD AggregateRating
      const widgetJsRes = await fetch(`${base}/review-widget.js`);
      assert.equal(widgetJsRes.status, 200);
      assert.equal(widgetJsRes.headers.get('cross-origin-resource-policy'), 'cross-origin');

      const wRes = await fetch(`${base}/api/reviews/widgets`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookieA },
        body: JSON.stringify({ name: 'Homepage Carousel', theme: 'light', minRating: 4, showAggregateSchema: true }),
      });
      assert.equal(wRes.status, 201);
      const { widget } = (await wRes.json()) as { widget: { widgetKey: string } };

      const feedRes = await fetch(`${base}/api/public/reviews/widget/${widget.widgetKey}`);
      assert.equal(feedRes.status, 200);
      const feed = (await feedRes.json()) as { reviews: Array<{ rating: number }>; aggregateSchema: { aggregateRating: { ratingValue: number; reviewCount: number } } };
      assert.equal(feed.reviews.length, 1);
      assert.equal(feed.reviews[0].rating, 5);
      assert.equal(feed.aggregateSchema.aggregateRating.reviewCount, 2);
      assert.equal(feed.aggregateSchema.aggregateRating.ratingValue, 3.5);

      // Save reply template so all 5 tables have rows
      const tplRes = await fetch(`${base}/api/reviews/templates`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookieA },
        body: JSON.stringify({ title: 'Thanks 5 Star', ratingScope: 'positive', body: 'Thank you!' }),
      });
      assert.equal(tplRes.status, 201);

      // 7. Strict RLS Isolation across ALL 5 Step 12 tables
      await withTenantDb({ userId: uB.id, workspaceId: wsB.id }, async (tx) => {
        assert.equal((await tx.select().from(reviewConnections)).length, 0);
        assert.equal((await tx.select().from(reviews)).length, 0);
        assert.equal((await tx.select().from(reviewRequests)).length, 0);
        assert.equal((await tx.select().from(reviewWidgets)).length, 0);
        assert.equal((await tx.select().from(reviewReplyTemplates)).length, 0);
      });
    } finally {
      setReviewProviderAdapterForTests('google', null);
      if (server) {
        server.closeAllConnections?.();
        server.close();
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
