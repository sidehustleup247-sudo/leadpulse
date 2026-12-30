import 'dotenv/config';
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import Stripe from 'stripe';
import { eq, sql } from 'drizzle-orm';
import { closeDb, getSystemDb, withTenantDb } from '../server/src/db/index.js';
import {
  agencies,
  certificates,
  contacts,
  enrollments,
  lessonProgress,
  lmsLessons,
  lmsModules,
  lmsOffers,
  lmsProducts,
  lmsQuizzes,
  offerProducts,
  orderItems,
  orders,
  users,
  workspaceMemberships,
  workspaces,
} from '../server/src/db/schema.js';
import { hashPassword } from '../server/src/crypto.js';
import { createApp } from '../server/src/app.js';
import { clearDevSinkEmails, getDevSinkEmails } from '../server/src/email/providers.js';
import { mintSignedPlaybackToken, setVideoProviderAdapterForTests } from '../server/src/lms/video-provider.js';
import { closeRedis } from '../server/src/redis.js';
import { closeQueue } from '../server/src/queue.js';

const HAS_DB = Boolean(process.env.DATABASE_URL && process.env.REDIS_URL);

test(
  'Step 14 LMS & /portal: RLS (9 tables), unpaid 403, magic-link SSO, signed video TTL/expiry, Stripe grant/refund/sub-cancel webhooks, quiz/drip/cert PDF & public verify',
  { skip: !HAS_DB ? 'DATABASE_URL or REDIS_URL not configured' : false },
  async () => {
    const sysDb = getSystemDb();
    const runTag = crypto.randomBytes(4).toString('hex');
    const prevStripeSecret = process.env.STRIPE_WEBHOOK_SECRET;
    const whSecret = `whsec_s14_${runTag}`;
    process.env.STRIPE_WEBHOOK_SECRET = whSecret;
    const stripeSigner = new Stripe('sk_test_s14_only');

    const signStripe = (payloadObj: Record<string, unknown>) => {
      const payload = JSON.stringify(payloadObj);
      const header = stripeSigner.webhooks.generateTestHeaderString({ payload, secret: whSecret });
      return { payload, header };
    };

    let agencyAId = '';
    let agencyBId = '';
    let userAId = '';
    let userBId = '';
    let studentEmail = `student-${runTag}@example.test`;
    let studentUserId = '';
    let server: ReturnType<ReturnType<typeof createApp>['listen']> | null = null;

    clearDevSinkEmails();
    setVideoProviderAdapterForTests(null); // Use real HMAC signed-stream URL generator!

    try {
      const [agA] = await sysDb.insert(agencies).values({ name: `S14 Ag A ${runTag}`, slug: `s14-ag-a-${runTag}` }).returning();
      const [agB] = await sysDb.insert(agencies).values({ name: `S14 Ag B ${runTag}`, slug: `s14-ag-b-${runTag}` }).returning();
      agencyAId = agA.id;
      agencyBId = agB.id;
      const [wsA] = await sysDb.insert(workspaces).values({ agencyId: agA.id, name: 'S14 WS A', slug: `s14-ws-a-${runTag}` }).returning();
      const [wsB] = await sysDb.insert(workspaces).values({ agencyId: agB.id, name: 'S14 WS B', slug: `s14-ws-b-${runTag}` }).returning();
      const pw = `Step14Test_${runTag}!`;
      const [uA] = await sysDb.insert(users).values({ email: `s14-a-${runTag}@example.test`, passwordHash: hashPassword(pw), fullName: 'S14 Owner A' }).returning();
      const [uB] = await sysDb.insert(users).values({ email: `s14-b-${runTag}@example.test`, passwordHash: hashPassword(pw), fullName: 'S14 Owner B' }).returning();
      userAId = uA.id;
      userBId = uB.id;
      await sysDb.insert(workspaceMemberships).values([
        { workspaceId: wsA.id, userId: uA.id, role: 'owner' },
        { workspaceId: wsB.id, userId: uB.id, role: 'owner' },
      ]);

      const [contactA] = await withTenantDb({ userId: uA.id, workspaceId: wsA.id }, (tx) =>
        tx
          .insert(contacts)
          .values({
            workspaceId: wsA.id,
            fullName: 'Ada Student',
            email: studentEmail,
            source: 'Funnel Checkout',
          })
          .returning()
      );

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

      // 1. Create Course 1 + Course 2 (for cross-sell) + Modules + Protected Video Lesson + Quiz + Homework
      const p1Res = await fetch(`${base}/api/lms/products`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookieA },
        body: JSON.stringify({ title: `Accelerator ${runTag}`, description: 'Core course', productType: 'course' }),
      });
      assert.equal(p1Res.status, 201);
      const { product: prod1 } = (await p1Res.json()) as { product: { id: string } };

      const p2Res = await fetch(`${base}/api/lms/products`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookieA },
        body: JSON.stringify({ title: `VIP Upsell ${runTag}`, productType: 'coaching' }),
      });
      assert.equal(p2Res.status, 201);
      const { product: prod2 } = (await p2Res.json()) as { product: { id: string } };

      const m1Res = await fetch(`${base}/api/lms/products/${prod1.id}/modules`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookieA },
        body: JSON.stringify({ title: 'Module 1: Start', position: 0, dripMode: 'immediate' }),
      });
      const { module: mod1 } = (await m1Res.json()) as { module: { id: string } };

      const l1Res = await fetch(`${base}/api/lms/products/${prod1.id}/lessons`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookieA },
        body: JSON.stringify({
          moduleId: mod1.id,
          title: 'Lesson 1 Video',
          lessonType: 'video',
          position: 0,
          contentText: 'Protected training lesson.',
          videoProvider: 'mux',
          videoPlaybackId: `pb_${runTag}`,
        }),
      });
      const { lesson: lesson1 } = (await l1Res.json()) as { lesson: { id: string } };

      const lQuizRes = await fetch(`${base}/api/lms/products/${prod1.id}/lessons`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookieA },
        body: JSON.stringify({
          moduleId: mod1.id,
          title: 'Lesson 2 Quiz',
          lessonType: 'quiz',
          position: 1,
        }),
      });
      const { lesson: lessonQuiz } = (await lQuizRes.json()) as { lesson: { id: string } };

      const qRes = await fetch(`${base}/api/lms/lessons/${lessonQuiz.id}/quiz`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookieA },
        body: JSON.stringify({
          title: 'Core Check',
          passPercent: 100,
          maxAttempts: 3,
          questions: [{ id: 'q1', prompt: 'Is MP4 public allowed?', options: ['Yes', 'No'], correctIndex: 1 }],
        }),
      });
      assert.equal(qRes.status, 201);

      const m2Res = await fetch(`${base}/api/lms/products/${prod1.id}/modules`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookieA },
        body: JSON.stringify({ title: 'Module 2: Drip +7d', position: 1, dripMode: 'days_after_enroll', dripDays: 7 }),
      });
      const { module: mod2 } = (await m2Res.json()) as { module: { id: string } };
      await fetch(`${base}/api/lms/products/${prod1.id}/lessons`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookieA },
        body: JSON.stringify({ moduleId: mod2.id, title: 'Locked Week 2', lessonType: 'text', position: 0, contentText: 'Future drip.' }),
      });

      // 2. Decoupled Offers (auto-creates Step 4 products & prices)
      const o1Res = await fetch(`${base}/api/lms/offers`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookieA },
        body: JSON.stringify({
          title: `Main Course Offer ${runTag}`,
          billingType: 'subscription',
          priceCents: 4900,
          billingInterval: 'month',
          lmsProductIds: [prod1.id],
        }),
      });
      assert.equal(o1Res.status, 201);
      const { offer: offer1 } = (await o1Res.json()) as { offer: { id: string; step4ProductId: string; step4PriceId: string } };

      const o2Res = await fetch(`${base}/api/lms/offers`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookieA },
        body: JSON.stringify({
          title: `VIP Cross-Sell ${runTag}`,
          billingType: 'one_time',
          priceCents: 49700,
          lmsProductIds: [prod2.id],
          crossSellHeadline: 'Upgrade to VIP Coaching!',
        }),
      });
      assert.equal(o2Res.status, 201);

      // 3. Student logs into /portal via Magic-Link SSO (single-use token!)
      const mlRes = await fetch(`${base}/api/portal/auth/magic-link`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: studentEmail, workspaceSlug: wsA.slug }),
      });
      assert.equal(mlRes.status, 200);
      const mlMail = getDevSinkEmails().find((m) => m.to === studentEmail && m.subject.includes('Member Portal'));
      assert.ok(mlMail);
      const magicPath = mlMail!.text.match(/(\/portal\/magic\/[A-Za-z0-9_-]+)/)![1];

      const consumeRes = await fetch(`${base}${magicPath}`, { redirect: 'manual' });
      assert.equal(consumeRes.status, 302);
      const studentCookie = consumeRes.headers.get('set-cookie')!.split(';')[0];

      // Magic link cannot be reused!
      const replayRes = await fetch(`${base}${magicPath}`, { redirect: 'manual' });
      assert.equal(replayRes.status, 401);

      const [stUser] = await sysDb.select().from(users).where(eq(users.email, studentEmail));
      studentUserId = stUser.id;

      // 4. CRITICAL: Unpaid student gets 403 on course, lesson, and playback APIs!
      assert.equal((await fetch(`${base}/api/portal/courses/${prod1.id}`, { headers: { Cookie: studentCookie } })).status, 403);
      assert.equal((await fetch(`${base}/api/portal/lessons/${lesson1.id}`, { headers: { Cookie: studentCookie } })).status, 403);
      assert.equal((await fetch(`${base}/api/portal/lessons/${lesson1.id}/playback`, { headers: { Cookie: studentCookie } })).status, 403);

      // 5. Step 4 Stripe Checkout Order -> Signed payment_intent.succeeded Webhook grants enrollment!
      const piId = `pi_s14_${runTag}`;
      const subId = `sub_s14_${runTag}`;
      const [ord] = await withTenantDb({ userId: uA.id, workspaceId: wsA.id }, async (tx) => {
        const [o] = await tx
          .insert(orders)
          .values({
            workspaceId: wsA.id,
            contactId: contactA.id,
            orderKind: 'initial',
            status: 'pending',
            subtotalCents: 4900,
            totalCents: 4900,
            currency: 'USD',
            stripePaymentIntentId: piId,
            stripeSubscriptionId: subId,
          })
          .returning();
        await tx.insert(orderItems).values({
          workspaceId: wsA.id,
          orderId: o.id,
          productId: offer1.step4ProductId,
          priceId: offer1.step4PriceId,
          itemRole: 'main',
          description: offer1.id,
          quantity: 1,
          unitAmountCents: 4900,
          totalCents: 4900,
        });
        return [o];
      });

      const paidEvt = signStripe({
        id: `evt_paid_${runTag}`,
        type: 'payment_intent.succeeded',
        data: { object: { id: piId, payment_method: 'pm_test', metadata: { leadpulseOrderId: ord.id } } },
      });
      const whPaid = await fetch(`${base}/api/webhooks/stripe`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'stripe-signature': paidEvt.header },
        body: paidEvt.payload,
      });
      assert.equal(whPaid.status, 200);

      // 6. Paid student sees course1 in library + locked offer2 cross-sell card!
      const libRes = await fetch(`${base}/api/portal/library`, { headers: { Cookie: studentCookie } });
      assert.equal(libRes.status, 200);
      const lib = (await libRes.json()) as {
        enrolled: Array<{ product: { id: string } }>;
        crossSellOffers: Array<{ title: string; locked: boolean }>;
      };
      assert.ok(lib.enrolled.some((e) => e.product.id === prod1.id));
      assert.ok(lib.crossSellOffers.some((o) => o.title.includes('VIP Cross-Sell') && o.locked));

      // 7. Course outline shows drip-locked Module 2
      const outlineRes = await fetch(`${base}/api/portal/courses/${prod1.id}`, { headers: { Cookie: studentCookie } });
      assert.equal(outlineRes.status, 200);
      const outline = (await outlineRes.json()) as { modules: Array<{ lessons: Array<{ title: string; unlocked: boolean }> }> };
      assert.equal(outline.modules[0].lessons[0].unlocked, true);
      assert.equal(outline.modules[1].lessons[0].unlocked, false);

      // 8. Protected signed video URL works while valid, returns 403 when EXPIRED or TAMPERED!
      const pbRes = await fetch(`${base}/api/portal/lessons/${lesson1.id}/playback?ttl=60`, {
        headers: { Cookie: studentCookie },
      });
      assert.equal(pbRes.status, 200);
      const pb = (await pbRes.json()) as { signedUrl: string; token: string; playbackId: string };
      assert.ok(!pb.signedUrl.includes('.mp4'), 'Never return raw public MP4 URLs!');

      const validStream = await fetch(`${base}/api/lms/video/signed-stream/${pb.playbackId}?token=${encodeURIComponent(pb.token)}`);
      assert.equal(validStream.status, 200);

      // Tampered token -> 403
      const tampered = pb.token.slice(0, -2) + (pb.token.endsWith('aa') ? 'bb' : 'aa');
      assert.equal((await fetch(`${base}/api/lms/video/signed-stream/${pb.playbackId}?token=${encodeURIComponent(tampered)}`)).status, 403);

      // Expired token -> 403
      const expiredTok = mintSignedPlaybackToken({
        playbackId: pb.playbackId,
        viewerUserId: studentUserId,
        ttlSeconds: 10,
        nowUnix: Math.floor(Date.now() / 1000) - 60,
      }).token;
      assert.equal((await fetch(`${base}/api/lms/video/signed-stream/${pb.playbackId}?token=${encodeURIComponent(expiredTok)}`)).status, 403);

      // 9. Q&A comment + Quiz grading + Lesson Complete + Certificate PDF check (manually unlock mod2? no, complete quiz & test comment/progress!)
      const cmtRes = await fetch(`${base}/api/portal/lessons/${lesson1.id}/comments`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: studentCookie },
        body: JSON.stringify({ body: 'Awesome lesson!' }),
      });
      assert.equal(cmtRes.status, 201);

      const qFail = await fetch(`${base}/api/portal/lessons/${lessonQuiz.id}/quiz-submit`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: studentCookie },
        body: JSON.stringify({ answers: { q1: 0 } }),
      });
      assert.equal(((await qFail.json()) as any).graded.passed, false);

      const qPass = await fetch(`${base}/api/portal/lessons/${lessonQuiz.id}/quiz-submit`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: studentCookie },
        body: JSON.stringify({ answers: { q1: 1 } }),
      });
      assert.equal(((await qPass.json()) as any).graded.passed, true);

      // Create quick 1-lesson course to test auto-certificate PDF + public verify URL!
      const cCertProd = (await (await fetch(`${base}/api/lms/products`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookieA },
        body: JSON.stringify({ title: `Cert Course ${runTag}` }),
      })).json() as any).product;
      const cCertMod = (await (await fetch(`${base}/api/lms/products/${cCertProd.id}/modules`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookieA },
        body: JSON.stringify({ title: 'Only Module' }),
      })).json() as any).module;
      const cCertLesson = (await (await fetch(`${base}/api/lms/products/${cCertProd.id}/lessons`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookieA },
        body: JSON.stringify({ moduleId: cCertMod.id, title: 'Finish Me', lessonType: 'text', contentText: 'Done!' }),
      })).json() as any).lesson;
      const cCertOffer = (await (await fetch(`${base}/api/lms/offers`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookieA },
        body: JSON.stringify({ title: `Cert Offer ${runTag}`, priceCents: 0, lmsProductIds: [cCertProd.id] }),
      })).json() as any).offer;
      await fetch(`${base}/api/lms/offers/${cCertOffer.id}/grant`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookieA },
        body: JSON.stringify({ email: studentEmail }),
      });
      const completeRes = await fetch(`${base}/api/portal/lessons/${cCertLesson.id}/complete`, {
        method: 'POST',
        headers: { Cookie: studentCookie },
      });
      const completeJson = (await completeRes.json()) as { courseDone: boolean; certificate: { id: string; verificationCode: string } };
      assert.equal(completeJson.courseDone, true);
      assert.ok(completeJson.certificate.verificationCode.startsWith('CERT-'));

      const certPdf = await fetch(`${base}/api/portal/certificates/${completeJson.certificate.id}/pdf`, {
        headers: { Cookie: studentCookie },
      });
      assert.equal(certPdf.status, 200);
      assert.match(certPdf.headers.get('content-type') || '', /application\/pdf/);

      const pubVerify = await fetch(`${base}/api/public/certificates/${completeJson.certificate.verificationCode}`);
      assert.equal(pubVerify.status, 200);
      assert.equal(((await pubVerify.json()) as any).valid, true);

      // 10. Subscription cancellation webhook pauses enrollment -> 403!
      const subCancelEvt = signStripe({
        id: `evt_sub_del_${runTag}`,
        type: 'customer.subscription.deleted',
        data: { object: { id: subId } },
      });
      const whSub = await fetch(`${base}/api/webhooks/stripe`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'stripe-signature': subCancelEvt.header },
        body: subCancelEvt.payload,
      });
      assert.equal(whSub.status, 200);
      assert.equal((await fetch(`${base}/api/portal/lessons/${lesson1.id}/playback`, { headers: { Cookie: studentCookie } })).status, 403);

      // 11. Strict refund webhook sets status='revoked'
      const refundEvt = signStripe({
        id: `evt_ref_${runTag}`,
        type: 'charge.refunded',
        data: { object: { id: `ch_${runTag}`, payment_intent: piId, metadata: { leadpulseOrderId: ord.id } } },
      });
      assert.equal(
        (
          await fetch(`${base}/api/webhooks/stripe`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'stripe-signature': refundEvt.header },
            body: refundEvt.payload,
          })
        ).status,
        200
      );
      const [enrAfter] = await withTenantDb({ userId: uA.id, workspaceId: wsA.id }, (tx) =>
        tx.select().from(enrollments).where(eq(enrollments.orderId, ord.id))
      );
      assert.equal(enrAfter.status, 'revoked');

      // 12. Strict RLS isolation across ALL 9 Step 14 tables from Workspace B!
      const bCounts = await withTenantDb({ userId: uB.id, workspaceId: wsB.id }, async (tx) => {
        return {
          p: (await tx.select().from(lmsProducts)).length,
          m: (await tx.select().from(lmsModules)).length,
          l: (await tx.select().from(lmsLessons)).length,
          q: (await tx.select().from(lmsQuizzes)).length,
          o: (await tx.select().from(lmsOffers)).length,
          op: (await tx.select().from(offerProducts)).length,
          e: (await tx.select().from(enrollments)).length,
          lp: (await tx.select().from(lessonProgress)).length,
          c: (await tx.select().from(certificates)).length,
        };
      });
      assert.deepEqual(bCounts, { p: 0, m: 0, l: 0, q: 0, o: 0, op: 0, e: 0, lp: 0, c: 0 });
    } finally {
      setVideoProviderAdapterForTests(null);
      if (prevStripeSecret === undefined) delete process.env.STRIPE_WEBHOOK_SECRET;
      else process.env.STRIPE_WEBHOOK_SECRET = prevStripeSecret;
      if (server) await new Promise<void>((r) => server!.close(() => r()));
      await sysDb.transaction(async (tx) => {
        await tx.execute(sql`ALTER TABLE lp_v2.activities DISABLE TRIGGER activities_immutable_trg`);
        try {
          if (agencyAId) await tx.delete(agencies).where(eq(agencies.id, agencyAId));
          if (agencyBId) await tx.delete(agencies).where(eq(agencies.id, agencyBId));
          if (userAId) await tx.delete(users).where(eq(users.id, userAId));
          if (userBId) await tx.delete(users).where(eq(users.id, userBId));
          if (studentUserId) await tx.delete(users).where(eq(users.id, studentUserId));
        } finally {
          await tx.execute(sql`ALTER TABLE lp_v2.activities ENABLE TRIGGER activities_immutable_trg`);
        }
      });
      await closeQueue().catch(() => undefined);
      await closeRedis().catch(() => undefined);
      await closeDb().catch(() => undefined);
    }
  }
);
