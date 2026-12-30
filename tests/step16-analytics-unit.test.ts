import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  attributeRevenue,
  computeCampaignKpis,
  computeDeltaPercent,
  type AttributionModel,
} from '../server/src/analytics/attribution.js';

const ALL_MODELS: AttributionModel[] = [
  'first_touch',
  'last_touch',
  'linear',
  'time_decay',
  'position_based',
];

test('Step 16 Unit: all 5 attribution models reconcile EXACTLY to 100% of revenue', () => {
  const touches = [
    { source: 'google_ads', campaign: 'c1', occurredAt: new Date('2026-12-01T00:00:00Z') },
    { source: 'meta_ads', campaign: 'c2', occurredAt: new Date('2026-12-05T00:00:00Z') },
    { source: 'email', campaign: 'c3', occurredAt: new Date('2026-12-08T00:00:00Z') },
    { source: 'google_ads', campaign: 'c4', occurredAt: new Date('2026-12-10T00:00:00Z') },
  ];
  const totals = [10000, 10001, 33333, 99999, 1];

  for (const model of ALL_MODELS) {
    for (const total of totals) {
      const alloc = attributeRevenue({
        model,
        touchpoints: touches,
        revenueCents: total,
        conversionAt: new Date('2026-12-10T12:00:00Z'),
      });
      const sum = alloc.reduce((acc, row) => acc + row.revenueCents, 0);
      assert.equal(sum, total, `Model ${model} failed 100% reconciliation for ${total} cents (got ${sum})`);
    }
  }

  // Exact weighting spot-checks for 4 touches & $100.00 (10000 cents)
  const ft = attributeRevenue({ model: 'first_touch', touchpoints: touches, revenueCents: 10000 });
  assert.deepEqual(ft.map((r) => r.revenueCents), [10000, 0, 0, 0]);

  const lt = attributeRevenue({ model: 'last_touch', touchpoints: touches, revenueCents: 10000 });
  assert.deepEqual(lt.map((r) => r.revenueCents), [0, 0, 0, 10000]);

  const lin = attributeRevenue({ model: 'linear', touchpoints: touches, revenueCents: 10000 });
  assert.deepEqual(lin.map((r) => r.revenueCents), [2500, 2500, 2500, 2500]);

  const pb = attributeRevenue({ model: 'position_based', touchpoints: touches, revenueCents: 10000 });
  assert.deepEqual(pb.map((r) => r.revenueCents), [4000, 1000, 1000, 4000]);

  const td = attributeRevenue({ model: 'time_decay', touchpoints: touches, revenueCents: 10000, conversionAt: new Date('2026-12-10T12:00:00Z') });
  assert.ok(td[3].revenueCents > td[2].revenueCents && td[2].revenueCents > td[1].revenueCents && td[1].revenueCents > td[0].revenueCents);
});

test('Step 16 Unit: ROAS, CAC, CPL, prior-period delta & lp-track.js strictly under 10 KB', () => {
  const k = computeCampaignKpis({ spendCents: 50000, revenueCents: 200000, leadsCount: 25, customersCount: 4 });
  assert.equal(k.roas, 4);
  assert.equal(k.cplCents, 2000);
  assert.equal(k.cacCents, 12500);
  assert.equal(computeDeltaPercent(120, 100), 20);
  assert.equal(computeDeltaPercent(50, 100), -50);

  const pixelPath = path.resolve(process.cwd(), 'lp-track.js');
  const size = fs.statSync(pixelPath).size;
  assert.ok(size > 500 && size < 10240, `Expected lp-track.js < 10 KB, got ${size} bytes`);
});
