import crypto from 'node:crypto';
import { and, asc, desc, eq, inArray, isNull, sql } from 'drizzle-orm';
import { getSystemDb, withTenantDb } from '../db/index.js';
import {
  affiliateClicks,
  affiliateCommissions,
  affiliatePrograms,
  affiliates,
  contacts,
  orders,
  workspaceMemberships,
} from '../db/schema.js';
import { domainEvents } from '../events.js';

export function hashVisitorMeta(val: string | undefined | null): string {
  const s = String(val || '').trim();
  if (!s) return '';
  return crypto.createHash('sha256').update(s, 'utf8').digest('hex');
}

export function generateReferralCode(name: string): string {
  const stem = String(name || 'PARTNER')
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '')
    .slice(0, 6) || 'REF';
  const suffix = crypto.randomBytes(3).toString('hex').toUpperCase();
  return `${stem}-${suffix}`;
}

export function canonicalEmailForFraud(email: string | undefined | null): string {
  const s = String(email || '').trim().toLowerCase();
  const at = s.indexOf('@');
  if (at <= 0) return s;
  let local = s.slice(0, at);
  const domain = s.slice(at + 1);
  // Strip +alias tags (e.g. alice+test@gmail.com -> alice@gmail.com)
  const plus = local.indexOf('+');
  if (plus > 0) local = local.slice(0, plus);
  if (domain === 'gmail.com' || domain === 'googlemail.com') {
    local = local.replace(/\./g, '');
  }
  return `${local}@${domain}`;
}

/**
 * Blocks self-referrals via canonical email match, signup/click IP hash match, or matching visitor ID.
 */
export function isSelfReferral(params: {
  affiliateEmail?: string | null;
  buyerEmail?: string | null;
  affiliateIpHash?: string | null;
  buyerIpHash?: string | null;
  clickVisitorId?: string | null;
  buyerVisitorId?: string | null;
  sameAccount?: boolean;
}): { blocked: boolean; reason: string | null } {
  if (params.sameAccount) return { blocked: true, reason: 'same_account_self_referral' };
  const affEm = canonicalEmailForFraud(params.affiliateEmail);
  const buyEm = canonicalEmailForFraud(params.buyerEmail);
  if (affEm && buyEm && affEm === buyEm) return { blocked: true, reason: 'matching_email_self_referral' };
  if (params.affiliateIpHash && params.buyerIpHash && params.affiliateIpHash === params.buyerIpHash) {
    return { blocked: true, reason: 'matching_ip_self_referral' };
  }
  if (params.clickVisitorId && params.buyerVisitorId && params.clickVisitorId === params.buyerVisitorId) {
    return { blocked: false, reason: null }; // Same visitor naturally clicked & bought — only block on affiliate email/IP!
  }
  return { blocked: false, reason: null };
}

export interface ClickCandidate {
  affiliateId: string;
  createdAt: Date;
}

export function pickAttributedAffiliate(params: {
  clicks: ClickCandidate[];
  attributionModel: 'first_touch' | 'last_touch';
  cookieWindowDays: number;
  conversionAt?: Date;
}): string | null {
  const convMs = (params.conversionAt ?? new Date()).getTime();
  const windowMs = Math.max(1, params.cookieWindowDays) * 86_400_000;
  const eligible = params.clicks
    .filter((c) => {
      const t = c.createdAt.getTime();
      return t <= convMs && convMs - t <= windowMs;
    })
    .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
  if (!eligible.length) return null;
  return params.attributionModel === 'first_touch'
    ? eligible[0].affiliateId
    : eligible[eligible.length - 1].affiliateId;
}

export interface CommissionProgramInput {
  commissionType: 'percent' | 'fixed';
  commissionValue: number; // bps for percent (2000 = 20%) OR cents for fixed
  recurringEnabled: boolean;
  tierRulesJson?: { tier1Bps?: number; tier2Bps?: number; minMaturityDays?: number };
}

export interface CommissionSplit {
  affiliateId: string;
  tier: 1 | 2;
  amountCents: number;
  maturityDate: Date;
}

export function calculateCommissionSplits(params: {
  program: CommissionProgramInput;
  saleAmountCents: number;
  affiliateId: string;
  parentAffiliateId?: string | null;
  isRecurring: boolean;
  now?: Date;
}): CommissionSplit[] {
  const sale = Math.max(0, Math.round(params.saleAmountCents));
  if (sale === 0) return [];
  if (params.isRecurring && !params.program.recurringEnabled) return [];

  const now = params.now ?? new Date();
  const maturityDays = Math.max(0, Number(params.program.tierRulesJson?.minMaturityDays ?? 14));
  const maturityDate = new Date(now.getTime() + maturityDays * 86_400_000);

  const tier1Raw =
    params.program.commissionType === 'fixed'
      ? Math.round(params.program.commissionValue)
      : Math.floor((sale * (params.program.tierRulesJson?.tier1Bps ?? params.program.commissionValue)) / 10_000);
  const tier1Amount = Math.max(0, Math.min(sale, tier1Raw));

  const out: CommissionSplit[] = [];
  if (tier1Amount > 0) {
    out.push({ affiliateId: params.affiliateId, tier: 1, amountCents: tier1Amount, maturityDate });
  }

  const tier2Bps = Math.max(0, Number(params.program.tierRulesJson?.tier2Bps ?? 0));
  if (params.parentAffiliateId && params.parentAffiliateId !== params.affiliateId && tier2Bps > 0) {
    const tier2Amount = Math.max(0, Math.min(sale - tier1Amount, Math.floor((sale * tier2Bps) / 10_000)));
    if (tier2Amount > 0) {
      out.push({ affiliateId: params.parentAffiliateId, tier: 2, amountCents: tier2Amount, maturityDate });
    }
  }
  return out;
}

function csvCell(v: unknown): string {
  const s = String(v ?? '');
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export function formatMassPayoutCsv(
  rows: Array<{
    recipientEmail: string;
    recipientName: string;
    amountCents: number;
    currency: string;
    payoutMethod: string;
    commissionIds: string[];
  }>
): string {
  const header = ['recipient_email', 'recipient_name', 'amount', 'currency', 'payout_method', 'note', 'commission_ids'].join(',');
  const lines = rows.map((r) =>
    [
      csvCell(r.recipientEmail),
      csvCell(r.recipientName),
      csvCell((r.amountCents / 100).toFixed(2)),
      csvCell(r.currency.toUpperCase()),
      csvCell(r.payoutMethod),
      csvCell(`LeadPulse affiliate payout (${r.commissionIds.length} commissions)`),
      csvCell(r.commissionIds.join('|')),
    ].join(',')
  );
  return [header, ...lines].join('\n');
}

export async function recordAffiliateCommissionForOrder(params: {
  workspaceId: string;
  actorUserId: string;
  orderId: string;
  saleAmountCents: number;
  currency?: string;
  referralCode?: string;
  buyerEmail?: string;
  buyerIpHash?: string;
  isRecurring?: boolean;
}) {
  const sysDb = getSystemDb();
  let aff: typeof affiliates.$inferSelect | undefined;
  if (params.referralCode) {
    [aff] = await sysDb
      .select()
      .from(affiliates)
      .where(and(eq(affiliates.workspaceId, params.workspaceId), eq(affiliates.referralCode, params.referralCode.trim().toUpperCase()), eq(affiliates.status, 'active')))
      .limit(1);
  }
  if (!aff) {
    return { created: 0, reason: 'no_active_affiliate' };
  }

  const [program] = await sysDb.select().from(affiliatePrograms).where(eq(affiliatePrograms.id, aff.programId)).limit(1);
  if (!program || !program.isActive) return { created: 0, reason: 'program_inactive' };

  const fraud = isSelfReferral({
    affiliateEmail: aff.email,
    buyerEmail: params.buyerEmail,
    affiliateIpHash: aff.signupIpHash,
    buyerIpHash: params.buyerIpHash,
  });
  if (fraud.blocked) return { created: 0, reason: fraud.reason };

  const splits = calculateCommissionSplits({
    program: {
      commissionType: program.commissionType as 'percent' | 'fixed',
      commissionValue: program.commissionValue,
      recurringEnabled: program.recurringEnabled,
      tierRulesJson: program.tierRulesJson,
    },
    saleAmountCents: params.saleAmountCents,
    affiliateId: aff.id,
    parentAffiliateId: aff.parentAffiliateId,
    isRecurring: Boolean(params.isRecurring),
  });

  if (!splits.length) return { created: 0, reason: 'zero_commission' };

  let createdCount = 0;
  await withTenantDb({ userId: params.actorUserId, workspaceId: params.workspaceId }, async (tx) => {
    for (const sp of splits) {
      const ins = await tx
        .insert(affiliateCommissions)
        .values({
          workspaceId: params.workspaceId,
          programId: program.id,
          affiliateId: sp.affiliateId,
          orderId: params.orderId,
          tier: sp.tier,
          saleAmountCents: params.saleAmountCents,
          amountCents: sp.amountCents,
          currency: (params.currency || 'USD').toUpperCase(),
          isRecurring: Boolean(params.isRecurring),
          status: program.autoApprove ? 'approved' : 'pending',
          maturityDate: sp.maturityDate,
        })
        .onConflictDoNothing({
          target: [affiliateCommissions.workspaceId, affiliateCommissions.orderId, affiliateCommissions.affiliateId, affiliateCommissions.tier],
        })
        .returning();
      if (ins.length > 0) createdCount += 1;
    }
  });

  if (createdCount > 0) {
    await domainEvents.emit({
      type: 'affiliate.commission_created',
      workspaceId: params.workspaceId,
      actorUserId: params.actorUserId,
      entityType: 'order',
      entityId: params.orderId,
      payload: { affiliateId: aff.id, referralCode: aff.referralCode, createdCount },
    });
  }
  return { created: createdCount };
}

export async function clawbackCommissionsForOrder(params: {
  workspaceId: string;
  actorUserId: string;
  orderId: string;
  reason: string;
}) {
  const updated = await withTenantDb({ userId: params.actorUserId, workspaceId: params.workspaceId }, (tx) =>
    tx
      .update(affiliateCommissions)
      .set({ status: 'clawed_back', clawbackReason: params.reason, updatedAt: new Date() })
      .where(
        and(
          eq(affiliateCommissions.workspaceId, params.workspaceId),
          eq(affiliateCommissions.orderId, params.orderId),
          inArray(affiliateCommissions.status, ['pending', 'approved'])
        )
      )
      .returning({ id: affiliateCommissions.id })
  );
  if (updated.length > 0) {
    await domainEvents.emit({
      type: 'affiliate.commission_clawed_back',
      workspaceId: params.workspaceId,
      actorUserId: params.actorUserId,
      entityType: 'order',
      entityId: params.orderId,
      payload: { clawedBackCount: updated.length, reason: params.reason },
    });
  }
  return { clawedBackCount: updated.length };
}

let affListenerWired = false;
export function wireAffiliatePaymentListener() {
  if (affListenerWired) return;
  affListenerWired = true;

  domainEvents.on('payment.succeeded', async (ev) => {
    try {
      const orderId = String(ev.entityId || ev.payload?.orderId || '');
      if (!orderId) return;
      const sysDb = getSystemDb();
      let refCode = String(ev.payload?.referralCode || ev.payload?.refCode || '');
      let buyerEmail = String(ev.payload?.customerEmail || '');
      let amountCents = Number(ev.payload?.amountMinor || ev.payload?.amountCents || 0);
      const currency = String(ev.payload?.currency || 'USD');

      const [ord] = await sysDb.select().from(orders).where(eq(orders.id, orderId)).limit(1).catch(() => [undefined]);
      if (ord) {
        if (!amountCents) amountCents = ord.totalCents;
        if (ord.contactId && !buyerEmail) {
          const [c] = await sysDb.select({ email: contacts.email, customFieldsJson: contacts.customFieldsJson }).from(contacts).where(eq(contacts.id, ord.contactId)).limit(1);
          buyerEmail = c?.email || '';
          if (!refCode) refCode = String((c?.customFieldsJson as any)?.refCode || '');
        }
      }
      if (!refCode || !amountCents) return;

      await recordAffiliateCommissionForOrder({
        workspaceId: ev.workspaceId,
        actorUserId: ev.actorUserId,
        orderId,
        saleAmountCents: amountCents,
        currency,
        referralCode: refCode,
        buyerEmail,
        isRecurring: Boolean(ev.payload?.isRecurring || ev.payload?.externalSubscriptionId),
      });
    } catch (err) {
      console.error('[affiliates] payment.succeeded hook error:', err instanceof Error ? err.message : err);
    }
  });

  domainEvents.on('payment.refunded', async (ev) => {
    try {
      const orderId = String(ev.entityId || ev.payload?.orderId || '');
      if (!orderId) return;
      await clawbackCommissionsForOrder({
        workspaceId: ev.workspaceId,
        actorUserId: ev.actorUserId,
        orderId,
        reason: 'payment_refunded_or_chargeback',
      });
    } catch (err) {
      console.error('[affiliates] payment.refunded clawback error:', err instanceof Error ? err.message : err);
    }
  });
}
