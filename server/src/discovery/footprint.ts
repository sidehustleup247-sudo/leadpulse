import dns from 'node:dns/promises';
import {
  classifyEmailVerification,
  isPathAllowedByRobotsTxt,
  mergeEnrichmentNonDestructive,
} from '../outbound/enrichment.js';
import { safePublicFetch, SsrfBlockedError, type DnsLookupFn } from './ssrf.js';
import { runDiscoveryConnector } from './sources.js';

export type LegalBasis = 'official_api' | 'ad_library' | 'public_business_info' | 'licensed_provider';

export interface PublicSocialProfile {
  platform: string;
  url: string;
  handle: string;
  sourceUrl: string;
  fetchedAt: string;
}

export interface PublicContactRecord {
  kind: 'email' | 'phone';
  value: string;
  mxStatus?: string;
  sourceUrl: string;
}

export interface ProvenanceLogEntry {
  field: string;
  valuePreview: string;
  sourceProvider: string;
  sourceUrl: string;
  confidence: number;
  legalBasis: LegalBasis;
  fetchedAt: string;
}

export interface BuiltBusinessFootprint {
  canonicalDomain: string;
  publicProfiles: PublicSocialProfile[];
  activeAdsCount: number;
  techStack: string[];
  publicContacts: PublicContactRecord[];
  companySignals: Array<{ type: string; summary: string; sourceUrl?: string; fetchedAt: string }>;
  ogDescription: string;
  provenance: ProvenanceLogEntry[];
  pagesFetched: string[];
  robotsBlocked: string[];
}

const SOCIAL_MATCHERS: Array<{ platform: string; regex: RegExp }> = [
  { platform: 'facebook', regex: /^https?:\/\/(?:www\.|m\.)?facebook\.com\/(?!sharer|share|dialog|plugins|tr\b|groups\/[0-9]+)([A-Za-z0-9._-]+)\/?/i },
  { platform: 'instagram', regex: /^https?:\/\/(?:www\.)?instagram\.com\/(?!p\/|reel\/|explore\/|accounts\/)([A-Za-z0-9._]+)\/?/i },
  { platform: 'linkedin', regex: /^https?:\/\/(?:www\.)?linkedin\.com\/company\/([A-Za-z0-9._-]+)\/?/i },
  { platform: 'x', regex: /^https?:\/\/(?:www\.)?(?:x|twitter)\.com\/(?!intent\/|share|home)([A-Za-z0-9_]+)\/?/i },
  { platform: 'youtube', regex: /^https?:\/\/(?:www\.)?youtube\.com\/(?:@([A-Za-z0-9._-]+)|channel\/([A-Za-z0-9_-]+)|c\/([A-Za-z0-9._-]+))/i },
  { platform: 'tiktok', regex: /^https?:\/\/(?:www\.)?tiktok\.com\/@([A-Za-z0-9._-]+)/i },
  { platform: 'threads', regex: /^https?:\/\/(?:www\.)?threads\.net\/@([A-Za-z0-9._-]+)/i },
];

const TECH_SIGNATURES: Array<{ name: string; regex: RegExp }> = [
  { name: 'Shopify', regex: /cdn\.shopify\.com|Shopify\.theme/i },
  { name: 'WordPress', regex: /wp-content\/|wp-includes\/|generator"[^>]*WordPress/i },
  { name: 'Webflow', regex: /data-wf-page|website-files\.com/i },
  { name: 'Squarespace', regex: /static1\.squarespace\.com|squarespace\.com/i },
  { name: 'Wix', regex: /static\.wixstatic\.com/i },
  { name: 'Next.js', regex: /__NEXT_DATA__|\/_next\/static\//i },
  { name: 'Stripe', regex: /js\.stripe\.com|stripe-js/i },
  { name: 'Google Tag Manager', regex: /googletagmanager\.com\/gtm\.js/i },
  { name: 'Google Analytics', regex: /gtag\/js\?id=G-|google-analytics\.com/i },
  { name: 'Meta Pixel', regex: /connect\.facebook\.net\/[^"']*fbevents\.js|fbq\s*\(/i },
  { name: 'HubSpot', regex: /js\.hs-scripts\.com|hbspt\.forms/i },
  { name: 'Intercom', regex: /widget\.intercom\.io/i },
  { name: 'Calendly', regex: /assets\.calendly\.com|calendly\.com\//i },
  { name: 'LeadPulse Chat', regex: /chat-widget\.js/i },
];

export function extractPublicBusinessFromHtml(params: {
  html: string;
  sourceUrl: string;
  nowIso?: string;
}): {
  profiles: PublicSocialProfile[];
  emails: string[];
  phones: string[];
  techStack: string[];
  ogDescription: string;
  ratings: string[];
} {
  const html = String(params.html || '');
  const nowIso = params.nowIso ?? new Date().toISOString();

  // Extract hrefs + JSON-LD sameAs URLs (strictly public business profiles only)
  const urls = new Set<string>();
  for (const m of html.matchAll(/href\s*=\s*["'](https?:\/\/[^"'#\s]+)["']/gi)) {
    urls.add(m[1]);
  }

  let ogDescription = '';
  const ogMatch =
    html.match(/<meta[^>]+property=["']og:description["'][^>]+content=["']([^"']{1,400})["']/i) ||
    html.match(/<meta[^>]+name=["']description["'][^>]+content=["']([^"']{1,400})["']/i);
  if (ogMatch) ogDescription = ogMatch[1].trim();

  const ratings: string[] = [];
  for (const ldMatch of html.matchAll(/<script[^>]+type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)) {
    try {
      const parsed = JSON.parse(ldMatch[1].trim());
      const items = Array.isArray(parsed) ? parsed : [parsed];
      for (const item of items) {
        const sameAs = item?.sameAs;
        if (Array.isArray(sameAs)) {
          sameAs.forEach((u) => {
            if (typeof u === 'string' && u.startsWith('https://')) urls.add(u);
          });
        }
        if (item?.aggregateRating?.ratingValue) {
          const val = item.aggregateRating.ratingValue;
          const cnt = item.aggregateRating.reviewCount || '';
          ratings.push(`Schema rating ${val}${cnt ? ` (${cnt} reviews)` : ''}`);
        }
      }
    } catch {
      // Ignore malformed JSON-LD blocks
    }
  }

  const profiles: PublicSocialProfile[] = [];
  const seenProf = new Set<string>();
  for (const rawUrl of urls) {
    for (const matcher of SOCIAL_MATCHERS) {
      const m = rawUrl.match(matcher.regex);
      if (!m) continue;
      const handle = String(m[1] || m[2] || m[3] || '').replace(/\/$/, '');
      if (!handle || handle.length < 2) continue;
      const key = `${matcher.platform}:${handle.toLowerCase()}`;
      if (seenProf.has(key)) continue;
      seenProf.add(key);
      profiles.push({
        platform: matcher.platform,
        url: rawUrl.split('?')[0],
        handle,
        sourceUrl: params.sourceUrl,
        fetchedAt: nowIso,
      });
    }
  }

  // Extract public business emails (skip noreply / asset filenames)
  const emailSet = new Set<string>();
  for (const m of html.matchAll(/mailto:([a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,})/gi)) {
    const e = m[1].toLowerCase();
    if (!/\.(png|jpg|jpeg|svg|gif|webp)$/i.test(e) && !e.startsWith('noreply@') && !e.startsWith('no-reply@')) {
      emailSet.add(e);
    }
  }

  // Extract public business tel: links only (avoids false positives on numeric IDs)
  const phoneSet = new Set<string>();
  for (const m of html.matchAll(/href\s*=\s*["']tel:([+\d().\-\s]{7,24})["']/gi)) {
    const p = m[1].trim();
    if (p.replace(/\D/g, '').length >= 7) phoneSet.add(p);
  }

  const techStack = TECH_SIGNATURES.filter((t) => t.regex.test(html)).map((t) => t.name);

  return {
    profiles,
    emails: [...emailSet].slice(0, 6),
    phones: [...phoneSet].slice(0, 4),
    techStack,
    ogDescription,
    ratings,
  };
}

export function normalizeCanonicalDomain(rawWebsiteOrDomain: string): string {
  const s = String(rawWebsiteOrDomain || '').trim().toLowerCase();
  if (!s) return '';
  try {
    const u = new URL(s.startsWith('http') ? s : `https://${s}`);
    return u.hostname.replace(/^www\./, '').replace(/\.$/, '');
  } catch {
    return '';
  }
}

export { mergeEnrichmentNonDestructive };

/**
 * Builds a legally compliant, provenance-tracked Public Business Footprint
 * using robots.txt checks, SSRF-safe fetching, MX classification, and optional Meta Ad Library lookup.
 */
export async function buildPublicBusinessFootprint(params: {
  websiteOrDomain: string;
  businessName?: string;
  fetchImpl?: typeof fetch;
  lookupFn?: DnsLookupFn;
  resolveMx?: (domain: string) => Promise<Array<{ exchange: string; priority: number }>>;
  env?: NodeJS.ProcessEnv;
  metaToken?: string | null;
}): Promise<BuiltBusinessFootprint> {
  const domain = normalizeCanonicalDomain(params.websiteOrDomain);
  const nowIso = new Date().toISOString();
  const env = params.env ?? process.env;
  const resolveMx = params.resolveMx ?? ((d: string) => dns.resolveMx(d));

  const out: BuiltBusinessFootprint = {
    canonicalDomain: domain,
    publicProfiles: [],
    activeAdsCount: 0,
    techStack: [],
    publicContacts: [],
    companySignals: [],
    ogDescription: '',
    provenance: [],
    pagesFetched: [],
    robotsBlocked: [],
  };

  if (!domain) return out;
  const origin = `https://${domain}`;

  // 1. Fetch & honor robots.txt strictly (SSRF-safe!)
  let robotsTxt = '';
  try {
    const rRes = await safePublicFetch(`${origin}/robots.txt`, {
      fetchImpl: params.fetchImpl,
      lookupFn: params.lookupFn,
      timeoutMs: 5000,
      maxBytes: 64_000,
    });
    if (rRes.ok) robotsTxt = rRes.bodyText;
  } catch (err) {
    if (err instanceof SsrfBlockedError) throw err;
  }

  const paths = ['/', '/about', '/contact', '/privacy'];
  const seenProfileUrls = new Set<string>();
  const seenTech = new Set<string>();
  const seenEmails = new Set<string>();
  const seenPhones = new Set<string>();

  for (const p of paths) {
    if (!isPathAllowedByRobotsTxt(robotsTxt, p, 'LeadPulseBot')) {
      out.robotsBlocked.push(p);
      continue;
    }
    try {
      const res = await safePublicFetch(`${origin}${p}`, {
        fetchImpl: params.fetchImpl,
        lookupFn: params.lookupFn,
        timeoutMs: 7000,
        maxBytes: 180_000,
      });
      if (!res.ok) continue;
      const ct = (res.headers.get('content-type') || '').toLowerCase();
      if (ct && !ct.includes('html') && !ct.includes('text')) continue;

      out.pagesFetched.push(res.finalUrl);
      const parsed = extractPublicBusinessFromHtml({ html: res.bodyText, sourceUrl: res.finalUrl, nowIso });

      if (!out.ogDescription && parsed.ogDescription) {
        out.ogDescription = parsed.ogDescription;
        out.provenance.push({
          field: 'og_description',
          valuePreview: parsed.ogDescription.slice(0, 120),
          sourceProvider: 'website_public_html',
          sourceUrl: res.finalUrl,
          confidence: 0.75,
          legalBasis: 'public_business_info',
          fetchedAt: nowIso,
        });
      }

      for (const prof of parsed.profiles) {
        const key = `${prof.platform}:${prof.handle.toLowerCase()}`;
        if (seenProfileUrls.has(key)) continue;
        seenProfileUrls.add(key);
        out.publicProfiles.push(prof);
        out.provenance.push({
          field: `social:${prof.platform}`,
          valuePreview: prof.url,
          sourceProvider: 'website_public_html',
          sourceUrl: res.finalUrl,
          confidence: 0.85,
          legalBasis: 'public_business_info',
          fetchedAt: nowIso,
        });
      }

      for (const tech of parsed.techStack) {
        if (seenTech.has(tech)) continue;
        seenTech.add(tech);
        out.techStack.push(tech);
        out.provenance.push({
          field: 'tech_stack',
          valuePreview: tech,
          sourceProvider: 'website_public_html',
          sourceUrl: res.finalUrl,
          confidence: 0.8,
          legalBasis: 'public_business_info',
          fetchedAt: nowIso,
        });
      }

      for (const email of parsed.emails) {
        if (seenEmails.has(email)) continue;
        seenEmails.add(email);
        let mxStatus = 'unknown';
        try {
          const emailDom = email.split('@')[1];
          const mx = await resolveMx(emailDom);
          mxStatus = classifyEmailVerification({ email, mxHosts: mx.map((m) => m.exchange) });
        } catch {
          mxStatus = 'unknown';
        }
        out.publicContacts.push({ kind: 'email', value: email, mxStatus, sourceUrl: res.finalUrl });
        out.provenance.push({
          field: 'public_email',
          valuePreview: `${email} (MX: ${mxStatus})`,
          sourceProvider: 'website_public_html',
          sourceUrl: res.finalUrl,
          confidence: mxStatus === 'risky' ? 0.65 : 0.5,
          legalBasis: 'public_business_info',
          fetchedAt: nowIso,
        });
      }

      for (const phone of parsed.phones) {
        if (seenPhones.has(phone)) continue;
        seenPhones.add(phone);
        out.publicContacts.push({ kind: 'phone', value: phone, sourceUrl: res.finalUrl });
        out.provenance.push({
          field: 'public_phone',
          valuePreview: phone,
          sourceProvider: 'website_public_html',
          sourceUrl: res.finalUrl,
          confidence: 0.7,
          legalBasis: 'public_business_info',
          fetchedAt: nowIso,
        });
      }

      for (const rating of parsed.ratings) {
        out.companySignals.push({ type: 'rating_schema', summary: rating, sourceUrl: res.finalUrl, fetchedAt: nowIso });
        out.provenance.push({
          field: 'company_signal',
          valuePreview: rating,
          sourceProvider: 'json_ld',
          sourceUrl: res.finalUrl,
          confidence: 0.8,
          legalBasis: 'public_business_info',
          fetchedAt: nowIso,
        });
      }
    } catch (err) {
      if (err instanceof SsrfBlockedError && p === '/') throw err;
    }
  }

  // 2. Cross-check Meta Ad Library (if token available; never fabricate counts!)
  const adLibToken = (env.META_AD_LIBRARY_ACCESS_TOKEN || params.metaToken || '').trim();
  const bizQuery = (params.businessName || domain.split('.')[0] || '').trim();
  if (adLibToken && bizQuery) {
    const adRes = await runDiscoveryConnector({
      platform: 'meta_ad_library',
      keywords: [bizQuery],
      env,
      fetchImpl: params.fetchImpl,
      metaToken: adLibToken,
    });
    if (adRes.status === 'ok') {
      out.activeAdsCount = adRes.signals.length;
      if (adRes.signals.length > 0) {
        out.companySignals.push({
          type: 'active_ads',
          summary: `${adRes.signals.length} active public Meta ad(s) found`,
          sourceUrl: adRes.signals[0].sourceUrl || undefined,
          fetchedAt: nowIso,
        });
        out.provenance.push({
          field: 'active_ads_count',
          valuePreview: String(adRes.signals.length),
          sourceProvider: 'meta_ad_library',
          sourceUrl: adRes.signals[0].sourceUrl || 'https://www.facebook.com/ads/library/',
          confidence: 0.9,
          legalBasis: 'ad_library',
          fetchedAt: nowIso,
        });
      }
    }
  }

  return out;
}
