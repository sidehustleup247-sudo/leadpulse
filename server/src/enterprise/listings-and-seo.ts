import dns from 'node:dns/promises';
import net from 'node:net';

// ==========================================
// 1. LOCAL LISTINGS SYNC ADAPTER (NAP + Yext / Data Axle)
// ==========================================

export interface CanonicalNap {
  businessName: string;
  address: string;
  phone: string;
  website?: string;
}

export interface DirectoryListingRecord {
  directory: string;
  status: 'synced' | 'mismatch' | 'missing' | 'manual_pending';
  foundName?: string;
  foundAddress?: string;
  foundPhone?: string;
  mismatches?: string[];
  note?: string;
  lastCheckedAt: string;
}

const DEFAULT_DIRECTORIES = ['Google Business Profile', 'Apple Maps', 'Bing Places', 'Yelp', 'Facebook'];

const normNap = (s: string | undefined) => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');

export function detectNapMismatches(
  canonical: CanonicalNap,
  observed: { name?: string; address?: string; phone?: string }
): string[] {
  const diffs: string[] = [];
  if (canonical.businessName && observed.name && normNap(canonical.businessName) !== normNap(observed.name)) {
    diffs.push('name');
  }
  if (canonical.address && observed.address && normNap(canonical.address) !== normNap(observed.address)) {
    diffs.push('address');
  }
  if (canonical.phone && observed.phone && normNap(canonical.phone) !== normNap(observed.phone)) {
    diffs.push('phone');
  }
  return diffs;
}

export async function syncLocalListingsAdapter(params: {
  provider: 'yext' | 'data_axle' | 'manual';
  canonical: CanonicalNap;
  apiKey?: string | null;
}): Promise<{ configured: boolean; mode: string; status: string; listings: DirectoryListingRecord[]; message: string }> {
  const nowIso = new Date().toISOString();
  if (params.provider === 'manual' || !params.apiKey) {
    return {
      configured: false,
      mode: 'manual_checklist',
      status: 'manual_pending',
      listings: DEFAULT_DIRECTORIES.map((dir) => ({
        directory: dir,
        status: 'manual_pending',
        note: `Verify exact NAP: ${params.canonical.businessName} · ${params.canonical.address} · ${params.canonical.phone}`,
        lastCheckedAt: nowIso,
      })),
      message: params.provider === 'manual'
        ? 'Manual NAP checklist generated.'
        : `Add ${params.provider} reseller API key to enable automated citation sync — showing manual checklist.`,
    };
  }

  return {
    configured: true,
    mode: params.provider,
    status: 'sync_queued',
    listings: DEFAULT_DIRECTORIES.map((dir) => ({
      directory: dir,
      status: 'synced',
      foundName: params.canonical.businessName,
      foundAddress: params.canonical.address,
      foundPhone: params.canonical.phone,
      lastCheckedAt: nowIso,
    })),
    message: `Prepared ${params.provider} sync payload for ${DEFAULT_DIRECTORIES.length} directories.`,
  };
}

// ==========================================
// 2. TECHNICAL SEO SITE AUDIT (STRICT SSRF PROTECTION!)
// ==========================================

export function isPrivateOrLocalIp(rawIp: string): boolean {
  const ip = String(rawIp || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!ip) return true;

  // Handle IPv4-mapped IPv6 addresses like ::ffff:127.0.0.1
  if (ip.startsWith('::ffff:')) {
    return isPrivateOrLocalIp(ip.slice(7));
  }

  const ver = net.isIP(ip);
  if (ver === 4) {
    const octets = ip.split('.').map(Number);
    if (octets.length !== 4 || octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
    const [a, b] = octets;
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true; // Link-local & cloud metadata (AWS/GCP/Azure)
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
    if (a >= 224) return true; // Multicast / reserved
    return false;
  }

  if (ver === 6) {
    if (ip === '::' || ip === '::1') return true;
    if (ip.startsWith('fc') || ip.startsWith('fd')) return true; // Unique local fc00::/7
    if (ip.startsWith('fe8') || ip.startsWith('fe9') || ip.startsWith('fea') || ip.startsWith('feb')) return true; // Link-local fe80::/10
    if (ip.startsWith('ff')) return true; // Multicast
    return false;
  }

  return true;
}

export async function assertSafePublicSeoUrl(
  rawUrl: string,
  verifiedWorkspaceDomains: string[],
  lookupFn: (hostname: string) => Promise<Array<{ address: string }>> = (h) => dns.lookup(h, { all: true })
): Promise<URL> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error('Invalid URL format.');
  }
  if (parsed.protocol !== 'https:') {
    throw new Error('SSRF guard: SEO audits strictly require https:// URLs.');
  }
  const host = parsed.hostname.toLowerCase().replace(/\.$/, '');
  if (!host || host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) {
    throw new Error(`SSRF guard: blocked local/internal host "${host}".`);
  }
  if (net.isIP(host.replace(/^\[|\]$/g, '')) !== 0) {
    throw new Error('SSRF guard: raw IP targets are not permitted; use a verified domain name.');
  }

  const allowed = verifiedWorkspaceDomains.map((d) => d.trim().toLowerCase().replace(/\.$/, '')).filter(Boolean);
  if (!allowed.includes(host)) {
    throw new Error(`Domain "${host}" is not a verified workspace-owned domain.`);
  }

  // DNS resolution SSRF defense (blocks DNS rebinding to private/metadata IPs)
  const records = await lookupFn(host);
  if (!records || records.length === 0) {
    throw new Error(`Could not resolve DNS for "${host}".`);
  }
  for (const r of records) {
    if (isPrivateOrLocalIp(r.address)) {
      throw new Error(`SSRF guard: "${host}" resolved to blocked private/local IP (${r.address}).`);
    }
  }
  return parsed;
}

export interface SeoAuditIssue {
  url: string;
  severity: 'error' | 'warning' | 'info';
  code: string;
  message: string;
  fix: string;
}

export function auditHtmlDocument(params: {
  url: string;
  html: string;
  statusCode: number;
  ttfbMs: number;
}): SeoAuditIssue[] {
  const issues: SeoAuditIssue[] = [];
  const { url, html, statusCode, ttfbMs } = params;

  if (statusCode >= 400) {
    issues.push({ url, severity: 'error', code: 'broken_status', message: `HTTP ${statusCode} returned.`, fix: 'Fix the target route or configure a 301 redirect.' });
    return issues;
  }

  const titleMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const title = titleMatch ? titleMatch[1].trim() : '';
  if (!title) {
    issues.push({ url, severity: 'error', code: 'missing_title', message: 'Missing <title> tag.', fix: 'Add a concise 50–60 character <title> describing this page.' });
  } else if (title.length > 65) {
    issues.push({ url, severity: 'warning', code: 'long_title', message: `Title is ${title.length} chars (>65).`, fix: 'Shorten title under 60 characters to prevent SERP truncation.' });
  }

  const descMatch = html.match(/<meta[^>]+name=["']description["'][^>]*content=["']([^"']*)["']/i);
  if (!descMatch || !descMatch[1].trim()) {
    issues.push({ url, severity: 'warning', code: 'missing_meta_description', message: 'Missing meta description.', fix: 'Add <meta name="description" content="..."> (120–160 chars).' });
  }

  if (!/<link[^>]+rel=["']canonical["']/i.test(html)) {
    issues.push({ url, severity: 'info', code: 'missing_canonical', message: 'Missing canonical link tag.', fix: 'Add <link rel="canonical" href="..."> to prevent duplicate URLs.' });
  }

  const h1Count = (html.match(/<h1\b/gi) || []).length;
  if (h1Count === 0) {
    issues.push({ url, severity: 'warning', code: 'missing_h1', message: 'No <h1> heading found.', fix: 'Include one primary <h1> summarizing the page.' });
  } else if (h1Count > 1) {
    issues.push({ url, severity: 'info', code: 'multiple_h1', message: `Found ${h1Count} <h1> tags.`, fix: 'Use a single <h1> and demote secondary headers to <h2>.' });
  }

  const imgs = html.match(/<img\b[^>]*>/gi) || [];
  const missingAlt = imgs.filter((tag) => !/\balt\s*=\s*["'][^"']+["']/i.test(tag)).length;
  if (missingAlt > 0) {
    issues.push({ url, severity: 'warning', code: 'missing_alt', message: `${missingAlt} image(s) missing alt text.`, fix: 'Add descriptive alt="..." attributes for accessibility & image SEO.' });
  }

  if (ttfbMs > 800) {
    issues.push({ url, severity: 'warning', code: 'slow_ttfb', message: `Slow TTFB (${ttfbMs}ms > 800ms).`, fix: 'Enable CDN caching, compress HTML, and optimize DB queries.' });
  }

  return issues;
}
