import { Router, type NextFunction, type Request, type Response } from 'express';
import { and, asc, desc, eq, isNull } from 'drizzle-orm';
import { z } from 'zod';
import { encryptSecret, generateOpaqueToken, sha256Hex } from '../crypto.js';
import { getSystemDb, withTenantDb } from '../db/index.js';
import {
  mediaAssets,
  socialAccounts,
  socialPosts,
  socialQueues,
  workspaceMemberships,
} from '../db/schema.js';
import { getEnv } from '../env.js';
import { requireAuth, requireRole } from '../middleware/auth.js';
import { enqueueWorkspaceJob } from '../queue.js';
import {
  canScheduleOrPublishPost,
  executeSocialPostPublish,
  parseSocialPostsCsv,
  PLATFORM_LIMITS,
  resolveLocalDateTimeToUtc,
  SocialApprovalLockedError,
  validateSocialPostForPlatforms,
  type SocialPlatform,
} from '../social-planner/planner-service.js';

const uuidParam = z.string().uuid();
const parseUuid = (v: unknown) => {
  const r = uuidParam.safeParse(v);
  return r.success ? r.data : null;
};

function escHtml(s: string): string {
  return String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

const accountSchema = z.object({
  platform: z.enum(['facebook', 'instagram', 'linkedin', 'x', 'youtube', 'tiktok']),
  accountName: z.string().trim().min(1).max(120),
  externalAccountId: z.string().trim().min(1).max(160),
  accessToken: z.string().trim().optional(),
  refreshToken: z.string().trim().optional(),
});

const postCreateSchema = z.object({
  caption: z.string().trim().min(1).max(63_206),
  targetPlatforms: z.array(z.enum(['facebook', 'instagram', 'linkedin', 'x', 'youtube', 'tiktok'])).min(1),
  networkOverrides: z.record(z.object({ caption: z.string().optional(), hashtags: z.array(z.string()).optional() })).optional().default({}),
  mediaAssetIds: z.array(z.string().uuid()).max(10).optional().default([]),
  status: z.enum(['draft', 'needs_approval', 'scheduled']).default('draft'),
  scheduledDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  scheduledTime: z.string().regex(/^\d{2}:\d{2}$/).optional(),
  scheduledAt: z.string().datetime().optional(),
  timezone: z.string().trim().default('UTC'),
});

const queueSchema = z.object({
  name: z.string().trim().min(1).max(120),
  category: z.string().trim().max(80).default('General'),
  daysOfWeek: z.array(z.number().int().min(0).max(6)).min(1).default([1, 3, 5]),
  timesOfDay: z.array(z.string().regex(/^\d{2}:\d{2}$/)).min(1).default(['09:00']),
  timezone: z.string().trim().default('UTC'),
  targetPlatforms: z.array(z.enum(['facebook', 'instagram', 'linkedin', 'x', 'youtube', 'tiktok'])).default([]),
});

async function scheduleDelayedPublish(params: {
  postId: string;
  workspaceId: string;
  actorUserId: string;
  scheduledAt: Date | null;
  retrySuffix?: string;
}) {
  const delayMs = params.scheduledAt ? Math.max(0, params.scheduledAt.getTime() - Date.now()) : 0;
  try {
    await enqueueWorkspaceJob({
      workspaceId: params.workspaceId,
      actorUserId: params.actorUserId,
      jobType: 'social.post.publish',
      idempotencyKey: `social_pub:${params.postId}${params.retrySuffix ? `:${params.retrySuffix}` : ''}`,
      payload: { postId: params.postId },
      delayMs,
    });
  } catch (err) {
    console.warn('[social-planner] BullMQ enqueue deferred (Redis unavailable?):', err instanceof Error ? err.message : err);
  }
}

/**
 * Public Client Approval Link Router (/approve/post/:token + POST approve/reject).
 */
export function createSocialPlannerPublicRouter() {
  const router = Router();

  router.get('/approve/post/:token', async (req: Request, res: Response) => {
    const raw = String(req.params.token || '');
    const hash = sha256Hex(raw);
    const [post] = await getSystemDb()
      .select()
      .from(socialPosts)
      .where(eq(socialPosts.approvalTokenHash, hash))
      .limit(1);
    if (!post) {
      res.status(404).type('html').send('<!DOCTYPE html><html><body style="font-family:system-ui;padding:48px;text-align:center;"><h2>Approval link invalid or expired</h2></body></html>');
      return;
    }
    res.setHeader('Content-Security-Policy', "default-src 'self'; style-src 'unsafe-inline'; form-action 'self';");
    res.type('html').send(`<!DOCTYPE html>
<html lang="en"><head><meta charset="UTF-8"/><meta name="viewport" content="width=device-width,initial-scale=1"/>
<title>Approve Social Post — LeadPulse</title>
<style>
  body{margin:0;background:#F4F3F0;color:#181512;font-family:Inter,system-ui,sans-serif;padding:40px 16px;}
  .card{max-width:560px;margin:0 auto;background:#fff;border:1px solid #E6E3DC;border-radius:14px;padding:26px;box-shadow:0 8px 24px rgba(24,21,18,.08);}
  .pill{display:inline-block;background:#F1EFEA;padding:3px 9px;border-radius:999px;font-size:12px;margin-right:4px;font-weight:600;}
  .btn{padding:10px 16px;border-radius:8px;border:1px solid #D6D2CB;font-weight:600;cursor:pointer;}
  .btn-primary{background:#181512;color:#fff;border-color:#181512;}
  input,textarea{width:100%;box-sizing:border-box;padding:8px 10px;border:1px solid #D6D2CB;border-radius:8px;margin:6px 0 12px;font-family:inherit;}
</style></head>
<body><div class="card">
  <h1 style="margin:0 0 8px;font-size:1.3rem;">Client Post Approval</h1>
  <div style="margin-bottom:12px;">${(post.targetPlatformsJson || []).map((p) => `<span class="pill">${escHtml(p)}</span>`).join('')}</div>
  <div style="background:#FAF9F7;border:1px solid #E6E3DC;border-radius:10px;padding:14px;white-space:pre-wrap;line-height:1.5;margin-bottom:12px;">${escHtml(post.caption)}</div>
  <p style="font-size:0.84rem;color:#57534E;">Scheduled: <strong>${post.scheduledAt ? escHtml(new Date(post.scheduledAt).toUTCString()) : 'Unscheduled'}</strong> (${escHtml(post.timezone)}) · Status: <strong>${escHtml(post.status)}</strong></p>
  <form method="POST" action="/api/public/social-planner/approve/${escHtml(raw)}">
    <label style="font-size:0.82rem;font-weight:600;">Your Name</label>
    <input type="text" name="approverName" required placeholder="Jane Client" />
    <label style="font-size:0.82rem;font-weight:600;">Optional feedback</label>
    <textarea name="notes" rows="2" placeholder="Looks great, or suggest an edit..."></textarea>
    <div style="display:flex;gap:8px;flex-wrap:wrap;">
      <button type="submit" name="decision" value="approve" class="btn btn-primary">Approve &amp; Schedule</button>
      <button type="submit" name="decision" value="changes" class="btn">Request Changes</button>
    </div>
  </form>
</div></body></html>`);
  });

  router.post('/api/public/social-planner/approve/:token', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const hash = sha256Hex(String(req.params.token || ''));
      const approverName = String(req.body?.approverName || 'Client').trim().slice(0, 120);
      const notes = String(req.body?.notes || '').trim().slice(0, 500);
      const decision = String(req.body?.decision || 'approve');

      const sysDb = getSystemDb();
      const [post] = await sysDb.select().from(socialPosts).where(eq(socialPosts.approvalTokenHash, hash)).limit(1);
      if (!post) return void res.status(404).send('Invalid or expired approval link.');

      const approved = decision === 'approve';
      const nextStatus = approved ? (post.scheduledAt ? 'scheduled' : 'draft') : 'draft';
      await sysDb
        .update(socialPosts)
        .set({
          status: nextStatus,
          approvalBy: approved ? approverName : null,
          approvedAt: approved ? new Date() : null,
          approvalNotes: notes,
          approvalTokenHash: null,
          updatedAt: new Date(),
        })
        .where(eq(socialPosts.id, post.id));

      if (approved && post.scheduledAt) {
        const [owner] = await sysDb
          .select({ userId: workspaceMemberships.userId })
          .from(workspaceMemberships)
          .where(eq(workspaceMemberships.workspaceId, post.workspaceId))
          .orderBy(asc(workspaceMemberships.createdAt))
          .limit(1);
        if (owner) {
          await scheduleDelayedPublish({ postId: post.id, workspaceId: post.workspaceId, actorUserId: owner.userId, scheduledAt: post.scheduledAt });
        }
      }

      if (req.accepts('html') && !req.is('json')) {
        res.type('html').send(`<!DOCTYPE html><html><body style="font-family:system-ui;padding:48px;text-align:center;background:#F4F3F0;"><h2>${approved ? 'Post Approved & Scheduled!' : 'Changes Requested'}</h2><p>${escHtml(approverName)}, your response has been recorded.</p></body></html>`);
        return;
      }
      res.json({ ok: true, status: nextStatus, approvalBy: approved ? approverName : null });
    } catch (err) {
      next(err);
    }
  });

  return router;
}

/**
 * Authenticated Social Media Planner & Scheduler Admin Router.
 */
export function createSocialPlannerAdminRouter(
  apiRateLimit: (req: Request, res: Response, next: NextFunction) => void | Promise<void>
) {
  const router = Router();
  router.use(apiRateLimit, requireAuth);

  router.get('/social-planner/overview', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const auth = req.auth!;
      const data = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, async (tx) => {
        const [accounts, posts, queues, media] = await Promise.all([
          tx.select().from(socialAccounts).where(eq(socialAccounts.workspaceId, auth.workspaceId)).orderBy(asc(socialAccounts.platform)),
          tx.select().from(socialPosts).where(eq(socialPosts.workspaceId, auth.workspaceId)).orderBy(desc(socialPosts.scheduledAt), desc(socialPosts.createdAt)).limit(200),
          tx.select().from(socialQueues).where(eq(socialQueues.workspaceId, auth.workspaceId)).orderBy(asc(socialQueues.name)),
          tx.select({ id: mediaAssets.id, originalFilename: mediaAssets.originalFilename, mimeType: mediaAssets.mimeType }).from(mediaAssets).where(and(eq(mediaAssets.workspaceId, auth.workspaceId), isNull(mediaAssets.deletedAt))).orderBy(desc(mediaAssets.createdAt)).limit(50),
        ]);
        return {
          accounts: accounts.map((a) => ({
            id: a.id,
            platform: a.platform,
            accountName: a.accountName,
            externalAccountId: a.externalAccountId,
            hasToken: Boolean(a.accessTokenEncrypted),
            status: a.status,
            lastError: a.lastError,
          })),
          posts,
          queues,
          media,
          limits: PLATFORM_LIMITS,
        };
      });
      res.json(data);
    } catch (err) {
      next(err);
    }
  });

  router.post('/social-planner/accounts', requireRole('owner', 'admin', 'manager'), async (req: Request, res: Response, next: NextFunction) => {
    try {
      const parsed = accountSchema.safeParse(req.body);
      if (!parsed.success) return void res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid social account.' });
      const d = parsed.data;
      const auth = req.auth!;
      const encKey = getEnv().ENCRYPTION_MASTER_KEY;
      const isPartnerStub = d.platform === 'youtube' || d.platform === 'tiktok';
      const status = isPartnerStub ? 'pending_approval' : d.accessToken ? 'connected' : 'unconfigured';
      const encTok = d.accessToken ? encryptSecret(d.accessToken, encKey) : null;
      const encRef = d.refreshToken ? encryptSecret(d.refreshToken, encKey) : null;

      const [acct] = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, (tx) =>
        tx
          .insert(socialAccounts)
          .values({
            workspaceId: auth.workspaceId,
            platform: d.platform,
            accountName: d.accountName,
            externalAccountId: d.externalAccountId,
            accessTokenEncrypted: encTok,
            refreshTokenEncrypted: encRef,
            status,
            lastError: isPartnerStub ? 'Partner API approval required for direct publishing.' : null,
          })
          .onConflictDoUpdate({
            target: [socialAccounts.workspaceId, socialAccounts.platform, socialAccounts.externalAccountId],
            set: {
              accountName: d.accountName,
              ...(encTok ? { accessTokenEncrypted: encTok } : {}),
              ...(encRef ? { refreshTokenEncrypted: encRef } : {}),
              status,
              updatedAt: new Date(),
            },
          })
          .returning()
      );
      res.status(201).json({
        account: {
          id: acct.id, platform: acct.platform, accountName: acct.accountName,
          externalAccountId: acct.externalAccountId, hasToken: Boolean(acct.accessTokenEncrypted), status: acct.status,
        },
      });
    } catch (err) {
      next(err);
    }
  });

  router.delete('/social-planner/accounts/:id', requireRole('owner', 'admin', 'manager'), async (req: Request, res: Response, next: NextFunction) => {
    try {
      const id = parseUuid(req.params.id);
      if (!id) return void res.status(400).json({ error: 'Invalid account ID.' });
      const auth = req.auth!;
      await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, (tx) =>
        tx.delete(socialAccounts).where(and(eq(socialAccounts.id, id), eq(socialAccounts.workspaceId, auth.workspaceId)))
      );
      res.json({ ok: true });
    } catch (err) {
      next(err);
    }
  });

  router.post('/social-planner/posts', requireRole('owner', 'admin', 'manager', 'agent'), async (req: Request, res: Response, next: NextFunction) => {
    try {
      const parsed = postCreateSchema.safeParse(req.body);
      if (!parsed.success) return void res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid social post.' });
      const d = parsed.data;
      const checks = validateSocialPostForPlatforms({
        caption: d.caption,
        networkOverrides: d.networkOverrides,
        platforms: d.targetPlatforms as SocialPlatform[],
      });
      const blocking = checks.flatMap((c) => c.errors).filter((e) => !e.includes('media attachment') && !e.includes('video file'));
      if (blocking.length > 0 && d.status === 'scheduled') {
        return void res.status(400).json({ error: blocking.join(' '), validation: checks });
      }

      const scheduledAt = d.scheduledAt
        ? new Date(d.scheduledAt)
        : d.scheduledDate
        ? resolveLocalDateTimeToUtc(d.scheduledDate, d.scheduledTime || '09:00', d.timezone)
        : null;

      const auth = req.auth!;
      const [post] = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, (tx) =>
        tx
          .insert(socialPosts)
          .values({
            workspaceId: auth.workspaceId,
            caption: d.caption,
            networkOverridesJson: d.networkOverrides,
            targetPlatformsJson: d.targetPlatforms,
            mediaAssetIdsJson: d.mediaAssetIds,
            status: d.status,
            scheduledAt,
            timezone: d.timezone,
            publishIdempotencyKey: `sp_${generateOpaqueToken(12)}`,
          })
          .returning()
      );

      if (d.status === 'scheduled' && scheduledAt) {
        await scheduleDelayedPublish({ postId: post.id, workspaceId: auth.workspaceId, actorUserId: auth.userId, scheduledAt });
      }

      res.status(201).json({ post, validation: checks });
    } catch (err) {
      next(err);
    }
  });

  router.patch('/social-planner/posts/:id', requireRole('owner', 'admin', 'manager', 'agent'), async (req: Request, res: Response, next: NextFunction) => {
    try {
      const id = parseUuid(req.params.id);
      if (!id) return void res.status(400).json({ error: 'Invalid post ID.' });
      const auth = req.auth!;
      const [existing] = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, (tx) =>
        tx.select().from(socialPosts).where(and(eq(socialPosts.id, id), eq(socialPosts.workspaceId, auth.workspaceId))).limit(1)
      );
      if (!existing) return void res.status(404).json({ error: 'Post not found.' });

      if (req.body?.status === 'scheduled') {
        const lock = canScheduleOrPublishPost(existing);
        if (!lock.allowed) return void res.status(409).json({ error: lock.reason });
      }

      const updates: Record<string, unknown> = { updatedAt: new Date() };
      if (typeof req.body?.caption === 'string') updates.caption = req.body.caption.trim();
      if (req.body?.scheduledAt) updates.scheduledAt = new Date(req.body.scheduledAt);
      if (typeof req.body?.timezone === 'string') updates.timezone = req.body.timezone;
      if (['draft', 'needs_approval', 'scheduled'].includes(String(req.body?.status || ''))) {
        updates.status = String(req.body.status);
      }

      const [updated] = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, (tx) =>
        tx.update(socialPosts).set(updates).where(eq(socialPosts.id, id)).returning()
      );
      res.json({ post: updated });
    } catch (err) {
      next(err);
    }
  });

  router.post('/social-planner/posts/:id/request-approval', requireRole('owner', 'admin', 'manager', 'agent'), async (req: Request, res: Response, next: NextFunction) => {
    try {
      const id = parseUuid(req.params.id);
      if (!id) return void res.status(400).json({ error: 'Invalid post ID.' });
      const auth = req.auth!;
      const rawToken = generateOpaqueToken(32);
      const tokenHash = sha256Hex(rawToken);
      const [updated] = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, (tx) =>
        tx.update(socialPosts).set({ status: 'needs_approval', approvalTokenHash: tokenHash, approvalBy: null, approvedAt: null, updatedAt: new Date() }).where(and(eq(socialPosts.id, id), eq(socialPosts.workspaceId, auth.workspaceId))).returning()
      );
      if (!updated) return void res.status(404).json({ error: 'Post not found.' });
      res.json({ post: updated, approvalUrl: `/approve/post/${rawToken}` });
    } catch (err) {
      next(err);
    }
  });

  const handlePublishOrRetry = async (req: Request, res: Response, next: NextFunction) => {
    try {
      const id = parseUuid(req.params.id);
      if (!id) return void res.status(400).json({ error: 'Invalid post ID.' });
      const auth = req.auth!;
      const result = await executeSocialPostPublish({ postId: id, workspaceId: auth.workspaceId, actorUserId: auth.userId });
      res.json(result);
    } catch (err) {
      if (err instanceof SocialApprovalLockedError) return void res.status(409).json({ error: err.message });
      next(err);
    }
  };
  router.post('/social-planner/posts/:id/publish-now', requireRole('owner', 'admin', 'manager'), handlePublishOrRetry);
  router.post('/social-planner/posts/:id/retry', requireRole('owner', 'admin', 'manager'), handlePublishOrRetry);

  router.delete('/social-planner/posts/:id', requireRole('owner', 'admin', 'manager'), async (req: Request, res: Response, next: NextFunction) => {
    try {
      const id = parseUuid(req.params.id);
      if (!id) return void res.status(400).json({ error: 'Invalid post ID.' });
      const auth = req.auth!;
      await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, (tx) =>
        tx.delete(socialPosts).where(and(eq(socialPosts.id, id), eq(socialPosts.workspaceId, auth.workspaceId)))
      );
      res.json({ ok: true });
    } catch (err) {
      next(err);
    }
  });

  router.post('/social-planner/posts/import-csv', requireRole('owner', 'admin', 'manager'), async (req: Request, res: Response, next: NextFunction) => {
    try {
      const csvText = String(req.body?.csvText || '').trim();
      if (!csvText) return void res.status(400).json({ error: 'CSV content is required.' });
      const items = parseSocialPostsCsv(csvText);
      if (!items.length) return void res.status(400).json({ error: 'No valid rows found in CSV (need caption,platforms columns).' });

      const auth = req.auth!;
      const created = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, (tx) =>
        tx.insert(socialPosts).values(
          items.map((item) => ({
            workspaceId: auth.workspaceId,
            caption: item.caption,
            targetPlatformsJson: item.platforms,
            status: 'draft',
            scheduledAt: item.scheduledAt,
            timezone: item.timezone,
            publishIdempotencyKey: `sp_csv_${generateOpaqueToken(12)}`,
          }))
        ).returning()
      );
      res.status(201).json({ importedCount: created.length, posts: created });
    } catch (err) {
      next(err);
    }
  });

  router.post('/social-planner/queues', requireRole('owner', 'admin', 'manager'), async (req: Request, res: Response, next: NextFunction) => {
    try {
      const parsed = queueSchema.safeParse(req.body);
      if (!parsed.success) return void res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid queue.' });
      const d = parsed.data;
      const auth = req.auth!;
      const [queue] = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, (tx) =>
        tx.insert(socialQueues).values({
          workspaceId: auth.workspaceId,
          name: d.name,
          category: d.category,
          daysOfWeekJson: d.daysOfWeek,
          timesOfDayJson: d.timesOfDay,
          timezone: d.timezone,
          targetPlatformsJson: d.targetPlatforms,
        }).returning()
      );
      res.status(201).json({ queue });
    } catch (err) {
      next(err);
    }
  });

  router.delete('/social-planner/queues/:id', requireRole('owner', 'admin', 'manager'), async (req: Request, res: Response, next: NextFunction) => {
    try {
      const id = parseUuid(req.params.id);
      if (!id) return void res.status(400).json({ error: 'Invalid queue ID.' });
      const auth = req.auth!;
      await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, (tx) =>
        tx.delete(socialQueues).where(and(eq(socialQueues.id, id), eq(socialQueues.workspaceId, auth.workspaceId)))
      );
      res.json({ ok: true });
    } catch (err) {
      next(err);
    }
  });

  return router;
}
