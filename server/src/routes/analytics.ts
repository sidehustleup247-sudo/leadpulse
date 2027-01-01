import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Router, type NextFunction, type Request, type Response } from 'express';
import { and, asc, desc, eq, gte, inArray, isNull, lt } from 'drizzle-orm';
import { z } from 'zod';
import {
  decryptSecret,
  encryptSecret,
  generateOpaqueToken,
  hashPassword,
  sha256Hex,
  verifyPassword,
} from '../crypto.js';
import { getSystemDb, withTenantDb } from '../db/index.js';
import {
  adConnections,
  agencies,
  bookings,
  calls,
  contacts,
  dailyMetrics,
  dashboards,
  dashboardWidgets,
  opportunities,
  orders,
  reportRuns,
  reportSchedules,
  reviews,
  trackingEvents,
  workspaces,
} from '../db/schema.js';
import { getEnv } from '../env.js';
import { getEmailProviderAdapter } from '../email/providers.js';
import { requireAuth, requireRole } from '../middleware/auth.js';
import { createRedisRateLimiter } from '../redis.js';
import {
  attributeRevenue,
  computeCampaignKpis,
  computeDeltaPercent,
  type AttributionModel,
} from '../analytics/attribution.js';
import {
  ConnectorError,
  syncConnectorMetricsWithStore,
  type AdConnectorProvider,
} from '../analytics/connectors.js';
import { generateExecutivePdfReport } from '../analytics/pdf-report.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const FRONTEND_ROOT = path.resolve(__dirname, '../../..');

const reportPdfCache = new Map<string, Buffer>();
const uuidSchema = z.string().uuid();
const parseUuid = (v: unknown) => {
  const r = uuidSchema.safeParse(v);
  return r.success ? r.data : null;
};

function escHtml(s: string): string {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

const trackEventSchema = z.object({
  workspaceId: z.string().uuid(),
  visitorId: z.string().trim().min(1).max(160),
  sessionId: z.string().trim().max(160).default(''),
  eventType: z.string().trim().min(1).max(60).default('pageview'),
  pageUrl: z.string().max(1000).default(''),
  referrer: z.string().max(1000).default(''),
  ctaLabel: z.string().max(200).default(''),
  utmSource: z.string().max(120).default(''),
  utmMedium: z.string().max(120).default(''),
  utmCampaign: z.string().max(160).default(''),
  utmTerm: z.string().max(120).default(''),
  utmContent: z.string().max(120).default(''),
  gclid: z.string().max(240).default(''),
  fbclid: z.string().max(240).default(''),
  msclkid: z.string().max(240).default(''),
  ttclid: z.string().max(240).default(''),
  consentGranted: z.boolean().default(true),
  metadata: z.record(z.unknown()).default({}),
});

async function computeWorkspaceAnalytics(params: {
  workspaceId: string;
  days: number;
  model: AttributionModel;
}) {
  const sysDb = getSystemDb();
  const days = Math.max(1, Math.min(365, params.days));
  const now = new Date();
  const since = new Date(now.getTime() - days * 86_400_000);
  const priorSince = new Date(since.getTime() - days * 86_400_000);
  const sinceDate = since.toISOString().slice(0, 10);

  const curContacts = await sysDb
    .select({ id: contacts.id, source: contacts.source })
    .from(contacts)
    .where(and(eq(contacts.workspaceId, params.workspaceId), gte(contacts.createdAt, since), isNull(contacts.deletedAt)));
  const priorContacts = await sysDb
    .select({ id: contacts.id })
    .from(contacts)
    .where(
      and(
        eq(contacts.workspaceId, params.workspaceId),
        gte(contacts.createdAt, priorSince),
        lt(contacts.createdAt, since),
        isNull(contacts.deletedAt)
      )
    );

  const curOrders = await sysDb
    .select()
    .from(orders)
    .where(and(eq(orders.workspaceId, params.workspaceId), eq(orders.status, 'paid'), gte(orders.createdAt, since)));
  const priorOrders = await sysDb
    .select({ totalCents: orders.totalCents })
    .from(orders)
    .where(
      and(
        eq(orders.workspaceId, params.workspaceId),
        eq(orders.status, 'paid'),
        gte(orders.createdAt, priorSince),
        lt(orders.createdAt, since)
      )
    );

  const curOpps = await sysDb
    .select({ id: opportunities.id, status: opportunities.status, valueCents: opportunities.valueCents })
    .from(opportunities)
    .where(and(eq(opportunities.workspaceId, params.workspaceId), isNull(opportunities.deletedAt)));

  const callRows = await sysDb
    .select({ id: calls.id })
    .from(calls)
    .where(and(eq(calls.workspaceId, params.workspaceId), gte(calls.createdAt, since)));
  const bookingRows = await sysDb
    .select({ id: bookings.id })
    .from(bookings)
    .where(and(eq(bookings.workspaceId, params.workspaceId), gte(bookings.createdAt, since)));
  const reviewRows = await sysDb
    .select({ rating: reviews.rating })
    .from(reviews)
    .where(and(eq(reviews.workspaceId, params.workspaceId), gte(reviews.createdAt, since)));

  const metricRows = await sysDb
    .select()
    .from(dailyMetrics)
    .where(and(eq(dailyMetrics.workspaceId, params.workspaceId), gte(dailyMetrics.metricDate, sinceDate)))
    .orderBy(asc(dailyMetrics.metricDate));

  const spendByKey = new Map<string, { spendCents: number; leads: number; source: string; campaign: string }>();
  let totalSpendCents = 0;
  for (const m of metricRows) {
    const key = `${m.source}::${m.campaign}`;
    const cur = spendByKey.get(key) || { spendCents: 0, leads: 0, source: m.source, campaign: m.campaign };
    cur.spendCents += m.spendCents;
    cur.leads += m.leadsCount;
    spendByKey.set(key, cur);
    totalSpendCents += m.spendCents;
  }

  // Multi-touch attribution across tracking_events stitched to paying contactIds!
  const revenueByCampaign = new Map<string, { source: string; campaign: string; revenueCents: number; customers: number }>();
  const contactIds = [...new Set(curOrders.map((o) => o.contactId).filter((v): v is string => Boolean(v)))];
  const touchRows = contactIds.length
    ? await sysDb
        .select()
        .from(trackingEvents)
        .where(and(eq(trackingEvents.workspaceId, params.workspaceId), inArray(trackingEvents.contactId, contactIds)))
        .orderBy(asc(trackingEvents.occurredAt))
    : [];

  let totalRevenueCents = 0;
  for (const ord of curOrders) {
    totalRevenueCents += ord.totalCents;
    const tps = ord.contactId
      ? touchRows
          .filter((t) => t.contactId === ord.contactId && t.occurredAt.getTime() <= ord.createdAt.getTime())
          .map((t) => ({
            id: t.id,
            source: t.utmSource || (t.gclid ? 'google_ads' : t.fbclid ? 'meta_ads' : t.ttclid ? 'tiktok' : t.msclkid ? 'bing' : 'organic'),
            campaign: t.utmCampaign || 'direct',
            occurredAt: t.occurredAt,
          }))
      : [];

    const allocated = attributeRevenue({
      model: params.model,
      touchpoints: tps,
      revenueCents: ord.totalCents,
      conversionAt: ord.createdAt,
    });
    for (const a of allocated) {
      const key = `${a.source}::${a.campaign}`;
      const cur = revenueByCampaign.get(key) || { source: a.source, campaign: a.campaign, revenueCents: 0, customers: 0 };
      cur.revenueCents += a.revenueCents;
      if (a.weight > 0) cur.customers += 1;
      revenueByCampaign.set(key, cur);
    }
  }

  const allKeys = new Set([...spendByKey.keys(), ...revenueByCampaign.keys()]);
  const attributionRows = [...allKeys].map((key) => {
    const sp = spendByKey.get(key);
    const rv = revenueByCampaign.get(key);
    const source = rv?.source || sp?.source || 'direct';
    const campaign = rv?.campaign || sp?.campaign || 'direct';
    const kpis = computeCampaignKpis({
      spendCents: sp?.spendCents || 0,
      revenueCents: rv?.revenueCents || 0,
      leadsCount: sp?.leads || 0,
      customersCount: rv?.customers || 0,
    });
    return { source, campaign, ...kpis };
  });

  const priorRevenueCents = priorOrders.reduce((s, o) => s + o.totalCents, 0);
  const pipelineValueCents = curOpps.filter((o) => o.status === 'open').reduce((s, o) => s + o.valueCents, 0);
  const avgRating = reviewRows.length
    ? Number((reviewRows.reduce((s, r) => s + r.rating, 0) / reviewRows.length).toFixed(2))
    : 0;

  return {
    days,
    model: params.model,
    summary: {
      leadsCount: curContacts.length,
      leadsDeltaPct: computeDeltaPercent(curContacts.length, priorContacts.length),
      revenueDeltaPct: computeDeltaPercent(totalRevenueCents, priorRevenueCents),
      ...computeCampaignKpis({
        spendCents: totalSpendCents,
        revenueCents: totalRevenueCents,
        leadsCount: curContacts.length,
        customersCount: curOrders.length,
      }),
      pipelineValueCents,
    },
    nativeMetrics: {
      paidOrders: curOrders.length,
      openOpportunities: curOpps.filter((o) => o.status === 'open').length,
      wonOpportunities: curOpps.filter((o) => o.status === 'won').length,
      callsCount: callRows.length,
      bookingsCount: bookingRows.length,
      reviewsCount: reviewRows.length,
      avgReviewRating: avgRating,
    },
    attribution: attributionRows,
    dailyMetrics: metricRows,
  };
}

// ==========================================
// PUBLIC TRACKING PIXEL & PASSWORD-PROTECTED SHARE REPORT ROUTER
// ==========================================
export function createAnalyticsPublicRouter() {
  const router = Router();
  const limit = createRedisRateLimiter({ keyPrefix: 'pub_track', limit: 240, windowSeconds: 60 });

  router.get('/lp-track.js', (_req: Request, res: Response) => {
    const filePath = path.join(FRONTEND_ROOT, 'lp-track.js');
    if (!fs.existsSync(filePath)) { res.status(404).send('// lp-track.js missing'); return; }
    res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
    res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Cache-Control', 'public, max-age=300');
    res.sendFile(filePath);
  });

  router.post('/api/track/event', limit, async (req: Request, res: Response, next: NextFunction) => {
    try {
      const parsed = trackEventSchema.safeParse(req.body);
      if (!parsed.success) { res.status(400).json({ error: 'Invalid tracking event.' }); return; }
      if (!parsed.data.consentGranted) {
        res.json({ tracked: false, reason: 'consent_required' });
        return;
      }
      await getSystemDb().insert(trackingEvents).values({
        workspaceId: parsed.data.workspaceId,
        visitorId: parsed.data.visitorId,
        sessionId: parsed.data.sessionId,
        eventType: parsed.data.eventType,
        pageUrl: parsed.data.pageUrl,
        referrer: parsed.data.referrer,
        ctaLabel: parsed.data.ctaLabel,
        utmSource: parsed.data.utmSource,
        utmMedium: parsed.data.utmMedium,
        utmCampaign: parsed.data.utmCampaign,
        utmTerm: parsed.data.utmTerm,
        utmContent: parsed.data.utmContent,
        gclid: parsed.data.gclid,
        fbclid: parsed.data.fbclid,
        msclkid: parsed.data.msclkid,
        ttclid: parsed.data.ttclid,
        metadataJson: parsed.data.metadata,
        consentGranted: true,
        occurredAt: new Date(),
      });
      res.status(201).json({ tracked: true });
    } catch (err) {
      next(err);
    }
  });

  // Stitch anonymous visitor_id -> known contact_id on conversion!
  router.post('/api/track/stitch', limit, async (req: Request, res: Response, next: NextFunction) => {
    try {
      const workspaceId = parseUuid(req.body?.workspaceId);
      const contactId = parseUuid(req.body?.contactId);
      const visitorId = String(req.body?.visitorId || '').trim();
      if (!workspaceId || !contactId || !visitorId) {
        res.status(400).json({ error: 'workspaceId, visitorId, and contactId required.' });
        return;
      }
      const updated = await getSystemDb()
        .update(trackingEvents)
        .set({ contactId })
        .where(and(eq(trackingEvents.workspaceId, workspaceId), eq(trackingEvents.visitorId, visitorId)))
        .returning({ id: trackingEvents.id });
      res.json({ stitchedCount: updated.length });
    } catch (err) {
      next(err);
    }
  });

  // Password-protected Read-Only Executive Share Report
  router.get('/reports/share/:token', (req: Request, res: Response) => {
    const token = escHtml(String(req.params.token || ''));
    res.type('html').send(`<!DOCTYPE html>
<html lang="en"><head><meta charset="UTF-8"/><meta name="viewport" content="width=device-width,initial-scale=1.0"/>
<title>Shared Executive Report — LeadPulse</title>
<style>body{font-family:-apple-system,Segoe UI,sans-serif;background:#f8fafc;color:#0f172a;padding:32px 16px;}
.card{max-width:680px;margin:0 auto;background:#fff;border:1px solid #cbd5e1;border-radius:14px;padding:26px;}
input{padding:9px 12px;border:1px solid #cbd5e1;border-radius:8px;width:100%;box-sizing:border-box;margin:8px 0;}
button{padding:9px 16px;background:#2563eb;color:#fff;border:none;border-radius:8px;font-weight:600;cursor:pointer;}</style>
</head><body><div class="card"><h1>Executive Report</h1>
<p>Enter the report password to unlock this read-only client scorecard.</p>
<form method="POST" action="/api/public/reports/${token}/unlock">
<input type="password" name="password" placeholder="Report password" required />
<button type="submit">View Report</button>
</form></div></body></html>`);
  });

  router.post('/api/public/reports/:token/unlock', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const tokenHash = sha256Hex(String(req.params.token || ''));
      const pw = String(req.body?.password || '');
      const [dash] = await getSystemDb()
        .select()
        .from(dashboards)
        .where(and(eq(dashboards.shareTokenHash, tokenHash), eq(dashboards.shareEnabled, true)))
        .limit(1);
      if (!dash || (dash.shareExpiresAt && dash.shareExpiresAt.getTime() < Date.now())) {
        res.status(404).json({ error: 'Shared report not found or expired.' });
        return;
      }
      if (dash.sharePasswordHash && !verifyPassword(pw, dash.sharePasswordHash)) {
        res.status(401).json({ error: 'Invalid report password.' });
        return;
      }
      const report = await computeWorkspaceAnalytics({ workspaceId: dash.workspaceId, days: 30, model: 'position_based' });
      res.json({ dashboard: { id: dash.id, name: dash.name }, report });
    } catch (err) {
      next(err);
    }
  });

  return router;
}

// ==========================================
// ADMIN ANALYTICS, CONNECTORS, DASHBOARDS & PDF REPORTS ROUTER
// ==========================================
export function createAnalyticsAdminRouter(
  apiRateLimit: (req: Request, res: Response, next: NextFunction) => void | Promise<void>
) {
  const router = Router();
  router.use(apiRateLimit, requireAuth);

  router.get('/analytics/overview', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const auth = req.auth!;
      const days = Number(req.query.days || 30);
      const model = (['first_touch', 'last_touch', 'linear', 'time_decay', 'position_based'].includes(String(req.query.model))
        ? String(req.query.model)
        : 'position_based') as AttributionModel;

      const analytics = await computeWorkspaceAnalytics({ workspaceId: auth.workspaceId, days, model });
      const meta = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, async (tx) => {
        const conns = await tx
          .select({
            id: adConnections.id,
            provider: adConnections.provider,
            accountName: adConnections.accountName,
            externalAccountId: adConnections.externalAccountId,
            status: adConnections.status,
            lastSyncedAt: adConnections.lastSyncedAt,
            lastError: adConnections.lastError,
          })
          .from(adConnections)
          .where(eq(adConnections.workspaceId, auth.workspaceId));
        let dashes = await tx.select().from(dashboards).where(eq(dashboards.workspaceId, auth.workspaceId)).orderBy(asc(dashboards.createdAt));
        if (dashes.length === 0) {
          const [def] = await tx
            .insert(dashboards)
            .values({ workspaceId: auth.workspaceId, name: 'Executive Overview', isDefault: true })
            .returning();
          dashes = [def];
          const defaults = [
            { title: 'Total Leads', widgetType: 'kpi', metricKey: 'leadsCount', position: 0 },
            { title: 'Attributed Revenue', widgetType: 'kpi', metricKey: 'revenueCents', position: 1 },
            { title: 'Ad Spend', widgetType: 'kpi', metricKey: 'spendCents', position: 2 },
            { title: 'Blended ROAS', widgetType: 'kpi', metricKey: 'roas', position: 3 },
          ];
          for (const w of defaults) {
            await tx.insert(dashboardWidgets).values({ workspaceId: auth.workspaceId, dashboardId: def.id, ...w });
          }
        }
        const widgets = await tx
          .select()
          .from(dashboardWidgets)
          .where(eq(dashboardWidgets.workspaceId, auth.workspaceId))
          .orderBy(asc(dashboardWidgets.position));
        const schedules = await tx.select().from(reportSchedules).where(eq(reportSchedules.workspaceId, auth.workspaceId)).orderBy(desc(reportSchedules.createdAt));
        const runs = await tx.select().from(reportRuns).where(eq(reportRuns.workspaceId, auth.workspaceId)).orderBy(desc(reportRuns.createdAt)).limit(20);
        return { conns, dashes, widgets, schedules, runs };
      });

      res.json({
        workspaceId: auth.workspaceId,
        ...analytics,
        connections: meta.conns,
        dashboards: meta.dashes.map((d) => ({
          id: d.id,
          name: d.name,
          isDefault: d.isDefault,
          shareEnabled: d.shareEnabled,
          widgets: meta.widgets.filter((w) => w.dashboardId === d.id),
        })),
        schedules: meta.schedules,
        runs: meta.runs,
      });
    } catch (err) {
      next(err);
    }
  });

  // Agency Multi-Workspace Rollup Scorecard
  router.get('/analytics/agency-rollup', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const auth = req.auth!;
      const sysDb = getSystemDb();
      const [ws] = await sysDb.select({ agencyId: workspaces.agencyId }).from(workspaces).where(eq(workspaces.id, auth.workspaceId)).limit(1);
      if (!ws) { res.json({ workspaces: [] }); return; }
      const siblingWs = await sysDb.select({ id: workspaces.id, name: workspaces.name, slug: workspaces.slug }).from(workspaces).where(eq(workspaces.agencyId, ws.agencyId));
      const rows = [];
      for (const s of siblingWs) {
        const a = await computeWorkspaceAnalytics({ workspaceId: s.id, days: 30, model: 'position_based' });
        rows.push({
          workspaceId: s.id,
          workspaceName: s.name,
          leadsCount: a.summary.leadsCount,
          revenueCents: a.summary.revenueCents,
          spendCents: a.summary.spendCents,
          roas: a.summary.roas,
          pipelineValueCents: a.summary.pipelineValueCents,
        });
      }
      res.json({ workspaces: rows });
    } catch (err) {
      next(err);
    }
  });

  // Full Stitched Multi-Touch Journey for a Contact
  router.get('/analytics/contact/:contactId/journey', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const auth = req.auth!;
      const contactId = parseUuid(req.params.contactId);
      if (!contactId) { res.status(400).json({ error: 'Invalid contact ID.' }); return; }
      const events = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, (tx) =>
        tx
          .select()
          .from(trackingEvents)
          .where(and(eq(trackingEvents.workspaceId, auth.workspaceId), eq(trackingEvents.contactId, contactId)))
          .orderBy(asc(trackingEvents.occurredAt))
      );
      res.json({ contactId, events });
    } catch (err) {
      next(err);
    }
  });

  // ETL Ad Connectors (encrypted tokens!)
  router.post('/analytics/connections', requireRole('owner', 'admin', 'manager'), async (req: Request, res: Response, next: NextFunction) => {
    try {
      const auth = req.auth!;
      const provider = String(req.body?.provider || '') as AdConnectorProvider;
      if (!['google_ads', 'meta_ads', 'ga4', 'gsc', 'gbp', 'stripe'].includes(provider)) {
        res.status(400).json({ error: 'Unsupported connector provider.' });
        return;
      }
      const extId = String(req.body?.externalAccountId || '').trim();
      if (!extId) { res.status(400).json({ error: 'externalAccountId is required.' }); return; }
      const encKey = getEnv().ENCRYPTION_MASTER_KEY;
      const rawAccess = typeof req.body?.accessToken === 'string' ? req.body.accessToken.trim() : '';
      const rawRefresh = typeof req.body?.refreshToken === 'string' ? req.body.refreshToken.trim() : '';
      const encAccess = rawAccess ? encryptSecret(rawAccess, encKey) : null;
      const encRefresh = rawRefresh ? encryptSecret(rawRefresh, encKey) : null;
      const [conn] = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, (tx) =>
        tx
          .insert(adConnections)
          .values({
            workspaceId: auth.workspaceId,
            provider,
            accountName: String(req.body?.accountName || provider).trim(),
            externalAccountId: extId,
            accessTokenEncrypted: encAccess,
            refreshTokenEncrypted: encRefresh,
            status: 'connected',
            lastError: null,
          })
          .onConflictDoUpdate({
            target: [adConnections.workspaceId, adConnections.provider, adConnections.externalAccountId],
            set: {
              accountName: String(req.body?.accountName || provider).trim(),
              ...(encAccess ? { accessTokenEncrypted: encAccess } : {}),
              ...(encRefresh ? { refreshTokenEncrypted: encRefresh } : {}),
              status: 'connected',
              lastError: null,
              updatedAt: new Date(),
            },
          })
          .returning({
            id: adConnections.id,
            provider: adConnections.provider,
            accountName: adConnections.accountName,
            externalAccountId: adConnections.externalAccountId,
            status: adConnections.status,
            lastSyncedAt: adConnections.lastSyncedAt,
            lastError: adConnections.lastError,
          })
      );
      res.status(201).json({ connection: conn });
    } catch (err) {
      next(err);
    }
  });

  router.post('/analytics/connections/:id/sync', requireRole('owner', 'admin', 'manager'), async (req: Request, res: Response) => {
    const auth = req.auth!;
    const connId = parseUuid(req.params.id);
    if (!connId) { res.status(400).json({ error: 'Invalid ID.' }); return; }
    try {
      const [conn] = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, (tx) =>
        tx.select().from(adConnections).where(and(eq(adConnections.id, connId), eq(adConnections.workspaceId, auth.workspaceId))).limit(1)
      );
      if (!conn) { res.status(404).json({ error: 'Connection not found.' }); return; }

      const appEnv = getEnv();
      const encKey = appEnv.ENCRYPTION_MASTER_KEY;
      const token = conn.accessTokenEncrypted ? decryptSecret(conn.accessTokenEncrypted, encKey) : '';
      const refreshToken = conn.refreshTokenEncrypted ? decryptSecret(conn.refreshTokenEncrypted, encKey) : '';

      const dateRe = /^\d{4}-\d{2}-\d{2}$/;
      const reqEnd = typeof req.body?.endDate === 'string' && dateRe.test(req.body.endDate) ? req.body.endDate : '';
      const reqStart = typeof req.body?.startDate === 'string' && dateRe.test(req.body.startDate) ? req.body.startDate : '';
      const endDate = reqEnd || new Date().toISOString().slice(0, 10);
      const startDate = reqStart || new Date(Date.now() - 30 * 86_400_000).toISOString().slice(0, 10);

      let tokenRefreshed = false;
      const fetchedRows: Array<Parameters<Parameters<typeof syncConnectorMetricsWithStore>[0]['upsertMetric']>[0]> = [];
      const syncResult = await syncConnectorMetricsWithStore({
        workspaceId: auth.workspaceId,
        provider: conn.provider as AdConnectorProvider,
        externalAccountId: conn.externalAccountId,
        accessToken: token,
        refreshToken: refreshToken || undefined,
        startDate,
        endDate,
        env: {
          googleAdsDeveloperToken: appEnv.GOOGLE_ADS_DEVELOPER_TOKEN,
          googleAdsLoginCustomerId: appEnv.GOOGLE_ADS_LOGIN_CUSTOMER_ID,
          googleAdsApiVersion: appEnv.GOOGLE_ADS_API_VERSION,
          googleClientId: appEnv.GOOGLE_CLIENT_ID,
          googleClientSecret: appEnv.GOOGLE_CLIENT_SECRET,
          metaGraphApiVersion: appEnv.META_GRAPH_API_VERSION,
          metaAppId: appEnv.META_APP_ID,
          metaAppSecret: appEnv.META_APP_SECRET,
          stripeSecretKey: appEnv.STRIPE_SECRET_KEY,
        },
        onTokenRefreshed: async (renewed) => {
          tokenRefreshed = true;
          await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, (tx) =>
            tx
              .update(adConnections)
              .set({
                accessTokenEncrypted: encryptSecret(renewed.accessToken, encKey),
                ...(renewed.refreshToken ? { refreshTokenEncrypted: encryptSecret(renewed.refreshToken, encKey) } : {}),
                updatedAt: new Date(),
              })
              .where(and(eq(adConnections.id, conn.id), eq(adConnections.workspaceId, auth.workspaceId)))
          );
        },
        upsertMetric: async (r) => {
          fetchedRows.push(r);
        },
      });

      await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, async (tx) => {
        for (const r of fetchedRows) {
          await tx
            .insert(dailyMetrics)
            .values({
              workspaceId: r.workspaceId,
              metricDate: r.metricDate,
              source: r.source,
              campaign: r.campaign || 'all',
              impressions: r.impressions,
              clicks: r.clicks,
              spendCents: r.spendCents,
              leadsCount: r.leadsCount,
              conversionsCount: r.conversionsCount,
              revenueCents: r.revenueCents,
              updatedAt: new Date(),
            })
            .onConflictDoUpdate({
              target: [dailyMetrics.workspaceId, dailyMetrics.metricDate, dailyMetrics.source, dailyMetrics.campaign],
              set: {
                impressions: r.impressions,
                clicks: r.clicks,
                spendCents: r.spendCents,
                leadsCount: r.leadsCount,
                conversionsCount: r.conversionsCount,
                revenueCents: r.revenueCents,
                updatedAt: new Date(),
              },
            });
        }
        await tx
          .update(adConnections)
          .set({ lastSyncedAt: new Date(), lastError: null, status: 'connected', updatedAt: new Date() })
          .where(and(eq(adConnections.id, conn.id), eq(adConnections.workspaceId, auth.workspaceId)));
      });
      res.json({ ok: true, syncedRows: syncResult.syncedRows, tokenRefreshed });
    } catch (err) {
      const msg = (err instanceof Error ? err.message : 'Sync failed.')
        .replace(/(bearer\s+|access_token=|refresh_token=|sk_live_|sk_test_)[A-Za-z0-9._-]+/gi, '$1[redacted]')
        .slice(0, 400);
      await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, (tx) =>
        tx
          .update(adConnections)
          .set({ status: 'error', lastError: msg, updatedAt: new Date() })
          .where(and(eq(adConnections.id, connId), eq(adConnections.workspaceId, auth.workspaceId)))
      ).catch(() => undefined);
      const statusCode =
        err instanceof ConnectorError && err.code === 'RATE_LIMITED'
          ? 429
          : err instanceof ConnectorError && err.code === 'UNAUTHORIZED'
          ? 401
          : 400;
      res.status(statusCode).json({ error: msg, code: err instanceof ConnectorError ? err.code : 'SYNC_ERROR' });
    }
  });

  // Drag-and-drop widget reorder + Shareable password-protected report link
  router.patch('/analytics/dashboards/:id/widgets/reorder', requireRole('owner', 'admin', 'manager'), async (req: Request, res: Response, next: NextFunction) => {
    try {
      const auth = req.auth!;
      const dashId = parseUuid(req.params.id);
      const widgetIds = Array.isArray(req.body?.widgetIds) ? (req.body.widgetIds as string[]) : [];
      if (!dashId) { res.status(400).json({ error: 'Invalid dashboard ID.' }); return; }
      await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, async (tx) => {
        for (let i = 0; i < widgetIds.length; i++) {
          const wid = parseUuid(widgetIds[i]);
          if (wid) {
            await tx.update(dashboardWidgets).set({ position: i, updatedAt: new Date() }).where(and(eq(dashboardWidgets.id, wid), eq(dashboardWidgets.dashboardId, dashId)));
          }
        }
      });
      res.json({ ok: true });
    } catch (err) {
      next(err);
    }
  });

  router.post('/analytics/dashboards/:id/share', requireRole('owner', 'admin', 'manager'), async (req: Request, res: Response, next: NextFunction) => {
    try {
      const auth = req.auth!;
      const dashId = parseUuid(req.params.id);
      const password = String(req.body?.password || '').trim();
      if (!dashId || password.length < 4) { res.status(400).json({ error: 'Valid dashboard ID and password (min 4 chars) required.' }); return; }
      const rawToken = generateOpaqueToken(24);
      const [updated] = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, (tx) =>
        tx
          .update(dashboards)
          .set({
            shareTokenHash: sha256Hex(rawToken),
            sharePasswordHash: hashPassword(password),
            shareEnabled: true,
            shareExpiresAt: new Date(Date.now() + 30 * 86_400_000),
            updatedAt: new Date(),
          })
          .where(and(eq(dashboards.id, dashId), eq(dashboards.workspaceId, auth.workspaceId)))
          .returning({ id: dashboards.id })
      );
      if (!updated) { res.status(404).json({ error: 'Dashboard not found.' }); return; }
      res.json({ shareToken: rawToken, shareUrl: `/reports/share/${rawToken}` });
    } catch (err) {
      next(err);
    }
  });

  // Scheduled White-Label Executive PDF Reports
  router.post('/analytics/schedules', requireRole('owner', 'admin', 'manager'), async (req: Request, res: Response, next: NextFunction) => {
    try {
      const auth = req.auth!;
      const name = String(req.body?.name || 'Executive Summary').trim();
      const cadence = req.body?.cadence === 'monthly' ? 'monthly' : 'weekly';
      const recipients = Array.isArray(req.body?.recipients)
        ? req.body.recipients.map(String).filter((e: string) => e.includes('@'))
        : [];
      const [schedule] = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, (tx) =>
        tx
          .insert(reportSchedules)
          .values({
            workspaceId: auth.workspaceId,
            dashboardId: parseUuid(req.body?.dashboardId),
            name,
            cadence,
            recipientsJson: recipients,
            dateRangeDays: Math.max(1, Math.min(365, Number(req.body?.dateRangeDays || 30))),
          })
          .returning()
      );
      res.status(201).json({ schedule });
    } catch (err) {
      next(err);
    }
  });

  router.post('/analytics/schedules/:id/run', requireRole('owner', 'admin', 'manager'), async (req: Request, res: Response, next: NextFunction) => {
    try {
      const auth = req.auth!;
      const schedId = parseUuid(req.params.id);
      if (!schedId) { res.status(400).json({ error: 'Invalid schedule ID.' }); return; }
      const [sched] = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, (tx) =>
        tx.select().from(reportSchedules).where(and(eq(reportSchedules.id, schedId), eq(reportSchedules.workspaceId, auth.workspaceId))).limit(1)
      );
      if (!sched) { res.status(404).json({ error: 'Schedule not found.' }); return; }

      const sysDb = getSystemDb();
      const [ws] = await sysDb.select().from(workspaces).where(eq(workspaces.id, auth.workspaceId)).limit(1);
      const [ag] = ws ? await sysDb.select().from(agencies).where(eq(agencies.id, ws.agencyId)).limit(1) : [];
      const analytics = await computeWorkspaceAnalytics({
        workspaceId: auth.workspaceId,
        days: sched.dateRangeDays,
        model: 'position_based',
      });

      const pdf = await generateExecutivePdfReport({
        title: sched.name,
        workspaceName: ws?.name || 'Workspace',
        brandName: ag?.brandName || ag?.name || 'LeadPulse',
        accentColor: ag?.brandAccentColor || '#2563eb',
        dateRangeDays: sched.dateRangeDays,
        attributionModel: 'position_based',
        kpis: [
          { label: 'Leads', value: String(analytics.summary.leadsCount), delta: `${analytics.summary.leadsDeltaPct ?? 0}% vs prior` },
          { label: 'Revenue', value: `$${(analytics.summary.revenueCents / 100).toFixed(2)}`, delta: `${analytics.summary.revenueDeltaPct ?? 0}% vs prior` },
          { label: 'Ad Spend', value: `$${(analytics.summary.spendCents / 100).toFixed(2)}` },
          { label: 'ROAS', value: analytics.summary.roas === null ? '—' : `${analytics.summary.roas}x` },
        ],
        campaigns: analytics.attribution.map((r) => ({
          campaign: r.campaign,
          source: r.source,
          revenue: `$${(r.revenueCents / 100).toFixed(2)}`,
          spend: `$${(r.spendCents / 100).toFixed(2)}`,
          roas: r.roas === null ? '—' : `${r.roas}x`,
        })),
      });

      const [run] = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, async (tx) => {
        const [r] = await tx
          .insert(reportRuns)
          .values({
            workspaceId: auth.workspaceId,
            scheduleId: sched.id,
            dashboardId: sched.dashboardId,
            status: 'completed',
            pdfObjectKey: `workspaces/${auth.workspaceId}/reports/${sched.id}-${Date.now()}.pdf`,
            pdfSha256: pdf.sha256,
            emailedToJson: sched.recipientsJson || [],
          })
          .returning();
        await tx.update(reportSchedules).set({ lastRunAt: new Date() }).where(eq(reportSchedules.id, sched.id));
        return [r];
      });
      reportPdfCache.set(run.id, pdf.bytes);

      for (const to of sched.recipientsJson || []) {
        await getEmailProviderAdapter('dev_sink').send({
          stream: 'transactional',
          from: 'reports@leadpulse.local',
          to,
          subject: `${sched.name} — ${ws?.name || 'LeadPulse'}`,
          text: `Your scheduled white-label executive PDF report is ready (SHA-256: ${pdf.sha256}).`,
          html: `<p>Your scheduled white-label report <strong>${escHtml(sched.name)}</strong> is ready.</p><p>SHA-256: <code>${pdf.sha256}</code></p>`,
        });
      }

      res.status(201).json({ run, renderer: pdf.renderer });
    } catch (err) {
      next(err);
    }
  });

  router.get('/analytics/runs/:runId/pdf', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const auth = req.auth!;
      const runId = parseUuid(req.params.runId);
      if (!runId) { res.status(400).send('Invalid ID'); return; }
      const [run] = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, (tx) =>
        tx.select({ id: reportRuns.id }).from(reportRuns).where(and(eq(reportRuns.id, runId), eq(reportRuns.workspaceId, auth.workspaceId))).limit(1)
      );
      if (!run) { res.status(404).send('Report run not found.'); return; }
      const buf = reportPdfCache.get(runId);
      if (!buf) { res.status(404).send('PDF not in cache.'); return; }
      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader('Content-Disposition', `attachment; filename="report-${runId}.pdf"`);
      res.send(buf);
    } catch (err) {
      next(err);
    }
  });

  return router;
}
