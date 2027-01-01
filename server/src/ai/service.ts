import { and, asc, desc, eq, gt, gte, isNull, lt, sql } from 'drizzle-orm';
import { decryptSecret, generateOpaqueToken, sha256Hex } from '../crypto.js';
import { getSystemDb, withTenantDb } from '../db/index.js';
import {
  activities,
  aiAgents,
  aiKnowledgeChunks,
  aiKnowledgeSources,
  aiRuns,
  availabilityRules,
  bookings,
  calendarHosts,
  calendars,
  contacts,
  contactTags,
  conversations,
  dateOverrides,
  messages,
  tags,
  workspaceMemberships,
  workspaces,
} from '../db/schema.js';
import { getEnv } from '../env.js';
import { domainEvents } from '../events.js';
import {
  addDaysToDateKey,
  computeAvailableSlots,
  formatDateKey,
  getZonedParts,
  type CalendarType,
  type RoundRobinMode,
  type ServiceMenuItem,
} from '../calendars/availability.js';
import { normalizeEmail, normalizePhoneE164, splitFullName } from '../crm/normalize.js';
import { broadcastInboxMessage, broadcastToWorkspaceAgents } from '../inbox/ws-hub.js';
import { debitWorkspaceWalletAtomic, InsufficientWalletBalanceError } from '../sms/service.js';
import { sendCompliantSms } from '../sms/service.js';
import { sendCompliantWhatsAppMessage } from '../whatsapp/service.js';
import { msgChannelToProvider, sendCompliantSocialDm } from '../social/service.js';
import {
  AI_DEFAULT_MODELS,
  AI_TOOL_DECLARATIONS,
  AiNotConfiguredError,
  getAiProviderAdapter,
  getServerAiKey,
  type AiChatMessage,
} from './providers.js';
import {
  buildGroundedSystemPrompt,
  detectEscalationIntent,
  estimateAiCostMicros,
  evaluateAiConfidence,
  evaluateAutoReplyEligibility,
  scoreKnowledgeChunks,
  validateBookingToolArgs,
  validateContactUpdateArgs,
  validateGetSlotsToolArgs,
  validateTagArgs,
  type AiProviderName,
  type AiTone,
  type KnowledgeChunkCandidate,
} from './rag-and-safety.js';

export class AiSafetyCapError extends Error {
  readonly code = 'AI_CAP_REACHED';
  constructor(message: string) {
    super(message);
    this.name = 'AiSafetyCapError';
  }
}

export class AiThreadPausedError extends Error {
  readonly code = 'AI_THREAD_PAUSED';
  constructor(message = 'AI replies are currently paused on this conversation.') {
    super(message);
    this.name = 'AiThreadPausedError';
  }
}

export interface RetrievedChunkResult extends KnowledgeChunkCandidate {
  score: number;
}

export async function retrieveWorkspaceKnowledge(params: {
  actorUserId: string;
  workspaceId: string;
  agentId?: string | null;
  query: string;
  limit?: number;
}): Promise<RetrievedChunkResult[]> {
  const limit = Math.max(1, Math.min(10, params.limit ?? 5));
  const queryText = String(params.query || '').trim();
  if (!queryText) return [];

  return withTenantDb({ userId: params.actorUserId, workspaceId: params.workspaceId }, async (tx) => {
    // 1. Primary Postgres full-text search using GIN tsvector index under RLS
    const tsRows = await tx
      .select({
        id: aiKnowledgeChunks.id,
        sourceId: aiKnowledgeChunks.sourceId,
        sourceTitle: aiKnowledgeSources.title,
        content: aiKnowledgeChunks.content,
        rank: sql<number>`ts_rank(to_tsvector('english', ${aiKnowledgeChunks.content}), plainto_tsquery('english', ${queryText}))::float`,
      })
      .from(aiKnowledgeChunks)
      .innerJoin(aiKnowledgeSources, eq(aiKnowledgeSources.id, aiKnowledgeChunks.sourceId))
      .where(
        and(
          eq(aiKnowledgeChunks.workspaceId, params.workspaceId),
          eq(aiKnowledgeSources.status, 'ready'),
          sql`to_tsvector('english', ${aiKnowledgeChunks.content}) @@ plainto_tsquery('english', ${queryText})`
        )
      )
      .orderBy(sql`ts_rank(to_tsvector('english', ${aiKnowledgeChunks.content}), plainto_tsquery('english', ${queryText})) DESC`)
      .limit(limit * 2);

    if (tsRows.length > 0) {
      return scoreKnowledgeChunks(
        queryText,
        tsRows.map((r) => ({
          id: r.id,
          sourceId: r.sourceId,
          sourceTitle: r.sourceTitle,
          content: r.content,
          rank: Number(r.rank || 0),
        })),
        limit
      );
    }

    // 2. Lexical fallback for short/partial queries (scoped strictly to workspaceId under RLS)
    const fallbackRows = await tx
      .select({
        id: aiKnowledgeChunks.id,
        sourceId: aiKnowledgeChunks.sourceId,
        sourceTitle: aiKnowledgeSources.title,
        content: aiKnowledgeChunks.content,
      })
      .from(aiKnowledgeChunks)
      .innerJoin(aiKnowledgeSources, eq(aiKnowledgeSources.id, aiKnowledgeChunks.sourceId))
      .where(and(eq(aiKnowledgeChunks.workspaceId, params.workspaceId), eq(aiKnowledgeSources.status, 'ready')))
      .orderBy(desc(aiKnowledgeChunks.createdAt))
      .limit(60);

    return scoreKnowledgeChunks(queryText, fallbackRows, limit);
  });
}

async function pauseThreadWithInternalNote(params: {
  actorUserId: string;
  workspaceId: string;
  conversationId: string;
  contactId: string | null;
  reason: string;
}) {
  const now = new Date();
  const noteMsg = await withTenantDb({ userId: params.actorUserId, workspaceId: params.workspaceId }, async (tx) => {
    await tx
      .update(conversations)
      .set({
        aiPaused: true,
        aiPausedReason: params.reason.slice(0, 240),
        aiPausedAt: now,
        updatedAt: now,
      })
      .where(and(eq(conversations.id, params.conversationId), eq(conversations.workspaceId, params.workspaceId)));

    const [ins] = await tx
      .insert(messages)
      .values({
        workspaceId: params.workspaceId,
        conversationId: params.conversationId,
        contactId: params.contactId,
        channel: 'internal_note',
        direction: 'internal',
        status: 'sent',
        body: `AI Escalated & Paused: ${params.reason}`,
        isInternal: true,
        metadataJson: { source: 'ai_agent_escalation' },
      })
      .returning();
    return ins;
  });

  broadcastInboxMessage(params.workspaceId, params.conversationId, noteMsg);
  broadcastToWorkspaceAgents(params.workspaceId, { type: 'conversation.updated', conversationId: params.conversationId });
  await domainEvents.emit({
    type: 'ai.escalated',
    workspaceId: params.workspaceId,
    actorUserId: params.actorUserId,
    entityType: 'conversation',
    entityId: params.conversationId,
    payload: { reason: params.reason },
  });
}

async function executeSafeAiTool(params: {
  toolName: string;
  rawArgs: Record<string, unknown>;
  actorUserId: string;
  workspaceId: string;
  contactId: string | null;
  allowCalendarTools: boolean;
  allowCrmTools: boolean;
  allowedCalendarIds: string[];
}): Promise<{ ok: boolean; result: Record<string, unknown>; escalateReason?: string }> {
  const { toolName, rawArgs, actorUserId, workspaceId, contactId } = params;

  if (toolName === 'escalate_to_human') {
    const reason = String(rawArgs.reason || 'AI requested human handoff.').slice(0, 240);
    return { ok: true, result: { escalated: true, reason }, escalateReason: reason };
  }

  if (toolName === 'get_available_slots') {
    if (!params.allowCalendarTools) return { ok: false, result: { error: 'Calendar tools are disabled for this AI agent.' } };
    const args = validateGetSlotsToolArgs(rawArgs, params.allowedCalendarIds);
    const windowStart = new Date(`${addDaysToDateKey(args.date, -2)}T00:00:00Z`);
    const windowEnd = new Date(`${addDaysToDateKey(args.date, 3)}T00:00:00Z`);

    const slots = await withTenantDb({ userId: actorUserId, workspaceId }, async (tx) => {
      const [cal] = await tx
        .select()
        .from(calendars)
        .where(and(eq(calendars.id, args.calendarId), eq(calendars.workspaceId, workspaceId), isNull(calendars.deletedAt)))
        .limit(1);
      if (!cal) throw new Error('Calendar not found.');
      const hostRows = await tx.select().from(calendarHosts).where(eq(calendarHosts.calendarId, cal.id));
      const ruleRows = await tx.select().from(availabilityRules).where(eq(availabilityRules.calendarId, cal.id));
      const overrideRows = await tx.select().from(dateOverrides).where(eq(dateOverrides.calendarId, cal.id));
      const existingBookings = await tx
        .select({
          calendarId: bookings.calendarId,
          hostUserId: bookings.hostUserId,
          startsAt: bookings.startsAt,
          endsAt: bookings.endsAt,
          status: bookings.status,
          enforceExclusive: bookings.enforceExclusive,
        })
        .from(bookings)
        .where(
          and(
            eq(bookings.workspaceId, workspaceId),
            eq(bookings.status, 'confirmed'),
            lt(bookings.startsAt, windowEnd),
            gt(bookings.endsAt, windowStart)
          )
        );
      return computeAvailableSlots({
        calendar: {
          id: cal.id,
          calendarType: cal.calendarType as CalendarType,
          roundRobinMode: cal.roundRobinMode as RoundRobinMode,
          timezone: cal.timezone,
          durationMinutes: cal.durationMinutes,
          slotIncrementMinutes: cal.slotIncrementMinutes,
          bufferBeforeMinutes: cal.bufferBeforeMinutes,
          bufferAfterMinutes: cal.bufferAfterMinutes,
          minNoticeMinutes: cal.minNoticeMinutes,
          bookingHorizonDays: cal.bookingHorizonDays,
          dailyCap: cal.dailyCap,
          capacity: cal.capacity,
          serviceMenu: cal.serviceMenuJson as ServiceMenuItem[],
        },
        hosts: hostRows.map((h) => ({ userId: h.userId, displayName: h.displayName, weight: h.weight, priority: h.priority, lastAssignedAt: h.lastAssignedAt })),
        rules: ruleRows,
        overrides: overrideRows.map((o) => ({ hostUserId: o.hostUserId, overrideDate: String(o.overrideDate), isUnavailable: o.isUnavailable, startTime: o.startTime, endTime: o.endTime, reason: o.reason })),
        existingBookings,
        externalBusy: [],
        targetDate: args.date,
        visitorTimezone: args.timezone,
        serviceId: args.serviceId ?? null,
        matchVisitorDate: false,
      });
    });

    return { ok: true, result: { date: args.date, timezone: args.timezone, slots: slots.slice(0, 12).map((s) => ({ startsAt: s.startsAt, endsAt: s.endsAt, label: `${s.visitorDate} ${s.visitorLocalTime} (${s.visitorTimezone})` })) } };
  }

  if (toolName === 'create_booking') {
    if (!params.allowCalendarTools) return { ok: false, result: { error: 'Calendar tools are disabled for this AI agent.' } };
    const args = validateBookingToolArgs(rawArgs, params.allowedCalendarIds);
    const startsAt = new Date(args.startsAt);

    const booked = await withTenantDb({ userId: actorUserId, workspaceId }, async (tx) => {
      const [cal] = await tx
        .select()
        .from(calendars)
        .where(and(eq(calendars.id, args.calendarId), eq(calendars.workspaceId, workspaceId), isNull(calendars.deletedAt)))
        .limit(1);
      if (!cal) throw new Error('Calendar not found.');
      const duration = cal.durationMinutes || 30;
      const endsAt = new Date(startsAt.getTime() + duration * 60_000);
      const hostRows = await tx.select().from(calendarHosts).where(eq(calendarHosts.calendarId, cal.id));
      const hostUserId = hostRows[0]?.userId ?? actorUserId;

      // Advisory lock to avoid race double-booking when AI confirms slot
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`calhost:${hostUserId}`}))`);
      const overlap = await tx
        .select({ id: bookings.id })
        .from(bookings)
        .where(
          and(
            eq(bookings.workspaceId, workspaceId),
            eq(bookings.hostUserId, hostUserId),
            eq(bookings.status, 'confirmed'),
            lt(bookings.startsAt, endsAt),
            gt(bookings.endsAt, startsAt)
          )
        )
        .limit(1);
      if (overlap.length > 0) throw new Error('That slot was just booked. Please choose another available time.');

      const calParts = getZonedParts(startsAt, cal.timezone);
      const targetDate = formatDateKey(calParts.year, calParts.month, calParts.day);
      const manageToken = generateOpaqueToken(24);
      const [ins] = await tx
        .insert(bookings)
        .values({
          workspaceId,
          calendarId: cal.id,
          hostUserId,
          contactId,
          serviceId: args.serviceId ?? null,
          startsAt,
          endsAt,
          visitorTimezone: args.visitorTimezone,
          visitorName: args.visitorName,
          visitorEmail: args.visitorEmail,
          visitorPhone: normalizePhoneE164(args.visitorPhone) || args.visitorPhone,
          status: 'confirmed',
          enforceExclusive: cal.calendarType !== 'class_group',
          manageTokenHash: sha256Hex(manageToken),
          notes: args.notes || `Booked via AI Assistant for ${targetDate}`,
        })
        .returning();

      if (contactId) {
        await tx.insert(activities).values({
          workspaceId,
          contactId,
          activityType: 'booking_created',
          summary: `AI Assistant booked "${cal.name}" for ${startsAt.toISOString()}`,
          payloadJson: { bookingId: ins.id, source: 'ai_agent' },
        });
      }
      return { bookingId: ins.id, calendarName: cal.name, startsAt: ins.startsAt, endsAt: ins.endsAt };
    });

    await domainEvents.emit({
      type: 'booking.created',
      workspaceId,
      actorUserId,
      entityType: 'booking',
      entityId: booked.bookingId,
      payload: { source: 'ai_agent', startsAt: booked.startsAt },
    });
    return { ok: true, result: booked };
  }

  if (toolName === 'update_contact_fields') {
    if (!params.allowCrmTools) return { ok: false, result: { error: 'CRM tools are disabled for this AI agent.' } };
    if (!contactId) return { ok: false, result: { error: 'No CRM contact is linked to this conversation.' } };
    const clean = validateContactUpdateArgs(rawArgs);
    const updates: Record<string, unknown> = { updatedAt: new Date() };
    if (clean.fullName) {
      const sp = splitFullName(clean.fullName);
      updates.fullName = sp.fullName;
      updates.firstName = sp.firstName;
      updates.lastName = sp.lastName;
    }
    if (clean.firstName) updates.firstName = clean.firstName;
    if (clean.lastName !== undefined) updates.lastName = clean.lastName;
    if (clean.email) updates.email = normalizeEmail(clean.email);
    if (clean.phone) {
      updates.phoneRaw = clean.phone;
      updates.phoneE164 = normalizePhoneE164(clean.phone) || null;
    }
    if (clean.timezone) updates.timezone = clean.timezone;
    if (clean.notes !== undefined) updates.notes = clean.notes;

    await withTenantDb({ userId: actorUserId, workspaceId }, async (tx) => {
      await tx.update(contacts).set(updates).where(and(eq(contacts.id, contactId), eq(contacts.workspaceId, workspaceId)));
      await tx.insert(activities).values({
        workspaceId,
        contactId,
        activityType: 'contact_updated',
        summary: `AI Assistant updated contact fields: ${Object.keys(clean).join(', ')}`,
        payloadJson: { source: 'ai_agent', fields: Object.keys(clean) },
      });
    });
    return { ok: true, result: { updatedFields: Object.keys(clean) } };
  }

  if (toolName === 'tag_lead') {
    if (!params.allowCrmTools) return { ok: false, result: { error: 'CRM tools are disabled for this AI agent.' } };
    if (!contactId) return { ok: false, result: { error: 'No CRM contact is linked to this conversation.' } };
    const tagList = validateTagArgs(rawArgs);

    await withTenantDb({ userId: actorUserId, workspaceId }, async (tx) => {
      for (const name of tagList) {
        let [tagRow] = await tx
          .select()
          .from(tags)
          .where(and(eq(tags.workspaceId, workspaceId), sql`lower(${tags.name}) = ${name.toLowerCase()}`))
          .limit(1);
        if (!tagRow) {
          [tagRow] = await tx
            .insert(tags)
            .values({ workspaceId, name, color: '#B45023' })
            .returning();
        }
        await tx
          .insert(contactTags)
          .values({ workspaceId, contactId, tagId: tagRow.id })
          .onConflictDoNothing();
      }
      await tx.insert(activities).values({
        workspaceId,
        contactId,
        activityType: 'tag_added',
        summary: `AI Assistant added tags: ${tagList.join(', ')}`,
        payloadJson: { source: 'ai_agent', tags: tagList },
      });
    });
    return { ok: true, result: { tagged: tagList } };
  }

  return { ok: false, result: { error: `Unknown tool "${toolName}".` } };
}

async function deliverAutoReply(params: {
  actorUserId: string;
  workspaceId: string;
  conversation: typeof conversations.$inferSelect;
  contact: typeof contacts.$inferSelect | null;
  body: string;
}) {
  const ch = params.conversation.channel;
  const now = new Date();

  if (ch === 'whatsapp') {
    return sendCompliantWhatsAppMessage({
      actorUserId: params.actorUserId,
      workspaceId: params.workspaceId,
      conversationId: params.conversation.id,
      body: params.body,
    });
  }

  const socialProv = msgChannelToProvider(ch);
  if (socialProv) {
    return sendCompliantSocialDm({
      actorUserId: params.actorUserId,
      workspaceId: params.workspaceId,
      provider: socialProv,
      conversationId: params.conversation.id,
      body: params.body,
    });
  }

  let providerMsgId: string | null = null;
  if (ch === 'sms' || ch === 'mms') {
    if (!params.contact?.phoneE164) throw new Error('Contact has no E.164 phone number for SMS auto-reply.');
    const smsRes = await sendCompliantSms({
      actorUserId: params.actorUserId,
      workspaceId: params.workspaceId,
      toPhone: params.contact.phoneE164,
      contactId: params.contact.id,
      body: params.body,
    });
    providerMsgId = smsRes.providerMsgId;
  }

  const msgRow = await withTenantDb({ userId: params.actorUserId, workspaceId: params.workspaceId }, async (tx) => {
    const [ins] = await tx
      .insert(messages)
      .values({
        workspaceId: params.workspaceId,
        conversationId: params.conversation.id,
        contactId: params.conversation.contactId,
        channel: ch,
        direction: 'outbound',
        status: 'delivered',
        body: params.body,
        isInternal: false,
        providerMsgId,
        metadataJson: { source: 'ai_agent', senderName: 'AI Assistant' },
      })
      .returning();

    await tx
      .update(conversations)
      .set({
        unreadCount: 0,
        lastMessagePreview: params.body.slice(0, 140),
        lastMessageAt: now,
        firstResponseAt: params.conversation.firstResponseAt || now,
        updatedAt: now,
      })
      .where(eq(conversations.id, params.conversation.id));
    return ins;
  });

  broadcastInboxMessage(params.workspaceId, params.conversation.id, msgRow);
  broadcastToWorkspaceAgents(params.workspaceId, { type: 'conversation.updated', conversationId: params.conversation.id });
  return { messageRow: msgRow, providerMsgId };
}

export async function runAiConversationTurn(params: {
  actorUserId: string;
  workspaceId: string;
  conversationId: string;
  mode: 'suggest' | 'auto';
  agentId?: string;
  incomingText?: string;
}) {
  const env = getEnv();
  const ctx = await withTenantDb({ userId: params.actorUserId, workspaceId: params.workspaceId }, async (tx) => {
    const [agent] = params.agentId
      ? await tx.select().from(aiAgents).where(and(eq(aiAgents.id, params.agentId), eq(aiAgents.workspaceId, params.workspaceId))).limit(1)
      : await tx.select().from(aiAgents).where(and(eq(aiAgents.workspaceId, params.workspaceId), eq(aiAgents.isActive, true))).orderBy(desc(aiAgents.updatedAt)).limit(1);

    const [conv] = await tx
      .select()
      .from(conversations)
      .where(and(eq(conversations.id, params.conversationId), eq(conversations.workspaceId, params.workspaceId), isNull(conversations.deletedAt)))
      .limit(1);
    if (!conv) return { agent: agent || null, conv: null, contact: null, history: [], calList: [], wsName: 'LeadPulse', todayRuns: 0, todayCost: 0 };

    const [contact] = conv.contactId
      ? await tx.select().from(contacts).where(eq(contacts.id, conv.contactId)).limit(1)
      : [undefined];

    const history = await tx
      .select()
      .from(messages)
      .where(and(eq(messages.conversationId, conv.id), eq(messages.isInternal, false)))
      .orderBy(desc(messages.createdAt))
      .limit(12);

    const calList = await tx
      .select({ id: calendars.id, name: calendars.name, durationMinutes: calendars.durationMinutes, timezone: calendars.timezone })
      .from(calendars)
      .where(and(eq(calendars.workspaceId, params.workspaceId), eq(calendars.isActive, true), isNull(calendars.deletedAt)))
      .limit(10);

    const [ws] = await tx.select({ name: workspaces.name }).from(workspaces).where(eq(workspaces.id, params.workspaceId)).limit(1);

    const now = new Date();
    const dayStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
    const [usageToday] = await tx
      .select({
        cnt: sql<number>`count(*)::int`,
        cost: sql<number>`coalesce(sum(${aiRuns.costMicros}), 0)::int`,
      })
      .from(aiRuns)
      .where(and(eq(aiRuns.workspaceId, params.workspaceId), gte(aiRuns.createdAt, dayStart)));

    return {
      agent: agent || null,
      conv,
      contact: contact || null,
      history: history.reverse(),
      calList,
      wsName: ws?.name || 'LeadPulse',
      todayRuns: Number(usageToday?.cnt || 0),
      todayCost: Number(usageToday?.cost || 0),
    };
  });

  if (!ctx.conv) throw new Error('Conversation not found.');
  if (!ctx.agent) throw new AiNotConfiguredError('No active AI Agent configured yet. Set one up in Inbox > AI Agent.');

  const agent = ctx.agent;
  const provider = agent.provider as AiProviderName;
  const model = agent.model || AI_DEFAULT_MODELS[provider];

  if (params.mode === 'auto') {
    const elig = evaluateAutoReplyEligibility({
      agent: {
        isActive: agent.isActive,
        autoReplyMode: agent.autoReplyMode,
        enabledChannelsJson: agent.enabledChannelsJson || [],
        businessHoursJson: agent.businessHoursJson
          ? { ...agent.businessHoursJson, afterHoursAction: 'voicemail' as const, afterHoursForward: '' }
          : null,
        maxTurnsPerThread: agent.maxTurnsPerThread,
      },
      conversation: {
        channel: ctx.conv.channel,
        aiPaused: ctx.conv.aiPaused,
        aiTurnsCount: ctx.conv.aiTurnsCount,
      },
    });
    if (!elig.eligible) {
      return { skipped: true, reason: elig.reason };
    }
  }

  // Daily workspace safety caps
  if (ctx.todayRuns >= agent.maxDailyRuns) {
    await withTenantDb({ userId: params.actorUserId, workspaceId: params.workspaceId }, (tx) =>
      tx.insert(aiRuns).values({
        workspaceId: params.workspaceId,
        agentId: agent.id,
        conversationId: ctx.conv!.id,
        contactId: ctx.conv!.contactId,
        channel: ctx.conv!.channel,
        mode: params.mode,
        provider,
        model,
        status: 'blocked_cap',
        errorText: `Daily run cap (${agent.maxDailyRuns}) reached.`,
      })
    );
    throw new AiSafetyCapError(`Daily AI run limit (${agent.maxDailyRuns}) reached for this workspace.`);
  }
  if (ctx.todayCost >= agent.dailyCostCapMicros) {
    throw new AiSafetyCapError(`Daily AI spend cap ($${(agent.dailyCostCapMicros / 1_000_000).toFixed(2)}) reached for this workspace.`);
  }

  const latestUserText =
    params.incomingText ||
    [...ctx.history].reverse().find((m) => m.direction === 'inbound')?.body ||
    ctx.conv.lastMessagePreview ||
    '';

  // Pre-flight deterministic escalation guardrail (human request, refund, legal, medical, prompt injection)
  const escalationCheck = detectEscalationIntent(latestUserText);
  if (escalationCheck.shouldEscalate) {
    const reason = escalationCheck.reason || 'Escalation guardrail triggered.';
    if (params.mode === 'auto') {
      await pauseThreadWithInternalNote({
        actorUserId: params.actorUserId,
        workspaceId: params.workspaceId,
        conversationId: ctx.conv.id,
        contactId: ctx.conv.contactId,
        reason,
      });
    }
    const [runRow] = await withTenantDb({ userId: params.actorUserId, workspaceId: params.workspaceId }, (tx) =>
      tx
        .insert(aiRuns)
        .values({
          workspaceId: params.workspaceId,
          agentId: agent.id,
          conversationId: ctx.conv!.id,
          contactId: ctx.conv!.contactId,
          channel: ctx.conv!.channel,
          mode: params.mode,
          provider,
          model,
          confidence: 20,
          escalated: true,
          escalationReason: reason,
          promptPreview: latestUserText.slice(0, 240),
          responseText: agent.escalationMessage,
          status: 'escalated',
        })
        .returning()
    );
    return {
      skipped: false,
      runId: runRow.id,
      draft: agent.escalationMessage,
      confidence: 20,
      escalated: true,
      escalationReason: reason,
      retrievedChunks: [],
      toolCalls: [],
      inputTokens: 0,
      outputTokens: 0,
      costMicros: 0,
      billingSource: 'env' as const,
    };
  }

  const billingSource: 'byok' | 'env' = agent.apiKeyEncrypted ? 'byok' : 'env';
  const apiKey = agent.apiKeyEncrypted
    ? decryptSecret(agent.apiKeyEncrypted, env.ENCRYPTION_MASTER_KEY)
    : getServerAiKey(provider, process.env);
  if (!apiKey) {
    throw new AiNotConfiguredError(
      `No ${provider.toUpperCase()} API key configured. Save a workspace BYOK key in AI Agent settings or add ${provider.toUpperCase()}_API_KEY on the server.`
    );
  }

  // Grounded workspace RAG lookup
  const retrievedChunks = await retrieveWorkspaceKnowledge({
    actorUserId: params.actorUserId,
    workspaceId: params.workspaceId,
    agentId: agent.id,
    query: latestUserText,
    limit: 5,
  });

  const systemPrompt = buildGroundedSystemPrompt({
    agentName: agent.name,
    tone: agent.tone as AiTone,
    customInstructions: agent.systemInstructions,
    channel: ctx.conv.channel,
    workspaceName: ctx.wsName,
    contactName: ctx.contact?.fullName,
    contactEmail: ctx.contact?.email,
    chunks: retrievedChunks,
    calendarsSummary: agent.allowCalendarTools ? ctx.calList : [],
  });

  const aiMessages: AiChatMessage[] = [
    { role: 'system', content: systemPrompt },
    ...ctx.history.map((m) => ({
      role: (m.direction === 'outbound' ? 'assistant' : 'user') as 'assistant' | 'user',
      content: String(m.body || '').slice(0, 1200),
    })),
  ];

  const allowedTools = AI_TOOL_DECLARATIONS.filter((t) => {
    if (t.name === 'get_available_slots' || t.name === 'create_booking') return agent.allowCalendarTools;
    if (t.name === 'update_contact_fields' || t.name === 'tag_lead') return agent.allowCrmTools;
    return true;
  });

  const adapter = getAiProviderAdapter(provider);
  const allowedCalendarIds = ctx.calList.map((c) => c.id);
  const toolAudit: Array<Record<string, unknown>> = [];
  let totalIn = 0;
  let totalOut = 0;
  let finalText = '';
  let escalated = false;
  let escalationReason: string | null = null;
  let hasToolErrors = false;

  for (let round = 0; round < 3; round++) {
    const resp = await adapter.generate({
      provider,
      model,
      apiKey,
      messages: aiMessages,
      tools: allowedTools,
      temperature: 0.2,
      maxTokens: 450,
    });
    totalIn += resp.inputTokens;
    totalOut += resp.outputTokens;
    finalText = resp.text || finalText;

    if (!resp.toolCalls || resp.toolCalls.length === 0) break;

    aiMessages.push({
      role: 'assistant',
      content: resp.text || '',
      toolCalls: resp.toolCalls,
    });

    for (const tc of resp.toolCalls) {
      let execResult: { ok: boolean; result: Record<string, unknown>; escalateReason?: string };
      try {
        execResult = await executeSafeAiTool({
          toolName: tc.name,
          rawArgs: tc.args,
          actorUserId: params.actorUserId,
          workspaceId: params.workspaceId,
          contactId: ctx.conv.contactId,
          allowCalendarTools: agent.allowCalendarTools,
          allowCrmTools: agent.allowCrmTools,
          allowedCalendarIds,
        });
      } catch (toolErr) {
        hasToolErrors = true;
        execResult = { ok: false, result: { error: toolErr instanceof Error ? toolErr.message : 'Tool error' } };
      }

      toolAudit.push({ name: tc.name, args: tc.args, ok: execResult.ok, result: execResult.result });
      if (execResult.escalateReason) {
        escalated = true;
        escalationReason = execResult.escalateReason;
      }

      aiMessages.push({
        role: 'tool',
        toolCallId: tc.id,
        toolName: tc.name,
        content: JSON.stringify(execResult.result),
      });
    }

    if (escalated) {
      finalText = agent.escalationMessage;
      break;
    }
  }

  const costMicros = estimateAiCostMicros(provider, model, totalIn, totalOut);
  const confidence = evaluateAiConfidence({
    retrievedCount: retrievedChunks.length,
    topScore: retrievedChunks[0]?.score || 0,
    modelSignaledUnsure: /\b(i am not sure|i'm not sure|cannot confirm|loop in a human)\b/i.test(finalText),
    userEscalation: escalationCheck,
    hasToolErrors,
  });

  if (!escalated && confidence < agent.confidenceThreshold) {
    escalated = true;
    escalationReason = `Low grounded confidence (${confidence}% < ${agent.confidenceThreshold}% threshold).`;
  }

  // Record platform usage cost in append-only usage_ledger when using server env key!
  if (billingSource === 'env' && costMicros > 0) {
    try {
      await debitWorkspaceWalletAtomic({
        actorUserId: params.actorUserId,
        workspaceId: params.workspaceId,
        amountMicros: costMicros,
        unit: 'ai_tokens',
        unitsCount: Math.max(1, totalIn + totalOut),
        description: `AI Agent (${provider}/${model}, ${totalIn + totalOut} tok)`,
      });
    } catch (err) {
      if (err instanceof InsufficientWalletBalanceError) {
        await withTenantDb({ userId: params.actorUserId, workspaceId: params.workspaceId }, (tx) =>
          tx.insert(aiRuns).values({
            workspaceId: params.workspaceId,
            agentId: agent.id,
            conversationId: ctx.conv!.id,
            contactId: ctx.conv!.contactId,
            channel: ctx.conv!.channel,
            mode: params.mode,
            provider,
            model,
            billingSource,
            inputTokens: totalIn,
            outputTokens: totalOut,
            totalTokens: totalIn + totalOut,
            costMicros,
            confidence,
            status: 'blocked_cap',
            errorText: err.message,
          })
        );
        throw err;
      }
      throw err;
    }
  }

  const [runRow] = await withTenantDb({ userId: params.actorUserId, workspaceId: params.workspaceId }, (tx) =>
    tx
      .insert(aiRuns)
      .values({
        workspaceId: params.workspaceId,
        agentId: agent.id,
        conversationId: ctx.conv!.id,
        contactId: ctx.conv!.contactId,
        channel: ctx.conv!.channel,
        mode: params.mode,
        provider,
        model,
        billingSource,
        inputTokens: totalIn,
        outputTokens: totalOut,
        totalTokens: totalIn + totalOut,
        costMicros,
        confidence,
        escalated,
        escalationReason,
        toolCallsJson: toolAudit,
        retrievedChunkIdsJson: retrievedChunks.map((c) => c.id),
        promptPreview: latestUserText.slice(0, 240),
        responseText: (finalText || agent.escalationMessage).slice(0, 2000),
        status: escalated ? 'escalated' : 'completed',
      })
      .returning()
  );

  if (params.mode === 'auto') {
    if (escalated) {
      await pauseThreadWithInternalNote({
        actorUserId: params.actorUserId,
        workspaceId: params.workspaceId,
        conversationId: ctx.conv.id,
        contactId: ctx.conv.contactId,
        reason: escalationReason || 'AI unsure — handed off to human.',
      });
    } else if (finalText) {
      await deliverAutoReply({
        actorUserId: params.actorUserId,
        workspaceId: params.workspaceId,
        conversation: ctx.conv,
        contact: ctx.contact,
        body: finalText,
      });
      await withTenantDb({ userId: params.actorUserId, workspaceId: params.workspaceId }, (tx) =>
        tx
          .update(conversations)
          .set({ aiTurnsCount: sql`${conversations.aiTurnsCount} + 1`, updatedAt: new Date() })
          .where(eq(conversations.id, ctx.conv!.id))
      );
      await domainEvents.emit({
        type: 'ai.replied',
        workspaceId: params.workspaceId,
        actorUserId: params.actorUserId,
        entityType: 'conversation',
        entityId: ctx.conv.id,
        payload: { runId: runRow.id, provider, model, totalTokens: totalIn + totalOut, costMicros },
      });
    }
  }

  return {
    skipped: false,
    runId: runRow.id,
    draft: escalated ? agent.escalationMessage : finalText,
    confidence,
    escalated,
    escalationReason,
    retrievedChunks: retrievedChunks.map((c) => ({ id: c.id, title: c.sourceTitle, snippet: c.content.slice(0, 180), score: c.score })),
    toolCalls: toolAudit,
    inputTokens: totalIn,
    outputTokens: totalOut,
    costMicros,
    billingSource,
  };
}

let autoReplyListenerWired = false;

export function wireAiAutoReplyListener() {
  if (autoReplyListenerWired) return;
  autoReplyListenerWired = true;

  domainEvents.on('message.received', async (event) => {
    try {
      const conversationId = String((event.payload?.conversationId || event.entityId) || '');
      if (!conversationId) return;
      const sysDb = getSystemDb();
      const [ownerMember] = await sysDb
        .select({ userId: workspaceMemberships.userId })
        .from(workspaceMemberships)
        .where(eq(workspaceMemberships.workspaceId, event.workspaceId))
        .orderBy(asc(workspaceMemberships.createdAt))
        .limit(1);
      if (!ownerMember) return;

      await runAiConversationTurn({
        actorUserId: ownerMember.userId,
        workspaceId: event.workspaceId,
        conversationId,
        mode: 'auto',
      });
    } catch (err) {
      if (!(err instanceof AiNotConfiguredError) && !(err instanceof AiThreadPausedError)) {
        console.error('[ai-agent] auto-reply skipped/failed:', err instanceof Error ? err.message : err);
      }
    }
  });
}
