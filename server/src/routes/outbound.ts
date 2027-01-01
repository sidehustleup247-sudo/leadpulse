import { Router, type NextFunction, type Request, type Response } from 'express';
import { and, asc, desc, eq, inArray, isNull, or, sql } from 'drizzle-orm';
import { z } from 'zod';
import { decryptSecret, encryptSecret } from '../crypto.js';
import { withTenantDb } from '../db/index.js';
import {
  contacts,
  dialerQueueItems,
  dialerSessions,
  enrichmentJobs,
  enrichmentProviders,
  phoneNumbers,
  prospects,
  savedSegments,
  sendingMailboxes,
} from '../db/schema.js';
import { getEnv } from '../env.js';
import { domainEvents } from '../events.js';
import { normalizePhoneE164 } from '../crm/normalize.js';
import { compileSegmentAst, segmentAstSchema } from '../crm/segments.js';
import { requireAuth, requireRole } from '../middleware/auth.js';
import {
  checkMailboxDnsRecords,
  computeHonestWarmupStatus,
  evaluateMailboxCircuitBreaker,
  selectNextSendingMailbox,
} from '../outbound/cold-email.js';
import {
  mergeEnrichmentNonDestructive,
  runWaterfallEnrichment,
  type EnrichmentProviderConfig,
  type EnrichmentProviderName,
} from '../outbound/enrichment.js';
import {
  DIALER_DISPOSITIONS,
  evaluateDialEligibility,
  isContactMarkedDnc,
  pickLocalPresenceCallerId,
} from '../outbound/power-dialer.js';

const uuidParam = z.string().uuid();
const parseUuid = (v: unknown) => {
  const r = uuidParam.safeParse(v);
  return r.success ? r.data : null;
};

const dialerCreateSchema = z.object({
  name: z.string().trim().min(1).max(120),
  sourceType: z.enum(['segment', 'prospects', 'manual']).default('prospects'),
  sourceId: z.string().trim().max(120).optional(),
  prospectIds: z.array(z.string().uuid()).max(200).optional(),
  manualEntries: z
    .array(z.object({ displayName: z.string().trim().max(120), phone: z.string().trim().min(5).max(40), timezone: z.string().trim().max(60).optional() }))
    .max(200)
    .optional(),
  scriptText: z.string().max(4000).default(''),
  localPresenceEnabled: z.boolean().default(true),
  callerIdE164: z.string().trim().max(24).optional(),
  voicemailDropEnabled: z.boolean().default(false),
  voicemailDropUrl: z.string().trim().max(400).default(''),
  voicemailDropComplianceAck: z.boolean().default(false),
  quietHoursStart: z.string().regex(/^\d{2}:\d{2}$/).default('08:00'),
  quietHoursEnd: z.string().regex(/^\d{2}:\d{2}$/).default('21:00'),
});

const mailboxCreateSchema = z.object({
  emailAddress: z.string().trim().email().transform((v) => v.toLowerCase()),
  displayName: z.string().trim().max(120).default(''),
  dkimSelector: z.string().trim().min(1).max(40).default('lp1'),
  provider: z.enum(['smtp', 'resend', 'postmark', 'api']).default('smtp'),
  smtpHost: z.string().trim().max(160).default(''),
  smtpPort: z.coerce.number().int().min(1).max(65535).default(587),
  imapHost: z.string().trim().max(160).default(''),
  imapPort: z.coerce.number().int().min(1).max(65535).default(993),
  credentials: z.record(z.string()).optional(),
  dailyCap: z.coerce.number().int().min(1).max(50000).default(40),
  bouncePauseThresholdPct: z.coerce.number().min(0.1).max(100).default(5),
  complaintPauseThresholdPct: z.coerce.number().min(0.01).max(100).default(0.3),
  startWarmup: z.boolean().default(false),
});

const providerUpsertSchema = z.object({
  provider: z.enum(['website_crawler', 'dns_mx', 'apollo', 'hunter', 'clearbit']),
  enabled: z.boolean().default(true),
  priority: z.coerce.number().int().min(1).max(100).default(10),
  apiKey: z.string().trim().optional(),
  dailyLimit: z.coerce.number().int().min(1).max(100000).default(200),
});

export function createOutboundAdminRouter(
  apiRateLimit: (req: Request, res: Response, next: NextFunction) => void | Promise<void>
) {
  const router = Router();
  router.use(apiRateLimit, requireAuth);

  // ==========================================
  // 1. SINGLE-LINE POWER DIALER
  // ==========================================
  router.get('/dialer/sessions', async (req, res, next) => {
    try {
      const auth = req.auth!;
      const rows = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, (tx) =>
        tx.select().from(dialerSessions).where(eq(dialerSessions.workspaceId, auth.workspaceId)).orderBy(desc(dialerSessions.createdAt)).limit(30)
      );
      res.json({ sessions: rows });
    } catch (err) {
      next(err);
    }
  });

  router.post('/dialer/sessions', requireRole('owner', 'admin', 'manager', 'agent'), async (req, res, next) => {
    try {
      const parsed = dialerCreateSchema.safeParse(req.body);
      if (!parsed.success) return void res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid dialer session.' });
      if (parsed.data.voicemailDropEnabled && !parsed.data.voicemailDropComplianceAck) {
        return void res.status(400).json({ error: 'Voicemail drop requires explicit compliance acknowledgement.' });
      }
      const auth = req.auth!;

      const created = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, async (tx) => {
        const [session] = await tx
          .insert(dialerSessions)
          .values({
            workspaceId: auth.workspaceId,
            ownerUserId: auth.userId,
            name: parsed.data.name,
            sourceType: parsed.data.sourceType,
            sourceId: parsed.data.sourceId ?? null,
            scriptText: parsed.data.scriptText,
            localPresenceEnabled: parsed.data.localPresenceEnabled,
            callerIdE164: parsed.data.callerIdE164 ? normalizePhoneE164(parsed.data.callerIdE164) : null,
            voicemailDropEnabled: parsed.data.voicemailDropEnabled,
            voicemailDropUrl: parsed.data.voicemailDropUrl,
            voicemailDropComplianceAck: parsed.data.voicemailDropComplianceAck,
            quietHoursStart: parsed.data.quietHoursStart,
            quietHoursEnd: parsed.data.quietHoursEnd,
            status: 'active',
          })
          .returning();

        const queueRows: Array<{
          workspaceId: string;
          sessionId: string;
          contactId: string | null;
          prospectId: string | null;
          displayName: string;
          phoneRaw: string;
          phoneE164: string | null;
          timezone: string;
          position: number;
        }> = [];

        if (parsed.data.sourceType === 'segment' && parsed.data.sourceId) {
          const [seg] = await tx.select().from(savedSegments).where(and(eq(savedSegments.id, parsed.data.sourceId), isNull(savedSegments.deletedAt))).limit(1);
          if (seg) {
            const ast = segmentAstSchema.safeParse(seg.filterAstJson);
            const cond = ast.success ? and(eq(contacts.workspaceId, auth.workspaceId), isNull(contacts.deletedAt), compileSegmentAst(auth.workspaceId, ast.data)) : and(eq(contacts.workspaceId, auth.workspaceId), isNull(contacts.deletedAt));
            const list = await tx.select().from(contacts).where(cond).limit(100);
            list.forEach((c, idx) =>
              queueRows.push({
                workspaceId: auth.workspaceId,
                sessionId: session.id,
                contactId: c.id,
                prospectId: null,
                displayName: c.fullName || c.email || 'Lead',
                phoneRaw: c.phoneRaw || c.phoneE164 || '',
                phoneE164: c.phoneE164 || normalizePhoneE164(c.phoneRaw),
                timezone: c.timezone || 'UTC',
                position: idx,
              })
            );
          }
        } else if (parsed.data.sourceType === 'prospects') {
          const ids = parsed.data.prospectIds || [];
          const list = await tx
            .select()
            .from(prospects)
            .where(ids.length ? and(eq(prospects.workspaceId, auth.workspaceId), inArray(prospects.id, ids)) : eq(prospects.workspaceId, auth.workspaceId))
            .limit(100);
          list.forEach((p, idx) =>
            queueRows.push({
              workspaceId: auth.workspaceId,
              sessionId: session.id,
              contactId: p.promotedContactId ?? null,
              prospectId: p.id,
              displayName: p.name,
              phoneRaw: p.phone || p.phoneE164 || '',
              phoneE164: p.phoneE164 || normalizePhoneE164(p.phone),
              timezone: 'UTC',
              position: idx,
            })
          );
        } else if (parsed.data.manualEntries?.length) {
          parsed.data.manualEntries.forEach((m, idx) =>
            queueRows.push({
              workspaceId: auth.workspaceId,
              sessionId: session.id,
              contactId: null,
              prospectId: null,
              displayName: m.displayName || 'Lead',
              phoneRaw: m.phone,
              phoneE164: normalizePhoneE164(m.phone),
              timezone: m.timezone || 'UTC',
              position: idx,
            })
          );
        }

        if (queueRows.length > 0) {
          await tx.insert(dialerQueueItems).values(queueRows);
        }
        return { session, queueCount: queueRows.length };
      });

      res.status(201).json(created);
    } catch (err) {
      next(err);
    }
  });

  router.get('/dialer/sessions/:id', async (req, res, next) => {
    try {
      const id = parseUuid(req.params.id);
      if (!id) return void res.status(400).json({ error: 'Invalid session id.' });
      const auth = req.auth!;
      const data = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, async (tx) => {
        const [session] = await tx.select().from(dialerSessions).where(and(eq(dialerSessions.id, id), eq(dialerSessions.workspaceId, auth.workspaceId))).limit(1);
        if (!session) return null;
        const items = await tx.select().from(dialerQueueItems).where(eq(dialerQueueItems.sessionId, session.id)).orderBy(asc(dialerQueueItems.position));
        const owned = await tx.select({ phoneE164: phoneNumbers.phoneE164 }).from(phoneNumbers).where(and(eq(phoneNumbers.workspaceId, auth.workspaceId), eq(phoneNumbers.isActive, true), isNull(phoneNumbers.deletedAt)));
        const nextItem = items.find((i) => i.status === 'pending' || i.status === 'dialing') || null;
        let contactCard: Record<string, unknown> | null = null;
        let isDnc = false;
        if (nextItem?.contactId) {
          const [c] = await tx.select().from(contacts).where(eq(contacts.id, nextItem.contactId)).limit(1);
          if (c) {
            contactCard = c as unknown as Record<string, unknown>;
            isDnc = isContactMarkedDnc({ status: c.status, dndSms: c.dndSms, customFieldsJson: c.customFieldsJson });
          }
        }
        const eligibility = nextItem
          ? evaluateDialEligibility({
              phoneE164: nextItem.phoneE164,
              isDnc,
              timezone: nextItem.timezone,
              quietStart: session.quietHoursStart,
              quietEnd: session.quietHoursEnd,
              voicemailDropRequested: session.voicemailDropEnabled,
              voicemailComplianceAck: session.voicemailDropComplianceAck,
            })
          : null;
        const callerId = nextItem && session.localPresenceEnabled
          ? pickLocalPresenceCallerId(nextItem.phoneE164, owned.map((o) => o.phoneE164), session.callerIdE164)
          : session.callerIdE164;
        return { session, items, activeItem: nextItem, contactCard, eligibility, recommendedCallerId: callerId };
      });
      if (!data) return void res.status(404).json({ error: 'Dialer session not found.' });
      res.json(data);
    } catch (err) {
      next(err);
    }
  });

  router.post('/dialer/sessions/:id/items/:itemId/disposition', requireRole('owner', 'admin', 'manager', 'agent'), async (req, res, next) => {
    try {
      const sessionId = parseUuid(req.params.id);
      const itemId = parseUuid(req.params.itemId);
      const disp = String(req.body?.disposition || '') as (typeof DIALER_DISPOSITIONS)[number];
      if (!sessionId || !itemId || !DIALER_DISPOSITIONS.includes(disp)) {
        return void res.status(400).json({ error: `Valid disposition required: ${DIALER_DISPOSITIONS.join(', ')}` });
      }
      const notes = String(req.body?.notes || '').trim().slice(0, 1000);
      const vmDropped = Boolean(req.body?.voicemailDropped);
      const auth = req.auth!;

      const result = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, async (tx) => {
        const [session] = await tx.select().from(dialerSessions).where(and(eq(dialerSessions.id, sessionId), eq(dialerSessions.workspaceId, auth.workspaceId))).limit(1);
        const [item] = await tx.select().from(dialerQueueItems).where(and(eq(dialerQueueItems.id, itemId), eq(dialerQueueItems.sessionId, sessionId))).limit(1);
        if (!session || !item) return null;
        if (vmDropped && !session.voicemailDropComplianceAck) {
          throw new Error('Voicemail drop compliance acknowledgement missing on this session.');
        }

        await tx
          .update(dialerQueueItems)
          .set({
            status: disp === 'dnc' ? 'skipped_dnc' : 'completed',
            disposition: disp,
            notes,
            voicemailDropped: vmDropped,
            calledAt: item.calledAt || new Date(),
            completedAt: new Date(),
          })
          .where(eq(dialerQueueItems.id, item.id));

        // Instant DNC suppression on contact + remaining queued items sharing phone/contact!
        if (disp === 'dnc') {
          if (item.contactId) {
            const [c] = await tx.select({ customFieldsJson: contacts.customFieldsJson }).from(contacts).where(eq(contacts.id, item.contactId)).limit(1);
            await tx
              .update(contacts)
              .set({
                status: 'DNC',
                dndSms: true,
                customFieldsJson: { ...(c?.customFieldsJson || {}), dndCall: true, dnc: true, dncMarkedAt: new Date().toISOString() },
                updatedAt: new Date(),
              })
              .where(eq(contacts.id, item.contactId));
          }
          if (item.phoneE164) {
            await tx
              .update(dialerQueueItems)
              .set({ status: 'skipped_dnc' })
              .where(and(eq(dialerQueueItems.sessionId, session.id), eq(dialerQueueItems.phoneE164, item.phoneE164), eq(dialerQueueItems.status, 'pending')));
          }
        }

        const stats = { ...(session.statsJson || {}) };
        stats[disp] = Number(stats[disp] || 0) + 1;
        const remaining = await tx
          .select({ id: dialerQueueItems.id })
          .from(dialerQueueItems)
          .where(and(eq(dialerQueueItems.sessionId, session.id), eq(dialerQueueItems.status, 'pending')))
          .limit(1);
        const [updatedSession] = await tx
          .update(dialerSessions)
          .set({
            statsJson: stats,
            currentIndex: session.currentIndex + 1,
            status: remaining.length ? 'active' : 'completed',
            updatedAt: new Date(),
          })
          .where(eq(dialerSessions.id, session.id))
          .returning();
        return { session: updatedSession, itemId: item.id, disposition: disp, dncSuppressed: disp === 'dnc' };
      });

      if (!result) return void res.status(404).json({ error: 'Queue item not found.' });
      await domainEvents.emit({
        type: 'dialer.disposition',
        workspaceId: auth.workspaceId,
        actorUserId: auth.userId,
        entityType: 'dialer_queue_item',
        entityId: result.itemId,
        payload: { sessionId, disposition: disp, dncSuppressed: result.dncSuppressed },
      });
      res.json(result);
    } catch (err) {
      next(err);
    }
  });

  // ==========================================
  // 2. MULTI-INBOX COLD-EMAIL ROTATION & HEALTH MONITOR
  // ==========================================
  router.get('/email/mailboxes', async (req, res, next) => {
    try {
      const auth = req.auth!;
      const rows = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, (tx) =>
        tx.select().from(sendingMailboxes).where(eq(sendingMailboxes.workspaceId, auth.workspaceId)).orderBy(asc(sendingMailboxes.emailAddress))
      );
      const today = new Date().toISOString().slice(0, 10);
      res.json({
        mailboxes: rows.map(({ credentialsEncrypted: _hidden, ...m }) => {
          const cb = evaluateMailboxCircuitBreaker({
            sentTotal: m.sentTotal,
            bouncesCount: m.bouncesCount,
            complaintsCount: m.complaintsCount,
            bounceThresholdPct: m.bouncePauseThresholdPct,
            complaintThresholdPct: m.complaintPauseThresholdPct,
          });
          return {
            ...m,
            sentTodayEffective: m.sentTodayDate === today ? m.sentToday : 0,
            bounceRatePct: cb.bounceRatePct,
            complaintRatePct: cb.complaintRatePct,
            warmupStatusHonest: computeHonestWarmupStatus(m),
            hasCredentials: Boolean(_hidden),
          };
        }),
      });
    } catch (err) {
      next(err);
    }
  });

  router.post('/email/mailboxes', requireRole('owner', 'admin', 'manager'), async (req, res, next) => {
    try {
      const parsed = mailboxCreateSchema.safeParse(req.body);
      if (!parsed.success) return void res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid mailbox.' });
      const auth = req.auth!;
      const domain = parsed.data.emailAddress.split('@')[1].toLowerCase();
      const enc = parsed.data.credentials && Object.keys(parsed.data.credentials).length
        ? encryptSecret(JSON.stringify(parsed.data.credentials), getEnv().ENCRYPTION_MASTER_KEY)
        : null;
      const [row] = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, (tx) =>
        tx.insert(sendingMailboxes).values({
          workspaceId: auth.workspaceId,
          emailAddress: parsed.data.emailAddress,
          displayName: parsed.data.displayName,
          domain,
          dkimSelector: parsed.data.dkimSelector,
          provider: parsed.data.provider,
          smtpHost: parsed.data.smtpHost,
          smtpPort: parsed.data.smtpPort,
          imapHost: parsed.data.imapHost,
          imapPort: parsed.data.imapPort,
          credentialsEncrypted: enc,
          dailyCap: parsed.data.dailyCap,
          bouncePauseThresholdPct: String(parsed.data.bouncePauseThresholdPct),
          complaintPauseThresholdPct: String(parsed.data.complaintPauseThresholdPct),
          status: 'needs_dns',
          warmupStatus: parsed.data.startWarmup ? 'in_progress' : 'not_started',
          warmupStartedAt: parsed.data.startWarmup ? new Date() : null,
        }).returning()
      );
      const { credentialsEncrypted: _hidden, ...safe } = row;
      res.status(201).json({ mailbox: safe });
    } catch (err) {
      next(err);
    }
  });

  router.post('/email/mailboxes/:id/check-dns', requireRole('owner', 'admin', 'manager'), async (req, res, next) => {
    try {
      const id = parseUuid(req.params.id);
      if (!id) return void res.status(400).json({ error: 'Invalid mailbox id.' });
      const auth = req.auth!;
      const [mb] = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, (tx) =>
        tx.select().from(sendingMailboxes).where(and(eq(sendingMailboxes.id, id), eq(sendingMailboxes.workspaceId, auth.workspaceId))).limit(1)
      );
      if (!mb) return void res.status(404).json({ error: 'Mailbox not found.' });
      const dnsRes = await checkMailboxDnsRecords(mb.domain, mb.dkimSelector);
      const allPass = dnsRes.spf && dnsRes.dkim && dnsRes.dmarc && dnsRes.mx;
      const nextStatus = mb.status === 'paused_circuit_breaker' ? mb.status : allPass ? 'active' : 'needs_dns';
      const [updated] = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, (tx) =>
        tx
          .update(sendingMailboxes)
          .set({ dnsStatusJson: dnsRes, status: nextStatus, updatedAt: new Date() })
          .where(eq(sendingMailboxes.id, mb.id))
          .returning()
      );
      res.json({ mailbox: { ...updated, credentialsEncrypted: undefined }, dns: dnsRes });
    } catch (err) {
      next(err);
    }
  });

  router.post('/email/mailboxes/:id/record-event', requireRole('owner', 'admin', 'manager'), async (req, res, next) => {
    try {
      const id = parseUuid(req.params.id);
      const evtType = String(req.body?.eventType || '');
      if (!id || !['sent', 'bounce', 'complaint'].includes(evtType)) {
        return void res.status(400).json({ error: 'eventType must be sent, bounce, or complaint.' });
      }
      const auth = req.auth!;
      const today = new Date().toISOString().slice(0, 10);
      const outcome = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, async (tx) => {
        const [mb] = await tx.select().from(sendingMailboxes).where(and(eq(sendingMailboxes.id, id), eq(sendingMailboxes.workspaceId, auth.workspaceId))).limit(1);
        if (!mb) return null;
        const sentToday = (mb.sentTodayDate === today ? mb.sentToday : 0) + (evtType === 'sent' ? 1 : 0);
        const sentTotal = mb.sentTotal + (evtType === 'sent' ? 1 : 0);
        const bouncesCount = mb.bouncesCount + (evtType === 'bounce' ? 1 : 0);
        const complaintsCount = mb.complaintsCount + (evtType === 'complaint' ? 1 : 0);
        const cb = evaluateMailboxCircuitBreaker({
          sentTotal,
          bouncesCount,
          complaintsCount,
          bounceThresholdPct: mb.bouncePauseThresholdPct,
          complaintThresholdPct: mb.complaintPauseThresholdPct,
        });
        const [updated] = await tx
          .update(sendingMailboxes)
          .set({
            sentToday,
            sentTodayDate: today,
            sentTotal,
            bouncesCount,
            complaintsCount,
            status: cb.trip ? 'paused_circuit_breaker' : mb.status,
            pauseReason: cb.trip ? cb.reason : mb.pauseReason,
            lastUsedAt: evtType === 'sent' ? new Date() : mb.lastUsedAt,
            updatedAt: new Date(),
          })
          .where(eq(sendingMailboxes.id, mb.id))
          .returning();
        return { updated, circuitBreaker: cb };
      });
      if (!outcome) return void res.status(404).json({ error: 'Mailbox not found.' });
      if (outcome.circuitBreaker.trip) {
        await domainEvents.emit({
          type: 'mailbox.circuit_breaker_tripped',
          workspaceId: auth.workspaceId,
          actorUserId: auth.userId,
          entityType: 'sending_mailbox',
          entityId: outcome.updated.id,
          payload: { email: outcome.updated.emailAddress, reason: outcome.circuitBreaker.reason },
        });
      }
      res.json({ mailbox: { ...outcome.updated, credentialsEncrypted: undefined }, circuitBreaker: outcome.circuitBreaker });
    } catch (err) {
      next(err);
    }
  });

  router.post('/email/mailboxes/:id/resume', requireRole('owner', 'admin'), async (req, res, next) => {
    try {
      const id = parseUuid(req.params.id);
      if (!id) return void res.status(400).json({ error: 'Invalid mailbox id.' });
      const auth = req.auth!;
      const [updated] = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, (tx) =>
        tx.update(sendingMailboxes).set({ status: 'active', pauseReason: '', updatedAt: new Date() }).where(and(eq(sendingMailboxes.id, id), eq(sendingMailboxes.workspaceId, auth.workspaceId))).returning()
      );
      if (!updated) return void res.status(404).json({ error: 'Mailbox not found.' });
      res.json({ mailbox: { ...updated, credentialsEncrypted: undefined } });
    } catch (err) {
      next(err);
    }
  });

  router.post('/email/mailboxes/next-route', async (req, res, next) => {
    try {
      const auth = req.auth!;
      const rows = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, (tx) =>
        tx.select().from(sendingMailboxes).where(eq(sendingMailboxes.workspaceId, auth.workspaceId))
      );
      const picked = selectNextSendingMailbox(rows);
      res.json({ selected: picked ? { id: picked.id, emailAddress: picked.emailAddress, dailyCap: picked.dailyCap, sentToday: picked.sentToday } : null });
    } catch (err) {
      next(err);
    }
  });

  router.post('/email/mailboxes/reply-pause', requireRole('owner', 'admin', 'manager', 'agent'), async (req, res, next) => {
    try {
      const leadEmail = String(req.body?.leadEmail || '').trim().toLowerCase();
      if (!leadEmail || !leadEmail.includes('@')) return void res.status(400).json({ error: 'Valid leadEmail required.' });
      const auth = req.auth!;
      await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, async (tx) => {
        const rows = await tx.select().from(sendingMailboxes).where(eq(sendingMailboxes.workspaceId, auth.workspaceId));
        for (const mb of rows) {
          const cur = Array.isArray(mb.replyPausedEmailsJson) ? mb.replyPausedEmailsJson : [];
          if (!cur.includes(leadEmail)) {
            await tx.update(sendingMailboxes).set({ replyPausedEmailsJson: [...cur, leadEmail].slice(-500), updatedAt: new Date() }).where(eq(sendingMailboxes.id, mb.id));
          }
        }
      });
      await domainEvents.emit({
        type: 'mailbox.reply_paused',
        workspaceId: auth.workspaceId,
        actorUserId: auth.userId,
        entityType: 'lead_email',
        entityId: leadEmail,
        payload: { leadEmail },
      });
      res.json({ ok: true, pausedLead: leadEmail });
    } catch (err) {
      next(err);
    }
  });

  // ==========================================
  // 3. WATERFALL CONTACT ENRICHMENT & VERIFICATION
  // ==========================================
  router.get('/enrichment/providers', async (req, res, next) => {
    try {
      const auth = req.auth!;
      const rows = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, (tx) =>
        tx.select().from(enrichmentProviders).where(eq(enrichmentProviders.workspaceId, auth.workspaceId)).orderBy(asc(enrichmentProviders.priority))
      );
      res.json({
        providers: rows.map(({ apiKeyEncrypted, ...p }) => ({ ...p, hasApiKey: Boolean(apiKeyEncrypted) })),
      });
    } catch (err) {
      next(err);
    }
  });

  router.post('/enrichment/providers', requireRole('owner', 'admin'), async (req, res, next) => {
    try {
      const parsed = providerUpsertSchema.safeParse(req.body);
      if (!parsed.success) return void res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid provider.' });
      const auth = req.auth!;
      const enc = parsed.data.apiKey ? encryptSecret(parsed.data.apiKey, getEnv().ENCRYPTION_MASTER_KEY) : undefined;
      const [row] = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, async (tx) => {
        const [existing] = await tx
          .select()
          .from(enrichmentProviders)
          .where(and(eq(enrichmentProviders.workspaceId, auth.workspaceId), eq(enrichmentProviders.provider, parsed.data.provider)))
          .limit(1);
        if (existing) {
          return tx
            .update(enrichmentProviders)
            .set({
              enabled: parsed.data.enabled,
              priority: parsed.data.priority,
              dailyLimit: parsed.data.dailyLimit,
              ...(enc !== undefined ? { apiKeyEncrypted: enc } : {}),
              updatedAt: new Date(),
            })
            .where(eq(enrichmentProviders.id, existing.id))
            .returning();
        }
        return tx
          .insert(enrichmentProviders)
          .values({
            workspaceId: auth.workspaceId,
            provider: parsed.data.provider,
            enabled: parsed.data.enabled,
            priority: parsed.data.priority,
            dailyLimit: parsed.data.dailyLimit,
            apiKeyEncrypted: enc ?? null,
          })
          .returning();
      });
      res.json({ provider: { ...row, apiKeyEncrypted: undefined, hasApiKey: Boolean(row.apiKeyEncrypted) } });
    } catch (err) {
      next(err);
    }
  });

  router.post('/enrichment/run', requireRole('owner', 'admin', 'manager', 'agent'), async (req, res, next) => {
    try {
      const targetType = req.body?.targetType === 'contact' ? 'contact' : 'prospect';
      const targetId = parseUuid(req.body?.targetId);
      if (!targetId) return void res.status(400).json({ error: 'Valid targetId UUID required.' });
      const auth = req.auth!;
      const encKey = getEnv().ENCRYPTION_MASTER_KEY;

      const prep = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, async (tx) => {
        const provRows = await tx.select().from(enrichmentProviders).where(eq(enrichmentProviders.workspaceId, auth.workspaceId)).orderBy(asc(enrichmentProviders.priority));
        const target =
          targetType === 'contact'
            ? (await tx.select().from(contacts).where(and(eq(contacts.id, targetId), eq(contacts.workspaceId, auth.workspaceId))).limit(1))[0]
            : (await tx.select().from(prospects).where(and(eq(prospects.id, targetId), eq(prospects.workspaceId, auth.workspaceId))).limit(1))[0];
        return { provRows, target };
      });
      if (!prep.target) return void res.status(404).json({ error: `${targetType} not found.` });

      const pipeline: EnrichmentProviderConfig[] = prep.provRows.length
        ? prep.provRows.map((p) => {
            let apiKey: string | null = null;
            if (p.apiKeyEncrypted) {
              try { apiKey = decryptSecret(p.apiKeyEncrypted, encKey); } catch { apiKey = null; }
            }
            return { provider: p.provider as EnrichmentProviderName, enabled: p.enabled, priority: p.priority, apiKey };
          })
        : [
            { provider: 'website_crawler', enabled: true, priority: 10 },
            { provider: 'dns_mx', enabled: true, priority: 20 },
            { provider: 'apollo', enabled: true, priority: 30 },
            { provider: 'hunter', enabled: true, priority: 40 },
            { provider: 'clearbit', enabled: true, priority: 50 },
          ];

      const tRec = prep.target as Record<string, any>;
      const { result, stepsLog } = await runWaterfallEnrichment(
        {
          email: tRec.email || '',
          website: tRec.website || '',
          domain: tRec.domain || '',
          companyName: tRec.name || tRec.fullName || '',
        },
        pipeline
      );

      // Non-destructive merge respecting manualEditedFields!
      const cf = (tRec.customFieldsJson || tRec.rawJson || {}) as Record<string, any>;
      const manualFields = Array.isArray(cf.manualEditedFields) ? cf.manualEditedFields.map(String) : [];
      const existingData: Record<string, unknown> = {
        email: tRec.email || '',
        website: tRec.website || '',
        domain: tRec.domain || '',
      };
      const enrichedPayload: Record<string, unknown> = {
        email: result.email || '',
        website: result.website || '',
        domain: result.domain || '',
      };
      const merged = mergeEnrichmentNonDestructive(existingData, enrichedPayload, manualFields);

      const job = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, async (tx) => {
        if (targetType === 'contact') {
          await tx
            .update(contacts)
            .set({
              ...(merged.appliedFields.includes('email') ? { email: String(merged.merged.email) } : {}),
              customFieldsJson: {
                ...cf,
                enrichmentSource: result.source || 'none',
                enrichmentConfidence: result.confidence ?? 0,
                emailVerifiedStatus: result.verifiedStatus || 'unknown',
                mxHost: result.mxHost || '',
                enrichedAt: new Date().toISOString(),
              },
              updatedAt: new Date(),
            })
            .where(eq(contacts.id, targetId));
        } else {
          await tx
            .update(prospects)
            .set({
              ...(merged.appliedFields.includes('email') ? { email: String(merged.merged.email) } : {}),
              rawJson: {
                ...cf,
                enrichmentSource: result.source || 'none',
                enrichmentConfidence: result.confidence ?? 0,
                emailVerifiedStatus: result.verifiedStatus || 'unknown',
                mxHost: result.mxHost || '',
                enrichedAt: new Date().toISOString(),
              },
              updatedAt: new Date(),
            })
            .where(eq(prospects.id, targetId));
        }

        const [savedJob] = await tx
          .insert(enrichmentJobs)
          .values({
            workspaceId: auth.workspaceId,
            targetType,
            targetId,
            status: 'completed',
            stepsLogJson: stepsLog,
            resultJson: result as unknown as Record<string, unknown>,
            appliedFieldsJson: merged.appliedFields,
            skippedManualFieldsJson: merged.skippedManualFields,
            completedAt: new Date(),
          })
          .returning();
        return savedJob;
      });

      await domainEvents.emit({
        type: 'enrichment.completed',
        workspaceId: auth.workspaceId,
        actorUserId: auth.userId,
        entityType: targetType,
        entityId: targetId,
        payload: { source: result.source, verifiedStatus: result.verifiedStatus, appliedFields: merged.appliedFields },
      });
      res.json({ job });
    } catch (err) {
      next(err);
    }
  });

  router.get('/enrichment/jobs', async (req, res, next) => {
    try {
      const auth = req.auth!;
      const rows = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, (tx) =>
        tx.select().from(enrichmentJobs).where(eq(enrichmentJobs.workspaceId, auth.workspaceId)).orderBy(desc(enrichmentJobs.createdAt)).limit(50)
      );
      res.json({ jobs: rows });
    } catch (err) {
      next(err);
    }
  });

  return router;
}
