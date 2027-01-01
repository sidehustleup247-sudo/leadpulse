import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import {
  buildPackingSlipPdfBytes,
  calculateServerCartTotals,
  calculateShippingRate,
  createAtomicInventoryGuard,
  findAbandonedCartsEligible,
  OutOfStockError,
  renderProductDetailHtml,
  renderStoreCatalogHtml,
  type AuthoritativeCartLine,
} from '../server/src/storefront/service.js';
import { WORKFLOW_TRIGGER_TYPES } from '../server/src/workflows/engine.js';

const ROOT = path.resolve(import.meta.dirname, '..');

test('concurrent last-item checkout prevents overselling (strictly 1 winner, 0 final stock)', async () => {
  const guard = createAtomicInventoryGuard([
    { key: 'v:last-hoodie', stockQty: 1, trackInventory: true },
    { key: 'i:ebook', stockQty: 0, trackInventory: false },
  ]);

  const attempts = await Promise.allSettled(
    Array.from({ length: 5 }, () =>
      guard.reserveAll([
        { storeItemId: 'hoodie', variantId: 'last-hoodie', quantity: 1, title: 'Limited Hoodie (L)' },
        { storeItemId: 'ebook', variantId: null, quantity: 1, title: 'Digital Guide' },
      ])
    )
  );

  const fulfilled = attempts.filter((a) => a.status === 'fulfilled');
  const rejected = attempts.filter((a) => a.status === 'rejected');
  assert.equal(fulfilled.length, 1);
  assert.equal(rejected.length, 4);
  for (const r of rejected) {
    assert.ok(r.reason instanceof OutOfStockError);
  }
  assert.equal(guard.getStock('v:last-hoodie'), 0);

  // Restock after refund restores stock back to 1
  await guard.restockAll([{ storeItemId: 'hoodie', variantId: 'last-hoodie', quantity: 1 }]);
  assert.equal(guard.getStock('v:last-hoodie'), 1);
});

test('server-side price calculation ignores tampered client fields, applies coupon & tax only to taxable items', () => {
  const lines = [
    {
      lineId: 'l1',
      storeItemId: 'p1',
      variantId: 'v1',
      title: 'Ceramic Mug',
      sku: 'MUG-BLK',
      itemType: 'physical' as const,
      quantity: 2,
      unitPriceCents: 2500, // authoritative DB price = $25.00
      weightGrams: 350,
      taxable: true,
      requiresShipping: true,
      trackInventory: true,
      availableStockQty: 10,
      // Attempted client tampering should never be read by calculateServerCartTotals
      clientPriceCents: 100,
    },
    {
      lineId: 'l2',
      storeItemId: 'p2',
      variantId: null,
      title: 'Tax-Exempt Ebook',
      sku: 'EBK-1',
      itemType: 'digital' as const,
      quantity: 1,
      unitPriceCents: 5000,
      weightGrams: 5000, // digital weight ignored for shipping!
      taxable: false,
      requiresShipping: false,
      trackInventory: false,
      availableStockQty: 0,
    },
  ] as unknown as AuthoritativeCartLine[];

  const totals = calculateServerCartTotals({
    lines,
    coupon: { discountType: 'percent', percentOff: 10, active: true },
    shippingRate: { name: 'Standard', rateType: 'flat', flatAmountCents: 900, active: true },
    taxRateBps: 1000, // 10%
    currency: 'USD',
  });

  // 2 * 2500 + 5000 = 10000 ($100.00), NOT tampered $1.00
  assert.equal(totals.subtotalCents, 10000);
  assert.equal(totals.couponApplied, true);
  assert.equal(totals.discountCents, 1000);
  assert.equal(totals.totalWeightGrams, 700); // digital ignored
  assert.equal(totals.requiresShipping, true);
  assert.equal(totals.shippingCents, 900);
  // Taxable share = 5000/10000 = 50% of (10000-1000=9000) = 4500 -> 10% tax = 450
  assert.equal(totals.taxCents, 450);
  assert.equal(totals.totalCents, 9000 + 450 + 900);
});

test('shipping rate rules: flat, free_over, weight_based brackets & digital-only free', () => {
  assert.equal(
    calculateShippingRate({
      rate: { name: 'Flat', rateType: 'flat', flatAmountCents: 1200 },
      subtotalAfterDiscountCents: 5000,
      totalWeightGrams: 400,
      requiresShipping: false,
    }).shippingCents,
    0
  );

  assert.equal(
    calculateShippingRate({
      rate: { name: 'Free Over $75', rateType: 'free_over', flatAmountCents: 1000, freeOverCents: 7500 },
      subtotalAfterDiscountCents: 7499,
      totalWeightGrams: 400,
      requiresShipping: true,
    }).shippingCents,
    1000
  );
  assert.equal(
    calculateShippingRate({
      rate: { name: 'Free Over $75', rateType: 'free_over', flatAmountCents: 1000, freeOverCents: 7500 },
      subtotalAfterDiscountCents: 7500,
      totalWeightGrams: 400,
      requiresShipping: true,
    }).shippingCents,
    0
  );

  const wb = {
    name: 'Weight Tiers',
    rateType: 'weight_based' as const,
    flatAmountCents: 500,
    weightBracketsJson: [
      { maxGrams: 500, amountCents: 600 },
      { maxGrams: 1500, amountCents: 1200 },
    ],
    perKgAmountCents: 400,
  };
  assert.equal(calculateShippingRate({ rate: wb, subtotalAfterDiscountCents: 1000, totalWeightGrams: 500, requiresShipping: true }).shippingCents, 600);
  assert.equal(calculateShippingRate({ rate: wb, subtotalAfterDiscountCents: 1000, totalWeightGrams: 1200, requiresShipping: true }).shippingCents, 1200);
  // Overflow 2400g -> ceil(2.4) = 3 kg * 400 + base 500 = 1700
  assert.equal(calculateShippingRate({ rate: wb, subtotalAfterDiscountCents: 1000, totalWeightGrams: 2400, requiresShipping: true }).shippingCents, 1700);
});

test('abandoned cart detection & workflow trigger types include storefront events', () => {
  const now = new Date('2027-01-01T12:00:00Z');
  const eligible = findAbandonedCartsEligible(
    [
      { id: 'c1', status: 'open', customerEmail: 'buyer@example.com', itemCount: 2, lastActivityAt: '2027-01-01T10:30:00Z' },
      { id: 'c2', status: 'open', customerEmail: 'fresh@example.com', itemCount: 1, lastActivityAt: '2027-01-01T11:45:00Z' },
      { id: 'c3', status: 'open', customerEmail: '', itemCount: 1, lastActivityAt: '2027-01-01T08:00:00Z' },
      { id: 'c4', status: 'open', customerEmail: 'empty@example.com', itemCount: 0, lastActivityAt: '2027-01-01T08:00:00Z' },
      { id: 'c5', status: 'converted', customerEmail: 'done@example.com', itemCount: 2, lastActivityAt: '2027-01-01T08:00:00Z' },
    ],
    { idleMinutes: 60, now }
  );
  assert.deepEqual(eligible.map((c) => c.id), ['c1']);
  assert.ok(WORKFLOW_TRIGGER_TYPES.includes('cart.abandoned'));
  assert.ok(WORKFLOW_TRIGGER_TYPES.includes('order.fulfilled'));
  assert.ok(WORKFLOW_TRIGGER_TYPES.includes('order.cancelled'));
});

test('packing slip PDF generates valid %PDF- bytes and SHA-256 hash', async () => {
  const res = await buildPackingSlipPdfBytes({
    storeName: 'LeadPulse Merch',
    orderNumber: 'LP-123456-AB',
    createdAtIso: '2027-01-01T12:00:00Z',
    customerName: 'Alex Rivera',
    customerEmail: 'alex@example.com',
    shippingAddress: { line1: '100 Main St', city: 'Austin', state: 'TX', postalCode: '78701', country: 'US' },
    items: [{ sku: 'TEE-M', description: 'Espresso Tee', quantity: 2, itemType: 'physical' }],
    carrier: 'UPS',
    trackingNumber: '1Z999AA10123456784',
    currency: 'USD',
    subtotalCents: 6000,
    discountCents: 0,
    shippingCents: 800,
    taxCents: 480,
    totalCents: 7280,
  });
  assert.ok(res.bytes.subarray(0, 5).toString('ascii') === '%PDF-');
  assert.ok(res.bytes.length > 500);
  assert.match(res.sha256, /^[0-9a-f]{64}$/);
});

test('storefront HTML renderers escape XSS payloads and block javascript: image URLs', () => {
  const xssTitle = '<script>alert(1)</script>Mug';
  const catalogHtml = renderStoreCatalogHtml({
    siteName: '<img src=x onerror=alert(1)>Shop',
    siteSlug: 'test-shop',
    assetPrefix: '',
    collections: [{ id: 'col1', name: '<b>Hot</b>', slug: 'hot' }],
    items: [
      {
        id: 'i1',
        title: xssTitle,
        slug: 'mug',
        itemType: 'physical',
        priceCents: 1999,
        currency: 'USD',
        imagesJson: ['javascript:alert(1)'],
        stockQty: 3,
        trackInventory: true,
      },
    ],
  });
  assert.ok(!catalogHtml.includes('<script>alert(1)</script>'));
  assert.ok(!catalogHtml.includes('<img src=x onerror=alert(1)>'));
  assert.ok(!catalogHtml.includes('javascript:alert(1)'));
  assert.ok(catalogHtml.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));

  const detailHtml = renderProductDetailHtml({
    siteName: 'Shop',
    siteSlug: 'test-shop',
    assetPrefix: '',
    item: {
      id: 'i1',
      title: xssTitle,
      slug: 'mug',
      sku: 'M1',
      description: '<svg onload=alert(1)>',
      itemType: 'physical',
      priceCents: 1999,
      currency: 'USD',
      imagesJson: ['https://example.com/mug.jpg'],
      stockQty: 3,
      trackInventory: true,
      requiresShipping: true,
    },
    variants: [],
  });
  assert.ok(!detailHtml.includes('<svg onload=alert(1)>'));
  assert.ok(detailHtml.includes('&lt;svg onload=alert(1)&gt;'));
});

test('migration 0027 enforces FORCE RLS on all 8 storefront tables & sw.js >= v22', () => {
  const sqlText = fs.readFileSync(path.join(ROOT, 'server/migrations/0027_ecommerce_storefront.sql'), 'utf8');
  for (const tbl of [
    'store_collections',
    'store_items',
    'store_variants',
    'carts',
    'cart_items',
    'shipping_zones',
    'shipping_rates',
    'fulfillments',
  ]) {
    assert.ok(sqlText.includes(`lp_v2.${tbl}`), `missing table ${tbl}`);
    assert.ok(sqlText.includes(`'${tbl}'`), `missing RLS array entry ${tbl}`);
  }
  assert.ok(sqlText.includes('FORCE ROW LEVEL SECURITY'));
  assert.ok(sqlText.includes('FROM anon'));
  assert.ok(sqlText.includes('FROM authenticated'));
  assert.ok(sqlText.includes('TO leadpulse_app'));

  const sw = fs.readFileSync(path.join(ROOT, 'sw.js'), 'utf8');
  const m = sw.match(/leadpulse-pwa-v(\d+)/);
  assert.ok(m && Number(m[1]) >= 22, 'expected sw.js cache >= v22');
  assert.ok(sw.includes('/storefront-ui.js'));

  const html = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
  assert.ok(html.includes('id="view-store"'));
  assert.ok(html.includes('data-group-target="store"'));
  const ids = [...html.matchAll(/\bid="([^"]+)"/g)].map((x) => x[1]);
  const seen = new Set<string>();
  const dups: string[] = [];
  for (const id of ids) {
    if (seen.has(id)) dups.push(id);
    seen.add(id);
  }
  assert.deepEqual(dups, [], `duplicate IDs found: ${dups.join(', ')}`);

  const track = fs.readFileSync(path.join(ROOT, 'lp-track.js'));
  assert.ok(track.byteLength < 10_240, `lp-track.js grew past 10 KB (${track.byteLength})`);
});
