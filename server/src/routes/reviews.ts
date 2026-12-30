import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express, { Router, type Request, type RequestHandler, type Response } from 'express';
import { and, desc, eq, gte, isNull } from 'drizzle-orm';
import { z } from 'zod';
import { generateOpaqueToken, sha256Hex } from '../crypto.js';
import { getSystemDb, withTenantDb } from '../db/index.js';
import {
  reviewConnections,
  reviewReplyTemplates,
  reviewRequests,
  reviews,
  reviewWidgets,
  workspaces,
} from '../db/schema.js';
import { domainEvents } from '../events.js';
import { requireAuth, requireRole } from '../middleware/auth.js';
import { createRedisRateLimiter } from '../redis.js';
import {
  buildAggregateRatingSchema,
  buildPrintableQrSvg,
  decryptReviewToken,
  draftReviewReply,
  encryptReviewToken,
  getReviewProviderAdapter,
  type ReviewPlatform,
} from '../reviews/providers.js';
import { createAndSendReviewRequest, syncReviewsForConnection } from '../reviews/service.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const FRONTEND_ROOT = path.resolve(__dirname, '../../..');

const uuidSchema = z.string().uuid();
const parseUuid = (v: unknown): string | null => {
  const r = uuidSchema.safeParse(v);
  return r.success ? r.data : null;
};

function escHtml(s: string): string {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function safeHttpUrl(url: string): string {
  try {
    const u = new URL(url);
    return u.protocol === 'https:' || u.protocol === 'http:' ? u.toString() : '';
  } catch {
    return '';
  }
}

const connectionCreateSchema = z.object({
  platform: z.enum(['google', 'meta', 'yelp', 'trustpilot', 'g2', 'tripadvisor', 'custom']).default('google'),
  accountName: z.string().trim().min(1).max(160),
  locationId: z.string().trim().max(200).default(''),
  reviewUrl: z.string().trim().max(500).default(''),
  accessToken: z.string().trim().max(2000).optional(),
  autoReply5Star: z.boolean().default(false),
  autoReplyTemplate: z.string().trim().max(600).default('Thank you so much for the 5-star review! We truly appreciate your support.'),
});

const requestCreateSchema = z.object({
  contactId: z.string().uuid().nullable().optional(),
  connectionId: z.string().uuid().nullable().optional(),
  channel: z.enum(['sms', 'email', 'link', 'qr']).default('sms'),
  recipient: z.string().trim().max(200).default(''),
  businessName: z.string().trim().max(160).default(''),
  reviewUrl: z.string().trim().max(500).default(''),
});

const replySchema = z.object({
  replyText: z.string().trim().min(1).max(2000),
});

const widgetCreateSchema = z.object({
  name: z.string().trim().min(1).max(160).default('Reviews Carousel'),
  theme: z.enum(['light', 'dark']).default('light'),
  minRating: z.coerce.number().int().min(1).max(5).default(4),
  maxItems: z.coerce.number().int().min(1).max(50).default(10),
  showAggregateSchema: z.boolean().default(true),
});

const templateCreateSchema = z.object({
  title: z.string().trim().min(1).max(120),
  ratingScope: z.enum(['all', 'positive', 'neutral', 'negative']).default('all'),
  body: z.string().trim().min(1).max(1200),
});

// ==========================================
// PUBLIC ROUTER (/r/:token, /r/:token/feedback, /r/qr/:connectionId, /review-widget.js, /api/public/reviews/widget/:key)
// Strictly NON-GATED feedback flow: EVERY customer ALWAYS sees the direct public review link!
// ==========================================
export function createReviewsPublicRouter() {
  const router = Router();
  const limit = createRedisRateLimiter({ keyPrefix: 'pub_rev', limit: 60, windowSeconds: 60 });

  router.get('/review-widget.js', (_req: Request, res: Response) => {
    const filePath = path.join(FRONTEND_ROOT, 'review-widget.js');
    if (!fs.existsSync(filePath)) {
      res.status(404).send('// review-widget.js not found');
      return;
    }
    res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
    res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Cache-Control', 'public, max-age=300');
    res.sendFile(filePath);
  });

  // Public CORS JSON feed for embeddable review carousel + AggregateRating JSON-LD
  router.get('/api/public/reviews/widget/:widgetKey', limit, async (req: Request, res: Response, next) => {
    try {
      res.setHeader('Access-Control-Allow-Origin', '*');
      const key = String(req.params.widgetKey || '');
      const sysDb = getSystemDb();
      const [widget] = await sysDb
        .select()
        .from(reviewWidgets)
        .where(and(eq(reviewWidgets.widgetKey, key), eq(reviewWidgets.isActive, true), isNull(reviewWidgets.deletedAt)))
        .limit(1);
      if (!widget) {
        res.status(404).json({ error: 'Review widget not found.' });
        return;
      }

      const [ws] = await sysDb
        .select({ name: workspaces.name })
        .from(workspaces)
        .where(eq(workspaces.id, widget.workspaceId))
        .limit(1);

      const allReviews = await sysDb
        .select({
          id: reviews.id,
          platform: reviews.platform,
          reviewerName: reviews.reviewerName,
          rating: reviews.rating,
          comment: reviews.comment,
          reviewDate: reviews.reviewDate,
        })
        .from(reviews)
        .where(eq(reviews.workspaceId, widget.workspaceId))
        .orderBy(desc(reviews.reviewDate));

      const filtered = allReviews
        .filter((r) => r.rating >= widget.minRating)
        .slice(0, widget.maxItems);

      const aggregateSchema = widget.showAggregateSchema
        ? buildAggregateRatingSchema({
            businessName: ws?.name || widget.name,
            ratings: allReviews.map((r) => r.rating),
          })
        : null;

      res.json({
        widget: {
          name: widget.name,
          theme: widget.theme,
          minRating: widget.minRating,
        },
        reviews: filtered,
        aggregateSchema,
      });
    } catch (err) {
      next(err);
    }
  });

  // Printable QR card SVG for any connection
  router.get('/r/qr/:connectionId', async (req: Request, res: Response, next) => {
    try {
      const id = parseUuid(req.params.connectionId);
      if (!id) { res.status(400).send('Invalid connection ID'); return; }
      const [conn] = await getSystemDb()
        .select()
        .from(reviewConnections)
        .where(and(eq(reviewConnections.id, id), isNull(reviewConnections.deletedAt)))
        .limit(1);
      if (!conn) { res.status(404).send('Review connection not found'); return; }
      const targetUrl = safeHttpUrl(conn.reviewUrl) || `https://leadpulse.local/r/qr/${conn.id}`;
      const svg = buildPrintableQrSvg(targetUrl);
      if (req.query.format === 'svg') {
        res.setHeader('Content-Type', 'image/svg+xml; charset=utf-8');
        res.send(svg);
        return;
      }
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.send(`<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8"/><title>Review QR — ${escHtml(conn.accountName)}</title>
      <style>body{font-family:-apple-system,Segoe UI,sans-serif;background:#f8fafc;display:grid;place-items:center;min-height:100vh;margin:0;padding:24px;}
      .card{background:#fff;border:1px solid #e2e8f0;border-radius:16px;padding:28px;text-align:center;max-width:360px;box-shadow:0 4px 20px rgba(15,23,42,.06);}
      a{color:#2563eb;word-break:break-all;font-size:13px;}</style></head>
      <body><div class="card"><h2>Leave Us a Review</h2><p>${escHtml(conn.accountName)} (${escHtml(conn.platform)})</p>${svg}<p><a href="${escHtml(targetUrl)}">${escHtml(targetUrl)}</a></p></div></body></html>`);
    } catch (err) {
      next(err);
    }
  });

  // Tracked review request page — COMPLIANT: ALWAYS displays direct public review links (ZERO review gating!)
  router.get('/r/:token', limit, async (req: Request, res: Response, next) => {
    try {
      const token = String(req.params.token || '');
      const hash = sha256Hex(token);
      const sysDb = getSystemDb();
      const [reqRow] = await sysDb
        .select()
        .from(reviewRequests)
        .where(eq(reviewRequests.trackingTokenHash, hash))
        .limit(1);
      if (!reqRow) {
        res.status(404).send('<h1>Review link not found</h1>');
        return;
      }
      if (!reqRow.clickedAt) {
        await sysDb
          .update(reviewRequests)
          .set({ clickedAt: new Date(), status: 'clicked' })
          .where(eq(reviewRequests.id, reqRow.id));
      }

      const conns = await sysDb
        .select({ platform: reviewConnections.platform, accountName: reviewConnections.accountName, reviewUrl: reviewConnections.reviewUrl })
        .from(reviewConnections)
        .where(and(eq(reviewConnections.workspaceId, reqRow.workspaceId), isNull(reviewConnections.deletedAt)));

      const directLinks: Array<{ label: string; url: string }> = [];
      const primaryUrl = safeHttpUrl(reqRow.reviewUrl);
      if (primaryUrl) directLinks.push({ label: `Review ${reqRow.businessName || 'Us'} Publicly`, url: primaryUrl });
      for (const c of conns) {
        const u = safeHttpUrl(c.reviewUrl);
        if (u && !directLinks.some((d) => d.url === u)) {
          directLinks.push({ label: `Leave a review on ${c.platform.toUpperCase()} (${c.accountName})`, url: u });
        }
      }

      const linksHtml = directLinks.length
        ? directLinks
            .map(
              (l) =>
                `<a class="btn-public" href="${escHtml(l.url)}" target="_blank" rel="noopener noreferrer">★ ${escHtml(l.label)} ↗</a>`
            )
            .join('')
        : `<p class="muted">No external public review URL configured yet by this business.</p>`;

      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.setHeader('Cache-Control', 'no-store');
      res.send(`<!DOCTYPE html>
<html lang="en"><head><meta charset="UTF-8"/><meta name="viewport" content="width=device-width,initial-scale=1.0"/>
<title>Share Feedback — ${escHtml(reqRow.businessName || 'Review')}</title>
<style>
  body{margin:0;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;background:#f8fafc;color:#0f172a;padding:32px 16px;}
  .card{max-width:520px;margin:0 auto;background:#fff;border:1px solid #e2e8f0;border-radius:16px;padding:28px;box-shadow:0 4px 20px rgba(15,23,42,.06);}
  h1{margin:0 0 8px;font-size:1.35rem;} .muted{color:#475569;font-size:0.9rem;}
  .btn-public{display:block;text-align:center;text-decoration:none;background:#2563eb;color:#fff;font-weight:700;padding:12px 16px;border-radius:10px;margin:10px 0;}
  hr{border:0;border-top:1px solid #e2e8f0;margin:20px 0;}
  label{display:block;font-size:0.82rem;font-weight:600;color:#475569;margin-bottom:4px;}
  select,textarea{width:100%;box-sizing:border-box;padding:9px 11px;border:1px solid #cbd5e1;border-radius:8px;margin-bottom:10px;font-family:inherit;}
  button{width:100%;padding:10px 14px;border:1px solid #cbd5e1;background:#fff;border-radius:8px;font-weight:600;cursor:pointer;}
  .notice{font-size:0.76rem;color:#64748b;margin-top:12px;}
</style></head>
<body><div class="card">
  <h1>Share Your Experience with ${escHtml(reqRow.businessName || 'Us')}</h1>
  <p class="muted">We welcome all honest reviews — whether positive or constructive. You can post directly on any public platform below:</p>
  ${linksHtml}
  <hr/>
  <h2 style="font-size:1rem;margin:0 0 6px;">Optional: Send Private Feedback to Management</h2>
  <p class="muted" style="margin:0 0 12px;font-size:0.84rem;">Want a fast follow-up from our team? You can also send a private note here (in addition to leaving a public review above).</p>
  <form method="POST" action="/r/${escHtml(token)}/feedback">
    <label for="rating">Rating (1–5)</label>
    <select id="rating" name="rating">
      <option value="5">5 — Excellent</option>
      <option value="4">4 — Good</option>
      <option value="3">3 — Okay</option>
      <option value="2">2 — Needs Improvement</option>
      <option value="1">1 — Poor</option>
    </select>
    <label for="comment">Private Note</label>
    <textarea id="comment" name="comment" rows="3" placeholder="Tell us how we did or how we can help..."></textarea>
    <button type="submit">Send Private Feedback</button>
  </form>
  <p class="notice">Everyone receives the exact same public review links above regardless of rating.</p>
</div></body></html>`);
    } catch (err) {
      next(err);
    }
  });

  // Zero-JS CSP-strict private feedback submission handler
  router.post(
    '/r/:token/feedback',
    limit,
    express.urlencoded({ extended: false }),
    async (req: Request, res: Response, next) => {
      try {
        const hash = sha256Hex(String(req.params.token || ''));
        const rating = Math.max(1, Math.min(5, Number(req.body?.rating || 3)));
        const comment = String(req.body?.comment || '').trim().slice(0, 2000);
        const [row] = await getSystemDb()
          .select()
          .from(reviewRequests)
          .where(eq(reviewRequests.trackingTokenHash, hash))
          .limit(1);
        if (!row) { res.status(404).send('Review link not found'); return; }
        await getSystemDb()
          .update(reviewRequests)
          .set({
            status: 'private_feedback',
            privateFeedbackRating: rating,
            privateFeedbackText: comment,
          })
          .where(eq(reviewRequests.id, row.id));
        res.setHeader('Content-Type', 'text/html; charset=utf-8');
        res.send(`<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8"/><title>Thank You</title></head>
        <body style="font-family:-apple-system,Segoe UI,sans-serif;background:#f8fafc;padding:40px 16px;text-align:center;">
        <div style="max-width:460px;margin:0 auto;background:#fff;border:1px solid #e2e8f0;border-radius:14px;padding:28px;">
        <h2>Thank You for Your Feedback!</h2><p>Our team received your private note.</p>
        ${safeHttpUrl(row.reviewUrl) ? `<p><a href="${escHtml(safeHttpUrl(row.reviewUrl))}" style="color:#2563eb;font-weight:600;">Still want to leave a public review? Click here ↗</a></p>` : ''}
        </div></body></html>`);
      } catch (err) {
        next(err);
      }
    }
  );

  return router;
}

// ==========================================
// ADMIN ROUTER (/api/reviews/*)
// ==========================================
export function createReviewsAdminRouter(apiRateLimit: RequestHandler) {
  const router = Router();
  router.use(apiRateLimit, requireAuth);

  router.get('/reviews/overview', async (req: Request, res: Response, next) => {
    try {
      const auth = req.auth!;
      const platform = typeof req.query.platform === 'string' ? req.query.platform : '';
      const minRating = req.query.minRating ? Number(req.query.minRating) : 0;
      const replyStatus = typeof req.query.replyStatus === 'string' ? req.query.replyStatus : '';

      const data = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, async (tx) => {
        const connections = await tx
          .select({
            id: reviewConnections.id,
            platform: reviewConnections.platform,
            accountName: reviewConnections.accountName,
            locationId: reviewConnections.locationId,
            reviewUrl: reviewConnections.reviewUrl,
            autoReply5Star: reviewConnections.autoReply5Star,
            autoReplyTemplate: reviewConnections.autoReplyTemplate,
            status: reviewConnections.status,
            lastSyncedAt: reviewConnections.lastSyncedAt,
          })
          .from(reviewConnections)
          .where(and(eq(reviewConnections.workspaceId, auth.workspaceId), isNull(reviewConnections.deletedAt)))
          .orderBy(desc(reviewConnections.createdAt));

        const conds = [eq(reviews.workspaceId, auth.workspaceId)];
        if (['google', 'meta', 'yelp', 'trustpilot', 'g2', 'tripadvisor', 'custom'].includes(platform)) {
          conds.push(eq(reviews.platform, platform as ReviewPlatform));
        }
        if (minRating >= 1 && minRating <= 5) {
          conds.push(gte(reviews.rating, minRating));
        }
        if (['unreplied', 'drafted', 'published'].includes(replyStatus)) {
          conds.push(eq(reviews.replyStatus, replyStatus as 'unreplied' | 'drafted' | 'published'));
        }

        const reviewRows = await tx
          .select()
          .from(reviews)
          .where(and(...conds))
          .orderBy(desc(reviews.reviewDate))
          .limit(100);

        const requests = await tx
          .select({
            id: reviewRequests.id,
            contactId: reviewRequests.contactId,
            channel: reviewRequests.channel,
            recipient: reviewRequests.recipient,
            status: reviewRequests.status,
            clickedAt: reviewRequests.clickedAt,
            privateFeedbackRating: reviewRequests.privateFeedbackRating,
            privateFeedbackText: reviewRequests.privateFeedbackText,
            sentAt: reviewRequests.sentAt,
          })
          .from(reviewRequests)
          .where(eq(reviewRequests.workspaceId, auth.workspaceId))
          .orderBy(desc(reviewRequests.sentAt))
          .limit(50);

        const widgets = await tx
          .select()
          .from(reviewWidgets)
          .where(and(eq(reviewWidgets.workspaceId, auth.workspaceId), isNull(reviewWidgets.deletedAt)))
          .orderBy(desc(reviewWidgets.createdAt));

        const templates = await tx
          .select()
          .from(reviewReplyTemplates)
          .where(and(eq(reviewReplyTemplates.workspaceId, auth.workspaceId), isNull(reviewReplyTemplates.deletedAt)))
          .orderBy(desc(reviewReplyTemplates.createdAt));

        return { connections, reviewRows, requests, widgets, templates };
      });

      const avgRating = data.reviewRows.length
        ? Math.round((data.reviewRows.reduce((s, r) => s + r.rating, 0) / data.reviewRows.length) * 10) / 10
        : 0;

      res.json({
        stats: {
          totalReviews: data.reviewRows.length,
          avgRating,
          negativeAlerts: data.reviewRows.filter((r) => r.isNegativeAlert && r.replyStatus !== 'published').length,
        },
        connections: data.connections,
        reviews: data.reviewRows,
        requests: data.requests,
        widgets: data.widgets,
        templates: data.templates,
      });
    } catch (err) {
      next(err);
    }
  });

  // Create platform connection (GBP, Meta, Yelp, Trustpilot, G2, custom)
  router.post('/reviews/connections', requireRole('owner', 'admin', 'manager'), async (req: Request, res: Response, next) => {
    try {
      const auth = req.auth!;
      const parsed = connectionCreateSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid connection.' });
        return;
      }
      const d = parsed.data;
      const [created] = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, (tx) =>
        tx
          .insert(reviewConnections)
          .values({
            workspaceId: auth.workspaceId,
            platform: d.platform,
            accountName: d.accountName,
            locationId: d.locationId,
            reviewUrl: d.reviewUrl,
            accessTokenEncrypted: encryptReviewToken(d.accessToken),
            autoReply5Star: d.autoReply5Star,
            autoReplyTemplate: d.autoReplyTemplate,
            status: 'active',
          })
          .returning({
            id: reviewConnections.id,
            platform: reviewConnections.platform,
            accountName: reviewConnections.accountName,
            locationId: reviewConnections.locationId,
            reviewUrl: reviewConnections.reviewUrl,
            autoReply5Star: reviewConnections.autoReply5Star,
            status: reviewConnections.status,
          })
      );
      res.status(201).json({ connection: created });
    } catch (err) {
      next(err);
    }
  });

  // Sync reviews from Google / Meta connection
  router.post('/reviews/connections/:id/sync', requireRole('owner', 'admin', 'manager'), async (req: Request, res: Response, next) => {
    try {
      const auth = req.auth!;
      const id = parseUuid(req.params.id);
      if (!id) { res.status(400).json({ error: 'Invalid connection ID.' }); return; }
      const result = await syncReviewsForConnection({
        workspaceId: auth.workspaceId,
        actorUserId: auth.userId,
        connectionId: id,
      });
      if (!result) { res.status(404).json({ error: 'Connection not found.' }); return; }
      res.json({ result });
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
    }
  });

  // AI Draft Reply (human-in-the-loop)
  router.post('/reviews/:id/draft-reply', requireRole('owner', 'admin', 'manager', 'agent'), async (req: Request, res: Response, next) => {
    try {
      const auth = req.auth!;
      const id = parseUuid(req.params.id);
      if (!id) { res.status(400).json({ error: 'Invalid review ID.' }); return; }
      const [row] = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, (tx) =>
        tx.select().from(reviews).where(and(eq(reviews.id, id), eq(reviews.workspaceId, auth.workspaceId))).limit(1)
      );
      if (!row) { res.status(404).json({ error: 'Review not found.' }); return; }
      const draft = draftReviewReply({
        reviewerName: row.reviewerName,
        rating: row.rating,
        comment: row.comment,
      });
      const [updated] = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, (tx) =>
        tx
          .update(reviews)
          .set({ aiDraftReply: draft, replyStatus: row.replyStatus === 'published' ? 'published' : 'drafted', updatedAt: new Date() })
          .where(eq(reviews.id, id))
          .returning()
      );
      res.json({ review: updated, draft });
    } catch (err) {
      next(err);
    }
  });

  // Publish approved reply to review (and upstream GBP/Meta if connected)
  router.post('/reviews/:id/reply', requireRole('owner', 'admin', 'manager'), async (req: Request, res: Response, next) => {
    try {
      const auth = req.auth!;
      const id = parseUuid(req.params.id);
      if (!id) { res.status(400).json({ error: 'Invalid review ID.' }); return; }
      const parsed = replySchema.safeParse(req.body);
      if (!parsed.success) { res.status(400).json({ error: 'Reply text is required.' }); return; }

      const updated = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, async (tx) => {
        const [rev] = await tx.select().from(reviews).where(and(eq(reviews.id, id), eq(reviews.workspaceId, auth.workspaceId))).limit(1);
        if (!rev) return null;

        if (rev.connectionId && (rev.platform === 'google' || rev.platform === 'meta')) {
          const [conn] = await tx.select().from(reviewConnections).where(eq(reviewConnections.id, rev.connectionId)).limit(1);
          if (conn && conn.accessTokenEncrypted) {
            const token = decryptReviewToken(conn.accessTokenEncrypted) || '';
            await getReviewProviderAdapter(rev.platform).postReply({
              accessToken: token,
              locationId: conn.locationId,
              externalReviewId: rev.externalReviewId,
              replyText: parsed.data.replyText,
            });
          }
        }

        const [saved] = await tx
          .update(reviews)
          .set({
            replyText: parsed.data.replyText,
            replyStatus: 'published',
            repliedAt: new Date(),
            updatedAt: new Date(),
          })
          .where(eq(reviews.id, id))
          .returning();
        return saved;
      });
      if (!updated) { res.status(404).json({ error: 'Review not found.' }); return; }

      await domainEvents.emit({
        type: 'review.replied',
        workspaceId: auth.workspaceId,
        actorUserId: auth.userId,
        entityType: 'review',
        entityId: updated.id,
        payload: { platform: updated.platform, rating: updated.rating },
      });
      res.json({ review: updated });
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
    }
  });

  // Create & send tracked review request (/r/:token)
  router.post('/reviews/requests', requireRole('owner', 'admin', 'manager', 'agent'), async (req: Request, res: Response, next) => {
    try {
      const auth = req.auth!;
      const parsed = requestCreateSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid review request.' });
        return;
      }
      const resData = await createAndSendReviewRequest({
        workspaceId: auth.workspaceId,
        actorUserId: auth.userId,
        ...parsed.data,
      });
      res.status(201).json(resData);
    } catch (err) {
      next(err);
    }
  });

  // Create embeddable review widget
  router.post('/reviews/widgets', requireRole('owner', 'admin', 'manager'), async (req: Request, res: Response, next) => {
    try {
      const auth = req.auth!;
      const parsed = widgetCreateSchema.safeParse(req.body);
      if (!parsed.success) { res.status(400).json({ error: 'Invalid widget config.' }); return; }
      const widgetKey = `rv_${generateOpaqueToken(8).toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 12)}`;
      const [widget] = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, (tx) =>
        tx
          .insert(reviewWidgets)
          .values({
            workspaceId: auth.workspaceId,
            widgetKey,
            ...parsed.data,
          })
          .returning()
      );
      res.status(201).json({ widget });
    } catch (err) {
      next(err);
    }
  });

  // Save reply template
  router.post('/reviews/templates', requireRole('owner', 'admin', 'manager'), async (req: Request, res: Response, next) => {
    try {
      const auth = req.auth!;
      const parsed = templateCreateSchema.safeParse(req.body);
      if (!parsed.success) { res.status(400).json({ error: 'Invalid template.' }); return; }
      const [template] = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, (tx) =>
        tx
          .insert(reviewReplyTemplates)
          .values({
            workspaceId: auth.workspaceId,
            ...parsed.data,
          })
          .returning()
      );
      res.status(201).json({ template });
    } catch (err) {
      next(err);
    }
  });

  return router;
}
