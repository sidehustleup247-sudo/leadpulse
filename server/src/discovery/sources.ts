export type DiscoveryPlatformId =
  | 'meta_connected'
  | 'meta_ad_library'
  | 'instagram_hashtags'
  | 'social_search_index'
  | 'youtube'
  | 'reddit'
  | 'x_api'
  | 'threads'
  | 'hackernews'
  | 'tiktok'
  | 'linkedin';

export type DiscoverySourceMethod =
  | 'official_api'
  | 'ad_library'
  | 'hashtag_api'
  | 'connected_page'
  | 'licensed_search';

export interface DiscoveredSignalItem {
  sourcePlatform: DiscoveryPlatformId;
  sourceMethod: DiscoverySourceMethod;
  externalId: string;
  authorHandle: string;
  sourceUrl: string;
  snippet: string;
  publishedAt: string | null;
  matchedKeywords: string[];
  rawMeta?: Record<string, unknown>;
}

export interface DiscoverySourceStatus {
  id: DiscoveryPlatformId;
  label: string;
  method: DiscoverySourceMethod;
  status: 'live' | 'unconfigured' | 'pending_partner_api';
  reason: string;
  setupEnvVars: string[];
}

export interface ConnectorRunResult {
  platform: DiscoveryPlatformId;
  status: 'ok' | 'unconfigured' | 'pending_partner_api' | 'quota_exceeded' | 'error';
  signals: DiscoveredSignalItem[];
  note: string;
}

export const IG_HASHTAG_ROLLING_LIMIT = 30;
export const IG_HASHTAG_WINDOW_DAYS = 7;

export function normalizeHashtag(raw: string): string {
  return String(raw || '')
    .trim()
    .replace(/^#+/, '')
    .toLowerCase()
    .replace(/[^a-z0-9_]/g, '')
    .slice(0, 64);
}

/**
 * Strictly enforces Meta's official Instagram Graph limit:
 * maximum 30 unique hashtags per IG Business Account in any rolling 7-day window.
 */
export function evaluateIgHashtagQuota(params: {
  existing: Array<{ hashtag: string; firstUsedAt: Date | string }>;
  requested: string[];
  now?: Date;
  limit?: number;
  windowDays?: number;
}): {
  activeUsedCount: number;
  remaining: number;
  allowedToQuery: string[];
  newlyConsumed: string[];
  blockedByQuota: string[];
} {
  const nowMs = (params.now ?? new Date()).getTime();
  const limit = params.limit ?? IG_HASHTAG_ROLLING_LIMIT;
  const windowMs = (params.windowDays ?? IG_HASHTAG_WINDOW_DAYS) * 86_400_000;

  const activeSet = new Set<string>();
  for (const row of params.existing) {
    const tag = normalizeHashtag(row.hashtag);
    const ts = new Date(row.firstUsedAt).getTime();
    if (tag && Number.isFinite(ts) && nowMs - ts < windowMs) {
      activeSet.add(tag);
    }
  }

  const allowedToQuery: string[] = [];
  const newlyConsumed: string[] = [];
  const blockedByQuota: string[] = [];
  const seenReq = new Set<string>();

  for (const raw of params.requested) {
    const tag = normalizeHashtag(raw);
    if (!tag || seenReq.has(tag)) continue;
    seenReq.add(tag);

    if (activeSet.has(tag)) {
      allowedToQuery.push(tag);
      continue;
    }
    if (activeSet.size < limit) {
      activeSet.add(tag);
      allowedToQuery.push(tag);
      newlyConsumed.push(tag);
    } else {
      blockedByQuota.push(tag);
    }
  }

  return {
    activeUsedCount: activeSet.size,
    remaining: Math.max(0, limit - activeSet.size),
    allowedToQuery,
    newlyConsumed,
    blockedByQuota,
  };
}

export function matchMonitorKeywords(
  text: string,
  keywords: string[],
  excludedTerms: string[] = []
): { matched: string[]; excluded: boolean } {
  const lower = String(text || '').toLowerCase();
  for (const ex of excludedTerms) {
    const t = String(ex || '').trim().toLowerCase();
    if (t && lower.includes(t)) return { matched: [], excluded: true };
  }
  const matched: string[] = [];
  for (const kw of keywords) {
    const t = String(kw || '').trim().toLowerCase();
    if (t && lower.includes(t) && !matched.includes(kw.trim())) {
      matched.push(kw.trim());
    }
  }
  return { matched, excluded: false };
}

export function dedupeSignals(items: DiscoveredSignalItem[]): DiscoveredSignalItem[] {
  const seen = new Set<string>();
  const out: DiscoveredSignalItem[] = [];
  for (const item of items) {
    const key = `${item.sourcePlatform}::${item.externalId}`;
    if (!item.externalId || seen.has(key)) continue;
    seen.add(key);
    out.push({
      ...item,
      snippet: String(item.snippet || '').replace(/\s+/g, ' ').trim().slice(0, 600),
    });
  }
  return out;
}

/**
 * Generates compliant public business discovery `site:` queries for licensed search APIs.
 * Targets ONLY public business pages, hiring posts, and buying-intent threads.
 */
export function buildCompliantSiteQueries(params: {
  keywords: string[];
  locations?: string[];
  platforms?: Array<'facebook' | 'instagram' | 'linkedin' | 'tiktok' | 'threads'>;
}): string[] {
  const kws = params.keywords.map((k) => k.trim()).filter(Boolean).slice(0, 3);
  if (kws.length === 0) return [];
  const kwExpr = kws.map((k) => (k.includes(' ') ? `"${k}"` : k)).join(' OR ');
  const loc = (params.locations?.[0] || '').trim();
  const locPart = loc ? ` "${loc}"` : '';
  const targets = params.platforms?.length
    ? params.platforms
    : (['facebook', 'instagram', 'linkedin', 'tiktok', 'threads'] as const);

  const siteMap: Record<string, string> = {
    facebook: 'site:facebook.com',
    instagram: 'site:instagram.com',
    linkedin: 'site:linkedin.com/company',
    tiktok: 'site:tiktok.com/@',
    threads: 'site:threads.net',
  };

  return targets
    .filter((p) => Boolean(siteMap[p]))
    .map((p) => `${siteMap[p]} (${kwExpr})${locPart}`);
}

export function parseMetaAdLibraryResponse(
  payload: Record<string, any>,
  keywords: string[],
  excludedTerms: string[] = []
): DiscoveredSignalItem[] {
  const rows = Array.isArray(payload?.data) ? payload.data : [];
  const out: DiscoveredSignalItem[] = [];
  for (const row of rows) {
    const id = String(row?.id || '').trim();
    if (!id) continue;
    const pageName = String(row?.page_name || '').trim();
    const bodies = Array.isArray(row?.ad_creative_bodies) ? row.ad_creative_bodies.map(String) : [];
    const titles = Array.isArray(row?.ad_creative_link_titles) ? row.ad_creative_link_titles.map(String) : [];
    const combined = [pageName, ...titles, ...bodies].filter(Boolean).join(' — ');
    const { matched, excluded } = matchMonitorKeywords(combined, keywords, excludedTerms);
    if (excluded) continue;

    out.push({
      sourcePlatform: 'meta_ad_library',
      sourceMethod: 'ad_library',
      externalId: id,
      authorHandle: pageName,
      sourceUrl: String(row?.ad_snapshot_url || '').startsWith('https://') ? String(row.ad_snapshot_url) : '',
      snippet: (bodies[0] || titles[0] || combined || `Active public ad by ${pageName}`).slice(0, 600),
      publishedAt: row?.ad_delivery_start_time ? new Date(row.ad_delivery_start_time).toISOString() : null,
      matchedKeywords: matched.length ? matched : keywords.slice(0, 1),
      rawMeta: {
        pageId: String(row?.page_id || ''),
        publisherPlatforms: Array.isArray(row?.publisher_platforms) ? row.publisher_platforms : [],
      },
    });
  }
  return dedupeSignals(out);
}

export function parseAlgoliaHnResponse(
  payload: Record<string, any>,
  keywords: string[],
  excludedTerms: string[] = []
): DiscoveredSignalItem[] {
  const hits = Array.isArray(payload?.hits) ? payload.hits : [];
  const out: DiscoveredSignalItem[] = [];
  for (const h of hits) {
    const objectID = String(h?.objectID || '').trim();
    if (!objectID) continue;
    const title = String(h?.title || h?.story_title || '').trim();
    const text = String(h?.comment_text || h?.story_text || '')
      .replace(/<[^>]+>/g, ' ')
      .replace(/&amp;/g, '&')
      .replace(/&#x27;|&#39;/g, "'")
      .replace(/&quot;/g, '"')
      .replace(/\s+/g, ' ')
      .trim();
    const combined = [title, text].filter(Boolean).join(' — ');
    const { matched, excluded } = matchMonitorKeywords(combined, keywords, excludedTerms);
    if (excluded) continue;
    const url =
      typeof h?.url === 'string' && h.url.startsWith('https://')
        ? h.url
        : `https://news.ycombinator.com/item?id=${encodeURIComponent(objectID)}`;

    out.push({
      sourcePlatform: 'hackernews',
      sourceMethod: 'official_api',
      externalId: objectID,
      authorHandle: String(h?.author || ''),
      sourceUrl: url,
      snippet: combined.slice(0, 600),
      publishedAt: h?.created_at ? new Date(h.created_at).toISOString() : null,
      matchedKeywords: matched.length ? matched : keywords.slice(0, 1),
      rawMeta: { points: Number(h?.points || 0), numComments: Number(h?.num_comments || 0) },
    });
  }
  return dedupeSignals(out);
}

export function listDiscoverySourceStatuses(params: {
  env?: NodeJS.ProcessEnv;
  hasMetaConnectedToken?: boolean;
  hasIgBusinessAccount?: boolean;
  hasEnrichmentByok?: boolean;
}): DiscoverySourceStatus[] {
  const env = params.env ?? process.env;
  const hasSearchKey = Boolean(
    (env.BRAVE_SEARCH_API_KEY || '').trim() ||
    (env.TAVILY_API_KEY || '').trim() ||
    (env.SERPAPI_API_KEY || '').trim()
  );
  const hasAdLibToken = Boolean((env.META_AD_LIBRARY_ACCESS_TOKEN || '').trim() || params.hasMetaConnectedToken);

  return [
    {
      id: 'hackernews',
      label: 'Hacker News',
      method: 'official_api',
      status: 'live',
      reason: 'Public Algolia HN Search API active (no key required).',
      setupEnvVars: [],
    },
    {
      id: 'meta_connected',
      label: 'FB / IG Pages',
      method: 'connected_page',
      status: params.hasMetaConnectedToken ? 'live' : 'unconfigured',
      reason: params.hasMetaConnectedToken
        ? 'Connected Meta Page/IG token ready to scan authorized comments & mentions.'
        : 'Connect a Facebook Page or Instagram Business account in Inbox > Social DMs.',
      setupEnvVars: ['META_APP_ID', 'META_APP_SECRET'],
    },
    {
      id: 'meta_ad_library',
      label: 'Meta Ad Library',
      method: 'ad_library',
      status: hasAdLibToken ? 'live' : 'unconfigured',
      reason: hasAdLibToken
        ? 'Official Meta Ad Library API ready for public active-ad checks.'
        : 'Add META_AD_LIBRARY_ACCESS_TOKEN or connect a Meta Page token.',
      setupEnvVars: ['META_AD_LIBRARY_ACCESS_TOKEN'],
    },
    {
      id: 'instagram_hashtags',
      label: 'IG Hashtags',
      method: 'hashtag_api',
      status: params.hasIgBusinessAccount ? 'live' : 'unconfigured',
      reason: params.hasIgBusinessAccount
        ? 'Official IG Hashtag Search API ready (enforces 30 unique tags / 7d rolling limit).'
        : 'Connect an Instagram Business account with instagram_basic permissions.',
      setupEnvVars: ['META_APP_ID', 'META_APP_SECRET'],
    },
    {
      id: 'social_search_index',
      label: 'Web Search Index',
      method: 'licensed_search',
      status: hasSearchKey ? 'live' : 'unconfigured',
      reason: hasSearchKey
        ? 'Licensed search API configured for compliant public business site: queries.'
        : 'Add BRAVE_SEARCH_API_KEY, TAVILY_API_KEY, or SERPAPI_API_KEY.',
      setupEnvVars: ['BRAVE_SEARCH_API_KEY', 'TAVILY_API_KEY', 'SERPAPI_API_KEY'],
    },
    {
      id: 'youtube',
      label: 'YouTube',
      method: 'official_api',
      status: (env.YOUTUBE_API_KEY || '').trim() ? 'live' : 'unconfigured',
      reason: (env.YOUTUBE_API_KEY || '').trim()
        ? 'Official YouTube Data API v3 configured.'
        : 'Add YOUTUBE_API_KEY to search public videos and channel business descriptions.',
      setupEnvVars: ['YOUTUBE_API_KEY'],
    },
    {
      id: 'reddit',
      label: 'Reddit',
      method: 'official_api',
      status: (env.REDDIT_CLIENT_ID || '').trim() && (env.REDDIT_CLIENT_SECRET || '').trim() ? 'live' : 'unconfigured',
      reason:
        (env.REDDIT_CLIENT_ID || '').trim() && (env.REDDIT_CLIENT_SECRET || '').trim()
          ? 'Official Reddit OAuth Data API configured.'
          : 'Add REDDIT_CLIENT_ID and REDDIT_CLIENT_SECRET for official Reddit OAuth search.',
      setupEnvVars: ['REDDIT_CLIENT_ID', 'REDDIT_CLIENT_SECRET'],
    },
    {
      id: 'x_api',
      label: 'X (Twitter)',
      method: 'official_api',
      status: (env.X_BEARER_TOKEN || '').trim() ? 'live' : 'unconfigured',
      reason: (env.X_BEARER_TOKEN || '').trim()
        ? 'Official X API v2 recent search configured.'
        : 'Add X_BEARER_TOKEN to enable official X API v2 recent search.',
      setupEnvVars: ['X_BEARER_TOKEN'],
    },
    {
      id: 'threads',
      label: 'Threads',
      method: 'official_api',
      status: (env.THREADS_ACCESS_TOKEN || '').trim() ? 'live' : 'unconfigured',
      reason: (env.THREADS_ACCESS_TOKEN || '').trim()
        ? 'Official Threads API configured.'
        : 'Add THREADS_ACCESS_TOKEN once Threads API permissions are approved.',
      setupEnvVars: ['THREADS_ACCESS_TOKEN'],
    },
    {
      id: 'tiktok',
      label: 'TikTok',
      method: 'official_api',
      status: 'pending_partner_api',
      reason: 'Pending Partner API Approval — use Web Search Index (site:tiktok.com/@) for compliant public discovery.',
      setupEnvVars: ['TIKTOK_CLIENT_KEY', 'TIKTOK_CLIENT_SECRET'],
    },
    {
      id: 'linkedin',
      label: 'LinkedIn',
      method: 'official_api',
      status: 'pending_partner_api',
      reason: params.hasEnrichmentByok
        ? 'Pending Partner API Approval for native search — licensed B2B enrichment & Web Search Index active.'
        : 'Pending Partner API Approval — use Web Search Index (site:linkedin.com/company) + Apollo/Hunter/Clearbit/PDL BYOK.',
      setupEnvVars: ['LINKEDIN_CLIENT_ID', 'LINKEDIN_CLIENT_SECRET', 'PDL_API_KEY'],
    },
  ];
}

export interface RunMonitorConnectorParams {
  platform: DiscoveryPlatformId;
  keywords: string[];
  hashtags?: string[];
  excludedTerms?: string[];
  locations?: string[];
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
  metaToken?: string | null;
  metaPageId?: string | null;
  igBusinessId?: string | null;
  allowedIgHashtags?: string[];
  countryCode?: string;
}

export async function runDiscoveryConnector(params: RunMonitorConnectorParams): Promise<ConnectorRunResult> {
  const env = params.env ?? process.env;
  const fetchFn = params.fetchImpl ?? globalThis.fetch;
  const keywords = params.keywords.map((k) => k.trim()).filter(Boolean);
  const excluded = params.excludedTerms || [];
  const ver = (env.META_GRAPH_API_VERSION || 'v21.0').trim();

  if (params.platform === 'tiktok' || params.platform === 'linkedin') {
    return {
      platform: params.platform,
      status: 'pending_partner_api',
      signals: [],
      note: `${params.platform} direct API is pending partner approval. Use Web Search Index or licensed BYOK enrichment.`,
    };
  }

  try {
    // 1. Hacker News (Algolia public API — works out of the box, no API key required!)
    if (params.platform === 'hackernews') {
      const q = keywords.join(' ') || 'looking for CRM';
      const url = `https://hn.algolia.com/api/v1/search_by_date?query=${encodeURIComponent(q)}&tags=(story,comment)&hitsPerPage=15`;
      const res = await fetchFn(url, { headers: { Accept: 'application/json', 'User-Agent': 'LeadPulseDiscovery/1.0' } });
      if (!res.ok) return { platform: 'hackernews', status: 'error', signals: [], note: `HN Algolia HTTP ${res.status}` };
      const data = (await res.json()) as Record<string, any>;
      const signals = parseAlgoliaHnResponse(data, keywords, excluded);
      return { platform: 'hackernews', status: 'ok', signals, note: `Fetched ${signals.length} public Hacker News signal(s).` };
    }

    // 2. Meta Ad Library (official ads_archive API)
    if (params.platform === 'meta_ad_library') {
      const token = (env.META_AD_LIBRARY_ACCESS_TOKEN || params.metaToken || '').trim();
      if (!token) {
        return { platform: 'meta_ad_library', status: 'unconfigured', signals: [], note: 'Add META_AD_LIBRARY_ACCESS_TOKEN or connect a Meta Page token.' };
      }
      const country = (params.countryCode || 'US').toUpperCase().slice(0, 2);
      const q = keywords.join(' ') || 'marketing';
      const qs = new URLSearchParams({
        access_token: token,
        ad_active_status: 'ACTIVE',
        ad_reached_countries: JSON.stringify([country]),
        search_terms: q,
        fields: 'id,page_id,page_name,ad_creative_bodies,ad_creative_link_titles,ad_snapshot_url,ad_delivery_start_time,publisher_platforms',
        limit: '15',
      });
      const res = await fetchFn(`https://graph.facebook.com/${encodeURIComponent(ver)}/ads_archive?${qs.toString()}`);
      const data = (await res.json().catch(() => ({}))) as Record<string, any>;
      if (!res.ok) {
        return { platform: 'meta_ad_library', status: 'error', signals: [], note: data?.error?.message || `Meta Ad Library HTTP ${res.status}` };
      }
      const signals = parseMetaAdLibraryResponse(data, keywords, excluded);
      return { platform: 'meta_ad_library', status: 'ok', signals, note: `Fetched ${signals.length} active public ad(s).` };
    }

    // 3. Connected Facebook Page / IG Business authorized comments & mentions
    if (params.platform === 'meta_connected') {
      if (!params.metaToken || (!params.metaPageId && !params.igBusinessId)) {
        return { platform: 'meta_connected', status: 'unconfigured', signals: [], note: 'Connect a Facebook Page or IG Business account in Inbox > Social DMs.' };
      }
      const signals: DiscoveredSignalItem[] = [];
      if (params.metaPageId) {
        const res = await fetchFn(
          `https://graph.facebook.com/${encodeURIComponent(ver)}/${encodeURIComponent(params.metaPageId)}/visitor_posts?fields=id,message,from,created_time,permalink_url&limit=15`,
          { headers: { Authorization: `Bearer ${params.metaToken}` } }
        );
        const data = (await res.json().catch(() => ({}))) as { data?: Array<Record<string, any>>; error?: { message?: string } };
        if (!res.ok) {
          return { platform: 'meta_connected', status: 'error', signals: [], note: data?.error?.message || `Meta Page HTTP ${res.status}` };
        }
        for (const row of data.data || []) {
          const text = String(row.message || '').trim();
          if (!text) continue;
          const { matched, excluded: ex } = matchMonitorKeywords(text, keywords, excluded);
          if (ex || (keywords.length && matched.length === 0)) continue;
          signals.push({
            sourcePlatform: 'meta_connected',
            sourceMethod: 'connected_page',
            externalId: String(row.id || ''),
            authorHandle: String(row.from?.name || ''),
            sourceUrl: String(row.permalink_url || '').startsWith('https://') ? String(row.permalink_url) : '',
            snippet: text.slice(0, 600),
            publishedAt: row.created_time ? new Date(row.created_time).toISOString() : null,
            matchedKeywords: matched,
          });
        }
      }
      return { platform: 'meta_connected', status: 'ok', signals: dedupeSignals(signals), note: `Scanned connected Meta page (${signals.length} match(es)).` };
    }

    // 4. Official Instagram Hashtag Search API (caller enforces social_hashtag_quota -> allowedIgHashtags!)
    if (params.platform === 'instagram_hashtags') {
      if (!params.metaToken || !params.igBusinessId) {
        return { platform: 'instagram_hashtags', status: 'unconfigured', signals: [], note: 'Connect an Instagram Business account first.' };
      }
      const tags = (params.allowedIgHashtags || []).map(normalizeHashtag).filter(Boolean);
      if (tags.length === 0) {
        return { platform: 'instagram_hashtags', status: 'quota_exceeded', signals: [], note: 'No IG hashtags permitted (either none provided or 30/7d quota reached).' };
      }
      const signals: DiscoveredSignalItem[] = [];
      for (const tag of tags.slice(0, 3)) {
        const searchRes = await fetchFn(
          `https://graph.facebook.com/${encodeURIComponent(ver)}/ig_hashtag_search?user_id=${encodeURIComponent(params.igBusinessId)}&q=${encodeURIComponent(tag)}`,
          { headers: { Authorization: `Bearer ${params.metaToken}` } }
        );
        const searchData = (await searchRes.json().catch(() => ({}))) as { data?: Array<{ id?: string }> };
        const hashId = searchData?.data?.[0]?.id;
        if (!searchRes.ok || !hashId) continue;

        const mediaRes = await fetchFn(
          `https://graph.facebook.com/${encodeURIComponent(ver)}/${encodeURIComponent(hashId)}/recent_media?user_id=${encodeURIComponent(params.igBusinessId)}&fields=id,caption,permalink,timestamp&limit=10`,
          { headers: { Authorization: `Bearer ${params.metaToken}` } }
        );
        const mediaData = (await mediaRes.json().catch(() => ({}))) as { data?: Array<Record<string, any>> };
        if (!mediaRes.ok) continue;

        for (const m of mediaData.data || []) {
          const cap = String(m.caption || '').trim();
          const { matched, excluded: ex } = matchMonitorKeywords(cap, keywords, excluded);
          if (ex) continue;
          signals.push({
            sourcePlatform: 'instagram_hashtags',
            sourceMethod: 'hashtag_api',
            externalId: String(m.id || ''),
            authorHandle: `#${tag}`,
            sourceUrl: String(m.permalink || '').startsWith('https://') ? String(m.permalink) : '',
            snippet: cap.slice(0, 600),
            publishedAt: m.timestamp ? new Date(m.timestamp).toISOString() : null,
            matchedKeywords: matched.length ? matched : [`#${tag}`],
          });
        }
      }
      return { platform: 'instagram_hashtags', status: 'ok', signals: dedupeSignals(signals), note: `Searched ${Math.min(3, tags.length)} IG hashtag(s) within 30/7d quota.` };
    }

    // 5. Licensed Web Search Index (Brave / Tavily / SerpAPI)
    if (params.platform === 'social_search_index') {
      const queries = buildCompliantSiteQueries({ keywords, locations: params.locations });
      if (queries.length === 0) return { platform: 'social_search_index', status: 'ok', signals: [], note: 'Add keywords to run compliant site: discovery.' };
      const q = queries[0];

      const braveKey = (env.BRAVE_SEARCH_API_KEY || '').trim();
      const tavilyKey = (env.TAVILY_API_KEY || '').trim();
      const serpKey = (env.SERPAPI_API_KEY || '').trim();
      if (!braveKey && !tavilyKey && !serpKey) {
        return { platform: 'social_search_index', status: 'unconfigured', signals: [], note: 'Add BRAVE_SEARCH_API_KEY, TAVILY_API_KEY, or SERPAPI_API_KEY.' };
      }

      const signals: DiscoveredSignalItem[] = [];
      if (braveKey) {
        const res = await fetchFn(`https://api.search.brave.com/res/v1/web/search?q=${encodeURIComponent(q)}&count=10`, {
          headers: { Accept: 'application/json', 'X-Subscription-Token': braveKey },
        });
        const data = (await res.json().catch(() => ({}))) as { web?: { results?: Array<Record<string, any>> } };
        if (!res.ok) return { platform: 'social_search_index', status: 'error', signals: [], note: `Brave Search HTTP ${res.status}` };
        for (const r of data.web?.results || []) {
          const url = String(r.url || '');
          const snippet = `${r.title || ''} — ${r.description || ''}`.trim();
          const { matched, excluded: ex } = matchMonitorKeywords(snippet, keywords, excluded);
          if (ex || !url.startsWith('https://')) continue;
          signals.push({
            sourcePlatform: 'social_search_index',
            sourceMethod: 'licensed_search',
            externalId: `brave:${url}`,
            authorHandle: new URL(url).hostname,
            sourceUrl: url,
            snippet: snippet.slice(0, 600),
            publishedAt: null,
            matchedKeywords: matched.length ? matched : keywords.slice(0, 1),
          });
        }
      } else if (tavilyKey) {
        const res = await fetchFn('https://api.tavily.com/search', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ api_key: tavilyKey, query: q, max_results: 10 }),
        });
        const data = (await res.json().catch(() => ({}))) as { results?: Array<Record<string, any>> };
        if (!res.ok) return { platform: 'social_search_index', status: 'error', signals: [], note: `Tavily HTTP ${res.status}` };
        for (const r of data.results || []) {
          const url = String(r.url || '');
          if (!url.startsWith('https://')) continue;
          const snippet = `${r.title || ''} — ${r.content || ''}`.trim();
          signals.push({
            sourcePlatform: 'social_search_index',
            sourceMethod: 'licensed_search',
            externalId: `tavily:${url}`,
            authorHandle: new URL(url).hostname,
            sourceUrl: url,
            snippet: snippet.slice(0, 600),
            publishedAt: null,
            matchedKeywords: keywords.slice(0, 1),
          });
        }
      } else {
        const res = await fetchFn(`https://serpapi.com/search.json?engine=google&q=${encodeURIComponent(q)}&num=10&api_key=${encodeURIComponent(serpKey)}`);
        const data = (await res.json().catch(() => ({}))) as { organic_results?: Array<Record<string, any>> };
        if (!res.ok) return { platform: 'social_search_index', status: 'error', signals: [], note: `SerpAPI HTTP ${res.status}` };
        for (const r of data.organic_results || []) {
          const url = String(r.link || '');
          if (!url.startsWith('https://')) continue;
          signals.push({
            sourcePlatform: 'social_search_index',
            sourceMethod: 'licensed_search',
            externalId: `serp:${url}`,
            authorHandle: new URL(url).hostname,
            sourceUrl: url,
            snippet: `${r.title || ''} — ${r.snippet || ''}`.trim().slice(0, 600),
            publishedAt: null,
            matchedKeywords: keywords.slice(0, 1),
          });
        }
      }
      return { platform: 'social_search_index', status: 'ok', signals: dedupeSignals(signals), note: `Fetched ${signals.length} public web index result(s).` };
    }

    // 6. Official YouTube Data API v3
    if (params.platform === 'youtube') {
      const key = (env.YOUTUBE_API_KEY || '').trim();
      if (!key) return { platform: 'youtube', status: 'unconfigured', signals: [], note: 'Add YOUTUBE_API_KEY to search public YouTube videos.' };
      const q = keywords.join(' ') || 'business agency';
      const url = `https://www.googleapis.com/youtube/v3/search?part=snippet&type=video&maxResults=10&q=${encodeURIComponent(q)}&key=${encodeURIComponent(key)}`;
      const res = await fetchFn(url);
      const data = (await res.json().catch(() => ({}))) as { items?: Array<Record<string, any>>; error?: { message?: string } };
      if (!res.ok) return { platform: 'youtube', status: 'error', signals: [], note: data?.error?.message || `YouTube HTTP ${res.status}` };
      const signals: DiscoveredSignalItem[] = [];
      for (const it of data.items || []) {
        const vid = String(it?.id?.videoId || '');
        if (!vid) continue;
        const sn = it.snippet || {};
        const text = `${sn.title || ''} — ${sn.description || ''}`.trim();
        const { matched, excluded: ex } = matchMonitorKeywords(text, keywords, excluded);
        if (ex) continue;
        signals.push({
          sourcePlatform: 'youtube',
          sourceMethod: 'official_api',
          externalId: vid,
          authorHandle: String(sn.channelTitle || ''),
          sourceUrl: `https://www.youtube.com/watch?v=${encodeURIComponent(vid)}`,
          snippet: text.slice(0, 600),
          publishedAt: sn.publishedAt ? new Date(sn.publishedAt).toISOString() : null,
          matchedKeywords: matched.length ? matched : keywords.slice(0, 1),
        });
      }
      return { platform: 'youtube', status: 'ok', signals: dedupeSignals(signals), note: `Fetched ${signals.length} public YouTube signal(s).` };
    }

    // 7. Official Reddit OAuth Data API
    if (params.platform === 'reddit') {
      const cid = (env.REDDIT_CLIENT_ID || '').trim();
      const csec = (env.REDDIT_CLIENT_SECRET || '').trim();
      const ua = (env.REDDIT_USER_AGENT || 'LeadPulseDiscovery/1.0').trim();
      if (!cid || !csec) return { platform: 'reddit', status: 'unconfigured', signals: [], note: 'Add REDDIT_CLIENT_ID and REDDIT_CLIENT_SECRET.' };
      const authRes = await fetchFn('https://www.reddit.com/api/v1/access_token', {
        method: 'POST',
        headers: {
          Authorization: `Basic ${Buffer.from(`${cid}:${csec}`).toString('base64')}`,
          'Content-Type': 'application/x-www-form-urlencoded',
          'User-Agent': ua,
        },
        body: 'grant_type=client_credentials',
      });
      const tok = (await authRes.json().catch(() => ({}))) as { access_token?: string };
      if (!authRes.ok || !tok.access_token) return { platform: 'reddit', status: 'error', signals: [], note: `Reddit OAuth HTTP ${authRes.status}` };
      const q = keywords.join(' OR ') || 'crm software';
      const sRes = await fetchFn(`https://oauth.reddit.com/search?q=${encodeURIComponent(q)}&sort=new&limit=15&type=link`, {
        headers: { Authorization: `Bearer ${tok.access_token}`, 'User-Agent': ua },
      });
      const sData = (await sRes.json().catch(() => ({}))) as { data?: { children?: Array<{ data?: Record<string, any> }> } };
      if (!sRes.ok) return { platform: 'reddit', status: 'error', signals: [], note: `Reddit search HTTP ${sRes.status}` };
      const signals: DiscoveredSignalItem[] = [];
      for (const child of sData.data?.children || []) {
        const d = child?.data;
        if (!d?.id) continue;
        const text = `${d.title || ''} — ${d.selftext || ''}`.trim();
        const { matched, excluded: ex } = matchMonitorKeywords(text, keywords, excluded);
        if (ex) continue;
        signals.push({
          sourcePlatform: 'reddit',
          sourceMethod: 'official_api',
          externalId: String(d.id),
          authorHandle: d.subreddit_name_prefixed ? String(d.subreddit_name_prefixed) : String(d.author || ''),
          sourceUrl: d.permalink ? `https://www.reddit.com${d.permalink}` : '',
          snippet: text.slice(0, 600),
          publishedAt: d.created_utc ? new Date(Number(d.created_utc) * 1000).toISOString() : null,
          matchedKeywords: matched.length ? matched : keywords.slice(0, 1),
        });
      }
      return { platform: 'reddit', status: 'ok', signals: dedupeSignals(signals), note: `Fetched ${signals.length} public Reddit post(s).` };
    }

    // 8. Official X API v2 recent search
    if (params.platform === 'x_api') {
      const bearer = (env.X_BEARER_TOKEN || '').trim();
      if (!bearer) return { platform: 'x_api', status: 'unconfigured', signals: [], note: 'Add X_BEARER_TOKEN for official X API v2 search.' };
      const q = `${keywords.join(' OR ') || 'crm'} -is:retweet lang:en`;
      const res = await fetchFn(`https://api.x.com/2/tweets/search/recent?query=${encodeURIComponent(q)}&max_results=10&tweet.fields=created_at,author_id`, {
        headers: { Authorization: `Bearer ${bearer}` },
      });
      const data = (await res.json().catch(() => ({}))) as { data?: Array<Record<string, any>>; detail?: string };
      if (!res.ok) return { platform: 'x_api', status: 'error', signals: [], note: data?.detail || `X API HTTP ${res.status}` };
      const signals: DiscoveredSignalItem[] = [];
      for (const tw of data.data || []) {
        const text = String(tw.text || '').trim();
        const { matched, excluded: ex } = matchMonitorKeywords(text, keywords, excluded);
        if (ex) continue;
        signals.push({
          sourcePlatform: 'x_api',
          sourceMethod: 'official_api',
          externalId: String(tw.id || ''),
          authorHandle: String(tw.author_id || ''),
          sourceUrl: `https://x.com/i/web/status/${encodeURIComponent(String(tw.id || ''))}`,
          snippet: text.slice(0, 600),
          publishedAt: tw.created_at ? new Date(tw.created_at).toISOString() : null,
          matchedKeywords: matched.length ? matched : keywords.slice(0, 1),
        });
      }
      return { platform: 'x_api', status: 'ok', signals: dedupeSignals(signals), note: `Fetched ${signals.length} public X post(s).` };
    }

    // 9. Official Threads API
    if (params.platform === 'threads') {
      const token = (env.THREADS_ACCESS_TOKEN || '').trim();
      if (!token) return { platform: 'threads', status: 'unconfigured', signals: [], note: 'Add THREADS_ACCESS_TOKEN once Threads API is approved.' };
      const res = await fetchFn(`https://graph.threads.net/v1.0/me/threads?fields=id,text,permalink,timestamp&limit=15`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      const data = (await res.json().catch(() => ({}))) as { data?: Array<Record<string, any>>; error?: { message?: string } };
      if (!res.ok) return { platform: 'threads', status: 'error', signals: [], note: data?.error?.message || `Threads API HTTP ${res.status}` };
      const signals: DiscoveredSignalItem[] = [];
      for (const t of data.data || []) {
        const text = String(t.text || '').trim();
        const { matched, excluded: ex } = matchMonitorKeywords(text, keywords, excluded);
        if (ex || (keywords.length && matched.length === 0)) continue;
        signals.push({
          sourcePlatform: 'threads',
          sourceMethod: 'official_api',
          externalId: String(t.id || ''),
          authorHandle: 'Threads',
          sourceUrl: String(t.permalink || '').startsWith('https://') ? String(t.permalink) : '',
          snippet: text.slice(0, 600),
          publishedAt: t.timestamp ? new Date(t.timestamp).toISOString() : null,
          matchedKeywords: matched,
        });
      }
      return { platform: 'threads', status: 'ok', signals: dedupeSignals(signals), note: `Fetched ${signals.length} authorized Threads post(s).` };
    }

    return { platform: params.platform, status: 'unconfigured', signals: [], note: 'Unknown connector.' };
  } catch (err) {
    return {
      platform: params.platform,
      status: 'error',
      signals: [],
      note: err instanceof Error ? err.message : 'Connector request failed',
    };
  }
}
