import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Router, type NextFunction, type Request, type Response } from 'express';
import { and, asc, desc, eq, isNull, lte, or, sql } from 'drizzle-orm';
import { z } from 'zod';
import { generateOpaqueToken } from '../crypto.js';
import { getSystemDb, withTenantDb } from '../db/index.js';
import {
  blogPosts,
  brandBoards,
  customDomains,
  globalSections,
  pages,
  pageVersions,
  sites,
  urlRedirects,
} from '../db/schema.js';
import { domainEvents } from '../events.js';
import { requireAuth, requireRole } from '../middleware/auth.js';
import { slugify } from '../validation.js';
import {
  brandBoardSchema,
  buildDefaultHomePageAst,
  sitePageAstSchema,
  type BrandBoardInput,
  type SitePageAst,
} from '../sites/ast.js';
import { getDomainProviderAdapter } from '../sites/domain-provider.js';
import {
  invalidateDomainHostCache,
  normalizeHostname,
  PUBLIC_SITE_CSP,
  resolveIncomingHost,
  SANDBOXED_PREVIEW_CSP,
} from '../sites/host-routing.js';
import {
  buildRssXml,
  buildSitemapXml,
  escapeHtml,
  renderFullSiteHtml,
  renderNodeHtml,
  sanitizeUrl,
} from '../sites/renderer.js';
import { handleStorefrontSiteRoute } from './storefront.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const FRONTEND_ROOT = path.resolve(__dirname, '../../..');

const uuidParam = z.string().uuid();
const parseUuid = (v: unknown) => {
  const r = uuidParam.safeParse(v);
  return r.success ? r.data : null;
};

const siteCreateSchema = z.object({
  name: z.string().trim().min(1).max(120),
  slug: z.string().trim().max(80).optional(),
  description: z.string().trim().max(500).default(''),
  seoTitle: z.string().trim().max(160).default(''),
  seoDescription: z.string().trim().max(320).default(''),
  ogImageUrl: z.string().trim().max(400).default(''),
});

const siteUpdateSchema = z.object({
  name: z.string().trim().min(1).max(120).optional(),
  description: z.string().trim().max(500).optional(),
  status: z.enum(['draft', 'published']).optional(),
  defaultHeaderSectionId: z.string().uuid().nullable().optional(),
  defaultFooterSectionId: z.string().uuid().nullable().optional(),
  seoTitle: z.string().trim().max(160).optional(),
  seoDescription: z.string().trim().max(320).optional(),
  ogImageUrl: z.string().trim().max(400).optional(),
  robotsTxt: z.string().max(4000).optional(),
  rssEnabled: z.boolean().optional(),
  sitemapEnabled: z.boolean().optional(),
});

const pageCreateSchema = z.object({
  siteId: z.string().uuid(),
  title: z.string().trim().min(1).max(160),
  slug: z.string().trim().max(100).optional(),
  isHomepage: z.boolean().default(false),
  draftAst: sitePageAstSchema.optional(),
  seoTitle: z.string().trim().max(160).default(''),
  seoDescription: z.string().trim().max(320).default(''),
  canonicalUrl: z.string().trim().max(400).default(''),
  ogImageUrl: z.string().trim().max(400).default(''),
  noindex: z.boolean().default(false),
});

const pageUpdateSchema = z.object({
  title: z.string().trim().min(1).max(160).optional(),
  slug: z.string().trim().max(100).optional(),
  isHomepage: z.boolean().optional(),
  draftAst: sitePageAstSchema.optional(),
  seoTitle: z.string().trim().max(160).optional(),
  seoDescription: z.string().trim().max(320).optional(),
  canonicalUrl: z.string().trim().max(400).optional(),
  ogImageUrl: z.string().trim().max(400).optional(),
  noindex: z.boolean().optional(),
});

const globalSectionSchema = z.object({
  name: z.string().trim().min(1).max(120),
  sectionType: z.enum(['header', 'footer', 'banner', 'custom']).default('custom'),
  ast: sitePageAstSchema.default({ version: 1, nodes: [] }),
});

const blogPostCreateSchema = z.object({
  siteId: z.string().uuid(),
  title: z.string().trim().min(1).max(180),
  slug: z.string().trim().max(120).optional(),
  excerpt: z.string().trim().max(500).default(''),
  contentAst: sitePageAstSchema.optional(),
  coverImageUrl: z.string().trim().max(400).default(''),
  authorName: z.string().trim().max(100).default(''),
  category: z.string().trim().max(60).default('General'),
  tags: z.array(z.string().trim().min(1).max(40)).max(20).default([]),
  status: z.enum(['draft', 'scheduled', 'published']).default('draft'),
  scheduledFor: z.string().datetime().nullable().optional(),
  seoTitle: z.string().trim().max(160).default(''),
  seoDescription: z.string().trim().max(320).default(''),
  ogImageUrl: z.string().trim().max(400).default(''),
  canonicalUrl: z.string().trim().max(400).default(''),
});

const blogPostUpdateSchema = blogPostCreateSchema.omit({ siteId: true }).partial();

const redirectCreateSchema = z.object({
  siteId: z.string().uuid(),
  sourcePath: z
    .string()
    .trim()
    .min(1)
    .max(300)
    .transform((v) => (v.startsWith('/') ? v : `/${v}`)),
  targetUrl: z.string().trim().min(1).max(600),
  statusCode: z.union([z.literal(301), z.literal(302)]).default(301),
});

const customDomainCreateSchema = z.object({
  siteId: z.string().uuid(),
  hostname: z.string().trim().min(3).max(253),
  provider: z.enum(['manual', 'vercel', 'cloudflare']).optional(),
});

function isSafeRedirectTarget(target: string): boolean {
  const safe = sanitizeUrl(target, { fallback: '' });
  return Boolean(safe && safe !== '#') || target === '/';
}

async function ensureWorkspaceBrandBoard(
  tx: Parameters<Parameters<typeof withTenantDb>[1]>[0],
  workspaceId: string
) {
  const [existing] = await tx
    .select()
    .from(brandBoards)
    .where(eq(brandBoards.workspaceId, workspaceId))
    .limit(1);
  if (existing) return existing;
  const [created] = await tx
    .insert(brandBoards)
    .values({ workspaceId, name: 'Default Brand' })
    .onConflictDoNothing()
    .returning();
  if (created) return created;
  const [refetched] = await tx.select().from(brandBoards).where(eq(brandBoards.workspaceId, workspaceId)).limit(1);
  return refetched;
}

function sendPublicAsset(res: Response, filename: string, contentType: string, csp: string) {
  const fullPath = path.join(FRONTEND_ROOT, filename);
  if (!fs.existsSync(fullPath)) {
    res.status(404).send('Not Found');
    return;
  }
  res.setHeader('Content-Security-Policy', csp);
  res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Content-Type', contentType);
  res.setHeader('Cache-Control', 'public, max-age=300');
  res.sendFile(fullPath);
}

/**
 * Shared public site renderer used BOTH by:
 * - Separate-origin Host-header routing (custom domains & `*.sites.localhost` / `*.leadpulsesites.com`)
 * - Sandboxed opaque-origin admin preview (`/s/:siteSlug/*`)
 */
async function handleRenderSitePath(params: {
  req: Request;
  res: Response;
  siteId: string;
  subPath: string;
  origin: string;
  assetPrefix: string;
  csp: string;
  isolationNotice?: string;
}) {
  const { res, siteId, origin, assetPrefix, csp } = params;
  const cleanPath = ('/' + String(params.subPath || '').replace(/^\/+/, '')).replace(/\/+$/, '') || '/';
  const sysDb = getSystemDb();

  // Security headers: strictly prevent framing, MIME sniffing & session cookie leakage
  res.setHeader('Content-Security-Policy', csp);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.removeHeader('X-Powered-By');

  // Static public site assets (zero admin code)
  if (cleanPath === '/site-public.css') {
    sendPublicAsset(res, 'site-public.css', 'text/css; charset=utf-8', csp);
    return;
  }
  if (cleanPath === '/site-public.js') {
    sendPublicAsset(res, 'site-public.js', 'application/javascript; charset=utf-8', csp);
    return;
  }

  // Step 11 of 14: Isolated multi-product E-Commerce Storefront (/store, /store/product/*, /store/order/*)
  if (cleanPath === '/storefront-public.js' || cleanPath === '/store' || cleanPath.startsWith('/store/')) {
    const handled = await handleStorefrontSiteRoute({
      req: params.req,
      res,
      siteId,
      subPath: cleanPath,
      assetPrefix,
      csp,
      isolationNotice: params.isolationNotice,
    });
    if (handled) return;
  }

  const [site] = await sysDb
    .select()
    .from(sites)
    .where(and(eq(sites.id, siteId), isNull(sites.deletedAt)))
    .limit(1);
  if (!site) {
    res.status(404).type('html').send('<h1>Site not found</h1>');
    return;
  }

  // 1. Check 301/302 Redirect Manager FIRST
  const [redir] = await sysDb
    .select()
    .from(urlRedirects)
    .where(
      and(
        eq(urlRedirects.siteId, site.id),
        eq(urlRedirects.isActive, true),
        sql`lower(${urlRedirects.sourcePath}) = lower(${cleanPath})`
      )
    )
    .limit(1);
  if (redir && isSafeRedirectTarget(redir.targetUrl)) {
    await sysDb
      .update(urlRedirects)
      .set({ hitsCount: sql`${urlRedirects.hitsCount} + 1` })
      .where(eq(urlRedirects.id, redir.id));
    res.redirect(redir.statusCode === 302 ? 302 : 301, redir.targetUrl);
    return;
  }

  // 2. robots.txt
  if (cleanPath === '/robots.txt') {
    const robots = (site.robotsTxt || 'User-agent: *\nAllow: /\n').trimEnd();
    const sitemapLine = site.sitemapEnabled ? `\nSitemap: ${origin}${assetPrefix}/sitemap.xml\n` : '\n';
    res.type('text/plain; charset=utf-8').send(`${robots}${sitemapLine}`);
    return;
  }

  const now = new Date();
  const visiblePostCond = and(
    eq(blogPosts.siteId, site.id),
    isNull(blogPosts.deletedAt),
    or(
      eq(blogPosts.status, 'published'),
      and(eq(blogPosts.status, 'scheduled'), lte(blogPosts.scheduledFor, now))
    )
  );

  // 3. sitemap.xml
  if (cleanPath === '/sitemap.xml') {
    if (!site.sitemapEnabled) {
      res.status(404).send('Sitemap disabled');
      return;
    }
    const pubPages = await sysDb
      .select({ slug: pages.slug, isHomepage: pages.isHomepage, updatedAt: pages.updatedAt, noindex: pages.noindex })
      .from(pages)
      .where(and(eq(pages.siteId, site.id), eq(pages.status, 'published'), isNull(pages.deletedAt)));
    const pubPosts = await sysDb
      .select({ slug: blogPosts.slug, updatedAt: blogPosts.updatedAt })
      .from(blogPosts)
      .where(visiblePostCond);
    const urls = [
      ...pubPages
        .filter((p) => !p.noindex)
        .map((p) => ({
          loc: p.isHomepage || p.slug === 'home' ? `${assetPrefix}/` : `${assetPrefix}/${p.slug}`,
          lastmod: p.updatedAt.toISOString(),
        })),
      ...pubPosts.map((bp) => ({ loc: `${assetPrefix}/blog/${bp.slug}`, lastmod: bp.updatedAt.toISOString() })),
    ];
    res.type('application/xml; charset=utf-8').send(buildSitemapXml(origin, urls));
    return;
  }

  // 4. rss.xml / blog/rss.xml
  if (cleanPath === '/rss.xml' || cleanPath === '/blog/rss.xml') {
    if (!site.rssEnabled) {
      res.status(404).send('RSS disabled');
      return;
    }
    const pubPosts = await sysDb
      .select()
      .from(blogPosts)
      .where(visiblePostCond)
      .orderBy(desc(blogPosts.publishedAt), desc(blogPosts.createdAt))
      .limit(50);
    res.type('application/rss+xml; charset=utf-8').send(
      buildRssXml({
        siteName: site.name,
        siteDescription: site.seoDescription || site.description || '',
        origin: `${origin}${assetPrefix}`,
        posts: pubPosts.map((p) => ({
          title: p.title,
          slug: p.slug,
          excerpt: p.excerpt,
          publishedAt: (p.publishedAt || p.scheduledFor || p.createdAt).toISOString(),
          authorName: p.authorName,
        })),
      })
    );
    return;
  }

  const [brandRow] = site.brandBoardId
    ? await sysDb.select().from(brandBoards).where(eq(brandBoards.id, site.brandBoardId)).limit(1)
    : await sysDb.select().from(brandBoards).where(eq(brandBoards.workspaceId, site.workspaceId)).limit(1);
  const brand: Partial<BrandBoardInput> = brandRow
    ? {
        ...brandRow,
        buttonStyle: brandRow.buttonStyle === 'outline' ? 'outline' : 'solid',
      }
    : {};

  const [headerSec] = site.defaultHeaderSectionId
    ? await sysDb.select().from(globalSections).where(and(eq(globalSections.id, site.defaultHeaderSectionId), isNull(globalSections.deletedAt))).limit(1)
    : [];
  const [footerSec] = site.defaultFooterSectionId
    ? await sysDb.select().from(globalSections).where(and(eq(globalSections.id, site.defaultFooterSectionId), isNull(globalSections.deletedAt))).limit(1)
    : [];

  // 5. Blog Index (/blog)
  if (cleanPath === '/blog') {
    const categoryFilter = typeof params.req.query.category === 'string' ? params.req.query.category.trim() : '';
    const tagFilter = typeof params.req.query.tag === 'string' ? params.req.query.tag.trim() : '';
    let posts = await sysDb
      .select()
      .from(blogPosts)
      .where(visiblePostCond)
      .orderBy(desc(blogPosts.publishedAt), desc(blogPosts.createdAt))
      .limit(50);
    if (categoryFilter) posts = posts.filter((p) => p.category.toLowerCase() === categoryFilter.toLowerCase());
    if (tagFilter) posts = posts.filter((p) => (p.tagsJson || []).some((t) => t.toLowerCase() === tagFilter.toLowerCase()));

    const cards = posts
      .map(
        (p) => `<article class="lps-blog-card">
          ${p.coverImageUrl ? `<img src="${escapeHtml(sanitizeUrl(p.coverImageUrl, { fallback: '' }))}" alt="${escapeHtml(p.title)}" class="lps-blog-cover" />` : ''}
          <div class="lps-blog-meta">${escapeHtml(p.category)} · ${new Date(p.publishedAt || p.scheduledFor || p.createdAt).toLocaleDateString()}</div>
          <h2><a href="${escapeHtml(`${assetPrefix}/blog/${encodeURIComponent(p.slug)}`)}">${escapeHtml(p.title)}</a></h2>
          <p>${escapeHtml(p.excerpt)}</p>
          <div class="lps-tags">${(p.tagsJson || []).map((t) => `<span>#${escapeHtml(t)}</span>`).join('')}</div>
        </article>`
      )
      .join('\n');

    const extraBodyHtml = `<section class="lps-section"><div class="lps-container">
      <div class="lps-blog-header">
        <h1 class="lps-h lps-h1">${escapeHtml(site.name)} Blog</h1>
        ${site.rssEnabled ? `<a class="lps-btn lps-btn-outline lps-btn-sm" href="${escapeHtml(`${assetPrefix}/rss.xml`)}">RSS Feed</a>` : ''}
      </div>
      <div class="lps-blog-grid">${cards || '<p>No published posts yet.</p>'}</div>
    </div></section>`;

    res.type('html').send(
      renderFullSiteHtml({
        title: `${site.name} Blog`,
        description: site.seoDescription || site.description,
        brand,
        headerAst: headerSec ? (headerSec.astJson as SitePageAst) : null,
        bodyAst: { version: 1, nodes: [] },
        footerAst: footerSec ? (footerSec.astJson as SitePageAst) : null,
        extraBodyHtml,
        assetPrefix,
        isolationNotice: params.isolationNotice,
      })
    );
    return;
  }

  // 6. Single Blog Post (/blog/:postSlug)
  if (cleanPath.startsWith('/blog/')) {
    const postSlug = decodeURIComponent(cleanPath.slice('/blog/'.length));
    const [post] = await sysDb
      .select()
      .from(blogPosts)
      .where(and(visiblePostCond, sql`lower(${blogPosts.slug}) = lower(${postSlug})`))
      .limit(1);
    if (!post) {
      res.status(404).type('html').send('<h1>Post not found</h1>');
      return;
    }
    const respCss: string[] = [];
    const postAst = (post.contentAstJson || { version: 1, nodes: [] }) as SitePageAst;
    const postBody = (postAst.nodes || []).map((n) => renderNodeHtml(n, { responsiveCss: respCss })).join('\n');
    const extraBodyHtml = `<article class="lps-section"><div class="lps-container" style="max-width:780px;">
      <a href="${escapeHtml(`${assetPrefix}/blog`)}" class="lps-back-link">← Back to Blog</a>
      <div class="lps-blog-meta">${escapeHtml(post.category)} · ${escapeHtml(post.authorName || site.name)} · ${new Date(post.publishedAt || post.scheduledFor || post.createdAt).toLocaleDateString()}</div>
      <h1 class="lps-h lps-h1">${escapeHtml(post.title)}</h1>
      ${post.coverImageUrl ? `<img src="${escapeHtml(sanitizeUrl(post.coverImageUrl, { fallback: '' }))}" alt="${escapeHtml(post.title)}" class="lps-post-hero" />` : ''}
      ${postBody}
      <div class="lps-tags" style="margin-top:24px;">${(post.tagsJson || []).map((t) => `<span>#${escapeHtml(t)}</span>`).join('')}</div>
    </div></article>`;

    res.type('html').send(
      renderFullSiteHtml({
        title: post.seoTitle || post.title,
        description: post.seoDescription || post.excerpt,
        canonicalUrl: post.canonicalUrl || undefined,
        ogImageUrl: post.ogImageUrl || post.coverImageUrl || undefined,
        brand,
        headerAst: headerSec ? (headerSec.astJson as SitePageAst) : null,
        bodyAst: { version: 1, nodes: [] },
        footerAst: footerSec ? (footerSec.astJson as SitePageAst) : null,
        extraBodyHtml,
        assetPrefix,
        isolationNotice: params.isolationNotice,
      })
    );
    return;
  }

  // 7. Published Page (served STRICTLY from immutable page_versions snapshot!)
  const pageSlug = cleanPath === '/' ? '' : cleanPath.slice(1);
  const allPages = await sysDb
    .select()
    .from(pages)
    .where(and(eq(pages.siteId, site.id), eq(pages.status, 'published'), isNull(pages.deletedAt)));
  const page = !pageSlug
    ? allPages.find((p) => p.isHomepage) || allPages.find((p) => p.slug === 'home') || allPages[0]
    : allPages.find((p) => p.slug.toLowerCase() === pageSlug.toLowerCase());

  if (!page || !page.publishedVersionId) {
    res.status(404).type('html').send(`<h1>404 — Page Not Found</h1><p>${escapeHtml(site.name)}</p>`);
    return;
  }

  const [ver] = await sysDb
    .select()
    .from(pageVersions)
    .where(eq(pageVersions.id, page.publishedVersionId))
    .limit(1);
  if (!ver) {
    res.status(404).type('html').send('<h1>Published version missing</h1>');
    return;
  }

  const seoSnap = (ver.seoSnapshotJson || {}) as Record<string, any>;
  const brandSnap = (ver.brandSnapshotJson && Object.keys(ver.brandSnapshotJson).length > 0
    ? { ...brand, ...(ver.brandSnapshotJson as Partial<BrandBoardInput>) }
    : brand);
  const html = renderFullSiteHtml({
    title: seoSnap.seoTitle || page.seoTitle || site.seoTitle || page.title,
    description: seoSnap.seoDescription || page.seoDescription || site.seoDescription,
    canonicalUrl: seoSnap.canonicalUrl || page.canonicalUrl || undefined,
    ogImageUrl: seoSnap.ogImageUrl || page.ogImageUrl || site.ogImageUrl || undefined,
    noindex: Boolean(seoSnap.noindex ?? page.noindex),
    brand: brandSnap,
    headerAst: headerSec ? (headerSec.astJson as SitePageAst) : null,
    bodyAst: ver.astSnapshotJson as SitePageAst,
    footerAst: footerSec ? (footerSec.astJson as SitePageAst) : null,
    assetPrefix,
    isolationNotice: params.isolationNotice,
  });
  res.setHeader('X-LeadPulse-Page-Version', String(ver.versionNumber));
  res.type('html').send(html);
}

/**
 * Separate-Origin Host-Header Routing Middleware.
 * Runs BEFORE admin auth/routes so requests to verified custom domains or `*.sites.<suffix>`
 * NEVER touch admin cookies or admin API endpoints!
 */
export function createHostRoutingMiddleware() {
  return async (req: Request, res: Response, next: NextFunction) => {
    try {
      const resolved = await resolveIncomingHost(req.headers.host);
      if (resolved.mode === 'admin') {
        next();
        return;
      }

      // SECURITY: Strip any inbound session cookie on public site host & never allow admin APIs!
      delete req.cookies?.lp_session;
      if (req.path.startsWith('/api/auth') || req.path.startsWith('/api/workspaces') || req.path.startsWith('/api/sites') || req.path.startsWith('/api/contacts') || req.path.startsWith('/api/state') || req.path.startsWith('/api/audit-logs')) {
        res.setHeader('Content-Security-Policy', PUBLIC_SITE_CSP);
        res.status(404).json({ error: 'Not available on public site origin.' });
        return;
      }

      if (resolved.mode === 'unknown_site') {
        res.setHeader('Content-Security-Policy', PUBLIC_SITE_CSP);
        res.status(404).type('html').send(`<!DOCTYPE html><html><head><meta charset="utf-8"><title>Site Not Found</title></head><body style="font-family:sans-serif;padding:48px;text-align:center;"><h1>Domain Not Connected</h1><p>No verified published site is mapped to <strong>${escapeHtml(resolved.hostname)}</strong>.</p></body></html>`);
        return;
      }

      const proto = req.protocol === 'https' ? 'https' : 'http';
      await handleRenderSitePath({
        req,
        res,
        siteId: resolved.siteId,
        subPath: req.path,
        origin: `${proto}://${req.headers.host}`,
        assetPrefix: '',
        csp: PUBLIC_SITE_CSP,
      });
    } catch (err) {
      next(err);
    }
  };
}

/**
 * Sandboxed preview router on admin host (`/s/:siteSlug*`) using opaque-origin CSP sandbox
 * so previewing a site on localhost NEVER gives rendered scripts access to admin cookies!
 */
export function createSitesPublicPreviewRouter() {
  const router = Router();

  router.get('/site-public.css', (_req, res) => {
    sendPublicAsset(res, 'site-public.css', 'text/css; charset=utf-8', PUBLIC_SITE_CSP);
  });
  router.get('/site-public.js', (_req, res) => {
    sendPublicAsset(res, 'site-public.js', 'application/javascript; charset=utf-8', PUBLIC_SITE_CSP);
  });

  const handlePreview = async (req: Request, res: Response, next: NextFunction) => {
    try {
      const siteSlug = String(req.params.siteSlug || '');
      const sysDb = getSystemDb();
      const [site] = await sysDb
        .select({ id: sites.id, slug: sites.slug })
        .from(sites)
        .where(and(sql`lower(${sites.slug}) = lower(${siteSlug})`, isNull(sites.deletedAt)))
        .limit(1);
      if (!site) {
        res.status(404).type('html').send('<h1>Site not found</h1>');
        return;
      }
      const rest = req.path.slice(`/s/${siteSlug}`.length) || '/';
      const proto = req.protocol === 'https' ? 'https' : 'http';
      res.setHeader('X-LeadPulse-Origin-Isolation', 'sandboxed-preview');
      await handleRenderSitePath({
        req,
        res,
        siteId: site.id,
        subPath: rest,
        origin: `${proto}://${req.headers.host}`,
        assetPrefix: `/s/${encodeURIComponent(site.slug)}`,
        csp: SANDBOXED_PREVIEW_CSP,
        isolationNotice: `Sandboxed Preview — in production, serve on ${site.slug}.leadpulsesites.com or a verified custom domain for full origin isolation.`,
      });
    } catch (err) {
      next(err);
    }
  };

  router.get('/s/:siteSlug', handlePreview);
  router.get('/s/:siteSlug/*', handlePreview);
  return router;
}

/**
 * Authenticated Admin API for Websites, Pages, Immutable page_versions Rollback,
 * Brand Board, Global Sections, Blog CMS, 301 Redirects & Custom Domains.
 */
export function createSitesAdminRouter(
  apiRateLimit: (req: Request, res: Response, next: NextFunction) => void | Promise<void>
) {
  const router = Router();
  router.use(apiRateLimit, requireAuth);

  // ---------- BRAND BOARD ----------
  router.get('/brand-board', async (req, res, next) => {
    try {
      const auth = req.auth!;
      const board = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, (tx) =>
        ensureWorkspaceBrandBoard(tx, auth.workspaceId)
      );
      res.json({ brandBoard: board });
    } catch (err) {
      next(err);
    }
  });

  router.put('/brand-board', requireRole('owner', 'admin', 'manager'), async (req, res, next) => {
    try {
      const parsed = brandBoardSchema.partial().safeParse(req.body);
      if (!parsed.success) return void res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid brand board.' });
      const auth = req.auth!;
      const board = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, async (tx) => {
        const cur = await ensureWorkspaceBrandBoard(tx, auth.workspaceId);
        const [updated] = await tx
          .update(brandBoards)
          .set({ ...parsed.data, updatedAt: new Date() })
          .where(eq(brandBoards.id, cur.id))
          .returning();
        return updated;
      });
      res.json({ brandBoard: board });
    } catch (err) {
      next(err);
    }
  });

  // ---------- GLOBAL SECTIONS ----------
  router.get('/global-sections', async (req, res, next) => {
    try {
      const auth = req.auth!;
      const rows = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, (tx) =>
        tx.select().from(globalSections).where(and(eq(globalSections.workspaceId, auth.workspaceId), isNull(globalSections.deletedAt))).orderBy(desc(globalSections.updatedAt))
      );
      res.json({ sections: rows });
    } catch (err) {
      next(err);
    }
  });

  router.post('/global-sections', requireRole('owner', 'admin', 'manager', 'agent'), async (req, res, next) => {
    try {
      const parsed = globalSectionSchema.safeParse(req.body);
      if (!parsed.success) return void res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid section.' });
      const auth = req.auth!;
      const [row] = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, (tx) =>
        tx.insert(globalSections).values({
          workspaceId: auth.workspaceId,
          name: parsed.data.name,
          sectionType: parsed.data.sectionType,
          astJson: parsed.data.ast as Record<string, unknown>,
        }).returning()
      );
      res.status(201).json({ section: row });
    } catch (err) {
      next(err);
    }
  });

  // ---------- SITES ----------
  router.get('/sites', async (req, res, next) => {
    try {
      const auth = req.auth!;
      const data = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, async (tx) => {
        await ensureWorkspaceBrandBoard(tx, auth.workspaceId);
        const siteRows = await tx.select().from(sites).where(and(eq(sites.workspaceId, auth.workspaceId), isNull(sites.deletedAt))).orderBy(desc(sites.updatedAt));
        const pageRows = await tx.select().from(pages).where(and(eq(pages.workspaceId, auth.workspaceId), isNull(pages.deletedAt))).orderBy(desc(pages.isHomepage), asc(pages.title));
        const domRows = await tx.select().from(customDomains).where(and(eq(customDomains.workspaceId, auth.workspaceId), isNull(customDomains.deletedAt)));
        return siteRows.map((s) => ({
          ...s,
          pages: pageRows.filter((p) => p.siteId === s.id),
          domains: domRows.filter((d) => d.siteId === s.id),
        }));
      });
      res.json({ sites: data });
    } catch (err) {
      next(err);
    }
  });

  router.post('/sites', requireRole('owner', 'admin', 'manager', 'agent'), async (req, res, next) => {
    try {
      const parsed = siteCreateSchema.safeParse(req.body);
      if (!parsed.success) return void res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid site.' });
      const d = parsed.data;
      const auth = req.auth!;
      const baseSlug = slugify(d.slug || d.name, 'site');
      const uniqueSlug = `${baseSlug}-${generateOpaqueToken(2).toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 4)}`;

      const created = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, async (tx) => {
        const board = await ensureWorkspaceBrandBoard(tx, auth.workspaceId);
        const [site] = await tx.insert(sites).values({
          workspaceId: auth.workspaceId,
          slug: uniqueSlug,
          name: d.name,
          description: d.description,
          brandBoardId: board.id,
          seoTitle: d.seoTitle || d.name,
          seoDescription: d.seoDescription || d.description,
          ogImageUrl: d.ogImageUrl,
          status: 'draft',
        }).returning();
        const [home] = await tx.insert(pages).values({
          workspaceId: auth.workspaceId,
          siteId: site.id,
          slug: 'home',
          title: 'Home',
          isHomepage: true,
          status: 'draft',
          draftAstJson: buildDefaultHomePageAst(d.name) as unknown as Record<string, unknown>,
          seoTitle: d.seoTitle || d.name,
          seoDescription: d.seoDescription || d.description,
        }).returning();
        return { ...site, pages: [home], domains: [] };
      });

      await domainEvents.emit({
        type: 'site.created',
        workspaceId: auth.workspaceId,
        actorUserId: auth.userId,
        entityType: 'site',
        entityId: created.id,
        payload: { slug: created.slug },
        ipAddress: req.ip,
      });
      res.status(201).json({ site: created });
    } catch (err) {
      next(err);
    }
  });

  router.patch('/sites/:id', requireRole('owner', 'admin', 'manager', 'agent'), async (req, res, next) => {
    try {
      const id = parseUuid(req.params.id);
      if (!id) return void res.status(400).json({ error: 'Invalid site id.' });
      const parsed = siteUpdateSchema.safeParse(req.body);
      if (!parsed.success) return void res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid site update.' });
      const auth = req.auth!;
      const [row] = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, (tx) =>
        tx.update(sites).set({
          ...parsed.data,
          ...(parsed.data.status === 'published' ? { publishedAt: new Date() } : {}),
          updatedAt: new Date(),
        }).where(and(eq(sites.id, id), eq(sites.workspaceId, auth.workspaceId))).returning()
      );
      if (!row) return void res.status(404).json({ error: 'Site not found.' });
      res.json({ site: row });
    } catch (err) {
      next(err);
    }
  });

  // ---------- PAGES, IMMUTABLE PUBLISH & 1-CLICK ROLLBACK ----------
  router.post('/pages', requireRole('owner', 'admin', 'manager', 'agent'), async (req, res, next) => {
    try {
      const parsed = pageCreateSchema.safeParse(req.body);
      if (!parsed.success) return void res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid page.' });
      const d = parsed.data;
      const auth = req.auth!;
      const slug = slugify(d.slug || d.title, 'page');
      const [row] = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, (tx) =>
        tx.insert(pages).values({
          workspaceId: auth.workspaceId,
          siteId: d.siteId,
          slug,
          title: d.title,
          isHomepage: d.isHomepage,
          draftAstJson: (d.draftAst || { version: 1, nodes: [{ id: 'h1', type: 'heading', props: { text: d.title, level: 1 } }] }) as Record<string, unknown>,
          seoTitle: d.seoTitle || d.title,
          seoDescription: d.seoDescription,
          canonicalUrl: d.canonicalUrl,
          ogImageUrl: d.ogImageUrl,
          noindex: d.noindex,
        }).returning()
      );
      res.status(201).json({ page: row });
    } catch (err) {
      next(err);
    }
  });

  router.patch('/pages/:id', requireRole('owner', 'admin', 'manager', 'agent'), async (req, res, next) => {
    try {
      const id = parseUuid(req.params.id);
      if (!id) return void res.status(400).json({ error: 'Invalid page id.' });
      const parsed = pageUpdateSchema.safeParse(req.body);
      if (!parsed.success) return void res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid page update.' });
      const d = parsed.data;
      const updates: Record<string, unknown> = { updatedAt: new Date() };
      if (d.title !== undefined) updates.title = d.title;
      if (d.slug !== undefined) updates.slug = slugify(d.slug, 'page');
      if (d.isHomepage !== undefined) updates.isHomepage = d.isHomepage;
      if (d.draftAst !== undefined) updates.draftAstJson = d.draftAst;
      if (d.seoTitle !== undefined) updates.seoTitle = d.seoTitle;
      if (d.seoDescription !== undefined) updates.seoDescription = d.seoDescription;
      if (d.canonicalUrl !== undefined) updates.canonicalUrl = d.canonicalUrl;
      if (d.ogImageUrl !== undefined) updates.ogImageUrl = d.ogImageUrl;
      if (d.noindex !== undefined) updates.noindex = d.noindex;

      const auth = req.auth!;
      const [row] = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, (tx) =>
        tx.update(pages).set(updates).where(and(eq(pages.id, id), eq(pages.workspaceId, auth.workspaceId))).returning()
      );
      if (!row) return void res.status(404).json({ error: 'Page not found.' });
      res.json({ page: row });
    } catch (err) {
      next(err);
    }
  });

  router.post('/pages/:id/publish', requireRole('owner', 'admin', 'manager', 'agent'), async (req, res, next) => {
    try {
      const id = parseUuid(req.params.id);
      if (!id) return void res.status(400).json({ error: 'Invalid page id.' });
      const changeNote = String(req.body?.changeNote || 'Published').slice(0, 200);
      const auth = req.auth!;

      const result = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, async (tx) => {
        const [page] = await tx.select().from(pages).where(and(eq(pages.id, id), eq(pages.workspaceId, auth.workspaceId), isNull(pages.deletedAt))).limit(1);
        if (!page) return null;
        const board = await ensureWorkspaceBrandBoard(tx, auth.workspaceId);
        const latest = await tx
          .select({ maxV: sql<number>`coalesce(max(${pageVersions.versionNumber}), 0)::int` })
          .from(pageVersions)
          .where(eq(pageVersions.pageId, page.id));
        const nextVersion = (latest[0]?.maxV || 0) + 1;

        const [ver] = await tx.insert(pageVersions).values({
          workspaceId: auth.workspaceId,
          pageId: page.id,
          versionNumber: nextVersion,
          astSnapshotJson: page.draftAstJson,
          brandSnapshotJson: {
            primaryColor: board.primaryColor,
            secondaryColor: board.secondaryColor,
            accentColor: board.accentColor,
            backgroundColor: board.backgroundColor,
            surfaceColor: board.surfaceColor,
            textColor: board.textColor,
            mutedColor: board.mutedColor,
            headingFont: board.headingFont,
            bodyFont: board.bodyFont,
            logoUrl: board.logoUrl,
            faviconUrl: board.faviconUrl,
            buttonRadiusPx: board.buttonRadiusPx,
            buttonStyle: board.buttonStyle,
          },
          seoSnapshotJson: {
            seoTitle: page.seoTitle,
            seoDescription: page.seoDescription,
            canonicalUrl: page.canonicalUrl,
            ogImageUrl: page.ogImageUrl,
            noindex: page.noindex,
          },
          changeNote,
          publishedByUserId: auth.userId,
        }).returning();

        const [updatedPage] = await tx.update(pages).set({
          status: 'published',
          publishedVersionId: ver.id,
          updatedAt: new Date(),
        }).where(eq(pages.id, page.id)).returning();

        await tx.update(sites).set({ status: 'published', publishedAt: new Date(), updatedAt: new Date() }).where(eq(sites.id, page.siteId));
        return { page: updatedPage, version: ver };
      });
      if (!result) return void res.status(404).json({ error: 'Page not found.' });

      await domainEvents.emit({
        type: 'page.published',
        workspaceId: auth.workspaceId,
        actorUserId: auth.userId,
        entityType: 'page',
        entityId: result.page.id,
        payload: { versionNumber: result.version.versionNumber, changeNote },
        ipAddress: req.ip,
      });
      res.status(201).json(result);
    } catch (err) {
      next(err);
    }
  });

  router.get('/pages/:id/versions', async (req, res, next) => {
    try {
      const id = parseUuid(req.params.id);
      if (!id) return void res.status(400).json({ error: 'Invalid page id.' });
      const auth = req.auth!;
      const rows = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, (tx) =>
        tx.select().from(pageVersions).where(and(eq(pageVersions.pageId, id), eq(pageVersions.workspaceId, auth.workspaceId))).orderBy(desc(pageVersions.versionNumber))
      );
      res.json({ versions: rows });
    } catch (err) {
      next(err);
    }
  });

  // 1-Click Rollback: creates a NEW immutable snapshot copying the target version (never mutates/deletes history!)
  router.post('/pages/:id/rollback/:versionId', requireRole('owner', 'admin', 'manager'), async (req, res, next) => {
    try {
      const pageId = parseUuid(req.params.id);
      const versionId = parseUuid(req.params.versionId);
      if (!pageId || !versionId) return void res.status(400).json({ error: 'Invalid page or version id.' });
      const auth = req.auth!;

      const result = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, async (tx) => {
        const [target] = await tx.select().from(pageVersions).where(and(eq(pageVersions.id, versionId), eq(pageVersions.pageId, pageId), eq(pageVersions.workspaceId, auth.workspaceId))).limit(1);
        if (!target) return null;
        const latest = await tx
          .select({ maxV: sql<number>`coalesce(max(${pageVersions.versionNumber}), 0)::int` })
          .from(pageVersions)
          .where(eq(pageVersions.pageId, pageId));
        const nextVersion = (latest[0]?.maxV || 0) + 1;

        const [newVer] = await tx.insert(pageVersions).values({
          workspaceId: auth.workspaceId,
          pageId,
          versionNumber: nextVersion,
          astSnapshotJson: target.astSnapshotJson,
          brandSnapshotJson: target.brandSnapshotJson,
          seoSnapshotJson: target.seoSnapshotJson,
          changeNote: `Rollback to v${target.versionNumber}`,
          publishedByUserId: auth.userId,
        }).returning();

        const [updatedPage] = await tx.update(pages).set({
          status: 'published',
          draftAstJson: target.astSnapshotJson,
          publishedVersionId: newVer.id,
          updatedAt: new Date(),
        }).where(eq(pages.id, pageId)).returning();

        return { page: updatedPage, version: newVer, rolledBackFromVersion: target.versionNumber };
      });
      if (!result) return void res.status(404).json({ error: 'Target version not found.' });

      await domainEvents.emit({
        type: 'page.rolled_back',
        workspaceId: auth.workspaceId,
        actorUserId: auth.userId,
        entityType: 'page',
        entityId: pageId,
        payload: { newVersionNumber: result.version.versionNumber, rolledBackFromVersion: result.rolledBackFromVersion },
        ipAddress: req.ip,
      });
      res.json(result);
    } catch (err) {
      next(err);
    }
  });

  // ---------- BLOG CMS ----------
  router.get('/blog-posts', async (req, res, next) => {
    try {
      const auth = req.auth!;
      const siteId = parseUuid(req.query.siteId);
      const rows = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, (tx) =>
        tx.select().from(blogPosts).where(
          siteId
            ? and(eq(blogPosts.workspaceId, auth.workspaceId), eq(blogPosts.siteId, siteId), isNull(blogPosts.deletedAt))
            : and(eq(blogPosts.workspaceId, auth.workspaceId), isNull(blogPosts.deletedAt))
        ).orderBy(desc(blogPosts.createdAt))
      );
      res.json({ posts: rows });
    } catch (err) {
      next(err);
    }
  });

  router.post('/blog-posts', requireRole('owner', 'admin', 'manager', 'agent'), async (req, res, next) => {
    try {
      const parsed = blogPostCreateSchema.safeParse(req.body);
      if (!parsed.success) return void res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid blog post.' });
      const d = parsed.data;
      const auth = req.auth!;
      const slug = slugify(d.slug || d.title, 'post');
      const [row] = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, (tx) =>
        tx.insert(blogPosts).values({
          workspaceId: auth.workspaceId,
          siteId: d.siteId,
          slug,
          title: d.title,
          excerpt: d.excerpt,
          contentAstJson: (d.contentAst || { version: 1, nodes: [{ id: 'p1', type: 'rich_text', props: { markdown: d.excerpt } }] }) as Record<string, unknown>,
          coverImageUrl: d.coverImageUrl,
          authorName: d.authorName || auth.fullName,
          category: d.category,
          tagsJson: d.tags,
          status: d.status,
          scheduledFor: d.scheduledFor ? new Date(d.scheduledFor) : null,
          publishedAt: d.status === 'published' ? new Date() : null,
          seoTitle: d.seoTitle || d.title,
          seoDescription: d.seoDescription || d.excerpt,
          ogImageUrl: d.ogImageUrl || d.coverImageUrl,
          canonicalUrl: d.canonicalUrl,
        }).returning()
      );
      if (row.status === 'published') {
        await domainEvents.emit({
          type: 'blog.published',
          workspaceId: auth.workspaceId,
          actorUserId: auth.userId,
          entityType: 'blog_post',
          entityId: row.id,
          payload: { slug: row.slug },
          ipAddress: req.ip,
        });
      }
      res.status(201).json({ post: row });
    } catch (err) {
      next(err);
    }
  });

  router.patch('/blog-posts/:id', requireRole('owner', 'admin', 'manager', 'agent'), async (req, res, next) => {
    try {
      const id = parseUuid(req.params.id);
      if (!id) return void res.status(400).json({ error: 'Invalid post id.' });
      const parsed = blogPostUpdateSchema.safeParse(req.body);
      if (!parsed.success) return void res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid post update.' });
      const d = parsed.data;
      const updates: Record<string, unknown> = { updatedAt: new Date() };
      if (d.title !== undefined) updates.title = d.title;
      if (d.slug !== undefined) updates.slug = slugify(d.slug, 'post');
      if (d.excerpt !== undefined) updates.excerpt = d.excerpt;
      if (d.contentAst !== undefined) updates.contentAstJson = d.contentAst;
      if (d.coverImageUrl !== undefined) updates.coverImageUrl = d.coverImageUrl;
      if (d.authorName !== undefined) updates.authorName = d.authorName;
      if (d.category !== undefined) updates.category = d.category;
      if (d.tags !== undefined) updates.tagsJson = d.tags;
      if (d.status !== undefined) {
        updates.status = d.status;
        if (d.status === 'published') updates.publishedAt = new Date();
      }
      if (d.scheduledFor !== undefined) updates.scheduledFor = d.scheduledFor ? new Date(d.scheduledFor) : null;
      if (d.seoTitle !== undefined) updates.seoTitle = d.seoTitle;
      if (d.seoDescription !== undefined) updates.seoDescription = d.seoDescription;
      if (d.ogImageUrl !== undefined) updates.ogImageUrl = d.ogImageUrl;
      if (d.canonicalUrl !== undefined) updates.canonicalUrl = d.canonicalUrl;

      const auth = req.auth!;
      const [row] = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, (tx) =>
        tx.update(blogPosts).set(updates).where(and(eq(blogPosts.id, id), eq(blogPosts.workspaceId, auth.workspaceId))).returning()
      );
      if (!row) return void res.status(404).json({ error: 'Post not found.' });
      res.json({ post: row });
    } catch (err) {
      next(err);
    }
  });

  // ---------- 301 / 302 REDIRECT MANAGER ----------
  router.get('/url-redirects', async (req, res, next) => {
    try {
      const auth = req.auth!;
      const siteId = parseUuid(req.query.siteId);
      const rows = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, (tx) =>
        tx.select().from(urlRedirects).where(
          siteId
            ? and(eq(urlRedirects.workspaceId, auth.workspaceId), eq(urlRedirects.siteId, siteId))
            : eq(urlRedirects.workspaceId, auth.workspaceId)
        ).orderBy(desc(urlRedirects.createdAt))
      );
      res.json({ redirects: rows });
    } catch (err) {
      next(err);
    }
  });

  router.post('/url-redirects', requireRole('owner', 'admin', 'manager'), async (req, res, next) => {
    try {
      const parsed = redirectCreateSchema.safeParse(req.body);
      if (!parsed.success) return void res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid redirect.' });
      if (!isSafeRedirectTarget(parsed.data.targetUrl)) {
        return void res.status(400).json({ error: 'Target URL must be a relative /path or https:// URL.' });
      }
      const auth = req.auth!;
      const [row] = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, (tx) =>
        tx.insert(urlRedirects).values({
          workspaceId: auth.workspaceId,
          siteId: parsed.data.siteId,
          sourcePath: parsed.data.sourcePath,
          targetUrl: parsed.data.targetUrl,
          statusCode: parsed.data.statusCode,
        }).returning()
      );
      res.status(201).json({ redirect: row });
    } catch (err) {
      next(err);
    }
  });

  router.delete('/url-redirects/:id', requireRole('owner', 'admin', 'manager'), async (req, res, next) => {
    try {
      const id = parseUuid(req.params.id);
      if (!id) return void res.status(400).json({ error: 'Invalid redirect id.' });
      const auth = req.auth!;
      await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, (tx) =>
        tx.delete(urlRedirects).where(and(eq(urlRedirects.id, id), eq(urlRedirects.workspaceId, auth.workspaceId)))
      );
      res.json({ ok: true });
    } catch (err) {
      next(err);
    }
  });

  // ---------- CUSTOM DOMAINS (Vercel / Cloudflare for SaaS / Manual DNS adapter) ----------
  router.get('/custom-domains', async (req, res, next) => {
    try {
      const auth = req.auth!;
      const rows = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, (tx) =>
        tx.select().from(customDomains).where(and(eq(customDomains.workspaceId, auth.workspaceId), isNull(customDomains.deletedAt))).orderBy(desc(customDomains.createdAt))
      );
      res.json({ domains: rows });
    } catch (err) {
      next(err);
    }
  });

  router.post('/custom-domains', requireRole('owner', 'admin'), async (req, res, next) => {
    try {
      const parsed = customDomainCreateSchema.safeParse(req.body);
      if (!parsed.success) return void res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid domain.' });
      const hostname = normalizeHostname(parsed.data.hostname);
      if (!hostname || !hostname.includes('.') || hostname === 'localhost' || hostname === '127.0.0.1') {
        return void res.status(400).json({ error: 'Enter a valid domain hostname (e.g., www.example.com).' });
      }
      const token = `lp-verify-${generateOpaqueToken(12)}`;
      const adapter = getDomainProviderAdapter(parsed.data.provider);
      const added = await adapter.addDomain(hostname, token);
      const auth = req.auth!;
      const [row] = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, (tx) =>
        tx.insert(customDomains).values({
          workspaceId: auth.workspaceId,
          siteId: parsed.data.siteId,
          hostname,
          verificationToken: token,
          provider: added.provider,
          providerDomainId: added.providerDomainId,
          dnsRecordsJson: added.dnsRecords,
          sslStatus: added.sslStatus,
          lastError: added.error ?? null,
        }).returning()
      );
      await invalidateDomainHostCache(hostname);
      await domainEvents.emit({
        type: 'domain.added',
        workspaceId: auth.workspaceId,
        actorUserId: auth.userId,
        entityType: 'custom_domain',
        entityId: row.id,
        payload: { hostname, provider: added.provider },
        ipAddress: req.ip,
      });
      res.status(201).json({ domain: row });
    } catch (err) {
      next(err);
    }
  });

  router.post('/custom-domains/:id/verify', requireRole('owner', 'admin'), async (req, res, next) => {
    try {
      const id = parseUuid(req.params.id);
      if (!id) return void res.status(400).json({ error: 'Invalid domain id.' });
      const auth = req.auth!;
      const [dom] = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, (tx) =>
        tx.select().from(customDomains).where(and(eq(customDomains.id, id), eq(customDomains.workspaceId, auth.workspaceId), isNull(customDomains.deletedAt))).limit(1)
      );
      if (!dom) return void res.status(404).json({ error: 'Domain not found.' });

      const adapter = getDomainProviderAdapter(dom.provider as 'manual' | 'vercel' | 'cloudflare');
      const result = await adapter.verifyDomain(dom.hostname, dom.verificationToken, dom.providerDomainId);
      const [updated] = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, (tx) =>
        tx.update(customDomains).set({
          verifiedAt: result.verified ? new Date() : dom.verifiedAt,
          sslStatus: result.sslStatus,
          dnsRecordsJson: result.dnsRecords,
          lastCheckedAt: new Date(),
          lastError: result.error ?? null,
          updatedAt: new Date(),
        }).where(eq(customDomains.id, dom.id)).returning()
      );
      await invalidateDomainHostCache(dom.hostname);
      if (result.verified) {
        await domainEvents.emit({
          type: 'domain.verified',
          workspaceId: auth.workspaceId,
          actorUserId: auth.userId,
          entityType: 'custom_domain',
          entityId: dom.id,
          payload: { hostname: dom.hostname },
          ipAddress: req.ip,
        });
      }
      res.json({ domain: updated, verified: result.verified, error: result.error ?? null });
    } catch (err) {
      next(err);
    }
  });

  router.delete('/custom-domains/:id', requireRole('owner', 'admin'), async (req, res, next) => {
    try {
      const id = parseUuid(req.params.id);
      if (!id) return void res.status(400).json({ error: 'Invalid domain id.' });
      const auth = req.auth!;
      const [dom] = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, (tx) =>
        tx.select().from(customDomains).where(and(eq(customDomains.id, id), eq(customDomains.workspaceId, auth.workspaceId))).limit(1)
      );
      if (!dom) return void res.status(404).json({ error: 'Domain not found.' });
      const adapter = getDomainProviderAdapter(dom.provider as 'manual' | 'vercel' | 'cloudflare');
      await adapter.removeDomain(dom.hostname, dom.providerDomainId);
      await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, (tx) =>
        tx.delete(customDomains).where(eq(customDomains.id, dom.id))
      );
      await invalidateDomainHostCache(dom.hostname);
      res.json({ ok: true });
    } catch (err) {
      next(err);
    }
  });

  return router;
}
