import crypto from 'node:crypto';
import { eq } from 'drizzle-orm';
import { getSystemDb, withTenantDb } from '../db/index.js';
import { orders, paymentWebhookEvents } from '../db/schema.js';
import { domainEvents } from '../events.js';
import { getStripeAdapter } from '../funnels/stripe-service.js';
import {
  syncLmsEntitlementsBySubscriptionId,
  syncLmsEntitlementsForOrderEvent,
} from '../lms/service.js';

export type PaymentGatewayName = 'stripe' | 'razorpay' | 'paypal';
export type PaymentMode = 'test' | 'live';
export type NormalizedPaymentEvent = 'payment.succeeded' | 'payment.refunded' | 'subscription.cancelled';

export const SUPPORTED_CURRENCIES = ['USD', 'INR', 'EUR', 'GBP', 'CAD', 'AUD', 'SGD', 'AED', 'JPY'] as const;
const ZERO_DECIMAL_CURRENCIES = new Set(['JPY']);

export function formatCurrencyAmount(amountMinor: number, currency = 'USD', locale = 'en-US'): string {
  const cur = String(currency || 'USD').toUpperCase();
  const safeLocale = cur === 'INR' && locale === 'en-US' ? 'en-IN' : locale;
  const value = ZERO_DECIMAL_CURRENCIES.has(cur) ? Math.round(amountMinor) : Number(amountMinor || 0) / 100;
  try {
    return new Intl.NumberFormat(safeLocale, {
      style: 'currency',
      currency: cur,
      minimumFractionDigits: ZERO_DECIMAL_CURRENCIES.has(cur) ? 0 : 2,
      maximumFractionDigits: ZERO_DECIMAL_CURRENCIES.has(cur) ? 0 : 2,
    }).format(value);
  } catch {
    return `${cur} ${value.toFixed(ZERO_DECIMAL_CURRENCIES.has(cur) ? 0 : 2)}`;
  }
}

export interface GatewayCredentials {
  // Stripe
  secretKey?: string;
  publishableKey?: string;
  webhookSecret?: string;
  stripeAccountId?: string;
  applePayDomains?: string[];
  // Razorpay
  keyId?: string;
  keySecret?: string;
  // PayPal
  clientId?: string;
  clientSecret?: string;
  webhookId?: string;
}

export interface CreateCheckoutInput {
  amountMinor: number;
  currency: string;
  mode: PaymentMode;
  customerEmail: string;
  customerName: string;
  description: string;
  returnUrl: string;
  cancelUrl: string;
  idempotencyKey: string;
  credentials: GatewayCredentials;
  metadata?: Record<string, string>;
}

export interface CreateCheckoutResult {
  provider: PaymentGatewayName;
  externalOrderId: string;
  clientSecret?: string | null;
  checkoutUrl?: string | null;
  publishableKey?: string;
  currency: string;
  amountMinor: number;
  mode: PaymentMode;
  paymentMethods: string[];
  walletConfig?: {
    applePayEnabled: boolean;
    googlePayEnabled: boolean;
    verifiedDomains: string[];
  };
}

export interface ParsedGatewayWebhookEvent {
  eventId: string;
  eventType: string;
  normalizedEvent: NormalizedPaymentEvent | null;
  externalOrderId?: string;
  externalPaymentId?: string;
  externalSubscriptionId?: string;
  amountMinor?: number;
  currency?: string;
}

export interface PaymentProvider {
  provider: PaymentGatewayName;
  createCheckout(input: CreateCheckoutInput): Promise<CreateCheckoutResult>;
  verifyWebhookSignature(params: {
    rawBody: Buffer;
    headers: Record<string, string | undefined>;
    credentials: GatewayCredentials;
    mode: PaymentMode;
  }): Promise<boolean>;
  parseWebhookEvent(payload: Record<string, any>): ParsedGatewayWebhookEvent;
  handleRefund(params: {
    externalPaymentId: string;
    amountMinor?: number;
    currency?: string;
    credentials: GatewayCredentials;
    mode: PaymentMode;
    reason?: string;
  }): Promise<{ refundId: string; status: string; amountMinor: number }>;
  syncSubscriptionStatus(params: {
    externalSubscriptionId: string;
    credentials: GatewayCredentials;
    mode: PaymentMode;
  }): Promise<{ status: 'active' | 'past_due' | 'cancelled' | 'paused' | 'trialing' }>;
}

export class PaymentNotConfiguredError extends Error {
  readonly code = 'PAYMENT_NOT_CONFIGURED';
  constructor(message: string) {
    super(message);
    this.name = 'PaymentNotConfiguredError';
  }
}

let fetchOverride: typeof fetch | null = null;
export function setPaymentsFetchForTests(fn: typeof fetch | null) {
  fetchOverride = fn;
}
const activeFetch = () => fetchOverride ?? globalThis.fetch;

export function verifyHmacSha256Hex(rawBody: Buffer | string, signature: string | undefined, secret: string | undefined): boolean {
  if (!signature || !secret) return false;
  const buf = Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(rawBody, 'utf8');
  const expected = crypto.createHmac('sha256', secret).update(buf).digest('hex');
  const cleanSig = signature.trim().toLowerCase();
  if (cleanSig.length !== expected.length) return false;
  try {
    return crypto.timingSafeEqual(Buffer.from(cleanSig, 'utf8'), Buffer.from(expected, 'utf8'));
  } catch {
    return false;
  }
}

// ==========================================
// 1. STRIPE (with Apple Pay / Google Pay Payment Element domain config)
// ==========================================
const stripeGatewayProvider: PaymentProvider = {
  provider: 'stripe',
  async createCheckout(input) {
    const adapter = getStripeAdapter();
    const cust = await adapter.createCustomer({
      email: input.customerEmail,
      name: input.customerName,
      stripeAccountId: input.credentials.stripeAccountId,
      metadata: input.metadata,
    });
    const pi = await adapter.createInitialPaymentIntent({
      amountCents: input.amountMinor,
      currency: input.currency.toLowerCase(),
      customerId: cust.id,
      automaticTaxEnabled: false,
      idempotencyKey: input.idempotencyKey,
      stripeAccountId: input.credentials.stripeAccountId,
      metadata: input.metadata || {},
    });
    const domains = input.credentials.applePayDomains || [];
    return {
      provider: 'stripe',
      externalOrderId: pi.id,
      clientSecret: pi.clientSecret,
      publishableKey: input.credentials.publishableKey,
      currency: input.currency.toUpperCase(),
      amountMinor: input.amountMinor,
      mode: input.mode,
      paymentMethods: ['card', 'apple_pay', 'google_pay'],
      walletConfig: {
        applePayEnabled: domains.length > 0,
        googlePayEnabled: true,
        verifiedDomains: domains,
      },
    };
  },
  async verifyWebhookSignature({ rawBody, headers, credentials }) {
    const sig = headers['stripe-signature'];
    const secret = credentials.webhookSecret || process.env.STRIPE_WEBHOOK_SECRET || '';
    if (!sig || !secret) return false;
    try {
      getStripeAdapter().constructWebhookEvent(rawBody, sig, secret);
      return true;
    } catch {
      return false;
    }
  },
  parseWebhookEvent(payload) {
    const type = String(payload?.type || '');
    const obj = payload?.data?.object || {};
    const normalized: NormalizedPaymentEvent | null =
      type === 'payment_intent.succeeded' || type === 'checkout.session.completed' || type === 'invoice.paid'
        ? 'payment.succeeded'
        : type === 'charge.refunded' || type === 'charge.dispute.created'
        ? 'payment.refunded'
        : type === 'customer.subscription.deleted'
        ? 'subscription.cancelled'
        : null;
    return {
      eventId: String(payload?.id || ''),
      eventType: type,
      normalizedEvent: normalized,
      externalOrderId: String(obj.payment_intent || obj.id || ''),
      externalPaymentId: String(obj.id || ''),
      externalSubscriptionId: typeof obj.subscription === 'string' ? obj.subscription : type.startsWith('customer.subscription.') ? String(obj.id || '') : undefined,
      amountMinor: Number(obj.amount_received ?? obj.amount_refunded ?? obj.amount ?? 0) || undefined,
      currency: typeof obj.currency === 'string' ? obj.currency.toUpperCase() : undefined,
    };
  },
  async handleRefund({ externalPaymentId, amountMinor, credentials }) {
    const key = credentials.secretKey || process.env.STRIPE_SECRET_KEY || '';
    if (!key) throw new PaymentNotConfiguredError('Stripe secret key missing for refund.');
    const body = new URLSearchParams({ payment_intent: externalPaymentId });
    if (amountMinor && amountMinor > 0) body.set('amount', String(Math.round(amountMinor)));
    const res = await activeFetch()('https://api.stripe.com/v1/refunds', {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/x-www-form-urlencoded' },
      body,
    });
    const data = (await res.json().catch(() => ({}))) as any;
    if (!res.ok) throw new Error(data?.error?.message || `Stripe refund failed (HTTP ${res.status})`);
    return { refundId: String(data.id), status: String(data.status || 'succeeded'), amountMinor: Number(data.amount || amountMinor || 0) };
  },
  async syncSubscriptionStatus({ externalSubscriptionId, credentials }) {
    const key = credentials.secretKey || process.env.STRIPE_SECRET_KEY || '';
    if (!key) throw new PaymentNotConfiguredError('Stripe secret key missing.');
    const res = await activeFetch()(`https://api.stripe.com/v1/subscriptions/${encodeURIComponent(externalSubscriptionId)}`, {
      headers: { Authorization: `Bearer ${key}` },
    });
    const data = (await res.json().catch(() => ({}))) as { status?: string };
    if (!res.ok) throw new Error(`Stripe subscription lookup failed (HTTP ${res.status})`);
    const st = String(data.status || '');
    return { status: st === 'active' ? 'active' : st === 'trialing' ? 'trialing' : st === 'past_due' ? 'past_due' : st === 'paused' ? 'paused' : 'cancelled' };
  },
};

// ==========================================
// 2. RAZORPAY (Orders, Subscriptions, UPI/Cards/Netbanking, INR, HMAC-SHA256)
// ==========================================
function razorpayAuthHeader(creds: GatewayCredentials): string {
  const keyId = (creds.keyId || '').trim();
  const keySecret = (creds.keySecret || '').trim();
  if (!keyId || !keySecret) throw new PaymentNotConfiguredError('Razorpay Key ID and Key Secret are required.');
  return `Basic ${Buffer.from(`${keyId}:${keySecret}`).toString('base64')}`;
}

const razorpayGatewayProvider: PaymentProvider = {
  provider: 'razorpay',
  async createCheckout(input) {
    const auth = razorpayAuthHeader(input.credentials);
    const currency = (input.currency || 'INR').toUpperCase();
    const res = await activeFetch()('https://api.razorpay.com/v1/orders', {
      method: 'POST',
      headers: { Authorization: auth, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        amount: Math.round(input.amountMinor),
        currency,
        receipt: input.idempotencyKey.slice(0, 40),
        notes: input.metadata || {},
      }),
    });
    const data = (await res.json().catch(() => ({}))) as { id?: string; error?: { description?: string } };
    if (!res.ok || !data.id) throw new Error(data?.error?.description || `Razorpay order creation failed (HTTP ${res.status})`);
    return {
      provider: 'razorpay',
      externalOrderId: data.id,
      publishableKey: input.credentials.keyId,
      currency,
      amountMinor: Math.round(input.amountMinor),
      mode: input.mode,
      paymentMethods: ['upi', 'card', 'netbanking', 'wallet'],
    };
  },
  async verifyWebhookSignature({ rawBody, headers, credentials }) {
    return verifyHmacSha256Hex(rawBody, headers['x-razorpay-signature'], credentials.webhookSecret);
  },
  parseWebhookEvent(payload) {
    const eventType = String(payload?.event || '');
    const payEntity = payload?.payload?.payment?.entity || {};
    const refundEntity = payload?.payload?.refund?.entity || {};
    const subEntity = payload?.payload?.subscription?.entity || {};
    const normalized: NormalizedPaymentEvent | null =
      eventType === 'payment.captured' || eventType === 'order.paid' || eventType === 'subscription.charged'
        ? 'payment.succeeded'
        : eventType === 'refund.processed' || eventType === 'payment.refunded' || eventType === 'payment.dispute.lost'
        ? 'payment.refunded'
        : eventType === 'subscription.cancelled' || eventType === 'subscription.halted'
        ? 'subscription.cancelled'
        : null;
    const eventId = String(payload?.id || payload?.event_id || `${eventType}:${payEntity.id || refundEntity.id || subEntity.id || ''}`);
    return {
      eventId,
      eventType,
      normalizedEvent: normalized,
      externalOrderId: String(payEntity.order_id || payload?.payload?.order?.entity?.id || ''),
      externalPaymentId: String(refundEntity.payment_id || payEntity.id || ''),
      externalSubscriptionId: subEntity.id ? String(subEntity.id) : undefined,
      amountMinor: Number(refundEntity.amount ?? payEntity.amount ?? 0) || undefined,
      currency: typeof payEntity.currency === 'string' ? payEntity.currency.toUpperCase() : 'INR',
    };
  },
  async handleRefund({ externalPaymentId, amountMinor, credentials, reason }) {
    const auth = razorpayAuthHeader(credentials);
    const res = await activeFetch()(`https://api.razorpay.com/v1/payments/${encodeURIComponent(externalPaymentId)}/refund`, {
      method: 'POST',
      headers: { Authorization: auth, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        ...(amountMinor && amountMinor > 0 ? { amount: Math.round(amountMinor) } : {}),
        ...(reason ? { notes: { reason } } : {}),
      }),
    });
    const data = (await res.json().catch(() => ({}))) as { id?: string; status?: string; amount?: number; error?: { description?: string } };
    if (!res.ok || !data.id) throw new Error(data?.error?.description || `Razorpay refund failed (HTTP ${res.status})`);
    return { refundId: data.id, status: data.status || 'processed', amountMinor: Number(data.amount || amountMinor || 0) };
  },
  async syncSubscriptionStatus({ externalSubscriptionId, credentials }) {
    const auth = razorpayAuthHeader(credentials);
    const res = await activeFetch()(`https://api.razorpay.com/v1/subscriptions/${encodeURIComponent(externalSubscriptionId)}`, {
      headers: { Authorization: auth },
    });
    const data = (await res.json().catch(() => ({}))) as { status?: string };
    if (!res.ok) throw new Error(`Razorpay subscription lookup failed (HTTP ${res.status})`);
    const st = String(data.status || '');
    return { status: st === 'active' || st === 'authenticated' ? 'active' : st === 'paused' ? 'paused' : st === 'pending' || st === 'halted' ? 'past_due' : 'cancelled' };
  },
};

// ==========================================
// 3. PAYPAL (Orders v2 API + verify-webhook-signature)
// ==========================================
function paypalBaseUrl(mode: PaymentMode): string {
  return mode === 'live' ? 'https://api-m.paypal.com' : 'https://api-m.sandbox.paypal.com';
}

async function getPayPalAccessToken(creds: GatewayCredentials, mode: PaymentMode): Promise<string> {
  if (!creds.clientId || !creds.clientSecret) {
    throw new PaymentNotConfiguredError('PayPal Client ID and Client Secret are required.');
  }
  const auth = Buffer.from(`${creds.clientId}:${creds.clientSecret}`).toString('base64');
  const res = await activeFetch()(`${paypalBaseUrl(mode)}/v1/oauth2/token`, {
    method: 'POST',
    headers: { Authorization: `Basic ${auth}`, 'Content-Type': 'application/x-www-form-urlencoded' },
    body: 'grant_type=client_credentials',
  });
  const data = (await res.json().catch(() => ({}))) as { access_token?: string };
  if (!res.ok || !data.access_token) throw new Error(`PayPal OAuth failed (HTTP ${res.status})`);
  return data.access_token;
}

const paypalGatewayProvider: PaymentProvider = {
  provider: 'paypal',
  async createCheckout(input) {
    const token = await getPayPalAccessToken(input.credentials, input.mode);
    const currency = input.currency.toUpperCase();
    const valStr = ZERO_DECIMAL_CURRENCIES.has(currency)
      ? String(Math.round(input.amountMinor))
      : (input.amountMinor / 100).toFixed(2);
    const res = await activeFetch()(`${paypalBaseUrl(input.mode)}/v2/checkout/orders`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        'PayPal-Request-Id': input.idempotencyKey,
      },
      body: JSON.stringify({
        intent: 'CAPTURE',
        purchase_units: [
          {
            description: input.description.slice(0, 120),
            amount: { currency_code: currency, value: valStr },
          },
        ],
        application_context: {
          return_url: input.returnUrl,
          cancel_url: input.cancelUrl,
        },
      }),
    });
    const data = (await res.json().catch(() => ({}))) as {
      id?: string;
      links?: Array<{ rel: string; href: string }>;
      message?: string;
    };
    if (!res.ok || !data.id) throw new Error(data?.message || `PayPal order creation failed (HTTP ${res.status})`);
    const approve = (data.links || []).find((l) => l.rel === 'approve')?.href || null;
    return {
      provider: 'paypal',
      externalOrderId: data.id,
      checkoutUrl: approve,
      currency,
      amountMinor: input.amountMinor,
      mode: input.mode,
      paymentMethods: ['paypal', 'card'],
    };
  },
  async verifyWebhookSignature({ rawBody, headers, credentials, mode }) {
    if (!credentials.webhookId || !credentials.clientId || !credentials.clientSecret) return false;
    const token = await getPayPalAccessToken(credentials, mode);
    let eventObj: unknown;
    try { eventObj = JSON.parse(rawBody.toString('utf8')); } catch { return false; }
    const res = await activeFetch()(`${paypalBaseUrl(mode)}/v1/notifications/verify-webhook-signature`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        auth_algo: headers['paypal-auth-algo'] || '',
        cert_url: headers['paypal-cert-url'] || '',
        transmission_id: headers['paypal-transmission-id'] || '',
        transmission_sig: headers['paypal-transmission-sig'] || '',
        transmission_time: headers['paypal-transmission-time'] || '',
        webhook_id: credentials.webhookId,
        webhook_event: eventObj,
      }),
    });
    const data = (await res.json().catch(() => ({}))) as { verification_status?: string };
    return res.ok && data.verification_status === 'SUCCESS';
  },
  parseWebhookEvent(payload) {
    const eventType = String(payload?.event_type || '');
    const resObj = payload?.resource || {};
    const normalized: NormalizedPaymentEvent | null =
      eventType === 'PAYMENT.CAPTURE.COMPLETED' || eventType === 'CHECKOUT.ORDER.APPROVED'
        ? 'payment.succeeded'
        : eventType === 'PAYMENT.CAPTURE.REFUNDED' || eventType === 'CUSTOMER.DISPUTE.RESOLVED'
        ? 'payment.refunded'
        : eventType === 'BILLING.SUBSCRIPTION.CANCELLED' || eventType === 'BILLING.SUBSCRIPTION.SUSPENDED'
        ? 'subscription.cancelled'
        : null;
    const rawVal = Number(resObj?.amount?.value || 0);
    const cur = String(resObj?.amount?.currency_code || 'USD').toUpperCase();
    return {
      eventId: String(payload?.id || ''),
      eventType,
      normalizedEvent: normalized,
      externalOrderId: String(resObj?.supplementary_data?.related_ids?.order_id || resObj?.id || ''),
      externalPaymentId: String(resObj?.id || ''),
      externalSubscriptionId: eventType.startsWith('BILLING.SUBSCRIPTION.') ? String(resObj?.id || '') : undefined,
      amountMinor: rawVal > 0 ? Math.round(ZERO_DECIMAL_CURRENCIES.has(cur) ? rawVal : rawVal * 100) : undefined,
      currency: cur,
    };
  },
  async handleRefund({ externalPaymentId, amountMinor, currency = 'USD', credentials, mode, reason }) {
    const token = await getPayPalAccessToken(credentials, mode);
    const cur = currency.toUpperCase();
    const res = await activeFetch()(`${paypalBaseUrl(mode)}/v2/payments/captures/${encodeURIComponent(externalPaymentId)}/refund`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        ...(amountMinor && amountMinor > 0
          ? { amount: { value: ZERO_DECIMAL_CURRENCIES.has(cur) ? String(Math.round(amountMinor)) : (amountMinor / 100).toFixed(2), currency_code: cur } }
          : {}),
        ...(reason ? { note_to_payer: reason.slice(0, 200) } : {}),
      }),
    });
    const data = (await res.json().catch(() => ({}))) as { id?: string; status?: string };
    if (!res.ok || !data.id) throw new Error(`PayPal refund failed (HTTP ${res.status})`);
    return { refundId: data.id, status: data.status || 'COMPLETED', amountMinor: amountMinor || 0 };
  },
  async syncSubscriptionStatus({ externalSubscriptionId, credentials, mode }) {
    const token = await getPayPalAccessToken(credentials, mode);
    const res = await activeFetch()(`${paypalBaseUrl(mode)}/v1/billing/subscriptions/${encodeURIComponent(externalSubscriptionId)}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    const data = (await res.json().catch(() => ({}))) as { status?: string };
    if (!res.ok) throw new Error(`PayPal subscription lookup failed (HTTP ${res.status})`);
    const st = String(data.status || '').toUpperCase();
    return { status: st === 'ACTIVE' ? 'active' : st === 'SUSPENDED' ? 'paused' : 'cancelled' };
  },
};

const providerMap = new Map<PaymentGatewayName, PaymentProvider>([
  ['stripe', stripeGatewayProvider],
  ['razorpay', razorpayGatewayProvider],
  ['paypal', paypalGatewayProvider],
]);

export function getPaymentProvider(name: PaymentGatewayName): PaymentProvider {
  return providerMap.get(name)!;
}

export function setPaymentProviderForTests(name: PaymentGatewayName, provider: PaymentProvider | null) {
  if (provider) {
    providerMap.set(name, provider);
    return;
  }
  if (name === 'stripe') providerMap.set('stripe', stripeGatewayProvider);
  else if (name === 'razorpay') providerMap.set('razorpay', razorpayGatewayProvider);
  else providerMap.set('paypal', paypalGatewayProvider);
}

/**
 * Idempotent unified webhook processor across Stripe, Razorpay & PayPal.
 * Deduplicates by (workspace_id, provider, event_id), emits unified domain events,
 * and automatically grants/revokes LMS course entitlements!
 */
export async function processUnifiedGatewayWebhook(params: {
  workspaceId: string;
  actorUserId: string;
  provider: PaymentGatewayName;
  payload: Record<string, any>;
  linkedOrderId?: string | null;
}) {
  const parsed = getPaymentProvider(params.provider).parseWebhookEvent(params.payload);
  if (!parsed.eventId) throw new Error('Webhook event ID missing.');

  const claimed = await withTenantDb({ userId: params.actorUserId, workspaceId: params.workspaceId }, async (tx) => {
    const ins = await tx
      .insert(paymentWebhookEvents)
      .values({
        workspaceId: params.workspaceId,
        provider: params.provider,
        eventId: parsed.eventId,
        eventType: parsed.eventType,
        normalizedEvent: parsed.normalizedEvent || 'ignored',
        orderId: params.linkedOrderId ?? null,
        payloadJson: params.payload,
      })
      .onConflictDoNothing({
        target: [paymentWebhookEvents.workspaceId, paymentWebhookEvents.provider, paymentWebhookEvents.eventId],
      })
      .returning();
    return ins.length > 0;
  });

  if (!claimed) {
    return { duplicate: true, eventId: parsed.eventId, normalizedEvent: parsed.normalizedEvent };
  }

  if (!parsed.normalizedEvent) {
    return { duplicate: false, eventId: parsed.eventId, normalizedEvent: null };
  }

  // Locate matching internal order if linkedOrderId or externalOrderId present
  let orderId = params.linkedOrderId ?? null;
  if (!orderId && parsed.externalOrderId) {
    const [found] = await getSystemDb()
      .select({ id: orders.id })
      .from(orders)
      .where(eq(orders.stripePaymentIntentId, parsed.externalOrderId))
      .limit(1);
    orderId = found?.id ?? null;
  }

  if (orderId) {
    if (parsed.normalizedEvent === 'payment.succeeded') {
      await getSystemDb().update(orders).set({ status: 'paid', updatedAt: new Date() }).where(eq(orders.id, orderId));
      await syncLmsEntitlementsForOrderEvent({
        workspaceId: params.workspaceId,
        actorUserId: params.actorUserId,
        orderId,
        action: 'grant',
        reason: `${params.provider}_payment_succeeded`,
      });
    } else if (parsed.normalizedEvent === 'payment.refunded') {
      await getSystemDb().update(orders).set({ status: 'refunded', updatedAt: new Date() }).where(eq(orders.id, orderId));
      await syncLmsEntitlementsForOrderEvent({
        workspaceId: params.workspaceId,
        actorUserId: params.actorUserId,
        orderId,
        action: 'revoke',
        reason: `${params.provider}_payment_refunded`,
      });
    }
  }

  if (parsed.normalizedEvent === 'subscription.cancelled' && parsed.externalSubscriptionId) {
    await syncLmsEntitlementsBySubscriptionId({
      stripeSubscriptionId: parsed.externalSubscriptionId,
      status: 'revoked',
      reason: `${params.provider}_subscription_cancelled`,
    });
  }

  await domainEvents.emit({
    type: parsed.normalizedEvent,
    workspaceId: params.workspaceId,
    actorUserId: params.actorUserId,
    entityType: orderId ? 'order' : 'payment_webhook',
    entityId: orderId || parsed.eventId,
    payload: {
      provider: params.provider,
      eventId: parsed.eventId,
      eventType: parsed.eventType,
      externalOrderId: parsed.externalOrderId,
      externalSubscriptionId: parsed.externalSubscriptionId,
      amountMinor: parsed.amountMinor,
      currency: parsed.currency,
    },
  });

  return { duplicate: false, eventId: parsed.eventId, normalizedEvent: parsed.normalizedEvent, orderId };
}
