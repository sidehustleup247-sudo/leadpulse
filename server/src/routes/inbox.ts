import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Router, type NextFunction, type Request, type Response } from 'express';
import { and, asc, desc, eq, ilike, inArray, isNull, ne, or, sql, type SQL } from 'drizzle-orm';
import { z } from 'zod';
import { generateOpaqueToken, sha256Hex } from '../crypto.js';
import { getSystemDb, withTenantDb } from '../db/index.js';
import {
  activities,
  chatWidgets,
  contacts,
  contactTags,
  conversations,
  messages,
  opportunities,
  pipelines,
  pipelineStages,
  snippets,
  tags,
  users,
  workspaceMemberships,
  workspaces,
} from '../db/schema.js';
import { domainEvents } from '../events.js';
import { requireAuth, requireRole } from '../middleware/auth.js';
import { ensureWorkspaceCrmDefaults } from '../crm/bootstrap.js';
import { normalizeEmail, normalizePhoneE164, splitFullName } from '../crm/normalize.js';
import { createRedisRateLimiter } from '../redis.js';
import {
  computeSlaState,
  extractMentions,
  sanitizeWidgetColor,
} from '../inbox/helpers.js';
import { broadcastInboxMessage, broadcastToWorkspaceAgents } from '../inbox/ws-hub.js';
import {
  isWhatsApp24hWindowOpen,
  sendCompliantWhatsAppMessage,
  WhatsAppNotConfiguredError,
  WhatsAppOptOutError,
  WhatsAppWindowClosedError,
} from '../whatsapp/service.js';
import {
  isMeta24hWindowOpen,
  isMetaSocialChannel,
  msgChannelToProvider,
  sendCompliantSocialDm,
  SocialNotConfiguredError,
  SocialPendingApprovalError,
  SocialWindowClosedError,
} from '../social/service.js';
import { InsufficientWalletBalanceError, sendCompliantSms } from '../sms/service.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const FRONTEND_ROOT = path.resolve(__dirname, '../../..');

const uuidParam = z.string().uuid();
const parseUuid = (v: unknown) => {
  const r = uuidParam.safeParse(v);
  return r.success ? r.data : null;
};

const widgetCreateSchema = z.object({
  name: z.string().trim().min(1).max(100).default('Website Chat'),
  brandColor: z.string().trim().regex(/^#[0-9a-fA-F]{3,8}$/).default('#2563eb'),
  greetingTitle: z.string().trim().min(1).max(120).default('Questions? Chat with us!'),
  greetingSubtitle: z.string().trim().max(240).default('We usually reply in under 5 minutes.'),
  offlineModeEnabled: z.boolean().default(true),
  offlinePrompt: z.string().trim().max(240).default('Leave your phone number and we will text you right back.'),
  isOnline: z.boolean().default(true),
  slaMinutes: z.coerce.number().int().min(1).max(1440).default(15),
});

const widgetPatchSchema = widgetCreateSchema.partial();

const snippetSchema = z.object({
  shortcut: z.string().trim().min(1).max(40).regex(/^[a-zA-Z0-9_-]+$/, 'Shortcut may only use letters, numbers, - and _'),
  title: z.string().trim().min(1).max(100),
  body: z.string().trim().min(1).max(2000),
});

const publicSessionSchema = z.object({
  conversationId: z.string().uuid().optional(),
  visitorToken: z.string().trim().max(120).optional(),
  name: z.string().trim().max(140).optional().default(''),
  email: z.string().trim().max(180).optional().default(''),
  phone: z.string().trim().max(60).optional().default(''),
  mode: z.enum(['live', 'offline_phone']).optional().default('live'),
  initialMessage: z.string().trim().max(2000).optional().default(''),
});

const publicMessageSchema = z.object({
  conversationId: z.string().uuid(),
  visitorToken: z.string().trim().min(8).max(120),
  body: z.string().trim().min(1).max(4000),
});

const adminMessageSchema = z.object({
  body: z.string().trim().min(1).max(4000),
  channel: z.enum(['web_chat', 'email', 'sms', 'mms', 'whatsapp', 'instagram_dm', 'facebook_messenger', 'tiktok_dm', 'linkedin_dm', 'call', 'review', 'internal_note']).optional(),
  isInternal: z.boolean().optional().default(false),
  attachments: z
    .array(
      z.object({
        assetId: z.string().uuid(),
        filename: z.string().trim().min(1).max(180),
        mimeType: z.string().trim().min(1).max(120),
        sizeBytes: z.coerce.number().int().min(0).max(25_000_000),
      })
    )
    .max(10)
    .optional()
    .default([]),
});

const convPatchSchema = z.object({
  status: z.enum(['open', 'pending', 'snoozed', 'closed']).optional(),
  isStarred: z.boolean().optional(),
  assignedToUserId: z.string().uuid().nullable().optional(),
  snoozedUntil: z.string().datetime().nullable().optional(),
  markRead: z.boolean().optional(),
});

function escHtml(str: string): string {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function setPublicCors(res: Response) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
}

/**
 * Public Chat Widget Router (mounts BEFORE /api auth middleware!).
 * Zero admin cookies required; visitor access strictly bound to SHA-256 visitorTokenHash.
 */
export function createInboxPublicRouter() {
  const router = Router();
  const chatLimit = createRedisRateLimiter({ keyPrefix: 'public_chat', limit: 60, windowSeconds: 60 });

  router.options('/api/public/chat/*', (_req, res) => {
    setPublicCors(res);
    res.status(204).end();
  });

  // Serve embeddable <script> widget (< 25 KB gzipped) with cross-origin headers
  router.get('/chat-widget.js', (_req, res) => {
    const filePath = path.join(FRONTEND_ROOT, 'chat-widget.js');
    if (!fs.existsSync(filePath)) {
      res.status(404).send('// widget not found');
      return;
    }
    setPublicCors(res);
    res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
    res.setHeader('Cache-Control', 'public, max-age=300');
    res.sendFile(filePath);
  });

  // Standalone host demo page for testing live 2-way chat across two browser tabs
  router.get('/chat-demo/:widgetKey', (req, res) => {
    const wk = escHtml(String(req.params.widgetKey || ''));
    res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self' ws: wss:; img-src 'self' data: https:;");
    res.type('html').send(`<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>LeadPulse Chat Widget Demo</title>
  <style>body{margin:0;font-family:Inter,system-ui,sans-serif;background:#f8fafc;color:#0f172a;padding:48px 24px;text-align:center;}h1{font-size:1.8rem;}p{color:#475569;}</style>
</head>
<body>
  <h1>Visitor Demo Page</h1>
  <p>Click the floating chat bubble in the bottom-right corner to start a live 2-way chat or leave your phone number.</p>
  <script src="/chat-widget.js" data-widget-key="${wk}" data-open="true" defer></script>
</body>
</html>`);
  });

  router.get('/api/public/chat/:widgetKey/config', chatLimit, async (req, res, next) => {
    try {
      setPublicCors(res);
      const sysDb = getSystemDb();
      const [widget] = await sysDb
        .select({
          name: chatWidgets.name,
          brandColor: chatWidgets.brandColor,
          greetingTitle: chatWidgets.greetingTitle,
          greetingSubtitle: chatWidgets.greetingSubtitle,
          offlineModeEnabled: chatWidgets.offlineModeEnabled,
          offlinePrompt: chatWidgets.offlinePrompt,
          isOnline: chatWidgets.isOnline,
        })
        .from(chatWidgets)
        .where(and(eq(chatWidgets.widgetKey, String(req.params.widgetKey || '')), isNull(chatWidgets.deletedAt)))
        .limit(1);
      if (!widget) return void res.status(404).json({ error: 'Chat widget not found.' });
      res.json({ widget });
    } catch (err) {
      next(err);
    }
  });

  // Start or resume a visitor chat session (upserts Contact in CRM + supports offline leave-phone mode!)
  router.post('/api/public/chat/:widgetKey/session', chatLimit, async (req, res, next) => {
    try {
      setPublicCors(res);
      const parsed = publicSessionSchema.safeParse(req.body ?? {});
      if (!parsed.success) return void res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid chat session payload.' });
      const d = parsed.data;
      const sysDb = getSystemDb();

      const [widget] = await sysDb
        .select()
        .from(chatWidgets)
        .where(and(eq(chatWidgets.widgetKey, String(req.params.widgetKey || '')), isNull(chatWidgets.deletedAt)))
        .limit(1);
      if (!widget) return void res.status(404).json({ error: 'Chat widget not found.' });

      // Resume existing verified visitor thread
      if (d.conversationId && d.visitorToken) {
        const [existingConv] = await sysDb
          .select({ id: conversations.id, visitorTokenHash: conversations.visitorTokenHash })
          .from(conversations)
          .where(and(eq(conversations.id, d.conversationId), eq(conversations.widgetId, widget.id), isNull(conversations.deletedAt)))
          .limit(1);
        if (existingConv && existingConv.visitorTokenHash === sha256Hex(d.visitorToken)) {
          return void res.json({ conversationId: existingConv.id, visitorToken: d.visitorToken, resumed: true });
        }
      }

      const [ownerMember] = await sysDb
        .select({ userId: workspaceMemberships.userId })
        .from(workspaceMemberships)
        .where(eq(workspaceMemberships.workspaceId, widget.workspaceId))
        .orderBy(asc(workspaceMemberships.createdAt))
        .limit(1);
      if (!ownerMember) return void res.status(500).json({ error: 'Widget workspace owner missing.' });

      const rawVisitorToken = generateOpaqueToken(24);
      const visitorHash = sha256Hex(rawVisitorToken);
      const emailNorm = d.email ? normalizeEmail(d.email) : '';
      const phoneE164 = d.phone ? normalizePhoneE164(d.phone) : null;
      const displayName = d.name || emailNorm || phoneE164 || 'Website Visitor';
      const now = new Date();
      const slaDueAt = new Date(now.getTime() + widget.slaMinutes * 60_000);

      const created = await withTenantDb({ userId: ownerMember.userId, workspaceId: widget.workspaceId }, async (tx) => {
        await ensureWorkspaceCrmDefaults(tx, widget.workspaceId);

        let contactRow: typeof contacts.$inferSelect | undefined;
        if (emailNorm) {
          [contactRow] = await tx
            .select()
            .from(contacts)
            .where(and(eq(contacts.workspaceId, widget.workspaceId), eq(contacts.email, emailNorm), isNull(contacts.deletedAt)))
            .limit(1);
        }
        if (!contactRow && phoneE164) {
          [contactRow] = await tx
            .select()
            .from(contacts)
            .where(and(eq(contacts.workspaceId, widget.workspaceId), eq(contacts.phoneE164, phoneE164), isNull(contacts.deletedAt)))
            .limit(1);
        }
        if (!contactRow) {
          const parts = splitFullName(displayName);
          [contactRow] = await tx
            .insert(contacts)
            .values({
              workspaceId: widget.workspaceId,
              firstName: parts.firstName,
              lastName: parts.lastName,
              fullName: parts.fullName,
              email: emailNorm || '',
              phoneRaw: d.phone || '',
              phoneE164,
              source: d.mode === 'offline_phone' ? 'Web Chat (SMS Handoff)' : 'Web Chat',
              status: 'New',
              leadScore: phoneE164 ? 65 : 50,
            })
            .returning();
        } else if (phoneE164 && !contactRow.phoneE164) {
          [contactRow] = await tx
            .update(contacts)
            .set({ phoneE164, phoneRaw: d.phone || contactRow.phoneRaw, updatedAt: now })
            .where(eq(contacts.id, contactRow.id))
            .returning();
        }

        const isOffline = d.mode === 'offline_phone';
        const [conv] = await tx
          .insert(conversations)
          .values({
            workspaceId: widget.workspaceId,
            contactId: contactRow.id,
            widgetId: widget.id,
            visitorTokenHash: visitorHash,
            channel: isOffline ? 'sms' : 'web_chat',
            status: 'open',
            subject: isOffline ? `SMS Callback Request — ${displayName}` : `Live Chat — ${displayName}`,
            unreadCount: d.initialMessage || isOffline ? 1 : 0,
            lastMessagePreview: (d.initialMessage || (isOffline ? `Requested SMS callback at ${phoneE164 || d.phone}` : '')).slice(0, 140),
            lastMessageAt: now,
            lastInboundAt: now,
            slaDueAt,
          })
          .returning();

        let initialMsgRow: typeof messages.$inferSelect | null = null;
        const msgBody = d.initialMessage || (isOffline ? `Requested SMS callback at ${phoneE164 || d.phone}` : '');
        if (msgBody) {
          [initialMsgRow] = await tx
            .insert(messages)
            .values({
              workspaceId: widget.workspaceId,
              conversationId: conv.id,
              contactId: contactRow.id,
              channel: isOffline ? 'sms' : 'web_chat',
              direction: 'inbound',
              status: 'delivered',
              body: msgBody,
              isInternal: false,
              metadataJson: isOffline ? { mode: 'offline_phone', phone: phoneE164 || d.phone } : { mode: 'live' },
            })
            .returning();
        }

        await tx.insert(activities).values({
          workspaceId: widget.workspaceId,
          contactId: contactRow.id,
          activityType: isOffline ? 'chat_offline_phone' : 'chat_started',
          summary: isOffline
            ? `Visitor requested SMS callback via chat widget (${phoneE164 || d.phone})`
            : `Visitor started live web chat (${widget.name})`,
          payloadJson: { conversationId: conv.id, widgetKey: widget.widgetKey },
        });

        return { conv, contact: contactRow, initialMsg: initialMsgRow };
      });

      broadcastToWorkspaceAgents(widget.workspaceId, {
        type: 'conversation.updated',
        conversationId: created.conv.id,
      });
      if (created.initialMsg) {
        broadcastInboxMessage(widget.workspaceId, created.conv.id, created.initialMsg);
      }

      res.status(201).json({
        conversationId: created.conv.id,
        visitorToken: rawVisitorToken,
        contactId: created.contact.id,
        initialMessage: created.initialMsg
          ? {
              id: created.initialMsg.id,
              direction: created.initialMsg.direction,
              body: created.initialMsg.body,
              createdAt: created.initialMsg.createdAt,
            }
          : null,
      });
    } catch (err) {
      next(err);
    }
  });

  // Public Visitor Message Fetch (STRICTLY excludes internal notes!)
  router.get('/api/public/chat/:widgetKey/messages', chatLimit, async (req, res, next) => {
    try {
      setPublicCors(res);
      const conversationId = parseUuid(req.query.conversationId);
      const visitorToken = String(req.query.visitorToken || '');
      if (!conversationId || !visitorToken) return void res.status(400).json({ error: 'conversationId and visitorToken required.' });

      const sysDb = getSystemDb();
      const [widget] = await sysDb.select().from(chatWidgets).where(and(eq(chatWidgets.widgetKey, String(req.params.widgetKey || '')), isNull(chatWidgets.deletedAt))).limit(1);
      if (!widget) return void res.status(404).json({ error: 'Widget not found.' });

      const [conv] = await sysDb
        .select({ id: conversations.id, visitorTokenHash: conversations.visitorTokenHash })
        .from(conversations)
        .where(and(eq(conversations.id, conversationId), eq(conversations.widgetId, widget.id), isNull(conversations.deletedAt)))
        .limit(1);
      if (!conv || conv.visitorTokenHash !== sha256Hex(visitorToken)) {
        return void res.status(401).json({ error: 'Invalid visitor session.' });
      }

      const rows = await sysDb
        .select({
          id: messages.id,
          channel: messages.channel,
          direction: messages.direction,
          status: messages.status,
          body: messages.body,
          createdAt: messages.createdAt,
        })
        .from(messages)
        .where(
          and(
            eq(messages.conversationId, conv.id),
            eq(messages.isInternal, false),
            ne(messages.direction, 'internal'),
            ne(messages.channel, 'internal_note')
          )
        )
        .orderBy(asc(messages.createdAt));

      res.json({ messages: rows });
    } catch (err) {
      next(err);
    }
  });

  // Public Visitor Send Message
  router.post('/api/public/chat/:widgetKey/messages', chatLimit, async (req, res, next) => {
    try {
      setPublicCors(res);
      const parsed = publicMessageSchema.safeParse(req.body);
      if (!parsed.success) return void res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid message.' });
      const d = parsed.data;
      const sysDb = getSystemDb();

      const [widget] = await sysDb.select().from(chatWidgets).where(and(eq(chatWidgets.widgetKey, String(req.params.widgetKey || '')), isNull(chatWidgets.deletedAt))).limit(1);
      if (!widget) return void res.status(404).json({ error: 'Widget not found.' });

      const [conv] = await sysDb
        .select()
        .from(conversations)
        .where(and(eq(conversations.id, d.conversationId), eq(conversations.widgetId, widget.id), isNull(conversations.deletedAt)))
        .limit(1);
      if (!conv || conv.visitorTokenHash !== sha256Hex(d.visitorToken)) {
        return void res.status(401).json({ error: 'Invalid visitor session.' });
      }

      const [ownerMember] = await sysDb
        .select({ userId: workspaceMemberships.userId })
        .from(workspaceMemberships)
        .where(eq(workspaceMemberships.workspaceId, widget.workspaceId))
        .orderBy(asc(workspaceMemberships.createdAt))
        .limit(1);
      if (!ownerMember) return void res.status(500).json({ error: 'Workspace owner missing.' });

      const now = new Date();
      const [msgRow] = await withTenantDb({ userId: ownerMember.userId, workspaceId: widget.workspaceId }, async (tx) => {
        const [ins] = await tx
          .insert(messages)
          .values({
            workspaceId: widget.workspaceId,
            conversationId: conv.id,
            contactId: conv.contactId,
            channel: 'web_chat',
            direction: 'inbound',
            status: 'delivered',
            body: d.body,
            isInternal: false,
          })
          .returning();

        await tx
          .update(conversations)
          .set({
            status: 'open',
            unreadCount: sql`${conversations.unreadCount} + 1`,
            lastMessagePreview: d.body.slice(0, 140),
            lastMessageAt: now,
            lastInboundAt: now,
            slaDueAt: conv.firstResponseAt ? null : new Date(now.getTime() + widget.slaMinutes * 60_000),
            updatedAt: now,
          })
          .where(eq(conversations.id, conv.id));
        return [ins];
      });

      broadcastInboxMessage(widget.workspaceId, conv.id, msgRow);
      broadcastToWorkspaceAgents(widget.workspaceId, { type: 'conversation.updated', conversationId: conv.id });

      await domainEvents.emit({
        type: 'message.received',
        workspaceId: widget.workspaceId,
        actorUserId: ownerMember.userId,
        entityType: 'conversation',
        entityId: conv.id,
        payload: { channel: 'web_chat', messageId: msgRow.id },
      });

      res.status(201).json({
        message: {
          id: msgRow.id,
          direction: msgRow.direction,
          body: msgRow.body,
          createdAt: msgRow.createdAt,
        },
      });
    } catch (err) {
      next(err);
    }
  });

  return router;
}

/**
 * Authenticated Admin Unified Conversations Inbox, Snippets & Chat Widgets Router.
 */
export function createInboxAdminRouter(
  apiRateLimit: (req: Request, res: Response, next: NextFunction) => void | Promise<void>
) {
  const router = Router();
  router.use(apiRateLimit, requireAuth);

  // ---------- CHAT WIDGETS ----------
  router.get('/chat-widgets', async (req, res, next) => {
    try {
      const auth = req.auth!;
      const rows = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, async (tx) => {
        const list = await tx.select().from(chatWidgets).where(and(eq(chatWidgets.workspaceId, auth.workspaceId), isNull(chatWidgets.deletedAt))).orderBy(asc(chatWidgets.createdAt));
        if (list.length > 0) return list;
        const [created] = await tx.insert(chatWidgets).values({
          workspaceId: auth.workspaceId,
          widgetKey: `wgt_${generateOpaqueToken(12).replace(/[^a-zA-Z0-9]/g, '').slice(0, 16)}`,
          name: 'Website Chat',
        }).returning();
        return [created];
      });
      res.json({ widgets: rows });
    } catch (err) {
      next(err);
    }
  });

  router.post('/chat-widgets', requireRole('owner', 'admin', 'manager'), async (req, res, next) => {
    try {
      const parsed = widgetCreateSchema.safeParse(req.body);
      if (!parsed.success) return void res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid widget.' });
      const auth = req.auth!;
      const [row] = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, (tx) =>
        tx.insert(chatWidgets).values({
          workspaceId: auth.workspaceId,
          widgetKey: `wgt_${generateOpaqueToken(12).replace(/[^a-zA-Z0-9]/g, '').slice(0, 16)}`,
          ...parsed.data,
          brandColor: sanitizeWidgetColor(parsed.data.brandColor),
        }).returning()
      );
      res.status(201).json({ widget: row });
    } catch (err) {
      next(err);
    }
  });

  router.patch('/chat-widgets/:id', requireRole('owner', 'admin', 'manager'), async (req, res, next) => {
    try {
      const id = parseUuid(req.params.id);
      if (!id) return void res.status(400).json({ error: 'Invalid widget id.' });
      const parsed = widgetPatchSchema.safeParse(req.body);
      if (!parsed.success) return void res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid widget update.' });
      const auth = req.auth!;
      const [row] = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, (tx) =>
        tx.update(chatWidgets).set({
          ...parsed.data,
          ...(parsed.data.brandColor ? { brandColor: sanitizeWidgetColor(parsed.data.brandColor) } : {}),
          updatedAt: new Date(),
        }).where(and(eq(chatWidgets.id, id), eq(chatWidgets.workspaceId, auth.workspaceId))).returning()
      );
      if (!row) return void res.status(404).json({ error: 'Widget not found.' });
      res.json({ widget: row });
    } catch (err) {
      next(err);
    }
  });

  // ---------- SNIPPETS ('/' shortcut) ----------
  router.get('/snippets', async (req, res, next) => {
    try {
      const auth = req.auth!;
      const rows = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, async (tx) => {
        const list = await tx.select().from(snippets).where(and(eq(snippets.workspaceId, auth.workspaceId), isNull(snippets.deletedAt))).orderBy(asc(snippets.shortcut));
        if (list.length > 0) return list;
        return tx.insert(snippets).values([
          { workspaceId: auth.workspaceId, shortcut: 'intro', title: 'Warm Intro', body: 'Hi {{first_name}}! Thanks for reaching out to {{workspace.name}}. How can we help today?', createdByUserId: auth.userId },
          { workspaceId: auth.workspaceId, shortcut: 'call', title: 'Book Quick Call', body: 'Happy to walk you through it, {{first_name}} — what time works best for a 10-minute call?', createdByUserId: auth.userId },
        ]).returning();
      });
      res.json({ snippets: rows });
    } catch (err) {
      next(err);
    }
  });

  router.post('/snippets', requireRole('owner', 'admin', 'manager', 'agent'), async (req, res, next) => {
    try {
      const parsed = snippetSchema.safeParse(req.body);
      if (!parsed.success) return void res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid snippet.' });
      const auth = req.auth!;
      const [row] = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, (tx) =>
        tx.insert(snippets).values({
          workspaceId: auth.workspaceId,
          shortcut: parsed.data.shortcut.toLowerCase(),
          title: parsed.data.title,
          body: parsed.data.body,
          createdByUserId: auth.userId,
        }).returning()
      );
      res.status(201).json({ snippet: row });
    } catch (err) {
      next(err);
    }
  });

  router.delete('/snippets/:id', requireRole('owner', 'admin', 'manager', 'agent'), async (req, res, next) => {
    try {
      const id = parseUuid(req.params.id);
      if (!id) return void res.status(400).json({ error: 'Invalid snippet id.' });
      const auth = req.auth!;
      await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, (tx) =>
        tx.update(snippets).set({ deletedAt: new Date() }).where(and(eq(snippets.id, id), eq(snippets.workspaceId, auth.workspaceId)))
      );
      res.json({ ok: true });
    } catch (err) {
      next(err);
    }
  });

  // ---------- CONVERSATIONS & MESSAGES ----------
  router.get('/inbox/conversations', async (req, res, next) => {
    try {
      const auth = req.auth!;
      const filter = String(req.query.filter || 'all');
      const channel = String(req.query.channel || '').trim();
      const q = String(req.query.q || '').trim();

      const rows = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, async (tx) => {
        const conds: SQL[] = [eq(conversations.workspaceId, auth.workspaceId), isNull(conversations.deletedAt)];
        if (filter === 'unread') conds.push(sql`${conversations.unreadCount} > 0`);
        else if (filter === 'assigned') conds.push(eq(conversations.assignedToUserId, auth.userId));
        else if (filter === 'starred') conds.push(eq(conversations.isStarred, true));
        else if (filter === 'snoozed') conds.push(eq(conversations.status, 'snoozed'));
        if (channel && ['web_chat', 'email', 'sms', 'mms', 'whatsapp', 'instagram_dm', 'facebook_messenger', 'tiktok_dm', 'linkedin_dm', 'call', 'review'].includes(channel)) {
          conds.push(eq(conversations.channel, channel as any));
        }
        if (q) {
          conds.push(or(ilike(conversations.subject, `%${q}%`), ilike(conversations.lastMessagePreview, `%${q}%`))!);
        }

        const convs = await tx
          .select()
          .from(conversations)
          .where(and(...conds))
          .orderBy(desc(conversations.lastMessageAt))
          .limit(100);

        const cRows = await tx
          .select({ id: contacts.id, fullName: contacts.fullName, email: contacts.email, phoneE164: contacts.phoneE164, leadScore: contacts.leadScore })
          .from(contacts)
          .where(and(eq(contacts.workspaceId, auth.workspaceId), isNull(contacts.deletedAt)));
        const cMap = new Map(cRows.map((c) => [c.id, c]));

        return convs.map((cv) => ({
          ...cv,
          contact: cv.contactId ? cMap.get(cv.contactId) || null : null,
          sla: computeSlaState({ slaDueAt: cv.slaDueAt, firstResponseAt: cv.firstResponseAt }),
        }));
      });

      res.json({ conversations: rows });
    } catch (err) {
      next(err);
    }
  });

  router.get('/inbox/conversations/:id', async (req, res, next) => {
    try {
      const id = parseUuid(req.params.id);
      if (!id) return void res.status(400).json({ error: 'Invalid conversation id.' });
      const auth = req.auth!;

      const data = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, async (tx) => {
        const [conv] = await tx
          .select()
          .from(conversations)
          .where(and(eq(conversations.id, id), eq(conversations.workspaceId, auth.workspaceId), isNull(conversations.deletedAt)))
          .limit(1);
        if (!conv) return null;

        const msgRows = await tx
          .select()
          .from(messages)
          .where(and(eq(messages.conversationId, conv.id), eq(messages.workspaceId, auth.workspaceId)))
          .orderBy(asc(messages.createdAt));

        const contact = conv.contactId
          ? (await tx.select().from(contacts).where(eq(contacts.id, conv.contactId)).limit(1))[0] || null
          : null;

        const contactTagRows = contact
          ? await tx
              .select({ id: tags.id, name: tags.name, color: tags.color })
              .from(contactTags)
              .innerJoin(tags, eq(tags.id, contactTags.tagId))
              .where(eq(contactTags.contactId, contact.id))
          : [];

        const opps = contact
          ? await tx.select().from(opportunities).where(and(eq(opportunities.contactId, contact.id), isNull(opportunities.deletedAt))).orderBy(desc(opportunities.updatedAt))
          : [];

        const stages = await tx.select().from(pipelineStages).where(eq(pipelineStages.workspaceId, auth.workspaceId)).orderBy(asc(pipelineStages.position));
        const memberRows = await tx
          .select({ userId: workspaceMemberships.userId, role: workspaceMemberships.role })
          .from(workspaceMemberships)
          .where(eq(workspaceMemberships.workspaceId, auth.workspaceId));

        return {
          conversation: {
            ...conv,
            sla: computeSlaState({ slaDueAt: conv.slaDueAt, firstResponseAt: conv.firstResponseAt }),
            whatsappWindow: isWhatsApp24hWindowOpen(conv.lastInboundAt),
            ...(isMetaSocialChannel(conv.channel) ? { metaWindow: isMeta24hWindowOpen(conv.lastInboundAt) } : {}),
          },
          messages: msgRows,
          contact,
          tags: contactTagRows,
          opportunities: opps,
          pipelineStages: stages,
          memberRows,
        };
      });

      if (!data) return void res.status(404).json({ error: 'Conversation not found.' });
      // Lookup public display names for workspace members only (leadpulse_app intentionally cannot read lp_v2.users directly)
      const memberIds = data.memberRows.map((m) => m.userId);
      const userProfiles = memberIds.length
        ? await getSystemDb()
            .select({ id: users.id, fullName: users.fullName, email: users.email })
            .from(users)
            .where(inArray(users.id, memberIds))
        : [];
      const uMap = new Map(userProfiles.map((u) => [u.id, u]));
      const team = data.memberRows.map((m) => ({
        id: m.userId,
        role: m.role,
        fullName: uMap.get(m.userId)?.fullName || '',
        email: uMap.get(m.userId)?.email || '',
      }));
      const { memberRows: _omit, ...rest } = data;
      res.json({ ...rest, team });
    } catch (err) {
      next(err);
    }
  });

  router.patch('/inbox/conversations/:id', requireRole('owner', 'admin', 'manager', 'agent'), async (req, res, next) => {
    try {
      const id = parseUuid(req.params.id);
      if (!id) return void res.status(400).json({ error: 'Invalid conversation id.' });
      const parsed = convPatchSchema.safeParse(req.body);
      if (!parsed.success) return void res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid update.' });
      const d = parsed.data;
      const updates: Record<string, unknown> = { updatedAt: new Date() };
      if (d.status !== undefined) updates.status = d.status;
      if (d.isStarred !== undefined) updates.isStarred = d.isStarred;
      if (d.assignedToUserId !== undefined) updates.assignedToUserId = d.assignedToUserId;
      if (d.snoozedUntil !== undefined) updates.snoozedUntil = d.snoozedUntil ? new Date(d.snoozedUntil) : null;
      if (d.markRead) updates.unreadCount = 0;

      const auth = req.auth!;
      const [row] = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, (tx) =>
        tx.update(conversations).set(updates).where(and(eq(conversations.id, id), eq(conversations.workspaceId, auth.workspaceId))).returning()
      );
      if (!row) return void res.status(404).json({ error: 'Conversation not found.' });
      broadcastToWorkspaceAgents(auth.workspaceId, { type: 'conversation.updated', conversationId: row.id });
      res.json({ conversation: row });
    } catch (err) {
      next(err);
    }
  });

  router.post('/inbox/conversations/:id/messages', requireRole('owner', 'admin', 'manager', 'agent'), async (req, res, next) => {
    try {
      const id = parseUuid(req.params.id);
      if (!id) return void res.status(400).json({ error: 'Invalid conversation id.' });
      const parsed = adminMessageSchema.safeParse(req.body);
      if (!parsed.success) return void res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid message.' });
      const d = parsed.data;
      const auth = req.auth!;
      const isInternal = Boolean(d.isInternal || d.channel === 'internal_note');
      const mentions = isInternal ? extractMentions(d.body) : [];
      const now = new Date();

      // If sending outbound WhatsApp through the Inbox, enforce 24h window + DND + Meta Cloud API!
      const requestedChannel = isInternal ? 'internal_note' : d.channel;
      if (!isInternal && requestedChannel === 'whatsapp') {
        try {
          const waOut = await sendCompliantWhatsAppMessage({
            actorUserId: auth.userId,
            workspaceId: auth.workspaceId,
            conversationId: id,
            body: d.body,
          });
          await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, (tx) =>
            tx
              .update(conversations)
              .set({ aiPaused: true, aiPausedReason: 'Human agent replied', aiPausedAt: now, updatedAt: now })
              .where(and(eq(conversations.id, id), eq(conversations.workspaceId, auth.workspaceId)))
          );
          broadcastToWorkspaceAgents(auth.workspaceId, { type: 'conversation.updated', conversationId: id });
          return void res.status(201).json({ message: waOut.messageRow, providerMsgId: waOut.providerMsgId, aiPaused: true });
        } catch (err) {
          const status =
            err instanceof WhatsAppWindowClosedError
              ? 409
              : err instanceof WhatsAppOptOutError || err instanceof WhatsAppNotConfiguredError
              ? 400
              : 400;
          return void res.status(status).json({
            error: err instanceof Error ? err.message : 'WhatsApp send blocked.',
            code: err instanceof WhatsAppWindowClosedError ? err.code : err instanceof WhatsAppOptOutError ? err.code : err instanceof WhatsAppNotConfiguredError ? err.code : 'WA_ERROR',
          });
        }
      }

      // If sending outbound Social DM (Instagram / Facebook / TikTok / LinkedIn), enforce 24h window & partner approval honesty!
      const socialProvider = !isInternal && requestedChannel ? msgChannelToProvider(requestedChannel) : null;
      if (socialProvider) {
        try {
          const dmOut = await sendCompliantSocialDm({
            actorUserId: auth.userId,
            workspaceId: auth.workspaceId,
            provider: socialProvider,
            conversationId: id,
            body: d.body,
          });
          await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, (tx) =>
            tx
              .update(conversations)
              .set({ aiPaused: true, aiPausedReason: 'Human agent replied', aiPausedAt: now, updatedAt: now })
              .where(and(eq(conversations.id, id), eq(conversations.workspaceId, auth.workspaceId)))
          );
          broadcastToWorkspaceAgents(auth.workspaceId, { type: 'conversation.updated', conversationId: id });
          return void res.status(201).json({ message: dmOut.messageRow, providerMsgId: dmOut.providerMsgId, aiPaused: true });
        } catch (err) {
          const status =
            err instanceof SocialWindowClosedError
              ? 409
              : err instanceof SocialPendingApprovalError
              ? 503
              : err instanceof SocialNotConfiguredError
              ? 400
              : 400;
          return void res.status(status).json({
            error: err instanceof Error ? err.message : 'Social DM send blocked.',
            code: err instanceof SocialWindowClosedError || err instanceof SocialPendingApprovalError || err instanceof SocialNotConfiguredError ? err.code : 'SOCIAL_DM_ERROR',
          });
        }
      }

      // If sending outbound SMS/MMS through the Inbox, dispatch via compliant SMS service (DND + quiet hours + atomic wallet debit)!
      let smsProviderMsgId: string | null = null;
      if (!isInternal && (requestedChannel === 'sms' || requestedChannel === 'mms')) {
        const [cvMeta] = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, async (tx) => {
          const [cv] = await tx.select({ contactId: conversations.contactId }).from(conversations).where(and(eq(conversations.id, id), eq(conversations.workspaceId, auth.workspaceId))).limit(1);
          if (!cv?.contactId) return [null];
          const [ct] = await tx.select({ phoneE164: contacts.phoneE164 }).from(contacts).where(eq(contacts.id, cv.contactId)).limit(1);
          return [{ contactId: cv.contactId, phoneE164: ct?.phoneE164 || '' }];
        });
        if (!cvMeta?.phoneE164) {
          return void res.status(400).json({ error: 'Linked contact has no E.164 phone number for SMS.' });
        }
        try {
          const smsOut = await sendCompliantSms({
            actorUserId: auth.userId,
            workspaceId: auth.workspaceId,
            toPhone: cvMeta.phoneE164,
            contactId: cvMeta.contactId,
            body: d.body,
          });
          smsProviderMsgId = smsOut.providerMsgId;
        } catch (err) {
          const status = err instanceof InsufficientWalletBalanceError ? 402 : 400;
          return void res.status(status).json({ error: err instanceof Error ? err.message : 'SMS send blocked.' });
        }
      }

      const msgRow = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, async (tx) => {
        const [conv] = await tx
          .select()
          .from(conversations)
          .where(and(eq(conversations.id, id), eq(conversations.workspaceId, auth.workspaceId), isNull(conversations.deletedAt)))
          .limit(1);
        if (!conv) return null;

        const [ins] = await tx
          .insert(messages)
          .values({
            workspaceId: auth.workspaceId,
            conversationId: conv.id,
            contactId: conv.contactId,
            senderUserId: auth.userId,
            channel: isInternal ? 'internal_note' : d.channel || conv.channel,
            direction: isInternal ? 'internal' : 'outbound',
            status: isInternal ? 'sent' : 'delivered',
            body: d.body,
            isInternal,
            mentionsJson: mentions,
            providerMsgId: smsProviderMsgId,
            attachmentsJson: d.attachments,
            metadataJson: { senderName: auth.fullName || auth.email },
          })
          .returning();

        await tx
          .update(conversations)
          .set({
            unreadCount: 0,
            ...(isInternal ? {} : {
              lastMessagePreview: d.body.slice(0, 140),
              lastMessageAt: now,
              firstResponseAt: conv.firstResponseAt || now,
              aiPaused: true,
              aiPausedReason: 'Human agent replied',
              aiPausedAt: now,
            }),
            updatedAt: now,
          })
          .where(eq(conversations.id, conv.id));

        return ins;
      });

      if (!msgRow) return void res.status(404).json({ error: 'Conversation not found.' });

      broadcastInboxMessage(auth.workspaceId, id, msgRow);
      broadcastToWorkspaceAgents(auth.workspaceId, { type: 'conversation.updated', conversationId: id });
      await domainEvents.emit({
        type: 'message.sent',
        workspaceId: auth.workspaceId,
        actorUserId: auth.userId,
        entityType: 'conversation',
        entityId: id,
        payload: { messageId: msgRow.id, isInternal, mentions },
        ipAddress: req.ip,
      });

      res.status(201).json({ message: msgRow });
    } catch (err) {
      next(err);
    }
  });

  // Helper endpoint returning active workspace name for snippet merge preview
  router.get('/inbox/meta', async (req, res, next) => {
    try {
      const auth = req.auth!;
      const [ws] = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, (tx) =>
        tx.select({ name: workspaces.name }).from(workspaces).where(eq(workspaces.id, auth.workspaceId)).limit(1)
      );
      const pls = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, (tx) =>
        tx.select({ id: pipelines.id, name: pipelines.name }).from(pipelines).where(and(eq(pipelines.workspaceId, auth.workspaceId), isNull(pipelines.deletedAt)))
      );
      res.json({ workspaceName: ws?.name || 'LeadPulse', pipelines: pls });
    } catch (err) {
      next(err);
    }
  });

  return router;
}
