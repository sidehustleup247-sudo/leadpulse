import 'dotenv/config';
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import Stripe from 'stripe';
import { eq, sql } from 'drizzle-orm';
import { closeDb, getSystemDb, withTenantDb } from '../server/src/db/index.js';
import {
  abExperiments,
  abVariants,
  agencies,
  coupons,
  funnels,
  funnelSteps,
  orderItems,
  orders,
  prices,
  products,
  stripeAccounts,
  users,
  workspaceMemberships,
  workspaces,
} from '../server/src/db/schema.js';
import { hashPassword } from '../server/src/crypto.js';
import { createApp } from '../server/src/app.js';
import { domainEvents } from '../server/src/events.js';
import { setStripeAdapterForTests } from '../server/src/funnels/stripe-service.js';
import { closeRedis } from '../server/src/redis.js';
import { closeQueue } from '../server/src/queue.js';

const HAS_DB = Boolean(process.env.DATABASE_URL && process.env.REDIS_URL);

test(
  'Step 4 Funnels: RLS on 10 tables, templates, order bump + 1-click upsell, Stripe webhook replay idempotency & A/B stickiness',
  { skip: !HAS_DB ? 'DATABASE_URL or REDIS_URL not configured' : false },
  async () => {
    const sysDb = getSystemDb();
    const runTag = crypto.randomBytes(4).toString('hex');
    const webhookSecret = `whsec_test_${runTag}`;
    const prevWhSec = process.env.STRIPE_WEBHOOK_SECRET;
    process.env.STRIPE_WEBHOOK_SECRET = webhookSecret;

    const stripeHelper = new Stripe('sk_test_dummy_for_webhook_header');
    let lastCreatedPi = '';
    const chargesRecorded: Array<{ amountCents: number; offSession: boolean; pm: string }> = [];

    // Deterministic Stripe test adapter exercising real webhook HMAC signing via Stripe SDK
    setStripeAdapterForTests({
      createConnectAuthorizeUrl: ({ state }) => `https://connect.stripe.com/oauth/authorize?state=${state}`,
      exchangeOAuthCode: async () => ({
        stripeAccountId: `acct_test_${runTag}`,
        accessToken: 'sk_test_oauth_tok',
        refreshToken: 'rt_test_tok',
        publishableKey: 'pk_test_123',
        scope: 'read_write',
        livemode: false,
      }),
      createCustomer: async () => ({ id: `cus_test_${runTag}` }),
      createInitialPaymentIntent: async (params) => {
        lastCreatedPi = `pi_init_${runTag}`;
        chargesRecorded.push({ amountCents: params.amountCents, offSession: false, pm: params.paymentMethodId || 'pm_card_visa' });
        return { id: lastCreatedPi, clientSecret: `${lastCreatedPi}_secret`, status: 'requires_payment_method', paymentMethodId: params.paymentMethodId || 'pm_card_visa' };
      },
      createOffSessionUpsellCharge: async (params) => {
        chargesRecorded.push({ amountCents: params.amountCents, offSession: true, pm: params.paymentMethodId });
        return { id: `pi_oto_${runTag}`, status: 'succeeded' };
      },
      createSubscription: async () => ({ id: `sub_${runTag}`, status: 'incomplete', latestPaymentIntentId: null, clientSecret: null }),
      constructWebhookEvent: (rawBody, sig, sec) => stripeHelper.webhooks.constructEvent(rawBody, sig, sec),
    });

    let agencyAId = '';
    let agencyBId = '';
    let userAId = '';
    let userBId = '';
    let server: ReturnType<ReturnType<typeof createApp>['listen']> | null = null;
    const seenEvents: string[] = [];
    domainEvents.on('*', (evt) => seenEvents.push(evt.type));

    try {
      const [agA] = await sysDb.insert(agencies).values({ name: `S4 Ag A ${runTag}`, slug: `s4-ag-a-${runTag}` }).returning();
      const [agB] = await sysDb.insert(agencies).values({ name: `S4 Ag B ${runTag}`, slug: `s4-ag-b-${runTag}` }).returning();
      agencyAId = agA.id;
      agencyBId = agB.id;

      const [wsA] = await sysDb.insert(workspaces).values({ agencyId: agA.id, name: 'S4 WS A', slug: `s4-ws-a-${runTag}` }).returning();
      const [wsB] = await sysDb.insert(workspaces).values({ agencyId: agB.id, name: 'S4 WS B', slug: `s4-ws-b-${runTag}` }).returning();

      const pw = `Step4Test_${runTag}!`;
      const [uA] = await sysDb.insert(users).values({ email: `s4-a-${runTag}@example.test`, passwordHash: hashPassword(pw), fullName: 'S4 A' }).returning();
      const [uB] = await sysDb.insert(users).values({ email: `s4-b-${runTag}@example.test`, passwordHash: hashPassword(pw), fullName: 'S4 B' }).returning();
      userAId = uA.id;
      userBId = uB.id;

      await sysDb.insert(workspaceMemberships).values([
        { workspaceId: wsA.id, userId: uA.id, role: 'owner' },
        { workspaceId: wsB.id, userId: uB.id, role: 'owner' },
      ]);

      // Seed rows in Workspace B across ALL 10 Step 4 tables
      const bIds = await withTenantDb({ userId: uB.id, workspaceId: wsB.id }, async (tx) => {
        const [sa] = await tx.insert(stripeAccounts).values({ workspaceId: wsB.id, stripeAccountId: `acct_b_${runTag}` }).returning();
        const [pr] = await tx.insert(products).values({ workspaceId: wsB.id, name: 'Secret B Prod' }).returning();
        const [px] = await tx.insert(prices).values({ workspaceId: wsB.id, productId: pr.id, unitAmountCents: 10000 }).returning();
        const [cp] = await tx.insert(coupons).values({ workspaceId: wsB.id, code: 'SECRETB', percentOff: 10 }).returning();
        const [fn] = await tx.insert(funnels).values({ workspaceId: wsB.id, slug: `sec-b-${runTag}`, name: 'Secret B Funnel' }).returning();
        const [st] = await tx.insert(funnelSteps).values({ workspaceId: wsB.id, funnelId: fn.id, slug: 's1', name: 'Step 1' }).returning();
        const [ex] = await tx.insert(abExperiments).values({ workspaceId: wsB.id, funnelId: fn.id, funnelStepId: st.id, name: 'Exp B' }).returning();
        const [vr] = await tx.insert(abVariants).values({ workspaceId: wsB.id, experimentId: ex.id, name: 'Var B' }).returning();
        const [od] = await tx.insert(orders).values({ workspaceId: wsB.id, funnelId: fn.id, totalCents: 10000 }).returning();
        const [oi] = await tx.insert(orderItems).values({ workspaceId: wsB.id, orderId: od.id, description: 'Item B', unitAmountCents: 10000, totalCents: 10000 }).returning();
        return { sa, pr, px, cp, fn, st, ex, vr, od, oi };
      });

      // Verify Workspace A sees 0 rows in all 10 tables
      await withTenantDb({ userId: uA.id, workspaceId: wsA.id }, async (tx) => {
        assert.equal((await tx.select().from(stripeAccounts).where(eq(stripeAccounts.id, bIds.sa.id))).length, 0);
        assert.equal((await tx.select().from(products).where(eq(products.id, bIds.pr.id))).length, 0);
        assert.equal((await tx.select().from(prices).where(eq(prices.id, bIds.px.id))).length, 0);
        assert.equal((await tx.select().from(coupons).where(eq(coupons.id, bIds.cp.id))).length, 0);
        assert.equal((await tx.select().from(funnels).where(eq(funnels.id, bIds.fn.id))).length, 0);
        assert.equal((await tx.select().from(funnelSteps).where(eq(funnelSteps.id, bIds.st.id))).length, 0);
        assert.equal((await tx.select().from(abExperiments).where(eq(abExperiments.id, bIds.ex.id))).length, 0);
        assert.equal((await tx.select().from(abVariants).where(eq(abVariants.id, bIds.vr.id))).length, 0);
        assert.equal((await tx.select().from(orders).where(eq(orders.id, bIds.od.id))).length, 0);
        assert.equal((await tx.select().from(orderItems).where(eq(orderItems.id, bIds.oi.id))).length, 0);
      });

      // Launch Express app on ephemeral port
      const app = createApp();
      server = app.listen(0, '127.0.0.1');
      await new Promise<void>((resolve) => server!.once('listening', () => resolve()));
      const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

      const loginRes = await fetch(`${base}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: `s4-a-${runTag}@example.test`, password: pw }),
      });
      const cookie = (loginRes.headers.getSetCookie?.() || []).find((c) => c.startsWith('lp_session='))?.split(';')[0] || '';
      const authed = async (path: string, method = 'GET', body?: unknown) => {
        const res = await fetch(`${base}${path}`, {
          method,
          headers: { Cookie: cookie, ...(body ? { 'Content-Type': 'application/json' } : {}) },
          body: body ? JSON.stringify(body) : undefined,
        });
        return { status: res.status, body: (await res.json()) as Record<string, any> };
      };

      // 1. Searchable Postgres Template Library (migrated DEFAULT_PRESETS)
      const tpls = await authed('/api/funnel-templates?q=Solar');
      assert.equal(tpls.status, 200);
      assert.ok(tpls.body.templates.length >= 1);

      // 2. Create Main ($100) + Order Bump ($29) + Upsell OTO ($197) + 20% Coupon
      const mainP = (await authed('/api/products', 'POST', { name: 'Solar Blueprint', productType: 'main', unitAmountCents: 10000 })).body.product;
      const bumpP = (await authed('/api/products', 'POST', { name: 'Tax Credit Checklist', productType: 'order_bump', unitAmountCents: 2900 })).body.product;
      const otoP = (await authed('/api/products', 'POST', { name: 'Done-For-You Setup', productType: 'upsell', unitAmountCents: 19700 })).body.product;
      await authed('/api/coupons', 'POST', { code: 'SAVE20', discountType: 'percent', percentOff: 20 });

      // 3. Create funnel from template, wire products onto Order + OTO steps, publish
      const fn = (await authed('/api/funnels', 'POST', { name: 'Solar Funnel', category: 'Solar', templateId: tpls.body.templates[0].id, stripeTaxEnabled: true })).body.funnel;
      const orderStep = fn.steps.find((s: any) => s.stepType === 'order_form');
      const otoStep = fn.steps.find((s: any) => s.stepType === 'upsell_oto');
      await authed(`/api/funnel-steps/${orderStep.id}`, 'PATCH', {
        mainProductId: mainP.id, mainPriceId: mainP.prices[0].id,
        bumpProductId: bumpP.id, bumpPriceId: bumpP.prices[0].id,
      });
      await authed(`/api/funnel-steps/${otoStep.id}`, 'PATCH', {
        mainProductId: otoP.id, mainPriceId: otoP.prices[0].id,
      });
      await authed(`/api/funnels/${fn.id}/publish`, 'POST');

      // 4. Create A/B experiment on Order step & verify sticky cookie assignment
      const exp = (await authed('/api/ab-experiments', 'POST', {
        funnelId: fn.id, funnelStepId: orderStep.id, name: 'Order Headline Test', variantBHeadline: 'Claim Your Solar Plan Today',
      })).body.experiment;
      const r1 = await fetch(`${base}/api/public/funnels/${fn.slug}/${orderStep.slug}`);
      const vidCookie = (r1.headers.getSetCookie?.() || []).map((c) => c.split(';')[0]).join('; ');
      const b1 = (await r1.json()) as Record<string, any>;
      const r2 = await fetch(`${base}/api/public/funnels/${fn.slug}/${orderStep.slug}`, { headers: { Cookie: vidCookie } });
      const b2 = (await r2.json()) as Record<string, any>;
      assert.ok(b1.abVariant?.id);
      assert.equal(b1.abVariant.id, b2.abVariant.id, 'A/B variant must stay sticky via visitor cookie!');

      // 5. Checkout with Order Bump + SAVE20 coupon + pm_card_visa (12900 * 0.8 = 10320)
      const chkRes = await fetch(`${base}/api/public/funnels/${fn.slug}/checkout`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          funnelStepId: orderStep.id,
          abVariantId: b1.abVariant.id,
          includeBump: true,
          couponCode: 'SAVE20',
          customerName: 'Ada Checkout',
          customerEmail: `ada-chk-${runTag}@example.test`,
          paymentMethodId: 'pm_card_visa',
        }),
      });
      const chk = (await chkRes.json()) as Record<string, any>;
      assert.equal(chkRes.status, 201);
      assert.equal(chk.totals.totalCents, 10320);
      assert.equal(chk.couponApplied, true);

      // 6. Real HMAC-signed Stripe webhook (payment_intent.succeeded) + DUPLICATE replay check + bad signature 400
      const payload = JSON.stringify({
        id: `evt_pay_${runTag}`,
        object: 'event',
        type: 'payment_intent.succeeded',
        data: { object: { id: lastCreatedPi, payment_method: 'pm_card_visa', metadata: { leadpulseOrderId: chk.orderId } } },
      });
      const badWh = await fetch(`${base}/api/webhooks/stripe`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'stripe-signature': 't=1,v1=deadbeef' },
        body: payload,
      });
      assert.equal(badWh.status, 400);

      const sig = stripeHelper.webhooks.generateTestHeaderString({ payload, secret: webhookSecret });
      const wh1 = await (await fetch(`${base}/api/webhooks/stripe`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'stripe-signature': sig },
        body: payload,
      })).json() as Record<string, any>;
      assert.equal(wh1.status, 'paid');
      assert.equal(wh1.deduplicated, false);

      // Duplicate replay -> must deduplicate cleanly without double-counting revenue!
      const wh2 = await (await fetch(`${base}/api/webhooks/stripe`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'stripe-signature': sig },
        body: payload,
      })).json() as Record<string, any>;
      assert.equal(wh2.deduplicated, true);

      // 7. 1-Click Off-Session Upsell (OTO) reusing saved PaymentMethod
      const otoRes = await fetch(`${base}/api/public/funnels/${fn.slug}/upsell`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ parentOrderId: chk.orderId, funnelStepId: otoStep.id, abVariantId: b1.abVariant.id }),
      });
      const oto = (await otoRes.json()) as Record<string, any>;
      assert.equal(otoRes.status, 201);
      assert.equal(oto.status, 'paid');
      assert.equal(oto.totalCents, 19700);
      assert.equal(chargesRecorded[1].offSession, true);
      assert.equal(chargesRecorded[1].pm, 'pm_card_visa');

      // 8. Verify revenue NOT double-counted on A/B variant (10320 + 19700 = 30020)
      const abAfter = await authed(`/api/ab-experiments?funnelId=${fn.id}`);
      const varStats = abAfter.body.experiments[0].variants.find((v: any) => v.id === b1.abVariant.id);
      assert.equal(varStats.revenueCents, 30020);
      assert.equal(varStats.conversionsCount, 2);

      // 9. Refund webhook + promote A/B winner
      const refPayload = JSON.stringify({
        id: `evt_ref_${runTag}`,
        object: 'event',
        type: 'charge.refunded',
        data: { object: { payment_intent: lastCreatedPi } },
      });
      const refSig = stripeHelper.webhooks.generateTestHeaderString({ payload: refPayload, secret: webhookSecret });
      const refRes = await (await fetch(`${base}/api/webhooks/stripe`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'stripe-signature': refSig },
        body: refPayload,
      })).json() as Record<string, any>;
      assert.equal(refRes.status, 'refunded');

      const winRes = await authed(`/api/ab-experiments/${exp.id}/promote/${b1.abVariant.id}`, 'POST');
      assert.equal(winRes.status, 200);
      assert.ok(seenEvents.includes('payment.succeeded'));
      assert.ok(seenEvents.includes('payment.refunded'));
      assert.ok(seenEvents.includes('ab.winner_promoted'));
      assert.ok(seenEvents.includes('funnel.published'));
    } finally {
      setStripeAdapterForTests(null);
      if (prevWhSec === undefined) delete process.env.STRIPE_WEBHOOK_SECRET;
      else process.env.STRIPE_WEBHOOK_SECRET = prevWhSec;
      if (server) {
        server.closeAllConnections?.();
        server.close();
      }
      await sysDb.transaction(async (tx) => {
        await tx.execute(sql`ALTER TABLE lp_v2.activities DISABLE TRIGGER activities_immutable_trg`);
        if (agencyAId) await tx.delete(agencies).where(eq(agencies.id, agencyAId));
        if (agencyBId) await tx.delete(agencies).where(eq(agencies.id, agencyBId));
        if (userAId) await tx.delete(users).where(eq(users.id, userAId));
        if (userBId) await tx.delete(users).where(eq(users.id, userBId));
        await tx.execute(sql`ALTER TABLE lp_v2.activities ENABLE TRIGGER activities_immutable_trg`);
      }).catch(() => undefined);
      await Promise.all([closeQueue(), closeRedis(), closeDb()]);
    }
  }
);
