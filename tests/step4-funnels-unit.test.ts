import test from 'node:test';
import assert from 'node:assert/strict';
import { computeVariantStats, selectStickyVariant } from '../server/src/funnels/ab.js';
import {
  buildDefaultFunnelStepsAst,
  calculateOrderTotals,
  pageAstSchema,
} from '../server/src/funnels/pricing.js';

test('calculateOrderTotals computes main + order bump + percent/fixed/expired coupons + tax', () => {
  const base = calculateOrderTotals({
    mainUnitCents: 10000,
    bumpUnitCents: 2900,
    coupon: { discountType: 'percent', percentOff: 20, active: true },
    taxRateBps: 800,
  });
  // Subtotal 12900, 20% discount = 2580, taxable = 10320, 8% tax = 826, total = 11146
  assert.equal(base.subtotalCents, 12900);
  assert.equal(base.discountCents, 2580);
  assert.equal(base.taxCents, 826);
  assert.equal(base.totalCents, 11146);
  assert.equal(base.couponApplied, true);

  const expired = calculateOrderTotals({
    mainUnitCents: 5000,
    coupon: { discountType: 'fixed', amountOffCents: 1000, active: true, expiresAt: '2020-01-01T00:00:00Z' },
  });
  assert.equal(expired.couponApplied, false);
  assert.equal(expired.discountCents, 0);
  assert.equal(expired.totalCents, 5000);
});

test('selectStickyVariant is deterministic per visitor and honors traffic weights', () => {
  const variants = [
    { id: 'va', weight: 50 },
    { id: 'vb', weight: 50 },
  ];
  const first = selectStickyVariant(variants, 'visitor_abc', 'exp_1');
  for (let i = 0; i < 20; i++) {
    assert.equal(selectStickyVariant(variants, 'visitor_abc', 'exp_1')?.id, first?.id);
  }
  // Preferred cookie override always wins
  assert.equal(selectStickyVariant(variants, 'visitor_abc', 'exp_1', 'vb')?.id, 'vb');

  let countA = 0;
  for (let i = 0; i < 1000; i++) {
    if (selectStickyVariant(variants, `v_${i}`, 'exp_dist')?.id === 'va') countA++;
  }
  assert.ok(countA > 420 && countA < 580, `Expected roughly 50/50 split, got ${countA}/1000`);
});

test('computeVariantStats computes conversion rate % and revenue per visitor (RPV)', () => {
  const stats = computeVariantStats({
    id: 'v1',
    name: 'Variant A',
    weight: 50,
    isControl: true,
    impressionsCount: 200,
    conversionsCount: 15,
    revenueCents: 150000,
  });
  assert.equal(stats.conversionRatePct, 7.5);
  assert.equal(stats.revenuePerVisitorCents, 750);
});

test('shared pageAstSchema and buildDefaultFunnelStepsAst cover full Step 4 funnel flow', () => {
  const steps = buildDefaultFunnelStepsAst({
    category: 'Solar',
    brandName: 'SunPeak',
    headline: 'Go Solar',
    subheadline: 'Save 60%',
    ctaText: 'Start',
    accentColor: '#2563eb',
  });
  assert.deepEqual(
    steps.map((s) => s.stepType),
    ['opt_in', 'sales_vsl', 'quiz_form', 'order_form', 'upsell_oto', 'downsell', 'thank_you']
  );
  for (const s of steps) {
    assert.equal(pageAstSchema.safeParse(s.pageAstJson).success, true);
  }
});
