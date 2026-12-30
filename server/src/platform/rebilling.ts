import { desc, eq } from 'drizzle-orm';
import { withTenantDb } from '../db/index.js';
import { saasPlans, tenantSubscriptions, usageLedger } from '../db/schema.js';
import { domainEvents } from '../events.js';

export const DEFAULT_SAAS_PLANS = [
  {
    name: 'Starter',
    slug: 'starter-97',
    monthlyPriceCents: 9700,
    includedCreditsMicros: 10_000_000, // $10
    markupRulesJson: { sms_segment: 30, voice_minute: 35, email_send: 25, ai_token: 40, domain_purchase: 20 },
  },
  {
    name: 'Growth',
    slug: 'growth-297',
    monthlyPriceCents: 29700,
    includedCreditsMicros: 25_000_000, // $25
    markupRulesJson: { sms_segment: 20, voice_minute: 25, email_send: 15, ai_token: 30, domain_purchase: 15 },
  },
  {
    name: 'Scale',
    slug: 'scale-497',
    monthlyPriceCents: 49700,
    includedCreditsMicros: 50_000_000, // $50
    markupRulesJson: { sms_segment: 10, voice_minute: 15, email_send: 10, ai_token: 20, domain_purchase: 10 },
  },
] as const;

export function calculateMarkedUpCharge(params: {
  wholesaleMicros: number;
  unit: string;
  markupRules: Record<string, number>;
}): { wholesaleMicros: number; markupPct: number; markupMicros: number; billedMicros: number } {
  const wholesale = Math.max(0, Math.round(params.wholesaleMicros));
  const markupPct = Math.max(0, Number(params.markupRules[params.unit] ?? 0));
  const markupMicros = Math.round(wholesale * (markupPct / 100));
  return {
    wholesaleMicros: wholesale,
    markupPct,
    markupMicros,
    billedMicros: wholesale + markupMicros,
  };
}

/**
 * Atomic SaaS Mode usage rebilling: applies plan + tenant override markup %, debits usage_ledger,
 * auto-tops up when crossing threshold (if enabled), and raises overage alerts!
 */
export async function debitUsageWithRebilling(params: {
  workspaceId: string;
  actorUserId: string;
  unit: string;
  unitsCount: number;
  wholesaleMicrosPerUnit: number;
  idempotencyKey: string;
}) {
  const res = await withTenantDb({ userId: params.actorUserId, workspaceId: params.workspaceId }, async (tx) => {
    const [sub] = await tx.select().from(tenantSubscriptions).where(eq(tenantSubscriptions.workspaceId, params.workspaceId)).limit(1);
    const plan = sub?.planId
      ? (await tx.select().from(saasPlans).where(eq(saasPlans.id, sub.planId)).limit(1))[0] || null
      : null;

    const mergedRules: Record<string, number> = {
      ...(plan?.markupRulesJson as Record<string, number> || {}),
      ...(sub?.customMarkupOverridesJson as Record<string, number> || {}),
    };
    const wholesaleTotal = Math.max(0, Math.round(params.wholesaleMicrosPerUnit * params.unitsCount));
    const pricing = calculateMarkedUpCharge({
      wholesaleMicros: wholesaleTotal,
      unit: params.unit,
      markupRules: mergedRules,
    });

    const [last] = await tx
      .select()
      .from(usageLedger)
      .where(eq(usageLedger.workspaceId, params.workspaceId))
      .orderBy(desc(usageLedger.createdAt))
      .limit(1);
    const startBalance = last?.balanceAfterMicros ?? 0;
    const rawProjectedBalance = startBalance - pricing.billedMicros;
    let runningBalance = startBalance;
    let autoToppedUpMicros = 0;

    // Auto-top-up BEFORE debit when projected balance drops below threshold so balance_after_micros stays >= 0
    if (sub?.autoTopupEnabled && plan && rawProjectedBalance < plan.autoTopupThresholdMicros) {
      autoToppedUpMicros = Math.max(0, plan.autoTopupAmountMicros);
      if (autoToppedUpMicros > 0) {
        runningBalance += autoToppedUpMicros;
        await tx.insert(usageLedger).values({
          workspaceId: params.workspaceId,
          entryType: 'credit',
          amountMicros: autoToppedUpMicros,
          balanceAfterMicros: runningBalance,
          unit: 'auto_topup',
          unitsCount: 1,
          idempotencyKey: `topup_${params.idempotencyKey}`,
          description: `Auto-top-up triggered below ${plan.autoTopupThresholdMicros} micros`,
        });
      }
    }

    if (runningBalance < pricing.billedMicros) {
      const err = new Error('Insufficient prepaid wallet balance for rebilling debit.') as Error & { statusCode?: number };
      err.statusCode = 402;
      throw err;
    }

    const finalBalance = runningBalance - pricing.billedMicros;
    if (pricing.billedMicros > 0) {
      await tx.insert(usageLedger).values({
        workspaceId: params.workspaceId,
        entryType: 'debit',
        amountMicros: pricing.billedMicros,
        balanceAfterMicros: finalBalance,
        unit: params.unit,
        unitsCount: params.unitsCount,
        idempotencyKey: params.idempotencyKey,
        description: `SaaS Rebill ${params.unit} x${params.unitsCount} (wholesale ${pricing.wholesaleMicros} + ${pricing.markupPct}% markup)`,
      });
    }

    const overageAlert = Boolean(plan && rawProjectedBalance < plan.overageAlertMicros);
    if (overageAlert && sub) {
      await tx.update(tenantSubscriptions).set({ overageAlertSentAt: new Date(), updatedAt: new Date() }).where(eq(tenantSubscriptions.id, sub.id));
    }

    return {
      ...pricing,
      balanceBeforeMicros: startBalance,
      balanceAfterDebitMicros: finalBalance,
      projectedBalanceWithoutTopupMicros: rawProjectedBalance,
      finalBalanceMicros: finalBalance,
      autoToppedUpMicros,
      overageAlert,
    };
  });

  if (res.overageAlert) {
    await domainEvents.emit({
      type: 'wallet.debited',
      workspaceId: params.workspaceId,
      actorUserId: params.actorUserId,
      entityType: 'usage_ledger',
      payload: { overageAlert: true, balanceAfterDebitMicros: res.balanceAfterDebitMicros, autoToppedUpMicros: res.autoToppedUpMicros },
    });
  }
  return res;
}
