import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  formatCurrencyAmount,
  getPaymentProvider,
  setPaymentProviderForTests,
  setPaymentsFetchForTests,
  SUPPORTED_CURRENCIES,
  verifyHmacSha256Hex,
} from '../server/src/payments/gateway-layer.js';
import { setStripeAdapterForTests } from '../server/src/funnels/stripe-service.js';
import { WORKFLOW_TRIGGER_TYPES } from '../server/src/workflows/engine.js';

test('Step 8 Payments Unit: multi-currency formatting handles USD, INR, EUR, GBP & zero-decimal JPY', () => {
  assert.ok(SUPPORTED_CURRENCIES.includes('USD'));
  assert.ok(SUPPORTED_CURRENCIES.includes('INR'));
  assert.ok(SUPPORTED_CURRENCIES.includes('EUR'));
  assert.ok(SUPPORTED_CURRENCIES.includes('GBP'));
  assert.ok(SUPPORTED_CURRENCIES.includes('JPY'));

  assert.equal(formatCurrencyAmount(9700, 'USD'), '$97.00');
  assert.match(formatCurrencyAmount(800000, 'INR'), /8,000\.00/);
  assert.match(formatCurrencyAmount(8900, 'EUR', 'de-DE'), /89,00/);
  assert.match(formatCurrencyAmount(7900, 'GBP', 'en-GB'), /£79\.00/);
  assert.match(formatCurrencyAmount(8000, 'JPY', 'ja-JP'), /8,000/);
  assert.ok(!formatCurrencyAmount(8000, 'JPY', 'ja-JP').includes('.00'));
});

test('Step 8 Payments Unit: Stripe Apple/Google Pay config, Razorpay HMAC/UPI/INR & PayPal Orders v2 + webhook verify', async () => {
  // 1. Razorpay HMAC-SHA256 verification
  const rzpSecret = 'rzp_whsec_test_123';
  const rzpRaw = Buffer.from(JSON.stringify({ id: 'evt_rzp_1', event: 'payment.captured', payload: { payment: { entity: { id: 'pay_1', order_id: 'order_1', amount: 800000, currency: 'INR' } } } }));
  const rzpSig = crypto.createHmac('sha256', rzpSecret).update(rzpRaw).digest('hex');

  assert.equal(verifyHmacSha256Hex(rzpRaw, rzpSig, rzpSecret), true);
  assert.equal(verifyHmacSha256Hex(Buffer.concat([rzpRaw, Buffer.from(' ')]), rzpSig, rzpSecret), false);
  assert.equal(verifyHmacSha256Hex(rzpRaw, rzpSig, 'wrong'), false);
  assert.equal(
    await getPaymentProvider('razorpay').verifyWebhookSignature({
      rawBody: rzpRaw,
      headers: { 'x-razorpay-signature': rzpSig },
      credentials: { webhookSecret: rzpSecret },
      mode: 'test',
    }),
    true
  );

  // 2. Unified event normalization across all 3 gateways
  const stEv = getPaymentProvider('stripe').parseWebhookEvent({ id: 'evt_st_1', type: 'charge.refunded', data: { object: { id: 'ch_1', payment_intent: 'pi_1', amount_refunded: 4900, currency: 'usd' } } });
  assert.equal(stEv.normalizedEvent, 'payment.refunded');
  assert.equal(stEv.externalOrderId, 'pi_1');

  const rzEv = getPaymentProvider('razorpay').parseWebhookEvent({ id: 'evt_rz_2', event: 'subscription.cancelled', payload: { subscription: { entity: { id: 'sub_rz_1' } } } });
  assert.equal(rzEv.normalizedEvent, 'subscription.cancelled');
  assert.equal(rzEv.externalSubscriptionId, 'sub_rz_1');

  const ppEv = getPaymentProvider('paypal').parseWebhookEvent({ id: 'WH-PP-1', event_type: 'PAYMENT.CAPTURE.COMPLETED', resource: { id: 'cap_1', amount: { value: '97.00', currency_code: 'USD' }, supplementary_data: { related_ids: { order_id: 'ORD-PP-1' } } } });
  assert.equal(ppEv.normalizedEvent, 'payment.succeeded');
  assert.equal(ppEv.amountMinor, 9700);
  assert.equal(ppEv.externalOrderId, 'ORD-PP-1');

  try {
    // 3. Stripe Apple Pay & Google Pay walletConfig
    setStripeAdapterForTests({
      createConnectAuthorizeUrl: () => '',
      exchangeOAuthCode: async () => ({ stripeAccountId: '', accessToken: '', refreshToken: '', publishableKey: '', scope: '', livemode: false }),
      createCustomer: async () => ({ id: 'cus_test' }),
      createInitialPaymentIntent: async () => ({ id: 'pi_test_1', clientSecret: 'cs_test_1', status: 'requires_payment_method', paymentMethodId: null }),
      createOffSessionUpsellCharge: async () => ({ id: 'pi_oto', status: 'succeeded' }),
      createSubscription: async () => ({ id: 'sub_1', status: 'incomplete', latestPaymentIntentId: null, clientSecret: null }),
      constructWebhookEvent: () => { throw new Error('bad sig'); },
    });
    const stCheckout = await getPaymentProvider('stripe').createCheckout({
      amountMinor: 9700,
      currency: 'USD',
      mode: 'test',
      customerEmail: 'buyer@test.com',
      customerName: 'Maya',
      description: 'Course',
      returnUrl: 'https://example.com/ok',
      cancelUrl: 'https://example.com/cancel',
      idempotencyKey: 'idem_1',
      credentials: { publishableKey: 'pk_test_123', applePayDomains: ['shop.example.com'] },
    });
    assert.ok(stCheckout.paymentMethods.includes('apple_pay'));
    assert.ok(stCheckout.paymentMethods.includes('google_pay'));
    assert.equal(stCheckout.walletConfig?.applePayEnabled, true);
    assert.deepEqual(stCheckout.walletConfig?.verifiedDomains, ['shop.example.com']);

    // 4. Mocked Razorpay Order/Refund + PayPal OAuth/Orders v2/verify-webhook-signature
    setPaymentsFetchForTests((async (url, init) => {
      const u = String(url);
      if (u.includes('api.razorpay.com/v1/orders')) {
        return new Response(JSON.stringify({ id: 'order_rzp_99' }), { status: 200 });
      }
      if (u.includes('/refund') && u.includes('razorpay')) {
        return new Response(JSON.stringify({ id: 'rfnd_1', status: 'processed', amount: 800000 }), { status: 200 });
      }
      if (u.includes('/v1/oauth2/token')) {
        return new Response(JSON.stringify({ access_token: 'pp_tok_1' }), { status: 200 });
      }
      if (u.includes('/v2/checkout/orders')) {
        return new Response(JSON.stringify({ id: 'PP-ORD-1', links: [{ rel: 'approve', href: 'https://sandbox.paypal.com/checkoutnow?token=PP-ORD-1' }] }), { status: 201 });
      }
      if (u.includes('/v1/notifications/verify-webhook-signature')) {
        const body = JSON.parse(String(init?.body || '{}'));
        const status = body.transmission_sig === 'valid-sig' ? 'SUCCESS' : 'FAILURE';
        return new Response(JSON.stringify({ verification_status: status }), { status: 200 });
      }
      return new Response(JSON.stringify({}), { status: 200 });
    }) as typeof fetch);

    const rzOrder = await getPaymentProvider('razorpay').createCheckout({
      amountMinor: 800000,
      currency: 'INR',
      mode: 'test',
      customerEmail: 'a@b.in',
      customerName: 'Rohan',
      description: 'Pro Plan',
      returnUrl: 'https://example.com/ok',
      cancelUrl: 'https://example.com/cancel',
      idempotencyKey: 'idem_rz_1',
      credentials: { keyId: 'rzp_test_key', keySecret: 'rzp_test_sec' },
    });
    assert.equal(rzOrder.externalOrderId, 'order_rzp_99');
    assert.ok(rzOrder.paymentMethods.includes('upi'));
    assert.equal(rzOrder.currency, 'INR');

    const rzRefund = await getPaymentProvider('razorpay').handleRefund({
      externalPaymentId: 'pay_1',
      amountMinor: 800000,
      credentials: { keyId: 'rzp_test_key', keySecret: 'rzp_test_sec' },
      mode: 'test',
    });
    assert.equal(rzRefund.refundId, 'rfnd_1');

    const ppOrder = await getPaymentProvider('paypal').createCheckout({
      amountMinor: 4900,
      currency: 'USD',
      mode: 'test',
      customerEmail: 'a@b.com',
      customerName: 'Alex',
      description: 'Deposit',
      returnUrl: 'https://example.com/ok',
      cancelUrl: 'https://example.com/cancel',
      idempotencyKey: 'idem_pp_1',
      credentials: { clientId: 'pp_cid', clientSecret: 'pp_sec' },
    });
    assert.equal(ppOrder.externalOrderId, 'PP-ORD-1');
    assert.match(ppOrder.checkoutUrl || '', /sandbox\.paypal\.com/);

    const ppRaw = Buffer.from(JSON.stringify({ id: 'WH-PP-1', event_type: 'PAYMENT.CAPTURE.COMPLETED' }));
    assert.equal(
      await getPaymentProvider('paypal').verifyWebhookSignature({
        rawBody: ppRaw,
        headers: { 'paypal-transmission-sig': 'valid-sig', 'paypal-transmission-id': 'tx1', 'paypal-auth-algo': 'SHA256withRSA', 'paypal-cert-url': 'https://api.paypal.com/c', 'paypal-transmission-time': '2027-01-01T00:00:00Z' },
        credentials: { clientId: 'pp_cid', clientSecret: 'pp_sec', webhookId: 'WH_ID' },
        mode: 'test',
      }),
      true
    );
    assert.equal(
      await getPaymentProvider('paypal').verifyWebhookSignature({
        rawBody: ppRaw,
        headers: { 'paypal-transmission-sig': 'forged-sig' },
        credentials: { clientId: 'pp_cid', clientSecret: 'pp_sec', webhookId: 'WH_ID' },
        mode: 'test',
      }),
      false
    );

    // Override & restore hook works
    setPaymentProviderForTests('razorpay', {
      ...getPaymentProvider('razorpay'),
      handleRefund: async () => ({ refundId: 'mock_rf', status: 'ok', amountMinor: 100 }),
    });
    assert.equal((await getPaymentProvider('razorpay').handleRefund({ externalPaymentId: 'x', credentials: {}, mode: 'test' })).refundId, 'mock_rf');
    setPaymentProviderForTests('razorpay', null);
  } finally {
    setStripeAdapterForTests(null);
    setPaymentsFetchForTests(null);
  }
});

test('Step 8 Payments Unit: migration FORCE RLS, idempotent replay, LMS refund revocation, non-leakage & SW v19', () => {
  assert.ok(WORKFLOW_TRIGGER_TYPES.includes('subscription.cancelled'));

  const root = process.cwd();
  const sql = fs.readFileSync(path.join(root, 'server/migrations/0024_multi_gateway_payments.sql'), 'utf8');
  for (const tbl of ['payment_gateways', 'payment_webhook_events']) {
    assert.ok(sql.includes(`lp_v2.${tbl}`), `Missing table ${tbl}`);
    assert.ok(sql.includes(`'${tbl}'`), `Missing RLS table ${tbl}`);
  }
  assert.ok(sql.includes('payment_webhook_events_ws_prov_eid_uniq UNIQUE (workspace_id, provider, event_id)'));
  assert.ok(sql.includes('ENABLE ROW LEVEL SECURITY'));
  assert.ok(sql.includes('FORCE ROW LEVEL SECURITY'));
  assert.ok(sql.includes('REVOKE ALL ON'));

  const gwSrc = fs.readFileSync(path.join(root, 'server/src/payments/gateway-layer.ts'), 'utf8');
  assert.ok(gwSrc.includes('onConflictDoNothing'), 'Webhook processor must deduplicate duplicate event replays');
  assert.ok(gwSrc.includes("action: 'revoke'"), 'Refunds must revoke LMS course entitlements');
  assert.ok(gwSrc.includes('syncLmsEntitlementsBySubscriptionId'), 'Cancelled subscriptions must revoke LMS entitlements');

  const routeSrc = fs.readFileSync(path.join(root, 'server/src/routes/payments.ts'), 'utf8');
  assert.ok(routeSrc.includes('encryptSecret'));
  assert.ok(routeSrc.includes('hasCredentials: Boolean('));
  assert.ok(!routeSrc.includes('credentialsEncrypted: g.credentialsEncrypted'), 'Must never leak encrypted gateway credentials');

  const platUi = fs.readFileSync(path.join(root, 'platform-ui.js'), 'utf8');
  assert.ok(platUi.includes('font-variant-numeric:tabular-nums'));
  assert.ok(platUi.includes('Razorpay'));
  assert.ok(platUi.includes('PayPal'));

  const swText = fs.readFileSync(path.join(root, 'sw.js'), 'utf8');
  const swMatch = swText.match(/leadpulse-pwa-v(\d+)/);
  assert.ok(swMatch && Number(swMatch[1]) >= 19, 'Expected sw.js cache version >= v19');
});
