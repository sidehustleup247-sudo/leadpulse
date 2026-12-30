import { Router, type NextFunction, type Request, type Response } from 'express';
import { and, asc, desc, eq, ilike, isNull, or, sql, type SQL } from 'drizzle-orm';
import { z } from 'zod';
import { encryptSecret, generateOpaqueToken, sha256Hex } from '../crypto.js';
import { getSystemDb, withTenantDb } from '../db/index.js';
import {
  abExperiments,
  abVariants,
  activities,
  contacts,
  coupons,
  funnels,
  funnelSteps,
  opportunities,
  orderItems,
  orders,
  pipelines,
  pipelineStages,
  prices,
  products,
  stripeAccounts,
  workspaceMemberships,
} from '../db/schema.js';
import { getEnv } from '../env.js';
import { domainEvents } from '../events.js';
import { requireAuth, requireRole } from '../middleware/auth.js';
import { ensureWorkspaceCrmDefaults } from '../crm/bootstrap.js';
import { normalizeEmail, normalizePhoneE164, splitFullName } from '../crm/normalize.js';
import { computeVariantStats, selectStickyVariant } from '../funnels/ab.js';
import {
  buildDefaultFunnelStepsAst,
  calculateOrderTotals,
  pageAstSchema,
} from '../funnels/pricing.js';
import { getStripeAdapter } from '../funnels/stripe-service.js';
import {
  syncLmsEntitlementsBySubscriptionId,
  syncLmsEntitlementsForOrderEvent,
} from '../lms/service.js';
import { createRedisRateLimiter, getRedis } from '../redis.js';
import { slugify } from '../validation.js';
import { MIGRATED_PRESET_TEMPLATES, generateFunnelBlueprint } from '../funnels/templates.js';

const uuidParam = z.string().uuid();
const parseUuid = (v: unknown) => {
  const r = uuidParam.safeParse(v);
  return r.success ? r.data : null;
};

function escHtml(str: string): string {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

const STEP_TYPES = [
  'opt_in',
  'sales_vsl',
  'quiz_form',
  'order_form',
  'order_bump',
  'upsell_oto',
  'downsell',
  'thank_you',
] as const;

const productCreateSchema = z.object({
  name: z.string().trim().min(1).max(160),
  description: z.string().trim().max(600).default(''),
  productType: z.enum(['main', 'order_bump', 'upsell', 'downsell']).default('main'),
  unitAmountCents: z.coerce.number().int().min(0).max(100_000_000),
  currency: z.string().trim().length(3).transform((v) => v.toUpperCase()).default('USD'),
  billingInterval: z.enum(['one_time', 'month', 'year']).default('one_time'),
  trialDays: z.coerce.number().int().min(0).max(365).default(0),
  taxBehavior: z.enum(['exclusive', 'inclusive', 'unspecified']).default('exclusive'),
  taxCode: z.string().trim().max(40).default('txcd_10000000'),
});

const couponCreateSchema = z.object({
  code: z.string().trim().min(2).max(40).transform((v) => v.toUpperCase()),
  discountType: z.enum(['percent', 'fixed']).default('percent'),
  percentOff: z.coerce.number().int().min(1).max(100).optional(),
  amountOffCents: z.coerce.number().int().min(1).max(100_000_000).optional(),
  maxRedemptions: z.coerce.number().int().min(1).max(1_000_000).optional(),
  expiresAt: z.string().datetime().optional(),
});

const funnelCreateSchema = z.object({
  name: z.string().trim().min(1).max(160),
  category: z.string().trim().min(1).max(120).default('General'),
  description: z.string().trim().max(600).default(''),
  accentColor: z.string().trim().regex(/^#[0-9a-fA-F]{3,8}$/).default('#2563eb'),
  stripeTaxEnabled: z.boolean().default(false),
  templateId: z.string().uuid().optional(),
  brandName: z.string().trim().max(120).optional(),
  autoGenerateCategory: z.boolean().optional().default(false),
});

const stepCreateSchema = z.object({
  name: z.string().trim().min(1).max(120),
  slug: z.string().trim().min(1).max(80).optional(),
  stepType: z.enum(STEP_TYPES).default('opt_in'),
  position: z.coerce.number().int().min(0).max(100).optional(),
  pageAst: pageAstSchema.optional(),
  formId: z.string().uuid().nullable().optional(),
  mainProductId: z.string().uuid().nullable().optional(),
  mainPriceId: z.string().uuid().nullable().optional(),
  bumpProductId: z.string().uuid().nullable().optional(),
  bumpPriceId: z.string().uuid().nullable().optional(),
  nextStepId: z.string().uuid().nullable().optional(),
  acceptStepId: z.string().uuid().nullable().optional(),
  declineStepId: z.string().uuid().nullable().optional(),
});

const stepUpdateSchema = stepCreateSchema.partial();

const experimentCreateSchema = z.object({
  funnelId: z.string().uuid(),
  funnelStepId: z.string().uuid(),
  name: z.string().trim().min(2).max(120),
  variantAName: z.string().trim().min(1).max(80).default('Control (A)'),
  variantBName: z.string().trim().min(1).max(80).default('Variant B'),
  weightA: z.coerce.number().int().min(1).max(1000).default(50),
  weightB: z.coerce.number().int().min(1).max(1000).default(50),
  variantBHeadline: z.string().trim().max(240).optional(),
});

const checkoutSchema = z.object({
  funnelStepId: z.string().uuid(),
  abVariantId: z.string().uuid().optional().nullable(),
  includeBump: z.boolean().optional().default(false),
  couponCode: z.string().trim().max(40).optional().default(''),
  customerName: z.string().trim().min(1).max(160),
  customerEmail: z.string().trim().email().max(180),
  customerPhone: z.string().trim().max(60).optional().default(''),
  paymentMethodId: z.string().trim().max(120).optional(),
  confirmNow: z.boolean().optional().default(false),
  idempotencyKey: z.string().trim().max(120).optional(),
  hiddenFields: z.record(z.string()).optional().default({}),
});

const upsellSchema = z.object({
  parentOrderId: z.string().uuid(),
  funnelStepId: z.string().uuid(),
  abVariantId: z.string().uuid().optional().nullable(),
  idempotencyKey: z.string().trim().max(120).optional(),
});

/**
 * Seeds DEFAULT_PRESETS from presets.js into lp_v2.funnels as searchable templates once per workspace.
 */
async function ensureWorkspaceTemplates(
  tx: Parameters<Parameters<typeof withTenantDb>[1]>[0],
  workspaceId: string
) {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${'templates:' + workspaceId}))`);
  const existing = await tx
    .select({ id: funnels.id })
    .from(funnels)
    .where(and(eq(funnels.workspaceId, workspaceId), eq(funnels.isTemplate, true), isNull(funnels.deletedAt)))
    .limit(1);
  if (existing.length > 0) return;

  for (const preset of MIGRATED_PRESET_TEMPLATES) {
    const tSlug = `tpl-${slugify(preset.slug || preset.category, 'tpl')}-${workspaceId.slice(0, 6)}`;
    const [tpl] = await tx
      .insert(funnels)
      .values({
        workspaceId,
        slug: tSlug,
        name: `${preset.category} Funnel Template`,
        category: preset.category,
        description: preset.subheadline || preset.headline,
        accentColor: preset.accentColor,
        status: 'draft',
        isTemplate: true,
        templateTagsJson: preset.tags,
        legacyPresetId: preset.id,
      })
      .returning();

    const stepAsts = buildDefaultFunnelStepsAst({
      category: preset.category,
      brandName: preset.brandName,
      headline: preset.headline,
      subheadline: preset.subheadline,
      ctaText: preset.ctaText,
      accentColor: preset.accentColor,
    });
    await tx.insert(funnelSteps).values(
      stepAsts.map((s, i) => ({
        workspaceId,
        funnelId: tpl.id,
        slug: s.slug,
        name: s.name,
        stepType: s.stepType,
        position: i,
        pageAstJson: s.pageAstJson,
      }))
    );
  }
}

async function applyPaidOrderEffects(params: {
  workspaceId: string;
  actorUserId: string;
  orderId: string;
  stripeEventId?: string;
  paymentMethodId?: string | null;
}) {
  return withTenantDb({ userId: params.actorUserId, workspaceId: params.workspaceId }, async (tx) => {
    const [ord] = await tx.select().from(orders).where(eq(orders.id, params.orderId)).limit(1);
    if (!ord) return null;

    // Webhook replay idempotency guard
    const seen = Array.isArray(ord.processedEventIdsJson) ? ord.processedEventIdsJson : [];
    if (params.stripeEventId && seen.includes(params.stripeEventId)) {
      return { order: ord, deduplicated: true };
    }

    const nextSeen = params.stripeEventId ? [...seen, params.stripeEventId].slice(-30) : seen;
    const wasAlreadyPaid = ord.status === 'paid';
    const [updated] = await tx
      .update(orders)
      .set({
        status: 'paid',
        stripePaymentMethodId: params.paymentMethodId || ord.stripePaymentMethodId,
        stripeLastEventId: params.stripeEventId || ord.stripeLastEventId,
        processedEventIdsJson: nextSeen,
        updatedAt: new Date(),
      })
      .where(eq(orders.id, ord.id))
      .returning();

    if (!wasAlreadyPaid) {
      // Update funnel step conversion & revenue stats
      if (ord.funnelStepId) {
        await tx
          .update(funnelSteps)
          .set({
            conversionsCount: sql`${funnelSteps.conversionsCount} + 1`,
            revenueCents: sql`${funnelSteps.revenueCents} + ${ord.totalCents}`,
            updatedAt: new Date(),
          })
          .where(eq(funnelSteps.id, ord.funnelStepId));
      }

      // Attribute conversion & revenue to A/B variant
      if (ord.abVariantId) {
        await tx
          .update(abVariants)
          .set({
            conversionsCount: sql`${abVariants.conversionsCount} + 1`,
            revenueCents: sql`${abVariants.revenueCents} + ${ord.totalCents}`,
          })
          .where(eq(abVariants.id, ord.abVariantId));
      }

      // Increment coupon redemption
      if (ord.couponId) {
        await tx
          .update(coupons)
          .set({ redeemedCount: sql`${coupons.redeemedCount} + 1` })
          .where(eq(coupons.id, ord.couponId));
      }

      // Mark Opportunity Won in CRM pipeline
      if (ord.opportunityId) {
        const [wonStage] = await tx
          .select()
          .from(pipelineStages)
          .where(and(eq(pipelineStages.workspaceId, params.workspaceId), sql`lower(${pipelineStages.name}) = 'won'`))
          .limit(1);
        await tx
          .update(opportunities)
          .set({
            status: 'won',
            valueCents: ord.totalCents,
            ...(wonStage ? { stageId: wonStage.id } : {}),
            updatedAt: new Date(),
          })
          .where(eq(opportunities.id, ord.opportunityId));
      }

      await tx.insert(activities).values({
        workspaceId: params.workspaceId,
        contactId: ord.contactId,
        opportunityId: ord.opportunityId,
        actorUserId: params.actorUserId,
        activityType: 'payment_succeeded',
        summary: `Payment succeeded (${ord.orderKind}): $${(ord.totalCents / 100).toFixed(2)} ${ord.currency}`,
        payloadJson: { orderId: ord.id, orderKind: ord.orderKind, totalCents: ord.totalCents, stripeEventId: params.stripeEventId ?? null },
      });
    }

    return { order: updated, deduplicated: wasAlreadyPaid };
  });
}

async function applyRefundOrderEffects(params: {
  workspaceId: string;
  actorUserId: string;
  orderId: string;
  stripeEventId?: string;
}) {
  return withTenantDb({ userId: params.actorUserId, workspaceId: params.workspaceId }, async (tx) => {
    const [ord] = await tx.select().from(orders).where(eq(orders.id, params.orderId)).limit(1);
    if (!ord) return null;
    const seen = Array.isArray(ord.processedEventIdsJson) ? ord.processedEventIdsJson : [];
    if (params.stripeEventId && seen.includes(params.stripeEventId)) {
      return { order: ord, deduplicated: true };
    }
    const [updated] = await tx
      .update(orders)
      .set({
        status: 'refunded',
        refundedAt: new Date(),
        stripeLastEventId: params.stripeEventId || ord.stripeLastEventId,
        processedEventIdsJson: params.stripeEventId ? [...seen, params.stripeEventId].slice(-30) : seen,
        updatedAt: new Date(),
      })
      .where(eq(orders.id, ord.id))
      .returning();

    await tx.insert(activities).values({
      workspaceId: params.workspaceId,
      contactId: ord.contactId,
      opportunityId: ord.opportunityId,
      actorUserId: params.actorUserId,
      activityType: 'payment_refunded',
      summary: `Payment refunded: $${(ord.totalCents / 100).toFixed(2)} ${ord.currency}`,
      payloadJson: { orderId: ord.id, stripeEventId: params.stripeEventId ?? null },
    });
    return { order: updated, deduplicated: false };
  });
}

// ==========================================
// PUBLIC FUNNEL, CHECKOUT & STRIPE WEBHOOK ROUTER (mounts BEFORE /api auth middleware!)
// ==========================================
export function createFunnelsPublicRouter() {
  const router = Router();
  const publicLimit = createRedisRateLimiter({ keyPrefix: 'public_funnel', limit: 90, windowSeconds: 60 });

  // Signed Stripe Webhook Handler (expects raw Buffer body from express.raw!)
  router.post('/api/webhooks/stripe', async (req: Request, res: Response) => {
    const webhookSecret = (process.env.STRIPE_WEBHOOK_SECRET || '').trim();
    const signature = String(req.headers['stripe-signature'] || '');
    if (!webhookSecret) {
      res.status(503).json({ error: 'STRIPE_WEBHOOK_SECRET is not configured.' });
      return;
    }
    if (!Buffer.isBuffer(req.body)) {
      res.status(400).json({ error: 'Expected raw JSON body for Stripe webhook verification.' });
      return;
    }

    let event;
    try {
      event = getStripeAdapter().constructWebhookEvent(req.body, signature, webhookSecret);
    } catch (err) {
      res.status(400).json({ error: `Invalid Stripe signature: ${err instanceof Error ? err.message : 'bad signature'}` });
      return;
    }

    const sysDb = getSystemDb();
    try {
      const obj = event.data.object as Record<string, any>;
      if (event.type === 'customer.subscription.deleted') {
        const subId = String(obj.id || '');
        const affected = subId
          ? await syncLmsEntitlementsBySubscriptionId({
              stripeSubscriptionId: subId,
              status: 'paused',
              reason: 'subscription_cancelled',
            })
          : 0;
        res.json({ received: true, subscriptionCancelled: true, affectedEnrollments: affected });
        return;
      }

      const piId =
        event.type.startsWith('payment_intent.')
          ? String(obj.id || '')
          : event.type === 'charge.refunded' || event.type === 'charge.dispute.created'
          ? String(obj.payment_intent || '')
          : '';
      const orderIdMeta = String(obj.metadata?.leadpulseOrderId || '');

      const [ord] = piId
        ? await sysDb.select().from(orders).where(eq(orders.stripePaymentIntentId, piId)).limit(1)
        : orderIdMeta && parseUuid(orderIdMeta)
        ? await sysDb.select().from(orders).where(eq(orders.id, orderIdMeta)).limit(1)
        : [];

      if (!ord) {
        res.json({ received: true, matchedOrder: false });
        return;
      }

      const [member] = await sysDb
        .select({ userId: workspaceMemberships.userId })
        .from(workspaceMemberships)
        .where(eq(workspaceMemberships.workspaceId, ord.workspaceId))
        .orderBy(asc(workspaceMemberships.createdAt))
        .limit(1);
      if (!member) {
        res.json({ received: true, matchedOrder: false });
        return;
      }

      if (event.type === 'payment_intent.succeeded' || event.type === 'invoice.paid') {
        const applied = await applyPaidOrderEffects({
          workspaceId: ord.workspaceId,
          actorUserId: member.userId,
          orderId: ord.id,
          stripeEventId: event.id,
          paymentMethodId: typeof obj.payment_method === 'string' ? obj.payment_method : null,
        });
        if (applied && !applied.deduplicated) {
          await syncLmsEntitlementsForOrderEvent({
            workspaceId: ord.workspaceId,
            actorUserId: member.userId,
            orderId: ord.id,
            action: 'grant',
            reason: `stripe_${event.type}`,
          });
          await domainEvents.emit({
            type: 'payment.succeeded',
            workspaceId: ord.workspaceId,
            actorUserId: member.userId,
            entityType: 'order',
            entityId: ord.id,
            payload: { stripeEventId: event.id, totalCents: ord.totalCents, orderKind: ord.orderKind },
          });
        }
        res.json({ received: true, deduplicated: Boolean(applied?.deduplicated), status: 'paid' });
        return;
      }

      if (event.type === 'charge.refunded') {
        const applied = await applyRefundOrderEffects({
          workspaceId: ord.workspaceId,
          actorUserId: member.userId,
          orderId: ord.id,
          stripeEventId: event.id,
        });
        if (applied && !applied.deduplicated) {
          await syncLmsEntitlementsForOrderEvent({
            workspaceId: ord.workspaceId,
            actorUserId: member.userId,
            orderId: ord.id,
            action: 'revoke',
            reason: 'stripe_refund',
          });
          await domainEvents.emit({
            type: 'payment.refunded',
            workspaceId: ord.workspaceId,
            actorUserId: member.userId,
            entityType: 'order',
            entityId: ord.id,
            payload: { stripeEventId: event.id, totalCents: ord.totalCents },
          });
        }
        res.json({ received: true, deduplicated: Boolean(applied?.deduplicated), status: 'refunded' });
        return;
      }

      if (event.type === 'charge.dispute.created') {
        await syncLmsEntitlementsForOrderEvent({
          workspaceId: ord.workspaceId,
          actorUserId: member.userId,
          orderId: ord.id,
          action: 'pause',
          reason: 'stripe_chargeback_dispute',
        });
        res.json({ received: true, status: 'paused_chargeback' });
        return;
      }

      res.json({ received: true, ignoredEvent: event.type });
    } catch (err) {
      console.error('[stripe-webhook] error:', err);
      res.status(500).json({ error: 'Webhook processing error.' });
    }
  });

  // Stripe Connect OAuth callback
  router.get('/api/stripe/connect/callback', async (req: Request, res: Response) => {
    const code = String(req.query.code || '');
    const state = String(req.query.state || '');
    if (!code || !state) {
      res.status(400).send('Missing OAuth code or state.');
      return;
    }
    try {
      const redisKey = `lp:stripe:oauth:${sha256Hex(state)}`;
      const raw = await getRedis().get(redisKey);
      if (!raw) {
        res.status(400).send('Invalid or expired Stripe OAuth state.');
        return;
      }
      await getRedis().del(redisKey);
      const { workspaceId, userId } = JSON.parse(raw) as { workspaceId: string; userId: string };
      const exchanged = await getStripeAdapter().exchangeOAuthCode(code);
      const env = getEnv();

      await withTenantDb({ userId, workspaceId }, async (tx) => {
        await tx
          .insert(stripeAccounts)
          .values({
            workspaceId,
            stripeAccountId: exchanged.stripeAccountId,
            accessTokenEncrypted: exchanged.accessToken ? encryptSecret(exchanged.accessToken, env.ENCRYPTION_MASTER_KEY) : null,
            refreshTokenEncrypted: exchanged.refreshToken ? encryptSecret(exchanged.refreshToken, env.ENCRYPTION_MASTER_KEY) : null,
            publishableKey: exchanged.publishableKey,
            scope: exchanged.scope,
            chargesEnabled: true,
            payoutsEnabled: true,
            livemode: exchanged.livemode,
            updatedAt: new Date(),
          })
          .onConflictDoUpdate({
            target: stripeAccounts.workspaceId,
            set: {
              stripeAccountId: exchanged.stripeAccountId,
              accessTokenEncrypted: exchanged.accessToken ? encryptSecret(exchanged.accessToken, env.ENCRYPTION_MASTER_KEY) : null,
              refreshTokenEncrypted: exchanged.refreshToken ? encryptSecret(exchanged.refreshToken, env.ENCRYPTION_MASTER_KEY) : null,
              publishableKey: exchanged.publishableKey,
              scope: exchanged.scope,
              chargesEnabled: true,
              payoutsEnabled: true,
              livemode: exchanged.livemode,
              updatedAt: new Date(),
            },
          });
      });

      res.redirect('/?stripe=connected');
    } catch (err) {
      res.status(500).send(`Stripe Connect failed: ${escHtml(err instanceof Error ? err.message : 'unknown error')}`);
    }
  });

  // Public Funnel Step Resolver with Sticky A/B Variant Cookie!
  const handleResolveStep = async (req: Request, res: Response, next: NextFunction) => {
    try {
      const funnelSlug = String(req.params.funnelSlug || '');
      const requestedStepSlug = typeof req.params.stepSlug === 'string' ? req.params.stepSlug : '';
      const sysDb = getSystemDb();

      const [funnel] = await sysDb
        .select()
        .from(funnels)
        .where(and(sql`lower(${funnels.slug}) = lower(${funnelSlug})`, eq(funnels.status, 'published'), isNull(funnels.deletedAt)))
        .limit(1);
      if (!funnel) return void res.status(404).json({ error: 'Published funnel not found.' });

      const steps = await sysDb
        .select()
        .from(funnelSteps)
        .where(and(eq(funnelSteps.funnelId, funnel.id), isNull(funnelSteps.deletedAt)))
        .orderBy(asc(funnelSteps.position));
      if (steps.length === 0) return void res.status(404).json({ error: 'Funnel has no steps.' });

      const step = requestedStepSlug
        ? steps.find((s) => s.slug.toLowerCase() === requestedStepSlug.toLowerCase()) || steps[0]
        : steps[0];

      // Determine sticky visitor key
      const cookieVisitor = typeof req.cookies?.lp_vid === 'string' ? req.cookies.lp_vid : '';
      const visitorKey = cookieVisitor || generateOpaqueToken(12);
      if (!cookieVisitor) {
        res.cookie('lp_vid', visitorKey, { httpOnly: true, sameSite: 'lax', maxAge: 1000 * 60 * 60 * 24 * 90 });
      }

      // Check active A/B experiment on this step
      const [exp] = await sysDb
        .select()
        .from(abExperiments)
        .where(and(eq(abExperiments.funnelStepId, step.id), eq(abExperiments.status, 'running')))
        .limit(1);

      let chosenVariant: typeof abVariants.$inferSelect | null = null;
      if (exp) {
        const variants = await sysDb.select().from(abVariants).where(eq(abVariants.experimentId, exp.id)).orderBy(asc(abVariants.createdAt));
        const stickyCookieName = `lp_ab_${exp.id.slice(0, 12)}`;
        const preferredId = typeof req.cookies?.[stickyCookieName] === 'string' ? req.cookies[stickyCookieName] : null;
        chosenVariant = selectStickyVariant(variants, visitorKey, exp.id, preferredId);
        if (chosenVariant) {
          res.cookie(stickyCookieName, chosenVariant.id, { httpOnly: true, sameSite: 'lax', maxAge: 1000 * 60 * 60 * 24 * 90 });
        }
      }

      const [member] = await sysDb
        .select({ userId: workspaceMemberships.userId })
        .from(workspaceMemberships)
        .where(eq(workspaceMemberships.workspaceId, funnel.workspaceId))
        .orderBy(asc(workspaceMemberships.createdAt))
        .limit(1);
      if (member) {
        await withTenantDb({ userId: member.userId, workspaceId: funnel.workspaceId }, async (tx) => {
          await tx
            .update(funnelSteps)
            .set({ viewsCount: sql`${funnelSteps.viewsCount} + 1` })
            .where(eq(funnelSteps.id, step.id));
          if (chosenVariant) {
            await tx
              .update(abVariants)
              .set({ impressionsCount: sql`${abVariants.impressionsCount} + 1` })
              .where(eq(abVariants.id, chosenVariant.id));
          }
        });
      }

      const mainPrice = step.mainPriceId
        ? (await sysDb.select().from(prices).where(eq(prices.id, step.mainPriceId)).limit(1))[0] || null
        : null;
      const mainProduct = step.mainProductId
        ? (await sysDb.select().from(products).where(eq(products.id, step.mainProductId)).limit(1))[0] || null
        : null;
      const bumpPrice = step.bumpPriceId
        ? (await sysDb.select().from(prices).where(eq(prices.id, step.bumpPriceId)).limit(1))[0] || null
        : null;
      const bumpProduct = step.bumpProductId
        ? (await sysDb.select().from(products).where(eq(products.id, step.bumpProductId)).limit(1))[0] || null
        : null;

      res.json({
        funnel: { id: funnel.id, slug: funnel.slug, name: funnel.name, category: funnel.category, accentColor: funnel.accentColor, stripeTaxEnabled: funnel.stripeTaxEnabled },
        steps: steps.map((s) => ({ id: s.id, slug: s.slug, name: s.name, stepType: s.stepType, position: s.position, nextStepId: s.nextStepId, acceptStepId: s.acceptStepId, declineStepId: s.declineStepId })),
        step: {
          ...step,
          pageAstJson: chosenVariant ? chosenVariant.pageAstJson : step.pageAstJson,
        },
        abVariant: chosenVariant ? { id: chosenVariant.id, name: chosenVariant.name, experimentId: exp?.id } : null,
        offer: { mainProduct, mainPrice, bumpProduct, bumpPrice },
      });
    } catch (err) {
      next(err);
    }
  };
  router.get('/api/public/funnels/:funnelSlug', publicLimit, handleResolveStep);
  router.get('/api/public/funnels/:funnelSlug/:stepSlug', publicLimit, handleResolveStep);

  // Public Checkout (Main Product + Optional Order Bump + Coupon + Stripe Tax + saves PaymentMethod for 1-Click OTO!)
  router.post('/api/public/funnels/:funnelSlug/checkout', publicLimit, async (req, res, next) => {
    try {
      const parsed = checkoutSchema.safeParse(req.body);
      if (!parsed.success) return void res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid checkout input.' });
      const d = parsed.data;
      const sysDb = getSystemDb();

      const [funnel] = await sysDb
        .select()
        .from(funnels)
        .where(and(sql`lower(${funnels.slug}) = lower(${String(req.params.funnelSlug || '')})`, eq(funnels.status, 'published'), isNull(funnels.deletedAt)))
        .limit(1);
      if (!funnel) return void res.status(404).json({ error: 'Published funnel not found.' });

      const [step] = await sysDb
        .select()
        .from(funnelSteps)
        .where(and(eq(funnelSteps.id, d.funnelStepId), eq(funnelSteps.funnelId, funnel.id)))
        .limit(1);
      if (!step || !step.mainPriceId || !step.mainProductId) {
        return void res.status(400).json({ error: 'Checkout step has no product/price configured.' });
      }

      const [mainPrice] = await sysDb.select().from(prices).where(eq(prices.id, step.mainPriceId)).limit(1);
      const [mainProduct] = await sysDb.select().from(products).where(eq(products.id, step.mainProductId)).limit(1);
      if (!mainPrice || !mainProduct) return void res.status(400).json({ error: 'Main offer not found.' });

      const bumpPrice =
        d.includeBump && step.bumpPriceId
          ? (await sysDb.select().from(prices).where(eq(prices.id, step.bumpPriceId)).limit(1))[0] || null
          : null;
      const bumpProduct =
        d.includeBump && step.bumpProductId
          ? (await sysDb.select().from(products).where(eq(products.id, step.bumpProductId)).limit(1))[0] || null
          : null;

      const couponRow = d.couponCode
        ? (await sysDb.select().from(coupons).where(and(eq(coupons.workspaceId, funnel.workspaceId), sql`lower(${coupons.code}) = lower(${d.couponCode})`)).limit(1))[0] || null
        : null;

      const totals = calculateOrderTotals({
        mainUnitCents: mainPrice.unitAmountCents,
        bumpUnitCents: bumpPrice?.unitAmountCents || 0,
        coupon: couponRow,
      });

      const [stripeAcct] = await sysDb
        .select()
        .from(stripeAccounts)
        .where(eq(stripeAccounts.workspaceId, funnel.workspaceId))
        .limit(1);
      const [member] = await sysDb
        .select({ userId: workspaceMemberships.userId })
        .from(workspaceMemberships)
        .where(eq(workspaceMemberships.workspaceId, funnel.workspaceId))
        .orderBy(asc(workspaceMemberships.createdAt))
        .limit(1);
      if (!member) return void res.status(500).json({ error: 'Workspace owner missing.' });

      const stripe = getStripeAdapter();
      const emailNorm = normalizeEmail(d.customerEmail);
      const phoneE164 = normalizePhoneE164(d.customerPhone);
      const customer = await stripe.createCustomer({
        email: emailNorm,
        name: d.customerName,
        stripeAccountId: stripeAcct?.stripeAccountId,
        metadata: { workspaceId: funnel.workspaceId, funnelId: funnel.id },
      });

      const idemKey = d.idempotencyKey || `chk_${generateOpaqueToken(12)}`;

      // Upsert Contact & Opportunity + create Order & OrderItems under RLS
      const createdOrder = await withTenantDb({ userId: member.userId, workspaceId: funnel.workspaceId }, async (tx) => {
        await ensureWorkspaceCrmDefaults(tx, funnel.workspaceId);

        let [contact] = await tx
          .select()
          .from(contacts)
          .where(and(eq(contacts.workspaceId, funnel.workspaceId), eq(contacts.email, emailNorm), isNull(contacts.deletedAt)))
          .limit(1);
        if (!contact) {
          const parts = splitFullName(d.customerName);
          [contact] = await tx
            .insert(contacts)
            .values({
              workspaceId: funnel.workspaceId,
              firstName: parts.firstName,
              lastName: parts.lastName,
              fullName: parts.fullName,
              email: emailNorm,
              phoneRaw: d.customerPhone,
              phoneE164,
              source: 'Funnel Checkout',
              category: funnel.category,
              status: 'Qualified',
              leadScore: 90,
            })
            .returning();
        }

        const [pl] = await tx
          .select()
          .from(pipelines)
          .where(and(eq(pipelines.workspaceId, funnel.workspaceId), isNull(pipelines.deletedAt)))
          .orderBy(desc(pipelines.isDefault))
          .limit(1);
        const [st] = pl
          ? await tx.select().from(pipelineStages).where(eq(pipelineStages.pipelineId, pl.id)).orderBy(asc(pipelineStages.position)).limit(1)
          : [];
        const [opp] = pl && st
          ? await tx
              .insert(opportunities)
              .values({
                workspaceId: funnel.workspaceId,
                contactId: contact.id,
                pipelineId: pl.id,
                stageId: st.id,
                title: `${d.customerName} — ${mainProduct.name}`,
                valueCents: totals.totalCents,
                currency: mainPrice.currency,
              })
              .returning()
          : [null];

        const [order] = await tx
          .insert(orders)
          .values({
            workspaceId: funnel.workspaceId,
            funnelId: funnel.id,
            funnelStepId: step.id,
            abVariantId: d.abVariantId ?? null,
            contactId: contact.id,
            opportunityId: opp?.id ?? null,
            couponId: totals.couponApplied ? couponRow?.id ?? null : null,
            orderKind: 'initial',
            status: 'pending',
            subtotalCents: totals.subtotalCents,
            discountCents: totals.discountCents,
            taxCents: totals.taxCents,
            totalCents: totals.totalCents,
            currency: mainPrice.currency,
            stripeCustomerId: customer.id,
            idempotencyKey: idemKey,
            hiddenFieldsJson: d.hiddenFields,
          })
          .returning();

        await tx.insert(orderItems).values({
          workspaceId: funnel.workspaceId,
          orderId: order.id,
          productId: mainProduct.id,
          priceId: mainPrice.id,
          itemRole: 'main',
          description: mainProduct.name,
          quantity: 1,
          unitAmountCents: mainPrice.unitAmountCents,
          totalCents: mainPrice.unitAmountCents,
        });
        if (bumpProduct && bumpPrice) {
          await tx.insert(orderItems).values({
            workspaceId: funnel.workspaceId,
            orderId: order.id,
            productId: bumpProduct.id,
            priceId: bumpPrice.id,
            itemRole: 'order_bump',
            description: bumpProduct.name,
            quantity: 1,
            unitAmountCents: bumpPrice.unitAmountCents,
            totalCents: bumpPrice.unitAmountCents,
          });
        }
        return order;
      });

      const pi =
        mainPrice.billingInterval === 'one_time' || !mainPrice.stripePriceId
          ? await stripe.createInitialPaymentIntent({
              amountCents: totals.totalCents,
              currency: mainPrice.currency,
              customerId: customer.id,
              paymentMethodId: d.paymentMethodId,
              automaticTaxEnabled: funnel.stripeTaxEnabled,
              idempotencyKey: idemKey,
              stripeAccountId: stripeAcct?.stripeAccountId,
              confirmNow: d.confirmNow,
              metadata: {
                leadpulseOrderId: createdOrder.id,
                workspaceId: funnel.workspaceId,
                funnelId: funnel.id,
              },
            })
          : null;

      const sub =
        mainPrice.billingInterval !== 'one_time' && mainPrice.stripePriceId
          ? await stripe.createSubscription({
              customerId: customer.id,
              stripePriceId: mainPrice.stripePriceId,
              trialDays: mainPrice.trialDays,
              stripeCouponId: couponRow?.stripeCouponId ?? undefined,
              automaticTaxEnabled: funnel.stripeTaxEnabled,
              idempotencyKey: idemKey,
              stripeAccountId: stripeAcct?.stripeAccountId,
              metadata: { leadpulseOrderId: createdOrder.id, workspaceId: funnel.workspaceId },
            })
          : null;

      const paymentIntentId = pi?.id || sub?.latestPaymentIntentId || null;
      const clientSecret = pi?.clientSecret || sub?.clientSecret || null;
      const savedPmId = pi?.paymentMethodId || d.paymentMethodId || null;

      await withTenantDb({ userId: member.userId, workspaceId: funnel.workspaceId }, async (tx) => {
        await tx
          .update(orders)
          .set({
            stripePaymentIntentId: paymentIntentId,
            stripeSubscriptionId: sub?.id ?? null,
            stripePaymentMethodId: savedPmId,
            updatedAt: new Date(),
          })
          .where(eq(orders.id, createdOrder.id));
      });

      if (pi?.status === 'succeeded') {
        await applyPaidOrderEffects({
          workspaceId: funnel.workspaceId,
          actorUserId: member.userId,
          orderId: createdOrder.id,
          paymentMethodId: savedPmId,
        });
      }

      res.status(201).json({
        orderId: createdOrder.id,
        status: pi?.status === 'succeeded' ? 'paid' : 'pending',
        totals,
        couponApplied: totals.couponApplied,
        clientSecret,
        paymentIntentId,
        subscriptionId: sub?.id ?? null,
      });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Checkout failed.' });
    }
  });

  // 1-Click Off-Session Upsell / Downsell (OTO) using saved PaymentMethod!
  router.post('/api/public/funnels/:funnelSlug/upsell', publicLimit, async (req, res) => {
    try {
      const parsed = upsellSchema.safeParse(req.body);
      if (!parsed.success) return void res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid upsell request.' });
      const d = parsed.data;
      const sysDb = getSystemDb();

      const [parent] = await sysDb.select().from(orders).where(eq(orders.id, d.parentOrderId)).limit(1);
      if (!parent || !parent.stripeCustomerId || !parent.stripePaymentMethodId) {
        return void res.status(400).json({ error: 'Parent order has no saved PaymentMethod for 1-click off-session upsell.' });
      }
      const [step] = await sysDb.select().from(funnelSteps).where(eq(funnelSteps.id, d.funnelStepId)).limit(1);
      if (!step || !step.mainPriceId || !step.mainProductId) {
        return void res.status(400).json({ error: 'Upsell step has no product/price configured.' });
      }
      const [upPrice] = await sysDb.select().from(prices).where(eq(prices.id, step.mainPriceId)).limit(1);
      const [upProd] = await sysDb.select().from(products).where(eq(products.id, step.mainProductId)).limit(1);
      if (!upPrice || !upProd) return void res.status(400).json({ error: 'Upsell offer not found.' });

      const [stripeAcct] = await sysDb.select().from(stripeAccounts).where(eq(stripeAccounts.workspaceId, parent.workspaceId)).limit(1);
      const [member] = await sysDb
        .select({ userId: workspaceMemberships.userId })
        .from(workspaceMemberships)
        .where(eq(workspaceMemberships.workspaceId, parent.workspaceId))
        .orderBy(asc(workspaceMemberships.createdAt))
        .limit(1);
      if (!member) return void res.status(500).json({ error: 'Workspace owner missing.' });

      const idemKey = d.idempotencyKey || `oto_${parent.id}_${step.id}`;
      const charge = await getStripeAdapter().createOffSessionUpsellCharge({
        amountCents: upPrice.unitAmountCents,
        currency: upPrice.currency,
        customerId: parent.stripeCustomerId,
        paymentMethodId: parent.stripePaymentMethodId,
        idempotencyKey: idemKey,
        stripeAccountId: stripeAcct?.stripeAccountId,
        metadata: { workspaceId: parent.workspaceId, parentOrderId: parent.id, funnelStepId: step.id },
      });

      const orderKind = step.stepType === 'downsell' ? 'downsell' : 'upsell';
      const created = await withTenantDb({ userId: member.userId, workspaceId: parent.workspaceId }, async (tx) => {
        const [ord] = await tx
          .insert(orders)
          .values({
            workspaceId: parent.workspaceId,
            funnelId: parent.funnelId,
            funnelStepId: step.id,
            abVariantId: d.abVariantId ?? null,
            contactId: parent.contactId,
            opportunityId: parent.opportunityId,
            parentOrderId: parent.id,
            orderKind,
            status: 'pending',
            subtotalCents: upPrice.unitAmountCents,
            discountCents: 0,
            taxCents: 0,
            totalCents: upPrice.unitAmountCents,
            currency: upPrice.currency,
            stripeCustomerId: parent.stripeCustomerId,
            stripePaymentMethodId: parent.stripePaymentMethodId,
            stripePaymentIntentId: charge.id,
            idempotencyKey: idemKey,
          })
          .returning();
        await tx.insert(orderItems).values({
          workspaceId: parent.workspaceId,
          orderId: ord.id,
          productId: upProd.id,
          priceId: upPrice.id,
          itemRole: orderKind,
          description: upProd.name,
          quantity: 1,
          unitAmountCents: upPrice.unitAmountCents,
          totalCents: upPrice.unitAmountCents,
        });
        return ord;
      });

      if (charge.status === 'succeeded') {
        await applyPaidOrderEffects({
          workspaceId: parent.workspaceId,
          actorUserId: member.userId,
          orderId: created.id,
          paymentMethodId: parent.stripePaymentMethodId,
        });
        await domainEvents.emit({
          type: 'payment.succeeded',
          workspaceId: parent.workspaceId,
          actorUserId: member.userId,
          entityType: 'order',
          entityId: created.id,
          payload: { orderKind, totalCents: created.totalCents, parentOrderId: parent.id },
        });
      }

      res.status(201).json({
        orderId: created.id,
        orderKind,
        status: charge.status === 'succeeded' ? 'paid' : charge.status,
        totalCents: created.totalCents,
        paymentIntentId: charge.id,
      });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : '1-click upsell failed.' });
    }
  });

  // Hosted standalone funnel page (/p/:funnelSlug and /p/:funnelSlug/:stepSlug) — ships ZERO admin JS
  const handlePublicFunnelPage = (req: Request, res: Response) => {
    const fSlug = escHtml(String(req.params.funnelSlug || ''));
    const sSlug = escHtml(typeof req.params.stepSlug === 'string' ? req.params.stepSlug : '');
    res.type('html').send(`<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>LeadPulse Funnel</title>
  <link rel="stylesheet" href="/form-public.css" />
</head>
<body class="lp-public-body">
  <main class="lp-public-wrap">
    <div id="lp-funnel-page-mount" data-funnel-slug="${fSlug}" data-step-slug="${sSlug}"></div>
  </main>
  <script type="module" src="/funnel-public.js"></script>
</body>
</html>`);
  };
  router.get('/p/:funnelSlug', handlePublicFunnelPage);
  router.get('/p/:funnelSlug/:stepSlug', handlePublicFunnelPage);

  return router;
}

// ==========================================
// ADMIN FUNNELS, TEMPLATES, PRODUCTS, COUPONS, STRIPE CONNECT & A/B ROUTER
// ==========================================
export function createFunnelsAdminRouter(
  apiRateLimit: (req: Request, res: Response, next: NextFunction) => void | Promise<void>
) {
  const router = Router();
  router.use(apiRateLimit, requireAuth);

  // Stripe Connect status & OAuth start
  router.get('/stripe/status', async (req, res, next) => {
    try {
      const auth = req.auth!;
      const [acct] = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, async (tx) =>
        tx.select({
          stripeAccountId: stripeAccounts.stripeAccountId,
          chargesEnabled: stripeAccounts.chargesEnabled,
          payoutsEnabled: stripeAccounts.payoutsEnabled,
          livemode: stripeAccounts.livemode,
          connectedAt: stripeAccounts.connectedAt,
        }).from(stripeAccounts).where(eq(stripeAccounts.workspaceId, auth.workspaceId)).limit(1)
      );
      res.json({
        connected: Boolean(acct),
        account: acct || null,
        platformConfigured: Boolean(process.env.STRIPE_SECRET_KEY && process.env.STRIPE_CLIENT_ID),
      });
    } catch (err) {
      next(err);
    }
  });

  router.post('/stripe/connect/authorize', requireRole('owner', 'admin'), async (req, res) => {
    try {
      const auth = req.auth!;
      const state = generateOpaqueToken(20);
      await getRedis().set(
        `lp:stripe:oauth:${sha256Hex(state)}`,
        JSON.stringify({ workspaceId: auth.workspaceId, userId: auth.userId }),
        'EX',
        600
      );
      const origin = process.env.APP_ORIGIN || 'http://127.0.0.1:8080';
      const url = getStripeAdapter().createConnectAuthorizeUrl({
        state,
        redirectUri: `${origin}/api/stripe/connect/callback`,
      });
      res.json({ authorizeUrl: url });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Stripe Connect not configured.' });
    }
  });

  // Searchable Template Library (DEFAULT_PRESETS migrated into Postgres!)
  router.get('/funnel-templates', async (req, res, next) => {
    try {
      const auth = req.auth!;
      const q = String(req.query.q || '').trim();
      const rows = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, async (tx) => {
        await ensureWorkspaceTemplates(tx, auth.workspaceId);
        const conds: SQL[] = [eq(funnels.workspaceId, auth.workspaceId), eq(funnels.isTemplate, true), isNull(funnels.deletedAt)];
        if (q) conds.push(or(ilike(funnels.name, `%${q}%`), ilike(funnels.category, `%${q}%`), ilike(funnels.description, `%${q}%`))!);
        return tx.select().from(funnels).where(and(...conds)).orderBy(asc(funnels.name));
      });
      res.json({ templates: rows });
    } catch (err) {
      next(err);
    }
  });

  // Products & Prices
  router.get('/products', async (req, res, next) => {
    try {
      const auth = req.auth!;
      const rows = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, async (tx) => {
        const prods = await tx.select().from(products).where(and(eq(products.workspaceId, auth.workspaceId), isNull(products.deletedAt))).orderBy(desc(products.createdAt));
        const prs = await tx.select().from(prices).where(eq(prices.workspaceId, auth.workspaceId));
        return prods.map((p) => ({ ...p, prices: prs.filter((pr) => pr.productId === p.id) }));
      });
      res.json({ products: rows });
    } catch (err) {
      next(err);
    }
  });

  router.post('/products', requireRole('owner', 'admin', 'manager'), async (req, res, next) => {
    try {
      const parsed = productCreateSchema.safeParse(req.body);
      if (!parsed.success) return void res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid product.' });
      const d = parsed.data;
      const auth = req.auth!;
      const created = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, async (tx) => {
        const [prod] = await tx.insert(products).values({
          workspaceId: auth.workspaceId,
          name: d.name,
          description: d.description,
          productType: d.productType,
          taxCode: d.taxCode,
        }).returning();
        const [price] = await tx.insert(prices).values({
          workspaceId: auth.workspaceId,
          productId: prod.id,
          unitAmountCents: d.unitAmountCents,
          currency: d.currency,
          billingInterval: d.billingInterval,
          trialDays: d.trialDays,
          taxBehavior: d.taxBehavior,
        }).returning();
        return { ...prod, prices: [price] };
      });
      res.status(201).json({ product: created });
    } catch (err) {
      next(err);
    }
  });

  // Coupons
  router.get('/coupons', async (req, res, next) => {
    try {
      const auth = req.auth!;
      const rows = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, async (tx) =>
        tx.select().from(coupons).where(eq(coupons.workspaceId, auth.workspaceId)).orderBy(desc(coupons.createdAt))
      );
      res.json({ coupons: rows });
    } catch (err) {
      next(err);
    }
  });

  router.post('/coupons', requireRole('owner', 'admin', 'manager'), async (req, res, next) => {
    try {
      const parsed = couponCreateSchema.safeParse(req.body);
      if (!parsed.success) return void res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid coupon.' });
      const d = parsed.data;
      const auth = req.auth!;
      const [row] = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, async (tx) =>
        tx.insert(coupons).values({
          workspaceId: auth.workspaceId,
          code: d.code,
          discountType: d.discountType,
          percentOff: d.percentOff ?? null,
          amountOffCents: d.amountOffCents ?? null,
          maxRedemptions: d.maxRedemptions ?? null,
          expiresAt: d.expiresAt ? new Date(d.expiresAt) : null,
        }).returning()
      );
      res.status(201).json({ coupon: row });
    } catch (err) {
      next(err);
    }
  });

  // Funnels & Multi-Step Graph
  router.get('/funnels', async (req, res, next) => {
    try {
      const auth = req.auth!;
      const rows = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, async (tx) => {
        await ensureWorkspaceTemplates(tx, auth.workspaceId);
        const list = await tx.select().from(funnels).where(and(eq(funnels.workspaceId, auth.workspaceId), eq(funnels.isTemplate, false), isNull(funnels.deletedAt))).orderBy(desc(funnels.updatedAt));
        const allSteps = await tx.select().from(funnelSteps).where(and(eq(funnelSteps.workspaceId, auth.workspaceId), isNull(funnelSteps.deletedAt))).orderBy(asc(funnelSteps.position));
        return list.map((f) => ({ ...f, steps: allSteps.filter((s) => s.funnelId === f.id) }));
      });
      res.json({ funnels: rows });
    } catch (err) {
      next(err);
    }
  });

  router.post('/funnels', requireRole('owner', 'admin', 'manager', 'agent'), async (req, res, next) => {
    try {
      const parsed = funnelCreateSchema.safeParse(req.body);
      if (!parsed.success) return void res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid funnel.' });
      const d = parsed.data;
      const auth = req.auth!;
      const gen = d.autoGenerateCategory ? generateFunnelBlueprint(d.category, d.brandName) : null;
      const slug = `${slugify(d.name || d.category, 'funnel')}-${generateOpaqueToken(3).toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 5)}`;

      const created = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, async (tx) => {
        const [f] = await tx.insert(funnels).values({
          workspaceId: auth.workspaceId,
          slug,
          name: d.name,
          category: d.category,
          description: d.description || gen?.subheadline || '',
          accentColor: d.accentColor || gen?.accentColor || '#2563eb',
          status: 'draft',
          isTemplate: false,
          stripeTaxEnabled: d.stripeTaxEnabled,
        }).returning();

        const tplSteps = d.templateId
          ? await tx.select().from(funnelSteps).where(and(eq(funnelSteps.funnelId, d.templateId), eq(funnelSteps.workspaceId, auth.workspaceId))).orderBy(asc(funnelSteps.position))
          : [];

        const stepDefs =
          tplSteps.length > 0
            ? tplSteps.map((s) => ({ slug: s.slug, name: s.name, stepType: s.stepType, pageAstJson: s.pageAstJson }))
            : buildDefaultFunnelStepsAst({
                category: d.category,
                brandName: d.brandName || gen?.brandName || d.name,
                headline: gen?.headline || `Get Started With ${d.name}`,
                subheadline: gen?.subheadline || `Multi-step ${d.category} funnel with checkout & 1-click upsells.`,
                ctaText: gen?.ctaText || 'Get Started →',
                accentColor: f.accentColor,
              });

        const insertedSteps = await tx
          .insert(funnelSteps)
          .values(
            stepDefs.map((sd, i) => ({
              workspaceId: auth.workspaceId,
              funnelId: f.id,
              slug: sd.slug,
              name: sd.name,
              stepType: sd.stepType,
              position: i,
              pageAstJson: sd.pageAstJson,
            }))
          )
          .returning();

        // Wire default linear nextStepId chain in one parameterized query (safe on single pg tx client)
        if (insertedSteps.length > 1) {
          const pairs = insertedSteps.slice(0, -1).map((st, i) => {
            const nextId = insertedSteps[i + 1].id;
            st.nextStepId = nextId;
            return sql`(${st.id}::uuid, ${nextId}::uuid)`;
          });
          await tx.execute(sql`
            UPDATE lp_v2.funnel_steps AS fs
            SET next_step_id = v.next_id
            FROM (VALUES ${sql.join(pairs, sql`, `)}) AS v(step_id, next_id)
            WHERE fs.id = v.step_id
          `);
        }
        return { ...f, steps: insertedSteps };
      });
      res.status(201).json({ funnel: created });
    } catch (err) {
      next(err);
    }
  });

  router.post('/funnels/:id/publish', requireRole('owner', 'admin', 'manager', 'agent'), async (req, res, next) => {
    try {
      const id = parseUuid(req.params.id);
      if (!id) return void res.status(400).json({ error: 'Invalid funnel id.' });
      const auth = req.auth!;
      const [row] = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, async (tx) =>
        tx.update(funnels).set({ status: 'published', updatedAt: new Date() }).where(and(eq(funnels.id, id), eq(funnels.workspaceId, auth.workspaceId))).returning()
      );
      if (!row) return void res.status(404).json({ error: 'Funnel not found.' });
      await domainEvents.emit({
        type: 'funnel.published',
        workspaceId: auth.workspaceId,
        actorUserId: auth.userId,
        entityType: 'funnel',
        entityId: row.id,
        payload: { slug: row.slug },
        ipAddress: req.ip,
      });
      res.json({ funnel: row });
    } catch (err) {
      next(err);
    }
  });

  router.post('/funnels/:id/steps', requireRole('owner', 'admin', 'manager', 'agent'), async (req, res, next) => {
    try {
      const funnelId = parseUuid(req.params.id);
      if (!funnelId) return void res.status(400).json({ error: 'Invalid funnel id.' });
      const parsed = stepCreateSchema.safeParse(req.body);
      if (!parsed.success) return void res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid step.' });
      const d = parsed.data;
      const auth = req.auth!;
      const [step] = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, async (tx) => {
        const cur = await tx.select({ position: funnelSteps.position }).from(funnelSteps).where(eq(funnelSteps.funnelId, funnelId));
        const pos = d.position ?? (cur.length > 0 ? Math.max(...cur.map((x) => x.position)) + 1 : 0);
        const slug = `${slugify(d.slug || d.name, 'step')}-${generateOpaqueToken(2).toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 3)}`;
        return tx.insert(funnelSteps).values({
          workspaceId: auth.workspaceId,
          funnelId,
          slug,
          name: d.name,
          stepType: d.stepType,
          position: pos,
          pageAstJson: d.pageAst || { version: 1, nodes: [{ id: 'n1', type: 'heading', props: { text: d.name } }] },
          formId: d.formId ?? null,
          mainProductId: d.mainProductId ?? null,
          mainPriceId: d.mainPriceId ?? null,
          bumpProductId: d.bumpProductId ?? null,
          bumpPriceId: d.bumpPriceId ?? null,
          nextStepId: d.nextStepId ?? null,
          acceptStepId: d.acceptStepId ?? null,
          declineStepId: d.declineStepId ?? null,
        }).returning();
      });
      res.status(201).json({ step });
    } catch (err) {
      next(err);
    }
  });

  router.patch('/funnel-steps/:id', requireRole('owner', 'admin', 'manager', 'agent'), async (req, res, next) => {
    try {
      const id = parseUuid(req.params.id);
      if (!id) return void res.status(400).json({ error: 'Invalid step id.' });
      const parsed = stepUpdateSchema.safeParse(req.body);
      if (!parsed.success) return void res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid step update.' });
      const d = parsed.data;
      const updates: Record<string, unknown> = { updatedAt: new Date() };
      if (d.name !== undefined) updates.name = d.name;
      if (d.stepType !== undefined) updates.stepType = d.stepType;
      if (d.position !== undefined) updates.position = d.position;
      if (d.pageAst !== undefined) updates.pageAstJson = d.pageAst;
      if (d.formId !== undefined) updates.formId = d.formId;
      if (d.mainProductId !== undefined) updates.mainProductId = d.mainProductId;
      if (d.mainPriceId !== undefined) updates.mainPriceId = d.mainPriceId;
      if (d.bumpProductId !== undefined) updates.bumpProductId = d.bumpProductId;
      if (d.bumpPriceId !== undefined) updates.bumpPriceId = d.bumpPriceId;
      if (d.nextStepId !== undefined) updates.nextStepId = d.nextStepId;
      if (d.acceptStepId !== undefined) updates.acceptStepId = d.acceptStepId;
      if (d.declineStepId !== undefined) updates.declineStepId = d.declineStepId;

      const auth = req.auth!;
      const [row] = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, async (tx) =>
        tx.update(funnelSteps).set(updates).where(and(eq(funnelSteps.id, id), eq(funnelSteps.workspaceId, auth.workspaceId))).returning()
      );
      if (!row) return void res.status(404).json({ error: 'Step not found.' });
      res.json({ step: row });
    } catch (err) {
      next(err);
    }
  });

  // A/B Split Testing Experiments & Winner Promotion
  router.get('/ab-experiments', async (req, res, next) => {
    try {
      const auth = req.auth!;
      const funnelId = parseUuid(req.query.funnelId);
      const rows = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, async (tx) => {
        const conds: SQL[] = [eq(abExperiments.workspaceId, auth.workspaceId)];
        if (funnelId) conds.push(eq(abExperiments.funnelId, funnelId));
        const exps = await tx.select().from(abExperiments).where(and(...conds)).orderBy(desc(abExperiments.createdAt));
        const vars = await tx.select().from(abVariants).where(eq(abVariants.workspaceId, auth.workspaceId));
        return exps.map((e) => ({
          ...e,
          variants: vars.filter((v) => v.experimentId === e.id).map(computeVariantStats),
        }));
      });
      res.json({ experiments: rows });
    } catch (err) {
      next(err);
    }
  });

  router.post('/ab-experiments', requireRole('owner', 'admin', 'manager'), async (req, res, next) => {
    try {
      const parsed = experimentCreateSchema.safeParse(req.body);
      if (!parsed.success) return void res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid experiment.' });
      const d = parsed.data;
      const auth = req.auth!;
      const created = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, async (tx) => {
        const [step] = await tx.select().from(funnelSteps).where(and(eq(funnelSteps.id, d.funnelStepId), eq(funnelSteps.workspaceId, auth.workspaceId))).limit(1);
        if (!step) throw new Error('Funnel step not found.');

        const [exp] = await tx.insert(abExperiments).values({
          workspaceId: auth.workspaceId,
          funnelId: d.funnelId,
          funnelStepId: d.funnelStepId,
          name: d.name,
          status: 'running',
        }).returning();

        const baseAst = step.pageAstJson as { version?: number; nodes?: Array<{ id: string; type: string; props: Record<string, unknown> }> };
        const variantAst = JSON.parse(JSON.stringify(baseAst || { version: 1, nodes: [] }));
        if (d.variantBHeadline && Array.isArray(variantAst.nodes)) {
          const h = variantAst.nodes.find((n: any) => n.type === 'heading');
          if (h) h.props = { ...h.props, text: d.variantBHeadline };
        }

        const [va, vb] = await tx.insert(abVariants).values([
          { workspaceId: auth.workspaceId, experimentId: exp.id, name: d.variantAName, weight: d.weightA, pageAstJson: baseAst, isControl: true },
          { workspaceId: auth.workspaceId, experimentId: exp.id, name: d.variantBName, weight: d.weightB, pageAstJson: variantAst, isControl: false },
        ]).returning();

        return { ...exp, variants: [computeVariantStats(va), computeVariantStats(vb)] };
      });
      res.status(201).json({ experiment: created });
    } catch (err) {
      next(err);
    }
  });

  router.post('/ab-experiments/:id/promote/:variantId', requireRole('owner', 'admin', 'manager'), async (req, res, next) => {
    try {
      const expId = parseUuid(req.params.id);
      const variantId = parseUuid(req.params.variantId);
      if (!expId || !variantId) return void res.status(400).json({ error: 'Invalid experiment or variant id.' });
      const auth = req.auth!;
      const result = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, async (tx) => {
        const [variant] = await tx.select().from(abVariants).where(and(eq(abVariants.id, variantId), eq(abVariants.experimentId, expId))).limit(1);
        const [exp] = await tx.select().from(abExperiments).where(and(eq(abExperiments.id, expId), eq(abExperiments.workspaceId, auth.workspaceId))).limit(1);
        if (!variant || !exp) return null;

        await tx.update(funnelSteps).set({ pageAstJson: variant.pageAstJson, updatedAt: new Date() }).where(eq(funnelSteps.id, exp.funnelStepId));
        const [updatedExp] = await tx.update(abExperiments).set({ status: 'completed', winnerVariantId: variant.id, updatedAt: new Date() }).where(eq(abExperiments.id, exp.id)).returning();
        return { experiment: updatedExp, winner: variant };
      });
      if (!result) return void res.status(404).json({ error: 'Experiment or variant not found.' });

      await domainEvents.emit({
        type: 'ab.winner_promoted',
        workspaceId: auth.workspaceId,
        actorUserId: auth.userId,
        entityType: 'ab_experiment',
        entityId: expId,
        payload: { variantId, winnerName: result.winner.name },
        ipAddress: req.ip,
      });
      res.json(result);
    } catch (err) {
      next(err);
    }
  });

  // Orders list
  router.get('/orders', async (req, res, next) => {
    try {
      const auth = req.auth!;
      const rows = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, async (tx) => {
        const list = await tx.select().from(orders).where(eq(orders.workspaceId, auth.workspaceId)).orderBy(desc(orders.createdAt)).limit(100);
        const items = await tx.select().from(orderItems).where(eq(orderItems.workspaceId, auth.workspaceId));
        return list.map((o) => ({ ...o, items: items.filter((i) => i.orderId === o.id) }));
      });
      res.json({ orders: rows });
    } catch (err) {
      next(err);
    }
  });

  return router;
}
