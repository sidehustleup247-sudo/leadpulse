import Stripe from 'stripe';

export interface StripeClientAdapter {
  createConnectAuthorizeUrl(params: { state: string; redirectUri: string }): string;
  exchangeOAuthCode(code: string): Promise<{
    stripeAccountId: string;
    accessToken: string;
    refreshToken: string;
    publishableKey: string;
    scope: string;
    livemode: boolean;
  }>;
  createCustomer(params: {
    email: string;
    name: string;
    stripeAccountId?: string;
    metadata?: Record<string, string>;
  }): Promise<{ id: string }>;
  createInitialPaymentIntent(params: {
    amountCents: number;
    currency: string;
    customerId: string;
    paymentMethodId?: string;
    automaticTaxEnabled: boolean;
    idempotencyKey: string;
    stripeAccountId?: string;
    confirmNow?: boolean;
    metadata: Record<string, string>;
  }): Promise<{
    id: string;
    clientSecret: string | null;
    status: string;
    paymentMethodId: string | null;
  }>;
  createOffSessionUpsellCharge(params: {
    amountCents: number;
    currency: string;
    customerId: string;
    paymentMethodId: string;
    idempotencyKey: string;
    stripeAccountId?: string;
    metadata: Record<string, string>;
  }): Promise<{
    id: string;
    status: string;
  }>;
  createSubscription(params: {
    customerId: string;
    stripePriceId: string;
    trialDays?: number;
    stripeCouponId?: string;
    automaticTaxEnabled: boolean;
    idempotencyKey: string;
    stripeAccountId?: string;
    metadata: Record<string, string>;
  }): Promise<{
    id: string;
    status: string;
    latestPaymentIntentId: string | null;
    clientSecret: string | null;
  }>;
  constructWebhookEvent(rawBody: Buffer, signature: string, webhookSecret: string): Stripe.Event;
}

class RealStripeAdapter implements StripeClientAdapter {
  private getClient(): Stripe {
    const key = (process.env.STRIPE_SECRET_KEY || '').trim();
    if (!key) {
      throw new Error('Stripe is not configured. Set STRIPE_SECRET_KEY in .env (test key sk_test_... for test mode).');
    }
    return new Stripe(key);
  }

  createConnectAuthorizeUrl(params: { state: string; redirectUri: string }): string {
    const clientId = (process.env.STRIPE_CLIENT_ID || '').trim();
    if (!clientId) {
      throw new Error('Stripe Connect OAuth requires STRIPE_CLIENT_ID in .env.');
    }
    const qs = new URLSearchParams({
      response_type: 'code',
      client_id: clientId,
      scope: 'read_write',
      state: params.state,
      redirect_uri: params.redirectUri,
    });
    return `https://connect.stripe.com/oauth/authorize?${qs.toString()}`;
  }

  async exchangeOAuthCode(code: string) {
    const stripe = this.getClient();
    const res = await stripe.oauth.token({ grant_type: 'authorization_code', code });
    return {
      stripeAccountId: res.stripe_user_id || '',
      accessToken: res.access_token || '',
      refreshToken: res.refresh_token || '',
      publishableKey: res.stripe_publishable_key || '',
      scope: res.scope || 'read_write',
      livemode: Boolean(res.livemode),
    };
  }

  async createCustomer(params: {
    email: string;
    name: string;
    stripeAccountId?: string;
    metadata?: Record<string, string>;
  }) {
    const stripe = this.getClient();
    const opts = params.stripeAccountId ? { stripeAccount: params.stripeAccountId } : undefined;
    const customer = await stripe.customers.create(
      { email: params.email || undefined, name: params.name || undefined, metadata: params.metadata },
      opts
    );
    return { id: customer.id };
  }

  async createInitialPaymentIntent(params: {
    amountCents: number;
    currency: string;
    customerId: string;
    paymentMethodId?: string;
    automaticTaxEnabled: boolean;
    idempotencyKey: string;
    stripeAccountId?: string;
    confirmNow?: boolean;
    metadata: Record<string, string>;
  }) {
    const stripe = this.getClient();
    const pi = await stripe.paymentIntents.create(
      {
        amount: params.amountCents,
        currency: params.currency.toLowerCase(),
        customer: params.customerId,
        setup_future_usage: 'off_session', // Saves PaymentMethod for 1-Click OTO Upsells!
        ...(params.paymentMethodId ? { payment_method: params.paymentMethodId } : {}),
        ...(params.confirmNow && params.paymentMethodId ? { confirm: true, return_url: process.env.APP_ORIGIN || 'http://127.0.0.1:8080' } : {}),
        ...(params.automaticTaxEnabled ? { automatic_tax: { enabled: true } } : {}),
        metadata: params.metadata,
      },
      {
        idempotencyKey: params.idempotencyKey,
        ...(params.stripeAccountId ? { stripeAccount: params.stripeAccountId } : {}),
      }
    );
    return {
      id: pi.id,
      clientSecret: pi.client_secret,
      status: pi.status,
      paymentMethodId: typeof pi.payment_method === 'string' ? pi.payment_method : pi.payment_method?.id ?? null,
    };
  }

  async createOffSessionUpsellCharge(params: {
    amountCents: number;
    currency: string;
    customerId: string;
    paymentMethodId: string;
    idempotencyKey: string;
    stripeAccountId?: string;
    metadata: Record<string, string>;
  }) {
    const stripe = this.getClient();
    const pi = await stripe.paymentIntents.create(
      {
        amount: params.amountCents,
        currency: params.currency.toLowerCase(),
        customer: params.customerId,
        payment_method: params.paymentMethodId,
        off_session: true,
        confirm: true,
        metadata: params.metadata,
      },
      {
        idempotencyKey: params.idempotencyKey,
        ...(params.stripeAccountId ? { stripeAccount: params.stripeAccountId } : {}),
      }
    );
    return { id: pi.id, status: pi.status };
  }

  async createSubscription(params: {
    customerId: string;
    stripePriceId: string;
    trialDays?: number;
    stripeCouponId?: string;
    automaticTaxEnabled: boolean;
    idempotencyKey: string;
    stripeAccountId?: string;
    metadata: Record<string, string>;
  }) {
    const stripe = this.getClient();
    const sub = await stripe.subscriptions.create(
      {
        customer: params.customerId,
        items: [{ price: params.stripePriceId }],
        ...(params.trialDays && params.trialDays > 0 ? { trial_period_days: params.trialDays } : {}),
        ...(params.stripeCouponId ? { discounts: [{ coupon: params.stripeCouponId }] } : {}),
        ...(params.automaticTaxEnabled ? { automatic_tax: { enabled: true } } : {}),
        payment_behavior: 'default_incomplete',
        payment_settings: { save_default_payment_method: 'on_subscription' },
        expand: ['latest_invoice.payment_intent'],
        metadata: params.metadata,
      },
      {
        idempotencyKey: params.idempotencyKey,
        ...(params.stripeAccountId ? { stripeAccount: params.stripeAccountId } : {}),
      }
    );
    const inv = sub.latest_invoice as (Stripe.Invoice & { payment_intent?: Stripe.PaymentIntent | string | null }) | null;
    const pi = inv && typeof inv.payment_intent === 'object' ? inv.payment_intent : null;
    return {
      id: sub.id,
      status: sub.status,
      latestPaymentIntentId: pi?.id ?? (typeof inv?.payment_intent === 'string' ? inv.payment_intent : null),
      clientSecret: pi?.client_secret ?? null,
    };
  }

  constructWebhookEvent(rawBody: Buffer, signature: string, webhookSecret: string): Stripe.Event {
    // Signature check only needs the raw body, signature header, and webhook secret
    const dummy = new Stripe(process.env.STRIPE_SECRET_KEY || 'sk_test_webhook_verify_only');
    return dummy.webhooks.constructEvent(rawBody, signature, webhookSecret);
  }
}

let activeAdapter: StripeClientAdapter = new RealStripeAdapter();

export function getStripeAdapter(): StripeClientAdapter {
  return activeAdapter;
}

/**
 * Allows automated integration tests to inject a deterministic Stripe test adapter
 * without ever faking live production payment paths.
 */
export function setStripeAdapterForTests(adapter: StripeClientAdapter | null) {
  activeAdapter = adapter || new RealStripeAdapter();
}
