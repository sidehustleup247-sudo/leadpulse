import crypto from 'node:crypto';
import { and, eq, isNull } from 'drizzle-orm';
import { sha256Hex } from '../crypto.js';
import { withTenantDb } from '../db/index.js';
import {
  campaignRecipients,
  campaigns,
  contacts,
  emailDomains,
  emailTemplates,
  savedSegments,
  suppressions,
  workspaces,
} from '../db/schema.js';
import { getEnv } from '../env.js';
import { compileSegmentAst, segmentAstSchema } from '../crm/segments.js';
import { compileEmailAstToMjmlHtml, renderMergeFields, type EmailTemplateAst } from './compiler.js';
import { getEmailProviderAdapter } from './providers.js';

export interface SignedEmailTokenPayload {
  workspaceId: string;
  email: string;
  campaignId?: string;
  kind: 'unsub' | 'doi';
  exp: number;
}

function tokenSecret() {
  return getEnv().SESSION_SECRET;
}

export function signEmailActionToken(payload: Omit<SignedEmailTokenPayload, 'exp'>, ttlDays = 90): string {
  const full: SignedEmailTokenPayload = {
    ...payload,
    exp: Math.floor(Date.now() / 1000) + ttlDays * 86400,
  };
  const body = Buffer.from(JSON.stringify(full), 'utf8').toString('base64url');
  const sig = crypto.createHmac('sha256', tokenSecret()).update(body).digest('base64url');
  return `${body}.${sig}`;
}

export function verifyEmailActionToken(token: string): SignedEmailTokenPayload | null {
  const parts = String(token || '').split('.');
  if (parts.length !== 2) return null;
  const [body, sig] = parts;
  const expected = crypto.createHmac('sha256', tokenSecret()).update(body).digest('base64url');
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(sig, 'utf8');
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try {
    const parsed = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as SignedEmailTokenPayload;
    if (!parsed.workspaceId || !parsed.email || !parsed.exp || parsed.exp < Math.floor(Date.now() / 1000)) return null;
    return parsed;
  } catch {
    return null;
  }
}

/**
 * Computes next send time targeting e.g. 9:00 AM in recipient's IANA timezone (fallback UTC).
 */
export function computeRecipientSendTime(timezone?: string | null, targetHour = 9, now = new Date()): Date {
  const tz = timezone && timezone.trim() ? timezone.trim() : 'UTC';
  try {
    const fmt = new Intl.DateTimeFormat('en-US', { timeZone: tz, hour12: false, hour: 'numeric' });
    const localHour = Number(fmt.format(now)) % 24;
    let deltaHours = targetHour - localHour;
    if (deltaHours <= 0) deltaHours += 24;
    return new Date(now.getTime() + deltaHours * 3600_000);
  } catch {
    return now;
  }
}

export async function executeCampaignDispatch(params: {
  campaignId: string;
  workspaceId: string;
  actorUserId: string;
}) {
  const env = getEnv();
  const origin = env.APP_ORIGIN.replace(/\/$/, '');

  const prep = await withTenantDb({ userId: params.actorUserId, workspaceId: params.workspaceId }, async (tx) => {
    const [camp] = await tx
      .select()
      .from(campaigns)
      .where(and(eq(campaigns.id, params.campaignId), eq(campaigns.workspaceId, params.workspaceId), isNull(campaigns.deletedAt)))
      .limit(1);
    if (!camp) throw new Error('Campaign not found.');

    const [domain] = camp.emailDomainId
      ? await tx.select().from(emailDomains).where(and(eq(emailDomains.id, camp.emailDomainId), isNull(emailDomains.deletedAt))).limit(1)
      : [];
    if (!domain || domain.status !== 'verified') {
      throw new Error('Sending domain must be verified (SPF/DKIM/DMARC) before dispatching bulk email.');
    }

    const [tpl] = camp.templateId
      ? await tx.select().from(emailTemplates).where(and(eq(emailTemplates.id, camp.templateId), isNull(emailTemplates.deletedAt))).limit(1)
      : [];
    const [ws] = await tx.select({ name: workspaces.name }).from(workspaces).where(eq(workspaces.id, params.workspaceId)).limit(1);

    // Target via Step 2 Smart List AST when segmentId is set!
    let targetCond = and(eq(contacts.workspaceId, params.workspaceId), isNull(contacts.deletedAt));
    if (camp.segmentId) {
      const [seg] = await tx.select().from(savedSegments).where(and(eq(savedSegments.id, camp.segmentId), isNull(savedSegments.deletedAt))).limit(1);
      if (seg) {
        const parsedAst = segmentAstSchema.safeParse(seg.filterAstJson);
        if (parsedAst.success) {
          const compiled = compileSegmentAst(params.workspaceId, parsedAst.data);
          targetCond = and(targetCond, compiled);
        }
      }
    }
    const audience = await tx.select().from(contacts).where(targetCond).limit(500);
    const supRows = await tx.select().from(suppressions).where(eq(suppressions.workspaceId, params.workspaceId));
    const supSet = new Set(supRows.map((s) => s.email.toLowerCase()));

    return { camp, domain, tpl, workspaceName: ws?.name || 'LeadPulse', audience, supSet };
  });

  const adapter = getEmailProviderAdapter(prep.domain.provider);
  const todayStr = new Date().toISOString().slice(0, 10);
  let sentToday = prep.domain.sentTodayDate === todayStr ? prep.domain.sentToday : 0;
  const stats = { queued: 0, sent: 0, delivered: 0, opened: 0, clicked: 0, replied: 0, bounced: 0, complained: 0, unsubscribed: 0, skipped: 0, failed: 0 };

  for (const contact of prep.audience) {
    const email = (contact.email || '').trim().toLowerCase();
    if (!email) { stats.skipped++; continue; }

    // Skip suppressed or DND email contacts!
    if (contact.dndEmail || prep.supSet.has(email)) {
      stats.skipped++;
      await withTenantDb({ userId: params.actorUserId, workspaceId: params.workspaceId }, async (tx) => {
        await tx
          .insert(campaignRecipients)
          .values({
            workspaceId: params.workspaceId,
            campaignId: prep.camp.id,
            contactId: contact.id,
            email,
            status: 'skipped_suppressed',
          })
          .onConflictDoNothing();
      });
      continue;
    }

    // Warmup daily cap check
    if (prep.domain.warmupEnabled && sentToday >= prep.domain.dailyCap) {
      stats.queued++;
      await withTenantDb({ userId: params.actorUserId, workspaceId: params.workspaceId }, async (tx) => {
        await tx.insert(campaignRecipients).values({
          workspaceId: params.workspaceId,
          campaignId: prep.camp.id,
          contactId: contact.id,
          email,
          status: 'queued',
          scheduledFor: new Date(Date.now() + 86400_000),
        }).onConflictDoNothing();
      });
      continue;
    }

    const unsubToken = signEmailActionToken({ workspaceId: params.workspaceId, email, campaignId: prep.camp.id, kind: 'unsub' });
    const unsubUrl = `${origin}/api/public/email/unsubscribe/${unsubToken}`;
    const prefsUrl = `${origin}/api/public/email/preferences/${unsubToken}`;
    const mergeVars = {
      first_name: contact.firstName || (contact.fullName || '').split(' ')[0] || '',
      last_name: contact.lastName || '',
      full_name: contact.fullName || '',
      email,
      'workspace.name': prep.workspaceName,
    };

    const subject = renderMergeFields(prep.camp.subject || prep.tpl?.subject || 'Hello', mergeVars);
    const ast: EmailTemplateAst = (prep.tpl?.astJson as EmailTemplateAst) || {
      version: 1,
      accentColor: '#2563eb',
      backgroundColor: '#f1f5f9',
      blocks: [{ id: 't1', type: 'text', props: { text: `Hi {{first_name | default: "there"}}, thanks for connecting with ${prep.workspaceName}.` } }],
    };
    const compiled = compileEmailAstToMjmlHtml(ast, {
      subject,
      preheader: prep.camp.preheader || prep.tpl?.preheader || '',
      physicalAddress: prep.camp.physicalAddress || prep.tpl?.physicalAddress || '',
      unsubscribeUrl: unsubUrl,
      preferencesUrl: prefsUrl,
      mergeVars,
    });

    const scheduledFor = prep.camp.sendInRecipientTz ? computeRecipientSendTime(contact.timezone) : null;
    try {
      const fromAddr = prep.camp.fromEmail || `hello@${prep.domain.domain}`;
      const fromFormatted = prep.camp.fromName ? `${prep.camp.fromName} <${fromAddr}>` : fromAddr;
      const sendRes = await adapter.send({
        stream: prep.camp.stream,
        from: fromFormatted,
        to: email,
        replyTo: prep.camp.replyTo || fromAddr,
        subject,
        html: compiled.html,
        text: compiled.text,
        headers: {
          'List-Unsubscribe': `<${unsubUrl}>`,
          'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
        },
      });
      sentToday++;
      stats.sent++;
      await withTenantDb({ userId: params.actorUserId, workspaceId: params.workspaceId }, async (tx) => {
        await tx.insert(campaignRecipients).values({
          workspaceId: params.workspaceId,
          campaignId: prep.camp.id,
          contactId: contact.id,
          email,
          status: 'sent',
          providerMsgId: sendRes.providerMsgId,
          unsubscribeTokenHash: sha256Hex(unsubToken),
          scheduledFor,
          sentAt: new Date(),
        }).onConflictDoNothing();
      });
    } catch (err) {
      stats.failed++;
      await withTenantDb({ userId: params.actorUserId, workspaceId: params.workspaceId }, async (tx) => {
        await tx.insert(campaignRecipients).values({
          workspaceId: params.workspaceId,
          campaignId: prep.camp.id,
          contactId: contact.id,
          email,
          status: 'failed',
          errorMessage: err instanceof Error ? err.message : 'send error',
        }).onConflictDoNothing();
      });
    }
  }

  await withTenantDb({ userId: params.actorUserId, workspaceId: params.workspaceId }, async (tx) => {
    await tx.update(emailDomains).set({ sentToday, sentTodayDate: todayStr, updatedAt: new Date() }).where(eq(emailDomains.id, prep.domain.id));
    await tx.update(campaigns).set({
      status: stats.queued > 0 ? 'sending' : 'sent',
      startedAt: new Date(),
      completedAt: stats.queued > 0 ? null : new Date(),
      statsJson: stats,
      updatedAt: new Date(),
    }).where(eq(campaigns.id, prep.camp.id));
  });

  return { stats };
}
