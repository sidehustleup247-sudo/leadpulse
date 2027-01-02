import { Router, type NextFunction, type Request, type Response } from 'express';
import { and, desc, eq, gte, isNull, sql } from 'drizzle-orm';
import { z } from 'zod';
import { decryptSecret } from '../crypto.js';
import { withTenantDb } from '../db/index.js';
import {
  activities,
  businessFootprints,
  companies,
  contacts,
  enrichmentProviders,
  footprintSourcesLog,
  intentSignals,
  prospects,
  signalMonitors,
  socialDmConnections,
  socialHashtagQuota,
} from '../db/schema.js';
import { getEnv } from '../env.js';
import { domainEvents } from '../events.js';
import { requireAuth, requireRole } from '../middleware/auth.js';
import { debitWorkspaceWalletAtomic, InsufficientWalletBalanceError } from '../sms/service.js';
import { analyzeIntentSignalWithAi, pickConfiguredAiProvider, summarizeFootprintWithAi } from '../discovery/ai-analyzer.js';
import { buildPublicBusinessFootprint, normalizeCanonicalDomain } from '../discovery/footprint.js';
import {
  dedupeSignals,
  evaluateIgHashtagQuota,
  IG_HASHTAG_ROLLING_LIMIT,
  IG_HASHTAG_WINDOW_DAYS,
  listDiscoverySourceStatuses,
  normalizeHashtag,
  runDiscoveryConnector,
  type DiscoveryPlatformId,
} from '../discovery/sources.js';
import { SsrfBlockedError } from '../discovery/ssrf.js';

const uuidParam = z.string().uuid();
const parseUuid = (v: unknown) => {
  const r = uuidParam.safeParse(v);
  return r.success ? r.data : null;
};

const VALID_PLATFORMS = [
  'meta_connected',
  'meta_ad_library',
  'instagram_hashtags',
  'social_search_index',
  'youtube',
  'reddit',
  'x_api',
  'threads',
  'hackernews',
  'tiktok',
  'linkedin',
] as const;

const monitorCreateSchema = z.object({
  name: z.string().trim().min(1).max(120),
  keywords: z.array(z.string().trim().min(1).max(80)).min(1).max(20),
  hashtags: z.array(z.string().trim().min(1).max(64)).max(30).optional().default([]),
  excludedTerms: z.array(z.string().trim().min(1).max(60)).max(20).optional().default([]),
  locations: z.array(z.string().trim().min(1).max(80)).max(10).optional().default([]),
  enabledSources: z.array(z.enum(VALID_PLATFORMS)).min(1).max(11).optional().default(['hackernews']),
  schedule: z.enum(['manual', 'hourly', 'daily']).optional().default('manual'),
  active: z.boolean().optional().default(true),
});

const monitorPatchSchema = monitorCreateSchema.partial();

const FOOTPRINT_CACHE_TTL_MS = 7 * 86_400_000; // 7 days

export function createDiscoveryAdminRouter(
  apiRateLimit: (req: Request, res: Response, next: NextFunction) => void | Promise<void>
) {
  const router = Router();
  router.use(apiRateLimit, requireAuth);

  // 1. Source Statuses + 7-day IG Hashtag Quota + AI/Enrichment Readiness
  router.get('/discovery/sources', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const auth = req.auth!;
      const windowStart = new Date(Date.now() - IG_HASHTAG_WINDOW_DAYS * 86_400_000);
      const data = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, async (tx) => {
        const metaConns = await tx
          .select()
          .from(socialDmConnections)
          .where(eq(socialDmConnections.workspaceId, auth.workspaceId));
        const hasMetaToken = metaConns.some((c) => (c.provider === 'facebook' || c.provider === 'instagram') && Boolean(c.accessTokenEncrypted));
        const hasIgBiz = metaConns.some((c) => Boolean(c.igBusinessId) && Boolean(c.accessTokenEncrypted));

        const provs = await tx
          .select({ provider: enrichmentProviders.provider, hasKey: sql<boolean>`${enrichmentProviders.apiKeyEncrypted} IS NOT NULL` })
          .from(enrichmentProviders)
          .where(eq(enrichmentProviders.workspaceId, auth.workspaceId));
        const hasEnrichByok = provs.some((p) => p.hasKey && ['apollo', 'hunter', 'clearbit'].includes(p.provider)) || Boolean((process.env.PDL_API_KEY || '').trim());

        const quotaRows = await tx
          .select({ hashtag: socialHashtagQuota.hashtag, firstUsedAt: socialHashtagQuota.firstUsedAt })
          .from(socialHashtagQuota)
          .where(and(eq(socialHashtagQuota.workspaceId, auth.workspaceId), gte(socialHashtagQuota.firstUsedAt, windowStart)));

        const uniqueTags = [...new Set(quotaRows.map((q) => normalizeHashtag(q.hashtag)).filter(Boolean))];
        return {
          hasMetaToken,
          hasIgBiz,
          hasEnrichByok,
          usedHashtags: uniqueTags,
        };
      });

      const aiCfg = pickConfiguredAiProvider(process.env);
      res.json({
        sources: listDiscoverySourceStatuses({
          env: process.env,
          hasMetaConnectedToken: data.hasMetaToken,
          hasIgBusinessAccount: data.hasIgBiz,
          hasEnrichmentByok: data.hasEnrichByok,
        }),
        igHashtagQuota: {
          used: data.usedHashtags.length,
          limit: IG_HASHTAG_ROLLING_LIMIT,
          remaining: Math.max(0, IG_HASHTAG_ROLLING_LIMIT - data.usedHashtags.length),
          windowDays: IG_HASHTAG_WINDOW_DAYS,
          tags: data.usedHashtags,
        },
        aiConfigured: Boolean(aiCfg),
        aiProvider: aiCfg?.provider || null,
        complianceNote:
          'Uses only official APIs, authorized OAuth tokens, public business websites respecting robots.txt, and licensed search/enrichment APIs. Never scrapes private groups or personal profiles.',
      });
    } catch (err) {
      next(err);
    }
  });

  // 2. Signal Monitors CRUD
  router.get('/discovery/monitors', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const auth = req.auth!;
      const rows = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, (tx) =>
        tx.select().from(signalMonitors).where(eq(signalMonitors.workspaceId, auth.workspaceId)).orderBy(desc(signalMonitors.createdAt))
      );
      res.json({ monitors: rows });
    } catch (err) {
      next(err);
    }
  });

  router.post('/discovery/monitors', requireRole('owner', 'admin', 'manager', 'agent'), async (req: Request, res: Response, next: NextFunction) => {
    try {
      const parsed = monitorCreateSchema.safeParse(req.body);
      if (!parsed.success) return void res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid monitor.' });
      const d = parsed.data;
      const auth = req.auth!;
      const cleanTags = [...new Set(d.hashtags.map(normalizeHashtag).filter(Boolean))];
      const [monitor] = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, (tx) =>
        tx
          .insert(signalMonitors)
          .values({
            workspaceId: auth.workspaceId,
            name: d.name,
            keywordsJson: d.keywords,
            hashtagsJson: cleanTags,
            excludedTermsJson: d.excludedTerms,
            locationsJson: d.locations,
            enabledSourcesJson: d.enabledSources,
            schedule: d.schedule,
            active: d.active,
          })
          .returning()
      );
      res.status(201).json({ monitor });
    } catch (err) {
      next(err);
    }
  });

  router.patch('/discovery/monitors/:id', requireRole('owner', 'admin', 'manager', 'agent'), async (req: Request, res: Response, next: NextFunction) => {
    try {
      const id = parseUuid(req.params.id);
      if (!id) return void res.status(400).json({ error: 'Invalid monitor id.' });
      const parsed = monitorPatchSchema.safeParse(req.body);
      if (!parsed.success) return void res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid update.' });
      const d = parsed.data;
      const auth = req.auth!;
      const [updated] = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, (tx) =>
        tx
          .update(signalMonitors)
          .set({
            ...(d.name !== undefined ? { name: d.name } : {}),
            ...(d.keywords !== undefined ? { keywordsJson: d.keywords } : {}),
            ...(d.hashtags !== undefined ? { hashtagsJson: [...new Set(d.hashtags.map(normalizeHashtag).filter(Boolean))] } : {}),
            ...(d.excludedTerms !== undefined ? { excludedTermsJson: d.excludedTerms } : {}),
            ...(d.locations !== undefined ? { locationsJson: d.locations } : {}),
            ...(d.enabledSources !== undefined ? { enabledSourcesJson: d.enabledSources } : {}),
            ...(d.schedule !== undefined ? { schedule: d.schedule } : {}),
            ...(d.active !== undefined ? { active: d.active } : {}),
            updatedAt: new Date(),
          })
          .where(and(eq(signalMonitors.id, id), eq(signalMonitors.workspaceId, auth.workspaceId)))
          .returning()
      );
      if (!updated) return void res.status(404).json({ error: 'Monitor not found.' });
      res.json({ monitor: updated });
    } catch (err) {
      next(err);
    }
  });

  router.delete('/discovery/monitors/:id', requireRole('owner', 'admin', 'manager'), async (req: Request, res: Response, next: NextFunction) => {
    try {
      const id = parseUuid(req.params.id);
      if (!id) return void res.status(400).json({ error: 'Invalid monitor id.' });
      const auth = req.auth!;
      await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, (tx) =>
        tx.delete(signalMonitors).where(and(eq(signalMonitors.id, id), eq(signalMonitors.workspaceId, auth.workspaceId)))
      );
      res.json({ ok: true });
    } catch (err) {
      next(err);
    }
  });

  // 3. Run Monitor Now (honest connector status + IG 30/7d quota + optional AI intent scoring + dedupe)
  router.post('/discovery/monitors/:id/run', requireRole('owner', 'admin', 'manager', 'agent'), async (req: Request, res: Response, next: NextFunction) => {
    try {
      const id = parseUuid(req.params.id);
      if (!id) return void res.status(400).json({ error: 'Invalid monitor id.' });
      const auth = req.auth!;
      const encKey = getEnv().ENCRYPTION_MASTER_KEY;

      const prep = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, async (tx) => {
        const [monitor] = await tx
          .select()
          .from(signalMonitors)
          .where(and(eq(signalMonitors.id, id), eq(signalMonitors.workspaceId, auth.workspaceId)))
          .limit(1);
        if (!monitor) return null;
        const metaConns = await tx
          .select()
          .from(socialDmConnections)
          .where(eq(socialDmConnections.workspaceId, auth.workspaceId));
        const fbConn = metaConns.find((c) => c.provider === 'facebook' && c.accessTokenEncrypted) || metaConns.find((c) => c.provider === 'instagram' && c.accessTokenEncrypted);
        const igConn = metaConns.find((c) => c.igBusinessId && c.accessTokenEncrypted);

        let allowedIgHashtags: string[] = [];
        let quotaInfo: { activeUsedCount: number; remaining: number; blockedByQuota: string[] } | null = null;
        if (monitor.enabledSourcesJson.includes('instagram_hashtags') && igConn?.igBusinessId) {
          const windowStart = new Date(Date.now() - IG_HASHTAG_WINDOW_DAYS * 86_400_000);
          const existing = await tx
            .select({ hashtag: socialHashtagQuota.hashtag, firstUsedAt: socialHashtagQuota.firstUsedAt })
            .from(socialHashtagQuota)
            .where(and(eq(socialHashtagQuota.workspaceId, auth.workspaceId), eq(socialHashtagQuota.igUserId, igConn.igBusinessId), gte(socialHashtagQuota.firstUsedAt, windowStart)));
          const q = evaluateIgHashtagQuota({ existing, requested: monitor.hashtagsJson || [] });
          allowedIgHashtags = q.allowedToQuery;
          quotaInfo = { activeUsedCount: q.activeUsedCount, remaining: q.remaining, blockedByQuota: q.blockedByQuota };
          for (const tag of q.newlyConsumed) {
            await tx
              .insert(socialHashtagQuota)
              .values({ workspaceId: auth.workspaceId, igUserId: igConn.igBusinessId, hashtag: tag, firstUsedAt: new Date() })
              .onConflictDoUpdate({
                target: [socialHashtagQuota.workspaceId, socialHashtagQuota.igUserId, socialHashtagQuota.hashtag],
                set: { firstUsedAt: new Date() },
              });
          }
        }
        return { monitor, fbConn, igConn, allowedIgHashtags, quotaInfo };
      });

      if (!prep) return void res.status(404).json({ error: 'Monitor not found.' });

      let metaToken: string | null = null;
      if (prep.fbConn?.accessTokenEncrypted) {
        try { metaToken = decryptSecret(prep.fbConn.accessTokenEncrypted, encKey); } catch { metaToken = null; }
      }
      let igToken: string | null = null;
      if (prep.igConn?.accessTokenEncrypted) {
        try { igToken = decryptSecret(prep.igConn.accessTokenEncrypted, encKey); } catch { igToken = null; }
      }

      const sourceResults = [];
      const collected = [];
      for (const src of (prep.monitor.enabledSourcesJson || []) as DiscoveryPlatformId[]) {
        const resRun = await runDiscoveryConnector({
          platform: src,
          keywords: prep.monitor.keywordsJson || [],
          hashtags: prep.monitor.hashtagsJson || [],
          excludedTerms: prep.monitor.excludedTermsJson || [],
          locations: prep.monitor.locationsJson || [],
          env: process.env,
          metaToken: src === 'instagram_hashtags' ? igToken : metaToken,
          metaPageId: prep.fbConn?.externalPageId || null,
          igBusinessId: prep.igConn?.igBusinessId || null,
          allowedIgHashtags: prep.allowedIgHashtags,
        });
        sourceResults.push({ platform: src, status: resRun.status, count: resRun.signals.length, note: resRun.note });
        collected.push(...resRun.signals);
      }

      const deduped = dedupeSignals(collected);
      const insertedRows: Array<typeof intentSignals.$inferSelect> = [];
      const highIntentEvents: Array<typeof intentSignals.$inferSelect> = [];
      const runAiScoring = Boolean(req.body?.scoreWithAi !== false && pickConfiguredAiProvider(process.env));
      let aiScoredCount = 0;

      for (const item of deduped) {
        let aiScore: number | null = null;
        let aiLabel: string | null = null;
        let aiReason = '';
        let aiDraftOutreach = '';

        if (runAiScoring && aiScoredCount < 8) {
          try {
            const aiRes = await analyzeIntentSignalWithAi({
              platform: item.sourcePlatform,
              authorHandle: item.authorHandle,
              snippet: item.snippet,
              monitorKeywords: prep.monitor.keywordsJson || [],
              env: process.env,
            });
            if (aiRes.analysis) {
              aiScore = aiRes.analysis.score;
              aiLabel = aiRes.analysis.label;
              aiReason = aiRes.analysis.reason;
              aiDraftOutreach = aiRes.analysis.draftOutreach;
              aiScoredCount++;
              if (aiRes.costMicros > 0) {
                await debitWorkspaceWalletAtomic({
                  actorUserId: auth.userId,
                  workspaceId: auth.workspaceId,
                  amountMicros: aiRes.costMicros,
                  unit: 'ai_tokens',
                  unitsCount: 1,
                  description: `Social discovery intent analysis (${item.sourcePlatform})`,
                }).catch((e) => {
                  if (!(e instanceof InsufficientWalletBalanceError)) console.warn('[discovery] wallet debit warning:', e.message);
                });
              }
            }
          } catch {
            // Leave score null honestly on transient AI failure
          }
        }

        const inserted = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, (tx) =>
          tx
            .insert(intentSignals)
            .values({
              workspaceId: auth.workspaceId,
              monitorId: prep.monitor.id,
              sourcePlatform: item.sourcePlatform,
              sourceMethod: item.sourceMethod,
              externalId: item.externalId,
              authorHandle: item.authorHandle,
              sourceUrl: item.sourceUrl,
              snippet: item.snippet,
              publishedAt: item.publishedAt ? new Date(item.publishedAt) : null,
              matchedKeywordsJson: item.matchedKeywords,
              aiIntentScore: aiScore,
              aiIntentLabel: aiLabel,
              aiReason,
              aiDraftOutreach,
              status: 'new',
            })
            .onConflictDoNothing({
              target: [intentSignals.workspaceId, intentSignals.sourcePlatform, intentSignals.externalId],
            })
            .returning()
        );
        if (inserted.length > 0) {
          insertedRows.push(inserted[0]);
          if (inserted[0].aiIntentScore !== null && inserted[0].aiIntentScore >= 75) {
            highIntentEvents.push(inserted[0]);
          }
        }
      }

      await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, (tx) =>
        tx.update(signalMonitors).set({ lastRunAt: new Date(), updatedAt: new Date() }).where(eq(signalMonitors.id, prep.monitor.id))
      );

      // Emit workflow alert event ONLY (never auto-spam DMs or emails!)
      for (const sig of highIntentEvents) {
        await domainEvents.emit({
          type: 'intent_signal.high',
          workspaceId: auth.workspaceId,
          actorUserId: auth.userId,
          entityType: 'intent_signal',
          entityId: sig.id,
          payload: {
            platform: sig.sourcePlatform,
            authorHandle: sig.authorHandle,
            sourceUrl: sig.sourceUrl,
            score: sig.aiIntentScore,
            reason: sig.aiReason,
          },
        });
      }

      res.json({
        ok: true,
        fetchedCount: deduped.length,
        newInsertedCount: insertedRows.length,
        aiScoredCount,
        aiConfigured: Boolean(pickConfiguredAiProvider(process.env)),
        highIntentAlertsEmitted: highIntentEvents.length,
        quotaInfo: prep.quotaInfo,
        sourceResults,
      });
    } catch (err) {
      next(err);
    }
  });

  // 4. Signal Feed & Actions
  router.get('/discovery/signals', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const auth = req.auth!;
      const platform = String(req.query.platform || '').trim();
      const status = String(req.query.status || '').trim();
      const label = String(req.query.label || '').trim();
      const monitorId = parseUuid(req.query.monitorId);

      const rows = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, (tx) => {
        const conds = [eq(intentSignals.workspaceId, auth.workspaceId)];
        if (platform && platform !== 'all') conds.push(eq(intentSignals.sourcePlatform, platform));
        if (status && status !== 'all') conds.push(eq(intentSignals.status, status));
        if (label && label !== 'all') conds.push(eq(intentSignals.aiIntentLabel, label));
        if (monitorId) conds.push(eq(intentSignals.monitorId, monitorId));
        return tx
          .select()
          .from(intentSignals)
          .where(and(...conds))
          .orderBy(desc(intentSignals.createdAt))
          .limit(120);
      });
      res.json({ signals: rows });
    } catch (err) {
      next(err);
    }
  });

  router.post('/discovery/signals/:id/action', requireRole('owner', 'admin', 'manager', 'agent'), async (req: Request, res: Response, next: NextFunction) => {
    try {
      const id = parseUuid(req.params.id);
      const action = String(req.body?.action || '');
      if (!id || !['save', 'dismiss', 'promote'].includes(action)) {
        return void res.status(400).json({ error: 'Valid signal id and action (save | dismiss | promote) required.' });
      }
      const auth = req.auth!;
      const result = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, async (tx) => {
        const [sig] = await tx
          .select()
          .from(intentSignals)
          .where(and(eq(intentSignals.id, id), eq(intentSignals.workspaceId, auth.workspaceId)))
          .limit(1);
        if (!sig) return null;

        if (action === 'save' || action === 'dismiss') {
          const [upd] = await tx
            .update(intentSignals)
            .set({ status: action === 'save' ? 'saved' : 'dismissed', updatedAt: new Date() })
            .where(eq(intentSignals.id, sig.id))
            .returning();
          return { signal: upd, contact: null };
        }

        // Promote to CRM Contact (+ immutable activity note citing public source URL!)
        let contactId = sig.linkedContactId;
        if (!contactId) {
          const handleLabel = sig.authorHandle || `${sig.sourcePlatform} lead`;
          const [newContact] = await tx
            .insert(contacts)
            .values({
              workspaceId: auth.workspaceId,
              fullName: handleLabel.slice(0, 120),
              source: `Social Discovery (${sig.sourcePlatform})`,
              status: 'New',
              notes: `${sig.snippet.slice(0, 400)}${sig.sourceUrl ? `\nSource: ${sig.sourceUrl}` : ''}`,
              customFieldsJson: {
                discoveryPlatform: sig.sourcePlatform,
                discoveryMethod: sig.sourceMethod,
                discoveryUrl: sig.sourceUrl,
              },
            })
            .returning();
          contactId = newContact.id;
          await tx.insert(activities).values({
            workspaceId: auth.workspaceId,
            contactId,
            activityType: 'note',
            summary: `Promoted public intent signal from ${sig.sourcePlatform} (${sig.sourceMethod}).`,
            payloadJson: { signalId: sig.id, sourceUrl: sig.sourceUrl },
          });
        }
        const [upd] = await tx
          .update(intentSignals)
          .set({ status: 'promoted', linkedContactId: contactId, updatedAt: new Date() })
          .where(eq(intentSignals.id, sig.id))
          .returning();
        return { signal: upd, contactId };
      });
      if (!result) return void res.status(404).json({ error: 'Signal not found.' });
      res.json(result);
    } catch (err) {
      next(err);
    }
  });

  router.post('/discovery/signals/:id/draft-outreach', requireRole('owner', 'admin', 'manager', 'agent'), async (req: Request, res: Response, next: NextFunction) => {
    try {
      const id = parseUuid(req.params.id);
      if (!id) return void res.status(400).json({ error: 'Invalid signal id.' });
      const auth = req.auth!;
      const [sig] = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, (tx) =>
        tx.select().from(intentSignals).where(and(eq(intentSignals.id, id), eq(intentSignals.workspaceId, auth.workspaceId))).limit(1)
      );
      if (!sig) return void res.status(404).json({ error: 'Signal not found.' });

      const aiRes = await analyzeIntentSignalWithAi({
        platform: sig.sourcePlatform,
        authorHandle: sig.authorHandle,
        snippet: sig.snippet,
        monitorKeywords: sig.matchedKeywordsJson || [],
        env: process.env,
      });
      if (!aiRes.configured || !aiRes.analysis) {
        return void res.json({ configured: false, note: aiRes.note, signal: sig });
      }
      const [upd] = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, (tx) =>
        tx
          .update(intentSignals)
          .set({
            aiIntentScore: aiRes.analysis!.score,
            aiIntentLabel: aiRes.analysis!.label,
            aiReason: aiRes.analysis!.reason,
            aiDraftOutreach: aiRes.analysis!.draftOutreach,
            updatedAt: new Date(),
          })
          .where(eq(intentSignals.id, sig.id))
          .returning()
      );
      res.json({ configured: true, note: aiRes.note, signal: upd });
    } catch (err) {
      next(err);
    }
  });

  // 5. Public Business Footprint + Provenance + GDPR/DPDP Opt-Out / Erasure
  router.get('/discovery/footprints/:entityType/:entityId', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const entityType = String(req.params.entityType || '');
      const entityId = parseUuid(req.params.entityId);
      if (!['prospect', 'contact', 'company'].includes(entityType) || !entityId) {
        return void res.status(400).json({ error: 'Valid entityType (prospect|contact|company) and entityId UUID required.' });
      }
      const auth = req.auth!;
      const data = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, async (tx) => {
        const [footprint] = await tx
          .select()
          .from(businessFootprints)
          .where(and(eq(businessFootprints.workspaceId, auth.workspaceId), eq(businessFootprints.entityType, entityType), eq(businessFootprints.entityId, entityId)))
          .limit(1);
        const provenance = await tx
          .select()
          .from(footprintSourcesLog)
          .where(and(eq(footprintSourcesLog.workspaceId, auth.workspaceId), eq(footprintSourcesLog.entityType, entityType), eq(footprintSourcesLog.entityId, entityId)))
          .orderBy(desc(footprintSourcesLog.fetchedAt))
          .limit(100);
        return { footprint: footprint || null, provenance };
      });
      res.json(data);
    } catch (err) {
      next(err);
    }
  });

  router.post('/discovery/footprints/:entityType/:entityId/scan', requireRole('owner', 'admin', 'manager', 'agent'), async (req: Request, res: Response, next: NextFunction) => {
    try {
      const entityType = String(req.params.entityType || '') as 'prospect' | 'contact' | 'company';
      const entityId = parseUuid(req.params.entityId);
      if (!['prospect', 'contact', 'company'].includes(entityType) || !entityId) {
        return void res.status(400).json({ error: 'Valid entityType and entityId UUID required.' });
      }
      const auth = req.auth!;
      const force = Boolean(req.body?.force);

      const prep = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, async (tx) => {
        const [existingFp] = await tx
          .select()
          .from(businessFootprints)
          .where(and(eq(businessFootprints.workspaceId, auth.workspaceId), eq(businessFootprints.entityType, entityType), eq(businessFootprints.entityId, entityId)))
          .limit(1);
        let website = String(req.body?.website || '').trim();
        let businessName = String(req.body?.businessName || '').trim();

        if (entityType === 'prospect') {
          const [p] = await tx.select().from(prospects).where(and(eq(prospects.id, entityId), eq(prospects.workspaceId, auth.workspaceId))).limit(1);
          if (!p) return { notFound: true as const };
          website = website || p.website || p.domain || '';
          businessName = businessName || p.name;
        } else if (entityType === 'company') {
          const [co] = await tx.select().from(companies).where(and(eq(companies.id, entityId), eq(companies.workspaceId, auth.workspaceId))).limit(1);
          if (!co) return { notFound: true as const };
          website = website || co.website || co.domain || '';
          businessName = businessName || co.name;
        } else {
          const [ct] = await tx.select().from(contacts).where(and(eq(contacts.id, entityId), eq(contacts.workspaceId, auth.workspaceId), isNull(contacts.deletedAt))).limit(1);
          if (!ct) return { notFound: true as const };
          const emailDom = ct.email?.includes('@') ? ct.email.split('@')[1] : '';
          const cf = (ct.customFieldsJson || {}) as Record<string, unknown>;
          website = website || String(cf.website || '') || (emailDom && !/^(gmail|yahoo|outlook|hotmail|icloud)\./i.test(emailDom) ? emailDom : '');
          businessName = businessName || ct.fullName;
        }
        return { notFound: false as const, existingFp: existingFp || null, website, businessName };
      });

      if (prep.notFound) return void res.status(404).json({ error: `${entityType} not found.` });
      if (prep.existingFp?.optOutFlag) {
        return void res.status(409).json({ error: 'Footprint scanning is disabled for this entity (opt-out active).' });
      }
      if (
        !force &&
        prep.existingFp?.lastEnrichedAt &&
        Date.now() - new Date(prep.existingFp.lastEnrichedAt).getTime() < FOOTPRINT_CACHE_TTL_MS
      ) {
        return void res.json({ cached: true, footprint: prep.existingFp });
      }

      const domain = normalizeCanonicalDomain(prep.website);
      if (!domain) {
        return void res.status(400).json({ error: 'No business website/domain found on this record. Pass a website URL to scan.' });
      }

      const built = await buildPublicBusinessFootprint({
        websiteOrDomain: domain,
        businessName: prep.businessName,
        env: process.env,
      });

      const aiSum = await summarizeFootprintWithAi({
        domain: built.canonicalDomain,
        activeAdsCount: built.activeAdsCount,
        techStack: built.techStack,
        profiles: built.publicProfiles,
        env: process.env,
      });

      const saved = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, async (tx) => {
        const [fp] = await tx
          .insert(businessFootprints)
          .values({
            workspaceId: auth.workspaceId,
            entityType,
            entityId,
            canonicalDomain: built.canonicalDomain,
            publicProfilesJson: built.publicProfiles,
            activeAdsCount: built.activeAdsCount,
            techStackJson: built.techStack,
            publicContactsJson: built.publicContacts,
            companySignalsJson: built.companySignals,
            aiSummary: aiSum.summary,
            aiIcebreaker: aiSum.icebreaker,
            lastEnrichedAt: new Date(),
            optOutFlag: false,
            updatedAt: new Date(),
          })
          .onConflictDoUpdate({
            target: [businessFootprints.workspaceId, businessFootprints.entityType, businessFootprints.entityId],
            set: {
              canonicalDomain: built.canonicalDomain,
              publicProfilesJson: built.publicProfiles,
              activeAdsCount: built.activeAdsCount,
              techStackJson: built.techStack,
              publicContactsJson: built.publicContacts,
              companySignalsJson: built.companySignals,
              aiSummary: aiSum.summary,
              aiIcebreaker: aiSum.icebreaker,
              lastEnrichedAt: new Date(),
              updatedAt: new Date(),
            },
          })
          .returning();

        for (const pLog of built.provenance) {
          await tx.insert(footprintSourcesLog).values({
            workspaceId: auth.workspaceId,
            entityType,
            entityId,
            field: pLog.field,
            valuePreview: pLog.valuePreview.slice(0, 240),
            sourceProvider: pLog.sourceProvider,
            sourceUrl: pLog.sourceUrl,
            confidence: pLog.confidence.toFixed(2),
            legalBasis: pLog.legalBasis,
            fetchedAt: new Date(pLog.fetchedAt),
          });
        }
        const provenance = await tx
          .select()
          .from(footprintSourcesLog)
          .where(and(eq(footprintSourcesLog.workspaceId, auth.workspaceId), eq(footprintSourcesLog.entityType, entityType), eq(footprintSourcesLog.entityId, entityId)))
          .orderBy(desc(footprintSourcesLog.fetchedAt))
          .limit(100);
        return { footprint: fp, provenance };
      });

      res.json({
        cached: false,
        footprint: saved.footprint,
        provenance: saved.provenance,
        pagesFetched: built.pagesFetched,
        robotsBlocked: built.robotsBlocked,
        aiNote: aiSum.note,
      });
    } catch (err) {
      if (err instanceof SsrfBlockedError) {
        return void res.status(400).json({ error: err.message });
      }
      next(err);
    }
  });

  // Opt-out / GDPR / CCPA / India DPDP Right-to-Erasure on Footprint
  router.post('/discovery/footprints/:entityType/:entityId/opt-out', requireRole('owner', 'admin', 'manager', 'agent'), async (req: Request, res: Response, next: NextFunction) => {
    try {
      const entityType = String(req.params.entityType || '');
      const entityId = parseUuid(req.params.entityId);
      if (!['prospect', 'contact', 'company'].includes(entityType) || !entityId) {
        return void res.status(400).json({ error: 'Valid entityType and entityId UUID required.' });
      }
      const auth = req.auth!;
      const now = new Date();
      const fp = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, async (tx) => {
        await tx
          .delete(footprintSourcesLog)
          .where(and(eq(footprintSourcesLog.workspaceId, auth.workspaceId), eq(footprintSourcesLog.entityType, entityType), eq(footprintSourcesLog.entityId, entityId)));
        const [row] = await tx
          .insert(businessFootprints)
          .values({
            workspaceId: auth.workspaceId,
            entityType,
            entityId,
            canonicalDomain: '',
            publicProfilesJson: [],
            activeAdsCount: 0,
            techStackJson: [],
            publicContactsJson: [],
            companySignalsJson: [],
            aiSummary: '',
            aiIcebreaker: '',
            optOutFlag: true,
            optedOutAt: now,
            updatedAt: now,
          })
          .onConflictDoUpdate({
            target: [businessFootprints.workspaceId, businessFootprints.entityType, businessFootprints.entityId],
            set: {
              canonicalDomain: '',
              publicProfilesJson: [],
              activeAdsCount: 0,
              techStackJson: [],
              publicContactsJson: [],
              companySignalsJson: [],
              aiSummary: '',
              aiIcebreaker: '',
              optOutFlag: true,
              optedOutAt: now,
              updatedAt: now,
            },
          })
          .returning();
        return row;
      });
      res.json({ ok: true, optedOut: true, footprint: fp, message: 'Public footprint erased and blocked from future scans.' });
    } catch (err) {
      next(err);
    }
  });

  return router;
}
