import { and, desc, eq, isNull, sql } from 'drizzle-orm';
import { generateOpaqueToken, sha256Hex } from '../crypto.js';
import { withTenantDb } from '../db/index.js';
import {
  activities,
  reviewConnections,
  reviewRequests,
  reviews,
  workspaces,
} from '../db/schema.js';
import { getEnv } from '../env.js';
import { domainEvents } from '../events.js';
import { getEmailProviderAdapter } from '../email/providers.js';
import { broadcastToWorkspaceAgents } from '../inbox/ws-hub.js';
import { sendCompliantSms } from '../sms/service.js';
import {
  decryptReviewToken,
  draftReviewReply,
  getReviewProviderAdapter,
} from './providers.js';

export async function createAndSendReviewRequest(params: {
  workspaceId: string;
  actorUserId: string;
  contactId?: string | null;
  connectionId?: string | null;
  channel: 'sms' | 'email' | 'link' | 'qr';
  recipient: string;
  businessName?: string;
  reviewUrl?: string;
}) {
  const rawToken = generateOpaqueToken(18);
  const trackingTokenHash = sha256Hex(rawToken);
  const env = getEnv();
  const trackingUrl = `${env.APP_ORIGIN.replace(/\/$/, '')}/r/${rawToken}`;

  const created = await withTenantDb({ userId: params.actorUserId, workspaceId: params.workspaceId }, async (tx) => {
    const [ws] = await tx
      .select({ name: workspaces.name })
      .from(workspaces)
      .where(eq(workspaces.id, params.workspaceId))
      .limit(1);

    let reviewUrl = params.reviewUrl || '';
    if (!reviewUrl && params.connectionId) {
      const [conn] = await tx
        .select({ reviewUrl: reviewConnections.reviewUrl })
        .from(reviewConnections)
        .where(and(eq(reviewConnections.id, params.connectionId), eq(reviewConnections.workspaceId, params.workspaceId)))
        .limit(1);
      reviewUrl = conn?.reviewUrl || '';
    }
    if (!reviewUrl) {
      const [firstConn] = await tx
        .select({ reviewUrl: reviewConnections.reviewUrl })
        .from(reviewConnections)
        .where(and(eq(reviewConnections.workspaceId, params.workspaceId), isNull(reviewConnections.deletedAt)))
        .limit(1);
      reviewUrl = firstConn?.reviewUrl || '';
    }

    const bizName = params.businessName || ws?.name || 'our business';
    const [reqRow] = await tx
      .insert(reviewRequests)
      .values({
        workspaceId: params.workspaceId,
        contactId: params.contactId ?? null,
        connectionId: params.connectionId ?? null,
        trackingTokenHash,
        channel: params.channel,
        recipient: params.recipient,
        businessName: bizName,
        reviewUrl,
        status: 'sent',
      })
      .returning();

    if (params.contactId) {
      await tx.insert(activities).values({
        workspaceId: params.workspaceId,
        contactId: params.contactId,
        actorUserId: params.actorUserId,
        activityType: 'note',
        summary: `Sent ${params.channel.toUpperCase()} review request (${trackingUrl})`,
        payloadJson: { reviewRequestId: reqRow.id, channel: params.channel },
      });
    }
    return { reqRow, bizName };
  });

  // Deliver via Email or SMS adapter cleanly (soft-fails if wallet/phone unconfigured)
  let deliveryStatus = 'created';
  if (params.channel === 'email' && params.recipient) {
    try {
      await getEmailProviderAdapter('dev_sink').send({
        stream: 'transactional',
        from: 'reviews@leadpulse.local',
        to: params.recipient,
        subject: `How was your experience with ${created.bizName}?`,
        text: `Thank you for choosing ${created.bizName}! Share your honest review or private feedback here: ${trackingUrl}`,
        html: `<p>Thank you for choosing <strong>${created.bizName}</strong>!</p><p><a href="${trackingUrl}">Leave an honest review or share feedback</a></p>`,
      });
      deliveryStatus = 'email_sent';
    } catch (err) {
      deliveryStatus = `email_error: ${(err as Error).message}`;
    }
  } else if (params.channel === 'sms' && params.recipient) {
    try {
      await sendCompliantSms({
        actorUserId: params.actorUserId,
        workspaceId: params.workspaceId,
        toPhone: params.recipient,
        body: `Thanks for choosing ${created.bizName}! We value honest feedback — leave a review here: ${trackingUrl}`,
        contactId: params.contactId ?? null,
        bypassQuietHours: true,
      });
      deliveryStatus = 'sms_sent';
    } catch (err) {
      deliveryStatus = `sms_skipped: ${(err as Error).message}`;
    }
  }

  await domainEvents.emit({
    type: 'review.request_sent',
    workspaceId: params.workspaceId,
    actorUserId: params.actorUserId,
    entityType: 'review_request',
    entityId: created.reqRow.id,
    payload: { contactId: params.contactId ?? null, channel: params.channel, trackingUrl },
  });

  return { request: created.reqRow, trackingToken: rawToken, trackingUrl, deliveryStatus };
}

/**
 * Syncs reviews from a connected Google Business Profile / Meta Pages location,
 * generates AI draft replies, emits negative alerts for <= 3 stars, and optionally auto-replies to 5-star reviews.
 */
export async function syncReviewsForConnection(params: {
  workspaceId: string;
  actorUserId: string;
  connectionId: string;
}) {
  const [conn] = await withTenantDb({ userId: params.actorUserId, workspaceId: params.workspaceId }, (tx) =>
    tx
      .select()
      .from(reviewConnections)
      .where(and(eq(reviewConnections.id, params.connectionId), eq(reviewConnections.workspaceId, params.workspaceId), isNull(reviewConnections.deletedAt)))
      .limit(1)
  );
  if (!conn) return null;
  if (conn.platform !== 'google' && conn.platform !== 'meta') {
    throw new Error(`Direct API sync is supported for Google and Meta; "${conn.platform}" uses deep-link & QR tracking.`);
  }

  const token = decryptReviewToken(conn.accessTokenEncrypted) || '';
  const adapter = getReviewProviderAdapter(conn.platform);
  const fetched = await adapter.fetchReviews({
    accessToken: token,
    locationId: conn.locationId,
  });

  let insertedCount = 0;
  let negativeAlerts = 0;

  for (const item of fetched) {
    const rating = Math.max(1, Math.min(5, Math.round(item.rating)));
    const isNeg = rating <= 3;
    const aiDraft = draftReviewReply({
      reviewerName: item.reviewerName,
      rating,
      comment: item.comment,
      businessName: conn.accountName,
    });

    const saved = await withTenantDb({ userId: params.actorUserId, workspaceId: params.workspaceId }, async (tx) => {
      const [existing] = await tx
        .select({ id: reviews.id })
        .from(reviews)
        .where(
          and(
            eq(reviews.workspaceId, params.workspaceId),
            eq(reviews.platform, conn.platform),
            eq(reviews.externalReviewId, item.externalReviewId)
          )
        )
        .limit(1);
      if (existing) return null;

      let replyText: string | null = null;
      let replyStatus: 'unreplied' | 'drafted' | 'published' = 'drafted';
      let repliedAt: Date | null = null;

      if (conn.autoReply5Star && rating === 5) {
        const autoBody = conn.autoReplyTemplate || aiDraft;
        try {
          await adapter.postReply({
            accessToken: token,
            locationId: conn.locationId,
            externalReviewId: item.externalReviewId,
            replyText: autoBody,
          });
          replyText = autoBody;
          replyStatus = 'published';
          repliedAt = new Date();
        } catch {
          replyStatus = 'drafted';
        }
      }

      const [row] = await tx
        .insert(reviews)
        .values({
          workspaceId: params.workspaceId,
          connectionId: conn.id,
          platform: conn.platform,
          externalReviewId: item.externalReviewId,
          reviewerName: item.reviewerName,
          rating,
          comment: item.comment,
          replyText,
          aiDraftReply: aiDraft,
          replyStatus,
          isNegativeAlert: isNeg,
          repliedAt,
          reviewDate: item.reviewDate,
        })
        .returning();
      return row;
    });

    if (saved) {
      insertedCount += 1;
      await domainEvents.emit({
        type: 'review.received',
        workspaceId: params.workspaceId,
        actorUserId: params.actorUserId,
        entityType: 'review',
        entityId: saved.id,
        payload: { platform: saved.platform, rating: saved.rating, reviewerName: saved.reviewerName },
      });
      if (isNeg) {
        negativeAlerts += 1;
        broadcastToWorkspaceAgents(params.workspaceId, {
          type: 'review.negative_alert',
          reviewId: saved.id,
          rating: saved.rating,
          platform: saved.platform,
          reviewerName: saved.reviewerName,
        });
        await domainEvents.emit({
          type: 'review.negative_alert',
          workspaceId: params.workspaceId,
          actorUserId: params.actorUserId,
          entityType: 'review',
          entityId: saved.id,
          payload: { platform: saved.platform, rating: saved.rating, comment: saved.comment },
        });
      }
    }
  }

  await withTenantDb({ userId: params.actorUserId, workspaceId: params.workspaceId }, (tx) =>
    tx
      .update(reviewConnections)
      .set({ lastSyncedAt: new Date(), updatedAt: new Date() })
      .where(eq(reviewConnections.id, conn.id))
  );

  return { fetchedCount: fetched.length, insertedCount, negativeAlerts };
}
