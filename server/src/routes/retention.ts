import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Router, type NextFunction, type Request, type Response } from 'express';
import { and, asc, desc, eq, isNull, sql } from 'drizzle-orm';
import { z } from 'zod';
import { generateOpaqueToken } from '../crypto.js';
import { getSystemDb, withTenantDb } from '../db/index.js';
import {
  contacts,
  conversations,
  kbArticles,
  kbCollections,
  kbFeedback,
  messages,
  ticketMessages,
  tickets,
  ticketSlaPolicies,
  webinarChatMessages,
  webinarOffers,
  webinarRegistrations,
  webinars,
  workspaceMemberships,
} from '../db/schema.js';
import { domainEvents } from '../events.js';
import { normalizeEmail, splitFullName } from '../crm/normalize.js';
import { requireAuth, requireRole } from '../middleware/auth.js';
import { slugify } from '../validation.js';
import {
  buildTicketFromConversationPayload,
  buildWebinarIcs,
  computeWebinarReminderSchedule,
  DEFAULT_SLA_MINUTES,
  evaluateTicketSla,
  generateTicketNumber,
  getLiveRoomAdapterStatus,
  indexKbArticleIntoAiKnowledge,
  renderHelpCenterHtml,
  renderWebinarPageHtml,
  searchKbArticles,
  type TicketPriority,
  type WebinarRoomProvider,
} from '../retention/service.js';
import { escapeHtml } from '../sites/renderer.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const FRONTEND_ROOT = path.resolve(__dirname, '../../..');

const uuidParam = z.string().uuid();
const parseUuid = (v: unknown) => {
  const r = uuidParam.safeParse(v);
  return r.success ? r.data : null;
};

async function getWsOwner(workspaceId: string): Promise<string | null> {
  const [m] = await getSystemDb()
    .select({ userId: workspaceMemberships.userId })
    .from(workspaceMemberships)
    .where(eq(workspaceMemberships.workspaceId, workspaceId))
    .orderBy(asc(workspaceMemberships.createdAt))
    .limit(1);
  return m?.userId ?? null;
}

const PUBLIC_CSP = "default-src 'self'; script-src 'self'; style-src 'unsafe-inline'; frame-src https://www.youtube.com https://www.youtube-nocookie.com https://player.vimeo.com; img-src 'self' data: https:; connect-src 'self';";

/**
 * Public routes for Webinars (/w/:slug, /w/:slug/replay, /w/:slug/calendar.ics),
 * Help Center (/help, /help/article/:slug), and Ticket CSAT surveys (/csat/:token).
 */
export function createRetentionPublicRouter() {
  const router = Router();

  router.get('/retention-public.js', (_req, res) => {
    const full = path.join(FRONTEND_ROOT, 'retention-public.js');
    if (!fs.existsSync(full)) return void res.status(404).send('Not Found');
    res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
    res.sendFile(full);
  });

  const renderWebinar = (isReplay: boolean) => async (req: Request, res: Response, next: NextFunction) => {
    try {
      const slug = String(req.params.slug || '');
      const sysDb = getSystemDb();
      const [wb] = await sysDb.select().from(webinars).where(eq(webinars.slug, slug)).limit(1);
      if (!wb) return void res.status(404).type('html').send('<h1>Webinar not found</h1>');
      const [offers, msgs] = await Promise.all([
        sysDb.select().from(webinarOffers).where(eq(webinarOffers.webinarId, wb.id)).orderBy(asc(webinarOffers.showAtSeconds)),
        sysDb.select().from(webinarChatMessages).where(eq(webinarChatMessages.webinarId, wb.id)).orderBy(asc(webinarChatMessages.createdAt)).limit(80),
      ]);
      res.setHeader('Content-Security-Policy', PUBLIC_CSP);
      res.type('html').send(
        renderWebinarPageHtml({
          slug: wb.slug,
          title: wb.title,
          description: wb.description,
          hostName: wb.hostName,
          mode: wb.mode,
          status: wb.status,
          scheduledAtIso: wb.scheduledAt?.toISOString() ?? null,
          timezone: wb.timezone,
          roomProvider: wb.roomProvider as WebinarRoomProvider,
          embedUrl: wb.embedUrl,
          replayUrl: wb.replayUrl,
          isReplay,
          offers,
          messages: msgs,
        })
      );
    } catch (err) {
      next(err);
    }
  };
  router.get('/w/:slug', renderWebinar(false));
  router.get('/w/:slug/replay', renderWebinar(true));

  router.get('/w/:slug/calendar.ics', async (req, res, next) => {
    try {
      const [wb] = await getSystemDb().select().from(webinars).where(eq(webinars.slug, String(req.params.slug || ''))).limit(1);
      if (!wb || !wb.scheduledAt) return void res.status(404).send('No scheduled date for this webinar.');
      const origin = `${req.protocol}://${req.headers.host}`;
      const ics = buildWebinarIcs({
        slug: wb.slug,
        title: wb.title,
        description: wb.description,
        scheduledAtIso: wb.scheduledAt.toISOString(),
        durationMinutes: wb.durationMinutes,
        joinUrl: `${origin}/w/${encodeURIComponent(wb.slug)}`,
      });
      res.setHeader('Content-Type', 'text/calendar; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="${wb.slug}.ics"`);
      res.send(ics);
    } catch (err) {
      next(err);
    }
  });

  router.post('/api/public/webinars/:slug/register', async (req, res, next) => {
    try {
      const email = normalizeEmail(String(req.body?.email || ''));
      const name = String(req.body?.name || '').trim().slice(0, 120);
      const phone = String(req.body?.phone || '').trim().slice(0, 40);
      if (!email) return void res.status(400).json({ error: 'Valid email is required.' });
      const [wb] = await getSystemDb().select().from(webinars).where(eq(webinars.slug, String(req.params.slug || ''))).limit(1);
      if (!wb) return void res.status(404).json({ error: 'Webinar not found.' });
      const ownerId = await getWsOwner(wb.workspaceId);
      if (!ownerId) return void res.status(500).json({ error: 'Workspace unavailable.' });

      const reminders = computeWebinarReminderSchedule(wb.scheduledAt);
      const outcome = await withTenantDb({ userId: ownerId, workspaceId: wb.workspaceId }, async (tx) => {
        const [existing] = await tx
          .select()
          .from(webinarRegistrations)
          .where(and(eq(webinarRegistrations.webinarId, wb.id), eq(webinarRegistrations.email, email)))
          .limit(1);
        if (existing) return { registration: existing, deduplicated: true };

        let contactId: string | null = null;
        const [c] = await tx.select({ id: contacts.id }).from(contacts).where(and(eq(contacts.workspaceId, wb.workspaceId), eq(contacts.email, email), isNull(contacts.deletedAt))).limit(1);
        if (c) {
          contactId = c.id;
        } else {
          const sp = splitFullName(name || email.split('@')[0]);
          const [nc] = await tx.insert(contacts).values({
            workspaceId: wb.workspaceId,
            firstName: sp.firstName,
            lastName: sp.lastName,
            fullName: name || email,
            email,
            phoneRaw: phone,
            source: 'webinar',
          }).returning({ id: contacts.id });
          contactId = nc.id;
        }

        const [reg] = await tx.insert(webinarRegistrations).values({
          workspaceId: wb.workspaceId,
          webinarId: wb.id,
          contactId,
          name,
          email,
          phone,
          status: 'registered',
          remindersJson: reminders,
        }).returning();
        return { registration: reg, deduplicated: false };
      });

      if (!outcome.deduplicated) {
        await domainEvents.emit({
          type: 'webinar.registered',
          workspaceId: wb.workspaceId,
          actorUserId: ownerId,
          entityType: 'webinar',
          entityId: wb.id,
          payload: { webinarSlug: wb.slug, email, name, remindersCount: reminders.length, contactId: outcome.registration.contactId },
        });
      }
      res.status(outcome.deduplicated ? 200 : 201).json({ ...outcome, reminders });
    } catch (err) {
      next(err);
    }
  });

  router.post('/api/public/webinars/:slug/chat', async (req, res, next) => {
    try {
      const senderName = String(req.body?.senderName || 'Attendee').trim().slice(0, 80);
      const body = String(req.body?.body || '').trim().slice(0, 1000);
      const isQuestion = Boolean(req.body?.isQuestion);
      if (!body) return void res.status(400).json({ error: 'Message body required.' });
      const [wb] = await getSystemDb().select().from(webinars).where(eq(webinars.slug, String(req.params.slug || ''))).limit(1);
      if (!wb) return void res.status(404).json({ error: 'Webinar not found.' });
      const ownerId = await getWsOwner(wb.workspaceId);
      if (!ownerId) return void res.status(500).json({ error: 'Workspace unavailable.' });
      const [msg] = await withTenantDb({ userId: ownerId, workspaceId: wb.workspaceId }, (tx) =>
        tx.insert(webinarChatMessages).values({ workspaceId: wb.workspaceId, webinarId: wb.id, senderName, body, isQuestion }).returning()
      );
      res.status(201).json({ message: msg });
    } catch (err) {
      next(err);
    }
  });

  // Public Knowledge Base (/help)
  router.get('/help', async (req, res, next) => {
    try {
      const q = String(req.query.q || '').trim();
      const sysDb = getSystemDb();
      const [cols, arts] = await Promise.all([
        sysDb.select().from(kbCollections).orderBy(asc(kbCollections.position)),
        sysDb.select().from(kbArticles).where(eq(kbArticles.status, 'published')).orderBy(desc(kbArticles.updatedAt)).limit(200),
      ]);
      const filtered = searchKbArticles(arts, q);
      res.setHeader('Content-Security-Policy', PUBLIC_CSP);
      res.type('html').send(renderHelpCenterHtml({ title: 'Help Center', query: q, collections: cols, articles: filtered }));
    } catch (err) {
      next(err);
    }
  });

  router.get('/help/article/:slug', async (req, res, next) => {
    try {
      const slug = String(req.params.slug || '');
      const sysDb = getSystemDb();
      const [art] = await sysDb.select().from(kbArticles).where(and(eq(kbArticles.slug, slug), eq(kbArticles.status, 'published'))).limit(1);
      if (!art) return void res.status(404).type('html').send('<h1>Article not found</h1>');
      await sysDb.update(kbArticles).set({ viewsCount: sql`${kbArticles.viewsCount} + 1` }).where(eq(kbArticles.id, art.id));
      res.setHeader('Content-Security-Policy', PUBLIC_CSP);
      res.type('html').send(renderHelpCenterHtml({ title: 'Help Center', query: '', collections: [], articles: [], activeArticle: art }));
    } catch (err) {
      next(err);
    }
  });

  router.get('/api/public/help/search', async (req, res, next) => {
    try {
      const q = String(req.query.q || '').trim();
      const arts = await getSystemDb().select().from(kbArticles).where(eq(kbArticles.status, 'published')).limit(200);
      res.json({ articles: searchKbArticles(arts, q) });
    } catch (err) {
      next(err);
    }
  });

  router.post('/api/public/help/:articleId/feedback', async (req, res, next) => {
    try {
      const articleId = parseUuid(req.params.articleId);
      if (!articleId) return void res.status(400).json({ error: 'Invalid article id.' });
      const helpful = Boolean(req.body?.helpful);
      const [art] = await getSystemDb().select().from(kbArticles).where(eq(kbArticles.id, articleId)).limit(1);
      if (!art) return void res.status(404).json({ error: 'Article not found.' });
      const ownerId = await getWsOwner(art.workspaceId);
      if (!ownerId) return void res.status(500).json({ error: 'Workspace unavailable.' });
      await withTenantDb({ userId: ownerId, workspaceId: art.workspaceId }, async (tx) => {
        await tx.insert(kbFeedback).values({ workspaceId: art.workspaceId, articleId, helpful, comment: String(req.body?.comment || '').slice(0, 500) });
        await tx.update(kbArticles).set(helpful ? { helpfulYes: sql`${kbArticles.helpfulYes} + 1` } : { helpfulNo: sql`${kbArticles.helpfulNo} + 1` }).where(eq(kbArticles.id, articleId));
      });
      res.json({ ok: true });
    } catch (err) {
      next(err);
    }
  });

  // CSAT survey route on ticket close
  router.get('/csat/:token', async (req, res, next) => {
    try {
      const token = String(req.params.token || '');
      const [t] = await getSystemDb().select().from(tickets).where(eq(tickets.csatToken, token)).limit(1);
      if (!t) return void res.status(404).type('html').send('<h1>Survey link not found or expired</h1>');
      res.setHeader('Content-Security-Policy', PUBLIC_CSP);
      res.type('html').send(`<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8"/><title>Rate Support</title><style>body{background:#F4F3F0;font-family:Inter,system-ui,sans-serif;padding:40px 16px;}.card{max-width:460px;margin:0 auto;background:#fff;border:1px solid #E6E3DC;border-radius:14px;padding:24px;}</style></head><body><div class="card"><h2>How did we do on ${escapeHtml(t.ticketNumber)}?</h2><p>${t.csatScore ? `Thanks! You rated this ${t.csatScore}/5.` : `Submit a rating (1-5) via POST /api/public/tickets/csat/${escapeHtml(token)}`}</p></div></body></html>`);
    } catch (err) {
      next(err);
    }
  });

  router.post('/api/public/tickets/csat/:token', async (req, res, next) => {
    try {
      const score = Math.min(5, Math.max(1, Math.round(Number(req.body?.score || 0))));
      const comment = String(req.body?.comment || '').slice(0, 500);
      const token = String(req.params.token || '');
      const [t] = await getSystemDb().select().from(tickets).where(eq(tickets.csatToken, token)).limit(1);
      if (!t) return void res.status(404).json({ error: 'Invalid CSAT link.' });
      const ownerId = await getWsOwner(t.workspaceId);
      if (!ownerId) return void res.status(500).json({ error: 'Workspace unavailable.' });
      await withTenantDb({ userId: ownerId, workspaceId: t.workspaceId }, (tx) =>
        tx.update(tickets).set({ csatScore: score, csatComment: comment, updatedAt: new Date() }).where(eq(tickets.id, t.id))
      );
      res.json({ ok: true, score });
    } catch (err) {
      next(err);
    }
  });

  return router;
}

/**
 * Authenticated Admin API for Webinars, Helpdesk Tickets & SLA Policies, and Knowledge Base.
 */
export function createRetentionAdminRouter(
  apiRateLimit: (req: Request, res: Response, next: NextFunction) => void | Promise<void>
) {
  const router = Router();
  router.use(apiRateLimit, requireAuth);

  // ---------- 1. WEBINARS ----------
  router.get('/webinars', async (req, res, next) => {
    try {
      const auth = req.auth!;
      const data = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, async (tx) => {
        const [wbRows, regRows, offerRows] = await Promise.all([
          tx.select().from(webinars).where(eq(webinars.workspaceId, auth.workspaceId)).orderBy(desc(webinars.createdAt)),
          tx.select().from(webinarRegistrations).where(eq(webinarRegistrations.workspaceId, auth.workspaceId)).orderBy(desc(webinarRegistrations.createdAt)).limit(100),
          tx.select().from(webinarOffers).where(eq(webinarOffers.workspaceId, auth.workspaceId)),
        ]);
        return {
          webinars: wbRows.map((w) => ({
            ...w,
            roomStatus: getLiveRoomAdapterStatus(w.roomProvider as WebinarRoomProvider, w.embedUrl),
            registrationCount: regRows.filter((r) => r.webinarId === w.id).length,
            offers: offerRows.filter((o) => o.webinarId === w.id),
          })),
          registrations: regRows,
        };
      });
      res.json(data);
    } catch (err) {
      next(err);
    }
  });

  router.post('/webinars', requireRole('owner', 'admin', 'manager'), async (req, res, next) => {
    try {
      const title = String(req.body?.title || '').trim();
      if (!title) return void res.status(400).json({ error: 'Webinar title required.' });
      const auth = req.auth!;
      const slug = `${slugify(title, 'webinar')}-${crypto.randomBytes(2).toString('hex')}`;
      const [row] = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, (tx) =>
        tx.insert(webinars).values({
          workspaceId: auth.workspaceId,
          slug,
          title,
          description: String(req.body?.description || ''),
          mode: req.body?.mode === 'evergreen' ? 'evergreen' : 'live',
          roomProvider: ['livekit', 'daily', 'mux_live', 'embed'].includes(req.body?.roomProvider) ? req.body.roomProvider : 'embed',
          embedUrl: String(req.body?.embedUrl || ''),
          replayUrl: String(req.body?.replayUrl || ''),
          scheduledAt: req.body?.scheduledAt ? new Date(req.body.scheduledAt) : null,
          timezone: String(req.body?.timezone || 'UTC'),
          durationMinutes: Math.max(5, Math.min(600, Number(req.body?.durationMinutes || 60))),
          hostName: String(req.body?.hostName || ''),
          status: ['draft', 'scheduled', 'live', 'ended', 'replay'].includes(req.body?.status) ? req.body.status : 'scheduled',
        }).returning()
      );
      res.status(201).json({ webinar: row });
    } catch (err) {
      next(err);
    }
  });

  router.post('/webinars/:id/offers', requireRole('owner', 'admin', 'manager'), async (req, res, next) => {
    try {
      const webinarId = parseUuid(req.params.id);
      if (!webinarId) return void res.status(400).json({ error: 'Invalid webinar id.' });
      const title = String(req.body?.title || '').trim();
      if (!title) return void res.status(400).json({ error: 'Offer title required.' });
      const auth = req.auth!;
      const [row] = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, (tx) =>
        tx.insert(webinarOffers).values({
          workspaceId: auth.workspaceId,
          webinarId,
          title,
          description: String(req.body?.description || ''),
          ctaLabel: String(req.body?.ctaLabel || 'Claim Offer'),
          ctaUrl: String(req.body?.ctaUrl || '#'),
          showAtSeconds: Math.max(0, Number(req.body?.showAtSeconds || 0)),
          durationSeconds: Math.max(10, Number(req.body?.durationSeconds || 300)),
        }).returning()
      );
      res.status(201).json({ offer: row });
    } catch (err) {
      next(err);
    }
  });

  router.post('/webinars/:id/mark-attendance', requireRole('owner', 'admin', 'manager'), async (req, res, next) => {
    try {
      const webinarId = parseUuid(req.params.id);
      const regId = parseUuid(req.body?.registrationId);
      const status = req.body?.status === 'attended' ? 'attended' : 'missed';
      if (!webinarId || !regId) return void res.status(400).json({ error: 'webinarId and registrationId required.' });
      const auth = req.auth!;
      const [updated] = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, (tx) =>
        tx.update(webinarRegistrations).set({
          status,
          attendedAt: status === 'attended' ? new Date() : null,
        }).where(and(eq(webinarRegistrations.id, regId), eq(webinarRegistrations.webinarId, webinarId), eq(webinarRegistrations.workspaceId, auth.workspaceId))).returning()
      );
      if (!updated) return void res.status(404).json({ error: 'Registration not found.' });
      await domainEvents.emit({
        type: status === 'attended' ? 'webinar.attended' : 'webinar.missed',
        workspaceId: auth.workspaceId,
        actorUserId: auth.userId,
        entityType: 'webinar',
        entityId: webinarId,
        payload: { registrationId: updated.id, email: updated.email, contactId: updated.contactId },
      });
      res.json({ registration: updated });
    } catch (err) {
      next(err);
    }
  });

  // ---------- 2. HELPDESK / TICKETING ----------
  router.get('/tickets', async (req, res, next) => {
    try {
      const auth = req.auth!;
      const data = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, async (tx) => {
        const [rows, policies] = await Promise.all([
          tx.select().from(tickets).where(eq(tickets.workspaceId, auth.workspaceId)).orderBy(desc(tickets.createdAt)).limit(100),
          tx.select().from(ticketSlaPolicies).where(eq(ticketSlaPolicies.workspaceId, auth.workspaceId)),
        ]);
        const policyMap = new Map(policies.map((p) => [p.priority, p]));
        return {
          tickets: rows.map((t) => {
            const p = policyMap.get(t.priority);
            const sla = evaluateTicketSla({
              createdAt: t.createdAt,
              priority: t.priority as TicketPriority,
              firstResponseMinutes: p?.firstResponseMinutes,
              resolutionMinutes: p?.resolutionMinutes,
              firstResponseAt: t.firstResponseAt,
              resolvedAt: t.resolvedAt,
            });
            return { ...t, sla };
          }),
          slaPolicies: policies,
        };
      });
      res.json(data);
    } catch (err) {
      next(err);
    }
  });

  router.post('/tickets', requireRole('owner', 'admin', 'manager', 'agent'), async (req, res, next) => {
    try {
      const subject = String(req.body?.subject || '').trim();
      const priority: TicketPriority = ['low', 'medium', 'high', 'urgent'].includes(req.body?.priority) ? req.body.priority : 'medium';
      if (!subject) return void res.status(400).json({ error: 'Ticket subject required.' });
      const auth = req.auth!;
      const slaMin = DEFAULT_SLA_MINUTES[priority];
      const now = new Date();
      const [created] = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, (tx) =>
        tx.insert(tickets).values({
          workspaceId: auth.workspaceId,
          ticketNumber: generateTicketNumber(),
          subject,
          priority,
          status: 'open',
          assigneeUserId: auth.userId,
          firstResponseDueAt: new Date(now.getTime() + slaMin.firstResponseMinutes * 60_000),
          resolutionDueAt: new Date(now.getTime() + slaMin.resolutionMinutes * 60_000),
          csatToken: generateOpaqueToken(16),
        }).returning()
      );
      await domainEvents.emit({ type: 'ticket.created', workspaceId: auth.workspaceId, actorUserId: auth.userId, entityType: 'ticket', entityId: created.id, payload: { ticketNumber: created.ticketNumber, priority } });
      res.status(201).json({ ticket: created });
    } catch (err) {
      next(err);
    }
  });

  // Turn ANY Inbox conversation into a tracked Helpdesk Ticket!
  router.post('/tickets/from-conversation/:conversationId', requireRole('owner', 'admin', 'manager', 'agent'), async (req, res, next) => {
    try {
      const convId = parseUuid(req.params.conversationId);
      if (!convId) return void res.status(400).json({ error: 'Invalid conversationId.' });
      const priority: TicketPriority = ['low', 'medium', 'high', 'urgent'].includes(req.body?.priority) ? req.body.priority : 'medium';
      const auth = req.auth!;
      const slaMin = DEFAULT_SLA_MINUTES[priority];
      const now = new Date();

      const created = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, async (tx) => {
        const [conv] = await tx.select().from(conversations).where(and(eq(conversations.id, convId), eq(conversations.workspaceId, auth.workspaceId))).limit(1);
        if (!conv) return null;
        const msgs = await tx.select().from(messages).where(eq(messages.conversationId, conv.id)).orderBy(asc(messages.createdAt)).limit(50);
        const mapped = buildTicketFromConversationPayload({
          conversation: { id: conv.id, contactId: conv.contactId, subject: conv.subject, channel: conv.channel },
          messages: msgs,
          priority,
        });
        const [tkt] = await tx.insert(tickets).values({
          workspaceId: auth.workspaceId,
          ticketNumber: generateTicketNumber(),
          conversationId: mapped.conversationId,
          contactId: mapped.contactId,
          subject: mapped.subject,
          priority,
          status: 'open',
          assigneeUserId: auth.userId,
          firstResponseDueAt: new Date(now.getTime() + slaMin.firstResponseMinutes * 60_000),
          resolutionDueAt: new Date(now.getTime() + slaMin.resolutionMinutes * 60_000),
          csatToken: generateOpaqueToken(16),
        }).returning();
        if (mapped.copiedMessages.length > 0) {
          await tx.insert(ticketMessages).values(
            mapped.copiedMessages.map((m) => ({
              workspaceId: auth.workspaceId,
              ticketId: tkt.id,
              senderType: m.senderType,
              senderName: m.senderName,
              body: m.body,
              isInternal: m.isInternal,
            }))
          );
        }
        return { ticket: tkt, copiedCount: mapped.copiedMessages.length };
      });
      if (!created) return void res.status(404).json({ error: 'Conversation not found.' });
      await domainEvents.emit({ type: 'ticket.created', workspaceId: auth.workspaceId, actorUserId: auth.userId, entityType: 'ticket', entityId: created.ticket.id, payload: { fromConversationId: convId, priority } });
      res.status(201).json(created);
    } catch (err) {
      next(err);
    }
  });

  router.patch('/tickets/:id', requireRole('owner', 'admin', 'manager', 'agent'), async (req, res, next) => {
    try {
      const id = parseUuid(req.params.id);
      if (!id) return void res.status(400).json({ error: 'Invalid ticket id.' });
      const auth = req.auth!;
      const nextStatus = ['open', 'pending', 'waiting', 'resolved', 'closed'].includes(req.body?.status) ? String(req.body.status) : undefined;
      const [updated] = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, (tx) =>
        tx.update(tickets).set({
          ...(nextStatus ? { status: nextStatus } : {}),
          ...(nextStatus === 'resolved' ? { resolvedAt: new Date() } : {}),
          ...(nextStatus === 'closed' ? { closedAt: new Date(), resolvedAt: sql`coalesce(${tickets.resolvedAt}, now())` } : {}),
          updatedAt: new Date(),
        }).where(and(eq(tickets.id, id), eq(tickets.workspaceId, auth.workspaceId))).returning()
      );
      if (!updated) return void res.status(404).json({ error: 'Ticket not found.' });
      if (nextStatus === 'resolved' || nextStatus === 'closed') {
        await domainEvents.emit({ type: 'ticket.resolved', workspaceId: auth.workspaceId, actorUserId: auth.userId, entityType: 'ticket', entityId: updated.id, payload: { status: nextStatus, csatUrl: updated.csatToken ? `/csat/${updated.csatToken}` : null } });
      }
      res.json({ ticket: updated, csatUrl: updated.csatToken ? `/csat/${updated.csatToken}` : null });
    } catch (err) {
      next(err);
    }
  });

  router.post('/tickets/:id/messages', requireRole('owner', 'admin', 'manager', 'agent'), async (req, res, next) => {
    try {
      const ticketId = parseUuid(req.params.id);
      const body = String(req.body?.body || '').trim();
      const isInternal = Boolean(req.body?.isInternal);
      if (!ticketId || !body) return void res.status(400).json({ error: 'ticketId and message body required.' });
      const auth = req.auth!;
      const [msg] = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, async (tx) => {
        const [m] = await tx.insert(ticketMessages).values({ workspaceId: auth.workspaceId, ticketId, senderType: 'agent', senderName: 'Agent', body, isInternal }).returning();
        if (!isInternal) {
          await tx.update(tickets).set({ firstResponseAt: sql`coalesce(${tickets.firstResponseAt}, now())`, updatedAt: new Date() }).where(eq(tickets.id, ticketId));
        }
        return [m];
      });
      res.status(201).json({ message: msg });
    } catch (err) {
      next(err);
    }
  });

  // ---------- 3. KNOWLEDGE BASE (with AI Bot Indexing Hook!) ----------
  router.get('/kb/overview', async (req, res, next) => {
    try {
      const auth = req.auth!;
      const data = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, async (tx) => {
        const [cols, arts] = await Promise.all([
          tx.select().from(kbCollections).where(eq(kbCollections.workspaceId, auth.workspaceId)).orderBy(asc(kbCollections.position)),
          tx.select().from(kbArticles).where(eq(kbArticles.workspaceId, auth.workspaceId)).orderBy(desc(kbArticles.updatedAt)),
        ]);
        return { collections: cols, articles: arts };
      });
      res.json(data);
    } catch (err) {
      next(err);
    }
  });

  router.post('/kb/collections', requireRole('owner', 'admin', 'manager'), async (req, res, next) => {
    try {
      const name = String(req.body?.name || '').trim();
      if (!name) return void res.status(400).json({ error: 'Collection name required.' });
      const auth = req.auth!;
      const [row] = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, (tx) =>
        tx.insert(kbCollections).values({
          workspaceId: auth.workspaceId,
          name,
          slug: slugify(name, 'kb'),
          description: String(req.body?.description || ''),
        }).returning()
      );
      res.status(201).json({ collection: row });
    } catch (err) {
      next(err);
    }
  });

  router.post('/kb/articles', requireRole('owner', 'admin', 'manager'), async (req, res, next) => {
    try {
      const title = String(req.body?.title || '').trim();
      const bodyMarkdown = String(req.body?.bodyMarkdown || '').trim();
      const status = req.body?.status === 'published' ? 'published' : 'draft';
      if (!title) return void res.status(400).json({ error: 'Article title required.' });
      const auth = req.auth!;
      const slug = `${slugify(title, 'article')}-${crypto.randomBytes(2).toString('hex')}`;
      const [article] = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, (tx) =>
        tx.insert(kbArticles).values({
          workspaceId: auth.workspaceId,
          collectionId: parseUuid(req.body?.collectionId),
          title,
          slug,
          bodyMarkdown,
          excerpt: String(req.body?.excerpt || bodyMarkdown.slice(0, 140)),
          seoTitle: String(req.body?.seoTitle || title),
          seoDescription: String(req.body?.seoDescription || bodyMarkdown.slice(0, 155)),
          status,
          publishedAt: status === 'published' ? new Date() : null,
        }).returning()
      );

      let aiIndex: { sourceId: string; chunkCount: number } | null = null;
      if (status === 'published' && bodyMarkdown) {
        aiIndex = await indexKbArticleIntoAiKnowledge({
          workspaceId: auth.workspaceId,
          actorUserId: auth.userId,
          articleId: article.id,
          title: article.title,
          slug: article.slug,
          bodyMarkdown: article.bodyMarkdown,
        });
        await domainEvents.emit({
          type: 'kb.article_published',
          workspaceId: auth.workspaceId,
          actorUserId: auth.userId,
          entityType: 'kb_article',
          entityId: article.id,
          payload: { slug: article.slug, aiSourceId: aiIndex.sourceId, chunkCount: aiIndex.chunkCount },
        });
      }
      res.status(201).json({ article, aiIndex });
    } catch (err) {
      next(err);
    }
  });

  return router;
}
