import { Router, type NextFunction, type Request, type Response } from 'express';
import { and, asc, desc, eq } from 'drizzle-orm';
import { z } from 'zod';
import { decryptSecret, encryptSecret, generateOpaqueToken } from '../crypto.js';
import { getSystemDb, withTenantDb } from '../db/index.js';
import { paymentGateways, paymentWebhookEvents, workspaceMemberships } from '../db/schema.js';
import { getEnv } from '../env.js';
import { requireAuth, requireRole } from '../middleware/auth.js';
import {
  formatCurrencyAmount,
  getPaymentProvider,
  PaymentNotConfiguredError,
  processUnifiedGatewayWebhook,
  SUPPORTED_CURRENCIES,
  type GatewayCredentials,
  type PaymentGatewayName,
  type PaymentMode,
} from '../payments/gateway-layer.js';
import { syncLmsEntitlementsForOrderEvent } from '../lms/service.js';
import { domainEvents } from '../events.js';

const uuidParam = z.string().uuid();
const parseUuid = (v: unknown) => {
  const r = uuidParam.safeParse(v);
  return r.success ? r.data : null;
};

const gatewayUpsertSchema = z.object({
  provider: z.enum(['stripe', 'razorpay', 'paypal']),
  displayName: z.string().trim().max(100).default(''),
  mode: z.enum(['test', 'live']).default('test'),
  currency: z.enum(SUPPORTED_CURRENCIES).default('USD'),
  isDefault: z.boolean().default(false),
  enabled: z.boolean().default(true),
  applePayDomains: z.array(z.string().trim().min(3).max(160)).max(20).optional().default([]),
  credentials: z
    .object({
      secretKey: z.string().trim().optional(),
      publishableKey: z.string().trim().optional(),
      webhookSecret: z.string().trim().optional(),
      stripeAccountId: z.string().trim().optional(),
      keyId: z.string().trim().optional(),
      keySecret: z.string().trim().optional(),
      clientId: z.string().trim().optional(),
      clientSecret: z.string().trim().optional(),
      webhookId: z.string().trim().optional(),
    })
    .optional(),
});

const checkoutSchema = z.object({
  provider: z.enum(['stripe', 'razorpay', 'paypal']).optional(),
  workspaceId: z.string().uuid().optional(),
  amountMinor: z.coerce.number().int().min(100).max(100_000_000),
  currency: z.enum(SUPPORTED_CURRENCIES).optional(),
  customerEmail: z.string().trim().email().default('buyer@example.com'),
  customerName: z.string().trim().min(1).max(120).default('Customer'),
  description: z.string().trim().max(160).default('LeadPulse Checkout'),
  returnUrl: z.string().url().optional(),
  cancelUrl: z.string().url().optional(),
});

function parseCreds(enc: string | null | undefined, masterKey: string): GatewayCredentials {
  if (!enc) return {};
  try {
    return JSON.parse(decryptSecret(enc, masterKey)) as GatewayCredentials;
  } catch {
    return {};
  }
}

function headerMap(req: Request): Record<string, string | undefined> {
  const out: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(req.headers)) {
    out[k.toLowerCase()] = Array.isArray(v) ? v[0] : v;
  }
  return out;
}

/**
 * Public Razorpay & PayPal Webhook Endpoints (raw body MUST mount before express.json()).
 */
export function createPaymentsPublicRouter() {
  const router = Router();

  const handleGatewayWebhook = (provider: 'razorpay' | 'paypal') => async (req: Request, res: Response, next: NextFunction) => {
    try {
      const rawBuf = Buffer.isBuffer(req.body)
        ? req.body
        : Buffer.from(typeof req.body === 'string' ? req.body : JSON.stringify(req.body || {}), 'utf8');
      let payload: Record<string, any>;
      try { payload = JSON.parse(rawBuf.toString('utf8')); } catch { return void res.status(400).json({ error: 'Invalid JSON.' }); }

      const wsQuery = parseUuid(req.query.workspaceId);
      const sysDb = getSystemDb();
      const rows = wsQuery
        ? await sysDb.select().from(paymentGateways).where(and(eq(paymentGateways.workspaceId, wsQuery), eq(paymentGateways.provider, provider)))
        : await sysDb.select().from(paymentGateways).where(and(eq(paymentGateways.provider, provider), eq(paymentGateways.enabled, true)));

      if (!rows.length) return void res.status(404).json({ error: `No enabled ${provider} gateway configured.` });

      const encKey = getEnv().ENCRYPTION_MASTER_KEY;
      const headers = headerMap(req);
      const adapter = getPaymentProvider(provider);
      let matched: typeof rows[0] | null = null;
      for (const gw of rows) {
        const creds = parseCreds(gw.credentialsEncrypted, encKey);
        const ok = await adapter.verifyWebhookSignature({ rawBody: rawBuf, headers, credentials: creds, mode: gw.mode as PaymentMode });
        if (ok) {
          matched = gw;
          break;
        }
      }
      if (!matched) {
        return void res.status(401).json({ error: `Invalid ${provider} webhook signature.` });
      }

      const [ownerMember] = await sysDb
        .select({ userId: workspaceMemberships.userId })
        .from(workspaceMemberships)
        .where(eq(workspaceMemberships.workspaceId, matched.workspaceId))
        .orderBy(asc(workspaceMemberships.createdAt))
        .limit(1);
      if (!ownerMember) return void res.status(500).json({ error: 'Workspace owner missing.' });

      const result = await processUnifiedGatewayWebhook({
        workspaceId: matched.workspaceId,
        actorUserId: ownerMember.userId,
        provider,
        payload,
      });
      res.status(200).json({ ok: true, ...result });
    } catch (err) {
      next(err);
    }
  };

  router.post('/api/webhooks/razorpay', handleGatewayWebhook('razorpay'));
  router.post('/api/webhooks/paypal', handleGatewayWebhook('paypal'));

  return router;
}

/**
 * Authenticated Admin Multi-Gateway Payment Layer Router (Platform Settings + Checkout/Refund).
 */
export function createPaymentsAdminRouter(
  apiRateLimit: (req: Request, res: Response, next: NextFunction) => void | Promise<void>
) {
  const router = Router();
  router.use(apiRateLimit, requireAuth);

  router.get('/payments/gateways', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const auth = req.auth!;
      const rows = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, (tx) =>
        tx.select().from(paymentGateways).where(eq(paymentGateways.workspaceId, auth.workspaceId)).orderBy(desc(paymentGateways.isDefault), asc(paymentGateways.provider))
      );
      res.json({
        supportedCurrencies: SUPPORTED_CURRENCIES,
        gateways: rows.map((g) => ({
          id: g.id,
          provider: g.provider,
          displayName: g.displayName || g.provider,
          mode: g.mode,
          currency: g.currency,
          sampleFormatted: formatCurrencyAmount(g.currency === 'JPY' ? 8000 : g.currency === 'INR' ? 800000 : 9700, g.currency),
          hasCredentials: Boolean(g.credentialsEncrypted),
          applePayDomains: g.applePayDomainsJson,
          isDefault: g.isDefault,
          enabled: g.enabled,
          updatedAt: g.updatedAt,
        })),
      });
    } catch (err) {
      next(err);
    }
  });

  router.post('/payments/gateways', requireRole('owner', 'admin'), async (req: Request, res: Response, next: NextFunction) => {
    try {
      const parsed = gatewayUpsertSchema.safeParse(req.body);
      if (!parsed.success) return void res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid gateway configuration.' });
      const d = parsed.data;
      const auth = req.auth!;
      const encKey = getEnv().ENCRYPTION_MASTER_KEY;

      const [saved] = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, async (tx) => {
        if (d.isDefault) {
          await tx
            .update(paymentGateways)
            .set({ isDefault: false, updatedAt: new Date() })
            .where(eq(paymentGateways.workspaceId, auth.workspaceId));
        }

        const [existing] = await tx
          .select()
          .from(paymentGateways)
          .where(and(eq(paymentGateways.workspaceId, auth.workspaceId), eq(paymentGateways.provider, d.provider), eq(paymentGateways.mode, d.mode)))
          .limit(1);

        const prevCreds = parseCreds(existing?.credentialsEncrypted, encKey);
        const mergedCreds: GatewayCredentials = {
          ...prevCreds,
          ...(d.credentials
            ? Object.fromEntries(Object.entries(d.credentials).filter(([, v]) => typeof v === 'string' && v.trim() !== ''))
            : {}),
          ...(d.applePayDomains?.length ? { applePayDomains: d.applePayDomains } : {}),
        };
        const hasAnyCred = Object.keys(mergedCreds).length > 0;
        const enc = hasAnyCred ? encryptSecret(JSON.stringify(mergedCreds), encKey) : existing?.credentialsEncrypted ?? null;

        return tx
          .insert(paymentGateways)
          .values({
            workspaceId: auth.workspaceId,
            provider: d.provider,
            displayName: d.displayName || `${d.provider[0].toUpperCase()}${d.provider.slice(1)} (${d.mode})`,
            mode: d.mode,
            currency: d.currency,
            credentialsEncrypted: enc,
            applePayDomainsJson: d.applePayDomains || [],
            isDefault: d.isDefault,
            enabled: d.enabled,
          })
          .onConflictDoUpdate({
            target: [paymentGateways.workspaceId, paymentGateways.provider, paymentGateways.mode],
            set: {
              displayName: d.displayName || `${d.provider[0].toUpperCase()}${d.provider.slice(1)} (${d.mode})`,
              currency: d.currency,
              credentialsEncrypted: enc,
              applePayDomainsJson: d.applePayDomains || [],
              isDefault: d.isDefault,
              enabled: d.enabled,
              updatedAt: new Date(),
            },
          })
          .returning();
      });

      res.status(201).json({
        gateway: {
          id: saved.id,
          provider: saved.provider,
          displayName: saved.displayName,
          mode: saved.mode,
          currency: saved.currency,
          hasCredentials: Boolean(saved.credentialsEncrypted),
          applePayDomains: saved.applePayDomainsJson,
          isDefault: saved.isDefault,
          enabled: saved.enabled,
        },
      });
    } catch (err) {
      next(err);
    }
  });

  router.delete('/payments/gateways/:id', requireRole('owner', 'admin'), async (req: Request, res: Response, next: NextFunction) => {
    try {
      const id = parseUuid(req.params.id);
      if (!id) return void res.status(400).json({ error: 'Invalid gateway ID.' });
      const auth = req.auth!;
      await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, (tx) =>
        tx.delete(paymentGateways).where(and(eq(paymentGateways.id, id), eq(paymentGateways.workspaceId, auth.workspaceId)))
      );
      res.json({ ok: true });
    } catch (err) {
      next(err);
    }
  });

  router.post('/payments/checkout', requireRole('owner', 'admin', 'manager', 'agent'), async (req: Request, res: Response, next: NextFunction) => {
    try {
      const parsed = checkoutSchema.safeParse(req.body);
      if (!parsed.success) return void res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid checkout payload.' });
      const d = parsed.data;
      const auth = req.auth!;
      const rows = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, (tx) =>
        tx.select().from(paymentGateways).where(and(eq(paymentGateways.workspaceId, auth.workspaceId), eq(paymentGateways.enabled, true))).orderBy(desc(paymentGateways.isDefault))
      );
      const gw = (d.provider ? rows.find((r) => r.provider === d.provider) : rows[0]) || null;
      if (!gw) {
        return void res.status(400).json({ error: 'No enabled payment gateway found. Configure Stripe, Razorpay, or PayPal in Platform Settings.' });
      }
      const creds = parseCreds(gw.credentialsEncrypted, getEnv().ENCRYPTION_MASTER_KEY);
      const appOrigin = getEnv().APP_ORIGIN;
      const result = await getPaymentProvider(gw.provider as PaymentGatewayName).createCheckout({
        amountMinor: d.amountMinor,
        currency: d.currency || gw.currency,
        mode: gw.mode as PaymentMode,
        customerEmail: d.customerEmail,
        customerName: d.customerName,
        description: d.description,
        returnUrl: d.returnUrl || `${appOrigin}/?payment=success`,
        cancelUrl: d.cancelUrl || `${appOrigin}/?payment=cancelled`,
        idempotencyKey: `lp_${generateOpaqueToken(10)}`,
        credentials: { ...creds, applePayDomains: gw.applePayDomainsJson },
        metadata: { workspaceId: auth.workspaceId },
      });
      res.status(201).json({ checkout: result, formattedAmount: formatCurrencyAmount(result.amountMinor, result.currency) });
    } catch (err) {
      if (err instanceof PaymentNotConfiguredError) return void res.status(400).json({ error: err.message });
      next(err);
    }
  });

  router.post('/payments/refund', requireRole('owner', 'admin'), async (req: Request, res: Response, next: NextFunction) => {
    try {
      const provider = String(req.body?.provider || '') as PaymentGatewayName;
      const externalPaymentId = String(req.body?.externalPaymentId || '').trim();
      const orderId = parseUuid(req.body?.orderId);
      if (!['stripe', 'razorpay', 'paypal'].includes(provider) || !externalPaymentId) {
        return void res.status(400).json({ error: 'Valid provider and externalPaymentId required.' });
      }
      const auth = req.auth!;
      const [gw] = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, (tx) =>
        tx.select().from(paymentGateways).where(and(eq(paymentGateways.workspaceId, auth.workspaceId), eq(paymentGateways.provider, provider), eq(paymentGateways.enabled, true))).orderBy(desc(paymentGateways.isDefault)).limit(1)
      );
      if (!gw) return void res.status(404).json({ error: `No enabled ${provider} gateway found.` });
      const creds = parseCreds(gw.credentialsEncrypted, getEnv().ENCRYPTION_MASTER_KEY);
      const refund = await getPaymentProvider(provider).handleRefund({
        externalPaymentId,
        amountMinor: req.body?.amountMinor ? Number(req.body.amountMinor) : undefined,
        currency: req.body?.currency || gw.currency,
        credentials: creds,
        mode: gw.mode as PaymentMode,
        reason: typeof req.body?.reason === 'string' ? req.body.reason : undefined,
      });

      if (orderId) {
        await syncLmsEntitlementsForOrderEvent({
          workspaceId: auth.workspaceId,
          actorUserId: auth.userId,
          orderId,
          action: 'revoke',
          reason: `${provider}_manual_refund`,
        });
      }
      await domainEvents.emit({
        type: 'payment.refunded',
        workspaceId: auth.workspaceId,
        actorUserId: auth.userId,
        entityType: orderId ? 'order' : 'refund',
        entityId: orderId || refund.refundId,
        payload: { provider, externalPaymentId, refundId: refund.refundId, amountMinor: refund.amountMinor },
      });
      res.json({ refund });
    } catch (err) {
      if (err instanceof PaymentNotConfiguredError) return void res.status(400).json({ error: err.message });
      next(err);
    }
  });

  router.get('/payments/webhook-events', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const auth = req.auth!;
      const rows = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, (tx) =>
        tx.select().from(paymentWebhookEvents).where(eq(paymentWebhookEvents.workspaceId, auth.workspaceId)).orderBy(desc(paymentWebhookEvents.createdAt)).limit(40)
      );
      res.json({ events: rows });
    } catch (err) {
      next(err);
    }
  });

  return router;
}
