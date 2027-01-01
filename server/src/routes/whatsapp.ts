import { Router, type NextFunction, type Request, type Response } from 'express';
import { and, asc, desc, eq, isNull, sql } from 'drizzle-orm';
import { z } from 'zod';
import { decryptSecret, encryptSecret, generateOpaqueToken } from '../crypto.js';
import { getSystemDb, withTenantDb } from '../db/index.js';
import {
  contacts,
  conversations,
  messages,
  whatsappAccounts,
  whatsappConsentLogs,
  whatsappTemplates,
  workspaceMemberships,
} from '../db/schema.js';
import { getEnv } from '../env.js';
import { domainEvents } from '../events.js';
import { requireAuth, requireRole } from '../middleware/auth.js';
import { normalizePhoneE164 } from '../crm/normalize.js';
import { broadcastInboxMessage, broadcastToWorkspaceAgents } from '../inbox/ws-hub.js';
import {
  classifyWhatsAppKeyword,
  extractInboundWhatsAppEvents,
  getWhatsAppTransport,
  sendCompliantWhatsAppMessage,
  verifyMetaWebhookSignature,
  WhatsAppNotConfiguredError,
  WhatsAppOptOutError,
  WhatsAppWindowClosedError,
} from '../whatsapp/service.js';

const uuidParam = z.string().uuid();
const parseUuid = (v: unknown) => {
  const r = uuidParam.safeParse(v);
  return r.success ? r.data : null;
};

const accountUpsertSchema = z.object({
  displayName: z.string().trim().min(1).max(100).default('WhatsApp Business'),
  phoneNumberId: z.string().trim().min(4).max(100),
  wabaId: z.string().trim().max(100).default(''),
  displayPhoneNumber: z.string().trim().max(40).default(''),
  verifyToken: z.string().trim().max(160).optional(),
  accessToken: z.string().trim().optional(),
  appSecret: z.string().trim().optional(),
});

const sendTemplateSchema = z.object({
  templateName: z.string().trim().min(1).max(160),
  templateLanguage: z.string().trim().min(2).max(20).default('en_US'),
  variables: z.union([z.array(z.string()), z.record(z.unknown())]).optional().default([]),
});

/**
 * Public Meta WhatsApp Business Cloud API Webhook Router.
 * Mounts BEFORE /api auth middleware and expects express.raw() on /api/webhooks/whatsapp!
 */
export function createWhatsAppPublicRouter() {
  const router = Router();

  // 1. Webhook Challenge Verification Handshake (GET)
  router.get('/api/webhooks/whatsapp', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const mode = String(req.query['hub.mode'] || '');
      const token = String(req.query['hub.verify_token'] || '');
      const challenge = String(req.query['hub.challenge'] || '');
      if (mode !== 'subscribe' || !token) {
        res.status(403).send('Forbidden');
        return;
      }

      const envToken = (process.env.WHATSAPP_VERIFY_TOKEN || '').trim();
      if (envToken && token === envToken) {
        res.status(200).type('text/plain').send(challenge);
        return;
      }

      const [acct] = await getSystemDb()
        .select({ id: whatsappAccounts.id })
        .from(whatsappAccounts)
        .where(eq(whatsappAccounts.verifyToken, token))
        .limit(1);

      if (!acct) {
        res.status(403).send('Forbidden');
        return;
      }
      res.status(200).type('text/plain').send(challenge);
    } catch (err) {
      next(err);
    }
  });

  // 2. Inbound Events & Status Receipts (POST with X-Hub-Signature-256 HMAC check!)
  router.post('/api/webhooks/whatsapp', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const rawBuf = Buffer.isBuffer(req.body)
        ? req.body
        : Buffer.from(typeof req.body === 'string' ? req.body : JSON.stringify(req.body || {}), 'utf8');

      let payload: Record<string, any>;
      try {
        payload = JSON.parse(rawBuf.toString('utf8'));
      } catch {
        res.status(400).json({ error: 'Invalid JSON payload.' });
        return;
      }

      const { messages: inboundMsgs, statuses } = extractInboundWhatsAppEvents(payload);
      const firstPhoneId = inboundMsgs[0]?.phoneNumberId || statuses[0]?.phoneNumberId || '';
      if (!firstPhoneId) {
        res.status(200).json({ ok: true, processedMessages: 0, processedStatuses: 0 });
        return;
      }

      const sysDb = getSystemDb();
      const [acct] = await sysDb
        .select()
        .from(whatsappAccounts)
        .where(eq(whatsappAccounts.phoneNumberId, firstPhoneId))
        .limit(1);

      if (!acct) {
        res.status(404).json({ error: 'Unknown WhatsApp phone_number_id.' });
        return;
      }

      const encKey = getEnv().ENCRYPTION_MASTER_KEY;
      const appSecret =
        (acct.appSecretEncrypted ? decryptSecret(acct.appSecretEncrypted, encKey) : '') ||
        (process.env.META_APP_SECRET || '').trim();

      const sigHeader = req.header('x-hub-signature-256') || undefined;
      if (!verifyMetaWebhookSignature(rawBuf, sigHeader, appSecret)) {
        res.status(401).json({ error: 'Invalid X-Hub-Signature-256 webhook signature.' });
        return;
      }

      const [ownerMember] = await sysDb
        .select({ userId: workspaceMemberships.userId })
        .from(workspaceMemberships)
        .where(eq(workspaceMemberships.workspaceId, acct.workspaceId))
        .orderBy(asc(workspaceMemberships.createdAt))
        .limit(1);
      if (!ownerMember) {
        res.status(500).json({ error: 'Workspace owner missing.' });
        return;
      }

      const createdToBroadcast: Array<{ convId: string; msg: typeof messages.$inferSelect; evtPayload: Record<string, unknown> }> = [];
      let statusUpdated = 0;

      await withTenantDb({ userId: ownerMember.userId, workspaceId: acct.workspaceId }, async (tx) => {
        for (const m of inboundMsgs) {
          const phoneE164 = normalizePhoneE164(m.fromPhoneE164) || m.fromPhoneE164;

          let [contact] = await tx
            .select()
            .from(contacts)
            .where(and(eq(contacts.workspaceId, acct.workspaceId), eq(contacts.phoneE164, phoneE164), isNull(contacts.deletedAt)))
            .limit(1);

          if (!contact) {
            const [ins] = await tx
              .insert(contacts)
              .values({
                workspaceId: acct.workspaceId,
                fullName: m.profileName || phoneE164,
                firstName: (m.profileName || '').split(' ')[0] || '',
                phoneRaw: phoneE164,
                phoneE164,
                source: 'WhatsApp',
                status: 'New',
              })
              .returning();
            contact = ins;
          }

          let [conv] = await tx
            .select()
            .from(conversations)
            .where(and(eq(conversations.workspaceId, acct.workspaceId), eq(conversations.contactId, contact.id), eq(conversations.channel, 'whatsapp'), isNull(conversations.deletedAt)))
            .orderBy(desc(conversations.lastMessageAt))
            .limit(1);

          if (!conv) {
            const [nc] = await tx
              .insert(conversations)
              .values({
                workspaceId: acct.workspaceId,
                contactId: contact.id,
                channel: 'whatsapp',
                status: 'open',
                subject: `WhatsApp: ${contact.fullName || phoneE164}`,
                lastMessagePreview: m.body.slice(0, 140),
                lastMessageAt: m.timestamp,
                lastInboundAt: m.timestamp,
                unreadCount: 1,
              })
              .returning();
            conv = nc;
          } else {
            await tx
              .update(conversations)
              .set({
                status: 'open',
                unreadCount: sql`${conversations.unreadCount} + 1`,
                lastMessagePreview: m.body.slice(0, 140),
                lastMessageAt: m.timestamp,
                lastInboundAt: m.timestamp,
                updatedAt: new Date(),
              })
              .where(eq(conversations.id, conv.id));
          }

          // Idempotency: ignore duplicate webhook delivery by providerMsgId
          if (m.providerMsgId) {
            const [dup] = await tx
              .select({ id: messages.id })
              .from(messages)
              .where(and(eq(messages.workspaceId, acct.workspaceId), eq(messages.providerMsgId, m.providerMsgId)))
              .limit(1);
            if (dup) continue;
          }

          const keywordAction = m.waType === 'text' ? classifyWhatsAppKeyword(m.body) : null;
          if (keywordAction === 'opt_out') {
            await tx.update(contacts).set({ dndWhatsapp: true, updatedAt: new Date() }).where(eq(contacts.id, contact.id));
            await tx.insert(whatsappConsentLogs).values({
              workspaceId: acct.workspaceId,
              contactId: contact.id,
              phoneE164,
              action: 'opt_out',
              keyword: m.body.trim().toUpperCase().slice(0, 40),
              source: 'webhook',
              metadataJson: { providerMsgId: m.providerMsgId },
            });
          } else if (keywordAction === 'opt_in') {
            await tx.update(contacts).set({ dndWhatsapp: false, updatedAt: new Date() }).where(eq(contacts.id, contact.id));
            await tx.insert(whatsappConsentLogs).values({
              workspaceId: acct.workspaceId,
              contactId: contact.id,
              phoneE164,
              action: 'opt_in',
              keyword: m.body.trim().toUpperCase().slice(0, 40),
              source: 'webhook',
              metadataJson: { providerMsgId: m.providerMsgId },
            });
          }

          const [msgRow] = await tx
            .insert(messages)
            .values({
              workspaceId: acct.workspaceId,
              conversationId: conv.id,
              contactId: contact.id,
              channel: 'whatsapp',
              direction: 'inbound',
              status: 'delivered',
              body: m.body,
              isInternal: false,
              providerMsgId: m.providerMsgId || null,
              metadataJson: { ...m.metadata, profileName: m.profileName, ...(keywordAction ? { consentAction: keywordAction } : {}) },
              createdAt: m.timestamp,
            })
            .returning();

          createdToBroadcast.push({
            convId: conv.id,
            msg: msgRow,
            evtPayload: {
              conversationId: conv.id,
              contactId: contact.id,
              messageId: msgRow.id,
              channel: 'whatsapp',
              waType: m.waType,
              fromPhoneE164: phoneE164,
              preview: m.body.slice(0, 140),
              consentAction: keywordAction,
            },
          });
        }

        for (const st of statuses) {
          if (!st.providerMsgId) continue;
          const updated = await tx
            .update(messages)
            .set({ status: st.status })
            .where(and(eq(messages.workspaceId, acct.workspaceId), eq(messages.providerMsgId, st.providerMsgId)))
            .returning({ id: messages.id, conversationId: messages.conversationId });
          if (updated.length > 0) {
            statusUpdated += updated.length;
            broadcastToWorkspaceAgents(acct.workspaceId, {
              type: 'message.status',
              conversationId: updated[0].conversationId,
              messageId: updated[0].id,
              providerMsgId: st.providerMsgId,
              status: st.status,
              errorText: st.errorText || null,
            });
          }
        }
      });

      for (const item of createdToBroadcast) {
        broadcastInboxMessage(acct.workspaceId, item.convId, item.msg);
        broadcastToWorkspaceAgents(acct.workspaceId, { type: 'conversation.updated', conversationId: item.convId });
        await domainEvents.emit({
          type: 'whatsapp.received',
          workspaceId: acct.workspaceId,
          actorUserId: ownerMember.userId,
          entityType: 'conversation',
          entityId: item.convId,
          payload: item.evtPayload,
        });
        await domainEvents.emit({
          type: 'message.received',
          workspaceId: acct.workspaceId,
          actorUserId: ownerMember.userId,
          entityType: 'conversation',
          entityId: item.convId,
          payload: item.evtPayload,
        });
      }

      res.status(200).json({ ok: true, processedMessages: createdToBroadcast.length, processedStatuses: statusUpdated });
    } catch (err) {
      next(err);
    }
  });

  return router;
}

/**
 * Admin WhatsApp Management & Template Send Router (mounted under /api with auth + rate limit).
 */
export function createWhatsAppAdminRouter(
  apiRateLimit: (req: Request, res: Response, next: NextFunction) => void | Promise<void>
) {
  const router = Router();
  router.use(apiRateLimit, requireAuth);

  router.get('/whatsapp/accounts', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const auth = req.auth!;
      const rows = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, (tx) =>
        tx.select().from(whatsappAccounts).where(eq(whatsappAccounts.workspaceId, auth.workspaceId)).orderBy(desc(whatsappAccounts.createdAt))
      );
      res.json({
        accounts: rows.map((r) => ({
          id: r.id,
          displayName: r.displayName,
          phoneNumberId: r.phoneNumberId,
          wabaId: r.wabaId,
          displayPhoneNumber: r.displayPhoneNumber,
          verifyToken: r.verifyToken,
          hasAccessToken: Boolean(r.accessTokenEncrypted),
          hasAppSecret: Boolean(r.appSecretEncrypted),
          status: r.status,
          lastSyncedAt: r.lastSyncedAt,
          lastError: r.lastError,
        })),
      });
    } catch (err) {
      next(err);
    }
  });

  router.post('/whatsapp/accounts', requireRole('owner', 'admin', 'manager'), async (req: Request, res: Response, next: NextFunction) => {
    try {
      const parsed = accountUpsertSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid WhatsApp account.' });
        return;
      }
      const d = parsed.data;
      const auth = req.auth!;
      const encKey = getEnv().ENCRYPTION_MASTER_KEY;
      const encAccess = d.accessToken ? encryptSecret(d.accessToken, encKey) : null;
      const encSecret = d.appSecret ? encryptSecret(d.appSecret, encKey) : null;
      const verifyToken = d.verifyToken || generateOpaqueToken(16);

      const [acct] = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, (tx) =>
        tx
          .insert(whatsappAccounts)
          .values({
            workspaceId: auth.workspaceId,
            displayName: d.displayName,
            phoneNumberId: d.phoneNumberId,
            wabaId: d.wabaId,
            displayPhoneNumber: d.displayPhoneNumber,
            verifyToken,
            accessTokenEncrypted: encAccess,
            appSecretEncrypted: encSecret,
            status: encAccess ? 'connected' : 'unconfigured',
            lastError: null,
          })
          .onConflictDoUpdate({
            target: whatsappAccounts.phoneNumberId,
            set: {
              displayName: d.displayName,
              wabaId: d.wabaId,
              displayPhoneNumber: d.displayPhoneNumber,
              ...(d.verifyToken ? { verifyToken: d.verifyToken } : {}),
              ...(encAccess ? { accessTokenEncrypted: encAccess, status: 'connected' } : {}),
              ...(encSecret ? { appSecretEncrypted: encSecret } : {}),
              lastError: null,
              updatedAt: new Date(),
            },
          })
          .returning()
      );
      res.status(201).json({
        account: {
          id: acct.id,
          displayName: acct.displayName,
          phoneNumberId: acct.phoneNumberId,
          wabaId: acct.wabaId,
          displayPhoneNumber: acct.displayPhoneNumber,
          verifyToken: acct.verifyToken,
          hasAccessToken: Boolean(acct.accessTokenEncrypted),
          hasAppSecret: Boolean(acct.appSecretEncrypted),
          status: acct.status,
        },
      });
    } catch (err) {
      next(err);
    }
  });

  router.post('/whatsapp/accounts/:id/sync-templates', requireRole('owner', 'admin', 'manager'), async (req: Request, res: Response) => {
    const auth = req.auth!;
    const id = parseUuid(req.params.id);
    if (!id) { res.status(400).json({ error: 'Invalid account ID.' }); return; }
    try {
      const [acct] = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, (tx) =>
        tx.select().from(whatsappAccounts).where(and(eq(whatsappAccounts.id, id), eq(whatsappAccounts.workspaceId, auth.workspaceId))).limit(1)
      );
      if (!acct) { res.status(404).json({ error: 'WhatsApp account not found.' }); return; }
      if (!acct.wabaId || !acct.accessTokenEncrypted) {
        throw new WhatsAppNotConfiguredError('WABA ID and Meta access token are required to sync templates.');
      }
      const token = decryptSecret(acct.accessTokenEncrypted, getEnv().ENCRYPTION_MASTER_KEY);
      const templates = await getWhatsAppTransport().syncTemplates({ wabaId: acct.wabaId, accessToken: token });
      await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, async (tx) => {
        for (const t of templates) {
          await tx
            .insert(whatsappTemplates)
            .values({
              workspaceId: auth.workspaceId,
              accountId: acct.id,
              metaTemplateId: t.metaTemplateId,
              name: t.name,
              language: t.language,
              category: t.category,
              status: t.status,
              bodyText: t.bodyText,
              componentsJson: t.componentsJson,
              updatedAt: new Date(),
            })
            .onConflictDoUpdate({
              target: [whatsappTemplates.workspaceId, whatsappTemplates.accountId, whatsappTemplates.name, whatsappTemplates.language],
              set: {
                metaTemplateId: t.metaTemplateId,
                category: t.category,
                status: t.status,
                bodyText: t.bodyText,
                componentsJson: t.componentsJson,
                updatedAt: new Date(),
              },
            });
        }
        await tx
          .update(whatsappAccounts)
          .set({ lastSyncedAt: new Date(), lastError: null, status: 'connected', updatedAt: new Date() })
          .where(eq(whatsappAccounts.id, acct.id));
      });
      res.json({ ok: true, syncedCount: templates.length });
    } catch (err) {
      const msg = (err instanceof Error ? err.message : 'Template sync failed.').slice(0, 350);
      await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, (tx) =>
        tx.update(whatsappAccounts).set({ status: 'error', lastError: msg, updatedAt: new Date() }).where(and(eq(whatsappAccounts.id, id), eq(whatsappAccounts.workspaceId, auth.workspaceId)))
      ).catch(() => undefined);
      res.status(400).json({ error: msg });
    }
  });

  router.get('/whatsapp/templates', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const auth = req.auth!;
      const approvedOnly = req.query.approvedOnly === '1' || req.query.approvedOnly === 'true';
      const rows = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, (tx) =>
        tx
          .select()
          .from(whatsappTemplates)
          .where(
            approvedOnly
              ? and(eq(whatsappTemplates.workspaceId, auth.workspaceId), eq(whatsappTemplates.status, 'APPROVED'))
              : eq(whatsappTemplates.workspaceId, auth.workspaceId)
          )
          .orderBy(asc(whatsappTemplates.name))
      );
      res.json({ templates: rows });
    } catch (err) {
      next(err);
    }
  });

  router.get('/whatsapp/consent-logs', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const auth = req.auth!;
      const rows = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, (tx) =>
        tx
          .select()
          .from(whatsappConsentLogs)
          .where(eq(whatsappConsentLogs.workspaceId, auth.workspaceId))
          .orderBy(desc(whatsappConsentLogs.createdAt))
          .limit(50)
      );
      res.json({ logs: rows });
    } catch (err) {
      next(err);
    }
  });

  router.post('/whatsapp/conversations/:id/send-template', requireRole('owner', 'admin', 'manager', 'agent'), async (req: Request, res: Response) => {
    const auth = req.auth!;
    const convId = parseUuid(req.params.id);
    if (!convId) { res.status(400).json({ error: 'Invalid conversation ID.' }); return; }
    const parsed = sendTemplateSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid template send payload.' });
      return;
    }
    try {
      const out = await sendCompliantWhatsAppMessage({
        actorUserId: auth.userId,
        workspaceId: auth.workspaceId,
        conversationId: convId,
        templateName: parsed.data.templateName,
        templateLanguage: parsed.data.templateLanguage,
        templateVariables: parsed.data.variables,
      });
      res.status(201).json({ ok: true, message: out.messageRow, providerMsgId: out.providerMsgId });
    } catch (err) {
      const status =
        err instanceof WhatsAppWindowClosedError
          ? 409
          : err instanceof WhatsAppOptOutError || err instanceof WhatsAppNotConfiguredError
          ? 400
          : 400;
      res.status(status).json({ error: err instanceof Error ? err.message : 'Template send failed.' });
    }
  });

  return router;
}
