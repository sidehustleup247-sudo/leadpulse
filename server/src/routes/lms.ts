import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { Router, type NextFunction, type Request, type Response } from 'express';
import { and, asc, desc, eq, inArray, isNull, sql } from 'drizzle-orm';
import { z } from 'zod';
import { generateOpaqueToken, sha256Hex } from '../crypto.js';
import { getSystemDb, withTenantDb } from '../db/index.js';
import {
  certificates,
  communityMembers,
  enrollments,
  lessonProgress,
  lmsLessons,
  lmsModules,
  lmsOffers,
  lmsProducts,
  lmsQuizzes,
  offerProducts,
  prices,
  products,
  sessions,
  users,
  workspaceMemberships,
  workspaces,
} from '../db/schema.js';
import { getEnv } from '../env.js';
import { domainEvents } from '../events.js';
import { getEmailProviderAdapter } from '../email/providers.js';
import { requireAuth, requireRole, SESSION_COOKIE_NAME } from '../middleware/auth.js';
import { createRedisRateLimiter, getRedis } from '../redis.js';
import { slugify } from '../validation.js';
import {
  getVideoProviderAdapter,
  isVideoProviderConfigured,
  verifySignedPlaybackToken,
  type LmsVideoProviderName,
} from '../lms/video-provider.js';
import {
  buildCourseCertificatePdfBytes,
  ensurePortalMemberUser,
  evaluateDripUnlock,
  gradeQuizAttempt,
  grantOfferToUser,
  revokeOfferFromUser,
  type QuizQuestion,
} from '../lms/service.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const FRONTEND_ROOT = path.resolve(__dirname, '../../..');

const certPdfCache = new Map<string, Buffer>();
const SESSION_TTL_MS = 1000 * 60 * 60 * 24 * 14;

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

const createProductSchema = z.object({
  title: z.string().trim().min(1).max(160),
  description: z.string().trim().max(2000).default(''),
  productType: z.enum(['course', 'coaching', 'audio_series', 'digital_download']).default('course'),
  thumbnailUrl: z.string().trim().max(500).default(''),
  isPublished: z.boolean().default(true),
});

const createModuleSchema = z.object({
  title: z.string().trim().min(1).max(160),
  description: z.string().trim().max(1000).default(''),
  position: z.coerce.number().int().min(0).default(0),
  dripMode: z.enum(['immediate', 'days_after_enroll', 'specific_date', 'prereq_quiz']).default('immediate'),
  dripDays: z.coerce.number().int().min(0).max(3650).default(0),
  dripAt: z.string().datetime().nullable().optional(),
  prereqQuizId: z.string().uuid().nullable().optional(),
});

const createLessonSchema = z.object({
  moduleId: z.string().uuid(),
  title: z.string().trim().min(1).max(180),
  lessonType: z.enum(['video', 'audio', 'text', 'pdf', 'quiz', 'homework']).default('video'),
  position: z.coerce.number().int().min(0).default(0),
  contentText: z.string().max(50000).default(''),
  audioUrl: z.string().max(600).default(''),
  attachmentFilename: z.string().max(200).nullable().optional(),
  attachmentObjectKey: z.string().max(400).nullable().optional(),
  videoProvider: z.enum(['mux', 'cloudflare_stream', 'bunny_stream']).nullable().optional(),
  videoAssetId: z.string().max(240).nullable().optional(),
  videoPlaybackId: z.string().max(240).nullable().optional(),
  videoDurationSec: z.coerce.number().int().min(0).default(0),
  dripMode: z.enum(['immediate', 'days_after_enroll', 'specific_date', 'prereq_quiz']).default('immediate'),
  dripDays: z.coerce.number().int().min(0).max(3650).default(0),
  dripAt: z.string().datetime().nullable().optional(),
  prereqQuizId: z.string().uuid().nullable().optional(),
  homeworkPrompt: z.string().max(4000).default(''),
  isPreview: z.boolean().default(false),
});

const createQuizSchema = z.object({
  title: z.string().trim().min(1).max(160),
  passPercent: z.coerce.number().int().min(0).max(100).default(70),
  maxAttempts: z.coerce.number().int().min(1).max(50).default(3),
  questions: z
    .array(
      z.object({
        id: z.string().trim().min(1).max(60),
        prompt: z.string().trim().min(1).max(1000),
        options: z.array(z.string().trim().min(1).max(400)).min(2).max(8),
        correctIndex: z.coerce.number().int().min(0).max(7),
      })
    )
    .min(1)
    .max(50),
});

const createOfferSchema = z.object({
  title: z.string().trim().min(1).max(160),
  description: z.string().trim().max(1500).default(''),
  billingType: z.enum(['one_time', 'subscription', 'payment_plan']).default('one_time'),
  priceCents: z.coerce.number().int().min(0).max(100_000_000),
  currency: z.string().trim().length(3).transform((v) => v.toUpperCase()).default('USD'),
  billingInterval: z.enum(['month', 'year']).nullable().optional(),
  installmentCount: z.coerce.number().int().min(1).max(48).default(1),
  couponCode: z.string().trim().max(40).nullable().optional(),
  step4ProductId: z.string().uuid().nullable().optional(),
  step4PriceId: z.string().uuid().nullable().optional(),
  lmsProductIds: z.array(z.string().uuid()).min(1).max(30),
  crossSellHeadline: z.string().trim().max(240).default(''),
  isPublished: z.boolean().default(true),
  createStep4Product: z.boolean().default(true),
});

const magicLinkSchema = z.object({
  email: z.string().trim().email().max(200),
  workspaceSlug: z.string().trim().max(120).optional(),
});

async function resolveOptionalSession(req: Request): Promise<{
  userId: string;
  workspaceId: string;
  role: string;
  email: string;
  fullName: string;
} | null> {
  const rawToken = req.cookies?.[SESSION_COOKIE_NAME];
  if (typeof rawToken !== 'string' || !rawToken) return null;
  const tokenHash = sha256Hex(rawToken);
  const sysDb = getSystemDb();
  const [sess] = await sysDb
    .select()
    .from(sessions)
    .where(and(eq(sessions.tokenHash, tokenHash), isNull(sessions.revokedAt)))
    .limit(1);
  if (!sess || sess.expiresAt.getTime() <= Date.now()) return null;
  const [u] = await sysDb.select().from(users).where(eq(users.id, sess.userId)).limit(1);
  if (!u || !u.isActive) return null;
  const [m] = await sysDb
    .select({ role: workspaceMemberships.role })
    .from(workspaceMemberships)
    .where(and(eq(workspaceMemberships.workspaceId, sess.activeWorkspaceId), eq(workspaceMemberships.userId, u.id)))
    .limit(1);
  if (!m) return null;
  return {
    userId: u.id,
    workspaceId: sess.activeWorkspaceId,
    role: m.role,
    email: u.email,
    fullName: u.fullName || u.email,
  };
}

function isStaffRole(role: string): boolean {
  return role === 'owner' || role === 'admin' || role === 'manager';
}

function renderPortalHtml(): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Member Portal — LeadPulse Courses</title>
  <link rel="icon" type="image/svg+xml" href="/icon.svg" />
  <script src="/theme-init.js"></script>
  <link rel="stylesheet" href="/styles.css" />
  <style>
    .portal-shell{max-width:1160px;margin:0 auto;padding:24px 18px 60px;}
    .progress-bar{height:8px;background:var(--surface-muted);border-radius:999px;overflow:hidden;margin:8px 0;}
    .progress-fill{height:100%;background:linear-gradient(90deg,#B45023,#2D6A4F);border-radius:999px;transition:width .2s ease;}
    .portal-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(290px,1fr));gap:16px;}
    .lesson-row{display:flex;justify-content:space-between;align-items:center;gap:8px;padding:10px 12px;border:1px solid var(--border);border-radius:10px;margin-bottom:8px;background:var(--surface);cursor:pointer;}
    .lesson-row.locked{opacity:.65;cursor:not-allowed;}
    .lesson-row.active{border-color:var(--accent);background:var(--accent-soft);}
    .comment-item{border-top:1px solid var(--border);padding:8px 0;font-size:.86rem;}
  </style>
</head>
<body>
  <header class="topbar">
    <div class="topbar-inner">
      <div class="brand">
        <div class="brand-mark" aria-hidden="true">
          <svg width="32" height="32" viewBox="0 0 100 100" fill="none" aria-hidden="true">
            <defs><clipPath id="lp-portal-c"><circle cx="50" cy="50" r="50"/></clipPath></defs>
            <g clip-path="url(#lp-portal-c)">
              <rect width="100" height="100" fill="#B45023"/>
              <g transform="translate(50 50) scale(0.9) translate(-57 -54)">
                <path d="M23 19h12.5v39c0 3 1.4 4.4 4.2 4.4h1.8v11h-4.6C28.2 73.4 23 68 23 58.6V19Z" fill="#ffffff"/>
                <path fill-rule="evenodd" clip-rule="evenodd" d="M46 35h12v5.3c3.1-3.9 7.5-6.3 12.9-6.3 11 0 18.9 8.6 18.9 20.6S81.9 75.2 70.9 75.2c-5.2 0-9.5-2-12.5-5.4V112H46V35Zm22 10.4c-5.8 0-9.8 4-9.8 9.2s4 9.2 9.8 9.2 9.6-4 9.6-9.2-3.8-9.2-9.6-9.2Z" fill="#ffffff"/>
              </g>
            </g>
          </svg>
        </div>
        <div>
          <div id="portal-brand-name">LeadPulse Portal</div>
          <div class="muted" style="font-size:.72rem;font-weight:500;">Courses &amp; Member Library</div>
        </div>
      </div>
      <div class="row-inline" style="gap:8px;">
        <button type="button" id="portal-nav-courses" class="btn btn-primary btn-sm hidden">Courses</button>
        <button type="button" id="portal-nav-community" class="btn btn-secondary btn-sm hidden">Community</button>
        <a href="/" class="btn btn-secondary btn-sm">Admin Dashboard</a>
        <span id="portal-user-badge" class="pill pill-blue hidden"></span>
        <button type="button" id="portal-logout-btn" class="btn btn-secondary btn-sm hidden">Sign Out</button>
      </div>
    </div>
  </header>

  <main class="portal-shell">
    <div id="portal-toast" class="status-banner ok hidden" style="margin-bottom:14px;"></div>

    <section id="portal-auth-card" class="card hidden" style="max-width:480px;margin:40px auto;">
      <h1 style="margin:0 0 6px;font-size:1.35rem;">Member Sign In</h1>
      <p class="muted" style="margin:0 0 14px;">Sign in via passwordless Magic Link SSO or your LeadPulse credentials.</p>
      <form id="portal-magic-form">
        <div class="field"><label>Email Address *</label><input type="email" name="email" placeholder="student@example.com" required /></div>
        <div class="field"><label>Workspace Slug (optional)</label><input type="text" name="workspaceSlug" placeholder="my-workspace" /></div>
        <button type="submit" class="btn btn-primary" style="width:100%;">Send Magic Link</button>
      </form>
      <div style="margin:14px 0;border-top:1px solid var(--border);padding-top:12px;">
        <div class="muted" style="font-size:.8rem;margin-bottom:8px;">Or sign in with password:</div>
        <form id="portal-pw-form">
          <div class="field"><input type="email" name="email" placeholder="Email" required /></div>
          <div class="field"><input type="password" name="password" placeholder="Password" required /></div>
          <button type="submit" class="btn btn-secondary" style="width:100%;">Sign In</button>
        </form>
      </div>
    </section>

    <section id="portal-library-view" class="hidden">
      <div class="page-header">
        <div>
          <h1>Your Course Library</h1>
          <p>Resume lessons, track progress, take quizzes, and download verified PDF certificates.</p>
        </div>
      </div>
      <div id="portal-enrolled-grid" class="portal-grid" style="margin-bottom:28px;"></div>

      <h2 style="margin:0 0 12px;font-size:1.15rem;">Locked Offers &amp; Upgrades</h2>
      <div id="portal-cross-sell-grid" class="portal-grid"></div>
    </section>

    <section id="portal-course-view" class="hidden">
      <button type="button" id="portal-back-btn" class="btn btn-secondary btn-sm" style="margin-bottom:14px;">← Back to Library</button>
      <div class="grid-2" style="grid-template-columns:320px minmax(0,1fr);">
        <div class="card">
          <h2 id="portal-course-title" style="margin:0 0 6px;font-size:1.1rem;"></h2>
          <div class="progress-bar"><div id="portal-course-progress-fill" class="progress-fill" style="width:0%;"></div></div>
          <div id="portal-course-progress-label" class="muted" style="font-size:.78rem;margin-bottom:12px;">0% complete</div>
          <div id="portal-cert-box" class="hidden" style="margin-bottom:12px;"></div>
          <div id="portal-outline-list"></div>
        </div>
        <div class="card" id="portal-lesson-stage">
          <div class="muted">Select an unlocked lesson on the left to start learning.</div>
        </div>
      </div>
    </section>

    <section id="portal-community-view" class="hidden">
      <div class="page-header" style="margin-bottom:16px;">
        <div>
          <h1 id="portal-comm-name">Community</h1>
          <p id="portal-comm-sub">Spaces, live discussions, polls, events, XP leaderboards &amp; member directory.</p>
        </div>
        <div class="row-inline" style="gap:6px;">
          <span class="pill pill-blue" id="portal-comm-my-level">Lvl 1 · 0 XP</span>
          <select id="portal-comm-digest" style="width:auto;padding:5px 8px;font-size:.78rem;">
            <option value="instant">Digest: Instant</option>
            <option value="daily">Digest: Daily</option>
            <option value="off">Digest: Off</option>
          </select>
        </div>
      </div>
      <div class="grid-2" style="grid-template-columns:250px minmax(0,1fr);">
        <div>
          <div class="card" style="padding:14px;margin-bottom:12px;">
            <div style="font-weight:700;font-size:.82rem;margin-bottom:8px;">Spaces</div>
            <div id="portal-spaces-list"></div>
          </div>
          <div class="card" style="padding:14px;margin-bottom:12px;">
            <div class="row-inline" style="justify-content:space-between;margin-bottom:8px;">
              <strong style="font-size:.82rem;">Leaderboard</strong>
              <select id="portal-lb-period" style="width:auto;padding:2px 6px;font-size:.72rem;">
                <option value="7d">7d</option>
                <option value="30d">30d</option>
                <option value="all" selected>All</option>
              </select>
            </div>
            <div id="portal-leaderboard-list" class="muted" style="font-size:.8rem;"></div>
          </div>
          <div class="card" style="padding:14px;">
            <strong style="font-size:.82rem;">Upcoming Events</strong>
            <div id="portal-events-list" style="margin-top:8px;font-size:.8rem;"></div>
          </div>
        </div>
        <div>
          <div class="card" style="padding:16px;margin-bottom:14px;">
            <div class="row-inline" style="justify-content:space-between;gap:8px;margin-bottom:10px;">
              <strong id="portal-active-space-title">Select a Space</strong>
              <input type="text" id="portal-post-search" placeholder="Search posts..." style="max-width:220px;padding:6px 10px;font-size:.82rem;" />
            </div>
            <form id="portal-post-form">
              <div class="field"><input type="text" name="title" placeholder="Post title (optional)" /></div>
              <div class="field"><textarea name="bodyText" rows="2" placeholder="Share an update, ask Q&amp;A, use @mentions..." required></textarea></div>
              <div class="row-2">
                <div class="field"><input type="text" name="pollQuestion" placeholder="Optional poll question..." /></div>
                <div class="field"><input type="text" name="pollOptions" placeholder="Poll options (comma-separated)" /></div>
              </div>
              <button type="submit" class="btn btn-primary btn-sm">Publish Post</button>
            </form>
          </div>
          <div id="portal-posts-feed"></div>
          <div class="card" style="padding:14px;margin-top:14px;">
            <div style="font-weight:700;font-size:.88rem;margin-bottom:8px;">Member Directory</div>
            <div id="portal-directory-list" style="display:grid;grid-template-columns:repeat(auto-fill,minmax(180px,1fr));gap:8px;"></div>
          </div>
        </div>
      </div>
    </section>
  </main>
  <script src="/portal-ui.js" defer></script>
</body>
</html>`;
}

// ==========================================
// PUBLIC LMS & MEMBER PORTAL ROUTER
// ==========================================
export function createLmsPublicRouter() {
  const router = Router();
  const limit = createRedisRateLimiter({ keyPrefix: 'pub_lms', limit: 120, windowSeconds: 60 });

  router.get('/portal-ui.js', (_req: Request, res: Response) => {
    const filePath = path.join(FRONTEND_ROOT, 'portal-ui.js');
    if (!fs.existsSync(filePath)) { res.status(404).send('// portal-ui.js not found'); return; }
    res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    res.sendFile(filePath);
  });

  router.get('/portal', (_req: Request, res: Response) => {
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    res.send(renderPortalHtml());
  });

  // Short-lived signed video stream gate (verifies HMAC + strict expiry; never exposes public MP4s!)
  router.get('/api/lms/video/signed-stream/:playbackId', limit, (req: Request, res: Response) => {
    const playbackId = String(req.params.playbackId || '');
    const token = String(req.query.token || '');
    const check = verifySignedPlaybackToken({ token, expectedPlaybackId: playbackId });
    if (!check.valid) {
      res.status(403).json({ error: check.reason || 'Invalid or expired signed playback URL.' });
      return;
    }
    res.setHeader('Cache-Control', 'private, no-store');
    res.json({
      authorized: true,
      playbackId,
      viewerUserId: check.viewerUserId,
      streamFormat: 'hls_signed',
      message: 'Signed playback token valid. Connect Mux/Cloudflare/Bunny signing keys for live adaptive HLS bytes.',
    });
  });

  // Public Certificate Verification API + HTML Page
  router.get('/api/public/certificates/:code', limit, async (req: Request, res: Response, next: NextFunction) => {
    try {
      const code = String(req.params.code || '').trim();
      const [cert] = await getSystemDb()
        .select()
        .from(certificates)
        .where(eq(certificates.verificationCode, code))
        .limit(1);
      if (!cert) { res.status(404).json({ error: 'Certificate not found.' }); return; }
      res.json({
        valid: true,
        verificationCode: cert.verificationCode,
        recipientName: cert.recipientName,
        courseTitle: cert.courseTitle,
        issuedAt: cert.issuedAt,
        pdfSha256: cert.pdfSha256,
      });
    } catch (err) {
      next(err);
    }
  });

  router.get('/certificates/verify/:code', limit, async (req: Request, res: Response, next: NextFunction) => {
    try {
      const code = String(req.params.code || '').trim();
      const [cert] = await getSystemDb()
        .select()
        .from(certificates)
        .where(eq(certificates.verificationCode, code))
        .limit(1);
      if (!cert) {
        res.status(404).type('html').send(`<!DOCTYPE html><html><body style="font-family:sans-serif;padding:40px;text-align:center;"><h1>Certificate Not Found</h1><p>Verification code <code>${escHtml(code)}</code> is invalid.</p></body></html>`);
        return;
      }
      res.type('html').send(`<!DOCTYPE html>
<html lang="en"><head><meta charset="UTF-8"/><meta name="viewport" content="width=device-width,initial-scale=1.0"/>
<title>Certificate Verification — LeadPulse</title>
<style>body{font-family:-apple-system,Segoe UI,sans-serif;background:#F4F3F0;color:#181512;padding:40px 16px;}
.card{max-width:560px;margin:0 auto;background:#FFFFFF;border:1px solid #E6E3DC;border-radius:16px;padding:28px;text-align:center;box-shadow:0 6px 24px rgba(24,21,18,.07);}
.badge{display:inline-block;padding:4px 12px;border-radius:999px;background:#E6F1EC;color:#2D6A4F;font-weight:700;font-size:.82rem;margin-bottom:12px;}</style>
</head><body><div class="card"><div class="badge">✓ Verified Completion Certificate</div>
<h1 style="margin:6px 0;">${escHtml(cert.recipientName)}</h1>
<p style="color:#57534E;">Successfully completed</p>
<h2 style="margin:4px 0 18px;color:#96411B;">${escHtml(cert.courseTitle)}</h2>
<p style="font-size:.85rem;color:#57534E;">Issued: <strong>${escHtml(cert.issuedAt.toISOString().slice(0, 10))}</strong></p>
<p style="font-size:.78rem;color:#66605A;word-break:break-all;">Code: <code>${escHtml(cert.verificationCode)}</code><br/>SHA-256: <code>${escHtml(cert.pdfSha256)}</code></p>
</div></body></html>`);
    } catch (err) {
      next(err);
    }
  });

  // Portal Magic-Link SSO Request
  router.post('/api/portal/auth/magic-link', limit, async (req: Request, res: Response, next: NextFunction) => {
    try {
      const parsed = magicLinkSchema.safeParse(req.body);
      if (!parsed.success) { res.status(400).json({ error: 'Valid email is required.' }); return; }
      const sysDb = getSystemDb();
      let ws: typeof workspaces.$inferSelect | undefined;
      if (parsed.data.workspaceSlug) {
        [ws] = await sysDb
          .select()
          .from(workspaces)
          .where(sql`lower(${workspaces.slug}) = lower(${parsed.data.workspaceSlug})`)
          .limit(1);
      } else {
        [ws] = await sysDb.select().from(workspaces).orderBy(asc(workspaces.createdAt)).limit(1);
      }
      if (!ws) { res.status(404).json({ error: 'Workspace not found.' }); return; }

      const rawToken = generateOpaqueToken(32);
      const tokenHash = sha256Hex(rawToken);
      await getRedis().set(
        `lp:portal:magic:${tokenHash}`,
        JSON.stringify({ email: parsed.data.email.toLowerCase(), workspaceId: ws.id }),
        'EX',
        900
      );
      const env = getEnv();
      const link = `${env.APP_ORIGIN.replace(/\/$/, '')}/portal/magic/${rawToken}`;
      await getEmailProviderAdapter('dev_sink').send({
        stream: 'transactional',
        from: 'portal@leadpulse.local',
        to: parsed.data.email.toLowerCase(),
        subject: `Sign in to ${ws.name} Member Portal`,
        text: `Click your one-time magic sign-in link (expires in 15 min): ${link}`,
        html: `<p>Click your one-time magic sign-in link (expires in 15 min):</p><p><a href="${escHtml(link)}">${escHtml(link)}</a></p>`,
      });
      res.json({ sent: true, expiresInSeconds: 900 });
    } catch (err) {
      next(err);
    }
  });

  // Portal Magic-Link SSO Consume (single-use token -> HttpOnly session cookie -> redirect /portal)
  router.get('/portal/magic/:token', limit, async (req: Request, res: Response, next: NextFunction) => {
    try {
      const tokenHash = sha256Hex(String(req.params.token || ''));
      const key = `lp:portal:magic:${tokenHash}`;
      const raw = await getRedis().get(key);
      if (!raw) {
        res.status(401).type('html').send('<h1>Magic Link Expired</h1><p><a href="/portal">Request a new link</a></p>');
        return;
      }
      await getRedis().del(key);
      const { email, workspaceId } = JSON.parse(raw) as { email: string; workspaceId: string };
      const member = await ensurePortalMemberUser({ workspaceId, email });
      const rawSess = generateOpaqueToken(32);
      await getSystemDb().insert(sessions).values({
        userId: member.userId,
        activeWorkspaceId: workspaceId,
        tokenHash: sha256Hex(rawSess),
        ipAddress: req.ip ?? null,
        userAgent: typeof req.headers['user-agent'] === 'string' ? req.headers['user-agent'].slice(0, 300) : null,
        expiresAt: new Date(Date.now() + SESSION_TTL_MS),
      });
      const env = getEnv();
      res.cookie(SESSION_COOKIE_NAME, rawSess, {
        httpOnly: true,
        sameSite: 'lax',
        secure: env.COOKIE_SECURE,
        path: '/',
        maxAge: SESSION_TTL_MS,
      });
      res.redirect('/portal');
    } catch (err) {
      next(err);
    }
  });

  // Portal Library (enrolled courses w/ progress + locked cross-sell offers!)
  router.get('/api/portal/library', limit, async (req: Request, res: Response, next: NextFunction) => {
    try {
      const sess = await resolveOptionalSession(req);
      if (!sess) { res.status(401).json({ error: 'Authentication required.' }); return; }

      const data = await withTenantDb({ userId: sess.userId, workspaceId: sess.workspaceId }, async (tx) => {
        const [ws] = await tx.select({ name: workspaces.name, slug: workspaces.slug }).from(workspaces).where(eq(workspaces.id, sess.workspaceId)).limit(1);
        const allProducts = await tx
          .select()
          .from(lmsProducts)
          .where(and(eq(lmsProducts.workspaceId, sess.workspaceId), isNull(lmsProducts.deletedAt)))
          .orderBy(desc(lmsProducts.createdAt));
        const userEnrollments = await tx
          .select()
          .from(enrollments)
          .where(and(eq(enrollments.workspaceId, sess.workspaceId), eq(enrollments.userId, sess.userId)));
        const allLessons = await tx
          .select({ id: lmsLessons.id, productId: lmsLessons.productId })
          .from(lmsLessons)
          .where(eq(lmsLessons.workspaceId, sess.workspaceId));
        const progressRows = await tx
          .select()
          .from(lessonProgress)
          .where(and(eq(lessonProgress.workspaceId, sess.workspaceId), eq(lessonProgress.userId, sess.userId), eq(lessonProgress.completed, true)));
        const certs = await tx
          .select()
          .from(certificates)
          .where(and(eq(certificates.workspaceId, sess.workspaceId), eq(certificates.userId, sess.userId)));
        const allOffers = await tx
          .select()
          .from(lmsOffers)
          .where(and(eq(lmsOffers.workspaceId, sess.workspaceId), eq(lmsOffers.isPublished, true), isNull(lmsOffers.deletedAt)));
        const joins = await tx
          .select()
          .from(offerProducts)
          .where(eq(offerProducts.workspaceId, sess.workspaceId));
        return { ws, allProducts, userEnrollments, allLessons, progressRows, certs, allOffers, joins };
      });

      const activeProdIds = new Set(
        data.userEnrollments
          .filter((e) => e.status === 'active' && (!e.expiresAt || e.expiresAt.getTime() > Date.now()))
          .map((e) => e.lmsProductId)
      );
      const staff = isStaffRole(sess.role);

      const enrolled = data.allProducts
        .filter((p) => staff || activeProdIds.has(p.id))
        .map((p) => {
          const lessonIds = data.allLessons.filter((l) => l.productId === p.id).map((l) => l.id);
          const doneCount = data.progressRows.filter((pr) => lessonIds.includes(pr.lessonId)).length;
          const pct = lessonIds.length ? Math.round((doneCount / lessonIds.length) * 100) : 0;
          const enr = data.userEnrollments.find((e) => e.lmsProductId === p.id) || null;
          const cert = data.certs.find((c) => c.lmsProductId === p.id) || null;
          return {
            product: p,
            enrollmentStatus: enr?.status || (staff ? 'staff_preview' : 'active'),
            totalLessons: lessonIds.length,
            completedLessons: doneCount,
            progressPercent: pct,
            certificate: cert,
          };
        });

      const lockedOffers = data.allOffers
        .map((o) => {
          const bundledIds = data.joins.filter((j) => j.offerId === o.id).map((j) => j.lmsProductId);
          const missing = bundledIds.some((pid) => !activeProdIds.has(pid));
          return {
            ...o,
            bundledProductIds: bundledIds,
            bundledCount: bundledIds.length,
            locked: missing && !staff,
          };
        })
        .filter((o) => o.locked || staff);

      res.json({
        workspace: data.ws,
        user: { id: sess.userId, email: sess.email, fullName: sess.fullName, role: sess.role },
        enrolled,
        crossSellOffers: lockedOffers,
      });
    } catch (err) {
      next(err);
    }
  });

  // Course Outline + Drip Status (returns 403 if unpaid/revoked/paused!)
  router.get('/api/portal/courses/:productId', limit, async (req: Request, res: Response, next: NextFunction) => {
    try {
      const sess = await resolveOptionalSession(req);
      if (!sess) { res.status(401).json({ error: 'Authentication required.' }); return; }
      const productId = parseUuid(req.params.productId);
      if (!productId) { res.status(400).json({ error: 'Invalid course ID.' }); return; }

      const staff = isStaffRole(sess.role);
      const data = await withTenantDb({ userId: sess.userId, workspaceId: sess.workspaceId }, async (tx) => {
        const [product] = await tx
          .select()
          .from(lmsProducts)
          .where(and(eq(lmsProducts.id, productId), eq(lmsProducts.workspaceId, sess.workspaceId), isNull(lmsProducts.deletedAt)))
          .limit(1);
        if (!product) return null;
        const [enr] = await tx
          .select()
          .from(enrollments)
          .where(and(eq(enrollments.workspaceId, sess.workspaceId), eq(enrollments.userId, sess.userId), eq(enrollments.lmsProductId, productId)))
          .limit(1);
        const mods = await tx.select().from(lmsModules).where(eq(lmsModules.productId, productId)).orderBy(asc(lmsModules.position));
        const lessons = await tx.select().from(lmsLessons).where(eq(lmsLessons.productId, productId)).orderBy(asc(lmsLessons.position));
        const quizzes = await tx.select().from(lmsQuizzes).where(eq(lmsQuizzes.productId, productId));
        const progs = enr
          ? await tx.select().from(lessonProgress).where(eq(lessonProgress.enrollmentId, enr.id))
          : [];
        const cert = enr
          ? (await tx.select().from(certificates).where(eq(certificates.enrollmentId, enr.id)).limit(1))[0] || null
          : null;
        return { product, enr, mods, lessons, quizzes, progs, cert };
      });
      if (!data) { res.status(404).json({ error: 'Course not found.' }); return; }

      const activeEnrollment = data.enr && data.enr.status === 'active' && (!data.enr.expiresAt || data.enr.expiresAt.getTime() > Date.now());
      if (!staff && !activeEnrollment) {
        res.status(403).json({
          error: data.enr ? `Access is ${data.enr.status}.` : 'Active enrollment required to access this course.',
        });
        return;
      }

      // Skool-style Level-Gated Course Unlock check (Step 15 integration!)
      if (!staff && data.product.minCommunityLevel > 0) {
        const cmRows = await withTenantDb({ userId: sess.userId, workspaceId: sess.workspaceId }, (tx) =>
          tx
            .select({ level: communityMembers.level })
            .from(communityMembers)
            .where(and(eq(communityMembers.workspaceId, sess.workspaceId), eq(communityMembers.userId, sess.userId)))
        );
        const maxLevel = cmRows.reduce((acc, r) => Math.max(acc, r.level), 1);
        if (maxLevel < data.product.minCommunityLevel) {
          res.status(403).json({
            error: `Requires Community Level ${data.product.minCommunityLevel} to unlock (you are Level ${maxLevel}).`,
          });
          return;
        }
      }

      const enrolledAt = data.enr?.enrolledAt || new Date();
      const passedQuizLessonIds = new Set(data.progs.filter((p) => p.quizPassed).map((p) => p.lessonId));
      const quizIdToLessonId = new Map(data.quizzes.map((q) => [q.id, q.lessonId]));

      const enrichedLessons = data.lessons.map((l) => {
        const mod = data.mods.find((m) => m.id === l.moduleId);
        const modDrip = mod
          ? evaluateDripUnlock({
              dripMode: mod.dripMode as any,
              dripDays: mod.dripDays,
              dripAt: mod.dripAt,
              prereqQuizId: mod.prereqQuizId,
              enrolledAt,
              passedQuizLessonIds,
              quizIdToLessonId,
            })
          : { unlocked: true };
        const lesDrip = evaluateDripUnlock({
          dripMode: l.dripMode as any,
          dripDays: l.dripDays,
          dripAt: l.dripAt,
          prereqQuizId: l.prereqQuizId,
          enrolledAt,
          passedQuizLessonIds,
          quizIdToLessonId,
        });
        const unlocked = staff || (modDrip.unlocked && lesDrip.unlocked);
        const prog = data.progs.find((p) => p.lessonId === l.id);
        return {
          id: l.id,
          moduleId: l.moduleId,
          title: l.title,
          lessonType: l.lessonType,
          position: l.position,
          hasProtectedVideo: Boolean(l.videoPlaybackId),
          unlocked,
          lockReason: !modDrip.unlocked ? modDrip.reason : lesDrip.reason,
          completed: Boolean(prog?.completed),
          quizPassed: Boolean(prog?.quizPassed),
          quizScorePercent: prog?.quizScorePercent ?? null,
        };
      });

      const completedCount = enrichedLessons.filter((l) => l.completed).length;
      const progressPercent = enrichedLessons.length ? Math.round((completedCount / enrichedLessons.length) * 100) : 0;

      res.json({
        product: data.product,
        enrollment: data.enr,
        progressPercent,
        certificate: data.cert,
        modules: data.mods.map((m) => ({
          ...m,
          lessons: enrichedLessons.filter((l) => l.moduleId === m.id),
        })),
      });
    } catch (err) {
      next(err);
    }
  });

  // Protected Lesson Detail (403 for unpaid/revoked/paused/locked!)
  router.get('/api/portal/lessons/:lessonId', limit, async (req: Request, res: Response, next: NextFunction) => {
    try {
      const sess = await resolveOptionalSession(req);
      if (!sess) { res.status(401).json({ error: 'Authentication required.' }); return; }
      const lessonId = parseUuid(req.params.lessonId);
      if (!lessonId) { res.status(400).json({ error: 'Invalid lesson ID.' }); return; }

      const staff = isStaffRole(sess.role);
      const loaded = await withTenantDb({ userId: sess.userId, workspaceId: sess.workspaceId }, async (tx) => {
        const [lesson] = await tx.select().from(lmsLessons).where(and(eq(lmsLessons.id, lessonId), eq(lmsLessons.workspaceId, sess.workspaceId))).limit(1);
        if (!lesson) return null;
        const [mod] = await tx.select().from(lmsModules).where(eq(lmsModules.id, lesson.moduleId)).limit(1);
        const [enr] = await tx
          .select()
          .from(enrollments)
          .where(and(eq(enrollments.workspaceId, sess.workspaceId), eq(enrollments.userId, sess.userId), eq(enrollments.lmsProductId, lesson.productId)))
          .limit(1);
        const [quiz] = await tx.select().from(lmsQuizzes).where(eq(lmsQuizzes.lessonId, lesson.id)).limit(1);
        const allQuizzes = await tx.select().from(lmsQuizzes).where(eq(lmsQuizzes.productId, lesson.productId));
        const progs = enr ? await tx.select().from(lessonProgress).where(eq(lessonProgress.enrollmentId, enr.id)) : [];
        return { lesson, mod, enr, quiz: quiz || null, allQuizzes, progs };
      });
      if (!loaded) { res.status(404).json({ error: 'Lesson not found.' }); return; }

      const active = loaded.enr && loaded.enr.status === 'active' && (!loaded.enr.expiresAt || loaded.enr.expiresAt.getTime() > Date.now());
      if (!staff && !loaded.lesson.isPreview && !active) {
        res.status(403).json({ error: 'Active enrollment required to access this lesson.' });
        return;
      }

      if (!staff && active) {
        const passedQuizLessonIds = new Set(loaded.progs.filter((p) => p.quizPassed).map((p) => p.lessonId));
        const quizIdToLessonId = new Map(loaded.allQuizzes.map((q) => [q.id, q.lessonId]));
        const drip = evaluateDripUnlock({
          dripMode: loaded.lesson.dripMode as any,
          dripDays: loaded.lesson.dripDays,
          dripAt: loaded.lesson.dripAt,
          prereqQuizId: loaded.lesson.prereqQuizId,
          enrolledAt: loaded.enr!.enrolledAt,
          passedQuizLessonIds,
          quizIdToLessonId,
        });
        if (!drip.unlocked) {
          res.status(403).json({ error: drip.reason || 'Lesson is locked by drip schedule.' });
          return;
        }
      }

      const prog = loaded.progs.find((p) => p.lessonId === loaded.lesson.id) || null;
      // Strip answer key from quiz before sending to student!
      const safeQuiz = loaded.quiz
        ? {
            id: loaded.quiz.id,
            title: loaded.quiz.title,
            passPercent: loaded.quiz.passPercent,
            maxAttempts: loaded.quiz.maxAttempts,
            questions: (loaded.quiz.questionsJson || []).map((q) => ({
              id: q.id,
              prompt: q.prompt,
              options: q.options,
            })),
          }
        : null;

      res.json({
        lesson: loaded.lesson,
        progress: prog,
        quiz: safeQuiz,
      });
    } catch (err) {
      next(err);
    }
  });

  // Short-Lived Signed Video Playback URL (403 for unpaid/revoked/paused/locked!)
  router.get('/api/portal/lessons/:lessonId/playback', limit, async (req: Request, res: Response, next: NextFunction) => {
    try {
      const sess = await resolveOptionalSession(req);
      if (!sess) { res.status(401).json({ error: 'Authentication required.' }); return; }
      const lessonId = parseUuid(req.params.lessonId);
      if (!lessonId) { res.status(400).json({ error: 'Invalid lesson ID.' }); return; }

      const staff = isStaffRole(sess.role);
      const loaded = await withTenantDb({ userId: sess.userId, workspaceId: sess.workspaceId }, async (tx) => {
        const [lesson] = await tx.select().from(lmsLessons).where(and(eq(lmsLessons.id, lessonId), eq(lmsLessons.workspaceId, sess.workspaceId))).limit(1);
        if (!lesson) return null;
        const [enr] = await tx
          .select()
          .from(enrollments)
          .where(and(eq(enrollments.workspaceId, sess.workspaceId), eq(enrollments.userId, sess.userId), eq(enrollments.lmsProductId, lesson.productId)))
          .limit(1);
        const allQuizzes = await tx.select().from(lmsQuizzes).where(eq(lmsQuizzes.productId, lesson.productId));
        const progs = enr ? await tx.select().from(lessonProgress).where(eq(lessonProgress.enrollmentId, enr.id)) : [];
        return { lesson, enr, allQuizzes, progs };
      });
      if (!loaded) { res.status(404).json({ error: 'Lesson not found.' }); return; }

      const active = loaded.enr && loaded.enr.status === 'active' && (!loaded.enr.expiresAt || loaded.enr.expiresAt.getTime() > Date.now());
      if (!staff && !active) {
        res.status(403).json({ error: 'Active paid enrollment required for protected video playback.' });
        return;
      }
      if (!staff && active) {
        const passedQuizLessonIds = new Set(loaded.progs.filter((p) => p.quizPassed).map((p) => p.lessonId));
        const quizIdToLessonId = new Map(loaded.allQuizzes.map((q) => [q.id, q.lessonId]));
        const drip = evaluateDripUnlock({
          dripMode: loaded.lesson.dripMode as any,
          dripDays: loaded.lesson.dripDays,
          dripAt: loaded.lesson.dripAt,
          prereqQuizId: loaded.lesson.prereqQuizId,
          enrolledAt: loaded.enr!.enrolledAt,
          passedQuizLessonIds,
          quizIdToLessonId,
        });
        if (!drip.unlocked) {
          res.status(403).json({ error: drip.reason || 'Lesson locked.' });
          return;
        }
      }
      if (!loaded.lesson.videoPlaybackId) {
        res.status(404).json({ error: 'No protected video attached to this lesson.' });
        return;
      }

      const signed = await getVideoProviderAdapter().signPlaybackUrl({
        provider: (loaded.lesson.videoProvider || getEnv().LMS_VIDEO_PROVIDER) as LmsVideoProviderName,
        playbackId: loaded.lesson.videoPlaybackId,
        viewerUserId: sess.userId,
        ttlSeconds: req.query.ttl ? Number(req.query.ttl) : undefined,
      });
      res.setHeader('Cache-Control', 'private, no-store');
      res.json(signed);
    } catch (err) {
      next(err);
    }
  });

  // Mark Lesson Complete (+ Auto-issue PDF Certificate + emit course.completed!)
  router.post('/api/portal/lessons/:lessonId/complete', limit, async (req: Request, res: Response, next: NextFunction) => {
    try {
      const sess = await resolveOptionalSession(req);
      if (!sess) { res.status(401).json({ error: 'Authentication required.' }); return; }
      const lessonId = parseUuid(req.params.lessonId);
      if (!lessonId) { res.status(400).json({ error: 'Invalid lesson ID.' }); return; }

      const out = await withTenantDb({ userId: sess.userId, workspaceId: sess.workspaceId }, async (tx) => {
        const [lesson] = await tx.select().from(lmsLessons).where(eq(lmsLessons.id, lessonId)).limit(1);
        if (!lesson) return null;
        const [enr] = await tx
          .select()
          .from(enrollments)
          .where(and(eq(enrollments.workspaceId, sess.workspaceId), eq(enrollments.userId, sess.userId), eq(enrollments.lmsProductId, lesson.productId)))
          .limit(1);
        if (!enr || enr.status !== 'active') return { forbidden: true as const };

        await tx
          .insert(lessonProgress)
          .values({
            workspaceId: sess.workspaceId,
            enrollmentId: enr.id,
            userId: sess.userId,
            lessonId,
            completed: true,
            completedAt: new Date(),
            updatedAt: new Date(),
          })
          .onConflictDoUpdate({
            target: [lessonProgress.enrollmentId, lessonProgress.lessonId],
            set: { completed: true, completedAt: new Date(), updatedAt: new Date() },
          });

        const allLessons = await tx.select({ id: lmsLessons.id }).from(lmsLessons).where(eq(lmsLessons.productId, lesson.productId));
        const done = await tx
          .select({ id: lessonProgress.id })
          .from(lessonProgress)
          .where(and(eq(lessonProgress.enrollmentId, enr.id), eq(lessonProgress.completed, true)));
        const courseDone = allLessons.length > 0 && done.length >= allLessons.length;

        let cert: typeof certificates.$inferSelect | null = null;
        if (courseDone) {
          const [prod] = await tx.select().from(lmsProducts).where(eq(lmsProducts.id, lesson.productId)).limit(1);
          const [existing] = await tx.select().from(certificates).where(eq(certificates.enrollmentId, enr.id)).limit(1);
          if (existing) {
            cert = existing;
          } else {
            const code = `CERT-${crypto.randomBytes(6).toString('hex').toUpperCase()}`;
            const issuedAt = new Date();
            const verifyUrl = `${getEnv().APP_ORIGIN.replace(/\/$/, '')}/certificates/verify/${code}`;
            const pdf = await buildCourseCertificatePdfBytes({
              courseTitle: prod?.title || 'LeadPulse Course',
              recipientName: sess.fullName,
              recipientEmail: sess.email,
              verificationCode: code,
              issuedAt,
              verifyUrl,
            });
            const [ins] = await tx
              .insert(certificates)
              .values({
                workspaceId: sess.workspaceId,
                enrollmentId: enr.id,
                lmsProductId: lesson.productId,
                userId: sess.userId,
                recipientName: sess.fullName,
                recipientEmail: sess.email,
                courseTitle: prod?.title || 'LeadPulse Course',
                verificationCode: code,
                pdfSha256: pdf.sha256,
                issuedAt,
              })
              .returning();
            cert = ins;
            certPdfCache.set(ins.id, pdf.bytes);
            await tx.update(enrollments).set({ completedAt: issuedAt, updatedAt: issuedAt }).where(eq(enrollments.id, enr.id));
          }
        }
        return {
          forbidden: false as const,
          courseDone,
          completedCount: done.length,
          totalLessons: allLessons.length,
          certificate: cert,
          productId: lesson.productId,
          contactId: enr.contactId,
        };
      });

      if (!out) { res.status(404).json({ error: 'Lesson not found.' }); return; }
      if (out.forbidden) { res.status(403).json({ error: 'Active enrollment required.' }); return; }

      if (out.courseDone && out.certificate) {
        await domainEvents.emit({
          type: 'course.completed',
          workspaceId: sess.workspaceId,
          actorUserId: sess.userId,
          entityType: 'lms_product',
          entityId: out.productId,
          payload: {
            userId: sess.userId,
            contactId: out.contactId,
            verificationCode: out.certificate.verificationCode,
            courseTitle: out.certificate.courseTitle,
          },
        });
      }
      res.json(out);
    } catch (err) {
      next(err);
    }
  });

  // Submit Quiz Attempt (grades, checks max attempts, records pass/fail for prerequisite drip!)
  router.post('/api/portal/lessons/:lessonId/quiz-submit', limit, async (req: Request, res: Response, next: NextFunction) => {
    try {
      const sess = await resolveOptionalSession(req);
      if (!sess) { res.status(401).json({ error: 'Authentication required.' }); return; }
      const lessonId = parseUuid(req.params.lessonId);
      if (!lessonId) { res.status(400).json({ error: 'Invalid lesson ID.' }); return; }
      const answers = (req.body?.answers && typeof req.body.answers === 'object' ? req.body.answers : {}) as Record<string, number>;

      const out = await withTenantDb({ userId: sess.userId, workspaceId: sess.workspaceId }, async (tx) => {
        const [lesson] = await tx.select().from(lmsLessons).where(eq(lmsLessons.id, lessonId)).limit(1);
        if (!lesson) return null;
        const [quiz] = await tx.select().from(lmsQuizzes).where(eq(lmsQuizzes.lessonId, lessonId)).limit(1);
        if (!quiz) return { noQuiz: true as const };
        const [enr] = await tx
          .select()
          .from(enrollments)
          .where(and(eq(enrollments.workspaceId, sess.workspaceId), eq(enrollments.userId, sess.userId), eq(enrollments.lmsProductId, lesson.productId)))
          .limit(1);
        if (!enr || enr.status !== 'active') return { forbidden: true as const };

        const [existing] = await tx
          .select()
          .from(lessonProgress)
          .where(and(eq(lessonProgress.enrollmentId, enr.id), eq(lessonProgress.lessonId, lessonId)))
          .limit(1);
        const attempts = existing?.quizAttemptsCount || 0;
        if (attempts >= quiz.maxAttempts && !existing?.quizPassed) {
          return { maxAttemptsReached: true as const };
        }

        const graded = gradeQuizAttempt({
          questions: quiz.questionsJson as QuizQuestion[],
          answers,
          passPercent: quiz.passPercent,
        });
        await tx
          .insert(lessonProgress)
          .values({
            workspaceId: sess.workspaceId,
            enrollmentId: enr.id,
            userId: sess.userId,
            lessonId,
            completed: graded.passed,
            completedAt: graded.passed ? new Date() : null,
            quizScorePercent: graded.scorePercent,
            quizPassed: graded.passed || Boolean(existing?.quizPassed),
            quizAttemptsCount: attempts + 1,
            quizAnswersJson: answers,
            updatedAt: new Date(),
          })
          .onConflictDoUpdate({
            target: [lessonProgress.enrollmentId, lessonProgress.lessonId],
            set: {
              completed: graded.passed || Boolean(existing?.completed),
              ...(graded.passed ? { completedAt: new Date() } : {}),
              quizScorePercent: graded.scorePercent,
              quizPassed: graded.passed || Boolean(existing?.quizPassed),
              quizAttemptsCount: attempts + 1,
              quizAnswersJson: answers,
              updatedAt: new Date(),
            },
          });
        return { graded, attemptNumber: attempts + 1, maxAttempts: quiz.maxAttempts };
      });
      if (!out) { res.status(404).json({ error: 'Lesson not found.' }); return; }
      if ('noQuiz' in out) { res.status(404).json({ error: 'No quiz attached to this lesson.' }); return; }
      if ('forbidden' in out) { res.status(403).json({ error: 'Active enrollment required.' }); return; }
      if ('maxAttemptsReached' in out) { res.status(409).json({ error: 'Maximum quiz attempts reached.' }); return; }
      res.json(out);
    } catch (err) {
      next(err);
    }
  });

  // Homework Submission
  router.post('/api/portal/lessons/:lessonId/homework', limit, async (req: Request, res: Response, next: NextFunction) => {
    try {
      const sess = await resolveOptionalSession(req);
      if (!sess) { res.status(401).json({ error: 'Authentication required.' }); return; }
      const lessonId = parseUuid(req.params.lessonId);
      const homeworkText = String(req.body?.homeworkText || '').trim().slice(0, 10000);
      if (!lessonId || !homeworkText) { res.status(400).json({ error: 'Homework submission text required.' }); return; }

      const out = await withTenantDb({ userId: sess.userId, workspaceId: sess.workspaceId }, async (tx) => {
        const [lesson] = await tx.select().from(lmsLessons).where(eq(lmsLessons.id, lessonId)).limit(1);
        if (!lesson) return null;
        const [enr] = await tx
          .select()
          .from(enrollments)
          .where(and(eq(enrollments.workspaceId, sess.workspaceId), eq(enrollments.userId, sess.userId), eq(enrollments.lmsProductId, lesson.productId)))
          .limit(1);
        if (!enr || enr.status !== 'active') return { forbidden: true as const };

        await tx
          .insert(lessonProgress)
          .values({
            workspaceId: sess.workspaceId,
            enrollmentId: enr.id,
            userId: sess.userId,
            lessonId,
            homeworkText,
            homeworkSubmittedAt: new Date(),
            completed: true,
            completedAt: new Date(),
            updatedAt: new Date(),
          })
          .onConflictDoUpdate({
            target: [lessonProgress.enrollmentId, lessonProgress.lessonId],
            set: {
              homeworkText,
              homeworkSubmittedAt: new Date(),
              completed: true,
              completedAt: new Date(),
              updatedAt: new Date(),
            },
          });
        return { ok: true };
      });
      if (!out) { res.status(404).json({ error: 'Lesson not found.' }); return; }
      if ('forbidden' in out) { res.status(403).json({ error: 'Active enrollment required.' }); return; }
      res.json(out);
    } catch (err) {
      next(err);
    }
  });

  // Lesson Q&A Comments
  router.post('/api/portal/lessons/:lessonId/comments', limit, async (req: Request, res: Response, next: NextFunction) => {
    try {
      const sess = await resolveOptionalSession(req);
      if (!sess) { res.status(401).json({ error: 'Authentication required.' }); return; }
      const lessonId = parseUuid(req.params.lessonId);
      const body = String(req.body?.body || '').trim().slice(0, 2000);
      if (!lessonId || !body) { res.status(400).json({ error: 'Comment text required.' }); return; }

      const staff = isStaffRole(sess.role);
      const out = await withTenantDb({ userId: sess.userId, workspaceId: sess.workspaceId }, async (tx) => {
        const [lesson] = await tx.select().from(lmsLessons).where(eq(lmsLessons.id, lessonId)).limit(1);
        if (!lesson) return null;
        if (!staff) {
          const [enr] = await tx
            .select()
            .from(enrollments)
            .where(and(eq(enrollments.workspaceId, sess.workspaceId), eq(enrollments.userId, sess.userId), eq(enrollments.lmsProductId, lesson.productId)))
            .limit(1);
          if (!enr || enr.status !== 'active') return { forbidden: true as const };
        }
        const entry = {
          id: crypto.randomUUID(),
          userId: sess.userId,
          authorName: sess.fullName,
          body,
          createdAt: new Date().toISOString(),
        };
        const nextComments = [...(lesson.commentsJson || []), entry].slice(-200);
        await tx.update(lmsLessons).set({ commentsJson: nextComments, updatedAt: new Date() }).where(eq(lmsLessons.id, lessonId));
        return { comment: entry, comments: nextComments };
      });
      if (!out) { res.status(404).json({ error: 'Lesson not found.' }); return; }
      if ('forbidden' in out) { res.status(403).json({ error: 'Active enrollment required.' }); return; }
      res.status(201).json(out);
    } catch (err) {
      next(err);
    }
  });

  // Download Completion Certificate PDF (ownership checked!)
  router.get('/api/portal/certificates/:id/pdf', limit, async (req: Request, res: Response, next: NextFunction) => {
    try {
      const sess = await resolveOptionalSession(req);
      if (!sess) { res.status(401).send('Authentication required.'); return; }
      const certId = parseUuid(req.params.id);
      if (!certId) { res.status(400).send('Invalid ID'); return; }
      const [cert] = await withTenantDb({ userId: sess.userId, workspaceId: sess.workspaceId }, (tx) =>
        tx.select().from(certificates).where(and(eq(certificates.id, certId), eq(certificates.workspaceId, sess.workspaceId))).limit(1)
      );
      if (!cert || (!isStaffRole(sess.role) && cert.userId !== sess.userId)) {
        res.status(404).send('Certificate not found.');
        return;
      }
      let buf = certPdfCache.get(cert.id);
      if (!buf) {
        const rebuilt = await buildCourseCertificatePdfBytes({
          courseTitle: cert.courseTitle,
          recipientName: cert.recipientName,
          recipientEmail: cert.recipientEmail,
          verificationCode: cert.verificationCode,
          issuedAt: cert.issuedAt,
          verifyUrl: `${getEnv().APP_ORIGIN.replace(/\/$/, '')}/certificates/verify/${cert.verificationCode}`,
        });
        buf = rebuilt.bytes;
        certPdfCache.set(cert.id, buf);
      }
      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader('Content-Disposition', `attachment; filename="certificate-${cert.verificationCode}.pdf"`);
      res.send(buf);
    } catch (err) {
      next(err);
    }
  });

  return router;
}

// ==========================================
// ADMIN LMS CREATOR ROUTER (/api/lms/*)
// ==========================================
export function createLmsAdminRouter(
  apiRateLimit: (req: Request, res: Response, next: NextFunction) => void | Promise<void>
) {
  const router = Router();
  router.use(apiRateLimit, requireAuth);

  router.get('/lms/overview', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const auth = req.auth!;
      const data = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, async (tx) => {
        const prods = await tx
          .select()
          .from(lmsProducts)
          .where(and(eq(lmsProducts.workspaceId, auth.workspaceId), isNull(lmsProducts.deletedAt)))
          .orderBy(desc(lmsProducts.createdAt));
        const mods = await tx.select().from(lmsModules).where(eq(lmsModules.workspaceId, auth.workspaceId)).orderBy(asc(lmsModules.position));
        const lessons = await tx.select().from(lmsLessons).where(eq(lmsLessons.workspaceId, auth.workspaceId)).orderBy(asc(lmsLessons.position));
        const quizzes = await tx.select().from(lmsQuizzes).where(eq(lmsQuizzes.workspaceId, auth.workspaceId));
        const offers = await tx
          .select()
          .from(lmsOffers)
          .where(and(eq(lmsOffers.workspaceId, auth.workspaceId), isNull(lmsOffers.deletedAt)))
          .orderBy(desc(lmsOffers.createdAt));
        const joins = await tx.select().from(offerProducts).where(eq(offerProducts.workspaceId, auth.workspaceId));
        const enrs = await tx.select().from(enrollments).where(eq(enrollments.workspaceId, auth.workspaceId)).orderBy(desc(enrollments.enrolledAt));
        const certs = await tx.select().from(certificates).where(eq(certificates.workspaceId, auth.workspaceId)).orderBy(desc(certificates.issuedAt));
        return { prods, mods, lessons, quizzes, offers, joins, enrs, certs };
      });

      res.json({
        videoProvider: getEnv().LMS_VIDEO_PROVIDER,
        videoProviderConfigured: isVideoProviderConfigured(),
        playbackTtlSeconds: getEnv().LMS_PLAYBACK_TTL_SECONDS,
        products: data.prods.map((p) => ({
          ...p,
          modules: data.mods
            .filter((m) => m.productId === p.id)
            .map((m) => ({
              ...m,
              lessons: data.lessons
                .filter((l) => l.moduleId === m.id)
                .map((l) => ({
                  ...l,
                  quiz: data.quizzes.find((q) => q.lessonId === l.id) || null,
                })),
            })),
        })),
        offers: data.offers.map((o) => ({
          ...o,
          lmsProductIds: data.joins.filter((j) => j.offerId === o.id).map((j) => j.lmsProductId),
        })),
        enrollments: data.enrs,
        certificates: data.certs,
      });
    } catch (err) {
      next(err);
    }
  });

  router.post('/lms/products', requireRole('owner', 'admin', 'manager'), async (req: Request, res: Response, next: NextFunction) => {
    try {
      const auth = req.auth!;
      const parsed = createProductSchema.safeParse(req.body);
      if (!parsed.success) { res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid product.' }); return; }
      const slug = `${slugify(parsed.data.title, 'course')}-${crypto.randomBytes(2).toString('hex')}`;
      const [product] = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, (tx) =>
        tx
          .insert(lmsProducts)
          .values({
            workspaceId: auth.workspaceId,
            slug,
            ...parsed.data,
            createdByUserId: auth.userId,
          })
          .returning()
      );
      res.status(201).json({ product });
    } catch (err) {
      next(err);
    }
  });

  // Step 15: Set Skool-style minCommunityLevel (0..9) on an LMS course product
  router.patch('/lms/products/:productId/level-gate', requireRole('owner', 'admin', 'manager'), async (req: Request, res: Response, next: NextFunction) => {
    try {
      const auth = req.auth!;
      const productId = parseUuid(req.params.productId);
      if (!productId) { res.status(400).json({ error: 'Invalid product ID.' }); return; }
      const minLevel = Math.max(0, Math.min(9, Math.floor(Number(req.body?.minCommunityLevel ?? 0))));
      const [updated] = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, (tx) =>
        tx
          .update(lmsProducts)
          .set({ minCommunityLevel: minLevel, updatedAt: new Date() })
          .where(and(eq(lmsProducts.id, productId), eq(lmsProducts.workspaceId, auth.workspaceId)))
          .returning()
      );
      if (!updated) { res.status(404).json({ error: 'Product not found.' }); return; }
      res.json({ product: updated });
    } catch (err) {
      next(err);
    }
  });

  router.post('/lms/products/:productId/modules', requireRole('owner', 'admin', 'manager'), async (req: Request, res: Response, next: NextFunction) => {
    try {
      const auth = req.auth!;
      const productId = parseUuid(req.params.productId);
      const parsed = createModuleSchema.safeParse(req.body);
      if (!productId || !parsed.success) { res.status(400).json({ error: 'Invalid module payload.' }); return; }
      const [moduleRow] = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, (tx) =>
        tx
          .insert(lmsModules)
          .values({
            workspaceId: auth.workspaceId,
            productId,
            title: parsed.data.title,
            description: parsed.data.description,
            position: parsed.data.position,
            dripMode: parsed.data.dripMode,
            dripDays: parsed.data.dripDays,
            dripAt: parsed.data.dripAt ? new Date(parsed.data.dripAt) : null,
            prereqQuizId: parsed.data.prereqQuizId ?? null,
          })
          .returning()
      );
      res.status(201).json({ module: moduleRow });
    } catch (err) {
      next(err);
    }
  });

  router.post('/lms/products/:productId/lessons', requireRole('owner', 'admin', 'manager'), async (req: Request, res: Response, next: NextFunction) => {
    try {
      const auth = req.auth!;
      const productId = parseUuid(req.params.productId);
      if (!productId) { res.status(400).json({ error: 'Invalid product ID.' }); return; }
      const parsed = createLessonSchema.safeParse(req.body);
      if (!parsed.success) { res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid lesson payload.' }); return; }
      const [lesson] = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, (tx) =>
        tx
          .insert(lmsLessons)
          .values({
            workspaceId: auth.workspaceId,
            productId,
            moduleId: parsed.data.moduleId,
            title: parsed.data.title,
            lessonType: parsed.data.lessonType,
            position: parsed.data.position,
            contentText: parsed.data.contentText,
            audioUrl: parsed.data.audioUrl,
            attachmentFilename: parsed.data.attachmentFilename ?? null,
            attachmentObjectKey: parsed.data.attachmentObjectKey ?? null,
            videoProvider: parsed.data.videoProvider ?? null,
            videoAssetId: parsed.data.videoAssetId ?? null,
            videoPlaybackId: parsed.data.videoPlaybackId ?? null,
            videoDurationSec: parsed.data.videoDurationSec,
            videoUploadStatus: parsed.data.videoPlaybackId ? 'ready' : 'none',
            dripMode: parsed.data.dripMode,
            dripDays: parsed.data.dripDays,
            dripAt: parsed.data.dripAt ? new Date(parsed.data.dripAt) : null,
            prereqQuizId: parsed.data.prereqQuizId ?? null,
            homeworkPrompt: parsed.data.homeworkPrompt,
            isPreview: parsed.data.isPreview,
          })
          .returning()
      );
      res.status(201).json({ lesson });
    } catch (err) {
      next(err);
    }
  });

  // Protected Video Direct Upload (Mux / Cloudflare Stream / Bunny Stream)
  router.post('/lms/lessons/:lessonId/video-upload', requireRole('owner', 'admin', 'manager'), async (req: Request, res: Response) => {
    try {
      const auth = req.auth!;
      const lessonId = parseUuid(req.params.lessonId);
      if (!lessonId) { res.status(400).json({ error: 'Invalid lesson ID.' }); return; }
      const provider = (['mux', 'cloudflare_stream', 'bunny_stream'].includes(String(req.body?.provider))
        ? String(req.body.provider)
        : getEnv().LMS_VIDEO_PROVIDER) as LmsVideoProviderName;

      const [lesson] = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, (tx) =>
        tx.select().from(lmsLessons).where(and(eq(lmsLessons.id, lessonId), eq(lmsLessons.workspaceId, auth.workspaceId))).limit(1)
      );
      if (!lesson) { res.status(404).json({ error: 'Lesson not found.' }); return; }

      const upload = await getVideoProviderAdapter().createDirectUpload({
        provider,
        title: lesson.title,
        workspaceId: auth.workspaceId,
        lessonId: lesson.id,
      });

      await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, (tx) =>
        tx
          .update(lmsLessons)
          .set({
            videoProvider: upload.provider,
            videoAssetId: upload.assetId,
            videoPlaybackId: upload.playbackId,
            videoUploadStatus: 'awaiting_upload',
            updatedAt: new Date(),
          })
          .where(eq(lmsLessons.id, lesson.id))
      );

      res.status(201).json(upload);
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
    }
  });

  router.post('/lms/lessons/:lessonId/quiz', requireRole('owner', 'admin', 'manager'), async (req: Request, res: Response, next: NextFunction) => {
    try {
      const auth = req.auth!;
      const lessonId = parseUuid(req.params.lessonId);
      if (!lessonId) { res.status(400).json({ error: 'Invalid lesson ID.' }); return; }
      const parsed = createQuizSchema.safeParse(req.body);
      if (!parsed.success) { res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid quiz payload.' }); return; }
      const quiz = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, async (tx) => {
        const [lesson] = await tx.select().from(lmsLessons).where(and(eq(lmsLessons.id, lessonId), eq(lmsLessons.workspaceId, auth.workspaceId))).limit(1);
        if (!lesson) return null;
        const [row] = await tx
          .insert(lmsQuizzes)
          .values({
            workspaceId: auth.workspaceId,
            productId: lesson.productId,
            lessonId,
            title: parsed.data.title,
            passPercent: parsed.data.passPercent,
            maxAttempts: parsed.data.maxAttempts,
            questionsJson: parsed.data.questions,
          })
          .onConflictDoUpdate({
            target: lmsQuizzes.lessonId,
            set: {
              title: parsed.data.title,
              passPercent: parsed.data.passPercent,
              maxAttempts: parsed.data.maxAttempts,
              questionsJson: parsed.data.questions,
              updatedAt: new Date(),
            },
          })
          .returning();
        return row;
      });
      if (!quiz) { res.status(404).json({ error: 'Lesson not found.' }); return; }
      res.status(201).json({ quiz });
    } catch (err) {
      next(err);
    }
  });

  // Decoupled Offers (optionally auto-creates matching Step 4 Product + Price for Stripe Checkout!)
  router.post('/lms/offers', requireRole('owner', 'admin', 'manager'), async (req: Request, res: Response, next: NextFunction) => {
    try {
      const auth = req.auth!;
      const parsed = createOfferSchema.safeParse(req.body);
      if (!parsed.success) { res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid offer payload.' }); return; }
      const d = parsed.data;
      const slug = `${slugify(d.title, 'offer')}-${crypto.randomBytes(2).toString('hex')}`;

      const result = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, async (tx) => {
        let step4ProductId = d.step4ProductId ?? null;
        let step4PriceId = d.step4PriceId ?? null;

        if (!step4ProductId && d.createStep4Product) {
          const [s4Prod] = await tx
            .insert(products)
            .values({
              workspaceId: auth.workspaceId,
              name: d.title,
              description: d.description,
              productType: 'main',
            })
            .returning();
          step4ProductId = s4Prod.id;
          const [s4Price] = await tx
            .insert(prices)
            .values({
              workspaceId: auth.workspaceId,
              productId: s4Prod.id,
              unitAmountCents: d.billingType === 'payment_plan'
                ? Math.round(d.priceCents / Math.max(1, d.installmentCount))
                : d.priceCents,
              currency: d.currency,
              billingInterval:
                d.billingType === 'one_time' ? 'one_time' : d.billingInterval === 'year' ? 'year' : 'month',
            })
            .returning();
          step4PriceId = s4Price.id;
        }

        const [offer] = await tx
          .insert(lmsOffers)
          .values({
            workspaceId: auth.workspaceId,
            slug,
            title: d.title,
            description: d.description,
            billingType: d.billingType,
            priceCents: d.priceCents,
            currency: d.currency,
            billingInterval: d.billingInterval ?? null,
            installmentCount: d.installmentCount,
            couponCode: d.couponCode ?? null,
            step4ProductId,
            step4PriceId,
            crossSellHeadline: d.crossSellHeadline,
            isPublished: d.isPublished,
          })
          .returning();

        for (const pid of d.lmsProductIds) {
          await tx
            .insert(offerProducts)
            .values({ workspaceId: auth.workspaceId, offerId: offer.id, lmsProductId: pid })
            .onConflictDoNothing();
        }
        return offer;
      });

      res.status(201).json({ offer: result });
    } catch (err) {
      next(err);
    }
  });

  router.post('/lms/offers/:offerId/grant', requireRole('owner', 'admin', 'manager'), async (req: Request, res: Response, next: NextFunction) => {
    try {
      const auth = req.auth!;
      const offerId = parseUuid(req.params.offerId);
      if (!offerId) { res.status(400).json({ error: 'Invalid offer ID.' }); return; }
      let targetUserId = parseUuid(req.body?.userId) || undefined;
      if (!targetUserId && typeof req.body?.email === 'string' && req.body.email.includes('@')) {
        const m = await ensurePortalMemberUser({
          workspaceId: auth.workspaceId,
          email: String(req.body.email),
          fullName: typeof req.body?.fullName === 'string' ? req.body.fullName : undefined,
        });
        targetUserId = m.userId;
      }
      const resGrant = await grantOfferToUser({
        workspaceId: auth.workspaceId,
        actorUserId: auth.userId,
        offerId,
        userId: targetUserId,
        contactId: parseUuid(req.body?.contactId),
        source: 'admin_manual_grant',
      });
      res.json(resGrant);
    } catch (err) {
      next(err);
    }
  });

  router.post('/lms/offers/:offerId/revoke', requireRole('owner', 'admin', 'manager'), async (req: Request, res: Response, next: NextFunction) => {
    try {
      const auth = req.auth!;
      const offerId = parseUuid(req.params.offerId);
      if (!offerId) { res.status(400).json({ error: 'Invalid offer ID.' }); return; }
      const resRev = await revokeOfferFromUser({
        workspaceId: auth.workspaceId,
        actorUserId: auth.userId,
        offerId,
        userId: parseUuid(req.body?.userId) || undefined,
        contactId: parseUuid(req.body?.contactId),
        targetStatus: req.body?.status === 'paused' ? 'paused' : 'revoked',
        reason: String(req.body?.reason || 'admin_manual_revoke'),
      });
      res.json(resRev);
    } catch (err) {
      next(err);
    }
  });

  return router;
}
