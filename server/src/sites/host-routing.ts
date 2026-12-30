import { and, eq, isNull, sql } from 'drizzle-orm';
import { getSystemDb } from '../db/index.js';
import { customDomains, sites } from '../db/schema.js';
import { getEnv } from '../env.js';
import { getRedis } from '../redis.js';

export type ResolvedHost =
  | { mode: 'admin'; hostname: string }
  | { mode: 'site'; hostname: string; siteId: string; siteSlug: string; workspaceId: string; isCustomDomain: boolean }
  | { mode: 'unknown_site'; hostname: string };

const HOSTNAME_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/;

export function normalizeHostname(rawHostHeader: string | undefined): string {
  if (!rawHostHeader) return '';
  const first = rawHostHeader.split(',')[0]?.trim().toLowerCase() || '';
  // Strip port (handles IPv4/hostnames; ignore IPv6 brackets cleanly)
  const host = first.startsWith('[') ? first : first.replace(/:\d+$/, '');
  if (!host || host.length > 253) return '';
  if (!HOSTNAME_RE.test(host)) return '';
  return host;
}

export function getAdminHosts(): Set<string> {
  const env = getEnv();
  const hosts = new Set<string>(['127.0.0.1', 'localhost']);
  try {
    hosts.add(new URL(env.APP_ORIGIN).hostname.toLowerCase());
  } catch {
    // ignore malformed APP_ORIGIN
  }
  for (const extra of (env.ADMIN_HOSTS || '').split(',')) {
    const h = normalizeHostname(extra);
    if (h) hosts.add(h);
  }
  return hosts;
}

export function getSitesHostSuffix(): string {
  return (getEnv().PUBLIC_SITES_HOST_SUFFIX || 'sites.localhost').trim().toLowerCase().replace(/^\./, '');
}

const DOMAIN_CACHE_TTL_SEC = 60;
const domainCacheKey = (hostname: string) => `lp:domain:${hostname}`;

export async function invalidateDomainHostCache(hostname: string): Promise<void> {
  try {
    await getRedis().del(domainCacheKey(normalizeHostname(hostname)));
  } catch {
    // ignore cache flush errors
  }
}

/**
 * Resolves an incoming HTTP Host header:
 * 1. Admin hosts (APP_ORIGIN, localhost, 127.0.0.1, ADMIN_HOSTS) -> admin dashboard
 * 2. Verified custom domain (cached in Redis!) -> published customer site
 * 3. Subdomain `<slug>.<PUBLIC_SITES_HOST_SUFFIX>` -> published customer site
 */
export async function resolveIncomingHost(rawHostHeader: string | undefined): Promise<ResolvedHost> {
  const hostname = normalizeHostname(rawHostHeader);
  if (!hostname) return { mode: 'admin', hostname: '' };

  if (getAdminHosts().has(hostname)) {
    return { mode: 'admin', hostname };
  }

  // Check tenant subdomain pattern (`<siteSlug>.sites.localhost` or `<siteSlug>.leadpulsesites.com`)
  const suffix = getSitesHostSuffix();
  if (suffix && hostname.endsWith(`.${suffix}`)) {
    const slug = hostname.slice(0, -(suffix.length + 1));
    if (slug && !slug.includes('.')) {
      const sysDb = getSystemDb();
      const [site] = await sysDb
        .select({ id: sites.id, slug: sites.slug, workspaceId: sites.workspaceId })
        .from(sites)
        .where(and(sql`lower(${sites.slug}) = lower(${slug})`, eq(sites.status, 'published'), isNull(sites.deletedAt)))
        .limit(1);
      if (site) {
        return { mode: 'site', hostname, siteId: site.id, siteSlug: site.slug, workspaceId: site.workspaceId, isCustomDomain: false };
      }
      return { mode: 'unknown_site', hostname };
    }
  }

  // Check Redis-cached verified custom domain mapping
  const key = domainCacheKey(hostname);
  try {
    const cached = await getRedis().get(key);
    if (cached === '__NONE__') return { mode: 'unknown_site', hostname };
    if (cached) {
      const parsed = JSON.parse(cached) as { siteId: string; siteSlug: string; workspaceId: string };
      if (parsed.siteId) {
        return { mode: 'site', hostname, ...parsed, isCustomDomain: true };
      }
    }
  } catch {
    // fall through to DB lookup
  }

  const sysDb = getSystemDb();
  const [dom] = await sysDb
    .select({
      siteId: customDomains.siteId,
      workspaceId: customDomains.workspaceId,
      verifiedAt: customDomains.verifiedAt,
    })
    .from(customDomains)
    .where(and(sql`lower(${customDomains.hostname}) = lower(${hostname})`, isNull(customDomains.deletedAt)))
    .limit(1);

  if (!dom || !dom.verifiedAt || !dom.siteId) {
    try {
      await getRedis().set(key, '__NONE__', 'EX', DOMAIN_CACHE_TTL_SEC);
    } catch {}
    return { mode: 'unknown_site', hostname };
  }

  const [site] = await sysDb
    .select({ id: sites.id, slug: sites.slug, workspaceId: sites.workspaceId })
    .from(sites)
    .where(and(eq(sites.id, dom.siteId), isNull(sites.deletedAt)))
    .limit(1);

  if (!site) {
    return { mode: 'unknown_site', hostname };
  }

  const value = { siteId: site.id, siteSlug: site.slug, workspaceId: site.workspaceId };
  try {
    await getRedis().set(key, JSON.stringify(value), 'EX', DOMAIN_CACHE_TTL_SEC);
  } catch {}
  return { mode: 'site', hostname, ...value, isCustomDomain: true };
}

/** Strict CSP for published separate-origin customer sites (zero access to admin cookies/origin). */
export const PUBLIC_SITE_CSP = [
  "default-src 'none'",
  "script-src 'self' https://challenges.cloudflare.com",
  "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
  "font-src 'self' https://fonts.gstatic.com data:",
  "img-src 'self' data: https:",
  "media-src 'self' https:",
  "frame-src https://www.youtube.com https://www.youtube-nocookie.com https://player.vimeo.com https://challenges.cloudflare.com",
  "connect-src 'self'",
  "base-uri 'none'",
  "form-action 'self'",
  "frame-ancestors 'none'",
  "object-src 'none'",
].join('; ');

/** Sandboxed opaque-origin CSP when previewing on the admin host (/s/:slug) so scripts CANNOT read admin cookies! */
export const SANDBOXED_PREVIEW_CSP = `sandbox allow-scripts allow-forms allow-popups; ${PUBLIC_SITE_CSP}`;
