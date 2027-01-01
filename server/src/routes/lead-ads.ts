import { Router, type NextFunction, type Request, type Response } from 'express';
import { and, asc, desc, eq, gte, isNull } from 'drizzle-orm';
import { z } from 'zod';
import { decryptSecret, encryptSecret, generateOpaqueToken } from '../crypto.js';
import { getSystemDb, withTenantDb } from '../db/index.js';
import {
  adAccounts,
  adCampaigns,
  adLeadEvents,
  contacts,
  dailyMetrics,
  leadAdMappings,
  pipelines,
  pipelineStages,
  savedSegments,
  workspaceMemberships,
} from '../db/schema.js';
import { getEnv } from '../env.js';
import { requireAuth, requireRole } from '../middleware/auth.js';
import { compileSegmentAst, segmentAstSchema } from '../crm/segments.js';
import {
  AdNotConfiguredError,
  extractMetaLeadgenEvents,
  fetchMetaLeadDetails,
  hashGoogleWebhookKey,
  processNormalizedAdLead,
  publishCampaignToProvider,
  setCampaignStatusOnProvider,
  syncCustomAudienceToProvider,
  verifyGoogleAdsWebhookKey,
  verifyMetaWebhookSignature,
  type AdsProvider,
} from '../ads/lead-ads-service.js';

const uuidParam = z.string().uuid();
const parseUuid = (v: unknown) => {
  const r = uuidParam.safeParse(v);
  return r.success ? r.data : null;
};

const accountSchema = z.object({
  provider: z.enum(['meta_ads', 'google_ads']),
  accountName: z.string().trim().min(1).max(120),
  externalAccountId: z.string().trim().min(2).max(120),
  accessToken: z.string().trim().optional(),
  refreshToken: z.string().trim().optional(),
  appSecret: z.string().trim().optional(),
  verifyToken: z.string().trim().max(160).optional(),
  googleWebhookKey: z.string().trim().min(6).max(200).optional(),
});

const mappingSchema = z.object({
  adAccountId: z.string().uuid().nullable().optional(),
  provider: z.enum(['meta_ads', 'google_ads']),
  externalFormId: z.string().trim().min(1).max(120),
  name: z.string().trim().min(1).max(140).default('Lead Ad Mapping'),
  pipelineId: z.string().uuid().nullable().optional(),
  stageId: z.string().uuid().nullable().optional(),
  tags: z.array(z.string().trim().min(1).max(40)).max(10).default([]),
  fieldMap: z.record(z.string()).default({}),
  isActive: z.boolean().default(true),
});

const draftCampaignSchema = z.object({
  adAccountId: z.string().uuid().nullable().optional(),
  provider: z.enum(['meta_ads', 'google_ads']),
  name: z.string().trim().min(1).max(160),
  objective: z.enum(['leads', 'conversions', 'traffic', 'awareness']).default('leads'),
  dailyBudgetCents: z.coerce.number().int().min(100).max(50_000_000),
  currency: z.string().trim().length(3).default('USD'),
  targeting: z.record(z.unknown()).default({}),
});

/**
 * Public Lead Ads Webhooks (Meta Leadgen X-Hub-Signature-256 + Google Ads Lead Form google_key).
 * Mounts express.raw() on /api/webhooks/meta-leads BEFORE express.json().
 */
export function createLeadAdsPublicRouter() {
  const router = Router();

  // Meta Lead Ads verification handshake
  router.get('/api/webhooks/meta-leads', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const mode = String(req.query['hub.mode'] || '');
      const token = String(req.query['hub.verify_token'] || '');
      const challenge = String(req.query['hub.challenge'] || '');
      if (mode !== 'subscribe' || !token) return void res.status(403).send('Forbidden');
      const [acct] = await getSystemDb()
        .select({ id: adAccounts.id })
        .from(adAccounts)
        .where(and(eq(adAccounts.provider, 'meta_ads'), eq(adAccounts.verifyToken, token)))
        .limit(1);
      if (!acct) return void res.status(403).send('Forbidden');
      res.status(200).type('text/plain').send(challenge);
    } catch (err) {
      next(err);
    }
  });

  // Meta Lead Ads instant leadgen webhook (X-Hub-Signature-256 fail-closed)
  router.post('/api/webhooks/meta-leads', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const rawBuf = Buffer.isBuffer(req.body)
        ? req.body
        : Buffer.from(typeof req.body === 'string' ? req.body : JSON.stringify(req.body || {}), 'utf8');
      let payload: Record<string, any>;
      try { payload = JSON.parse(rawBuf.toString('utf8')); } catch { return void res.status(400).json({ error: 'Invalid JSON.' }); }

      const events = extractMetaLeadgenEvents(payload);
      if (!events.length) return void res.status(200).json({ ok: true, processed: 0 });

      const sysDb = getSystemDb();
      const firstFormId = events[0].formId;
      const [mapping] = firstFormId
        ? await sysDb.select().from(leadAdMappings).where(and(eq(leadAdMappings.provider, 'meta_ads'), eq(leadAdMappings.externalFormId, firstFormId))).limit(1)
        : [undefined];
      const [acct] = mapping?.adAccountId
        ? await sysDb.select().from(adAccounts).where(eq(adAccounts.id, mapping.adAccountId)).limit(1)
        : await sysDb.select().from(adAccounts).where(eq(adAccounts.provider, 'meta_ads')).limit(1);
      if (!acct) return void res.status(404).json({ error: 'Meta ad account not found.' });

      const encKey = getEnv().ENCRYPTION_MASTER_KEY;
      const secret = (acct.appSecretEncrypted ? decryptSecret(acct.appSecretEncrypted, encKey) : '') || (process.env.META_APP_SECRET || '').trim();
      if (!verifyMetaWebhookSignature(rawBuf, req.header('x-hub-signature-256') || undefined, secret)) {
        return void res.status(401).json({ error: 'Invalid X-Hub-Signature-256 webhook signature.' });
      }

      const [ownerMember] = await sysDb
        .select({ userId: workspaceMemberships.userId })
        .from(workspaceMemberships)
        .where(eq(workspaceMemberships.workspaceId, acct.workspaceId))
        .orderBy(asc(workspaceMemberships.createdAt))
        .limit(1);
      if (!ownerMember) return void res.status(500).json({ error: 'Workspace owner missing.' });

      const accessToken = acct.accessTokenEncrypted ? decryptSecret(acct.accessTokenEncrypted, encKey) : '';
      let processed = 0;
      let duplicates = 0;

      for (const ev of events) {
        let fields: Record<string, string> = {};
        if (accessToken) {
          const details = await fetchMetaLeadDetails({ leadgenId: ev.leadgenId, accessToken });
          fields = details.fields;
        }
        const out = await processNormalizedAdLead({
          actorUserId: ownerMember.userId,
          workspaceId: acct.workspaceId,
          provider: 'meta_ads',
          externalLeadId: ev.leadgenId,
          externalFormId: ev.formId,
          rawFields: fields,
          metadata: { pageId: ev.pageId, adId: ev.adId },
        });
        if (out.duplicate) duplicates += 1;
        else processed += 1;
      }

      res.status(200).json({ ok: true, processed, duplicates });
    } catch (err) {
      next(err);
    }
  });

  // Google Ads Lead Form webhook (timing-safe google_key SHA-256 verification)
  router.post('/api/webhooks/google-leads', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const body = (req.body || {}) as {
        lead_id?: string;
        form_id?: string | number;
        google_key?: string;
        user_column_data?: Array<{ column_id?: string; column_name?: string; string_value?: string }>;
      };
      const leadId = String(body.lead_id || '').trim();
      const formId = String(body.form_id || '').trim();
      const googleKey = String(body.google_key || '');
      if (!leadId || !googleKey) return void res.status(400).json({ error: 'lead_id and google_key are required.' });

      const sysDb = getSystemDb();
      const accts = await sysDb.select().from(adAccounts).where(eq(adAccounts.provider, 'google_ads'));
      const matched = accts.find((a) => verifyGoogleAdsWebhookKey(googleKey, a.googleWebhookKeyHash));
      if (!matched) return void res.status(401).json({ error: 'Invalid google_key.' });

      const [ownerMember] = await sysDb
        .select({ userId: workspaceMemberships.userId })
        .from(workspaceMemberships)
        .where(eq(workspaceMemberships.workspaceId, matched.workspaceId))
        .orderBy(asc(workspaceMemberships.createdAt))
        .limit(1);
      if (!ownerMember) return void res.status(500).json({ error: 'Workspace owner missing.' });

      const fields: Record<string, string> = {};
      for (const col of body.user_column_data || []) {
        const key = String(col.column_id || col.column_name || '').trim();
        if (key && col.string_value !== undefined) fields[key] = String(col.string_value);
      }

      const out = await processNormalizedAdLead({
        actorUserId: ownerMember.userId,
        workspaceId: matched.workspaceId,
        provider: 'google_ads',
        externalLeadId: leadId,
        externalFormId: formId,
        rawFields: fields,
      });

      res.status(200).json({ ok: true, ...out });
    } catch (err) {
      next(err);
    }
  });

  return router;
}

/**
 * Authenticated Ad Manager, Lead Ad Mappings & Custom Audience Sync Router.
 */
export function createLeadAdsAdminRouter(
  apiRateLimit: (req: Request, res: Response, next: NextFunction) => void | Promise<void>
) {
  const router = Router();
  router.use(apiRateLimit, requireAuth);

  router.get('/ads/overview', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const auth = req.auth!;
      const since30 = new Date(Date.now() - 30 * 86_400_000).toISOString().slice(0, 10);
      const data = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, async (tx) => {
        const [accts, maps, camps, evs, segs, pls, sts, metrics] = await Promise.all([
          tx.select().from(adAccounts).where(eq(adAccounts.workspaceId, auth.workspaceId)).orderBy(desc(adAccounts.updatedAt)),
          tx.select().from(leadAdMappings).where(eq(leadAdMappings.workspaceId, auth.workspaceId)).orderBy(desc(leadAdMappings.createdAt)),
          tx.select().from(adCampaigns).where(eq(adCampaigns.workspaceId, auth.workspaceId)).orderBy(desc(adCampaigns.updatedAt)),
          tx.select().from(adLeadEvents).where(eq(adLeadEvents.workspaceId, auth.workspaceId)).orderBy(desc(adLeadEvents.createdAt)).limit(30),
          tx.select({ id: savedSegments.id, name: savedSegments.name }).from(savedSegments).where(eq(savedSegments.workspaceId, auth.workspaceId)),
          tx.select({ id: pipelines.id, name: pipelines.name }).from(pipelines).where(and(eq(pipelines.workspaceId, auth.workspaceId), isNull(pipelines.deletedAt))),
          tx.select({ id: pipelineStages.id, pipelineId: pipelineStages.pipelineId, name: pipelineStages.name }).from(pipelineStages).where(eq(pipelineStages.workspaceId, auth.workspaceId)).orderBy(asc(pipelineStages.position)),
          tx.select().from(dailyMetrics).where(and(eq(dailyMetrics.workspaceId, auth.workspaceId), gte(dailyMetrics.metricDate, since30))),
        ]);

        // Enrich campaigns with live Step 1 daily_metrics spend/CPL/ROAS
        const spendRollup = new Map<string, { spendCents: number; impressions: number; clicks: number; leadsCount: number; revenueCents: number }>();
        for (const m of metrics) {
          const key = `${m.source}::${m.campaign.toLowerCase()}`;
          const cur = spendRollup.get(key) || { spendCents: 0, impressions: 0, clicks: 0, leadsCount: 0, revenueCents: 0 };
          cur.spendCents += m.spendCents;
          cur.impressions += m.impressions;
          cur.clicks += m.clicks;
          cur.leadsCount += m.leadsCount;
          cur.revenueCents += m.revenueCents;
          spendRollup.set(key, cur);
        }

        return {
          accounts: accts.map((a) => ({
            id: a.id,
            provider: a.provider,
            accountName: a.accountName,
            externalAccountId: a.externalAccountId,
            verifyToken: a.verifyToken,
            hasAccessToken: Boolean(a.accessTokenEncrypted),
            hasAppSecret: Boolean(a.appSecretEncrypted),
            hasGoogleWebhookKey: Boolean(a.googleWebhookKeyHash),
            status: a.status,
            lastSyncedAt: a.lastSyncedAt,
            lastError: a.lastError,
          })),
          mappings: maps,
          campaigns: camps.map((c) => {
            const live = spendRollup.get(`${c.provider}::${c.name.toLowerCase()}`);
            const snap = live
              ? {
                  ...live,
                  conversionsCount: c.metricsSnapshotJson?.conversionsCount || 0,
                  cplCents: live.leadsCount > 0 ? Math.round(live.spendCents / live.leadsCount) : null,
                  roas: live.spendCents > 0 ? Number((live.revenueCents / live.spendCents).toFixed(2)) : null,
                }
              : c.metricsSnapshotJson;
            return { ...c, metricsSnapshotJson: snap };
          }),
          leadEvents: evs,
          segments: segs,
          pipelines: pls,
          stages: sts,
        };
      });
      res.json(data);
    } catch (err) {
      next(err);
    }
  });

  router.post('/ads/accounts', requireRole('owner', 'admin', 'manager'), async (req: Request, res: Response, next: NextFunction) => {
    try {
      const parsed = accountSchema.safeParse(req.body);
      if (!parsed.success) return void res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid ad account.' });
      const d = parsed.data;
      const auth = req.auth!;
      const encKey = getEnv().ENCRYPTION_MASTER_KEY;
      const encTok = d.accessToken ? encryptSecret(d.accessToken, encKey) : null;
      const encRef = d.refreshToken ? encryptSecret(d.refreshToken, encKey) : null;
      const encSec = d.appSecret ? encryptSecret(d.appSecret, encKey) : null;
      const googleHash = d.googleWebhookKey ? hashGoogleWebhookKey(d.googleWebhookKey) : null;
      const verifyToken = d.verifyToken || generateOpaqueToken(12);
      const status = encTok || googleHash ? 'connected' : 'unconfigured';

      const [acct] = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, (tx) =>
        tx
          .insert(adAccounts)
          .values({
            workspaceId: auth.workspaceId,
            provider: d.provider,
            accountName: d.accountName,
            externalAccountId: d.externalAccountId,
            accessTokenEncrypted: encTok,
            refreshTokenEncrypted: encRef,
            appSecretEncrypted: encSec,
            verifyToken,
            googleWebhookKeyHash: googleHash,
            status,
          })
          .onConflictDoUpdate({
            target: [adAccounts.workspaceId, adAccounts.provider, adAccounts.externalAccountId],
            set: {
              accountName: d.accountName,
              ...(encTok ? { accessTokenEncrypted: encTok } : {}),
              ...(encRef ? { refreshTokenEncrypted: encRef } : {}),
              ...(encSec ? { appSecretEncrypted: encSec } : {}),
              ...(d.verifyToken ? { verifyToken: d.verifyToken } : {}),
              ...(googleHash ? { googleWebhookKeyHash: googleHash } : {}),
              status,
              updatedAt: new Date(),
            },
          })
          .returning()
      );
      res.status(201).json({
        account: {
          id: acct.id,
          provider: acct.provider,
          accountName: acct.accountName,
          externalAccountId: acct.externalAccountId,
          verifyToken: acct.verifyToken,
          hasAccessToken: Boolean(acct.accessTokenEncrypted),
          hasGoogleWebhookKey: Boolean(acct.googleWebhookKeyHash),
          status: acct.status,
        },
      });
    } catch (err) {
      next(err);
    }
  });

  router.post('/ads/mappings', requireRole('owner', 'admin', 'manager'), async (req: Request, res: Response, next: NextFunction) => {
    try {
      const parsed = mappingSchema.safeParse(req.body);
      if (!parsed.success) return void res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid lead mapping.' });
      const d = parsed.data;
      const auth = req.auth!;
      const [row] = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, (tx) =>
        tx
          .insert(leadAdMappings)
          .values({
            workspaceId: auth.workspaceId,
            adAccountId: d.adAccountId ?? null,
            provider: d.provider,
            externalFormId: d.externalFormId,
            name: d.name,
            pipelineId: d.pipelineId ?? null,
            stageId: d.stageId ?? null,
            tagsJson: d.tags,
            fieldMapJson: d.fieldMap,
            isActive: d.isActive,
          })
          .onConflictDoUpdate({
            target: [leadAdMappings.workspaceId, leadAdMappings.provider, leadAdMappings.externalFormId],
            set: {
              adAccountId: d.adAccountId ?? null,
              name: d.name,
              pipelineId: d.pipelineId ?? null,
              stageId: d.stageId ?? null,
              tagsJson: d.tags,
              fieldMapJson: d.fieldMap,
              isActive: d.isActive,
              updatedAt: new Date(),
            },
          })
          .returning()
      );
      res.status(201).json({ mapping: row });
    } catch (err) {
      next(err);
    }
  });

  router.delete('/ads/mappings/:id', requireRole('owner', 'admin', 'manager'), async (req: Request, res: Response, next: NextFunction) => {
    try {
      const id = parseUuid(req.params.id);
      if (!id) return void res.status(400).json({ error: 'Invalid mapping ID.' });
      const auth = req.auth!;
      await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, (tx) =>
        tx.delete(leadAdMappings).where(and(eq(leadAdMappings.id, id), eq(leadAdMappings.workspaceId, auth.workspaceId)))
      );
      res.json({ ok: true });
    } catch (err) {
      next(err);
    }
  });

  // Always saves as DRAFT first (never auto-spends silently!)
  router.post('/ads/campaigns', requireRole('owner', 'admin', 'manager'), async (req: Request, res: Response, next: NextFunction) => {
    try {
      const parsed = draftCampaignSchema.safeParse(req.body);
      if (!parsed.success) return void res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid campaign draft.' });
      const d = parsed.data;
      const auth = req.auth!;
      const [camp] = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, (tx) =>
        tx
          .insert(adCampaigns)
          .values({
            workspaceId: auth.workspaceId,
            adAccountId: d.adAccountId ?? null,
            provider: d.provider,
            name: d.name,
            objective: d.objective,
            status: 'draft',
            dailyBudgetCents: d.dailyBudgetCents,
            currency: d.currency.toUpperCase(),
            targetingJson: d.targeting,
          })
          .returning()
      );
      res.status(201).json({ campaign: camp });
    } catch (err) {
      next(err);
    }
  });

  // Explicit budget double-confirmation required before publishing live!
  router.post('/ads/campaigns/:id/publish', requireRole('owner', 'admin', 'manager'), async (req: Request, res: Response, next: NextFunction) => {
    try {
      const id = parseUuid(req.params.id);
      if (!id) return void res.status(400).json({ error: 'Invalid campaign ID.' });
      const confirmBudget = req.body?.confirmBudget === true;
      const confirmedDailyBudgetCents = Number(req.body?.confirmedDailyBudgetCents || 0);
      if (!confirmBudget) {
        return void res.status(400).json({ error: 'Explicit budget confirmation (confirmBudget: true) is required before publishing live.' });
      }
      const auth = req.auth!;
      const ctx = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, async (tx) => {
        const [camp] = await tx.select().from(adCampaigns).where(and(eq(adCampaigns.id, id), eq(adCampaigns.workspaceId, auth.workspaceId))).limit(1);
        if (!camp) return { camp: null, acct: null };
        const [acct] = camp.adAccountId
          ? await tx.select().from(adAccounts).where(eq(adAccounts.id, camp.adAccountId)).limit(1)
          : [null];
        return { camp, acct: acct || null };
      });
      if (!ctx.camp) return void res.status(404).json({ error: 'Campaign not found.' });
      if (confirmedDailyBudgetCents !== ctx.camp.dailyBudgetCents) {
        return void res.status(400).json({ error: `Confirmed daily budget must match $${(ctx.camp.dailyBudgetCents / 100).toFixed(2)} exactly.` });
      }
      if (!ctx.acct?.accessTokenEncrypted) {
        return void res.status(400).json({ error: 'Connect an active ad account with an OAuth access token before publishing live.' });
      }

      const token = decryptSecret(ctx.acct.accessTokenEncrypted, getEnv().ENCRYPTION_MASTER_KEY);
      const published = await publishCampaignToProvider({
        provider: ctx.camp.provider as AdsProvider,
        externalAccountId: ctx.acct.externalAccountId,
        accessToken: token,
        name: ctx.camp.name,
        objective: ctx.camp.objective,
        dailyBudgetCents: ctx.camp.dailyBudgetCents,
      });

      const [updated] = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, (tx) =>
        tx
          .update(adCampaigns)
          .set({
            status: 'active',
            externalCampaignId: published.externalCampaignId,
            budgetConfirmedAt: new Date(),
            publishedAt: new Date(),
            lastError: null,
            updatedAt: new Date(),
          })
          .where(eq(adCampaigns.id, ctx.camp!.id))
          .returning()
      );
      res.json({ campaign: updated });
    } catch (err) {
      if (err instanceof AdNotConfiguredError) return void res.status(400).json({ error: err.message });
      next(err);
    }
  });

  router.patch('/ads/campaigns/:id/status', requireRole('owner', 'admin', 'manager'), async (req: Request, res: Response, next: NextFunction) => {
    try {
      const id = parseUuid(req.params.id);
      const nextStatus = String(req.body?.status || '');
      if (!id || !['active', 'paused'].includes(nextStatus)) {
        return void res.status(400).json({ error: 'Valid campaign ID and status (active|paused) required.' });
      }
      const auth = req.auth!;
      const ctx = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, async (tx) => {
        const [camp] = await tx.select().from(adCampaigns).where(and(eq(adCampaigns.id, id), eq(adCampaigns.workspaceId, auth.workspaceId))).limit(1);
        const [acct] = camp?.adAccountId ? await tx.select().from(adAccounts).where(eq(adAccounts.id, camp.adAccountId)).limit(1) : [null];
        return { camp: camp || null, acct: acct || null };
      });
      if (!ctx.camp) return void res.status(404).json({ error: 'Campaign not found.' });
      if (ctx.camp.status === 'draft' && nextStatus === 'active') {
        return void res.status(400).json({ error: 'Draft campaigns must go through /publish with explicit budget confirmation.' });
      }

      if (ctx.camp.externalCampaignId && ctx.acct?.accessTokenEncrypted) {
        const token = decryptSecret(ctx.acct.accessTokenEncrypted, getEnv().ENCRYPTION_MASTER_KEY);
        await setCampaignStatusOnProvider({
          provider: ctx.camp.provider as AdsProvider,
          externalCampaignId: ctx.camp.externalCampaignId,
          accessToken: token,
          status: nextStatus as 'active' | 'paused',
        });
      }

      const [updated] = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, (tx) =>
        tx.update(adCampaigns).set({ status: nextStatus, updatedAt: new Date() }).where(eq(adCampaigns.id, id)).returning()
      );
      res.json({ campaign: updated });
    } catch (err) {
      if (err instanceof AdNotConfiguredError) return void res.status(400).json({ error: err.message });
      next(err);
    }
  });

  // Custom Audience Sync (Smart List -> SHA-256 hashed email/phone, DND excluded!)
  router.post('/ads/audiences/sync', requireRole('owner', 'admin', 'manager'), async (req: Request, res: Response, next: NextFunction) => {
    try {
      const adAccountId = parseUuid(req.body?.adAccountId);
      const segmentId = parseUuid(req.body?.segmentId);
      const externalAudienceId = String(req.body?.externalAudienceId || '').trim();
      if (!adAccountId || !segmentId || !externalAudienceId) {
        return void res.status(400).json({ error: 'adAccountId, segmentId, and externalAudienceId are required.' });
      }
      const auth = req.auth!;
      const ctx = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, async (tx) => {
        const [acct] = await tx.select().from(adAccounts).where(and(eq(adAccounts.id, adAccountId), eq(adAccounts.workspaceId, auth.workspaceId))).limit(1);
        const [seg] = await tx.select().from(savedSegments).where(and(eq(savedSegments.id, segmentId), eq(savedSegments.workspaceId, auth.workspaceId))).limit(1);
        if (!acct || !seg) return { acct: null, contactsList: [] };
        const parsedAst = segmentAstSchema.safeParse(seg.filterAstJson || { logic: 'AND', rules: [] });
        const whereExpr = parsedAst.success ? compileSegmentAst(auth.workspaceId, parsedAst.data) : undefined;
        const rows = await tx
          .select({
            id: contacts.id,
            email: contacts.email,
            phoneE164: contacts.phoneE164,
            dndEmail: contacts.dndEmail,
            dndSms: contacts.dndSms,
          })
          .from(contacts)
          .where(and(eq(contacts.workspaceId, auth.workspaceId), isNull(contacts.deletedAt), ...(whereExpr ? [whereExpr] : [])))
          .limit(5000);
        return { acct, contactsList: rows };
      });
      if (!ctx.acct) return void res.status(404).json({ error: 'Ad account or Smart List segment not found.' });
      if (!ctx.acct.accessTokenEncrypted) {
        return void res.status(400).json({ error: 'Save an OAuth access token on this ad account first.' });
      }
      const token = decryptSecret(ctx.acct.accessTokenEncrypted, getEnv().ENCRYPTION_MASTER_KEY);
      const synced = await syncCustomAudienceToProvider({
        provider: ctx.acct.provider as AdsProvider,
        externalAudienceId,
        accessToken: token,
        contactsList: ctx.contactsList,
      });
      res.json({
        ok: true,
        exportedCount: synced.exportedCount,
        skippedDndCount: synced.skippedDndCount,
        hashedEmailCount: synced.hashedEmails.length,
        hashedPhoneCount: synced.hashedPhones.length,
        uploaded: synced.uploaded,
      });
    } catch (err) {
      if (err instanceof AdNotConfiguredError) return void res.status(400).json({ error: err.message });
      next(err);
    }
  });

  return router;
}
