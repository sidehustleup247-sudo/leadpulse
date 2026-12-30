import { Router, type NextFunction, type Request, type Response } from 'express';
import { and, asc, desc, eq, isNull, sql } from 'drizzle-orm';
import { z } from 'zod';
import { getSystemDb, withTenantDb } from '../db/index.js';
import {
  campaignRecipients,
  campaigns,
  contacts,
  conversations,
  emailDomains,
  emailTemplates,
  messages,
  savedSegments,
  suppressions,
  workspaceMemberships,
} from '../db/schema.js';
import { getEnv } from '../env.js';
import { domainEvents } from '../events.js';
import { requireAuth, requireRole } from '../middleware/auth.js';
import { normalizeEmail, splitFullName } from '../crm/normalize.js';
import { broadcastInboxMessage, broadcastToWorkspaceAgents } from '../inbox/ws-hub.js';
import {
  buildEmailDnsRecords,
  compileEmailAstToMjmlHtml,
  emailTemplateAstSchema,
  escHtml,
  lintSpamTriggers,
  renderMergeFields,
  type EmailTemplateAst,
} from '../email/compiler.js';
import {
  executeCampaignDispatch,
  signEmailActionToken,
  verifyEmailActionToken,
} from '../email/dispatch.js';
import {
  getDevSinkEmails,
  getEmailProviderAdapter,
  verifyEmailDomainDns,
  verifyEmailWebhookSignature,
} from '../email/providers.js';

const uuidParam = z.string().uuid();
const parseUuid = (v: unknown) => {
  const r = uuidParam.safeParse(v);
  return r.success ? r.data : null;
};

const domainCreateSchema = z.object({
  domain: z.string().trim().min(3).max(200).transform((v) => v.toLowerCase()),
  stream: z.enum(['transactional', 'marketing']).default('marketing'),
  provider: z.enum(['dev_sink', 'resend', 'postmark', 'ses']).default('dev_sink'),
  dkimSelector: z.string().trim().min(1).max(40).default('lp1'),
  warmupEnabled: z.boolean().default(true),
  dailyCap: z.coerce.number().int().min(1).max(500000).default(250),
});

const templateCreateSchema = z.object({
  name: z.string().trim().min(1).max(120),
  subject: z.string().trim().min(1).max(240),
  preheader: z.string().trim().max(240).default(''),
  physicalAddress: z.string().trim().max(300).default(''),
  ast: emailTemplateAstSchema,
});

const campaignCreateSchema = z.object({
  name: z.string().trim().min(1).max(140),
  stream: z.enum(['transactional', 'marketing']).default('marketing'),
  emailDomainId: z.string().uuid(),
  templateId: z.string().uuid().optional().nullable(),
  segmentId: z.string().uuid().optional().nullable(),
  fromName: z.string().trim().max(120).default(''),
  fromEmail: z.string().trim().email().optional().or(z.literal('')),
  replyTo: z.string().trim().email().optional().or(z.literal('')),
  subject: z.string().trim().min(1).max(240),
  preheader: z.string().trim().max(240).default(''),
  physicalAddress: z.string().trim().min(4).max(300),
  sendInRecipientTz: z.boolean().default(false),
  throttlePerMinute: z.coerce.number().int().min(1).max(10000).default(60),
  doubleOptIn: z.boolean().default(false),
  scheduledFor: z.string().datetime().optional().nullable(),
});

const suppressionCreateSchema = z.object({
  email: z.string().trim().email().transform((v) => v.toLowerCase()),
  reason: z.enum(['unsubscribe', 'hard_bounce', 'complaint', 'manual', 'double_opt_in_pending']).default('manual'),
});

async function applyUnsubscribe(tokenStr: string) {
  const payload = verifyEmailActionToken(tokenStr);
  if (!payload || payload.kind !== 'unsub') return null;

  const sysDb = getSystemDb();
  const [owner] = await sysDb
    .select({ userId: workspaceMemberships.userId })
    .from(workspaceMemberships)
    .where(eq(workspaceMemberships.workspaceId, payload.workspaceId))
    .orderBy(asc(workspaceMemberships.createdAt))
    .limit(1);
  if (!owner) return null;

  const email = payload.email.toLowerCase();
  await withTenantDb({ userId: owner.userId, workspaceId: payload.workspaceId }, async (tx) => {
    await tx
      .insert(suppressions)
      .values({
        workspaceId: payload.workspaceId,
        email,
        reason: 'unsubscribe',
        source: 'rfc8058_one_click',
        metadataJson: { campaignId: payload.campaignId ?? null },
      })
      .onConflictDoNothing();

    await tx
      .update(contacts)
      .set({ dndEmail: true, updatedAt: new Date() })
      .where(and(eq(contacts.workspaceId, payload.workspaceId), sql`lower(${contacts.email}) = lower(${email})`));

    if (payload.campaignId) {
      await tx
        .update(campaignRecipients)
        .set({ status: 'unsubscribed', updatedAt: new Date() })
        .where(and(eq(campaignRecipients.campaignId, payload.campaignId), sql`lower(${campaignRecipients.email}) = lower(${email})`));
    }
  });

  await domainEvents.emit({
    type: 'email.unsubscribed',
    workspaceId: payload.workspaceId,
    actorUserId: owner.userId,
    entityType: 'suppression',
    payload: { email, campaignId: payload.campaignId ?? null },
  });
  return { email, workspaceId: payload.workspaceId };
}

/**
 * Public Email Compliance, RFC 8058 One-Click Unsubscribe, Preference Center,
 * Double Opt-In & Signed Provider/Inbound Reply Webhooks (mounts BEFORE /api auth middleware!)
 */
export function createEmailPublicRouter() {
  const router = Router();

  // RFC 8058 One-Click POST Unsubscribe (mail clients hit this directly with List-Unsubscribe-Post!)
  router.post('/api/public/email/unsubscribe/:token', async (req: Request, res: Response) => {
    const out = await applyUnsubscribe(String(req.params.token || ''));
    if (!out) return void res.status(400).json({ error: 'Invalid or expired unsubscribe token.' });
    res.json({ unsubscribed: true, email: out.email });
  });

  // Human browser GET Unsubscribe / Preference Center page
  router.get('/api/public/email/unsubscribe/:token', async (req: Request, res: Response) => {
    const out = await applyUnsubscribe(String(req.params.token || ''));
    if (!out) return void res.status(400).type('html').send('<h1>Invalid or expired unsubscribe link.</h1>');
    res.type('html').send(`<!DOCTYPE html><html><head><meta charset="utf-8"><title>Unsubscribed</title></head>
      <body style="font-family:Inter,system-ui,sans-serif;max-width:520px;margin:64px auto;padding:24px;text-align:center;">
        <h1>You're unsubscribed</h1>
        <p><strong>${escHtml(out.email)}</strong> will no longer receive marketing emails from this workspace.</p>
        <p><a href="/api/public/email/preferences/${encodeURIComponent(String(req.params.token))}">Manage preferences</a></p>
      </body></html>`);
  });

  router.get('/api/public/email/preferences/:token', async (req: Request, res: Response) => {
    const tok = String(req.params.token || '');
    const payload = verifyEmailActionToken(tok);
    if (!payload) return void res.status(400).type('html').send('<h1>Invalid or expired preference link.</h1>');
    const sysDb = getSystemDb();
    const [sup] = await sysDb
      .select()
      .from(suppressions)
      .where(and(eq(suppressions.workspaceId, payload.workspaceId), sql`lower(${suppressions.email}) = lower(${payload.email})`))
      .limit(1);
    const isMuted = Boolean(sup);
    res.type('html').send(`<!DOCTYPE html><html><head><meta charset="utf-8"><title>Email Preferences</title></head>
      <body style="font-family:Inter,system-ui,sans-serif;max-width:520px;margin:64px auto;padding:24px;">
        <h1>Email Preferences</h1>
        <p>Managing preferences for <strong>${escHtml(payload.email)}</strong>.</p>
        <form method="POST" action="/api/public/email/preferences/${encodeURIComponent(tok)}">
          <label style="display:flex;gap:10px;align-items:center;margin:16px 0;">
            <input type="checkbox" name="marketing" value="on" ${isMuted ? '' : 'checked'} />
            Receive marketing emails &amp; newsletters
          </label>
          <button type="submit" style="padding:10px 18px;background:#2563eb;color:#fff;border:0;border-radius:8px;font-weight:700;cursor:pointer;">Save Preferences</button>
        </form>
      </body></html>`);
  });

  router.post('/api/public/email/preferences/:token', async (req: Request, res: Response) => {
    const tok = String(req.params.token || '');
    const payload = verifyEmailActionToken(tok);
    if (!payload) return void res.status(400).send('Invalid or expired token.');
    const optIn = req.body?.marketing === 'on' || req.body?.marketing === true;
    const sysDb = getSystemDb();
    const [owner] = await sysDb.select({ userId: workspaceMemberships.userId }).from(workspaceMemberships).where(eq(workspaceMemberships.workspaceId, payload.workspaceId)).orderBy(asc(workspaceMemberships.createdAt)).limit(1);
    if (!owner) return void res.status(500).send('Workspace missing.');

    await withTenantDb({ userId: owner.userId, workspaceId: payload.workspaceId }, async (tx) => {
      if (optIn) {
        await tx.delete(suppressions).where(and(eq(suppressions.workspaceId, payload.workspaceId), sql`lower(${suppressions.email}) = lower(${payload.email})`));
        await tx.update(contacts).set({ dndEmail: false, updatedAt: new Date() }).where(and(eq(contacts.workspaceId, payload.workspaceId), sql`lower(${contacts.email}) = lower(${payload.email})`));
      } else {
        await tx.insert(suppressions).values({ workspaceId: payload.workspaceId, email: payload.email.toLowerCase(), reason: 'unsubscribe', source: 'preference_center' }).onConflictDoNothing();
        await tx.update(contacts).set({ dndEmail: true, updatedAt: new Date() }).where(and(eq(contacts.workspaceId, payload.workspaceId), sql`lower(${contacts.email}) = lower(${payload.email})`));
      }
    });
    res.type('html').send(`<body style="font-family:Inter,sans-serif;text-align:center;margin-top:64px;"><h2>Preferences updated</h2><p>${optIn ? 'You are subscribed.' : 'You are unsubscribed from marketing emails.'}</p></body>`);
  });

  // Double Opt-In confirmation endpoint
  router.get('/api/public/email/confirm/:token', async (req: Request, res: Response) => {
    const payload = verifyEmailActionToken(String(req.params.token || ''));
    if (!payload || payload.kind !== 'doi') return void res.status(400).send('Invalid or expired confirmation link.');
    const sysDb = getSystemDb();
    const [owner] = await sysDb.select({ userId: workspaceMemberships.userId }).from(workspaceMemberships).where(eq(workspaceMemberships.workspaceId, payload.workspaceId)).orderBy(asc(workspaceMemberships.createdAt)).limit(1);
    if (!owner) return void res.status(500).send('Workspace missing.');
    await withTenantDb({ userId: owner.userId, workspaceId: payload.workspaceId }, async (tx) => {
      await tx.delete(suppressions).where(and(eq(suppressions.workspaceId, payload.workspaceId), sql`lower(${suppressions.email}) = lower(${payload.email})`, eq(suppressions.reason, 'double_opt_in_pending')));
      if (payload.campaignId) {
        await tx.update(campaignRecipients).set({ confirmedAt: new Date(), updatedAt: new Date() }).where(and(eq(campaignRecipients.campaignId, payload.campaignId), sql`lower(${campaignRecipients.email}) = lower(${payload.email})`));
      }
    });
    res.type('html').send('<body style="font-family:Inter,sans-serif;text-align:center;margin-top:64px;"><h2>Subscription confirmed!</h2></body>');
  });

  // Signed Email Provider Delivery / Open / Click / Bounce / Complaint Webhook
  router.post('/api/webhooks/email', async (req: Request, res: Response) => {
    const secret = (process.env.EMAIL_WEBHOOK_SECRET || '').trim();
    const sig = String(req.headers['x-leadpulse-signature'] || '');
    if (!secret) return void res.status(503).json({ error: 'EMAIL_WEBHOOK_SECRET is not configured.' });
    if (!Buffer.isBuffer(req.body)) return void res.status(400).json({ error: 'Expected raw JSON body.' });
    if (!verifyEmailWebhookSignature(req.body, sig, secret)) {
      return void res.status(400).json({ error: 'Invalid webhook HMAC signature.' });
    }

    let event: Record<string, any>;
    try {
      event = JSON.parse(req.body.toString('utf8'));
    } catch {
      return void res.status(400).json({ error: 'Invalid JSON payload.' });
    }

    const type = String(event.type || '').toLowerCase();
    const msgId = String(event.providerMsgId || event.message_id || '');
    const email = normalizeEmail(String(event.email || ''));
    const sysDb = getSystemDb();

    const [rec] = msgId
      ? await sysDb.select().from(campaignRecipients).where(eq(campaignRecipients.providerMsgId, msgId)).limit(1)
      : [];
    const workspaceId = rec?.workspaceId || (typeof event.workspaceId === 'string' && parseUuid(event.workspaceId) ? event.workspaceId : '');
    if (!workspaceId) return void res.json({ received: true, matched: false });

    const [owner] = await sysDb.select({ userId: workspaceMemberships.userId }).from(workspaceMemberships).where(eq(workspaceMemberships.workspaceId, workspaceId)).orderBy(asc(workspaceMemberships.createdAt)).limit(1);
    if (!owner) return void res.json({ received: true, matched: false });

    await withTenantDb({ userId: owner.userId, workspaceId }, async (tx) => {
      const now = new Date();
      if (rec) {
        const patch: Record<string, unknown> = { updatedAt: now };
        if (type === 'delivered') { patch.status = 'delivered'; patch.deliveredAt = now; }
        else if (type === 'opened') { patch.status = 'opened'; patch.openedAt = now; }
        else if (type === 'clicked') { patch.status = 'clicked'; patch.clickedAt = now; }
        else if (type === 'bounced' || type === 'hard_bounce') { patch.status = 'bounced'; patch.bouncedAt = now; }
        else if (type === 'complained' || type === 'spam_complaint') { patch.status = 'complained'; }
        await tx.update(campaignRecipients).set(patch).where(eq(campaignRecipients.id, rec.id));
      }

      // Auto-suppress hard bounces & spam complaints!
      const targetEmail = email || rec?.email || '';
      if (targetEmail && (type === 'bounced' || type === 'hard_bounce' || type === 'complained' || type === 'spam_complaint')) {
        const reason = type.includes('complain') || type.includes('spam') ? 'complaint' : 'hard_bounce';
        await tx.insert(suppressions).values({
          workspaceId,
          email: targetEmail.toLowerCase(),
          reason,
          source: 'provider_webhook',
          metadataJson: { providerMsgId: msgId, type },
        }).onConflictDoNothing();
        await tx.update(contacts).set({ dndEmail: true, updatedAt: now }).where(and(eq(contacts.workspaceId, workspaceId), sql`lower(${contacts.email}) = lower(${targetEmail})`));
      }
    });

    if (type.includes('bounce')) {
      await domainEvents.emit({ type: 'email.bounced', workspaceId, actorUserId: owner.userId, entityType: 'email', payload: { email, msgId } });
    }
    res.json({ received: true, matched: true, type });
  });

  // Signed 2-Way Inbound Email Reply Webhook -> syncs straight into Step 6 Inbox!
  router.post('/api/webhooks/email/inbound', async (req: Request, res: Response) => {
    const secret = (process.env.EMAIL_WEBHOOK_SECRET || '').trim();
    const sig = String(req.headers['x-leadpulse-signature'] || '');
    if (!secret) return void res.status(503).json({ error: 'EMAIL_WEBHOOK_SECRET is not configured.' });
    if (!Buffer.isBuffer(req.body)) return void res.status(400).json({ error: 'Expected raw JSON body.' });
    if (!verifyEmailWebhookSignature(req.body, sig, secret)) {
      return void res.status(400).json({ error: 'Invalid webhook HMAC signature.' });
    }

    const payload = JSON.parse(req.body.toString('utf8')) as {
      workspaceId: string;
      fromEmail: string;
      fromName?: string;
      subject?: string;
      text: string;
      providerMsgId?: string;
    };
    const wsId = parseUuid(payload.workspaceId);
    const fromEmail = normalizeEmail(payload.fromEmail || '');
    if (!wsId || !fromEmail || !payload.text) return void res.status(400).json({ error: 'Missing workspaceId, fromEmail, or text.' });

    const sysDb = getSystemDb();
    const [owner] = await sysDb.select({ userId: workspaceMemberships.userId }).from(workspaceMemberships).where(eq(workspaceMemberships.workspaceId, wsId)).orderBy(asc(workspaceMemberships.createdAt)).limit(1);
    if (!owner) return void res.status(404).json({ error: 'Workspace not found.' });

    const synced = await withTenantDb({ userId: owner.userId, workspaceId: wsId }, async (tx) => {
      let [contact] = await tx.select().from(contacts).where(and(eq(contacts.workspaceId, wsId), sql`lower(${contacts.email}) = lower(${fromEmail})`, isNull(contacts.deletedAt))).limit(1);
      if (!contact) {
        const parts = splitFullName(payload.fromName || fromEmail);
        [contact] = await tx.insert(contacts).values({
          workspaceId: wsId,
          firstName: parts.firstName,
          lastName: parts.lastName,
          fullName: parts.fullName,
          email: fromEmail,
          source: 'Inbound Email',
          status: 'Contacted',
        }).returning();
      }
      let [conv] = await tx.select().from(conversations).where(and(eq(conversations.workspaceId, wsId), eq(conversations.contactId, contact.id), eq(conversations.channel, 'email'), isNull(conversations.deletedAt))).limit(1);
      const now = new Date();
      if (!conv) {
        [conv] = await tx.insert(conversations).values({
          workspaceId: wsId,
          contactId: contact.id,
          channel: 'email',
          status: 'open',
          subject: payload.subject || `Email from ${fromEmail}`,
          unreadCount: 1,
          lastMessagePreview: payload.text.slice(0, 140),
          lastMessageAt: now,
          lastInboundAt: now,
        }).returning();
      } else {
        [conv] = await tx.update(conversations).set({
          status: 'open',
          unreadCount: sql`${conversations.unreadCount} + 1`,
          lastMessagePreview: payload.text.slice(0, 140),
          lastMessageAt: now,
          lastInboundAt: now,
          updatedAt: now,
        }).where(eq(conversations.id, conv.id)).returning();
      }

      const [msg] = await tx.insert(messages).values({
        workspaceId: wsId,
        conversationId: conv.id,
        contactId: contact.id,
        channel: 'email',
        direction: 'inbound',
        status: 'delivered',
        body: payload.text,
        isInternal: false,
        providerMsgId: payload.providerMsgId || null,
        metadataJson: { subject: payload.subject || '', fromEmail },
      }).returning();

      return { conv, msg };
    });

    broadcastInboxMessage(wsId, synced.conv.id, synced.msg);
    broadcastToWorkspaceAgents(wsId, { type: 'conversation.updated', conversationId: synced.conv.id });
    res.status(201).json({ synced: true, conversationId: synced.conv.id, messageId: synced.msg.id });
  });

  return router;
}

/**
 * Authenticated Admin Email Marketing API.
 */
export function createEmailAdminRouter(
  apiRateLimit: (req: Request, res: Response, next: NextFunction) => void | Promise<void>
) {
  const router = Router();
  router.use(apiRateLimit, requireAuth);

  // ---------- EMAIL SENDING DOMAINS ----------
  router.get('/email/domains', async (req, res, next) => {
    try {
      const auth = req.auth!;
      const rows = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, (tx) =>
        tx.select().from(emailDomains).where(and(eq(emailDomains.workspaceId, auth.workspaceId), isNull(emailDomains.deletedAt))).orderBy(desc(emailDomains.createdAt))
      );
      res.json({ domains: rows });
    } catch (err) {
      next(err);
    }
  });

  router.post('/email/domains', requireRole('owner', 'admin', 'manager'), async (req, res, next) => {
    try {
      const parsed = domainCreateSchema.safeParse(req.body);
      if (!parsed.success) return void res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid domain.' });
      const d = parsed.data;
      const dnsRecords = buildEmailDnsRecords({ domain: d.domain, dkimSelector: d.dkimSelector, stream: d.stream, provider: d.provider });
      const auth = req.auth!;
      const [row] = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, (tx) =>
        tx.insert(emailDomains).values({
          workspaceId: auth.workspaceId,
          domain: d.domain,
          stream: d.stream,
          provider: d.provider,
          dkimSelector: d.dkimSelector,
          trackingSubdomain: d.stream === 'marketing' ? `track.${d.domain}` : `mail.${d.domain}`,
          dnsRecordsJson: dnsRecords,
          warmupEnabled: d.warmupEnabled,
          dailyCap: d.dailyCap,
          status: 'pending',
        }).returning()
      );
      res.status(201).json({ domain: row });
    } catch (err) {
      next(err);
    }
  });

  router.post('/email/domains/:id/verify', requireRole('owner', 'admin', 'manager'), async (req, res, next) => {
    try {
      const id = parseUuid(req.params.id);
      if (!id) return void res.status(400).json({ error: 'Invalid domain id.' });
      const auth = req.auth!;
      const [dom] = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, (tx) =>
        tx.select().from(emailDomains).where(and(eq(emailDomains.id, id), eq(emailDomains.workspaceId, auth.workspaceId), isNull(emailDomains.deletedAt))).limit(1)
      );
      if (!dom) return void res.status(404).json({ error: 'Email domain not found.' });

      const check = await verifyEmailDomainDns(dom.domain, dom.dkimSelector);
      const [updated] = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, (tx) =>
        tx.update(emailDomains).set({
          status: check.verified ? 'verified' : 'pending',
          verifiedAt: check.verified ? new Date() : dom.verifiedAt,
          lastError: check.error ?? null,
          updatedAt: new Date(),
        }).where(eq(emailDomains.id, dom.id)).returning()
      );
      if (check.verified) {
        await domainEvents.emit({
          type: 'email.domain_verified',
          workspaceId: auth.workspaceId,
          actorUserId: auth.userId,
          entityType: 'email_domain',
          entityId: dom.id,
          payload: { domain: dom.domain, stream: dom.stream },
          ipAddress: req.ip,
        });
      }
      res.json({ domain: updated, check });
    } catch (err) {
      next(err);
    }
  });

  // ---------- TEMPLATES, COMPILE, SPAM LINT & TEST SEND ----------
  router.get('/email/templates', async (req, res, next) => {
    try {
      const auth = req.auth!;
      const rows = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, (tx) =>
        tx.select().from(emailTemplates).where(and(eq(emailTemplates.workspaceId, auth.workspaceId), isNull(emailTemplates.deletedAt))).orderBy(desc(emailTemplates.updatedAt))
      );
      res.json({ templates: rows });
    } catch (err) {
      next(err);
    }
  });

  router.post('/email/templates/compile', (req, res) => {
    const parsed = z.object({
      subject: z.string().default('Preview'),
      preheader: z.string().default(''),
      physicalAddress: z.string().default(''),
      ast: emailTemplateAstSchema,
    }).safeParse(req.body);
    if (!parsed.success) return void res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid template.' });
    const compiled = compileEmailAstToMjmlHtml(parsed.data.ast, {
      subject: parsed.data.subject,
      preheader: parsed.data.preheader,
      physicalAddress: parsed.data.physicalAddress,
      unsubscribeUrl: `${getEnv().APP_ORIGIN}/api/public/email/unsubscribe/preview`,
      mergeVars: { first_name: 'Ada', full_name: 'Ada Lovelace', 'workspace.name': req.auth?.workspaceName || 'LeadPulse' },
    });
    const warnings = lintSpamTriggers({
      subject: parsed.data.subject,
      text: compiled.text,
      physicalAddress: parsed.data.physicalAddress,
      hasUnsubscribeLink: true,
    });
    res.json({ ...compiled, warnings });
  });

  router.post('/email/templates', requireRole('owner', 'admin', 'manager', 'agent'), async (req, res, next) => {
    try {
      const parsed = templateCreateSchema.safeParse(req.body);
      if (!parsed.success) return void res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid template.' });
      const d = parsed.data;
      const compiled = compileEmailAstToMjmlHtml(d.ast, {
        subject: d.subject,
        preheader: d.preheader,
        physicalAddress: d.physicalAddress,
        unsubscribeUrl: '{{unsubscribe_url}}',
      });
      const warnings = lintSpamTriggers({
        subject: d.subject,
        text: compiled.text,
        physicalAddress: d.physicalAddress,
        hasUnsubscribeLink: true,
      });
      const auth = req.auth!;
      const [row] = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, (tx) =>
        tx.insert(emailTemplates).values({
          workspaceId: auth.workspaceId,
          name: d.name,
          subject: d.subject,
          preheader: d.preheader,
          astJson: d.ast as unknown as Record<string, unknown>,
          mjmlSource: compiled.mjmlSource,
          compiledHtml: compiled.html,
          compiledText: compiled.text,
          physicalAddress: d.physicalAddress,
          createdByUserId: auth.userId,
        }).returning()
      );
      res.status(201).json({ template: row, warnings });
    } catch (err) {
      next(err);
    }
  });

  router.post('/email/templates/test-send', requireRole('owner', 'admin', 'manager', 'agent'), async (req, res, next) => {
    try {
      const parsed = z.object({
        to: z.string().trim().email(),
        subject: z.string().trim().min(1).max(240),
        physicalAddress: z.string().default('123 Test St, Austin, TX 78701'),
        ast: emailTemplateAstSchema,
      }).safeParse(req.body);
      if (!parsed.success) return void res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid test email.' });
      const auth = req.auth!;
      const tok = signEmailActionToken({ workspaceId: auth.workspaceId, email: parsed.data.to, kind: 'unsub' });
      const unsubUrl = `${getEnv().APP_ORIGIN.replace(/\/$/, '')}/api/public/email/unsubscribe/${tok}`;
      const vars = { first_name: auth.fullName.split(' ')[0] || 'there', 'workspace.name': auth.workspaceName };
      const compiled = compileEmailAstToMjmlHtml(parsed.data.ast as EmailTemplateAst, {
        subject: renderMergeFields(parsed.data.subject, vars),
        physicalAddress: parsed.data.physicalAddress,
        unsubscribeUrl: unsubUrl,
        mergeVars: vars,
      });
      const out = await getEmailProviderAdapter('dev_sink').send({
        stream: 'transactional',
        from: `test@leadpulse.local`,
        to: parsed.data.to,
        subject: `[TEST] ${renderMergeFields(parsed.data.subject, vars)}`,
        html: compiled.html,
        text: compiled.text,
        headers: { 'List-Unsubscribe': `<${unsubUrl}>`, 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click' },
      });
      res.json({ sent: true, ...out });
    } catch (err) {
      next(err);
    }
  });

  // ---------- CAMPAIGNS ----------
  router.get('/email/campaigns', async (req, res, next) => {
    try {
      const auth = req.auth!;
      const [camps, segs] = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, async (tx) => [
        await tx.select().from(campaigns).where(and(eq(campaigns.workspaceId, auth.workspaceId), isNull(campaigns.deletedAt))).orderBy(desc(campaigns.createdAt)),
        await tx.select({ id: savedSegments.id, name: savedSegments.name }).from(savedSegments).where(and(eq(savedSegments.workspaceId, auth.workspaceId), isNull(savedSegments.deletedAt))),
      ]);
      res.json({ campaigns: camps, segments: segs });
    } catch (err) {
      next(err);
    }
  });

  router.post('/email/campaigns', requireRole('owner', 'admin', 'manager'), async (req, res, next) => {
    try {
      const parsed = campaignCreateSchema.safeParse(req.body);
      if (!parsed.success) return void res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid campaign.' });
      const d = parsed.data;
      const auth = req.auth!;
      const [row] = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, (tx) =>
        tx.insert(campaigns).values({
          workspaceId: auth.workspaceId,
          name: d.name,
          stream: d.stream,
          emailDomainId: d.emailDomainId,
          templateId: d.templateId ?? null,
          segmentId: d.segmentId ?? null,
          fromName: d.fromName,
          fromEmail: d.fromEmail || '',
          replyTo: d.replyTo || '',
          subject: d.subject,
          preheader: d.preheader,
          physicalAddress: d.physicalAddress,
          sendInRecipientTz: d.sendInRecipientTz,
          throttlePerMinute: d.throttlePerMinute,
          doubleOptIn: d.doubleOptIn,
          scheduledFor: d.scheduledFor ? new Date(d.scheduledFor) : null,
          status: d.scheduledFor ? 'scheduled' : 'draft',
        }).returning()
      );
      res.status(201).json({ campaign: row });
    } catch (err) {
      next(err);
    }
  });

  router.post('/email/campaigns/:id/send', requireRole('owner', 'admin', 'manager'), async (req, res, next) => {
    try {
      const id = parseUuid(req.params.id);
      if (!id) return void res.status(400).json({ error: 'Invalid campaign id.' });
      const auth = req.auth!;
      const result = await executeCampaignDispatch({
        campaignId: id,
        workspaceId: auth.workspaceId,
        actorUserId: auth.userId,
      });
      await domainEvents.emit({
        type: 'email.campaign_dispatched',
        workspaceId: auth.workspaceId,
        actorUserId: auth.userId,
        entityType: 'campaign',
        entityId: id,
        payload: result.stats,
        ipAddress: req.ip,
      });
      res.json(result);
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Campaign send failed.' });
    }
  });

  // ---------- SUPPRESSIONS ----------
  router.get('/email/suppressions', async (req, res, next) => {
    try {
      const auth = req.auth!;
      const rows = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, (tx) =>
        tx.select().from(suppressions).where(eq(suppressions.workspaceId, auth.workspaceId)).orderBy(desc(suppressions.createdAt))
      );
      res.json({ suppressions: rows });
    } catch (err) {
      next(err);
    }
  });

  router.post('/email/suppressions', requireRole('owner', 'admin', 'manager'), async (req, res, next) => {
    try {
      const parsed = suppressionCreateSchema.safeParse(req.body);
      if (!parsed.success) return void res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid suppression.' });
      const auth = req.auth!;
      const [row] = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, (tx) =>
        tx.insert(suppressions).values({
          workspaceId: auth.workspaceId,
          email: parsed.data.email,
          reason: parsed.data.reason,
          source: 'manual',
        }).onConflictDoNothing().returning()
      );
      res.status(201).json({ suppression: row || null });
    } catch (err) {
      next(err);
    }
  });

  router.delete('/email/suppressions/:id', requireRole('owner', 'admin', 'manager'), async (req, res, next) => {
    try {
      const id = parseUuid(req.params.id);
      if (!id) return void res.status(400).json({ error: 'Invalid id.' });
      const auth = req.auth!;
      await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, (tx) =>
        tx.delete(suppressions).where(and(eq(suppressions.id, id), eq(suppressions.workspaceId, auth.workspaceId)))
      );
      res.json({ ok: true });
    } catch (err) {
      next(err);
    }
  });

  // Safe dev sink preview log
  router.get('/email/sink', (_req, res) => {
    res.json({ emails: getDevSinkEmails().slice(0, 25) });
  });

  return router;
}
