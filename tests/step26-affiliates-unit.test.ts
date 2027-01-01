import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  calculateCommissionSplits,
  canonicalEmailForFraud,
  formatMassPayoutCsv,
  generateReferralCode,
  isSelfReferral,
  pickAttributedAffiliate,
} from '../server/src/affiliates/service.js';

test('Step 10 Affiliates Unit: Tier 1/Tier 2 percent/fixed commission math & recurring splits', () => {
  const splitsPct = calculateCommissionSplits({
    program: { commissionType: 'percent', commissionValue: 2000, recurringEnabled: true, tierRulesJson: { tier1Bps: 2000, tier2Bps: 500, minMaturityDays: 14 } },
    saleAmountCents: 10000,
    affiliateId: 'aff_1',
    parentAffiliateId: 'aff_parent',
    isRecurring: false,
  });
  assert.equal(splitsPct.length, 2);
  assert.equal(splitsPct[0].tier, 1);
  assert.equal(splitsPct[0].amountCents, 2000); // 20%
  assert.equal(splitsPct[1].tier, 2);
  assert.equal(splitsPct[1].amountCents, 500); // 5%

  // Recurring disabled skips renewal commissions
  const skipped = calculateCommissionSplits({
    program: { commissionType: 'percent', commissionValue: 2000, recurringEnabled: false },
    saleAmountCents: 10000,
    affiliateId: 'aff_1',
    isRecurring: true,
  });
  assert.equal(skipped.length, 0);

  // Recurring enabled pays renewal commissions
  const recur = calculateCommissionSplits({
    program: { commissionType: 'percent', commissionValue: 2000, recurringEnabled: true, tierRulesJson: { tier1Bps: 1500, tier2Bps: 500 } },
    saleAmountCents: 10000,
    affiliateId: 'aff_1',
    parentAffiliateId: 'aff_parent',
    isRecurring: true,
  });
  assert.equal(recur[0].amountCents, 1500);
  assert.equal(recur[1].amountCents, 500);

  // Fixed commission capped safely <= saleAmountCents
  const fixed = calculateCommissionSplits({
    program: { commissionType: 'fixed', commissionValue: 5000, recurringEnabled: false },
    saleAmountCents: 3000,
    affiliateId: 'aff_1',
    isRecurring: false,
  });
  assert.equal(fixed[0].amountCents, 3000);
});

test('Step 10 Affiliates Unit: self-referral fraud blocking, cookie window & first/last touch', () => {
  assert.equal(canonicalEmailForFraud('M.aya+test@gmail.com'), 'maya@gmail.com');
  assert.equal(isSelfReferral({ affiliateEmail: 'maya@gmail.com', buyerEmail: 'm.aya+promo@gmail.com' }).blocked, true);
  assert.equal(isSelfReferral({ affiliateIpHash: 'ip_abc', buyerIpHash: 'ip_abc' }).blocked, true);
  assert.equal(isSelfReferral({ sameAccount: true }).blocked, true);
  assert.equal(isSelfReferral({ affiliateEmail: 'partner@co.com', buyerEmail: 'customer@other.com', affiliateIpHash: 'ip1', buyerIpHash: 'ip2' }).blocked, false);

  const now = new Date('2027-01-31T12:00:00Z');
  const clicks = [
    { affiliateId: 'expired', createdAt: new Date('2026-12-01T00:00:00Z') }, // > 30 days old
    { affiliateId: 'first_valid', createdAt: new Date('2027-01-10T00:00:00Z') },
    { affiliateId: 'last_valid', createdAt: new Date('2027-01-25T00:00:00Z') },
  ];
  assert.equal(pickAttributedAffiliate({ clicks, attributionModel: 'first_touch', cookieWindowDays: 30, conversionAt: now }), 'first_valid');
  assert.equal(pickAttributedAffiliate({ clicks, attributionModel: 'last_touch', cookieWindowDays: 30, conversionAt: now }), 'last_valid');
  assert.equal(pickAttributedAffiliate({ clicks: [clicks[0]], attributionModel: 'last_touch', cookieWindowDays: 30, conversionAt: now }), null);

  assert.match(generateReferralCode('Maya Patel'), /^MAYAPA-[A-F0-9]{6}$/);

  const csv = formatMassPayoutCsv([
    { recipientEmail: 'p@test.com', recipientName: 'Pat, Partner', amountCents: 12550, currency: 'USD', payoutMethod: 'paypal', commissionIds: ['c1', 'c2'] },
  ]);
  assert.match(csv, /^recipient_email,recipient_name,amount,currency,payout_method,note,commission_ids/);
  assert.match(csv, /"Pat, Partner",125\.50,USD,paypal/);
  assert.match(csv, /c1\|c2/);
});

test('Step 10 Affiliates Unit: lp-track.js < 10 KB w/ ref capture, refund clawback, FORCE RLS & SW v21', () => {
  const root = process.cwd();
  const trackBuf = fs.readFileSync(path.join(root, 'lp-track.js'));
  assert.ok(trackBuf.length < 10_240, `lp-track.js must stay < 10 KB (got ${trackBuf.length}B)`);
  const trackJs = trackBuf.toString('utf8');
  assert.ok(trackJs.includes("qp('ref')"));
  assert.ok(trackJs.includes("qp('aff')"));
  assert.ok(trackJs.includes('/api/public/affiliates/click'));

  const sql = fs.readFileSync(path.join(root, 'server/migrations/0026_affiliate_manager.sql'), 'utf8');
  for (const tbl of ['affiliate_programs', 'affiliates', 'affiliate_clicks', 'affiliate_payouts', 'affiliate_commissions']) {
    assert.ok(sql.includes(`lp_v2.${tbl}`), `Missing table ${tbl}`);
    assert.ok(sql.includes(`'${tbl}'`), `Missing RLS table ${tbl}`);
  }
  assert.ok(sql.includes('affiliate_commissions_ws_ord_aff_tier_uniq'));
  assert.ok(sql.includes('ENABLE ROW LEVEL SECURITY'));
  assert.ok(sql.includes('FORCE ROW LEVEL SECURITY'));
  assert.ok(sql.includes('REVOKE ALL ON'));

  const svc = fs.readFileSync(path.join(root, 'server/src/affiliates/service.ts'), 'utf8');
  assert.ok(svc.includes("domainEvents.on('payment.succeeded'"));
  assert.ok(svc.includes("domainEvents.on('payment.refunded'"));
  assert.ok(svc.includes("status: 'clawed_back'"));
  assert.ok(svc.includes('onConflictDoNothing'));

  const swText = fs.readFileSync(path.join(root, 'sw.js'), 'utf8');
  const swMatch = swText.match(/leadpulse-pwa-v(\d+)/);
  assert.ok(swMatch && Number(swMatch[1]) >= 21, 'Expected sw.js cache version >= v21');
  assert.ok(swText.includes('/affiliates-ui.js'));

  const html = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
  for (const id of ['view-affiliates', 'aff-program-form', 'aff-partners-tbody', 'aff-commissions-tbody', 'btn-aff-mark-paid']) {
    const matches = html.match(new RegExp(`id="${id}"`, 'g')) || [];
    assert.equal(matches.length, 1, `Expected unique id="${id}" in index.html`);
  }
});
