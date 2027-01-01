import crypto from 'node:crypto';
import { PDFDocument, StandardFonts, rgb } from 'pdf-lib';
import { and, asc, eq, isNull, lte, or, sql } from 'drizzle-orm';
import { getSystemDb, withTenantDb } from '../db/index.js';
import {
  carts,
  cartItems,
  orders,
  storeItems,
  storeVariants,
  workspaceMemberships,
} from '../db/schema.js';
import { domainEvents } from '../events.js';
import type { CouponInput } from '../funnels/pricing.js';
import { formatCurrencyAmount } from '../payments/gateway-layer.js';
import { escapeHtml, sanitizeColor, sanitizeUrl } from '../sites/renderer.js';

export type ShippingRateType = 'flat' | 'free_over' | 'weight_based';

export interface WeightBracket {
  maxGrams: number;
  amountCents: number;
}

export interface ShippingRateRule {
  id?: string;
  name: string;
  rateType: ShippingRateType;
  flatAmountCents: number;
  freeOverCents?: number | null;
  weightBracketsJson?: WeightBracket[];
  perKgAmountCents?: number;
  active?: boolean;
}

export interface AuthoritativeCartLine {
  lineId: string;
  storeItemId: string;
  variantId?: string | null;
  title: string;
  variantTitle?: string | null;
  sku: string;
  itemType: 'physical' | 'digital';
  quantity: number;
  unitPriceCents: number; // STRICTLY from DB store_items / store_variants
  weightGrams: number;
  taxable: boolean;
  requiresShipping: boolean;
  trackInventory: boolean;
  availableStockQty: number;
  imageUrl?: string;
}

export interface ServerCartTotals {
  lines: Array<AuthoritativeCartLine & { lineTotalCents: number }>;
  subtotalCents: number;
  discountCents: number;
  couponApplied: boolean;
  shippingCents: number;
  shippingRateName: string;
  requiresShipping: boolean;
  totalWeightGrams: number;
  taxCents: number;
  totalCents: number;
  currency: string;
}

export class OutOfStockError extends Error {
  readonly code = 'OUT_OF_STOCK';
  readonly storeItemId: string;
  readonly variantId: string | null;
  constructor(message: string, storeItemId: string, variantId: string | null = null) {
    super(message);
    this.name = 'OutOfStockError';
    this.storeItemId = storeItemId;
    this.variantId = variantId;
  }
}

export const STOREFRONT_PUBLIC_CSP = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "font-src 'self' data:",
  "img-src 'self' data: https:",
  "connect-src 'self'",
  "base-uri 'none'",
  "form-action 'self'",
  "frame-ancestors 'none'",
  "object-src 'none'",
].join('; ');

/**
 * Computes shipping cost strictly from server shipping zone rate rules.
 * Supports: flat, free_over, weight_based (brackets + per-kg overflow).
 */
export function calculateShippingRate(params: {
  rate: ShippingRateRule | null | undefined;
  subtotalAfterDiscountCents: number;
  totalWeightGrams: number;
  requiresShipping: boolean;
}): { shippingCents: number; rateName: string; appliedRule: ShippingRateType | 'digital_free' | 'none' } {
  if (!params.requiresShipping) {
    return { shippingCents: 0, rateName: 'Digital delivery (no shipping)', appliedRule: 'digital_free' };
  }
  const rate = params.rate;
  if (!rate || rate.active === false) {
    return { shippingCents: 0, rateName: 'Standard shipping', appliedRule: 'none' };
  }
  const subtotal = Math.max(0, Math.round(params.subtotalAfterDiscountCents || 0));
  const weightG = Math.max(0, Math.round(params.totalWeightGrams || 0));
  const flat = Math.max(0, Math.round(rate.flatAmountCents || 0));

  if (rate.rateType === 'flat') {
    return { shippingCents: flat, rateName: rate.name, appliedRule: 'flat' };
  }

  if (rate.rateType === 'free_over') {
    const threshold = rate.freeOverCents !== null && rate.freeOverCents !== undefined ? Math.max(0, Math.round(rate.freeOverCents)) : null;
    if (threshold !== null && subtotal >= threshold) {
      return { shippingCents: 0, rateName: `${rate.name} (Free shipping unlocked)`, appliedRule: 'free_over' };
    }
    return { shippingCents: flat, rateName: rate.name, appliedRule: 'free_over' };
  }

  // weight_based
  const brackets = [...(rate.weightBracketsJson || [])]
    .filter((b) => Number.isFinite(b.maxGrams) && Number.isFinite(b.amountCents) && b.maxGrams >= 0 && b.amountCents >= 0)
    .sort((a, b) => a.maxGrams - b.maxGrams);
  for (const b of brackets) {
    if (weightG <= b.maxGrams) {
      return { shippingCents: Math.round(b.amountCents), rateName: rate.name, appliedRule: 'weight_based' };
    }
  }
  const perKg = Math.max(0, Math.round(rate.perKgAmountCents || 0));
  const kgUnits = weightG > 0 ? Math.ceil(weightG / 1000) : 0;
  return {
    shippingCents: flat + kgUnits * perKg,
    rateName: rate.name,
    appliedRule: 'weight_based',
  };
}

/**
 * Computes authoritative cart totals strictly from server DB lines, coupons, tax, and shipping rules.
 * Never reads or trusts any client-supplied price, discount, tax, or shipping amount.
 */
export function calculateServerCartTotals(params: {
  lines: AuthoritativeCartLine[];
  coupon?: CouponInput | null;
  shippingRate?: ShippingRateRule | null;
  taxRateBps?: number;
  currency?: string;
  now?: Date;
}): ServerCartTotals {
  let subtotalCents = 0;
  let taxableSubtotalCents = 0;
  let totalWeightGrams = 0;
  let requiresShipping = false;

  const computedLines = params.lines.map((line) => {
    const qty = Math.min(999, Math.max(1, Math.floor(Number(line.quantity || 1))));
    const unit = Math.max(0, Math.round(Number(line.unitPriceCents || 0)));
    const lineTotalCents = unit * qty;
    subtotalCents += lineTotalCents;
    if (line.taxable) taxableSubtotalCents += lineTotalCents;
    if (line.requiresShipping && line.itemType !== 'digital') {
      requiresShipping = true;
      totalWeightGrams += Math.max(0, Math.round(Number(line.weightGrams || 0))) * qty;
    }
    return { ...line, quantity: qty, unitPriceCents: unit, lineTotalCents };
  });

  let discountCents = 0;
  let couponApplied = false;
  if (params.coupon && params.coupon.active) {
    const now = params.now || new Date();
    const expired = params.coupon.expiresAt && new Date(params.coupon.expiresAt).getTime() < now.getTime();
    const exhausted =
      params.coupon.maxRedemptions !== null &&
      params.coupon.maxRedemptions !== undefined &&
      (params.coupon.redeemedCount ?? 0) >= params.coupon.maxRedemptions;
    if (!expired && !exhausted) {
      if (params.coupon.discountType === 'percent' && params.coupon.percentOff) {
        discountCents = Math.round((subtotalCents * Math.min(100, Math.max(0, params.coupon.percentOff))) / 100);
        couponApplied = true;
      } else if (params.coupon.discountType === 'fixed' && params.coupon.amountOffCents) {
        discountCents = Math.min(subtotalCents, Math.max(0, Math.round(params.coupon.amountOffCents)));
        couponApplied = true;
      }
    }
  }

  const afterDiscount = Math.max(0, subtotalCents - discountCents);
  // Allocate discount proportionally to taxable items
  const taxableAfterDiscount =
    subtotalCents > 0 ? Math.max(0, Math.round(taxableSubtotalCents * (afterDiscount / subtotalCents))) : 0;
  const taxRateBps = Math.max(0, Math.round(Number(params.taxRateBps || 0)));
  const taxCents = taxRateBps > 0 ? Math.round((taxableAfterDiscount * taxRateBps) / 10000) : 0;

  const ship = calculateShippingRate({
    rate: params.shippingRate,
    subtotalAfterDiscountCents: afterDiscount,
    totalWeightGrams,
    requiresShipping,
  });

  return {
    lines: computedLines,
    subtotalCents,
    discountCents,
    couponApplied,
    shippingCents: ship.shippingCents,
    shippingRateName: ship.rateName,
    requiresShipping,
    totalWeightGrams,
    taxCents,
    totalCents: afterDiscount + taxCents + ship.shippingCents,
    currency: String(params.currency || 'USD').toUpperCase(),
  };
}

export interface InventoryTarget {
  storeItemId: string;
  variantId?: string | null;
  quantity: number;
  title?: string;
  trackInventory?: boolean;
}

/**
 * Pure concurrency-safe atomic reservation simulator used in unit tests to verify
 * zero overselling under parallel checkouts for the last item.
 */
export function createAtomicInventoryGuard(initial: Array<{ key: string; stockQty: number; trackInventory: boolean }>) {
  const map = new Map<string, { stockQty: number; trackInventory: boolean }>();
  for (const row of initial) map.set(row.key, { stockQty: row.stockQty, trackInventory: row.trackInventory });
  let chain: Promise<unknown> = Promise.resolve();

  const keyFor = (t: InventoryTarget) => (t.variantId ? `v:${t.variantId}` : `i:${t.storeItemId}`);

  return {
    async reserveAll(targets: InventoryTarget[]): Promise<{ reserved: InventoryTarget[] }> {
      const sorted = [...targets].sort((a, b) => keyFor(a).localeCompare(keyFor(b)));
      const run = chain.then(() => {
        // Validate all first (all-or-nothing transaction semantics)
        for (const t of sorted) {
          const entry = map.get(keyFor(t));
          if (!entry) throw new OutOfStockError(`Item missing (${t.title || t.storeItemId})`, t.storeItemId, t.variantId ?? null);
          if (entry.trackInventory && entry.stockQty < t.quantity) {
            throw new OutOfStockError(`Insufficient stock for ${t.title || t.storeItemId}`, t.storeItemId, t.variantId ?? null);
          }
        }
        // Decrement atomically
        for (const t of sorted) {
          const entry = map.get(keyFor(t))!;
          if (entry.trackInventory) entry.stockQty -= t.quantity;
        }
        return { reserved: sorted };
      });
      chain = run.catch(() => undefined);
      return run;
    },
    async restockAll(targets: InventoryTarget[]): Promise<void> {
      const run = chain.then(() => {
        for (const t of targets) {
          const entry = map.get(keyFor(t));
          if (entry && entry.trackInventory) entry.stockQty += t.quantity;
        }
      });
      chain = run.catch(() => undefined);
      return run;
    },
    getStock(key: string): number {
      return map.get(key)?.stockQty ?? 0;
    },
  };
}

/**
 * Atomic PostgreSQL inventory reservation inside a DB transaction.
 * Locks keys in deterministic sorted order (deadlock-free) and uses conditional UPDATE
 * so two simultaneous buyers cannot both decrement the last item below 0.
 */
export async function reserveInventoryAtomicDb(
  tx: Parameters<Parameters<typeof withTenantDb>[1]>[0],
  targets: InventoryTarget[]
): Promise<void> {
  const sorted = [...targets].sort((a, b) => {
    const ka = a.variantId ? `v:${a.variantId}` : `i:${a.storeItemId}`;
    const kb = b.variantId ? `v:${b.variantId}` : `i:${b.storeItemId}`;
    return ka.localeCompare(kb);
  });

  for (const t of sorted) {
    const qty = Math.max(1, Math.floor(Number(t.quantity || 1)));
    const lockKey = t.variantId ? `store_inv:v:${t.variantId}` : `store_inv:i:${t.storeItemId}`;
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${lockKey}))`);

    if (t.variantId) {
      const updated = await tx
        .update(storeVariants)
        .set({
          stockQty: sql`CASE WHEN ${storeVariants.trackInventory} THEN ${storeVariants.stockQty} - ${qty} ELSE ${storeVariants.stockQty} END`,
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(storeVariants.id, t.variantId),
            eq(storeVariants.active, true),
            or(eq(storeVariants.trackInventory, false), sql`${storeVariants.stockQty} >= ${qty}`)
          )
        )
        .returning({ id: storeVariants.id, stockQty: storeVariants.stockQty });
      if (updated.length === 0) {
        throw new OutOfStockError(`"${t.title || 'Selected variant'}" is out of stock.`, t.storeItemId, t.variantId);
      }
    } else {
      const updated = await tx
        .update(storeItems)
        .set({
          stockQty: sql`CASE WHEN ${storeItems.trackInventory} THEN ${storeItems.stockQty} - ${qty} ELSE ${storeItems.stockQty} END`,
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(storeItems.id, t.storeItemId),
            eq(storeItems.status, 'active'),
            isNull(storeItems.deletedAt),
            or(eq(storeItems.trackInventory, false), sql`${storeItems.stockQty} >= ${qty}`)
          )
        )
        .returning({ id: storeItems.id, stockQty: storeItems.stockQty });
      if (updated.length === 0) {
        throw new OutOfStockError(`"${t.title || 'Item'}" is out of stock.`, t.storeItemId, null);
      }
    }
  }
}

/**
 * Restocks tracked inventory on order cancellation or full refund.
 */
export async function restockInventoryDb(
  tx: Parameters<Parameters<typeof withTenantDb>[1]>[0],
  targets: InventoryTarget[]
): Promise<number> {
  let restockedUnits = 0;
  for (const t of targets) {
    const qty = Math.max(1, Math.floor(Number(t.quantity || 1)));
    if (t.variantId) {
      const updated = await tx
        .update(storeVariants)
        .set({
          stockQty: sql`${storeVariants.stockQty} + ${qty}`,
          updatedAt: new Date(),
        })
        .where(and(eq(storeVariants.id, t.variantId), eq(storeVariants.trackInventory, true)))
        .returning({ id: storeVariants.id });
      if (updated.length > 0) restockedUnits += qty;
    } else {
      const updated = await tx
        .update(storeItems)
        .set({
          stockQty: sql`${storeItems.stockQty} + ${qty}`,
          updatedAt: new Date(),
        })
        .where(and(eq(storeItems.id, t.storeItemId), eq(storeItems.trackInventory, true)))
        .returning({ id: storeItems.id });
      if (updated.length > 0) restockedUnits += qty;
    }
  }
  return restockedUnits;
}

export function generateStoreOrderNumber(): string {
  const num = crypto.randomInt(100000, 999999);
  const tag = crypto.randomBytes(1).toString('hex').toUpperCase();
  return `LP-${num}-${tag}`;
}

export interface AbandonedCartCandidate {
  id: string;
  status: string;
  customerEmail: string;
  itemCount: number;
  lastActivityAt: Date | string;
}

export function findAbandonedCartsEligible(
  candidates: AbandonedCartCandidate[],
  opts: { idleMinutes?: number; now?: Date } = {}
): AbandonedCartCandidate[] {
  const idleMs = Math.max(1, Number(opts.idleMinutes ?? 60)) * 60_000;
  const cutoff = (opts.now || new Date()).getTime() - idleMs;
  return candidates.filter((c) => {
    if (c.status !== 'open') return false;
    if (!String(c.customerEmail || '').trim()) return false;
    if (Number(c.itemCount || 0) <= 0) return false;
    return new Date(c.lastActivityAt).getTime() <= cutoff;
  });
}

export async function scanAndEmitAbandonedCarts(params: {
  workspaceId: string;
  actorUserId: string;
  idleMinutes?: number;
}): Promise<{ abandonedCount: number; cartIds: string[] }> {
  const idleMinutes = Math.max(5, Math.min(10_080, Math.floor(params.idleMinutes ?? 60)));
  const cutoff = new Date(Date.now() - idleMinutes * 60_000);

  const stale = await withTenantDb({ userId: params.actorUserId, workspaceId: params.workspaceId }, async (tx) => {
    const rows = await tx
      .select()
      .from(carts)
      .where(
        and(
          eq(carts.workspaceId, params.workspaceId),
          eq(carts.status, 'open'),
          lte(carts.lastActivityAt, cutoff),
          sql`${carts.customerEmail} <> ''`
        )
      )
      .limit(100);

    const emitted: Array<{ id: string; contactId: string | null; customerEmail: string; itemCount: number; currency: string; siteId: string | null }> = [];
    for (const c of rows) {
      const items = await tx.select({ quantity: cartItems.quantity }).from(cartItems).where(eq(cartItems.cartId, c.id));
      const itemCount = items.reduce((s, i) => s + i.quantity, 0);
      if (itemCount <= 0) continue;
      await tx
        .update(carts)
        .set({ status: 'abandoned', abandonedAt: new Date(), updatedAt: new Date() })
        .where(eq(carts.id, c.id));
      emitted.push({
        id: c.id,
        contactId: c.contactId,
        customerEmail: c.customerEmail,
        itemCount,
        currency: c.currency,
        siteId: c.siteId,
      });
    }
    return emitted;
  });

  for (const c of stale) {
    await domainEvents.emit({
      type: 'cart.abandoned',
      workspaceId: params.workspaceId,
      actorUserId: params.actorUserId,
      entityType: 'cart',
      entityId: c.id,
      payload: {
        cartId: c.id,
        contactId: c.contactId,
        customerEmail: c.customerEmail,
        itemCount: c.itemCount,
        currency: c.currency,
        siteId: c.siteId,
      },
    });
  }
  return { abandonedCount: stale.length, cartIds: stale.map((c) => c.id) };
}

/**
 * Idempotent restock helper triggered by refund/cancellation webhooks or admin refund endpoint.
 */
export async function restockStoreOrderIfNeeded(params: {
  workspaceId: string;
  actorUserId: string;
  orderId: string;
  reason: string;
}): Promise<{ restocked: boolean; units: number }> {
  return withTenantDb({ userId: params.actorUserId, workspaceId: params.workspaceId }, async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${'restock:' + params.orderId}))`);
    const [ord] = await tx
      .select()
      .from(orders)
      .where(and(eq(orders.id, params.orderId), eq(orders.workspaceId, params.workspaceId)))
      .limit(1);
    if (!ord) return { restocked: false, units: 0 };
    const meta = (ord.hiddenFieldsJson || {}) as Record<string, any>;
    if (meta.restocked === 'true' || meta.restocked === true) {
      return { restocked: false, units: 0 };
    }
    let items: InventoryTarget[] = [];
    try {
      const parsed = typeof meta.storeItemsJson === 'string' ? JSON.parse(meta.storeItemsJson) : meta.storeItemsJson;
      if (Array.isArray(parsed)) items = parsed;
    } catch {
      return { restocked: false, units: 0 };
    }
    if (items.length === 0) return { restocked: false, units: 0 };
    const units = await restockInventoryDb(tx, items);
    await tx
      .update(orders)
      .set({
        hiddenFieldsJson: {
          ...meta,
          restocked: 'true',
          restockedReason: params.reason,
          restockedAt: new Date().toISOString(),
        } as Record<string, string>,
        updatedAt: new Date(),
      })
      .where(eq(orders.id, ord.id));
    return { restocked: true, units };
  });
}

let storeListenerWired = false;
export function wireStorefrontOrderListener() {
  if (storeListenerWired) return;
  storeListenerWired = true;
  domainEvents.on('payment.refunded', async (ev) => {
    try {
      const orderId = String(ev.entityId || ev.payload?.orderId || '');
      if (!orderId || !/^[0-9a-f-]{36}$/i.test(orderId)) return;
      const sysDb = getSystemDb();
      const [ord] = await sysDb.select({ workspaceId: orders.workspaceId }).from(orders).where(eq(orders.id, orderId)).limit(1);
      if (!ord) return;
      const [owner] = await sysDb
        .select({ userId: workspaceMemberships.userId })
        .from(workspaceMemberships)
        .where(eq(workspaceMemberships.workspaceId, ord.workspaceId))
        .orderBy(asc(workspaceMemberships.createdAt))
        .limit(1);
      if (!owner) return;
      await restockStoreOrderIfNeeded({
        workspaceId: ord.workspaceId,
        actorUserId: owner.userId,
        orderId,
        reason: 'payment_refunded_webhook',
      });
    } catch (err) {
      console.error('[storefront] restock listener error:', err instanceof Error ? err.message : err);
    }
  });
}

function pdfSafe(s: string): string {
  return String(s ?? '').replace(/[^\x20-\x7E]/g, ' ');
}

export async function buildPackingSlipPdfBytes(params: {
  storeName: string;
  orderNumber: string;
  createdAtIso: string;
  customerName: string;
  customerEmail: string;
  shippingAddress?: Record<string, string>;
  items: Array<{ sku?: string; description: string; quantity: number; itemType?: string }>;
  carrier?: string;
  trackingNumber?: string;
  notes?: string;
  currency?: string;
  subtotalCents: number;
  discountCents: number;
  shippingCents: number;
  taxCents: number;
  totalCents: number;
}): Promise<{ bytes: Buffer; sha256: string }> {
  const doc = await PDFDocument.create();
  const page = doc.addPage([612, 792]);
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);

  let y = 740;
  page.drawText(pdfSafe(`${params.storeName} — PACKING SLIP`), { x: 48, y, size: 18, font: bold, color: rgb(0.09, 0.08, 0.07) });
  y -= 20;
  page.drawText(pdfSafe(`Order: ${params.orderNumber}   Date: ${params.createdAtIso.slice(0, 10)}`), { x: 48, y, size: 10, font, color: rgb(0.34, 0.32, 0.30) });
  y -= 24;

  page.drawText('Ship To:', { x: 48, y, size: 11, font: bold, color: rgb(0.09, 0.08, 0.07) });
  y -= 14;
  page.drawText(pdfSafe(`${params.customerName} (${params.customerEmail})`), { x: 48, y, size: 10, font });
  y -= 13;
  const addr = params.shippingAddress || {};
  const addrLines = [
    addr.line1,
    addr.line2,
    [addr.city, addr.state, addr.postalCode].filter(Boolean).join(', '),
    addr.country,
  ].filter(Boolean);
  for (const line of addrLines) {
    page.drawText(pdfSafe(String(line)), { x: 48, y, size: 10, font });
    y -= 13;
  }
  if (params.carrier || params.trackingNumber) {
    y -= 6;
    page.drawText(pdfSafe(`Carrier: ${params.carrier || '-'}   Tracking: ${params.trackingNumber || '-'}`), { x: 48, y, size: 10, font: bold });
    y -= 16;
  }

  y -= 16;
  page.drawLine({ start: { x: 48, y }, end: { x: 564, y }, thickness: 1, color: rgb(0.84, 0.82, 0.79) });
  y -= 16;
  page.drawText('QTY', { x: 48, y, size: 9, font: bold });
  page.drawText('SKU', { x: 90, y, size: 9, font: bold });
  page.drawText('ITEM', { x: 200, y, size: 9, font: bold });
  page.drawText('TYPE', { x: 495, y, size: 9, font: bold });
  y -= 14;
  for (const item of params.items) {
    if (y < 120) break;
    page.drawText(pdfSafe(String(item.quantity)), { x: 48, y, size: 10, font });
    page.drawText(pdfSafe((item.sku || '-').slice(0, 18)), { x: 90, y, size: 9, font });
    page.drawText(pdfSafe(item.description.slice(0, 48)), { x: 200, y, size: 10, font });
    page.drawText(pdfSafe(item.itemType === 'digital' ? 'Digital' : 'Physical'), { x: 495, y, size: 9, font });
    y -= 16;
  }

  y -= 10;
  page.drawLine({ start: { x: 48, y }, end: { x: 564, y }, thickness: 1, color: rgb(0.84, 0.82, 0.79) });
  y -= 18;
  const cur = params.currency || 'USD';
  const totals = [
    ['Subtotal', formatCurrencyAmount(params.subtotalCents, cur)],
    ['Discount', `-${formatCurrencyAmount(params.discountCents, cur)}`],
    ['Shipping', formatCurrencyAmount(params.shippingCents, cur)],
    ['Tax', formatCurrencyAmount(params.taxCents, cur)],
    ['Total', formatCurrencyAmount(params.totalCents, cur)],
  ];
  for (const [label, val] of totals) {
    page.drawText(pdfSafe(label), { x: 400, y, size: label === 'Total' ? 11 : 9, font: label === 'Total' ? bold : font });
    page.drawText(pdfSafe(val), { x: 490, y, size: label === 'Total' ? 11 : 9, font: label === 'Total' ? bold : font });
    y -= 15;
  }
  if (params.notes) {
    y -= 12;
    page.drawText(pdfSafe(`Notes: ${params.notes.slice(0, 100)}`), { x: 48, y, size: 9, font, color: rgb(0.34, 0.32, 0.30) });
  }

  const raw = await doc.save();
  const bytes = Buffer.from(raw);
  const sha256 = crypto.createHash('sha256').update(bytes).digest('hex');
  return { bytes, sha256 };
}

// ==========================================
// XSS-SAFE PUBLIC STOREFRONT HTML RENDERERS
// ==========================================
function storefrontShell(params: {
  title: string;
  siteName: string;
  siteSlug: string;
  assetPrefix: string;
  primaryColor?: string;
  accentColor?: string;
  bodyHtml: string;
  isolationNotice?: string;
}): string {
  const primary = sanitizeColor(params.primaryColor, '#181512');
  const accent = sanitizeColor(params.accentColor, '#B45023');
  const storeBase = `${params.assetPrefix}/store`;
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${escapeHtml(params.title)}</title>
  <link rel="stylesheet" href="${escapeHtml(params.assetPrefix)}/site-public.css" />
  <style>
    :root { --lp-primary: ${primary}; --lp-accent: ${accent}; }
    .st-grid { display:grid; grid-template-columns:repeat(auto-fill, minmax(240px,1fr)); gap:18px; }
    .st-card { background:var(--lp-surface); border:1px solid rgba(24,21,18,.1); border-radius:14px; overflow:hidden; display:flex; flex-direction:column; }
    .st-card img { width:100%; height:190px; object-fit:cover; background:#EDEAE4; }
    .st-card-body { padding:14px; display:flex; flex-direction:column; gap:6px; flex:1; }
    .st-price { font-weight:800; font-size:1.05rem; font-variant-numeric:tabular-nums; }
    .st-compare { text-decoration:line-through; color:var(--lp-muted); font-size:0.85rem; margin-left:6px; }
    .st-pill { display:inline-block; padding:3px 10px; border-radius:999px; font-size:0.75rem; font-weight:600; background:#F1EFEA; color:#181512; text-decoration:none; }
    .st-pill.active { background:#181512; color:#fff; }
    .st-drawer-bg { position:fixed; inset:0; background:rgba(24,21,18,.48); z-index:40; }
    .st-drawer { position:fixed; top:0; right:0; bottom:0; width:min(420px,100vw); background:#fff; z-index:50; display:flex; flex-direction:column; box-shadow:-12px 0 36px rgba(24,21,18,.18); }
    .st-drawer-head { padding:16px 18px; border-bottom:1px solid #E6E3DC; display:flex; justify-content:space-between; align-items:center; }
    .st-drawer-body { padding:16px 18px; overflow-y:auto; flex:1; }
    .st-drawer-foot { padding:16px 18px; border-top:1px solid #E6E3DC; background:#FAF9F7; }
    .st-input { width:100%; padding:9px 11px; border:1px solid #D6D2CB; border-radius:8px; font-size:0.9rem; margin-bottom:8px; }
    .st-hidden { display:none !important; }
    .st-line { display:flex; justify-content:space-between; gap:10px; padding:10px 0; border-bottom:1px solid #E6E3DC; font-size:0.88rem; }
  </style>
</head>
<body class="lps-body" data-store-slug="${escapeHtml(params.siteSlug)}" data-asset-prefix="${escapeHtml(params.assetPrefix)}">
  ${params.isolationNotice ? `<div class="lps-sandbox-banner">${escapeHtml(params.isolationNotice)}</div>` : ''}
  <header class="lps-nav">
    <div class="lps-nav-inner">
      <a class="lps-brand" href="${escapeHtml(storeBase)}">${escapeHtml(params.siteName)} Store</a>
      <div class="lps-nav-links">
        <a href="${escapeHtml(params.assetPrefix || '/')}">Home</a>
        <a href="${escapeHtml(storeBase)}">Catalog</a>
        <button type="button" class="lps-btn lps-btn-primary lps-btn-sm" id="st-open-cart">Cart (<span id="st-cart-count">0</span>)</button>
      </div>
    </div>
  </header>
  <main class="lps-container lps-section">${params.bodyHtml}</main>
  <div id="st-drawer-bg" class="st-drawer-bg st-hidden"></div>
  <aside id="st-drawer" class="st-drawer st-hidden" aria-label="Shopping Cart">
    <div class="st-drawer-head">
      <strong>Your Cart</strong>
      <button type="button" class="lps-btn lps-btn-outline lps-btn-sm" id="st-close-cart">Close</button>
    </div>
    <div id="st-cart-items" class="st-drawer-body"><p class="lps-text">Loading cart...</p></div>
    <div class="st-drawer-foot">
      <form id="st-coupon-form" style="display:flex;gap:6px;margin-bottom:10px;">
        <input type="text" id="st-coupon-input" class="st-input" style="margin:0;flex:1;" placeholder="Coupon code" />
        <button type="submit" class="lps-btn lps-btn-outline lps-btn-sm">Apply</button>
      </form>
      <div id="st-cart-totals" style="font-size:0.86rem;margin-bottom:10px;font-variant-numeric:tabular-nums;"></div>
      <form id="st-checkout-form">
        <input type="text" name="customerName" class="st-input" placeholder="Full name" required />
        <input type="email" name="customerEmail" class="st-input" placeholder="Email address" required />
        <input type="text" name="line1" class="st-input" placeholder="Shipping address (physical items)" />
        <div style="display:grid;grid-template-columns:1fr 1fr;gap:6px;">
          <input type="text" name="city" class="st-input" placeholder="City" />
          <input type="text" name="postalCode" class="st-input" placeholder="ZIP / Postal" />
        </div>
        <select name="country" class="st-input">
          <option value="US">United States</option>
          <option value="CA">Canada</option>
          <option value="GB">United Kingdom</option>
          <option value="IN">India</option>
          <option value="AU">Australia</option>
          <option value="OTHER">Other</option>
        </select>
        <select name="provider" class="st-input">
          <option value="stripe">Card / Apple Pay / Google Pay (Stripe)</option>
          <option value="razorpay">UPI / Cards / Netbanking (Razorpay)</option>
          <option value="paypal">PayPal</option>
        </select>
        <button type="submit" class="lps-btn lps-btn-primary" style="width:100%;">Complete Order</button>
        <div id="st-checkout-msg" style="font-size:0.82rem;margin-top:6px;color:#57534E;"></div>
      </form>
    </div>
  </aside>
  <footer class="lps-footer"><div class="lps-container lps-footer-inner"><span>${escapeHtml(params.siteName)}</span><span class="lps-footer-note">Powered by LeadPulse Storefront</span></div></footer>
  <script src="/storefront-public.js" defer></script>
</body>
</html>`;
}

export function renderStoreCatalogHtml(params: {
  siteName: string;
  siteSlug: string;
  assetPrefix: string;
  activeCollectionSlug?: string;
  collections: Array<{ id: string; name: string; slug: string }>;
  items: Array<{
    id: string;
    title: string;
    slug: string;
    itemType: string;
    priceCents: number;
    compareAtPriceCents?: number | null;
    currency: string;
    imagesJson: string[];
    stockQty: number;
    trackInventory: boolean;
  }>;
  isolationNotice?: string;
  primaryColor?: string;
  accentColor?: string;
}): string {
  const base = `${params.assetPrefix}/store`;
  const chips = [
    `<a class="st-pill ${!params.activeCollectionSlug ? 'active' : ''}" href="${escapeHtml(base)}">All Products</a>`,
    ...params.collections.map(
      (c) => `<a class="st-pill ${params.activeCollectionSlug === c.slug ? 'active' : ''}" href="${escapeHtml(base)}?collection=${encodeURIComponent(c.slug)}">${escapeHtml(c.name)}</a>`
    ),
  ].join(' ');

  const cards = params.items.length
    ? params.items
        .map((item) => {
          const img = sanitizeUrl(item.imagesJson?.[0], { fallback: '' });
          const imgTag = img
            ? `<img src="${escapeHtml(img)}" alt="${escapeHtml(item.title)}" loading="lazy" />`
            : `<div style="height:190px;background:#EDEAE4;display:flex;align-items:center;justify-content:center;color:#57534E;font-size:0.85rem;">${escapeHtml(item.itemType === 'digital' ? 'Digital Download' : 'Product')}</div>`;
          const soldOut = item.trackInventory && item.stockQty <= 0;
          return `<article class="st-card">
            <a href="${escapeHtml(base)}/product/${encodeURIComponent(item.slug)}">${imgTag}</a>
            <div class="st-card-body">
              <div style="font-size:0.74rem;text-transform:uppercase;color:var(--lp-muted);letter-spacing:0.04em;">${escapeHtml(item.itemType)}</div>
              <a href="${escapeHtml(base)}/product/${encodeURIComponent(item.slug)}" style="font-weight:700;color:var(--lp-text);text-decoration:none;">${escapeHtml(item.title)}</a>
              <div>
                <span class="st-price">${escapeHtml(formatCurrencyAmount(item.priceCents, item.currency))}</span>
                ${item.compareAtPriceCents && item.compareAtPriceCents > item.priceCents ? `<span class="st-compare">${escapeHtml(formatCurrencyAmount(item.compareAtPriceCents, item.currency))}</span>` : ''}
              </div>
              <div style="margin-top:auto;padding-top:8px;">
                <a class="lps-btn ${soldOut ? 'lps-btn-outline' : 'lps-btn-primary'} lps-btn-sm" style="width:100%;" href="${escapeHtml(base)}/product/${encodeURIComponent(item.slug)}">${soldOut ? 'Sold Out' : 'View Details'}</a>
              </div>
            </div>
          </article>`;
        })
        .join('\n')
    : `<p class="lps-text">No active products found in this collection yet.</p>`;

  return storefrontShell({
    title: `${params.siteName} — Store`,
    siteName: params.siteName,
    siteSlug: params.siteSlug,
    assetPrefix: params.assetPrefix,
    primaryColor: params.primaryColor,
    accentColor: params.accentColor,
    isolationNotice: params.isolationNotice,
    bodyHtml: `
      <h1 class="lps-h lps-h1">${escapeHtml(params.siteName)} Catalog</h1>
      <div style="display:flex;flex-wrap:wrap;gap:8px;margin-bottom:20px;">${chips}</div>
      <div class="st-grid">${cards}</div>
    `,
  });
}

export function renderProductDetailHtml(params: {
  siteName: string;
  siteSlug: string;
  assetPrefix: string;
  item: {
    id: string;
    title: string;
    slug: string;
    sku: string;
    description: string;
    itemType: string;
    priceCents: number;
    compareAtPriceCents?: number | null;
    currency: string;
    imagesJson: string[];
    stockQty: number;
    trackInventory: boolean;
    requiresShipping: boolean;
  };
  variants: Array<{
    id: string;
    title: string;
    sku: string;
    priceOverrideCents: number | null;
    stockQty: number;
    trackInventory: boolean;
    active: boolean;
  }>;
  isolationNotice?: string;
  primaryColor?: string;
  accentColor?: string;
}): string {
  const { item } = params;
  const img = sanitizeUrl(item.imagesJson?.[0], { fallback: '' });
  const imgHtml = img
    ? `<img src="${escapeHtml(img)}" alt="${escapeHtml(item.title)}" style="width:100%;border-radius:14px;border:1px solid rgba(24,21,18,.1);" />`
    : `<div style="height:320px;border-radius:14px;background:#EDEAE4;display:flex;align-items:center;justify-content:center;color:#57534E;">${escapeHtml(item.itemType === 'digital' ? 'Digital Product' : 'No Product Image')}</div>`;
  const activeVars = params.variants.filter((v) => v.active);
  const variantSelect = activeVars.length
    ? `<label style="display:block;font-size:0.84rem;font-weight:600;margin-bottom:4px;">Select Option</label>
       <select id="st-variant-select" class="st-input">
         ${activeVars.map((v) => {
           const price = v.priceOverrideCents ?? item.priceCents;
           const sold = v.trackInventory && v.stockQty <= 0;
           return `<option value="${escapeHtml(v.id)}" ${sold ? 'disabled' : ''}>${escapeHtml(v.title)} — ${escapeHtml(formatCurrencyAmount(price, item.currency))}${sold ? ' (Sold out)' : v.trackInventory ? ` (${v.stockQty} left)` : ''}</option>`;
         }).join('')}
       </select>`
    : '';
  const soldOut = activeVars.length === 0 && item.trackInventory && item.stockQty <= 0;

  return storefrontShell({
    title: `${item.title} — ${params.siteName}`,
    siteName: params.siteName,
    siteSlug: params.siteSlug,
    assetPrefix: params.assetPrefix,
    primaryColor: params.primaryColor,
    accentColor: params.accentColor,
    isolationNotice: params.isolationNotice,
    bodyHtml: `
      <a class="lps-back-link" href="${escapeHtml(params.assetPrefix)}/store">&larr; Back to Catalog</a>
      <div class="lps-grid lps-cols-2" style="gap:28px;align-items:start;">
        <div>${imgHtml}</div>
        <div>
          <span class="st-pill">${escapeHtml(item.itemType === 'digital' ? 'Digital Download' : item.requiresShipping ? 'Physical Product' : 'No Shipping')}</span>
          <h1 class="lps-h lps-h2" style="margin-top:10px;">${escapeHtml(item.title)}</h1>
          <div style="margin-bottom:14px;">
            <span class="st-price" style="font-size:1.5rem;">${escapeHtml(formatCurrencyAmount(item.priceCents, item.currency))}</span>
            ${item.compareAtPriceCents && item.compareAtPriceCents > item.priceCents ? `<span class="st-compare">${escapeHtml(formatCurrencyAmount(item.compareAtPriceCents, item.currency))}</span>` : ''}
          </div>
          <p class="lps-text">${escapeHtml(item.description || 'Quality item from our store.')}</p>
          ${item.sku ? `<p class="lps-text" style="font-size:0.8rem;">SKU: ${escapeHtml(item.sku)}</p>` : ''}
          <form id="st-add-form" data-item-id="${escapeHtml(item.id)}" style="max-width:340px;margin-top:16px;">
            ${variantSelect}
            <label style="display:block;font-size:0.84rem;font-weight:600;margin-bottom:4px;">Quantity</label>
            <input type="number" id="st-qty-input" class="st-input" value="1" min="1" max="99" />
            <button type="submit" class="lps-btn lps-btn-primary" style="width:100%;" ${soldOut ? 'disabled' : ''}>${soldOut ? 'Out of Stock' : 'Add to Cart'}</button>
            <div id="st-add-msg" style="font-size:0.82rem;margin-top:6px;color:#57534E;"></div>
          </form>
        </div>
      </div>
    `,
  });
}

export function renderOrderTrackingHtml(params: {
  siteName: string;
  siteSlug: string;
  assetPrefix: string;
  orderNumber: string;
  status: string;
  createdAtIso: string;
  currency: string;
  totalCents: number;
  items: Array<{ description: string; quantity: number; itemType?: string }>;
  fulfillments: Array<{ carrier: string; trackingNumber: string; trackingUrl: string; status: string; shippedAt?: string | null }>;
  isolationNotice?: string;
}): string {
  const rows = params.items
    .map((i) => `<div class="st-line"><span>${escapeHtml(String(i.quantity))}x ${escapeHtml(i.description)}</span><span>${escapeHtml(i.itemType || 'physical')}</span></div>`)
    .join('');
  const ful = params.fulfillments.length
    ? params.fulfillments
        .map((f) => {
          const url = sanitizeUrl(f.trackingUrl, { fallback: '' });
          const link = url ? ` — <a href="${escapeHtml(url)}" target="_blank" rel="noopener noreferrer">Track Package</a>` : '';
          return `<div class="st-line"><span><strong>${escapeHtml(f.status.toUpperCase())}</strong> · ${escapeHtml(f.carrier || 'Carrier')} ${escapeHtml(f.trackingNumber || '')}${link}</span><span>${escapeHtml((f.shippedAt || '').slice(0, 10))}</span></div>`;
        })
        .join('')
    : `<p class="lps-text">Preparing your order — tracking info will appear here once shipped.</p>`;

  const stLower = params.status.toLowerCase();
  const isShipped = params.fulfillments.some((f) => ['shipped', 'delivered', 'in_transit'].includes(f.status.toLowerCase()));
  const isDelivered = params.fulfillments.some((f) => f.status.toLowerCase() === 'delivered');
  const step1Done = true;
  const step2Done = isShipped || stLower === 'fulfilled' || stLower === 'completed';
  const step3Done = isDelivered;

  return storefrontShell({
    title: `Order ${params.orderNumber} — ${params.siteName}`,
    siteName: params.siteName,
    siteSlug: params.siteSlug,
    assetPrefix: params.assetPrefix,
    isolationNotice: params.isolationNotice,
    bodyHtml: `
      <a class="lps-back-link" href="${escapeHtml(params.assetPrefix)}/store">&larr; Continue Shopping</a>
      <div style="background:var(--lp-surface);border:1px solid rgba(24,21,18,.1);border-radius:14px;padding:24px;max-width:680px;">
        <h1 class="lps-h lps-h2">Order ${escapeHtml(params.orderNumber)}</h1>
        <p class="lps-text">Status: <strong>${escapeHtml(params.status.toUpperCase())}</strong> · Placed ${escapeHtml(params.createdAtIso.slice(0, 10))} · Total: <strong>${escapeHtml(formatCurrencyAmount(params.totalCents, params.currency))}</strong></p>
        <ol class="lps-order-timeline" aria-label="Order progress">
          <li class="lps-order-step ${step1Done ? 'is-done' : ''}"><strong>1. Order received</strong><span>Confirmed and logged</span></li>
          <li class="lps-order-step ${step2Done ? 'is-done' : ''}"><strong>2. ${step2Done ? 'Shipped' : 'Preparing'}</strong><span>${step2Done ? 'Carrier handoff complete' : 'Packing your items'}</span></li>
          <li class="lps-order-step ${step3Done ? 'is-done' : ''}"><strong>3. Delivered</strong><span>${step3Done ? 'Order arrived' : 'Tracking updates live'}</span></li>
        </ol>
        <h3 class="lps-h lps-h3" style="margin-top:18px;">Items</h3>
        ${rows}
        <h3 class="lps-h lps-h3" style="margin-top:18px;">Shipment &amp; Fulfillment</h3>
        ${ful}
        <p class="lps-trust-note">Save or print this page anytime to check live fulfillment updates. Your payment and shipping details stay private.</p>
        <div class="lps-confirm-actions">
          <a class="lps-btn lps-btn-primary lps-btn-sm" href="${escapeHtml(params.assetPrefix)}/store">Continue Shopping</a>
          <button type="button" class="lps-btn lps-btn-outline lps-btn-sm" onclick="window.print()">Print Receipt</button>
        </div>
      </div>
    `,
  });
}
