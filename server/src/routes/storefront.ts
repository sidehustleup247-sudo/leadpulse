import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Router, type NextFunction, type Request, type Response } from 'express';
import { and, asc, desc, eq, inArray, isNull, sql } from 'drizzle-orm';
import { z } from 'zod';
import { decryptSecret, generateOpaqueToken } from '../crypto.js';
import { getSystemDb, withTenantDb } from '../db/index.js';
import {
  carts,
  cartItems,
  contacts,
  coupons,
  fulfillments,
  orderItems,
  orders,
  paymentGateways,
  shippingRates,
  shippingZones,
  sites,
  storeCollections,
  storeItems,
  storeVariants,
  workspaceMemberships,
} from '../db/schema.js';
import { getEnv } from '../env.js';
import { getEmailProviderAdapter } from '../email/providers.js';
import { domainEvents } from '../events.js';
import { normalizeEmail, splitFullName } from '../crm/normalize.js';
import { requireAuth, requireRole } from '../middleware/auth.js';
import {
  formatCurrencyAmount,
  getPaymentProvider,
  PaymentNotConfiguredError,
  type GatewayCredentials,
  type PaymentGatewayName,
  type PaymentMode,
} from '../payments/gateway-layer.js';
import { escapeHtml, sanitizeUrl } from '../sites/renderer.js';
import { slugify } from '../validation.js';
import {
  buildPackingSlipPdfBytes,
  calculateServerCartTotals,
  generateStoreOrderNumber,
  OutOfStockError,
  renderOrderTrackingHtml,
  renderProductDetailHtml,
  renderStoreCatalogHtml,
  reserveInventoryAtomicDb,
  restockStoreOrderIfNeeded,
  scanAndEmitAbandonedCarts,
  STOREFRONT_PUBLIC_CSP,
  type AuthoritativeCartLine,
  type InventoryTarget,
  type ShippingRateRule,
} from '../storefront/service.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const FRONTEND_ROOT = path.resolve(__dirname, '../../..');

const uuidParam = z.string().uuid();
const parseUuid = (v: unknown) => {
  const r = uuidParam.safeParse(v);
  return r.success ? r.data : null;
};

const collectionSchema = z.object({
  siteId: z.string().uuid().nullable().optional(),
  name: z.string().trim().min(1).max(120),
  slug: z.string().trim().max(100).optional(),
  description: z.string().trim().max(600).default(''),
  imageUrl: z.string().trim().max(400).default(''),
  position: z.coerce.number().int().min(0).default(0),
  status: z.enum(['draft', 'active']).default('active'),
});

const itemSchema = z.object({
  siteId: z.string().uuid().nullable().optional(),
  collectionId: z.string().uuid().nullable().optional(),
  title: z.string().trim().min(1).max(180),
  slug: z.string().trim().max(120).optional(),
  sku: z.string().trim().max(80).default(''),
  description: z.string().trim().max(2000).default(''),
  images: z.array(z.string().trim().max(500)).max(12).default([]),
  itemType: z.enum(['physical', 'digital']).default('physical'),
  priceCents: z.coerce.number().int().min(0).max(100_000_000),
  compareAtPriceCents: z.coerce.number().int().min(0).max(100_000_000).nullable().optional(),
  currency: z.string().trim().length(3).transform((v) => v.toUpperCase()).default('USD'),
  weightGrams: z.coerce.number().int().min(0).max(1_000_000).default(0),
  taxable: z.boolean().default(true),
  requiresShipping: z.boolean().default(true),
  stockQty: z.coerce.number().int().min(0).max(1_000_000).default(0),
  trackInventory: z.boolean().default(true),
  digitalDownloadUrl: z.string().trim().max(500).default(''),
  status: z.enum(['draft', 'active', 'archived']).default('active'),
});

const variantSchema = z.object({
  sku: z.string().trim().max(80).default(''),
  title: z.string().trim().min(1).max(120),
  options: z.record(z.string()).default({}),
  priceOverrideCents: z.coerce.number().int().min(0).max(100_000_000).nullable().optional(),
  stockQty: z.coerce.number().int().min(0).max(1_000_000).default(0),
  trackInventory: z.boolean().default(true),
  weightGramsOverride: z.coerce.number().int().min(0).max(1_000_000).nullable().optional(),
  active: z.boolean().default(true),
});

const zoneSchema = z.object({
  name: z.string().trim().min(1).max(120),
  countries: z.array(z.string().trim().min(1).max(8).transform((v) => v.toUpperCase())).min(1).default(['*']),
  isDefault: z.boolean().default(false),
  active: z.boolean().default(true),
});

const rateSchema = z.object({
  name: z.string().trim().min(1).max(120),
  rateType: z.enum(['flat', 'free_over', 'weight_based']).default('flat'),
  flatAmountCents: z.coerce.number().int().min(0).max(10_000_000).default(0),
  freeOverCents: z.coerce.number().int().min(0).max(100_000_000).nullable().optional(),
  weightBrackets: z
    .array(z.object({ maxGrams: z.coerce.number().int().min(0), amountCents: z.coerce.number().int().min(0) }))
    .max(20)
    .default([]),
  perKgAmountCents: z.coerce.number().int().min(0).max(10_000_000).default(0),
  active: z.boolean().default(true),
});

const cartAddSchema = z.object({
  storeItemId: z.string().uuid(),
  variantId: z.string().uuid().optional().nullable(),
  quantity: z.coerce.number().int().min(1).max(99).default(1),
});

const checkoutSchema = z.object({
  customerName: z.string().trim().min(1).max(160),
  customerEmail: z.string().trim().email().max(180),
  provider: z.enum(['stripe', 'razorpay', 'paypal']).default('stripe'),
  shippingAddress: z
    .object({
      line1: z.string().trim().max(200).optional().default(''),
      line2: z.string().trim().max(200).optional().default(''),
      city: z.string().trim().max(100).optional().default(''),
      state: z.string().trim().max(100).optional().default(''),
      postalCode: z.string().trim().max(40).optional().default(''),
      country: z.string().trim().max(8).optional().default('US'),
    })
    .optional()
    .default({ line1: '', line2: '', city: '', state: '', postalCode: '', country: 'US' }),
});

async function getWorkspaceOwnerId(workspaceId: string): Promise<string | null> {
  const [owner] = await getSystemDb()
    .select({ userId: workspaceMemberships.userId })
    .from(workspaceMemberships)
    .where(eq(workspaceMemberships.workspaceId, workspaceId))
    .orderBy(asc(workspaceMemberships.createdAt))
    .limit(1);
  return owner?.userId ?? null;
}

async function resolveShippingRateForCountry(workspaceId: string, country: string): Promise<ShippingRateRule | null> {
  const sysDb = getSystemDb();
  const zones = await sysDb
    .select()
    .from(shippingZones)
    .where(and(eq(shippingZones.workspaceId, workspaceId), eq(shippingZones.active, true)))
    .orderBy(desc(shippingZones.isDefault), asc(shippingZones.createdAt));
  if (!zones.length) return null;
  const code = String(country || 'US').toUpperCase();
  const matchedZone =
    zones.find((z) => Array.isArray(z.countriesJson) && z.countriesJson.includes(code)) ||
    zones.find((z) => Array.isArray(z.countriesJson) && z.countriesJson.includes('*')) ||
    zones.find((z) => z.isDefault) ||
    zones[0];
  const [rate] = await sysDb
    .select()
    .from(shippingRates)
    .where(and(eq(shippingRates.zoneId, matchedZone.id), eq(shippingRates.active, true)))
    .orderBy(asc(shippingRates.flatAmountCents))
    .limit(1);
  if (!rate) return null;
  return {
    id: rate.id,
    name: rate.name,
    rateType: rate.rateType as ShippingRateRule['rateType'],
    flatAmountCents: rate.flatAmountCents,
    freeOverCents: rate.freeOverCents,
    weightBracketsJson: rate.weightBracketsJson || [],
    perKgAmountCents: rate.perKgAmountCents,
    active: rate.active,
  };
}

async function loadAuthoritativeCart(cartRow: typeof carts.$inferSelect, countryOverride?: string) {
  const sysDb = getSystemDb();
  const cItems = await sysDb.select().from(cartItems).where(eq(cartItems.cartId, cartRow.id)).orderBy(asc(cartItems.createdAt));
  const lines: AuthoritativeCartLine[] = [];
  let currency = cartRow.currency || 'USD';

  for (const ci of cItems) {
    const [item] = await sysDb
      .select()
      .from(storeItems)
      .where(and(eq(storeItems.id, ci.storeItemId), eq(storeItems.workspaceId, cartRow.workspaceId), eq(storeItems.status, 'active'), isNull(storeItems.deletedAt)))
      .limit(1);
    if (!item) continue;
    currency = item.currency || currency;

    let variant: typeof storeVariants.$inferSelect | undefined;
    if (ci.variantId) {
      const [v] = await sysDb
        .select()
        .from(storeVariants)
        .where(and(eq(storeVariants.id, ci.variantId), eq(storeVariants.storeItemId, item.id), eq(storeVariants.active, true)))
        .limit(1);
      variant = v;
    }

    lines.push({
      lineId: ci.id,
      storeItemId: item.id,
      variantId: variant?.id ?? null,
      title: item.title,
      variantTitle: variant?.title ?? null,
      sku: variant?.sku || item.sku,
      itemType: item.itemType === 'digital' ? 'digital' : 'physical',
      quantity: ci.quantity,
      // STRICTLY authoritative DB prices (ignores any client payload!)
      unitPriceCents: variant?.priceOverrideCents ?? item.priceCents,
      weightGrams: variant?.weightGramsOverride ?? item.weightGrams,
      taxable: item.taxable,
      requiresShipping: item.itemType === 'digital' ? false : item.requiresShipping,
      trackInventory: variant ? variant.trackInventory : item.trackInventory,
      availableStockQty: variant ? variant.stockQty : item.stockQty,
      imageUrl: item.imagesJson?.[0] || '',
    });
  }

  let couponRow: typeof coupons.$inferSelect | null = null;
  if (cartRow.couponCode) {
    const [found] = await sysDb
      .select()
      .from(coupons)
      .where(and(eq(coupons.workspaceId, cartRow.workspaceId), sql`upper(${coupons.code}) = upper(${cartRow.couponCode})`, eq(coupons.active, true)))
      .limit(1);
    couponRow = found ?? null;
  }

  const country = countryOverride || (cartRow.shippingAddressJson as Record<string, string>)?.country || 'US';
  const rate = await resolveShippingRateForCountry(cartRow.workspaceId, country);
  const totals = calculateServerCartTotals({
    lines,
    coupon: couponRow
      ? {
          discountType: couponRow.discountType as 'percent' | 'fixed',
          percentOff: couponRow.percentOff,
          amountOffCents: couponRow.amountOffCents,
          active: couponRow.active,
          expiresAt: couponRow.expiresAt,
          maxRedemptions: couponRow.maxRedemptions,
          redeemedCount: couponRow.redeemedCount,
        }
      : null,
    shippingRate: rate,
    currency,
  });

  return { totals, couponRow, rate };
}

/**
 * Shared public storefront page handler called by BOTH:
 * - Isolated custom domain / subdomain Host-header router (`server/src/routes/sites.ts`)
 * - Sandboxed preview routes (`/store/:siteSlug*`)
 */
export async function handleStorefrontSiteRoute(params: {
  req: Request;
  res: Response;
  siteId: string;
  subPath: string; // '/store', '/store/product/:slug', '/store/order/:orderNumber', '/storefront-public.js'
  assetPrefix: string;
  csp: string;
  isolationNotice?: string;
}): Promise<boolean> {
  const clean = ('/' + String(params.subPath || '').replace(/^\/+/, '')).replace(/\/+$/, '') || '/';
  if (clean === '/storefront-public.js') {
    const full = path.join(FRONTEND_ROOT, 'storefront-public.js');
    if (!fs.existsSync(full)) {
      params.res.status(404).send('Not Found');
      return true;
    }
    params.res.setHeader('Content-Security-Policy', STOREFRONT_PUBLIC_CSP);
    params.res.setHeader('X-Content-Type-Options', 'nosniff');
    params.res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
    params.res.sendFile(full);
    return true;
  }

  if (clean !== '/store' && !clean.startsWith('/store/')) return false;

  const sysDb = getSystemDb();
  const [site] = await sysDb.select().from(sites).where(and(eq(sites.id, params.siteId), isNull(sites.deletedAt))).limit(1);
  if (!site) {
    params.res.status(404).type('html').send('<h1>Store not found</h1>');
    return true;
  }

  params.res.setHeader('Content-Security-Policy', params.csp);
  params.res.setHeader('X-Content-Type-Options', 'nosniff');
  params.res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');

  // 1. Order status tracking page: /store/order/:orderNumber
  const orderMatch = clean.match(/^\/store\/order\/([^/]+)$/);
  if (orderMatch) {
    const orderNumber = decodeURIComponent(orderMatch[1]);
    const token = String(params.req.query.token || '').trim();
    const [ord] = await sysDb
      .select()
      .from(orders)
      .where(and(eq(orders.workspaceId, site.workspaceId), sql`${orders.hiddenFieldsJson}->>'storeOrderNumber' = ${orderNumber}`))
      .limit(1);
    if (!ord) {
      params.res.status(404).type('html').send('<h1>Order not found</h1>');
      return true;
    }
    const meta = (ord.hiddenFieldsJson || {}) as Record<string, string>;
    const tokenBuf = Buffer.from(token);
    const expectedBuf = Buffer.from(String(meta.trackingToken || ''));
    if (!token || expectedBuf.length === 0 || tokenBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(tokenBuf, expectedBuf)) {
      params.res.status(403).type('html').send(`<h1>Access denied</h1><p>Open the tracking link sent to your email for order ${escapeHtml(orderNumber)}.</p>`);
      return true;
    }
    const oiRows = await sysDb.select().from(orderItems).where(eq(orderItems.orderId, ord.id));
    const fulRows = await sysDb.select().from(fulfillments).where(eq(fulfillments.orderId, ord.id)).orderBy(desc(fulfillments.createdAt));
    params.res.type('html').send(
      renderOrderTrackingHtml({
        siteName: site.name,
        siteSlug: site.slug,
        assetPrefix: params.assetPrefix,
        orderNumber,
        status: ord.status,
        createdAtIso: ord.createdAt.toISOString(),
        currency: ord.currency,
        totalCents: ord.totalCents,
        items: oiRows.map((i) => ({ description: i.description, quantity: i.quantity, itemType: i.itemRole })),
        fulfillments: fulRows.map((f) => ({
          carrier: f.carrier,
          trackingNumber: f.trackingNumber,
          trackingUrl: f.trackingUrl,
          status: f.status,
          shippedAt: f.shippedAt?.toISOString() ?? null,
        })),
        isolationNotice: params.isolationNotice,
      })
    );
    return true;
  }

  // 2. Product detail page: /store/product/:slug
  const prodMatch = clean.match(/^\/store\/product\/([^/]+)$/);
  if (prodMatch) {
    const pSlug = decodeURIComponent(prodMatch[1]);
    const [item] = await sysDb
      .select()
      .from(storeItems)
      .where(and(eq(storeItems.workspaceId, site.workspaceId), sql`lower(${storeItems.slug}) = lower(${pSlug})`, eq(storeItems.status, 'active'), isNull(storeItems.deletedAt)))
      .limit(1);
    if (!item) {
      params.res.status(404).type('html').send('<h1>Product not found</h1>');
      return true;
    }
    const vars = await sysDb.select().from(storeVariants).where(and(eq(storeVariants.storeItemId, item.id), eq(storeVariants.active, true))).orderBy(asc(storeVariants.position));
    params.res.type('html').send(
      renderProductDetailHtml({
        siteName: site.name,
        siteSlug: site.slug,
        assetPrefix: params.assetPrefix,
        item,
        variants: vars,
        isolationNotice: params.isolationNotice,
      })
    );
    return true;
  }

  // 3. Catalog Grid: /store
  const colSlug = typeof params.req.query.collection === 'string' ? params.req.query.collection.trim() : '';
  const colRows = await sysDb
    .select()
    .from(storeCollections)
    .where(and(eq(storeCollections.workspaceId, site.workspaceId), eq(storeCollections.status, 'active')))
    .orderBy(asc(storeCollections.position), asc(storeCollections.name));
  const activeCol = colSlug ? colRows.find((c) => c.slug.toLowerCase() === colSlug.toLowerCase()) : undefined;

  const items = await sysDb
    .select()
    .from(storeItems)
    .where(
      activeCol
        ? and(eq(storeItems.workspaceId, site.workspaceId), eq(storeItems.collectionId, activeCol.id), eq(storeItems.status, 'active'), isNull(storeItems.deletedAt))
        : and(eq(storeItems.workspaceId, site.workspaceId), eq(storeItems.status, 'active'), isNull(storeItems.deletedAt))
    )
    .orderBy(desc(storeItems.createdAt));

  params.res.type('html').send(
    renderStoreCatalogHtml({
      siteName: site.name,
      siteSlug: site.slug,
      assetPrefix: params.assetPrefix,
      activeCollectionSlug: activeCol?.slug,
      collections: colRows,
      items,
      isolationNotice: params.isolationNotice,
    })
  );
  return true;
}

/**
 * Public Storefront Pages & Cart/Checkout API (isolated from admin session cookies).
 */
export function createStorefrontPublicRouter() {
  const router = Router();

  router.get('/storefront-public.js', (_req, res) => {
    const full = path.join(FRONTEND_ROOT, 'storefront-public.js');
    if (!fs.existsSync(full)) return void res.status(404).send('Not Found');
    res.setHeader('Content-Security-Policy', STOREFRONT_PUBLIC_CSP);
    res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
    res.sendFile(full);
  });

  const handlePreviewStore = async (req: Request, res: Response, next: NextFunction) => {
    try {
      const siteSlug = String(req.params.siteSlug || '');
      const [site] = await getSystemDb()
        .select({ id: sites.id, slug: sites.slug })
        .from(sites)
        .where(and(sql`lower(${sites.slug}) = lower(${siteSlug})`, isNull(sites.deletedAt)))
        .limit(1);
      if (!site) return void res.status(404).type('html').send('<h1>Store not found</h1>');
      const rest = req.path.slice(`/store/${siteSlug}`.length) || '';
      res.setHeader('X-LeadPulse-Origin-Isolation', 'sandboxed-storefront');
      await handleStorefrontSiteRoute({
        req,
        res,
        siteId: site.id,
        subPath: `/store${rest}`,
        assetPrefix: '',
        csp: `sandbox allow-scripts allow-forms allow-popups allow-same-origin; ${STOREFRONT_PUBLIC_CSP}`,
        isolationNotice: `Storefront Preview — serve on ${site.slug}.leadpulsesites.com or a custom domain in production for separate-origin cookie isolation.`,
      });
    } catch (err) {
      next(err);
    }
  };
  router.get('/store/:siteSlug', handlePreviewStore);
  router.get('/store/:siteSlug/*', handlePreviewStore);

  async function resolveSiteBySlug(slug: string) {
    const [site] = await getSystemDb()
      .select()
      .from(sites)
      .where(and(sql`lower(${sites.slug}) = lower(${slug})`, isNull(sites.deletedAt)))
      .limit(1);
    return site ?? null;
  }

  async function getOrCreateCart(site: typeof sites.$inferSelect, rawToken?: string) {
    const sysDb = getSystemDb();
    const token = String(rawToken || '').trim();
    if (token) {
      const [existing] = await sysDb
        .select()
        .from(carts)
        .where(and(eq(carts.cartToken, token), eq(carts.workspaceId, site.workspaceId), eq(carts.status, 'open')))
        .limit(1);
      if (existing) return existing;
    }
    const ownerId = await getWorkspaceOwnerId(site.workspaceId);
    if (!ownerId) throw new Error('Workspace owner missing.');
    const newToken = generateOpaqueToken(24);
    const [created] = await withTenantDb({ userId: ownerId, workspaceId: site.workspaceId }, (tx) =>
      tx
        .insert(carts)
        .values({
          workspaceId: site.workspaceId,
          siteId: site.id,
          cartToken: newToken,
          status: 'open',
          lastActivityAt: new Date(),
        })
        .returning()
    );
    return created;
  }

  router.get('/api/public/store/:siteSlug/catalog', async (req, res, next) => {
    try {
      const site = await resolveSiteBySlug(String(req.params.siteSlug || ''));
      if (!site) return void res.status(404).json({ error: 'Store not found.' });
      const sysDb = getSystemDb();
      const [cols, items, vars] = await Promise.all([
        sysDb.select().from(storeCollections).where(and(eq(storeCollections.workspaceId, site.workspaceId), eq(storeCollections.status, 'active'))),
        sysDb.select().from(storeItems).where(and(eq(storeItems.workspaceId, site.workspaceId), eq(storeItems.status, 'active'), isNull(storeItems.deletedAt))),
        sysDb.select().from(storeVariants).where(and(eq(storeVariants.workspaceId, site.workspaceId), eq(storeVariants.active, true))),
      ]);
      res.json({ store: { name: site.name, slug: site.slug }, collections: cols, items, variants: vars });
    } catch (err) {
      next(err);
    }
  });

  router.get('/api/public/store/:siteSlug/cart', async (req, res, next) => {
    try {
      const site = await resolveSiteBySlug(String(req.params.siteSlug || ''));
      if (!site) return void res.status(404).json({ error: 'Store not found.' });
      const cart = await getOrCreateCart(site, req.header('x-cart-token') || String(req.query.cartToken || ''));
      const { totals } = await loadAuthoritativeCart(cart);
      res.json({ cartToken: cart.cartToken, couponCode: cart.couponCode, totals });
    } catch (err) {
      next(err);
    }
  });

  router.post('/api/public/store/:siteSlug/cart/items', async (req, res, next) => {
    try {
      const parsed = cartAddSchema.safeParse(req.body);
      if (!parsed.success) return void res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid cart item.' });
      const site = await resolveSiteBySlug(String(req.params.siteSlug || ''));
      if (!site) return void res.status(404).json({ error: 'Store not found.' });
      const ownerId = await getWorkspaceOwnerId(site.workspaceId);
      if (!ownerId) return void res.status(500).json({ error: 'Workspace unavailable.' });

      const cart = await getOrCreateCart(site, req.header('x-cart-token'));
      const sysDb = getSystemDb();
      const [item] = await sysDb
        .select()
        .from(storeItems)
        .where(and(eq(storeItems.id, parsed.data.storeItemId), eq(storeItems.workspaceId, site.workspaceId), eq(storeItems.status, 'active'), isNull(storeItems.deletedAt)))
        .limit(1);
      if (!item) return void res.status(404).json({ error: 'Product not found.' });

      if (parsed.data.variantId) {
        const [v] = await sysDb.select().from(storeVariants).where(and(eq(storeVariants.id, parsed.data.variantId), eq(storeVariants.storeItemId, item.id), eq(storeVariants.active, true))).limit(1);
        if (!v) return void res.status(404).json({ error: 'Variant not found.' });
        if (v.trackInventory && v.stockQty < parsed.data.quantity) return void res.status(409).json({ error: 'Insufficient variant stock.' });
      } else if (item.trackInventory && item.stockQty < parsed.data.quantity) {
        return void res.status(409).json({ error: 'Insufficient stock.' });
      }

      await withTenantDb({ userId: ownerId, workspaceId: site.workspaceId }, async (tx) => {
        const [existingLine] = await tx
          .select()
          .from(cartItems)
          .where(
            parsed.data.variantId
              ? and(eq(cartItems.cartId, cart.id), eq(cartItems.storeItemId, item.id), eq(cartItems.variantId, parsed.data.variantId))
              : and(eq(cartItems.cartId, cart.id), eq(cartItems.storeItemId, item.id), isNull(cartItems.variantId))
          )
          .limit(1);
        if (existingLine) {
          await tx
            .update(cartItems)
            .set({ quantity: Math.min(99, existingLine.quantity + parsed.data.quantity), updatedAt: new Date() })
            .where(eq(cartItems.id, existingLine.id));
        } else {
          await tx.insert(cartItems).values({
            workspaceId: site.workspaceId,
            cartId: cart.id,
            storeItemId: item.id,
            variantId: parsed.data.variantId ?? null,
            quantity: parsed.data.quantity,
          });
        }
        await tx.update(carts).set({ lastActivityAt: new Date(), updatedAt: new Date() }).where(eq(carts.id, cart.id));
      });

      const { totals } = await loadAuthoritativeCart(cart);
      res.json({ cartToken: cart.cartToken, couponCode: cart.couponCode, totals });
    } catch (err) {
      next(err);
    }
  });

  router.patch('/api/public/store/:siteSlug/cart/items/:lineId', async (req, res, next) => {
    try {
      const lineId = parseUuid(req.params.lineId);
      if (!lineId) return void res.status(400).json({ error: 'Invalid line item id.' });
      const site = await resolveSiteBySlug(String(req.params.siteSlug || ''));
      if (!site) return void res.status(404).json({ error: 'Store not found.' });
      const ownerId = await getWorkspaceOwnerId(site.workspaceId);
      if (!ownerId) return void res.status(500).json({ error: 'Workspace unavailable.' });
      const cart = await getOrCreateCart(site, req.header('x-cart-token'));
      const qty = Math.max(0, Math.min(99, Math.floor(Number(req.body?.quantity ?? 0))));

      await withTenantDb({ userId: ownerId, workspaceId: site.workspaceId }, async (tx) => {
        if (qty <= 0) {
          await tx.delete(cartItems).where(and(eq(cartItems.id, lineId), eq(cartItems.cartId, cart.id)));
        } else {
          await tx.update(cartItems).set({ quantity: qty, updatedAt: new Date() }).where(and(eq(cartItems.id, lineId), eq(cartItems.cartId, cart.id)));
        }
        await tx.update(carts).set({ lastActivityAt: new Date(), updatedAt: new Date() }).where(eq(carts.id, cart.id));
      });

      const { totals } = await loadAuthoritativeCart(cart);
      res.json({ cartToken: cart.cartToken, couponCode: cart.couponCode, totals });
    } catch (err) {
      next(err);
    }
  });

  router.post('/api/public/store/:siteSlug/cart/coupon', async (req, res, next) => {
    try {
      const site = await resolveSiteBySlug(String(req.params.siteSlug || ''));
      if (!site) return void res.status(404).json({ error: 'Store not found.' });
      const ownerId = await getWorkspaceOwnerId(site.workspaceId);
      if (!ownerId) return void res.status(500).json({ error: 'Workspace unavailable.' });
      const cart = await getOrCreateCart(site, req.header('x-cart-token'));
      const code = String(req.body?.couponCode || '').trim().toUpperCase().slice(0, 40);

      await withTenantDb({ userId: ownerId, workspaceId: site.workspaceId }, (tx) =>
        tx.update(carts).set({ couponCode: code, lastActivityAt: new Date(), updatedAt: new Date() }).where(eq(carts.id, cart.id))
      );
      cart.couponCode = code;
      const { totals } = await loadAuthoritativeCart(cart);
      res.json({ cartToken: cart.cartToken, couponCode: code, totals });
    } catch (err) {
      next(err);
    }
  });

  // Checkout: atomic inventory decrement inside DB transaction + strictly server-computed totals + Step 8 multi-gateway
  router.post('/api/public/store/:siteSlug/checkout', async (req, res, next) => {
    try {
      const parsed = checkoutSchema.safeParse(req.body);
      if (!parsed.success) return void res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid checkout input.' });
      const site = await resolveSiteBySlug(String(req.params.siteSlug || ''));
      if (!site) return void res.status(404).json({ error: 'Store not found.' });
      const ownerId = await getWorkspaceOwnerId(site.workspaceId);
      if (!ownerId) return void res.status(500).json({ error: 'Workspace unavailable.' });
      const rawToken = req.header('x-cart-token') || '';
      if (!rawToken) return void res.status(400).json({ error: 'Cart token missing.' });

      const [cart] = await getSystemDb()
        .select()
        .from(carts)
        .where(and(eq(carts.cartToken, rawToken), eq(carts.workspaceId, site.workspaceId), eq(carts.status, 'open')))
        .limit(1);
      if (!cart) return void res.status(404).json({ error: 'Open cart not found.' });

      const { totals, couponRow } = await loadAuthoritativeCart(cart, parsed.data.shippingAddress.country);
      if (totals.lines.length === 0) return void res.status(400).json({ error: 'Your cart is empty.' });

      const orderNumber = generateStoreOrderNumber();
      const trackingToken = generateOpaqueToken(16);
      const emailNorm = normalizeEmail(parsed.data.customerEmail);
      const { firstName, lastName } = splitFullName(parsed.data.customerName);

      const invTargets: InventoryTarget[] = totals.lines.map((l) => ({
        storeItemId: l.storeItemId,
        variantId: l.variantId ?? null,
        quantity: l.quantity,
        title: l.variantTitle ? `${l.title} (${l.variantTitle})` : l.title,
        trackInventory: l.trackInventory,
      }));

      let createdOrder: typeof orders.$inferSelect;
      try {
        createdOrder = await withTenantDb({ userId: ownerId, workspaceId: site.workspaceId }, async (tx) => {
          // 1. ATOMIC inventory reservation (deadlock-free advisory locks + conditional stock UPDATE)
          await reserveInventoryAtomicDb(tx, invTargets);

          // 2. Upsert CRM Contact
          let contactId: string | null = null;
          if (emailNorm) {
            const [existingContact] = await tx
              .select({ id: contacts.id })
              .from(contacts)
              .where(and(eq(contacts.workspaceId, site.workspaceId), eq(contacts.email, emailNorm), isNull(contacts.deletedAt)))
              .limit(1);
            if (existingContact) {
              contactId = existingContact.id;
            } else {
              const [nc] = await tx
                .insert(contacts)
                .values({
                  workspaceId: site.workspaceId,
                  firstName,
                  lastName,
                  fullName: parsed.data.customerName,
                  email: emailNorm,
                  source: 'storefront',
                })
                .returning({ id: contacts.id });
              contactId = nc.id;
            }
          }

          // 3. Create order with strictly server-calculated totals
          const [ord] = await tx
            .insert(orders)
            .values({
              workspaceId: site.workspaceId,
              contactId,
              couponId: couponRow && totals.couponApplied ? couponRow.id : null,
              orderKind: 'initial',
              status: 'pending',
              subtotalCents: totals.subtotalCents,
              discountCents: totals.discountCents,
              taxCents: totals.taxCents,
              totalCents: totals.totalCents,
              currency: totals.currency,
              idempotencyKey: `store:${cart.id}`,
              hiddenFieldsJson: {
                storeOrderNumber: orderNumber,
                storeSiteId: site.id,
                storeCartId: cart.id,
                storeItemsJson: JSON.stringify(invTargets),
                shippingCents: String(totals.shippingCents),
                shippingRateName: totals.shippingRateName,
                customerEmail: parsed.data.customerEmail,
                customerName: parsed.data.customerName,
                shippingAddressJson: JSON.stringify(parsed.data.shippingAddress),
                paymentProvider: parsed.data.provider,
                trackingToken,
                restocked: 'false',
              },
            })
            .returning();

          await tx.insert(orderItems).values(
            totals.lines.map((l) => ({
              workspaceId: site.workspaceId,
              orderId: ord.id,
              itemRole: 'main' as const,
              description: l.variantTitle ? `${l.title} (${l.variantTitle})` : l.title,
              quantity: l.quantity,
              unitAmountCents: l.unitPriceCents,
              totalCents: l.lineTotalCents,
            }))
          );

          await tx
            .update(carts)
            .set({
              status: 'converted',
              convertedOrderId: ord.id,
              contactId,
              customerEmail: parsed.data.customerEmail,
              customerName: parsed.data.customerName,
              shippingAddressJson: parsed.data.shippingAddress,
              updatedAt: new Date(),
            })
            .where(eq(carts.id, cart.id));

          return ord;
        });
      } catch (err) {
        if (err instanceof OutOfStockError) {
          return void res.status(409).json({ error: err.message, code: err.code });
        }
        throw err;
      }

      // 4. Invoke Step 8 multi-gateway checkout (honest unconfigured handling when keys missing!)
      const trackingUrl = `/store/${encodeURIComponent(site.slug)}/order/${encodeURIComponent(orderNumber)}?token=${encodeURIComponent(trackingToken)}`;
      let checkoutResult: Record<string, unknown> | null = null;
      let paymentNotice = '';

      const [gw] = await getSystemDb()
        .select()
        .from(paymentGateways)
        .where(and(eq(paymentGateways.workspaceId, site.workspaceId), eq(paymentGateways.provider, parsed.data.provider), eq(paymentGateways.enabled, true)))
        .limit(1);

      if (gw && totals.totalCents > 0) {
        try {
          const creds: GatewayCredentials = gw.credentialsEncrypted
            ? (JSON.parse(decryptSecret(gw.credentialsEncrypted, getEnv().ENCRYPTION_MASTER_KEY)) as GatewayCredentials)
            : {};
          const origin = `${req.protocol}://${req.headers.host}`;
          const resGw = await getPaymentProvider(parsed.data.provider).createCheckout({
            amountMinor: totals.totalCents,
            currency: totals.currency,
            mode: gw.mode as PaymentMode,
            customerEmail: parsed.data.customerEmail,
            customerName: parsed.data.customerName,
            description: `${site.name} Order ${orderNumber}`,
            returnUrl: `${origin}${trackingUrl}`,
            cancelUrl: `${origin}/store/${encodeURIComponent(site.slug)}`,
            idempotencyKey: `store:${createdOrder.id}`,
            credentials: creds,
            metadata: { orderId: createdOrder.id, orderNumber, workspaceId: site.workspaceId },
          });
          await getSystemDb()
            .update(orders)
            .set({ stripePaymentIntentId: resGw.externalOrderId, updatedAt: new Date() })
            .where(eq(orders.id, createdOrder.id));
          checkoutResult = resGw as unknown as Record<string, unknown>;
        } catch (err) {
          paymentNotice = err instanceof PaymentNotConfiguredError ? err.message : `Payment gateway pending setup: ${err instanceof Error ? err.message : 'unavailable'}`;
        }
      } else if (totals.totalCents > 0) {
        paymentNotice = `Order reserved pending payment — configure ${parsed.data.provider} in Platform Settings to collect payment live.`;
      }

      res.status(201).json({
        orderId: createdOrder.id,
        orderNumber,
        trackingToken,
        trackingUrl,
        totals,
        checkout: checkoutResult,
        paymentNotice: paymentNotice || undefined,
      });
    } catch (err) {
      next(err);
    }
  });

  return router;
}

/**
 * Authenticated Admin API for E-Commerce Storefront:
 * Collections, Items/Variants, Shipping Zones/Rates, Orders, Packing Slip PDF, Fulfillments, Refunds & Abandoned Carts.
 */
export function createStorefrontAdminRouter(
  apiRateLimit: (req: Request, res: Response, next: NextFunction) => void | Promise<void>
) {
  const router = Router();
  router.use('/store', apiRateLimit, requireAuth);

  router.get('/store/overview', async (req, res, next) => {
    try {
      const auth = req.auth!;
      const data = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, async (tx) => {
        const [cols, items, vars, zones, rates, storeOrders, fuls, openCarts, siteRows] = await Promise.all([
          tx.select().from(storeCollections).where(eq(storeCollections.workspaceId, auth.workspaceId)).orderBy(asc(storeCollections.position)),
          tx.select().from(storeItems).where(and(eq(storeItems.workspaceId, auth.workspaceId), isNull(storeItems.deletedAt))).orderBy(desc(storeItems.createdAt)),
          tx.select().from(storeVariants).where(eq(storeVariants.workspaceId, auth.workspaceId)).orderBy(asc(storeVariants.position)),
          tx.select().from(shippingZones).where(eq(shippingZones.workspaceId, auth.workspaceId)).orderBy(asc(shippingZones.name)),
          tx.select().from(shippingRates).where(eq(shippingRates.workspaceId, auth.workspaceId)).orderBy(asc(shippingRates.flatAmountCents)),
          tx.select().from(orders).where(and(eq(orders.workspaceId, auth.workspaceId), sql`${orders.hiddenFieldsJson}->>'storeOrderNumber' IS NOT NULL`)).orderBy(desc(orders.createdAt)).limit(50),
          tx.select().from(fulfillments).where(eq(fulfillments.workspaceId, auth.workspaceId)).orderBy(desc(fulfillments.createdAt)).limit(100),
          tx.select().from(carts).where(and(eq(carts.workspaceId, auth.workspaceId), inArray(carts.status, ['open', 'abandoned']))).orderBy(desc(carts.lastActivityAt)).limit(50),
          tx.select({ id: sites.id, name: sites.name, slug: sites.slug }).from(sites).where(and(eq(sites.workspaceId, auth.workspaceId), isNull(sites.deletedAt))),
        ]);
        return { collections: cols, items, variants: vars, shippingZones: zones, shippingRates: rates, orders: storeOrders, fulfillments: fuls, carts: openCarts, sites: siteRows };
      });
      res.json(data);
    } catch (err) {
      next(err);
    }
  });

  // Collections
  router.post('/store/collections', requireRole('owner', 'admin', 'manager'), async (req, res, next) => {
    try {
      const parsed = collectionSchema.safeParse(req.body);
      if (!parsed.success) return void res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid collection.' });
      const auth = req.auth!;
      const [row] = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, (tx) =>
        tx.insert(storeCollections).values({
          workspaceId: auth.workspaceId,
          siteId: parsed.data.siteId ?? null,
          name: parsed.data.name,
          slug: slugify(parsed.data.slug || parsed.data.name, 'collection'),
          description: parsed.data.description,
          imageUrl: parsed.data.imageUrl,
          position: parsed.data.position,
          status: parsed.data.status,
        }).returning()
      );
      res.status(201).json({ collection: row });
    } catch (err) {
      next(err);
    }
  });

  router.delete('/store/collections/:id', requireRole('owner', 'admin', 'manager'), async (req, res, next) => {
    try {
      const id = parseUuid(req.params.id);
      if (!id) return void res.status(400).json({ error: 'Invalid collection id.' });
      const auth = req.auth!;
      await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, (tx) =>
        tx.delete(storeCollections).where(and(eq(storeCollections.id, id), eq(storeCollections.workspaceId, auth.workspaceId)))
      );
      res.json({ ok: true });
    } catch (err) {
      next(err);
    }
  });

  // Items
  router.post('/store/items', requireRole('owner', 'admin', 'manager'), async (req, res, next) => {
    try {
      const parsed = itemSchema.safeParse(req.body);
      if (!parsed.success) return void res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid product.' });
      const auth = req.auth!;
      const [row] = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, (tx) =>
        tx.insert(storeItems).values({
          workspaceId: auth.workspaceId,
          siteId: parsed.data.siteId ?? null,
          collectionId: parsed.data.collectionId ?? null,
          title: parsed.data.title,
          slug: `${slugify(parsed.data.slug || parsed.data.title, 'product')}-${crypto.randomBytes(2).toString('hex')}`,
          sku: parsed.data.sku,
          description: parsed.data.description,
          imagesJson: parsed.data.images,
          itemType: parsed.data.itemType,
          priceCents: parsed.data.priceCents,
          compareAtPriceCents: parsed.data.compareAtPriceCents ?? null,
          currency: parsed.data.currency,
          weightGrams: parsed.data.weightGrams,
          taxable: parsed.data.taxable,
          requiresShipping: parsed.data.itemType === 'digital' ? false : parsed.data.requiresShipping,
          stockQty: parsed.data.stockQty,
          trackInventory: parsed.data.trackInventory,
          digitalDownloadUrl: parsed.data.digitalDownloadUrl,
          status: parsed.data.status,
        }).returning()
      );
      res.status(201).json({ item: row });
    } catch (err) {
      next(err);
    }
  });

  router.patch('/store/items/:id', requireRole('owner', 'admin', 'manager'), async (req, res, next) => {
    try {
      const id = parseUuid(req.params.id);
      if (!id) return void res.status(400).json({ error: 'Invalid item id.' });
      const parsed = itemSchema.partial().safeParse(req.body);
      if (!parsed.success) return void res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid update.' });
      const auth = req.auth!;
      const [updated] = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, (tx) =>
        tx
          .update(storeItems)
          .set({
            ...(parsed.data.title !== undefined ? { title: parsed.data.title } : {}),
            ...(parsed.data.priceCents !== undefined ? { priceCents: parsed.data.priceCents } : {}),
            ...(parsed.data.stockQty !== undefined ? { stockQty: parsed.data.stockQty } : {}),
            ...(parsed.data.status !== undefined ? { status: parsed.data.status } : {}),
            ...(parsed.data.sku !== undefined ? { sku: parsed.data.sku } : {}),
            ...(parsed.data.weightGrams !== undefined ? { weightGrams: parsed.data.weightGrams } : {}),
            ...(parsed.data.trackInventory !== undefined ? { trackInventory: parsed.data.trackInventory } : {}),
            updatedAt: new Date(),
          })
          .where(and(eq(storeItems.id, id), eq(storeItems.workspaceId, auth.workspaceId)))
          .returning()
      );
      if (!updated) return void res.status(404).json({ error: 'Product not found.' });
      res.json({ item: updated });
    } catch (err) {
      next(err);
    }
  });

  router.post('/store/items/:id/variants', requireRole('owner', 'admin', 'manager'), async (req, res, next) => {
    try {
      const itemId = parseUuid(req.params.id);
      if (!itemId) return void res.status(400).json({ error: 'Invalid item id.' });
      const parsed = variantSchema.safeParse(req.body);
      if (!parsed.success) return void res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid variant.' });
      const auth = req.auth!;
      const [row] = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, (tx) =>
        tx.insert(storeVariants).values({
          workspaceId: auth.workspaceId,
          storeItemId: itemId,
          sku: parsed.data.sku,
          title: parsed.data.title,
          optionsJson: parsed.data.options,
          priceOverrideCents: parsed.data.priceOverrideCents ?? null,
          stockQty: parsed.data.stockQty,
          trackInventory: parsed.data.trackInventory,
          weightGramsOverride: parsed.data.weightGramsOverride ?? null,
          active: parsed.data.active,
        }).returning()
      );
      res.status(201).json({ variant: row });
    } catch (err) {
      next(err);
    }
  });

  // Shipping zones & rates
  router.post('/store/shipping-zones', requireRole('owner', 'admin', 'manager'), async (req, res, next) => {
    try {
      const parsed = zoneSchema.safeParse(req.body);
      if (!parsed.success) return void res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid zone.' });
      const auth = req.auth!;
      const [row] = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, (tx) =>
        tx.insert(shippingZones).values({
          workspaceId: auth.workspaceId,
          name: parsed.data.name,
          countriesJson: parsed.data.countries,
          isDefault: parsed.data.isDefault,
          active: parsed.data.active,
        }).returning()
      );
      res.status(201).json({ zone: row });
    } catch (err) {
      next(err);
    }
  });

  router.post('/store/shipping-zones/:zoneId/rates', requireRole('owner', 'admin', 'manager'), async (req, res, next) => {
    try {
      const zoneId = parseUuid(req.params.zoneId);
      if (!zoneId) return void res.status(400).json({ error: 'Invalid zone id.' });
      const parsed = rateSchema.safeParse(req.body);
      if (!parsed.success) return void res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid rate.' });
      const auth = req.auth!;
      const [row] = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, (tx) =>
        tx.insert(shippingRates).values({
          workspaceId: auth.workspaceId,
          zoneId,
          name: parsed.data.name,
          rateType: parsed.data.rateType,
          flatAmountCents: parsed.data.flatAmountCents,
          freeOverCents: parsed.data.freeOverCents ?? null,
          weightBracketsJson: parsed.data.weightBrackets,
          perKgAmountCents: parsed.data.perKgAmountCents,
          active: parsed.data.active,
        }).returning()
      );
      res.status(201).json({ rate: row });
    } catch (err) {
      next(err);
    }
  });

  // Packing Slip PDF
  router.get('/store/orders/:id/packing-slip.pdf', async (req, res, next) => {
    try {
      const orderId = parseUuid(req.params.id);
      if (!orderId) return void res.status(400).json({ error: 'Invalid order id.' });
      const auth = req.auth!;
      const [ord, items, fuls] = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, async (tx) => {
        const [o] = await tx.select().from(orders).where(and(eq(orders.id, orderId), eq(orders.workspaceId, auth.workspaceId))).limit(1);
        const oi = o ? await tx.select().from(orderItems).where(eq(orderItems.orderId, o.id)) : [];
        const fl = o ? await tx.select().from(fulfillments).where(eq(fulfillments.orderId, o.id)).orderBy(desc(fulfillments.createdAt)).limit(1) : [];
        return [o, oi, fl] as const;
      });
      if (!ord) return void res.status(404).json({ error: 'Order not found.' });
      const meta = (ord.hiddenFieldsJson || {}) as Record<string, string>;
      let shippingAddress: Record<string, string> = {};
      try { shippingAddress = JSON.parse(meta.shippingAddressJson || '{}'); } catch {}
      const pdf = await buildPackingSlipPdfBytes({
        storeName: 'LeadPulse Store',
        orderNumber: meta.storeOrderNumber || ord.id.slice(0, 8),
        createdAtIso: ord.createdAt.toISOString(),
        customerName: meta.customerName || 'Customer',
        customerEmail: meta.customerEmail || '',
        shippingAddress,
        items: items.map((i) => ({ description: i.description, quantity: i.quantity, itemType: i.itemRole })),
        carrier: fuls[0]?.carrier || '',
        trackingNumber: fuls[0]?.trackingNumber || '',
        notes: fuls[0]?.notes || '',
        currency: ord.currency,
        subtotalCents: ord.subtotalCents,
        discountCents: ord.discountCents,
        shippingCents: Number(meta.shippingCents || 0),
        taxCents: ord.taxCents,
        totalCents: ord.totalCents,
      });
      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader('Content-Disposition', `inline; filename="packing-slip-${meta.storeOrderNumber || ord.id.slice(0, 8)}.pdf"`);
      res.setHeader('X-Content-SHA256', pdf.sha256);
      res.send(pdf.bytes);
    } catch (err) {
      next(err);
    }
  });

  // Fulfill Order + send tracking number email notification
  router.post('/store/orders/:id/fulfill', requireRole('owner', 'admin', 'manager'), async (req, res, next) => {
    try {
      const orderId = parseUuid(req.params.id);
      if (!orderId) return void res.status(400).json({ error: 'Invalid order id.' });
      const carrier = String(req.body?.carrier || '').trim().slice(0, 80);
      const trackingNumber = String(req.body?.trackingNumber || '').trim().slice(0, 120);
      const trackingUrl = sanitizeUrl(String(req.body?.trackingUrl || ''), { fallback: '' });
      const notes = String(req.body?.notes || '').trim().slice(0, 400);
      const sendEmail = req.body?.sendEmail !== false;
      const auth = req.auth!;

      const [ord, oi] = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, async (tx) => {
        const [o] = await tx.select().from(orders).where(and(eq(orders.id, orderId), eq(orders.workspaceId, auth.workspaceId))).limit(1);
        const items = o ? await tx.select().from(orderItems).where(eq(orderItems.orderId, o.id)) : [];
        return [o, items] as const;
      });
      if (!ord) return void res.status(404).json({ error: 'Order not found.' });
      const meta = (ord.hiddenFieldsJson || {}) as Record<string, string>;
      const orderNumber = meta.storeOrderNumber || ord.id.slice(0, 8);

      const [ful] = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, (tx) =>
        tx.insert(fulfillments).values({
          workspaceId: auth.workspaceId,
          orderId: ord.id,
          orderNumber,
          carrier,
          trackingNumber,
          trackingUrl,
          itemsJson: oi.map((i) => ({ description: i.description, quantity: i.quantity })),
          status: trackingNumber ? 'shipped' : 'packed',
          notes,
          shippedAt: trackingNumber ? new Date() : null,
          notifiedAt: sendEmail && meta.customerEmail ? new Date() : null,
        }).returning()
      );

      let emailSent = false;
      if (sendEmail && meta.customerEmail) {
        try {
          await getEmailProviderAdapter().send({
            stream: 'transactional',
            from: process.env.EMAIL_FROM || 'orders@leadpulse.local',
            to: meta.customerEmail,
            subject: `Your order ${orderNumber} has shipped`,
            text: `Order ${orderNumber} has been marked ${ful.status}. Carrier: ${carrier || 'Standard'}. Tracking: ${trackingNumber || 'N/A'}. ${trackingUrl || ''}`,
            html: `<p>Order <strong>${escapeHtml(orderNumber)}</strong> has been marked <strong>${escapeHtml(ful.status)}</strong>.</p><p>Carrier: ${escapeHtml(carrier || 'Standard')}<br/>Tracking: ${escapeHtml(trackingNumber || 'N/A')}</p>${trackingUrl ? `<p><a href="${escapeHtml(trackingUrl)}">Track Package</a></p>` : ''}`,
          });
          emailSent = true;
        } catch {
          emailSent = false;
        }
      }

      await domainEvents.emit({
        type: 'order.fulfilled',
        workspaceId: auth.workspaceId,
        actorUserId: auth.userId,
        entityType: 'order',
        entityId: ord.id,
        payload: { orderNumber, carrier, trackingNumber, status: ful.status, emailSent },
      });

      res.status(201).json({ fulfillment: ful, emailSent });
    } catch (err) {
      next(err);
    }
  });

  // Partial or full refund + optional atomic restock
  router.post('/store/orders/:id/refund', requireRole('owner', 'admin'), async (req, res, next) => {
    try {
      const orderId = parseUuid(req.params.id);
      if (!orderId) return void res.status(400).json({ error: 'Invalid order id.' });
      const amountCentsReq = req.body?.amountCents !== undefined ? Math.max(0, Math.round(Number(req.body.amountCents))) : undefined;
      const shouldRestock = req.body?.restock !== false;
      const auth = req.auth!;

      const [ord] = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, (tx) =>
        tx.select().from(orders).where(and(eq(orders.id, orderId), eq(orders.workspaceId, auth.workspaceId))).limit(1)
      );
      if (!ord) return void res.status(404).json({ error: 'Order not found.' });
      const meta = (ord.hiddenFieldsJson || {}) as Record<string, string>;
      const provider = (meta.paymentProvider || 'stripe') as PaymentGatewayName;
      const isFullRefund = !amountCentsReq || amountCentsReq >= ord.totalCents;
      const refundAmount = isFullRefund ? ord.totalCents : amountCentsReq!;

      let gatewayResult: { refundId: string; status: string; amountMinor: number } | null = null;
      let gatewayNotice = '';
      if (ord.stripePaymentIntentId) {
        const [gw] = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, (tx) =>
          tx.select().from(paymentGateways).where(and(eq(paymentGateways.workspaceId, auth.workspaceId), eq(paymentGateways.provider, provider))).limit(1)
        );
        if (gw?.credentialsEncrypted) {
          try {
            const creds = JSON.parse(decryptSecret(gw.credentialsEncrypted, getEnv().ENCRYPTION_MASTER_KEY)) as GatewayCredentials;
            gatewayResult = await getPaymentProvider(provider).handleRefund({
              externalPaymentId: ord.stripePaymentIntentId,
              amountMinor: refundAmount,
              currency: ord.currency,
              credentials: creds,
              mode: gw.mode as PaymentMode,
              reason: 'admin_store_refund',
            });
          } catch (err) {
            gatewayNotice = err instanceof Error ? err.message : 'Gateway refund unavailable.';
          }
        }
      }

      if (isFullRefund) {
        await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, (tx) =>
          tx.update(orders).set({ status: 'refunded', refundedAt: new Date(), updatedAt: new Date() }).where(eq(orders.id, ord.id))
        );
      }

      let restockResult = { restocked: false, units: 0 };
      if (shouldRestock && isFullRefund) {
        restockResult = await restockStoreOrderIfNeeded({
          workspaceId: auth.workspaceId,
          actorUserId: auth.userId,
          orderId: ord.id,
          reason: 'admin_refund',
        });
      }

      await domainEvents.emit({
        type: 'payment.refunded',
        workspaceId: auth.workspaceId,
        actorUserId: auth.userId,
        entityType: 'order',
        entityId: ord.id,
        payload: { refundAmountCents: refundAmount, isFullRefund, restocked: restockResult.restocked, provider },
      });
      if (isFullRefund) {
        await domainEvents.emit({
          type: 'order.cancelled',
          workspaceId: auth.workspaceId,
          actorUserId: auth.userId,
          entityType: 'order',
          entityId: ord.id,
          payload: { orderNumber: meta.storeOrderNumber || ord.id, reason: 'refunded', restockedUnits: restockResult.units },
        });
      }

      res.json({
        ok: true,
        orderId: ord.id,
        refundAmountCents: refundAmount,
        refundFormatted: formatCurrencyAmount(refundAmount, ord.currency),
        isFullRefund,
        restock: restockResult,
        gatewayResult,
        gatewayNotice: gatewayNotice || undefined,
      });
    } catch (err) {
      next(err);
    }
  });

  // Abandoned cart scan -> emits cart.abandoned to Workflows!
  router.post('/store/carts/scan-abandoned', requireRole('owner', 'admin', 'manager'), async (req, res, next) => {
    try {
      const auth = req.auth!;
      const idleMinutes = Number(req.body?.idleMinutes ?? 60);
      const result = await scanAndEmitAbandonedCarts({
        workspaceId: auth.workspaceId,
        actorUserId: auth.userId,
        idleMinutes,
      });
      res.json(result);
    } catch (err) {
      next(err);
    }
  });

  return router;
}
