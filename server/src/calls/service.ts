import { and, asc, desc, eq, gt, isNull, sql } from 'drizzle-orm';
import { generateOpaqueToken, sha256Hex } from '../crypto.js';
import { getSystemDb, withTenantDb } from '../db/index.js';
import {
  activities,
  callRecordings,
  calls,
  callTranscripts,
  contacts,
  conversations,
  dniSessions,
  messages,
  numberPools,
  phoneNumbers,
  workspaceMemberships,
} from '../db/schema.js';
import { domainEvents } from '../events.js';
import { normalizePhoneE164, splitFullName } from '../crm/normalize.js';
import { summarizeTranscriptText, uploadGoogleAdsOfflineConversion } from './voice-adapter.js';

export interface DniAssignInput {
  poolKey: string;
  existingSessionToken?: string;
  visitorId?: string;
  utmSource?: string;
  utmMedium?: string;
  utmCampaign?: string;
  utmTerm?: string;
  utmContent?: string;
  gclid?: string;
  fbclid?: string;
  referrer?: string;
  landingUrl?: string;
}

export async function resolveWorkspaceActorForPool(poolKey: string) {
  const sysDb = getSystemDb();
  const [pool] = await sysDb
    .select()
    .from(numberPools)
    .where(and(eq(numberPools.poolKey, poolKey), isNull(numberPools.deletedAt)))
    .limit(1);
  if (!pool) return null;
  const [member] = await sysDb
    .select({ userId: workspaceMemberships.userId })
    .from(workspaceMemberships)
    .where(eq(workspaceMemberships.workspaceId, pool.workspaceId))
    .orderBy(asc(workspaceMemberships.createdAt))
    .limit(1);
  if (!member) return null;
  return { pool, actorUserId: member.userId };
}

/**
 * Atomically leases a tracking number from a dynamic/static pool for a visitor session (advisory locked per pool).
 */
export async function assignDniNumber(input: DniAssignInput) {
  const resolved = await resolveWorkspaceActorForPool(input.poolKey);
  if (!resolved) return null;
  const { pool, actorUserId } = resolved;
  const ttlMs = Math.max(60, Math.min(86_400, pool.leaseTtlSeconds || 1800)) * 1000;
  const now = new Date();
  const leaseExpiresAt = new Date(now.getTime() + ttlMs);

  return withTenantDb({ userId: actorUserId, workspaceId: pool.workspaceId }, async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${'dni:' + pool.id}))`);

    const poolNums = await tx
      .select()
      .from(phoneNumbers)
      .where(and(eq(phoneNumbers.poolId, pool.id), eq(phoneNumbers.isActive, true), isNull(phoneNumbers.deletedAt)))
      .orderBy(asc(phoneNumbers.createdAt));

    if (poolNums.length === 0) {
      return { error: 'No active phone numbers assigned to this pool.' as const };
    }

    // Reuse active lease when same sessionToken returns (refreshing TTL + attribution if newly present)
    if (input.existingSessionToken) {
      const hash = sha256Hex(input.existingSessionToken);
      const [existing] = await tx
        .select()
        .from(dniSessions)
        .where(and(eq(dniSessions.sessionTokenHash, hash), eq(dniSessions.poolId, pool.id)))
        .limit(1);
      if (existing) {
        const [updated] = await tx
          .update(dniSessions)
          .set({
            leaseExpiresAt,
            lastHeartbeatAt: now,
            utmSource: input.utmSource || existing.utmSource,
            utmMedium: input.utmMedium || existing.utmMedium,
            utmCampaign: input.utmCampaign || existing.utmCampaign,
            utmTerm: input.utmTerm || existing.utmTerm,
            utmContent: input.utmContent || existing.utmContent,
            gclid: input.gclid || existing.gclid,
            fbclid: input.fbclid || existing.fbclid,
            referrer: input.referrer || existing.referrer,
            landingUrl: input.landingUrl || existing.landingUrl,
          })
          .where(eq(dniSessions.id, existing.id))
          .returning();
        return {
          sessionToken: input.existingSessionToken,
          assignedPhone: updated.assignedPhoneE164,
          swapTarget: pool.swapTargetNumber,
          leaseExpiresAt: updated.leaseExpiresAt.toISOString(),
          reused: true,
        };
      }
    }

    // Pick a free number (not actively leased), else fall back to least-recently-used number
    const activeLeases = await tx
      .select({
        phoneNumberId: dniSessions.phoneNumberId,
        lastHeartbeatAt: dniSessions.lastHeartbeatAt,
      })
      .from(dniSessions)
      .where(and(eq(dniSessions.poolId, pool.id), gt(dniSessions.leaseExpiresAt, now)))
      .orderBy(asc(dniSessions.lastHeartbeatAt));

    const busyIds = new Set(activeLeases.map((l) => l.phoneNumberId));
    let chosen = poolNums.find((n) => !busyIds.has(n.id));
    if (!chosen) {
      const oldestBusyId = activeLeases[0]?.phoneNumberId;
      chosen = poolNums.find((n) => n.id === oldestBusyId) || poolNums[0];
    }

    const rawToken = generateOpaqueToken(20);
    const [session] = await tx
      .insert(dniSessions)
      .values({
        workspaceId: pool.workspaceId,
        poolId: pool.id,
        phoneNumberId: chosen.id,
        sessionTokenHash: sha256Hex(rawToken),
        assignedPhoneE164: chosen.phoneE164,
        visitorId: input.visitorId || '',
        utmSource: input.utmSource || '',
        utmMedium: input.utmMedium || '',
        utmCampaign: input.utmCampaign || '',
        utmTerm: input.utmTerm || '',
        utmContent: input.utmContent || '',
        gclid: input.gclid || '',
        fbclid: input.fbclid || '',
        referrer: input.referrer || '',
        landingUrl: input.landingUrl || '',
        leaseExpiresAt,
        lastHeartbeatAt: now,
      })
      .returning();

    return {
      sessionToken: rawToken,
      assignedPhone: session.assignedPhoneE164,
      swapTarget: pool.swapTargetNumber,
      leaseExpiresAt: session.leaseExpiresAt.toISOString(),
      reused: false,
    };
  });
}

export async function heartbeatDniSession(sessionToken: string) {
  const hash = sha256Hex(sessionToken);
  const sysDb = getSystemDb();
  const [existing] = await sysDb
    .select()
    .from(dniSessions)
    .where(eq(dniSessions.sessionTokenHash, hash))
    .limit(1);
  if (!existing) return null;

  const [pool] = await sysDb
    .select({ leaseTtlSeconds: numberPools.leaseTtlSeconds })
    .from(numberPools)
    .where(eq(numberPools.id, existing.poolId))
    .limit(1);
  const ttlMs = Math.max(60, Math.min(86_400, pool?.leaseTtlSeconds || 1800)) * 1000;
  const leaseExpiresAt = new Date(Date.now() + ttlMs);

  const [updated] = await sysDb
    .update(dniSessions)
    .set({ leaseExpiresAt, lastHeartbeatAt: new Date() })
    .where(eq(dniSessions.id, existing.id))
    .returning();
  return { ok: true, leaseExpiresAt: updated.leaseExpiresAt.toISOString() };
}

/**
 * Correlates an inbound call to its tracking pool, active DNI visitor session (UTM/gclid/fbclid/landing page),
 * upserts CRM Contact, logs immutable activity + Inbox call thread.
 */
export async function recordAndCorrelateInboundCall(params: {
  provider: string;
  providerCallSid: string;
  fromRaw: string;
  toRaw: string;
  disclosurePlayed?: boolean;
}) {
  const toE164 = normalizePhoneE164(params.toRaw) || params.toRaw.trim();
  const fromE164 = normalizePhoneE164(params.fromRaw) || params.fromRaw.trim();
  const sysDb = getSystemDb();

  const [numRow] = await sysDb
    .select()
    .from(phoneNumbers)
    .where(and(eq(phoneNumbers.phoneE164, toE164), isNull(phoneNumbers.deletedAt)))
    .limit(1);
  if (!numRow) return null;

  const [member] = await sysDb
    .select({ userId: workspaceMemberships.userId })
    .from(workspaceMemberships)
    .where(eq(workspaceMemberships.workspaceId, numRow.workspaceId))
    .orderBy(asc(workspaceMemberships.createdAt))
    .limit(1);
  if (!member) return null;

  return withTenantDb({ userId: member.userId, workspaceId: numRow.workspaceId }, async (tx) => {
    const [pool] = numRow.poolId
      ? await tx.select().from(numberPools).where(eq(numberPools.id, numRow.poolId)).limit(1)
      : [null];

    // Correlate active DNI lease for this tracking number
    const [dni] = await tx
      .select()
      .from(dniSessions)
      .where(
        and(
          eq(dniSessions.workspaceId, numRow.workspaceId),
          eq(dniSessions.assignedPhoneE164, toE164),
          gt(dniSessions.leaseExpiresAt, new Date())
        )
      )
      .orderBy(desc(dniSessions.lastHeartbeatAt))
      .limit(1);

    const attribution: Record<string, unknown> = dni
      ? {
          source: dni.utmSource || pool?.sourceLabel || 'DNI Web Session',
          utmSource: dni.utmSource,
          utmMedium: dni.utmMedium,
          utmCampaign: dni.utmCampaign,
          utmTerm: dni.utmTerm,
          utmContent: dni.utmContent,
          gclid: dni.gclid,
          fbclid: dni.fbclid,
          referrer: dni.referrer,
          landingUrl: dni.landingUrl,
          visitorId: dni.visitorId,
        }
      : {
          source: numRow.staticSourceLabel || pool?.sourceLabel || 'Static Tracking Number',
        };

    // Upsert CRM Contact by caller phone
    let [contact] = await tx
      .select()
      .from(contacts)
      .where(and(eq(contacts.workspaceId, numRow.workspaceId), eq(contacts.phoneE164, fromE164), isNull(contacts.deletedAt)))
      .limit(1);
    if (!contact) {
      const { firstName, lastName } = splitFullName(`Caller ${fromE164.slice(-4)}`);
      const [created] = await tx
        .insert(contacts)
        .values({
          workspaceId: numRow.workspaceId,
          firstName,
          lastName,
          fullName: `Caller ${fromE164}`,
          phoneRaw: fromE164,
          phoneE164: fromE164,
          source: String(attribution.source || 'Call Tracking'),
          category: 'Inbound Call',
          status: 'New',
          lastActivityAt: new Date(),
        })
        .returning();
      contact = created;
    }

    const [callRow] = await tx
      .insert(calls)
      .values({
        workspaceId: numRow.workspaceId,
        poolId: pool?.id ?? null,
        phoneNumberId: numRow.id,
        dniSessionId: dni?.id ?? null,
        contactId: contact.id,
        provider: params.provider,
        providerCallSid: params.providerCallSid,
        direction: 'inbound',
        fromE164,
        toE164,
        forwardedToE164: pool?.forwardToNumber || null,
        status: 'ringing',
        whisperPlayed: Boolean(pool?.whisperMessage),
        disclosurePlayed: Boolean(params.disclosurePlayed),
        attributionJson: attribution,
      })
      .onConflictDoNothing()
      .returning();

    const finalCall =
      callRow ||
      (
        await tx
          .select()
          .from(calls)
          .where(eq(calls.providerCallSid, params.providerCallSid))
          .limit(1)
      )[0];

    await tx.insert(activities).values({
      workspaceId: numRow.workspaceId,
      contactId: contact.id,
      actorUserId: member.userId,
      activityType: 'note',
      summary: `Inbound call from ${fromE164} to ${toE164}${dni?.utmCampaign ? ` (campaign: ${dni.utmCampaign})` : ''}${dni?.gclid ? ` [gclid]` : ''}`,
      payloadJson: { callId: finalCall.id, attribution },
    });

    // Ensure Inbox thread exists for call visibility
    const [conv] = await tx
      .select({ id: conversations.id })
      .from(conversations)
      .where(and(eq(conversations.workspaceId, numRow.workspaceId), eq(conversations.contactId, contact.id), isNull(conversations.deletedAt)))
      .orderBy(desc(conversations.lastMessageAt))
      .limit(1);
    const convId = conv
      ? conv.id
      : (
          await tx
            .insert(conversations)
            .values({
              workspaceId: numRow.workspaceId,
              contactId: contact.id,
              channel: 'call',
              subject: `Call from ${fromE164}`,
              lastMessagePreview: `Inbound call (${String(attribution.source)})`,
              lastInboundAt: new Date(),
              unreadCount: 1,
            })
            .returning({ id: conversations.id })
        )[0].id;

    await tx.insert(messages).values({
      workspaceId: numRow.workspaceId,
      conversationId: convId,
      contactId: contact.id,
      channel: 'call',
      direction: 'inbound',
      status: 'delivered',
      body: `Inbound call from ${fromE164} → ${toE164}${dni?.utmCampaign ? ` · Campaign: ${dni.utmCampaign}` : ''}`,
      providerMsgId: params.providerCallSid,
      metadataJson: { callId: finalCall.id, attribution },
    });

    return { call: finalCall, pool, contact, actorUserId: member.userId };
  });
}

export async function executeCallTranscriptionJob(params: {
  callId: string;
  workspaceId: string;
  actorUserId: string;
  transcriptTextOverride?: string;
}) {
  const [callRow] = await withTenantDb({ userId: params.actorUserId, workspaceId: params.workspaceId }, (tx) =>
    tx.select().from(calls).where(and(eq(calls.id, params.callId), eq(calls.workspaceId, params.workspaceId))).limit(1)
  );
  if (!callRow) return null;

  const analysis = summarizeTranscriptText(
    params.transcriptTextOverride || callRow.notes || `Tracked call from ${callRow.fromE164} to ${callRow.toE164}.`
  );

  const saved = await withTenantDb({ userId: params.actorUserId, workspaceId: params.workspaceId }, async (tx) => {
    const [existing] = await tx
      .select({ id: callTranscripts.id })
      .from(callTranscripts)
      .where(eq(callTranscripts.callId, callRow.id))
      .limit(1);
    if (existing) {
      const [u] = await tx
        .update(callTranscripts)
        .set({
          provider: analysis.provider,
          transcriptText: analysis.transcriptText,
          summary: analysis.summary,
          sentiment: analysis.sentiment,
          actionItemsJson: analysis.actionItems,
          keywordsJson: analysis.keywords,
          status: 'completed',
          updatedAt: new Date(),
        })
        .where(eq(callTranscripts.id, existing.id))
        .returning();
      return u;
    }
    const [ins] = await tx
      .insert(callTranscripts)
      .values({
        workspaceId: params.workspaceId,
        callId: callRow.id,
        provider: analysis.provider,
        transcriptText: analysis.transcriptText,
        summary: analysis.summary,
        sentiment: analysis.sentiment,
        actionItemsJson: analysis.actionItems,
        keywordsJson: analysis.keywords,
        status: 'completed',
      })
      .returning();
    return ins;
  });

  // Optional Google Ads offline conversion upload hook if call correlated with a gclid!
  const gclid = typeof callRow.attributionJson?.gclid === 'string' ? callRow.attributionJson.gclid : '';
  if (gclid) {
    const adsRes = await uploadGoogleAdsOfflineConversion({
      gclid,
      conversionDateTime: callRow.startedAt.toISOString(),
    });
    await withTenantDb({ userId: params.actorUserId, workspaceId: params.workspaceId }, (tx) =>
      tx
        .update(calls)
        .set({
          googleAdsConversionStatus: adsRes.status,
          ...(adsRes.uploaded ? { googleAdsUploadedAt: new Date() } : {}),
          updatedAt: new Date(),
        })
        .where(eq(calls.id, callRow.id))
    );
  }

  await domainEvents.emit({
    type: 'call.transcribed',
    workspaceId: params.workspaceId,
    actorUserId: params.actorUserId,
    entityType: 'call',
    entityId: callRow.id,
    payload: { callId: callRow.id, contactId: callRow.contactId, sentiment: saved.sentiment },
  });

  return saved;
}
