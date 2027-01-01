import { and, desc, eq, isNull, sql } from 'drizzle-orm';
import { withTenantDb } from '../db/index.js';
import { contacts, smsNumbers, usageLedger } from '../db/schema.js';
import { domainEvents } from '../events.js';
import { normalizePhoneE164 } from '../crm/normalize.js';
import { analyzeSmsSegments, checkQuietHours } from './segments.js';
import { getSmsProviderAdapter } from './twilio.js';

export class InsufficientWalletBalanceError extends Error {
  public readonly statusCode = 402;
  constructor(balanceMicros: number, requiredMicros: number) {
    super(
      `Insufficient SMS wallet balance ($${(balanceMicros / 1_000_000).toFixed(4)} available, $${(requiredMicros / 1_000_000).toFixed(4)} required). Top up wallet credits first.`
    );
  }
}

export async function getWalletBalanceMicros(actorUserId: string, workspaceId: string): Promise<number> {
  const [latest] = await withTenantDb({ userId: actorUserId, workspaceId }, (tx) =>
    tx
      .select({ bal: usageLedger.balanceAfterMicros })
      .from(usageLedger)
      .where(eq(usageLedger.workspaceId, workspaceId))
      .orderBy(desc(usageLedger.createdAt), desc(usageLedger.id))
      .limit(1)
  );
  return latest?.bal ?? 0;
}

export async function creditWorkspaceWallet(params: {
  actorUserId: string;
  workspaceId: string;
  amountMicros: number;
  description?: string;
  idempotencyKey?: string;
}) {
  if (params.amountMicros <= 0) throw new Error('Credit amount must be positive.');
  return withTenantDb({ userId: params.actorUserId, workspaceId: params.workspaceId }, async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${'wallet:' + params.workspaceId}))`);
    const [latest] = await tx
      .select({ bal: usageLedger.balanceAfterMicros })
      .from(usageLedger)
      .where(eq(usageLedger.workspaceId, params.workspaceId))
      .orderBy(desc(usageLedger.createdAt), desc(usageLedger.id))
      .limit(1);
    const nextBal = (latest?.bal ?? 0) + Math.round(params.amountMicros);
    const [row] = await tx
      .insert(usageLedger)
      .values({
        workspaceId: params.workspaceId,
        entryType: 'credit',
        amountMicros: Math.round(params.amountMicros),
        balanceAfterMicros: nextBal,
        unit: 'topup',
        unitsCount: 1,
        idempotencyKey: params.idempotencyKey ?? null,
        description: params.description || 'Wallet credit top-up',
      })
      .returning();
    return row;
  });
}

/**
 * Atomic prepaid wallet debit guarded by Postgres advisory lock + balance CHECK constraint.
 * Prevents concurrent race-condition overdrafts!
 */
export async function debitWorkspaceWalletAtomic(params: {
  actorUserId: string;
  workspaceId: string;
  amountMicros: number;
  unit: 'sms_segment' | 'mms_message' | 'ai_tokens' | 'voice_ai_minute';
  unitsCount: number;
  referenceId?: string;
  idempotencyKey?: string;
  description: string;
}) {
  const amt = Math.max(1, Math.round(params.amountMicros));
  return withTenantDb({ userId: params.actorUserId, workspaceId: params.workspaceId }, async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${'wallet:' + params.workspaceId}))`);
    const [latest] = await tx
      .select({ bal: usageLedger.balanceAfterMicros })
      .from(usageLedger)
      .where(eq(usageLedger.workspaceId, params.workspaceId))
      .orderBy(desc(usageLedger.createdAt), desc(usageLedger.id))
      .limit(1);
    const bal = latest?.bal ?? 0;
    if (bal < amt) {
      throw new InsufficientWalletBalanceError(bal, amt);
    }
    const [row] = await tx
      .insert(usageLedger)
      .values({
        workspaceId: params.workspaceId,
        entryType: 'debit',
        amountMicros: amt,
        balanceAfterMicros: bal - amt,
        unit: params.unit,
        unitsCount: params.unitsCount,
        referenceId: params.referenceId ?? null,
        idempotencyKey: params.idempotencyKey ?? null,
        description: params.description,
      })
      .returning();
    return row;
  });
}

export async function refundWorkspaceWallet(params: {
  actorUserId: string;
  workspaceId: string;
  amountMicros: number;
  referenceId?: string;
  description: string;
}) {
  const amt = Math.max(1, Math.round(params.amountMicros));
  return withTenantDb({ userId: params.actorUserId, workspaceId: params.workspaceId }, async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${'wallet:' + params.workspaceId}))`);
    const [latest] = await tx
      .select({ bal: usageLedger.balanceAfterMicros })
      .from(usageLedger)
      .where(eq(usageLedger.workspaceId, params.workspaceId))
      .orderBy(desc(usageLedger.createdAt), desc(usageLedger.id))
      .limit(1);
    const [row] = await tx
      .insert(usageLedger)
      .values({
        workspaceId: params.workspaceId,
        entryType: 'refund',
        amountMicros: amt,
        balanceAfterMicros: (latest?.bal ?? 0) + amt,
        unit: 'refund',
        unitsCount: 1,
        referenceId: params.referenceId ?? null,
        description: params.description,
      })
      .returning();
    return row;
  });
}

export async function sendCompliantSms(params: {
  actorUserId: string;
  workspaceId: string;
  toPhone: string;
  body: string;
  mediaUrls?: string[];
  contactId?: string | null;
  fromPhone?: string;
  bypassQuietHours?: boolean;
  now?: Date;
}) {
  const toE164 = normalizePhoneE164(params.toPhone);
  if (!toE164) throw new Error('Invalid destination phone number.');

  // Check contact DND + recipient timezone quiet hours
  if (params.contactId) {
    const [contact] = await withTenantDb({ userId: params.actorUserId, workspaceId: params.workspaceId }, (tx) =>
      tx.select().from(contacts).where(and(eq(contacts.id, params.contactId!), isNull(contacts.deletedAt))).limit(1)
    );
    if (contact) {
      if (contact.dndSms) {
        throw new Error('Recipient has opted out of SMS (dnd_sms=true). Respect STOP compliance.');
      }
      if (!params.bypassQuietHours) {
        const qh = checkQuietHours(contact.timezone, params.now);
        if (!qh.allowed) {
          throw new Error(qh.reason || 'Blocked by recipient quiet hours (8am–9pm).');
        }
      }
    }
  }

  // Determine workspace sender number
  let from = params.fromPhone;
  if (!from) {
    const [num] = await withTenantDb({ userId: params.actorUserId, workspaceId: params.workspaceId }, (tx) =>
      tx.select().from(smsNumbers).where(and(eq(smsNumbers.workspaceId, params.workspaceId), isNull(smsNumbers.deletedAt))).orderBy(desc(smsNumbers.isDefault)).limit(1)
    );
    from = num?.phoneE164 || '+15125550100';
  }

  const isMms = Boolean(params.mediaUrls && params.mediaUrls.length > 0);
  const analysis = analyzeSmsSegments(params.body, isMms);
  if (analysis.segments <= 0) throw new Error('SMS body cannot be empty.');

  // Atomic DB wallet debit BEFORE calling provider!
  const debit = await debitWorkspaceWalletAtomic({
    actorUserId: params.actorUserId,
    workspaceId: params.workspaceId,
    amountMicros: analysis.estimatedCostMicros,
    unit: isMms ? 'mms_message' : 'sms_segment',
    unitsCount: analysis.segments,
    description: `${isMms ? 'MMS' : `SMS (${analysis.encoding}, ${analysis.segments} seg)`} → ${toE164}`,
  });

  try {
    const statusBase = (process.env.TWILIO_WEBHOOK_BASE_URL || '').replace(/\/$/, '');
    const res = await getSmsProviderAdapter().send({
      from,
      to: toE164,
      body: params.body,
      mediaUrls: params.mediaUrls,
      statusCallbackUrl: statusBase ? `${statusBase}/api/webhooks/twilio/status` : undefined,
    });

    await domainEvents.emit({
      type: 'wallet.debited',
      workspaceId: params.workspaceId,
      actorUserId: params.actorUserId,
      entityType: 'usage_ledger',
      entityId: debit.id,
      payload: { amountMicros: debit.amountMicros, balanceAfterMicros: debit.balanceAfterMicros },
    });
    await domainEvents.emit({
      type: 'sms.sent',
      workspaceId: params.workspaceId,
      actorUserId: params.actorUserId,
      entityType: 'sms',
      payload: { to: toE164, segments: analysis.segments, encoding: analysis.encoding, providerMsgId: res.providerMsgId },
    });

    return {
      ...res,
      from,
      to: toE164,
      analysis,
      balanceAfterMicros: debit.balanceAfterMicros,
    };
  } catch (err) {
    // Provider failure -> automatically append compensating refund!
    await refundWorkspaceWallet({
      actorUserId: params.actorUserId,
      workspaceId: params.workspaceId,
      amountMicros: analysis.estimatedCostMicros,
      referenceId: debit.id,
      description: `Refund failed SMS → ${toE164}`,
    });
    throw err;
  }
}
