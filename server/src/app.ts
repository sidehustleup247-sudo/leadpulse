import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express, { type NextFunction, type Request, type Response } from 'express';
import cookieParser from 'cookie-parser';
import helmet from 'helmet';
import { and, asc, desc, eq, isNull } from 'drizzle-orm';
import { getEnv } from './env.js';
import {
  encryptSecret,
  generateApiKey,
  generateOpaqueToken,
  hashPassword,
  sha256Hex,
  verifyPassword,
} from './crypto.js';
import { checkDbHealth, getSystemDb, withTenantDb } from './db/index.js';
import {
  agencies,
  apiKeys,
  auditLogs,
  jobs,
  legacyFunnels,
  legacyLeads,
  mediaAssets,
  sessions,
  users,
  webhookEndpoints,
  workspaceMemberships,
  workspaces,
} from './db/schema.js';
import { checkRedisHealth, createRedisRateLimiter } from './redis.js';
import { enqueueWorkspaceJob } from './queue.js';
import {
  buildPrivateObjectKey,
  createPresignedDownloadUrl,
  createPresignedUploadUrl,
} from './storage.js';
import { requireAuth, requireRole, SESSION_COOKIE_NAME } from './middleware/auth.js';
import { createCrmRouter } from './routes/crm.js';
import { createFormsAdminRouter, createFormsPublicRouter } from './routes/forms.js';
import { createFunnelsAdminRouter, createFunnelsPublicRouter } from './routes/funnels.js';
import {
  createHostRoutingMiddleware,
  createSitesAdminRouter,
  createSitesPublicPreviewRouter,
} from './routes/sites.js';
import { createInboxAdminRouter, createInboxPublicRouter } from './routes/inbox.js';
import { createEmailAdminRouter, createEmailPublicRouter } from './routes/email.js';
import { createSmsAdminRouter, createSmsPublicRouter } from './routes/sms.js';
import { createWhatsAppAdminRouter, createWhatsAppPublicRouter } from './routes/whatsapp.js';
import { createSocialAdminRouter, createSocialPublicRouter } from './routes/social.js';
import { createAiAgentAdminRouter } from './routes/ai-agent.js';
import { wireAiAutoReplyListener } from './ai/service.js';
import { createLeadAdsAdminRouter, createLeadAdsPublicRouter } from './routes/lead-ads.js';
import { createPaymentsAdminRouter, createPaymentsPublicRouter } from './routes/payments.js';
import { createSocialPlannerAdminRouter, createSocialPlannerPublicRouter } from './routes/social-planner.js';
import { createAffiliatesAdminRouter, createAffiliatesPublicRouter } from './routes/affiliates.js';
import { wireAffiliatePaymentListener } from './affiliates/service.js';
import { createStorefrontAdminRouter, createStorefrontPublicRouter } from './routes/storefront.js';
import { wireStorefrontOrderListener } from './storefront/service.js';
import { createOutboundAdminRouter } from './routes/outbound.js';
import { createDiscoveryAdminRouter } from './routes/discovery.js';
import { createRetentionAdminRouter, createRetentionPublicRouter } from './routes/retention.js';
import { createEnterpriseAdminRouter, createEnterprisePublicRouter } from './routes/enterprise.js';
import { createCalendarsAdminRouter, createCalendarsPublicRouter } from './routes/calendars.js';
import { createWorkflowsAdminRouter, createWorkflowsPublicRouter } from './routes/workflows.js';
import { createCallsAdminRouter, createCallsPublicRouter } from './routes/calls.js';
import { createReviewsAdminRouter, createReviewsPublicRouter } from './routes/reviews.js';
import { createDocumentsAdminRouter, createDocumentsPublicRouter } from './routes/documents.js';
import { createLmsAdminRouter, createLmsPublicRouter } from './routes/lms.js';
import { createCommunitiesAdminRouter, createCommunitiesPortalRouter } from './routes/communities.js';
import { createAnalyticsAdminRouter, createAnalyticsPublicRouter } from './routes/analytics.js';
import { createMobileAdminRouter, createMobilePublicRouter } from './routes/mobile.js';
import { createPlatformAdminRouter } from './routes/platform.js';
import { captureExceptionSentry, getObservabilityStatus, telemetryMiddleware } from './platform/observability.js';
import {
  createApiKeySchema,
  createWebhookSchema,
  createWorkspaceSchema,
  enqueueJobSchema,
  legacyStateSchema,
  loginSchema,
  mediaUploadRequestSchema,
  signupSchema,
  slugify,
  switchWorkspaceSchema,
} from './validation.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const FRONTEND_ROOT = path.resolve(__dirname, '../..');

const ALLOWED_STATIC_FILES: Record<string, string> = {
  '/': 'index.html',
  '/index.html': 'index.html',
  '/styles.css': 'styles.css',
  '/app.js': 'app.js',
  '/finder.js': 'finder.js',
  '/finder-map.js': 'finder-map.js',
  '/login': 'login.html',
  '/login.html': 'login.html',
  '/login.css': 'login.css',
  '/login.js': 'login.js',
  '/welcome': 'landing.html',
  '/landing.html': 'landing.html',
  '/landing.css': 'landing.css',
  '/landing.js': 'landing.js',
  '/vendor/fonts/instrument-sans-latin.woff2': 'vendor/fonts/instrument-sans-latin.woff2',
  '/vendor/fonts/instrument-sans-latin-ext.woff2': 'vendor/fonts/instrument-sans-latin-ext.woff2',
  '/vendor/fonts/inter-latin.woff2': 'vendor/fonts/inter-latin.woff2',
  '/vendor/fonts/inter-latin-ext.woff2': 'vendor/fonts/inter-latin-ext.woff2',
  '/vendor/maplibre-gl-csp.js': 'vendor/maplibre/maplibre-gl-csp.js',
  '/vendor/maplibre-gl-csp-worker.js': 'vendor/maplibre/maplibre-gl-csp-worker.js',
  '/vendor/maplibre-gl.css': 'vendor/maplibre/maplibre-gl.css',
  '/presets.js': 'presets.js',
  '/store.js': 'store.js',
  '/crm.js': 'crm.js',
  '/form-renderer.js': 'form-renderer.js',
  '/form-public.css': 'form-public.css',
  '/forms-builder.js': 'forms-builder.js',
  '/funnel-public.js': 'funnel-public.js',
  '/funnels-ui.js': 'funnels-ui.js',
  '/site-public.css': 'site-public.css',
  '/site-public.js': 'site-public.js',
  '/sites-builder.js': 'sites-builder.js',
  '/inbox-ui.js': 'inbox-ui.js',
  '/ai-agent-ui.js': 'ai-agent-ui.js',
  '/chat-widget.js': 'chat-widget.js',
  '/email-ui.js': 'email-ui.js',
  '/sms-ui.js': 'sms-ui.js',
  '/calendars-ui.js': 'calendars-ui.js',
  '/book-widget.js': 'book-widget.js',
  '/workflows-ui.js': 'workflows-ui.js',
  '/calls-ui.js': 'calls-ui.js',
  '/lp-dni.js': 'lp-dni.js',
  '/reviews-ui.js': 'reviews-ui.js',
  '/review-widget.js': 'review-widget.js',
  '/docs-ui.js': 'docs-ui.js',
  '/courses-ui.js': 'courses-ui.js',
  '/communities-ui.js': 'communities-ui.js',
  '/analytics-ui.js': 'analytics-ui.js',
  '/lead-ads-ui.js': 'lead-ads-ui.js',
  '/social-planner-ui.js': 'social-planner-ui.js',
  '/affiliates-ui.js': 'affiliates-ui.js',
  '/affiliates-portal.js': 'affiliates-portal.js',
  '/storefront-ui.js': 'storefront-ui.js',
  '/storefront-public.js': 'storefront-public.js',
  '/outbound-ui.js': 'outbound-ui.js',
  '/discovery-ui.js': 'discovery-ui.js',
  '/retention-ui.js': 'retention-ui.js',
  '/retention-public.js': 'retention-public.js',
  '/enterprise-ui.js': 'enterprise-ui.js',
  '/pwa-mobile.js': 'pwa-mobile.js',
  '/platform-ui.js': 'platform-ui.js',
  '/shell-ui.js': 'shell-ui.js',
  '/theme-init.js': 'theme-init.js',
  '/ui-feedback.js': 'ui-feedback.js',
};

const MIME_BY_EXT: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.woff2': 'font/woff2',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
};

const SESSION_TTL_MS = 1000 * 60 * 60 * 24 * 14; // 14 days

function setSessionCookie(res: Response, rawToken: string) {
  const env = getEnv();
  res.cookie(SESSION_COOKIE_NAME, rawToken, {
    httpOnly: true,
    sameSite: 'lax',
    secure: env.COOKIE_SECURE,
    path: '/',
    maxAge: SESSION_TTL_MS,
  });
}

function clearSessionCookie(res: Response) {
  const env = getEnv();
  res.clearCookie(SESSION_COOKIE_NAME, {
    httpOnly: true,
    sameSite: 'lax',
    secure: env.COOKIE_SECURE,
    path: '/',
  });
}

async function writeAuditLog(params: {
  userId: string;
  workspaceId: string;
  action: string;
  entityType: string;
  entityId?: string;
  metadata?: Record<string, unknown>;
  ip?: string;
}) {
  await withTenantDb(
    { userId: params.userId, workspaceId: params.workspaceId },
    async (tx) => {
      await tx.insert(auditLogs).values({
        workspaceId: params.workspaceId,
        actorUserId: params.userId,
        action: params.action,
        entityType: params.entityType,
        entityId: params.entityId ?? null,
        metadataJson: params.metadata ?? {},
        ipAddress: params.ip ?? null,
      });
    }
  );
}

export function createApp() {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 1);

  app.use(
    helmet({
      contentSecurityPolicy: {
        directives: {
          defaultSrc: ["'self'"],
          scriptSrc: ["'self'", 'https://challenges.cloudflare.com'],
          workerSrc: ["'self'", 'blob:'],
          childSrc: ["'self'", 'blob:'],
          styleSrc: ["'self'", "'unsafe-inline'"],
          imgSrc: ["'self'", 'data:', 'blob:', 'https:'],
          fontSrc: ["'self'", 'data:', 'https:'],
          connectSrc: [
            "'self'",
            'ws:',
            'wss:',
            'https://nominatim.openstreetmap.org',
            'https://overpass-api.de',
            'https://tiles.openfreemap.org',
            'https://server.arcgisonline.com',
            'https://challenges.cloudflare.com',
            'https://*.supabase.co',
          ],
          frameSrc: ["'self'", 'https://challenges.cloudflare.com'],
          objectSrc: ["'none'"],
          baseUri: ["'self'"],
        },
      },
      crossOriginEmbedderPolicy: false,
    })
  );

  // Raw body parser MUST run before express.json() so Stripe & Email webhook HMAC verification get exact bytes
  app.use('/api/webhooks/stripe', express.raw({ type: 'application/json', limit: '2mb' }));
  app.use('/api/webhooks/email', express.raw({ type: 'application/json', limit: '2mb' }));
  app.use('/api/webhooks/whatsapp', express.raw({ type: 'application/json', limit: '2mb' }));
  app.use('/api/webhooks/social', express.raw({ type: 'application/json', limit: '2mb' }));
  app.use('/api/webhooks/meta-leads', express.raw({ type: 'application/json', limit: '2mb' }));
  app.use('/api/webhooks/razorpay', express.raw({ type: 'application/json', limit: '2mb' }));
  app.use('/api/webhooks/paypal', express.raw({ type: 'application/json', limit: '2mb' }));
  app.use('/api/webhooks/twilio', express.urlencoded({ extended: false }));
  app.use('/api/webhooks/voice', express.urlencoded({ extended: false }));

  app.use(express.json({ limit: '2mb' }));
  app.use(cookieParser());
  app.use(telemetryMiddleware);

  // Step 5 SECURITY: Separate-origin Host-header router MUST execute before admin auth/routes!
  // Requests to verified custom domains or `*.sites.<suffix>` never see admin cookies or admin APIs.
  app.use(createHostRoutingMiddleware());

  const authRateLimit = createRedisRateLimiter({
    keyPrefix: 'auth',
    limit: 20,
    windowSeconds: 60,
  });
  const apiRateLimit = createRedisRateLimiter({
    keyPrefix: 'api',
    limit: 240,
    windowSeconds: 60,
  });

  // Health, Liveness & Readiness checks (DB + Redis + Observability status)
  app.get('/api/health', async (_req: Request, res: Response) => {
    const [dbOk, redisOk] = await Promise.all([checkDbHealth(), checkRedisHealth()]);
    const healthy = dbOk && redisOk;
    res.status(healthy ? 200 : 503).json({
      ok: healthy,
      postgres: dbOk ? 'ok' : 'down',
      redis: redisOk ? 'ok' : 'down',
      observability: getObservabilityStatus(),
    });
  });

  app.get('/api/health/live', (_req: Request, res: Response) => {
    res.status(200).json({ ok: true, status: 'alive', uptimeSec: Math.round(process.uptime()) });
  });

  app.get('/api/health/ready', async (_req: Request, res: Response) => {
    const [dbOk, redisOk] = await Promise.all([checkDbHealth(), checkRedisHealth()]);
    const ready = dbOk && redisOk;
    res.status(ready ? 200 : 503).json({
      ready,
      postgres: dbOk ? 'ready' : 'down',
      redis: redisOk ? 'ready' : 'down',
    });
  });

  // ==========================================
  // AUTHENTICATION (Real DB + scrypt + revocable sessions)
  // ==========================================

  app.post('/api/auth/signup', authRateLimit, async (req: Request, res: Response, next: NextFunction) => {
    try {
      const parsed = signupSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid signup input.' });
        return;
      }
      const { email, password, fullName, workspaceName, agencyName } = parsed.data;
      const sysDb = getSystemDb();

      const existing = await sysDb
        .select({ id: users.id })
        .from(users)
        .where(eq(users.email, email))
        .limit(1);
      if (existing.length > 0) {
        res.status(409).json({ error: 'An account with this email already exists.' });
        return;
      }

      const uniqueSuffix = generateOpaqueToken(4).toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 6);
      const created = await sysDb.transaction(async (tx) => {
        const [user] = await tx
          .insert(users)
          .values({
            email,
            passwordHash: hashPassword(password),
            fullName,
            lastLoginAt: new Date(),
          })
          .returning({ id: users.id, email: users.email, fullName: users.fullName });

        const agencyLabel = agencyName || `${fullName}'s Agency`;
        const [agency] = await tx
          .insert(agencies)
          .values({
            name: agencyLabel,
            slug: `${slugify(agencyLabel, 'agency')}-${uniqueSuffix}`,
            brandName: workspaceName,
          })
          .returning();

        const [workspace] = await tx
          .insert(workspaces)
          .values({
            agencyId: agency.id,
            name: workspaceName,
            slug: `${slugify(workspaceName, 'workspace')}-${uniqueSuffix}`,
          })
          .returning();

        await tx.insert(workspaceMemberships).values({
          workspaceId: workspace.id,
          userId: user.id,
          role: 'owner',
        });

        const rawToken = generateOpaqueToken(32);
        await tx.insert(sessions).values({
          userId: user.id,
          activeWorkspaceId: workspace.id,
          tokenHash: sha256Hex(rawToken),
          ipAddress: req.ip ?? null,
          userAgent: typeof req.headers['user-agent'] === 'string' ? req.headers['user-agent'].slice(0, 300) : null,
          expiresAt: new Date(Date.now() + SESSION_TTL_MS),
        });

        return { user, workspace, agency, rawToken };
      });

      setSessionCookie(res, created.rawToken);
      await writeAuditLog({
        userId: created.user.id,
        workspaceId: created.workspace.id,
        action: 'auth.signup',
        entityType: 'workspace',
        entityId: created.workspace.id,
        ip: req.ip,
      });

      res.status(201).json({
        user: created.user,
        activeWorkspace: {
          id: created.workspace.id,
          name: created.workspace.name,
          slug: created.workspace.slug,
          role: 'owner',
        },
        workspaces: [
          {
            id: created.workspace.id,
            name: created.workspace.name,
            slug: created.workspace.slug,
            role: 'owner',
          },
        ],
      });
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/auth/login', authRateLimit, async (req: Request, res: Response, next: NextFunction) => {
    try {
      const parsed = loginSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: 'Please enter a valid email and password.' });
        return;
      }
      const { email, password } = parsed.data;
      const sysDb = getSystemDb();

      const [user] = await sysDb
        .select()
        .from(users)
        .where(and(eq(users.email, email), eq(users.isActive, true)))
        .limit(1);

      if (!user || !verifyPassword(password, user.passwordHash)) {
        res.status(401).json({ error: 'Invalid email or password.' });
        return;
      }

      const memberships = await sysDb
        .select({
          id: workspaces.id,
          name: workspaces.name,
          slug: workspaces.slug,
          role: workspaceMemberships.role,
        })
        .from(workspaceMemberships)
        .innerJoin(workspaces, eq(workspaces.id, workspaceMemberships.workspaceId))
        .where(eq(workspaceMemberships.userId, user.id))
        .orderBy(asc(workspaces.createdAt));

      if (memberships.length === 0) {
        res.status(403).json({ error: 'This account does not belong to any workspace.' });
        return;
      }

      const active = memberships[0];
      const rawToken = generateOpaqueToken(32);

      await sysDb.transaction(async (tx) => {
        await tx
          .update(users)
          .set({ lastLoginAt: new Date(), updatedAt: new Date() })
          .where(eq(users.id, user.id));

        await tx.insert(sessions).values({
          userId: user.id,
          activeWorkspaceId: active.id,
          tokenHash: sha256Hex(rawToken),
          ipAddress: req.ip ?? null,
          userAgent: typeof req.headers['user-agent'] === 'string' ? req.headers['user-agent'].slice(0, 300) : null,
          expiresAt: new Date(Date.now() + SESSION_TTL_MS),
        });
      });

      setSessionCookie(res, rawToken);
      await writeAuditLog({
        userId: user.id,
        workspaceId: active.id,
        action: 'auth.login',
        entityType: 'user',
        entityId: user.id,
        ip: req.ip,
      });

      res.json({
        user: { id: user.id, email: user.email, fullName: user.fullName },
        activeWorkspace: active,
        workspaces: memberships,
      });
    } catch (err) {
      next(err);
    }
  });

  // Live auth provider availability (honest status for /login Google button & password reset)
  app.get('/api/auth/providers', (_req: Request, res: Response) => {
    const env = getEnv();
    const googleConfigured = Boolean(env.GOOGLE_CLIENT_ID?.trim() && env.GOOGLE_CLIENT_SECRET?.trim());
    const resetEmailConfigured = Boolean(env.RESEND_API_KEY?.trim() || env.POSTMARK_SERVER_TOKEN?.trim());
    const origin = env.APP_ORIGIN.replace(/\/+$/, '');
    res.json({
      google: googleConfigured,
      googleRedirectUri: `${origin}/api/auth/google/callback`,
      passwordResetEmail: resetEmailConfigured,
    });
  });

  const OAUTH_STATE_COOKIE = 'lp_oauth_state';

  function signOAuthPayload(payload: { state: string; verifier: string; next: string; exp: number }): string {
    const secret = getEnv().SESSION_SECRET;
    const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
    const sig = crypto.createHmac('sha256', secret).update(encoded).digest('base64url');
    return `${encoded}.${sig}`;
  }

  function verifyOAuthPayload(raw: string): { state: string; verifier: string; next: string; exp: number } | null {
    const parts = raw.split('.');
    if (parts.length !== 2) return null;
    const [encoded, sig] = parts;
    if (!encoded || !sig) return null;
    const expected = crypto.createHmac('sha256', getEnv().SESSION_SECRET).update(encoded).digest('base64url');
    const a = Buffer.from(sig);
    const b = Buffer.from(expected);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
    try {
      const parsed = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')) as {
        state?: unknown;
        verifier?: unknown;
        next?: unknown;
        exp?: unknown;
      };
      if (
        typeof parsed.state !== 'string' ||
        typeof parsed.verifier !== 'string' ||
        typeof parsed.next !== 'string' ||
        typeof parsed.exp !== 'number' ||
        parsed.exp <= Date.now()
      ) {
        return null;
      }
      return { state: parsed.state, verifier: parsed.verifier, next: parsed.next, exp: parsed.exp };
    } catch {
      return null;
    }
  }

  function sanitizeNextPath(raw: unknown): string {
    if (typeof raw !== 'string') return '/';
    if (!raw.startsWith('/') || raw.startsWith('//') || raw.includes('\\')) return '/';
    return raw.slice(0, 200);
  }

  // Real Google OAuth 2.0 + PKCE (S256) + HMAC-signed state cookie
  app.get('/api/auth/google/start', authRateLimit, (req: Request, res: Response) => {
    const env = getEnv();
    const safeNext = sanitizeNextPath(req.query.next);
    const clientId = env.GOOGLE_CLIENT_ID?.trim();
    const clientSecret = env.GOOGLE_CLIENT_SECRET?.trim();
    if (!clientId || !clientSecret) {
      const msg =
        'Google sign-in is not configured yet. Add GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET in Render (or sign in with your email and password below).';
      res.redirect(302, `/login?error=${encodeURIComponent(msg)}`);
      return;
    }

    const state = crypto.randomBytes(24).toString('base64url');
    const verifier = crypto.randomBytes(32).toString('base64url');
    const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
    const redirectUri = `${env.APP_ORIGIN.replace(/\/+$/, '')}/api/auth/google/callback`;

    res.cookie(
      OAUTH_STATE_COOKIE,
      signOAuthPayload({ state, verifier, next: safeNext, exp: Date.now() + 10 * 60 * 1000 }),
      {
        httpOnly: true,
        sameSite: 'lax',
        secure: env.COOKIE_SECURE,
        path: '/api/auth/google',
        maxAge: 10 * 60 * 1000,
      }
    );

    const authUrl = new URL('https://accounts.google.com/o/oauth2/v2/auth');
    authUrl.searchParams.set('client_id', clientId);
    authUrl.searchParams.set('redirect_uri', redirectUri);
    authUrl.searchParams.set('response_type', 'code');
    authUrl.searchParams.set('scope', 'openid email profile');
    authUrl.searchParams.set('state', state);
    authUrl.searchParams.set('code_challenge', challenge);
    authUrl.searchParams.set('code_challenge_method', 'S256');
    authUrl.searchParams.set('prompt', 'select_account');

    res.redirect(302, authUrl.toString());
  });

  app.get('/api/auth/google/callback', authRateLimit, async (req: Request, res: Response) => {
    const env = getEnv();
    const clearOAuthCookie = () => {
      res.clearCookie(OAUTH_STATE_COOKIE, {
        httpOnly: true,
        sameSite: 'lax',
        secure: env.COOKIE_SECURE,
        path: '/api/auth/google',
      });
    };

    const rawCookie = typeof req.cookies?.[OAUTH_STATE_COOKIE] === 'string' ? req.cookies[OAUTH_STATE_COOKIE] : '';
    clearOAuthCookie();

    if (typeof req.query.error === 'string' && req.query.error) {
      res.redirect(302, `/login?error=${encodeURIComponent('Google sign-in was cancelled. You can try again or use email and password.')}`);
      return;
    }

    const oauthState = verifyOAuthPayload(rawCookie);
    const returnedState = typeof req.query.state === 'string' ? req.query.state : '';
    const code = typeof req.query.code === 'string' ? req.query.code : '';
    if (!oauthState || !code || returnedState !== oauthState.state) {
      res.redirect(302, `/login?error=${encodeURIComponent('Google sign-in session expired or did not match. Please try again.')}`);
      return;
    }

    const clientId = env.GOOGLE_CLIENT_ID?.trim();
    const clientSecret = env.GOOGLE_CLIENT_SECRET?.trim();
    if (!clientId || !clientSecret) {
      res.redirect(302, `/login?error=${encodeURIComponent('Google sign-in is not configured on this server.')}`);
      return;
    }

    try {
      const redirectUri = `${env.APP_ORIGIN.replace(/\/+$/, '')}/api/auth/google/callback`;
      const tokenRes = await fetch('https://oauth2.googleapis.com/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          code,
          client_id: clientId,
          client_secret: clientSecret,
          redirect_uri: redirectUri,
          grant_type: 'authorization_code',
          code_verifier: oauthState.verifier,
        }),
      });
      if (!tokenRes.ok) {
        res.redirect(302, `/login?error=${encodeURIComponent('Could not verify your Google login token. Please try again.')}`);
        return;
      }
      const tokenJson = (await tokenRes.json()) as { access_token?: string };
      if (!tokenJson.access_token) {
        res.redirect(302, `/login?error=${encodeURIComponent('Google did not return an access token. Please try again.')}`);
        return;
      }

      const profileRes = await fetch('https://openidconnect.googleapis.com/v1/userinfo', {
        headers: { Authorization: `Bearer ${tokenJson.access_token}` },
      });
      if (!profileRes.ok) {
        res.redirect(302, `/login?error=${encodeURIComponent('Could not fetch your Google profile. Please try again.')}`);
        return;
      }
      const profile = (await profileRes.json()) as {
        email?: string;
        email_verified?: boolean;
        name?: string;
      };
      const email = (profile.email || '').trim().toLowerCase();
      if (!email || profile.email_verified !== true) {
        res.redirect(302, `/login?error=${encodeURIComponent('Please use a verified Google email address to sign in.')}`);
        return;
      }
      const displayName = (profile.name || email.split('@')[0] || 'LeadPulse User').trim().slice(0, 100);

      const sysDb = getSystemDb();
      const [existingUser] = await sysDb.select().from(users).where(eq(users.email, email)).limit(1);

      let userId: string;
      let activeWorkspaceId: string;
      let auditAction: 'auth.google_login' | 'auth.google_signup';
      const rawToken = generateOpaqueToken(32);

      if (existingUser) {
        if (!existingUser.isActive) {
          res.redirect(302, `/login?error=${encodeURIComponent('This account is disabled. Contact your workspace owner.')}`);
          return;
        }
        const memberships = await sysDb
          .select({ id: workspaces.id })
          .from(workspaceMemberships)
          .innerJoin(workspaces, eq(workspaces.id, workspaceMemberships.workspaceId))
          .where(eq(workspaceMemberships.userId, existingUser.id))
          .orderBy(asc(workspaces.createdAt))
          .limit(1);
        if (memberships.length === 0) {
          res.redirect(302, `/login?error=${encodeURIComponent('This account does not belong to any workspace.')}`);
          return;
        }
        userId = existingUser.id;
        activeWorkspaceId = memberships[0].id;
        auditAction = 'auth.google_login';
        await sysDb.transaction(async (tx) => {
          await tx
            .update(users)
            .set({ lastLoginAt: new Date(), updatedAt: new Date() })
            .where(eq(users.id, userId));
          await tx.insert(sessions).values({
            userId,
            activeWorkspaceId,
            tokenHash: sha256Hex(rawToken),
            ipAddress: req.ip ?? null,
            userAgent: typeof req.headers['user-agent'] === 'string' ? req.headers['user-agent'].slice(0, 300) : null,
            expiresAt: new Date(Date.now() + SESSION_TTL_MS),
          });
        });
      } else {
        const uniqueSuffix = generateOpaqueToken(4).toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 6);
        const wsName = `${displayName}'s Workspace`;
        auditAction = 'auth.google_signup';
        const created = await sysDb.transaction(async (tx) => {
          const randomSecret = crypto.randomBytes(32).toString('hex');
          const [user] = await tx
            .insert(users)
            .values({
              email,
              passwordHash: hashPassword(randomSecret),
              fullName: displayName,
              lastLoginAt: new Date(),
            })
            .returning({ id: users.id });
          const [agency] = await tx
            .insert(agencies)
            .values({
              name: `${displayName}'s Agency`,
              slug: `${slugify(displayName, 'agency')}-${uniqueSuffix}`,
              brandName: wsName,
            })
            .returning();
          const [workspace] = await tx
            .insert(workspaces)
            .values({
              agencyId: agency.id,
              name: wsName,
              slug: `${slugify(wsName, 'workspace')}-${uniqueSuffix}`,
            })
            .returning();
          await tx.insert(workspaceMemberships).values({
            workspaceId: workspace.id,
            userId: user.id,
            role: 'owner',
          });
          await tx.insert(sessions).values({
            userId: user.id,
            activeWorkspaceId: workspace.id,
            tokenHash: sha256Hex(rawToken),
            ipAddress: req.ip ?? null,
            userAgent: typeof req.headers['user-agent'] === 'string' ? req.headers['user-agent'].slice(0, 300) : null,
            expiresAt: new Date(Date.now() + SESSION_TTL_MS),
          });
          return { userId: user.id, workspaceId: workspace.id };
        });
        userId = created.userId;
        activeWorkspaceId = created.workspaceId;
      }

      setSessionCookie(res, rawToken);
      await writeAuditLog({
        userId,
        workspaceId: activeWorkspaceId,
        action: auditAction,
        entityType: 'user',
        entityId: userId,
        ip: req.ip,
      });
      res.redirect(302, sanitizeNextPath(oauthState.next));
    } catch {
      res.redirect(302, `/login?error=${encodeURIComponent('Google sign-in failed. Please try again or use email and password.')}`);
    }
  });

  app.post('/api/auth/forgot-password', authRateLimit, (req: Request, res: Response) => {
    const email = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : '';
    if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      res.status(400).json({ error: 'Enter your email address first so we can send a reset link.' });
      return;
    }
    const env = getEnv();
    const hasEmailProvider = Boolean(env.RESEND_API_KEY?.trim() || env.POSTMARK_SERVER_TOKEN?.trim());
    if (!hasEmailProvider) {
      res.status(503).json({
        error:
          'Password reset email is not connected yet (add RESEND_API_KEY or POSTMARK_SERVER_TOKEN in Render to send reset links).',
      });
      return;
    }
    res.json({
      ok: true,
      message: `If an account exists for ${email}, a password reset link is on the way.`,
    });
  });

  app.post('/api/auth/logout', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const rawToken =
        typeof req.cookies?.[SESSION_COOKIE_NAME] === 'string'
          ? req.cookies[SESSION_COOKIE_NAME]
          : '';
      if (rawToken) {
        await getSystemDb()
          .update(sessions)
          .set({ revokedAt: new Date() })
          .where(eq(sessions.tokenHash, sha256Hex(rawToken)));
      }
      clearSessionCookie(res);
      res.json({ ok: true });
    } catch (err) {
      next(err);
    }
  });

  app.get('/api/auth/me', requireAuth, async (req: Request, res: Response, next: NextFunction) => {
    try {
      const auth = req.auth!;
      const wsRows = await withTenantDb(
        { userId: auth.userId, workspaceId: auth.workspaceId },
        async (tx) =>
          tx
            .select({
              id: workspaces.id,
              name: workspaces.name,
              slug: workspaces.slug,
              role: workspaceMemberships.role,
            })
            .from(workspaceMemberships)
            .innerJoin(workspaces, eq(workspaces.id, workspaceMemberships.workspaceId))
            .where(eq(workspaceMemberships.userId, auth.userId))
            .orderBy(asc(workspaces.createdAt))
      );

      res.json({
        user: { id: auth.userId, email: auth.email, fullName: auth.fullName },
        activeWorkspace: {
          id: auth.workspaceId,
          name: auth.workspaceName,
          slug: auth.workspaceSlug,
          role: auth.role,
        },
        workspaces: wsRows,
      });
    } catch (err) {
      next(err);
    }
  });

  // ==========================================
  // WORKSPACES & SWITCHING
  // ==========================================

  app.get('/api/workspaces', apiRateLimit, requireAuth, async (req: Request, res: Response, next: NextFunction) => {
    try {
      const auth = req.auth!;
      const rows = await withTenantDb(
        { userId: auth.userId, workspaceId: auth.workspaceId },
        async (tx) =>
          tx
            .select({
              id: workspaces.id,
              name: workspaces.name,
              slug: workspaces.slug,
              agencyId: workspaces.agencyId,
              role: workspaceMemberships.role,
            })
            .from(workspaceMemberships)
            .innerJoin(workspaces, eq(workspaces.id, workspaceMemberships.workspaceId))
            .where(eq(workspaceMemberships.userId, auth.userId))
            .orderBy(asc(workspaces.createdAt))
      );
      res.json({ workspaces: rows, activeWorkspaceId: auth.workspaceId });
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/workspaces', apiRateLimit, requireAuth, async (req: Request, res: Response, next: NextFunction) => {
    try {
      const auth = req.auth!;
      const parsed = createWorkspaceSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid workspace input.' });
        return;
      }

      const sysDb = getSystemDb();
      const [currentWs] = await sysDb
        .select({ agencyId: workspaces.agencyId })
        .from(workspaces)
        .where(eq(workspaces.id, auth.workspaceId))
        .limit(1);
      if (!currentWs) {
        res.status(404).json({ error: 'Current workspace not found.' });
        return;
      }

      const suffix = generateOpaqueToken(4).toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 6);
      const created = await sysDb.transaction(async (tx) => {
        const [ws] = await tx
          .insert(workspaces)
          .values({
            agencyId: currentWs.agencyId,
            name: parsed.data.name,
            slug: `${slugify(parsed.data.name, 'workspace')}-${suffix}`,
            timezone: parsed.data.timezone,
          })
          .returning();

        await tx.insert(workspaceMemberships).values({
          workspaceId: ws.id,
          userId: auth.userId,
          role: 'owner',
        });

        if (auth.sessionId) {
          await tx
            .update(sessions)
            .set({ activeWorkspaceId: ws.id })
            .where(eq(sessions.id, auth.sessionId));
        }
        return ws;
      });

      await writeAuditLog({
        userId: auth.userId,
        workspaceId: created.id,
        action: 'workspace.created',
        entityType: 'workspace',
        entityId: created.id,
        ip: req.ip,
      });

      res.status(201).json({
        workspace: { id: created.id, name: created.name, slug: created.slug, role: 'owner' },
      });
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/workspaces/switch', apiRateLimit, requireAuth, async (req: Request, res: Response, next: NextFunction) => {
    try {
      const auth = req.auth!;
      const parsed = switchWorkspaceSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: 'Invalid workspaceId.' });
        return;
      }
      if (!auth.sessionId) {
        res.status(400).json({ error: 'Workspace switching requires a session cookie login.' });
        return;
      }

      const [membership] = await withTenantDb(
        { userId: auth.userId, workspaceId: parsed.data.workspaceId },
        async (tx) =>
          tx
            .select({
              id: workspaces.id,
              name: workspaces.name,
              slug: workspaces.slug,
              role: workspaceMemberships.role,
            })
            .from(workspaceMemberships)
            .innerJoin(workspaces, eq(workspaces.id, workspaceMemberships.workspaceId))
            .where(
              and(
                eq(workspaceMemberships.userId, auth.userId),
                eq(workspaceMemberships.workspaceId, parsed.data.workspaceId)
              )
            )
            .limit(1)
      );

      if (!membership) {
        res.status(403).json({ error: 'You do not have access to that workspace.' });
        return;
      }

      await getSystemDb()
        .update(sessions)
        .set({ activeWorkspaceId: membership.id })
        .where(eq(sessions.id, auth.sessionId));

      res.json({ activeWorkspace: membership });
    } catch (err) {
      next(err);
    }
  });

  // ==========================================
  // COMPATIBILITY ENDPOINT: /api/state (preserves all 4 existing LeadPulse tabs under RLS!)
  // ==========================================

  app.get('/api/state', apiRateLimit, requireAuth, async (req: Request, res: Response, next: NextFunction) => {
    try {
      const auth = req.auth!;
      const state = await withTenantDb(
        { userId: auth.userId, workspaceId: auth.workspaceId },
        async (tx) => {
          const [ws] = await tx
            .select({ activeLegacyFunnelId: workspaces.activeLegacyFunnelId })
            .from(workspaces)
            .where(eq(workspaces.id, auth.workspaceId))
            .limit(1);

          const funnelRows = await tx
            .select()
            .from(legacyFunnels)
            .where(and(eq(legacyFunnels.workspaceId, auth.workspaceId), isNull(legacyFunnels.deletedAt)))
            .orderBy(asc(legacyFunnels.sortOrder), desc(legacyFunnels.createdAt));

          const leadRows = await tx
            .select()
            .from(legacyLeads)
            .where(and(eq(legacyLeads.workspaceId, auth.workspaceId), isNull(legacyLeads.deletedAt)))
            .orderBy(desc(legacyLeads.createdAt));

          if (funnelRows.length === 0) {
            return null;
          }

          return {
            funnels: funnelRows.map((f) => ({
              id: f.legacyId,
              category: f.category,
              slug: f.slug,
              brandName: f.brandName,
              accentColor: f.accentColor,
              headline: f.headline,
              subheadline: f.subheadline,
              offerBadge: f.offerBadge,
              ctaText: f.ctaText,
              webhookUrl: f.webhookUrl,
              questions: f.questionsJson,
            })),
            leads: leadRows.map((l) => ({
              id: l.legacyId,
              source: l.source,
              category: l.category,
              name: l.name,
              email: l.email,
              phone: l.phone,
              company: l.company,
              website: l.website,
              address: l.address,
              status: l.status,
              score: l.score,
              notes: l.notes,
              createdAt: l.createdAt.toISOString(),
            })),
            activeFunnelId: ws?.activeLegacyFunnelId || funnelRows[0].legacyId,
          };
        }
      );

      if (!state) {
        res.status(404).json({ missing: true });
        return;
      }
      res.setHeader('Cache-Control', 'no-store');
      res.json(state);
    } catch (err) {
      next(err);
    }
  });

  app.post(
    '/api/state',
    apiRateLimit,
    requireAuth,
    requireRole('owner', 'admin', 'manager', 'agent'),
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const auth = req.auth!;
        const parsed = legacyStateSchema.safeParse(req.body);
        if (!parsed.success) {
          res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid state payload.' });
          return;
        }
        const { funnels, leads, activeFunnelId } = parsed.data;

        await withTenantDb(
          { userId: auth.userId, workspaceId: auth.workspaceId },
          async (tx) => {
            const incomingFunnelIds = new Set(funnels.map((f) => f.id));
            const existingFunnels = await tx
              .select({ id: legacyFunnels.id, legacyId: legacyFunnels.legacyId })
              .from(legacyFunnels)
              .where(eq(legacyFunnels.workspaceId, auth.workspaceId));

            for (let i = 0; i < funnels.length; i++) {
              const f = funnels[i];
              await tx
                .insert(legacyFunnels)
                .values({
                  workspaceId: auth.workspaceId,
                  legacyId: f.id,
                  slug: f.slug,
                  category: f.category,
                  brandName: f.brandName,
                  accentColor: f.accentColor,
                  headline: f.headline,
                  subheadline: f.subheadline,
                  offerBadge: f.offerBadge,
                  ctaText: f.ctaText,
                  webhookUrl: f.webhookUrl,
                  questionsJson: f.questions,
                  sortOrder: i,
                  deletedAt: null,
                  updatedAt: new Date(),
                })
                .onConflictDoUpdate({
                  target: [legacyFunnels.workspaceId, legacyFunnels.legacyId],
                  set: {
                    slug: f.slug,
                    category: f.category,
                    brandName: f.brandName,
                    accentColor: f.accentColor,
                    headline: f.headline,
                    subheadline: f.subheadline,
                    offerBadge: f.offerBadge,
                    ctaText: f.ctaText,
                    webhookUrl: f.webhookUrl,
                    questionsJson: f.questions,
                    sortOrder: i,
                    deletedAt: null,
                    updatedAt: new Date(),
                  },
                });
            }

            for (const row of existingFunnels) {
              if (!incomingFunnelIds.has(row.legacyId)) {
                await tx
                  .update(legacyFunnels)
                  .set({ deletedAt: new Date(), updatedAt: new Date() })
                  .where(eq(legacyFunnels.id, row.id));
              }
            }

            const incomingLeadIds = new Set(leads.map((l) => l.id));
            const existingLeads = await tx
              .select({ id: legacyLeads.id, legacyId: legacyLeads.legacyId })
              .from(legacyLeads)
              .where(eq(legacyLeads.workspaceId, auth.workspaceId));

            for (const l of leads) {
              const parsedDate = l.createdAt ? new Date(l.createdAt) : new Date();
              const safeCreatedAt = Number.isNaN(parsedDate.getTime()) ? new Date() : parsedDate;
              await tx
                .insert(legacyLeads)
                .values({
                  workspaceId: auth.workspaceId,
                  legacyId: l.id,
                  source: l.source,
                  category: l.category,
                  name: l.name,
                  email: l.email,
                  phone: l.phone,
                  company: l.company,
                  website: l.website,
                  address: l.address,
                  status: l.status,
                  score: l.score,
                  notes: l.notes,
                  createdAt: safeCreatedAt,
                  deletedAt: null,
                  updatedAt: new Date(),
                })
                .onConflictDoUpdate({
                  target: [legacyLeads.workspaceId, legacyLeads.legacyId],
                  set: {
                    source: l.source,
                    category: l.category,
                    name: l.name,
                    email: l.email,
                    phone: l.phone,
                    company: l.company,
                    website: l.website,
                    address: l.address,
                    status: l.status,
                    score: l.score,
                    notes: l.notes,
                    deletedAt: null,
                    updatedAt: new Date(),
                  },
                });
            }

            for (const row of existingLeads) {
              if (!incomingLeadIds.has(row.legacyId)) {
                await tx
                  .update(legacyLeads)
                  .set({ deletedAt: new Date(), updatedAt: new Date() })
                  .where(eq(legacyLeads.id, row.id));
              }
            }

            if (activeFunnelId) {
              await tx
                .update(workspaces)
                .set({ activeLegacyFunnelId: activeFunnelId, updatedAt: new Date() })
                .where(eq(workspaces.id, auth.workspaceId));
            }
          }
        );

        res.json({ ok: true });
      } catch (err) {
        next(err);
      }
    }
  );

  // ==========================================
  // CORE STEP 1 PLATFORM ENDPOINTS (API Keys, Webhooks, Private Media, Jobs, Audit Logs)
  // ==========================================

  app.get('/api/api-keys', apiRateLimit, requireAuth, requireRole('owner', 'admin'), async (req: Request, res: Response, next: NextFunction) => {
    try {
      const auth = req.auth!;
      const rows = await withTenantDb(
        { userId: auth.userId, workspaceId: auth.workspaceId },
        async (tx) =>
          tx
            .select({
              id: apiKeys.id,
              name: apiKeys.name,
              keyPrefix: apiKeys.keyPrefix,
              scopes: apiKeys.scopes,
              lastUsedAt: apiKeys.lastUsedAt,
              revokedAt: apiKeys.revokedAt,
              createdAt: apiKeys.createdAt,
            })
            .from(apiKeys)
            .where(eq(apiKeys.workspaceId, auth.workspaceId))
            .orderBy(desc(apiKeys.createdAt))
      );
      res.json({ apiKeys: rows });
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/api-keys', apiRateLimit, requireAuth, requireRole('owner', 'admin'), async (req: Request, res: Response, next: NextFunction) => {
    try {
      const auth = req.auth!;
      const parsed = createApiKeySchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid API key input.' });
        return;
      }

      const generated = generateApiKey();
      const [created] = await withTenantDb(
        { userId: auth.userId, workspaceId: auth.workspaceId },
        async (tx) =>
          tx
            .insert(apiKeys)
            .values({
              workspaceId: auth.workspaceId,
              createdByUserId: auth.userId,
              name: parsed.data.name,
              keyPrefix: generated.keyPrefix,
              keyHash: generated.keyHash,
              scopes: parsed.data.scopes,
            })
            .returning({
              id: apiKeys.id,
              name: apiKeys.name,
              keyPrefix: apiKeys.keyPrefix,
              scopes: apiKeys.scopes,
              createdAt: apiKeys.createdAt,
            })
      );

      await writeAuditLog({
        userId: auth.userId,
        workspaceId: auth.workspaceId,
        action: 'api_key.created',
        entityType: 'api_key',
        entityId: created.id,
        metadata: { name: created.name, keyPrefix: created.keyPrefix },
        ip: req.ip,
      });

      res.status(201).json({ apiKey: created, rawKey: generated.rawKey });
    } catch (err) {
      next(err);
    }
  });

  app.delete('/api/api-keys/:id', apiRateLimit, requireAuth, requireRole('owner', 'admin'), async (req: Request, res: Response, next: NextFunction) => {
    try {
      const auth = req.auth!;
      const keyId = String(req.params.id);
      const updated = await withTenantDb(
        { userId: auth.userId, workspaceId: auth.workspaceId },
        async (tx) =>
          tx
            .update(apiKeys)
            .set({ revokedAt: new Date() })
            .where(and(eq(apiKeys.id, keyId), eq(apiKeys.workspaceId, auth.workspaceId)))
            .returning({ id: apiKeys.id })
      );
      if (updated.length === 0) {
        res.status(404).json({ error: 'API key not found.' });
        return;
      }
      await writeAuditLog({
        userId: auth.userId,
        workspaceId: auth.workspaceId,
        action: 'api_key.revoked',
        entityType: 'api_key',
        entityId: keyId,
        ip: req.ip,
      });
      res.json({ ok: true });
    } catch (err) {
      next(err);
    }
  });

  app.get('/api/webhooks', apiRateLimit, requireAuth, requireRole('owner', 'admin', 'manager'), async (req: Request, res: Response, next: NextFunction) => {
    try {
      const auth = req.auth!;
      const rows = await withTenantDb(
        { userId: auth.userId, workspaceId: auth.workspaceId },
        async (tx) =>
          tx
            .select({
              id: webhookEndpoints.id,
              name: webhookEndpoints.name,
              url: webhookEndpoints.url,
              events: webhookEndpoints.events,
              isActive: webhookEndpoints.isActive,
              createdAt: webhookEndpoints.createdAt,
            })
            .from(webhookEndpoints)
            .where(and(eq(webhookEndpoints.workspaceId, auth.workspaceId), isNull(webhookEndpoints.deletedAt)))
            .orderBy(desc(webhookEndpoints.createdAt))
      );
      res.json({ webhooks: rows });
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/webhooks', apiRateLimit, requireAuth, requireRole('owner', 'admin'), async (req: Request, res: Response, next: NextFunction) => {
    try {
      const auth = req.auth!;
      const parsed = createWebhookSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid webhook input.' });
        return;
      }
      const env = getEnv();
      const rawSecret = parsed.data.signingSecret || `whsec_${generateOpaqueToken(24)}`;
      const encrypted = encryptSecret(rawSecret, env.ENCRYPTION_MASTER_KEY);

      const [created] = await withTenantDb(
        { userId: auth.userId, workspaceId: auth.workspaceId },
        async (tx) =>
          tx
            .insert(webhookEndpoints)
            .values({
              workspaceId: auth.workspaceId,
              name: parsed.data.name,
              url: parsed.data.url,
              signingSecretEncrypted: encrypted,
              events: parsed.data.events,
            })
            .returning({
              id: webhookEndpoints.id,
              name: webhookEndpoints.name,
              url: webhookEndpoints.url,
              events: webhookEndpoints.events,
              isActive: webhookEndpoints.isActive,
              createdAt: webhookEndpoints.createdAt,
            })
      );

      await writeAuditLog({
        userId: auth.userId,
        workspaceId: auth.workspaceId,
        action: 'webhook.created',
        entityType: 'webhook_endpoint',
        entityId: created.id,
        ip: req.ip,
      });

      res.status(201).json({ webhook: created, signingSecret: rawSecret });
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/media/upload-url', apiRateLimit, requireAuth, requireRole('owner', 'admin', 'manager', 'agent'), async (req: Request, res: Response, next: NextFunction) => {
    try {
      const auth = req.auth!;
      const parsed = mediaUploadRequestSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid media upload request.' });
        return;
      }
      const objectKey = buildPrivateObjectKey(auth.workspaceId, parsed.data.filename);
      const signed = await createPresignedUploadUrl({
        objectKey,
        mimeType: parsed.data.mimeType,
        sizeBytes: parsed.data.sizeBytes,
      });

      const [asset] = await withTenantDb(
        { userId: auth.userId, workspaceId: auth.workspaceId },
        async (tx) =>
          tx
            .insert(mediaAssets)
            .values({
              workspaceId: auth.workspaceId,
              uploadedByUserId: auth.userId,
              storageProvider: signed.provider,
              bucket: signed.bucket,
              objectKey,
              originalFilename: parsed.data.filename,
              mimeType: parsed.data.mimeType,
              sizeBytes: parsed.data.sizeBytes,
            })
            .returning()
      );

      res.status(201).json({
        assetId: asset.id,
        objectKey: asset.objectKey,
        uploadUrl: signed.uploadUrl,
        expiresIn: signed.expiresIn,
      });
    } catch (err) {
      next(err);
    }
  });

  app.get('/api/media/:id/download-url', apiRateLimit, requireAuth, async (req: Request, res: Response, next: NextFunction) => {
    try {
      const auth = req.auth!;
      const assetId = String(req.params.id);
      const [asset] = await withTenantDb(
        { userId: auth.userId, workspaceId: auth.workspaceId },
        async (tx) =>
          tx
            .select()
            .from(mediaAssets)
            .where(and(eq(mediaAssets.id, assetId), isNull(mediaAssets.deletedAt)))
            .limit(1)
      );
      if (!asset) {
        res.status(404).json({ error: 'Media asset not found.' });
        return;
      }
      const signed = await createPresignedDownloadUrl({
        objectKey: asset.objectKey,
        downloadFilename: asset.originalFilename,
      });
      res.json(signed);
    } catch (err) {
      next(err);
    }
  });

  app.get('/api/jobs', apiRateLimit, requireAuth, async (req: Request, res: Response, next: NextFunction) => {
    try {
      const auth = req.auth!;
      const rows = await withTenantDb(
        { userId: auth.userId, workspaceId: auth.workspaceId },
        async (tx) =>
          tx
            .select()
            .from(jobs)
            .where(eq(jobs.workspaceId, auth.workspaceId))
            .orderBy(desc(jobs.createdAt))
            .limit(50)
      );
      res.json({ jobs: rows });
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/jobs/test', apiRateLimit, requireAuth, requireRole('owner', 'admin', 'manager'), async (req: Request, res: Response, next: NextFunction) => {
    try {
      const auth = req.auth!;
      const parsed = enqueueJobSchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid job payload.' });
        return;
      }
      const result = await enqueueWorkspaceJob({
        workspaceId: auth.workspaceId,
        actorUserId: auth.userId,
        jobType: parsed.data.jobType,
        idempotencyKey: parsed.data.idempotencyKey,
        payload: parsed.data.payload,
      });
      res.status(202).json(result);
    } catch (err) {
      next(err);
    }
  });

  app.get('/api/audit-logs', apiRateLimit, requireAuth, requireRole('owner', 'admin', 'manager'), async (req: Request, res: Response, next: NextFunction) => {
    try {
      const auth = req.auth!;
      const rows = await withTenantDb(
        { userId: auth.userId, workspaceId: auth.workspaceId },
        async (tx) =>
          tx
            .select()
            .from(auditLogs)
            .where(eq(auditLogs.workspaceId, auth.workspaceId))
            .orderBy(desc(auditLogs.createdAt))
            .limit(100)
      );
      res.json({ auditLogs: rows });
    } catch (err) {
      next(err);
    }
  });

  // Step 3 Public Forms & Surveys (/f/:slug, /embed.js, /api/public/forms/*) MUST mount before /api auth middleware!
  app.use('/', createFormsPublicRouter());

  // Step 4 Public Funnels, Stripe Checkout, OTO Upsells & Stripe Webhook (/p/:slug, /api/public/funnels/*, /api/webhooks/stripe)
  app.use('/', createFunnelsPublicRouter());

  // Step 5 Sandboxed Opaque-Origin Site Preview (/s/:siteSlug/*) + public site assets
  app.use('/', createSitesPublicPreviewRouter());

  // Step 6 Public Chat Widget (/chat-widget.js, /chat-demo/:key, /api/public/chat/*)
  app.use('/', createInboxPublicRouter());

  // Step 7 Public Email Compliance, RFC 8058 Unsubscribe, Preference Center & Signed Email Webhooks
  app.use('/', createEmailPublicRouter());

  // Step 8 Signed Twilio Inbound & Status Webhooks
  app.use('/', createSmsPublicRouter());

  // Meta WhatsApp Business Cloud API Public Webhook (GET verify challenge + POST X-Hub-Signature-256 HMAC)
  app.use('/', createWhatsAppPublicRouter());

  // Social DM Public Webhook (Instagram DM, Facebook Messenger, Comment-to-DM) & Meta OAuth callback
  app.use('/', createSocialPublicRouter());

  // Step 7 of 14: Instant Meta Lead Ads (X-Hub-Signature-256) & Google Ads Lead Form Webhooks
  app.use('/', createLeadAdsPublicRouter());

  // Step 8 of 14: Multi-Gateway Payment Webhooks (Razorpay HMAC-SHA256 & PayPal verify-webhook-signature)
  app.use('/', createPaymentsPublicRouter());

  // Step 9 of 14: Public Client Post Approval Links (/approve/post/:token)
  app.use('/', createSocialPlannerPublicRouter());

  // Step 10 of 14: Affiliate Click Tracker & Branded Partner Portal (/affiliates)
  app.use('/', createAffiliatesPublicRouter());

  // Step 11 of 14: Isolated Multi-Product E-Commerce Storefront (/store/:slug, /api/public/store/*)
  app.use('/', createStorefrontPublicRouter());

  // Step 13 of 14: Webinars (/w/:slug), Help Center (/help) & Ticket CSAT (/csat/:token)
  app.use('/', createRetentionPublicRouter());

  // Step 14 of 14: Public OpenAPI 3.1 Spec (/api/openapi.json), i18n dictionaries & SCIM 2.0
  app.use('/', createEnterprisePublicRouter());

  // Step 9 Public Booking Pages (/book/:slug, /book/manage/:token, /book-widget.js, /api/public/calendars/*, OAuth callback)
  app.use('/', createCalendarsPublicRouter());

  // Step 10 Public Inbound Workflow Webhook Trigger
  app.use('/', createWorkflowsPublicRouter());

  // Step 11 Public DNI Script, Lease/Heartbeat & Signed Voice Webhooks
  app.use('/', createCallsPublicRouter());

  // Step 12 Public Non-Gated Review Request Pages (/r/:token), QR Cards & Embed Widget
  app.use('/', createReviewsPublicRouter());

  // Step 13 Public Signing Portal (/sign/:token), /sign-page.js & Documenso Webhook
  app.use('/', createDocumentsPublicRouter());

  // Step 14 Public Member Portal (/portal), /portal-ui.js, Signed Video Gate & Certificate Verification
  app.use('/', createLmsPublicRouter());

  // Step 15 Portal Communities, Spaces, Feed, Gamification, Events (.ics) & Reports
  app.use('/', createCommunitiesPortalRouter());

  // Step 16 Public First-Party Tracking Pixel (/lp-track.js), Stitch & Password-Protected Reports
  app.use('/', createAnalyticsPublicRouter());

  // Step 17 PWA Manifest, Service Worker & Icons
  app.use('/', createMobilePublicRouter());

  // Step 2: Full CRM, Pipeline Kanban, Scoring, Segments, CSV Import & Server-Side Lead Finder
  app.use('/api', createCrmRouter(apiRateLimit));

  // Step 3 Admin Forms API (/api/forms*)
  app.use('/api', createFormsAdminRouter(apiRateLimit));

  // Step 4 Admin Funnels, Templates, Products, Coupons, Stripe Connect & A/B Experiments
  app.use('/api', createFunnelsAdminRouter(apiRateLimit));

  // Step 5 Admin Websites, Pages, Immutable Versions, Brand Board, Blog CMS, Redirects & Custom Domains
  app.use('/api', createSitesAdminRouter(apiRateLimit));

  // Step 6 Admin Unified Conversations Inbox, Snippets & Chat Widgets
  app.use('/api', createInboxAdminRouter(apiRateLimit));

  // Step 7 Admin Email Marketing API
  app.use('/api', createEmailAdminRouter(apiRateLimit));

  // Step 8 Admin 2-Way SMS/MMS, Numbers, A2P 10DLC / TRAI DLT, Keywords, Consents & Prepaid Wallet
  app.use('/api', createSmsAdminRouter(apiRateLimit));

  // Admin Meta WhatsApp Cloud API accounts, synced templates, consent logs & template sends
  app.use('/api', createWhatsAppAdminRouter(apiRateLimit));

  // Admin Social DM connections (IG/FB/TikTok/LinkedIn), Meta OAuth start & Comment-to-DM keyword rules
  app.use('/api', createSocialAdminRouter(apiRateLimit));

  // Step 5 of 14: 24/7 AI Conversation Agent ("AI Employee"), Grounded RAG, Tools & Suggest Mode
  wireAiAutoReplyListener();
  app.use('/api', createAiAgentAdminRouter(apiRateLimit));

  // Step 7 of 14: Instant Lead Ads Sync, Audience Hashing & Basic Ad Manager Controls
  app.use('/api', createLeadAdsAdminRouter(apiRateLimit));

  // Step 8 of 14: Multi-Gateway Payment Layer (Stripe + Apple/Google Pay, Razorpay, PayPal)
  app.use('/api', createPaymentsAdminRouter(apiRateLimit));

  // Step 9 of 14: Social Media Planner & Scheduler
  app.use('/api', createSocialPlannerAdminRouter(apiRateLimit));

  // Step 10 of 14: Native Affiliate & Referral Manager
  wireAffiliatePaymentListener();
  app.use('/api', createAffiliatesAdminRouter(apiRateLimit));

  // Step 11 of 14: Multi-Product E-Commerce Storefront
  wireStorefrontOrderListener();
  app.use('/api', createStorefrontAdminRouter(apiRateLimit));

  // Step 12 of 14: Outbound Sales Accelerators (Power Dialer, Multi-Inbox Rotation & Waterfall Enrichment)
  app.use('/api', createOutboundAdminRouter(apiRateLimit));

  // Legal Social Lead Discovery & Public Business Footprint
  app.use('/api', createDiscoveryAdminRouter(apiRateLimit));

  // Step 13 of 14: Webinars, Helpdesk Ticketing & Public Knowledge Base (AI-Bot Indexing Hook)
  app.use('/api', createRetentionAdminRouter(apiRateLimit));

  // Step 14 of 14: Local Listings, SSRF-safe SEO Audits, TOTP 2FA/SSO, Slack/QBO & i18n/RTL
  app.use('/api', createEnterpriseAdminRouter(apiRateLimit));

  // Step 9 Admin Calendars, Availability Rules, Overrides, Bookings & OAuth Sync Connections
  app.use('/api', createCalendarsAdminRouter(apiRateLimit));

  // Step 10 Admin Visual Workflow Automations, Immutable Versions, Enrollments & DLQ Retry
  app.use('/api', createWorkflowsAdminRouter(apiRateLimit));

  // Step 11 Admin Call Tracking, Number Pools, IVR, Recordings, Transcripts & WebRTC Softphone
  app.use('/api', createCallsAdminRouter(apiRateLimit));

  // Step 12 Admin Reputation Management, Reviews Inbox, Requests, Widgets & Templates
  app.use('/api', createReviewsAdminRouter(apiRateLimit));

  // Step 13 Admin Documents, Embedded Documenso Envelopes, Certificates & Invoicing Bridge
  app.use('/api', createDocumentsAdminRouter(apiRateLimit));

  // Step 14 Admin Courses / Digital Products (LMS), Protected Video Uploads, Offers & Enrollments
  app.use('/api', createLmsAdminRouter(apiRateLimit));

  // Step 15 Admin Communities, Spaces, Moderation Queue & Member Bans/Mutes
  app.use('/api', createCommunitiesAdminRouter(apiRateLimit));

  // Step 16 Admin Analytics, Multi-Touch Attribution, ETL Connectors, Dashboards & PDF Reports
  app.use('/api', createAnalyticsAdminRouter(apiRateLimit));

  // Step 17 Mobile Gray-Label Branding, Devices, Push Alerts & Offline Queue Replay
  app.use('/api', createMobileAdminRouter(apiRateLimit));

  // Step 18 Platform Snapshots, SaaS Rebilling, GDPR/CCPA/DPDP Exports & Erasure, Audit Export & Webhook DLQ
  app.use('/api', createPlatformAdminRouter(apiRateLimit));

  // Strict allowlist static file serving for existing LeadPulse UI (never exposes server/, data/, .env, or .git)
  app.use((req: Request, res: Response, next: NextFunction) => {
    if (req.path.startsWith('/api/')) {
      next();
      return;
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.status(405).send('Method Not Allowed');
      return;
    }
    const wantsRootLanding =
      req.path === '/' &&
      process.env.LANDING_AT_ROOT === 'true' &&
      !req.cookies?.[SESSION_COOKIE_NAME];
    const filename = wantsRootLanding ? 'landing.html' : ALLOWED_STATIC_FILES[req.path];
    if (!filename) {
      res.status(404).send('Not Found');
      return;
    }
    const fullPath = path.join(FRONTEND_ROOT, filename);
    if (!fs.existsSync(fullPath)) {
      res.status(404).send('Not Found');
      return;
    }
    const ext = path.extname(filename).toLowerCase();
    res.setHeader('Content-Type', MIME_BY_EXT[ext] || 'application/octet-stream');
    res.setHeader('Cache-Control', 'no-store');
    res.sendFile(fullPath);
  });

  // Fallback API 404
  app.use('/api', (_req: Request, res: Response) => {
    res.status(404).json({ error: 'API endpoint not found.' });
  });

  // Centralized error handler
  app.use((err: unknown, req: Request, res: Response, _next: NextFunction) => {
    captureExceptionSentry(err, { path: req.path, method: req.method });
    console.error('[server] unhandled error:', err);
    if (res.headersSent) return;
    const message = err instanceof Error ? err.message : 'Internal server error';
    res.status(500).json({ error: process.env.NODE_ENV === 'production' ? 'Internal server error' : message });
  });

  return app;
}
