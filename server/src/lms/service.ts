import crypto from 'node:crypto';
import { and, asc, eq, inArray, isNull, sql } from 'drizzle-orm';
import { PDFDocument, StandardFonts, rgb } from 'pdf-lib';
import { getSystemDb, withTenantDb } from '../db/index.js';
import {
  certificates,
  contacts,
  enrollments,
  lmsLessons,
  lmsOffers,
  lmsProducts,
  offerProducts,
  orderItems,
  orders,
  users,
  workspaceMemberships,
} from '../db/schema.js';
import { hashPassword } from '../crypto.js';
import { domainEvents } from '../events.js';

export interface QuizQuestion {
  id: string;
  prompt: string;
  options: string[];
  correctIndex: number;
}

export interface QuizGradeResult {
  scorePercent: number;
  passed: boolean;
  correctCount: number;
  totalQuestions: number;
}

export function gradeQuizAttempt(params: {
  questions: QuizQuestion[];
  answers: Record<string, number>;
  passPercent: number;
}): QuizGradeResult {
  const qs = params.questions || [];
  if (qs.length === 0) {
    return { scorePercent: 100, passed: true, correctCount: 0, totalQuestions: 0 };
  }
  let correctCount = 0;
  for (const q of qs) {
    if (Number(params.answers[q.id]) === Number(q.correctIndex)) {
      correctCount += 1;
    }
  }
  const scorePercent = Math.round((correctCount / qs.length) * 100);
  return {
    scorePercent,
    passed: scorePercent >= Math.max(0, Math.min(100, params.passPercent)),
    correctCount,
    totalQuestions: qs.length,
  };
}

export interface DripEvaluationResult {
  unlocked: boolean;
  reason?: string;
  unlocksAt?: string;
}

export function evaluateDripUnlock(params: {
  dripMode: 'immediate' | 'days_after_enroll' | 'specific_date' | 'prereq_quiz';
  dripDays: number;
  dripAt: Date | null;
  prereqQuizId: string | null;
  enrolledAt: Date;
  passedQuizLessonIds: Set<string>;
  quizIdToLessonId: Map<string, string>;
  now?: Date;
}): DripEvaluationResult {
  const now = params.now ?? new Date();
  if (params.dripMode === 'immediate') return { unlocked: true };

  if (params.dripMode === 'days_after_enroll') {
    const unlockMs = params.enrolledAt.getTime() + Math.max(0, params.dripDays) * 86_400_000;
    if (now.getTime() < unlockMs) {
      return {
        unlocked: false,
        reason: `Unlocks ${params.dripDays} day(s) after enrollment.`,
        unlocksAt: new Date(unlockMs).toISOString(),
      };
    }
    return { unlocked: true };
  }

  if (params.dripMode === 'specific_date' && params.dripAt) {
    if (now.getTime() < params.dripAt.getTime()) {
      return {
        unlocked: false,
        reason: `Unlocks on ${params.dripAt.toISOString().slice(0, 10)}.`,
        unlocksAt: params.dripAt.toISOString(),
      };
    }
    return { unlocked: true };
  }

  if (params.dripMode === 'prereq_quiz' && params.prereqQuizId) {
    const lessonId = params.quizIdToLessonId.get(params.prereqQuizId);
    if (!lessonId || !params.passedQuizLessonIds.has(lessonId)) {
      return {
        unlocked: false,
        reason: 'Pass the prerequisite quiz to unlock this lesson.',
      };
    }
    return { unlocked: true };
  }

  return { unlocked: true };
}

function pdfSafe(s: string): string {
  return String(s ?? '').replace(/[^\x20-\x7E]/g, ' ');
}

export async function buildCourseCertificatePdfBytes(params: {
  courseTitle: string;
  recipientName: string;
  recipientEmail: string;
  verificationCode: string;
  issuedAt: Date;
  verifyUrl: string;
}): Promise<{ bytes: Buffer; sha256: string }> {
  const doc = await PDFDocument.create();
  const page = doc.addPage([792, 612]); // Landscape US Letter
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);

  page.drawRectangle({
    x: 28,
    y: 28,
    width: 736,
    height: 556,
    borderColor: rgb(0.14, 0.39, 0.92),
    borderWidth: 3,
    color: rgb(0.985, 0.99, 1),
  });
  page.drawRectangle({
    x: 40,
    y: 40,
    width: 712,
    height: 532,
    borderColor: rgb(0.8, 0.85, 0.92),
    borderWidth: 1,
  });

  page.drawText('CERTIFICATE OF COMPLETION', {
    x: 196,
    y: 495,
    size: 26,
    font: bold,
    color: rgb(0.06, 0.09, 0.16),
  });
  page.drawText('This certifies that', { x: 332, y: 432, size: 13, font, color: rgb(0.35, 0.4, 0.48) });
  page.drawText(pdfSafe(params.recipientName), {
    x: Math.max(80, 396 - params.recipientName.length * 8),
    y: 382,
    size: 30,
    font: bold,
    color: rgb(0.14, 0.39, 0.92),
  });
  page.drawText('has successfully completed', { x: 306, y: 336, size: 13, font, color: rgb(0.35, 0.4, 0.48) });
  page.drawText(pdfSafe(params.courseTitle), {
    x: Math.max(80, 396 - params.courseTitle.length * 6),
    y: 292,
    size: 21,
    font: bold,
    color: rgb(0.06, 0.09, 0.16),
  });

  page.drawLine({ start: { x: 180, y: 210 }, end: { x: 612, y: 210 }, thickness: 1, color: rgb(0.8, 0.85, 0.92) });
  page.drawText(`Issued UTC: ${params.issuedAt.toISOString().slice(0, 10)}`, { x: 180, y: 175, size: 11, font, color: rgb(0.25, 0.3, 0.38) });
  page.drawText(`Recipient: ${pdfSafe(params.recipientEmail)}`, { x: 180, y: 155, size: 10, font, color: rgb(0.35, 0.4, 0.48) });
  page.drawText(`Verification Code: ${pdfSafe(params.verificationCode)}`, { x: 180, y: 120, size: 10, font: bold, color: rgb(0.02, 0.59, 0.41) });
  page.drawText(`Verify online: ${pdfSafe(params.verifyUrl)}`, { x: 180, y: 102, size: 9, font, color: rgb(0.35, 0.4, 0.48) });

  const bytes = Buffer.from(await doc.save());
  const sha256 = crypto.createHash('sha256').update(bytes).digest('hex');
  return { bytes, sha256 };
}

/**
 * Ensures a portal_member user account exists for an email/contact inside a workspace.
 */
export async function ensurePortalMemberUser(params: {
  workspaceId: string;
  email: string;
  fullName?: string;
}): Promise<{ userId: string; email: string; created: boolean }> {
  const sysDb = getSystemDb();
  const emailNorm = params.email.trim().toLowerCase();
  let [user] = await sysDb.select().from(users).where(sql`lower(${users.email}) = ${emailNorm}`).limit(1);
  let created = false;
  if (!user) {
    const randomPw = crypto.randomBytes(24).toString('base64url');
    [user] = await sysDb
      .insert(users)
      .values({
        email: emailNorm,
        passwordHash: hashPassword(randomPw),
        fullName: (params.fullName || emailNorm.split('@')[0] || 'Member').trim(),
      })
      .returning();
    created = true;
  }

  await sysDb
    .insert(workspaceMemberships)
    .values({ workspaceId: params.workspaceId, userId: user.id, role: 'portal_member' })
    .onConflictDoNothing();

  return { userId: user.id, email: user.email, created };
}

/**
 * Grants active enrollments for every LMS product bundled inside an Offer.
 */
export async function grantOfferToUser(params: {
  workspaceId: string;
  actorUserId: string;
  offerId: string;
  userId?: string;
  contactId?: string | null;
  orderId?: string | null;
  stripeSubscriptionId?: string | null;
  source?: string;
}): Promise<{ enrolledProductIds: string[]; userId: string | null }> {
  const sysDb = getSystemDb();
  let targetUserId = params.userId || null;

  if (!targetUserId && params.contactId) {
    const [c] = await sysDb
      .select({ email: contacts.email, fullName: contacts.fullName })
      .from(contacts)
      .where(and(eq(contacts.id, params.contactId), eq(contacts.workspaceId, params.workspaceId)))
      .limit(1);
    if (c?.email) {
      const m = await ensurePortalMemberUser({
        workspaceId: params.workspaceId,
        email: c.email,
        fullName: c.fullName,
      });
      targetUserId = m.userId;
    }
  }
  if (!targetUserId) return { enrolledProductIds: [], userId: null };

  const enrolledProductIds = await withTenantDb(
    { userId: params.actorUserId, workspaceId: params.workspaceId },
    async (tx) => {
      const joins = await tx
        .select({ lmsProductId: offerProducts.lmsProductId })
        .from(offerProducts)
        .where(and(eq(offerProducts.workspaceId, params.workspaceId), eq(offerProducts.offerId, params.offerId)));

      const out: string[] = [];
      for (const j of joins) {
        await tx
          .insert(enrollments)
          .values({
            workspaceId: params.workspaceId,
            userId: targetUserId!,
            contactId: params.contactId ?? null,
            offerId: params.offerId,
            lmsProductId: j.lmsProductId,
            orderId: params.orderId ?? null,
            stripeSubscriptionId: params.stripeSubscriptionId ?? null,
            status: 'active',
            statusReason: params.source || 'granted',
            source: params.source || 'offer',
            revokedAt: null,
            updatedAt: new Date(),
          })
          .onConflictDoUpdate({
            target: [enrollments.workspaceId, enrollments.userId, enrollments.lmsProductId],
            set: {
              offerId: params.offerId,
              orderId: params.orderId ?? null,
              stripeSubscriptionId: params.stripeSubscriptionId ?? null,
              status: 'active',
              statusReason: params.source || 'regranted',
              revokedAt: null,
              updatedAt: new Date(),
            },
          });
        out.push(j.lmsProductId);
      }
      return out;
    }
  );

  if (enrolledProductIds.length > 0) {
    await domainEvents.emit({
      type: 'offer.granted',
      workspaceId: params.workspaceId,
      actorUserId: params.actorUserId,
      entityType: 'lms_offer',
      entityId: params.offerId,
      payload: { userId: targetUserId, contactId: params.contactId ?? null, productIds: enrolledProductIds },
    });
  }

  return { enrolledProductIds, userId: targetUserId };
}

/**
 * Revokes or pauses enrollments for every LMS product inside an Offer (or tied to an order/subscription).
 */
export async function revokeOfferFromUser(params: {
  workspaceId: string;
  actorUserId: string;
  offerId: string;
  userId?: string;
  contactId?: string | null;
  targetStatus?: 'revoked' | 'paused';
  reason?: string;
}): Promise<{ affectedCount: number }> {
  const sysDb = getSystemDb();
  let targetUserId = params.userId || null;
  if (!targetUserId && params.contactId) {
    const [c] = await sysDb
      .select({ email: contacts.email })
      .from(contacts)
      .where(and(eq(contacts.id, params.contactId), eq(contacts.workspaceId, params.workspaceId)))
      .limit(1);
    if (c?.email) {
      const [u] = await sysDb.select({ id: users.id }).from(users).where(sql`lower(${users.email}) = ${c.email.toLowerCase()}`).limit(1);
      targetUserId = u?.id ?? null;
    }
  }
  if (!targetUserId) return { affectedCount: 0 };

  const status = params.targetStatus || 'revoked';
  const affectedCount = await withTenantDb(
    { userId: params.actorUserId, workspaceId: params.workspaceId },
    async (tx) => {
      const joins = await tx
        .select({ lmsProductId: offerProducts.lmsProductId })
        .from(offerProducts)
        .where(and(eq(offerProducts.workspaceId, params.workspaceId), eq(offerProducts.offerId, params.offerId)));
      const pids = joins.map((j) => j.lmsProductId);
      if (pids.length === 0) return 0;

      const updated = await tx
        .update(enrollments)
        .set({
          status,
          statusReason: params.reason || status,
          ...(status === 'revoked' ? { revokedAt: new Date() } : {}),
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(enrollments.workspaceId, params.workspaceId),
            eq(enrollments.userId, targetUserId!),
            inArray(enrollments.lmsProductId, pids)
          )
        )
        .returning({ id: enrollments.id });
      return updated.length;
    }
  );

  await domainEvents.emit({
    type: 'offer.revoked',
    workspaceId: params.workspaceId,
    actorUserId: params.actorUserId,
    entityType: 'lms_offer',
    entityId: params.offerId,
    payload: { userId: targetUserId, contactId: params.contactId ?? null, status, reason: params.reason || status },
  });
  return { affectedCount };
}

/**
 * Webhook-driven entitlement sync triggered by Step 4 Stripe Checkout webhooks!
 */
export async function syncLmsEntitlementsForOrderEvent(params: {
  workspaceId: string;
  actorUserId: string;
  orderId: string;
  action: 'grant' | 'revoke' | 'pause';
  reason: string;
}): Promise<void> {
  const sysDb = getSystemDb();
  const [ord] = await sysDb.select().from(orders).where(eq(orders.id, params.orderId)).limit(1);
  if (!ord) return;

  if (params.action === 'grant') {
    const items = await sysDb.select().from(orderItems).where(eq(orderItems.orderId, ord.id));
    const step4ProductIds = items.map((i) => i.productId).filter((v): v is string => Boolean(v));
    if (step4ProductIds.length === 0) return;

    const matchedOffers = await sysDb
      .select()
      .from(lmsOffers)
      .where(
        and(
          eq(lmsOffers.workspaceId, params.workspaceId),
          inArray(lmsOffers.step4ProductId, step4ProductIds),
          isNull(lmsOffers.deletedAt)
        )
      );
    for (const offer of matchedOffers) {
      await grantOfferToUser({
        workspaceId: params.workspaceId,
        actorUserId: params.actorUserId,
        offerId: offer.id,
        contactId: ord.contactId,
        orderId: ord.id,
        stripeSubscriptionId: ord.stripeSubscriptionId,
        source: params.reason,
      });
    }
    return;
  }

  // Revoke or pause all enrollments granted by this order
  const targetStatus = params.action === 'pause' ? 'paused' : 'revoked';
  await sysDb
    .update(enrollments)
    .set({
      status: targetStatus,
      statusReason: params.reason,
      ...(targetStatus === 'revoked' ? { revokedAt: new Date() } : {}),
      updatedAt: new Date(),
    })
    .where(and(eq(enrollments.workspaceId, params.workspaceId), eq(enrollments.orderId, ord.id)));
}

export async function syncLmsEntitlementsBySubscriptionId(params: {
  stripeSubscriptionId: string;
  status: 'paused' | 'revoked';
  reason: string;
}): Promise<number> {
  const sysDb = getSystemDb();
  const rows = await sysDb
    .update(enrollments)
    .set({
      status: params.status,
      statusReason: params.reason,
      ...(params.status === 'revoked' ? { revokedAt: new Date() } : {}),
      updatedAt: new Date(),
    })
    .where(eq(enrollments.stripeSubscriptionId, params.stripeSubscriptionId))
    .returning({ id: enrollments.id });
  return rows.length;
}
