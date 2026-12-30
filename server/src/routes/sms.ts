import { Router, type NextFunction, type Request, type Response } from 'express';
import { and, asc, desc, eq, isNull, sql } from 'drizzle-orm';
import { z } from 'zod';
import { getSystemDb, withTenantDb } from '../db/index.js';
import {
  a2pRegistrations,
  consentRecords,
  contacts,
  conversations,
  messages,
  smsKeywords,
  smsNumbers,
  usageLedger,
  workspaceMemberships,
} from '../db/schema.js';
import { domainEvents } from '../events.js';
import { requireAuth, requireRole } from '../middleware/auth.js';
import { normalizePhoneE164, splitFullName } from '../crm/normalize.js';
import { broadcastInboxMessage, broadcastToWorkspaceAgents } from '../inbox/ws-hub.js';
import { analyzeSmsSegments, classifySmsKeyword } from '../sms/segments.js';
import {
  creditWorkspaceWallet,
  getWalletBalanceMicros,
  InsufficientWalletBalanceError,
  sendCompliantSms,
} from '../sms/service.js';
import { getDevSinkSms, getSmsProviderAdapter, verifyTwilioSignature } from '../sms/twilio.js';

const uuidParam = z.string().uuid();
const parseUuid = (v: unknown) => {
  const r = uuidParam.safeParse(v);
  return r.success ? r.data : null;
};

function escXml(s: string): string {
  return String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function twimlReply(message?: string): string {
  if (!message) return '<?xml version="1.0" encoding="UTF-8"?><Response></Response>';
  return `<?xml version="1.0" encoding="UTF-8"?><Response><Message>${escXml(message)}</Message></Response>`;
}

function getWebhookFullUrl(req: Request): string {
  const base = (process.env.TWILIO_WEBHOOK_BASE_URL || '').replace(/\/$/, '');
  if (base) return `${base}${req.originalUrl}`;
  const proto = String(req.headers['x-forwarded-proto'] || req.protocol || 'http').split(',')[0].trim();
  return `${proto}://${req.headers.host}${req.originalUrl}`;
}

function stringParams(body: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (body && typeof body === 'object') {
    for (const [k, v] of Object.entries(body as Record<string, unknown>)) {
      if (v !== undefined && v !== null) out[k] = String(v);
    }
  }
  return out;
}

const a2pCreateSchema = z.object({
  region: z.enum(['US', 'IN', 'OTHER']).default('US'),
  brandName: z.string().trim().min(1).max(160),
  einOrEntityId: z.string().trim().max(80).default(''),
  campaignUseCase: z.string().trim().max(80).default('CUSTOMER_CARE'),
  sampleMessages: z.array(z.string().trim().min(1).max(500)).max(5).default([]),
  optInDescription: z.string().trim().max(600).default(''),
  optInCtaUrl: z.string().trim().max(400).default(''),
  dltEntityId: z.string().trim().max(120).optional(),
  dltHeaderId: z.string().trim().max(60).optional(),
  dltTemplateId: z.string().trim().max(120).optional(),
  status: z.enum(['draft', 'brand_pending', 'brand_approved', 'campaign_pending', 'approved', 'rejected']).default('draft'),
});

const keywordSchema = z.object({
  keyword: z.string().trim().min(1).max(32).transform((v) => v.toUpperCase()),
  action: z.enum(['opt_out', 'opt_in', 'help', 'auto_reply']).default('auto_reply'),
  replyBody: z.string().trim().min(1).max(480),
});

const consentCreateSchema = z.object({
  contactId: z.string().uuid().optional().nullable(),
  phone: z.string().trim().min(7).max(40),
  channel: z.enum(['sms', 'mms', 'voice']).default('sms'),
  consentStatus: z.enum(['granted', 'revoked']).default('granted'),
  consentSource: z.string().trim().min(1).max(120),
  optInCopy: z.string().trim().min(1).max(1000),
});

const sendSmsSchema = z.object({
  toPhone: z.string().trim().min(7).max(40),
  body: z.string().trim().min(1).max(1600),
  mediaUrls: z.array(z.string().url()).max(5).optional(),
  contactId: z.string().uuid().optional().nullable(),
  bypassQuietHours: z.boolean().optional().default(false),
});

const bulkSmsSchema = z.object({
  recipients: z.array(z.object({ toPhone: z.string().min(7), contactId: z.string().uuid().optional() })).min(1).max(200),
  body: z.string().trim().min(1).max(1600),
  throttleMps: z.coerce.number().min(0.5).max(30).default(5),
  bypassQuietHours: z.boolean().optional().default(false),
});

/**
 * Signed Twilio Inbound SMS/MMS & Delivery Status Webhooks (mounts BEFORE /api auth middleware!).
 */
export function createSmsPublicRouter() {
  const router = Router();

  router.post('/api/webhooks/twilio/inbound', async (req: Request, res: Response) => {
    const authToken = (process.env.TWILIO_AUTH_TOKEN || '').trim();
    const sig = String(req.headers['x-twilio-signature'] || '');
    const params = stringParams(req.body);
    if (!authToken) return void res.status(503).json({ error: 'TWILIO_AUTH_TOKEN is not configured.' });
    if (!verifyTwilioSignature(authToken, getWebhookFullUrl(req), params, sig)) {
      return void res.status(403).send('Invalid X-Twilio-Signature');
    }

    const fromE164 = normalizePhoneE164(params.From || '');
    const toE164 = normalizePhoneE164(params.To || '');
    const body = String(params.Body || '').trim();
    const msgSid = String(params.MessageSid || '');
    const numMedia = Number(params.NumMedia || 0);
    if (!fromE164 || !toE164) return void res.status(400).send('Missing From/To phone.');

    const sysDb = getSystemDb();
    const [numRow] = await sysDb.select().from(smsNumbers).where(and(eq(smsNumbers.phoneE164, toE164), isNull(smsNumbers.deletedAt))).limit(1);
    if (!numRow) return void res.type('text/xml').send(twimlReply());

    const [owner] = await sysDb.select({ userId: workspaceMemberships.userId }).from(workspaceMemberships).where(eq(workspaceMemberships.workspaceId, numRow.workspaceId)).orderBy(asc(workspaceMemberships.createdAt)).limit(1);
    if (!owner) return void res.type('text/xml').send(twimlReply());

    const kw = classifySmsKeyword(body);
    const channel = numMedia > 0 ? 'mms' : 'sms';

    const result = await withTenantDb({ userId: owner.userId, workspaceId: numRow.workspaceId }, async (tx) => {
      let [contact] = await tx.select().from(contacts).where(and(eq(contacts.workspaceId, numRow.workspaceId), eq(contacts.phoneE164, fromE164), isNull(contacts.deletedAt))).limit(1);
      if (!contact) {
        const parts = splitFullName(fromE164);
        [contact] = await tx.insert(contacts).values({
          workspaceId: numRow.workspaceId,
          firstName: parts.firstName,
          lastName: parts.lastName,
          fullName: parts.fullName,
          phoneRaw: fromE164,
          phoneE164: fromE164,
          source: 'Inbound SMS',
          status: 'New',
        }).returning();
      }

      let replyText = '';
      if (kw.action === 'opt_out') {
        await tx.update(contacts).set({ dndSms: true, updatedAt: new Date() }).where(eq(contacts.id, contact.id));
        await tx.insert(consentRecords).values({
          workspaceId: numRow.workspaceId,
          contactId: contact.id,
          phoneE164: fromE164,
          channel: 'sms',
          consentStatus: 'revoked',
          consentSource: `sms_keyword:${kw.keyword}`,
          optInCopy: body,
        });
        replyText = 'You are unsubscribed and will receive no further SMS messages. Reply START to resubscribe.';
      } else if (kw.action === 'opt_in') {
        await tx.update(contacts).set({ dndSms: false, updatedAt: new Date() }).where(eq(contacts.id, contact.id));
        await tx.insert(consentRecords).values({
          workspaceId: numRow.workspaceId,
          contactId: contact.id,
          phoneE164: fromE164,
          channel: 'sms',
          consentStatus: 'granted',
          consentSource: `sms_keyword:${kw.keyword}`,
          optInCopy: body,
        });
        replyText = 'You are resubscribed to SMS updates. Reply STOP to opt out anytime.';
      } else if (kw.action === 'help') {
        replyText = 'LeadPulse SMS support: Reply STOP to opt out, START to resubscribe.';
      } else if (kw.keyword) {
        const [custom] = await tx.select().from(smsKeywords).where(and(eq(smsKeywords.workspaceId, numRow.workspaceId), sql`lower(${smsKeywords.keyword}) = lower(${kw.keyword})`)).limit(1);
        if (custom) replyText = custom.replyBody;
      }

      let [conv] = await tx.select().from(conversations).where(and(eq(conversations.workspaceId, numRow.workspaceId), eq(conversations.contactId, contact.id), eq(conversations.channel, 'sms'), isNull(conversations.deletedAt))).limit(1);
      const now = new Date();
      if (!conv) {
        [conv] = await tx.insert(conversations).values({
          workspaceId: numRow.workspaceId,
          contactId: contact.id,
          channel: 'sms',
          status: 'open',
          subject: `SMS — ${contact.fullName || fromE164}`,
          unreadCount: 1,
          lastMessagePreview: body.slice(0, 140),
          lastMessageAt: now,
          lastInboundAt: now,
        }).returning();
      } else {
        [conv] = await tx.update(conversations).set({
          status: 'open',
          unreadCount: sql`${conversations.unreadCount} + 1`,
          lastMessagePreview: body.slice(0, 140),
          lastMessageAt: now,
          lastInboundAt: now,
          updatedAt: now,
        }).where(eq(conversations.id, conv.id)).returning();
      }

      const [msgRow] = await tx.insert(messages).values({
        workspaceId: numRow.workspaceId,
        conversationId: conv.id,
        contactId: contact.id,
        channel,
        direction: 'inbound',
        status: 'delivered',
        body: body || (numMedia > 0 ? `[${numMedia} MMS attachment(s)]` : ''),
        isInternal: false,
        providerMsgId: msgSid || null,
        metadataJson: { from: fromE164, to: toE164, numMedia, keywordAction: kw.action },
      }).returning();

      return { conv, msgRow, replyText, contactId: contact.id };
    });

    broadcastInboxMessage(numRow.workspaceId, result.conv.id, result.msgRow);
    broadcastToWorkspaceAgents(numRow.workspaceId, { type: 'conversation.updated', conversationId: result.conv.id });
    await domainEvents.emit({
      type: 'sms.received',
      workspaceId: numRow.workspaceId,
      actorUserId: owner.userId,
      entityType: 'conversation',
      entityId: result.conv.id,
      payload: { from: fromE164, keywordAction: kw.action },
    });
    if (kw.action === 'opt_out' || kw.action === 'opt_in') {
      await domainEvents.emit({
        type: 'sms.dnd_updated',
        workspaceId: numRow.workspaceId,
        actorUserId: owner.userId,
        entityType: 'contact',
        entityId: result.contactId,
        payload: { dndSms: kw.action === 'opt_out', keyword: kw.keyword },
      });
    }

    res.type('text/xml').send(twimlReply(result.replyText));
  });

  router.post('/api/webhooks/twilio/status', async (req: Request, res: Response) => {
    const authToken = (process.env.TWILIO_AUTH_TOKEN || '').trim();
    const sig = String(req.headers['x-twilio-signature'] || '');
    const params = stringParams(req.body);
    if (!authToken) return void res.status(503).json({ error: 'TWILIO_AUTH_TOKEN is not configured.' });
    if (!verifyTwilioSignature(authToken, getWebhookFullUrl(req), params, sig)) {
      return void res.status(403).send('Invalid X-Twilio-Signature');
    }

    const msgSid = String(params.MessageSid || '');
    const rawStatus = String(params.MessageStatus || '').toLowerCase();
    const mapped =
      rawStatus === 'delivered' ? 'delivered' : rawStatus === 'failed' || rawStatus === 'undelivered' ? 'failed' : rawStatus === 'sent' ? 'sent' : 'queued';

    if (msgSid) {
      const sysDb = getSystemDb();
      const [msg] = await sysDb.select().from(messages).where(eq(messages.providerMsgId, msgSid)).limit(1);
      if (msg) {
        await sysDb.update(messages).set({ status: mapped as any }).where(eq(messages.id, msg.id));
        broadcastToWorkspaceAgents(msg.workspaceId, { type: 'message.status', conversationId: msg.conversationId, messageId: msg.id, status: mapped });
      }
    }
    res.status(204).end();
  });

  return router;
}

/**
 * Authenticated Admin SMS Numbers, A2P 10DLC / TRAI DLT, Keywords, Consents, Wallet & Bulk Drip Router.
 */
export function createSmsAdminRouter(
  apiRateLimit: (req: Request, res: Response, next: NextFunction) => void | Promise<void>
) {
  const router = Router();
  router.use(apiRateLimit, requireAuth);

  router.post('/sms/calculate', (req, res) => {
    const body = String(req.body?.body ?? '');
    const isMms = Boolean(req.body?.isMms);
    res.json(analyzeSmsSegments(body, isMms));
  });

  // ---------- NUMBERS ----------
  router.get('/sms/numbers', async (req, res, next) => {
    try {
      const auth = req.auth!;
      const rows = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, (tx) =>
        tx.select().from(smsNumbers).where(and(eq(smsNumbers.workspaceId, auth.workspaceId), isNull(smsNumbers.deletedAt))).orderBy(desc(smsNumbers.isDefault), desc(smsNumbers.createdAt))
      );
      res.json({ numbers: rows });
    } catch (err) { next(err); }
  });

  router.get('/sms/numbers/search', async (req, res, next) => {
    try {
      const areaCode = typeof req.query.areaCode === 'string' ? req.query.areaCode : undefined;
      const numberType = req.query.numberType === 'toll_free' ? 'toll_free' : 'local';
      const available = await getSmsProviderAdapter().searchNumbers({ areaCode, numberType });
      res.json({ available });
    } catch (err) { next(err); }
  });

  router.post('/sms/numbers/buy', requireRole('owner', 'admin'), async (req, res, next) => {
    try {
      const phone = normalizePhoneE164(String(req.body?.phoneE164 || ''));
      const numberType = req.body?.numberType === 'toll_free' ? 'toll_free' : 'local';
      if (!phone) return void res.status(400).json({ error: 'Invalid phoneE164.' });
      const adapter = getSmsProviderAdapter();
      const bought = await adapter.buyNumber(phone);
      const auth = req.auth!;
      const [row] = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, async (tx) => {
        const existing = await tx.select({ id: smsNumbers.id }).from(smsNumbers).where(and(eq(smsNumbers.workspaceId, auth.workspaceId), isNull(smsNumbers.deletedAt))).limit(1);
        return tx.insert(smsNumbers).values({
          workspaceId: auth.workspaceId,
          phoneE164: bought.phoneE164,
          numberType,
          friendlyName: String(req.body?.friendlyName || bought.phoneE164),
          provider: adapter.name,
          providerSid: bought.providerSid,
          monthlyCostMicros: numberType === 'toll_free' ? 2_150_000 : 1_150_000,
          isDefault: existing.length === 0,
        }).returning();
      });
      res.status(201).json({ number: row });
    } catch (err) { next(err); }
  });

  // ---------- A2P 10DLC & INDIA TRAI DLT ----------
  router.get('/sms/a2p', async (req, res, next) => {
    try {
      const auth = req.auth!;
      const rows = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, (tx) =>
        tx.select().from(a2pRegistrations).where(eq(a2pRegistrations.workspaceId, auth.workspaceId)).orderBy(desc(a2pRegistrations.createdAt))
      );
      res.json({ registrations: rows });
    } catch (err) { next(err); }
  });

  router.post('/sms/a2p', requireRole('owner', 'admin', 'manager'), async (req, res, next) => {
    try {
      const parsed = a2pCreateSchema.safeParse(req.body);
      if (!parsed.success) return void res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid A2P/DLT registration.' });
      const d = parsed.data;
      const auth = req.auth!;
      const [row] = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, (tx) =>
        tx.insert(a2pRegistrations).values({
          workspaceId: auth.workspaceId,
          region: d.region,
          brandName: d.brandName,
          einOrEntityId: d.einOrEntityId,
          campaignUseCase: d.campaignUseCase,
          sampleMessagesJson: d.sampleMessages,
          optInDescription: d.optInDescription,
          optInCtaUrl: d.optInCtaUrl,
          status: d.status,
          dltEntityId: d.dltEntityId ?? null,
          dltHeaderId: d.dltHeaderId ?? null,
          dltTemplateId: d.dltTemplateId ?? null,
        }).returning()
      );
      res.status(201).json({ registration: row });
    } catch (err) { next(err); }
  });

  // ---------- KEYWORDS ----------
  router.get('/sms/keywords', async (req, res, next) => {
    try {
      const auth = req.auth!;
      const rows = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, (tx) =>
        tx.select().from(smsKeywords).where(eq(smsKeywords.workspaceId, auth.workspaceId)).orderBy(asc(smsKeywords.keyword))
      );
      res.json({ keywords: rows });
    } catch (err) { next(err); }
  });

  router.post('/sms/keywords', requireRole('owner', 'admin', 'manager'), async (req, res, next) => {
    try {
      const parsed = keywordSchema.safeParse(req.body);
      if (!parsed.success) return void res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid keyword.' });
      const auth = req.auth!;
      const [row] = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, (tx) =>
        tx.insert(smsKeywords).values({ workspaceId: auth.workspaceId, ...parsed.data }).returning()
      );
      res.status(201).json({ keyword: row });
    } catch (err) { next(err); }
  });

  router.delete('/sms/keywords/:id', requireRole('owner', 'admin', 'manager'), async (req, res, next) => {
    try {
      const id = parseUuid(req.params.id);
      if (!id) return void res.status(400).json({ error: 'Invalid id.' });
      const auth = req.auth!;
      await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, (tx) =>
        tx.delete(smsKeywords).where(and(eq(smsKeywords.id, id), eq(smsKeywords.workspaceId, auth.workspaceId)))
      );
      res.json({ ok: true });
    } catch (err) { next(err); }
  });

  // ---------- CONSENT PROOF ----------
  router.get('/sms/consents', async (req, res, next) => {
    try {
      const auth = req.auth!;
      const rows = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, (tx) =>
        tx.select().from(consentRecords).where(eq(consentRecords.workspaceId, auth.workspaceId)).orderBy(desc(consentRecords.createdAt)).limit(100)
      );
      res.json({ consents: rows });
    } catch (err) { next(err); }
  });

  router.post('/sms/consents', requireRole('owner', 'admin', 'manager', 'agent'), async (req, res, next) => {
    try {
      const parsed = consentCreateSchema.safeParse(req.body);
      if (!parsed.success) return void res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid consent.' });
      const phoneE164 = normalizePhoneE164(parsed.data.phone);
      if (!phoneE164) return void res.status(400).json({ error: 'Invalid phone number.' });
      const auth = req.auth!;
      const [row] = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, (tx) =>
        tx.insert(consentRecords).values({
          workspaceId: auth.workspaceId,
          contactId: parsed.data.contactId ?? null,
          phoneE164,
          channel: parsed.data.channel,
          consentStatus: parsed.data.consentStatus,
          consentSource: parsed.data.consentSource,
          consentIp: req.ip || null,
          optInCopy: parsed.data.optInCopy,
        }).returning()
      );
      res.status(201).json({ consent: row });
    } catch (err) { next(err); }
  });

  // ---------- PREPAID WALLET (APPEND-ONLY USAGE LEDGER) ----------
  router.get('/sms/wallet', async (req, res, next) => {
    try {
      const auth = req.auth!;
      const balanceMicros = await getWalletBalanceMicros(auth.userId, auth.workspaceId);
      const entries = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, (tx) =>
        tx.select().from(usageLedger).where(eq(usageLedger.workspaceId, auth.workspaceId)).orderBy(desc(usageLedger.createdAt)).limit(50)
      );
      res.json({ balanceMicros, entries });
    } catch (err) { next(err); }
  });

  router.post('/sms/wallet/credit', requireRole('owner', 'admin'), async (req, res, next) => {
    try {
      const dollars = Number(req.body?.dollars || 0);
      if (!Number.isFinite(dollars) || dollars <= 0 || dollars > 10000) {
        return void res.status(400).json({ error: 'Credit dollars must be between 0.01 and 10000.' });
      }
      const auth = req.auth!;
      const entry = await creditWorkspaceWallet({
        actorUserId: auth.userId,
        workspaceId: auth.workspaceId,
        amountMicros: Math.round(dollars * 1_000_000),
        description: `Top-up $${dollars.toFixed(2)}`,
      });
      res.status(201).json({ entry, balanceMicros: entry.balanceAfterMicros });
    } catch (err) { next(err); }
  });

  // ---------- SEND SINGLE & BULK DRIP SMS ----------
  router.post('/sms/send', requireRole('owner', 'admin', 'manager', 'agent'), async (req, res) => {
    try {
      const parsed = sendSmsSchema.safeParse(req.body);
      if (!parsed.success) return void res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid SMS.' });
      const auth = req.auth!;
      const out = await sendCompliantSms({
        actorUserId: auth.userId,
        workspaceId: auth.workspaceId,
        ...parsed.data,
      });
      res.status(201).json(out);
    } catch (err) {
      const code = err instanceof InsufficientWalletBalanceError ? 402 : 400;
      res.status(code).json({ error: err instanceof Error ? err.message : 'SMS send failed.' });
    }
  });

  router.post('/sms/bulk', requireRole('owner', 'admin', 'manager'), async (req, res) => {
    const parsed = bulkSmsSchema.safeParse(req.body);
    if (!parsed.success) return void res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid bulk SMS.' });
    const d = parsed.data;
    const auth = req.auth!;
    const delayMs = Math.max(20, Math.round(1000 / d.throttleMps));
    let sent = 0;
    let skipped = 0;
    let stoppedReason: string | null = null;

    for (let i = 0; i < d.recipients.length; i++) {
      const rec = d.recipients[i];
      try {
        await sendCompliantSms({
          actorUserId: auth.userId,
          workspaceId: auth.workspaceId,
          toPhone: rec.toPhone,
          contactId: rec.contactId,
          body: d.body,
          bypassQuietHours: d.bypassQuietHours,
        });
        sent++;
      } catch (err) {
        if (err instanceof InsufficientWalletBalanceError) {
          stoppedReason = err.message;
          break;
        }
        skipped++;
      }
      if (i < d.recipients.length - 1 && delayMs > 0) {
        await new Promise((r) => setTimeout(r, Math.min(delayMs, 200)));
      }
    }
    res.json({ sent, skipped, stoppedReason });
  });

  router.get('/sms/sink', (_req, res) => {
    res.json({ messages: getDevSinkSms().slice(0, 25) });
  });

  return router;
}
