export type AdConnectorProvider =
  | 'google_ads'
  | 'meta_ads'
  | 'ga4'
  | 'gsc'
  | 'gbp'
  | 'stripe';

export const AD_CONNECTOR_PROVIDERS: readonly AdConnectorProvider[] = [
  'google_ads',
  'meta_ads',
  'ga4',
  'gsc',
  'gbp',
  'stripe',
] as const;

export interface DailyMetricRow {
  metricDate: string; // YYYY-MM-DD
  source: string;
  campaign: string;
  impressions: number;
  clicks: number;
  spendCents: number;
  leadsCount: number;
  conversionsCount: number;
  revenueCents: number;
}

export interface ConnectorEnvConfig {
  googleAdsDeveloperToken?: string;
  googleAdsLoginCustomerId?: string;
  googleAdsApiVersion?: string;
  googleClientId?: string;
  googleClientSecret?: string;
  metaGraphApiVersion?: string;
  metaAppId?: string;
  metaAppSecret?: string;
  stripeSecretKey?: string;
}

export interface RefreshedTokens {
  accessToken: string;
  refreshToken?: string;
  expiresInSec?: number;
}

export interface FetchDailyMetricsParams {
  externalAccountId: string;
  accessToken: string;
  refreshToken?: string;
  startDate: string; // YYYY-MM-DD
  endDate: string; // YYYY-MM-DD
  env?: ConnectorEnvConfig;
  fetchFn?: typeof fetch;
  sleepFn?: (ms: number) => Promise<void>;
  maxRetries?: number;
  baseDelayMs?: number;
  onTokenRefreshed?: (tokens: RefreshedTokens) => Promise<void> | void;
}

export interface AnalyticsConnectorAdapter {
  provider: AdConnectorProvider;
  fetchDailyMetrics(params: FetchDailyMetricsParams): Promise<DailyMetricRow[]>;
}

export class ConnectorError extends Error {
  readonly provider: AdConnectorProvider;
  readonly code: 'MISSING_CREDENTIALS' | 'UNAUTHORIZED' | 'RATE_LIMITED' | 'API_ERROR' | 'INVALID_CONFIG';
  readonly status?: number;

  constructor(
    provider: AdConnectorProvider,
    code: ConnectorError['code'],
    message: string,
    status?: number
  ) {
    super(message);
    this.name = 'ConnectorError';
    this.provider = provider;
    this.code = code;
    this.status = status;
  }
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const RETRYABLE_STATUSES = new Set([429, 500, 502, 503, 504]);
const MAX_PAGES = 50;

function readEnvFallback(provided?: ConnectorEnvConfig): Required<ConnectorEnvConfig> {
  return {
    googleAdsDeveloperToken: provided?.googleAdsDeveloperToken ?? process.env.GOOGLE_ADS_DEVELOPER_TOKEN ?? '',
    googleAdsLoginCustomerId: provided?.googleAdsLoginCustomerId ?? process.env.GOOGLE_ADS_LOGIN_CUSTOMER_ID ?? '',
    googleAdsApiVersion: provided?.googleAdsApiVersion || process.env.GOOGLE_ADS_API_VERSION || 'v18',
    googleClientId: provided?.googleClientId ?? process.env.GOOGLE_CLIENT_ID ?? '',
    googleClientSecret: provided?.googleClientSecret ?? process.env.GOOGLE_CLIENT_SECRET ?? '',
    metaGraphApiVersion: provided?.metaGraphApiVersion || process.env.META_GRAPH_API_VERSION || 'v21.0',
    metaAppId: provided?.metaAppId ?? process.env.META_APP_ID ?? '',
    metaAppSecret: provided?.metaAppSecret ?? process.env.META_APP_SECRET ?? '',
    stripeSecretKey: provided?.stripeSecretKey ?? process.env.STRIPE_SECRET_KEY ?? '',
  };
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function sanitizeErrorSnippet(text: string): string {
  const cleaned = String(text || '')
    .replace(/\s+/g, ' ')
    .replace(/(bearer\s+|access_token=|refresh_token=|sk_live_|sk_test_)[A-Za-z0-9._-]+/gi, '$1[redacted]')
    .trim();
  return cleaned.length > 260 ? `${cleaned.slice(0, 260)}...` : cleaned;
}

function assertDateRange(provider: AdConnectorProvider, startDate: string, endDate: string) {
  if (!DATE_RE.test(startDate) || !DATE_RE.test(endDate)) {
    throw new ConnectorError(
      provider,
      'INVALID_CONFIG',
      `Connector "${provider}" received invalid date range (${startDate} to ${endDate}). Expected YYYY-MM-DD.`
    );
  }
  if (startDate > endDate) {
    throw new ConnectorError(
      provider,
      'INVALID_CONFIG',
      `Connector "${provider}" startDate (${startDate}) must be on or before endDate (${endDate}).`
    );
  }
}

function parseRetryAfterMs(headerVal: string | null, fallbackMs: number): number {
  if (!headerVal) return fallbackMs;
  const seconds = Number(headerVal);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.min(30_000, Math.round(seconds * 1000));
  }
  const dateMs = Date.parse(headerVal);
  if (!Number.isNaN(dateMs)) {
    return Math.min(30_000, Math.max(0, dateMs - Date.now()));
  }
  return fallbackMs;
}

export async function fetchWithBackoff(
  provider: AdConnectorProvider,
  url: string,
  init: RequestInit,
  opts: {
    fetchFn?: typeof fetch;
    sleepFn?: (ms: number) => Promise<void>;
    maxRetries?: number;
    baseDelayMs?: number;
  } = {}
): Promise<Response> {
  const fetchFn = opts.fetchFn ?? globalThis.fetch;
  const sleepFn = opts.sleepFn ?? defaultSleep;
  const maxRetries = opts.maxRetries ?? 3;
  const baseDelayMs = opts.baseDelayMs ?? 250;

  let lastErr: unknown = null;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      const res = await fetchFn(url, init);
      if (res.status === 401) {
        const body = sanitizeErrorSnippet(await res.text().catch(() => ''));
        throw new ConnectorError(
          provider,
          'UNAUTHORIZED',
          `Connector "${provider}" authorization failed (HTTP 401)${body ? `: ${body}` : '.'}`,
          401
        );
      }
      if (RETRYABLE_STATUSES.has(res.status)) {
        const body = sanitizeErrorSnippet(await res.text().catch(() => ''));
        if (attempt < maxRetries) {
          const delay = parseRetryAfterMs(
            res.headers?.get?.('retry-after') ?? null,
            Math.min(15_000, baseDelayMs * Math.pow(2, attempt))
          );
          await sleepFn(delay);
          continue;
        }
        throw new ConnectorError(
          provider,
          res.status === 429 ? 'RATE_LIMITED' : 'API_ERROR',
          `Connector "${provider}" failed after ${maxRetries + 1} attempts (HTTP ${res.status})${body ? `: ${body}` : '.'}`,
          res.status
        );
      }
      if (!res.ok) {
        const body = sanitizeErrorSnippet(await res.text().catch(() => ''));
        throw new ConnectorError(
          provider,
          'API_ERROR',
          `Connector "${provider}" request failed (HTTP ${res.status})${body ? `: ${body}` : '.'}`,
          res.status
        );
      }
      return res;
    } catch (err) {
      if (err instanceof ConnectorError) throw err;
      lastErr = err;
      if (attempt < maxRetries) {
        const delay = Math.min(15_000, baseDelayMs * Math.pow(2, attempt));
        await sleepFn(delay);
        continue;
      }
    }
  }
  const msg = sanitizeErrorSnippet(lastErr instanceof Error ? lastErr.message : String(lastErr || 'Network failure'));
  throw new ConnectorError(provider, 'API_ERROR', `Connector "${provider}" network error after ${maxRetries + 1} attempts: ${msg}`);
}

export async function refreshConnectorAccessToken(params: {
  provider: AdConnectorProvider;
  refreshToken: string;
  env?: ConnectorEnvConfig;
  fetchFn?: typeof fetch;
  sleepFn?: (ms: number) => Promise<void>;
}): Promise<RefreshedTokens> {
  const { provider, refreshToken } = params;
  const env = readEnvFallback(params.env);
  if (!refreshToken) {
    throw new ConnectorError(
      provider,
      'MISSING_CREDENTIALS',
      `Connector "${provider}" has no refresh token stored to renew its expired access token.`
    );
  }

  if (provider === 'google_ads' || provider === 'ga4' || provider === 'gsc' || provider === 'gbp') {
    if (!env.googleClientId || !env.googleClientSecret) {
      throw new ConnectorError(
        provider,
        'MISSING_CREDENTIALS',
        `Cannot refresh "${provider}" OAuth token: GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET are not configured.`
      );
    }
    const form = new URLSearchParams({
      grant_type: 'refresh_token',
      refresh_token: refreshToken,
      client_id: env.googleClientId,
      client_secret: env.googleClientSecret,
    });
    const res = await fetchWithBackoff(
      provider,
      'https://oauth2.googleapis.com/token',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: form.toString(),
      },
      { fetchFn: params.fetchFn, sleepFn: params.sleepFn, maxRetries: 2, baseDelayMs: 150 }
    );
    const data = (await res.json()) as { access_token?: string; refresh_token?: string; expires_in?: number };
    if (!data.access_token) {
      throw new ConnectorError(provider, 'UNAUTHORIZED', `Google OAuth refresh for "${provider}" did not return an access_token.`);
    }
    return {
      accessToken: data.access_token,
      ...(data.refresh_token ? { refreshToken: data.refresh_token } : {}),
      ...(typeof data.expires_in === 'number' ? { expiresInSec: data.expires_in } : {}),
    };
  }

  if (provider === 'meta_ads') {
    if (!env.metaAppId || !env.metaAppSecret) {
      throw new ConnectorError(
        provider,
        'MISSING_CREDENTIALS',
        'Cannot refresh "meta_ads" token: META_APP_ID and META_APP_SECRET are not configured.'
      );
    }
    const qs = new URLSearchParams({
      grant_type: 'fb_exchange_token',
      client_id: env.metaAppId,
      client_secret: env.metaAppSecret,
      fb_exchange_token: refreshToken,
    });
    const url = `https://graph.facebook.com/${encodeURIComponent(env.metaGraphApiVersion)}/oauth/access_token?${qs.toString()}`;
    const res = await fetchWithBackoff(provider, url, { method: 'GET' }, { fetchFn: params.fetchFn, sleepFn: params.sleepFn, maxRetries: 2, baseDelayMs: 150 });
    const data = (await res.json()) as { access_token?: string; expires_in?: number };
    if (!data.access_token) {
      throw new ConnectorError(provider, 'UNAUTHORIZED', 'Meta OAuth exchange did not return an access_token.');
    }
    return {
      accessToken: data.access_token,
      refreshToken: data.access_token,
      ...(typeof data.expires_in === 'number' ? { expiresInSec: data.expires_in } : {}),
    };
  }

  throw new ConnectorError(
    provider,
    'MISSING_CREDENTIALS',
    `Connector "${provider}" uses static API keys and does not support OAuth token refresh.`
  );
}

/**
 * Wraps a provider fetch so:
 * 1) If accessToken is empty but refreshToken is stored, proactively refresh first.
 * 2) If a request returns HTTP 401 and refreshToken is available, refresh once, persist via callback, and retry.
 */
async function withOAuthRefresh(
  params: FetchDailyMetricsParams,
  provider: AdConnectorProvider,
  fn: (accessToken: string) => Promise<DailyMetricRow[]>
): Promise<DailyMetricRow[]> {
  let token = (params.accessToken || '').trim();
  let refreshedOnce = false;

  const tryRefresh = async () => {
    const renewed = await refreshConnectorAccessToken({
      provider,
      refreshToken: (params.refreshToken || '').trim(),
      env: params.env,
      fetchFn: params.fetchFn,
      sleepFn: params.sleepFn,
    });
    token = renewed.accessToken;
    refreshedOnce = true;
    await params.onTokenRefreshed?.(renewed);
  };

  if (!token) {
    if (params.refreshToken && provider !== 'stripe') {
      await tryRefresh();
    } else {
      throw new ConnectorError(
        provider,
        'MISSING_CREDENTIALS',
        `Connector "${provider}" credentials are missing. Save an OAuth access token (or refresh token) in Analytics > Ad & Analytics ETL Connectors.`
      );
    }
  }

  try {
    return await fn(token);
  } catch (err) {
    if (
      err instanceof ConnectorError &&
      err.code === 'UNAUTHORIZED' &&
      !refreshedOnce &&
      params.refreshToken &&
      provider !== 'stripe'
    ) {
      await tryRefresh();
      return await fn(token);
    }
    throw err;
  }
}

/**
 * Sums duplicate rows sharing (source, metricDate, campaign) so paginated API batches
 * upsert idempotently into daily_metrics without overwriting or colliding.
 */
export function aggregateDailyMetricRows(rows: DailyMetricRow[]): DailyMetricRow[] {
  const map = new Map<string, DailyMetricRow>();
  for (const r of rows) {
    const campaign = (r.campaign || 'all').trim().slice(0, 160) || 'all';
    const source = (r.source || '').trim();
    const metricDate = r.metricDate.slice(0, 10);
    const key = `${source}\u0000${metricDate}\u0000${campaign}`;
    const existing = map.get(key);
    if (!existing) {
      map.set(key, {
        metricDate,
        source,
        campaign,
        impressions: Math.max(0, Math.round(r.impressions || 0)),
        clicks: Math.max(0, Math.round(r.clicks || 0)),
        spendCents: Math.round(r.spendCents || 0),
        leadsCount: Math.max(0, Math.round(r.leadsCount || 0)),
        conversionsCount: Math.max(0, Math.round(r.conversionsCount || 0)),
        revenueCents: Math.round(r.revenueCents || 0),
      });
    } else {
      existing.impressions += Math.max(0, Math.round(r.impressions || 0));
      existing.clicks += Math.max(0, Math.round(r.clicks || 0));
      existing.spendCents += Math.round(r.spendCents || 0);
      existing.leadsCount += Math.max(0, Math.round(r.leadsCount || 0));
      existing.conversionsCount += Math.max(0, Math.round(r.conversionsCount || 0));
      existing.revenueCents += Math.round(r.revenueCents || 0);
    }
  }
  return [...map.values()].sort((a, b) =>
    a.metricDate === b.metricDate ? a.campaign.localeCompare(b.campaign) : a.metricDate.localeCompare(b.metricDate)
  );
}

/**
 * Shared idempotent sync runner used by routes and unit-tested with an in-memory store.
 */
export async function syncConnectorMetricsWithStore(params: {
  workspaceId: string;
  provider: AdConnectorProvider;
  externalAccountId: string;
  accessToken: string;
  refreshToken?: string;
  startDate: string;
  endDate: string;
  env?: ConnectorEnvConfig;
  fetchFn?: typeof fetch;
  sleepFn?: (ms: number) => Promise<void>;
  onTokenRefreshed?: (tokens: RefreshedTokens) => Promise<void> | void;
  upsertMetric: (row: DailyMetricRow & { workspaceId: string }) => Promise<void> | void;
}): Promise<{ syncedRows: number; rows: DailyMetricRow[] }> {
  const adapter = getAnalyticsConnector(params.provider);
  const rawRows = await adapter.fetchDailyMetrics({
    externalAccountId: params.externalAccountId,
    accessToken: params.accessToken,
    refreshToken: params.refreshToken,
    startDate: params.startDate,
    endDate: params.endDate,
    env: params.env,
    fetchFn: params.fetchFn,
    sleepFn: params.sleepFn,
    onTokenRefreshed: params.onTokenRefreshed,
  });
  const rows = aggregateDailyMetricRows(
    rawRows.map((r) => ({ ...r, source: r.source || params.provider }))
  );
  for (const r of rows) {
    await params.upsertMetric({ workspaceId: params.workspaceId, ...r });
  }
  return { syncedRows: rows.length, rows };
}

// ==========================================
// 1. GOOGLE ADS REST searchStream
// ==========================================
const googleAdsAdapter: AnalyticsConnectorAdapter = {
  provider: 'google_ads',
  async fetchDailyMetrics(params) {
    assertDateRange('google_ads', params.startDate, params.endDate);
    const env = readEnvFallback(params.env);
    const customerId = params.externalAccountId.replace(/[^0-9]/g, '');
    if (!customerId) {
      throw new ConnectorError('google_ads', 'INVALID_CONFIG', 'Google Ads externalAccountId must contain your numeric Customer ID (e.g. 123-456-7890).');
    }
    if (!env.googleAdsDeveloperToken) {
      throw new ConnectorError(
        'google_ads',
        'MISSING_CREDENTIALS',
        'GOOGLE_ADS_DEVELOPER_TOKEN is not configured on the server. Add it to env vars before syncing Google Ads.'
      );
    }

    return withOAuthRefresh(params, 'google_ads', async (accessToken) => {
      const headers: Record<string, string> = {
        Authorization: `Bearer ${accessToken}`,
        'developer-token': env.googleAdsDeveloperToken,
        'Content-Type': 'application/json',
      };
      const loginCid = env.googleAdsLoginCustomerId.replace(/[^0-9]/g, '');
      if (loginCid) headers['login-customer-id'] = loginCid;

      const query =
        `SELECT segments.date, campaign.name, metrics.impressions, metrics.clicks, ` +
        `metrics.cost_micros, metrics.conversions, metrics.conversions_value ` +
        `FROM campaign WHERE segments.date BETWEEN '${params.startDate}' AND '${params.endDate}'`;

      const url = `https://googleads.googleapis.com/${encodeURIComponent(env.googleAdsApiVersion)}/customers/${customerId}/googleAds:searchStream`;
      const res = await fetchWithBackoff(
        'google_ads',
        url,
        { method: 'POST', headers, body: JSON.stringify({ query }) },
        params
      );
      const payload = (await res.json()) as
        | Array<{ results?: Array<Record<string, any>> }>
        | { results?: Array<Record<string, any>> };

      const batches = Array.isArray(payload) ? payload : [payload];
      const rows: DailyMetricRow[] = [];
      for (const batch of batches) {
        for (const item of batch?.results || []) {
          const metricDate = String(item?.segments?.date || '');
          if (!DATE_RE.test(metricDate)) continue;
          const campaign = String(item?.campaign?.name || 'all');
          const m = item?.metrics || {};
          const conversions = Number(m.conversions ?? 0);
          const convVal = Number(m.conversionsValue ?? m.conversions_value ?? 0);
          const costMicros = Number(m.costMicros ?? m.cost_micros ?? 0);
          rows.push({
            metricDate,
            source: 'google_ads',
            campaign,
            impressions: Number(m.impressions ?? 0),
            clicks: Number(m.clicks ?? 0),
            spendCents: Math.round(costMicros / 10_000),
            leadsCount: Math.round(conversions),
            conversionsCount: Math.round(conversions),
            revenueCents: Math.round(convVal * 100),
          });
        }
      }
      return aggregateDailyMetricRows(rows);
    });
  },
};

// ==========================================
// 2. META GRAPH INSIGHTS API
// ==========================================
const META_LEAD_ACTIONS = new Set([
  'lead',
  'onsite_conversion.lead_grouped',
  'offsite_conversion.fb_pixel_lead',
]);
const META_PURCHASE_ACTIONS = new Set([
  'purchase',
  'omni_purchase',
  'offsite_conversion.fb_pixel_purchase',
]);

function sumMetaActions(list: Array<{ action_type?: string; value?: string | number }> | undefined, types: Set<string>): number {
  if (!Array.isArray(list)) return 0;
  let total = 0;
  for (const a of list) {
    if (a?.action_type && types.has(a.action_type)) {
      total += Number(a.value ?? 0);
    }
  }
  return total;
}

const metaAdsAdapter: AnalyticsConnectorAdapter = {
  provider: 'meta_ads',
  async fetchDailyMetrics(params) {
    assertDateRange('meta_ads', params.startDate, params.endDate);
    const env = readEnvFallback(params.env);
    const rawId = params.externalAccountId.trim();
    if (!rawId) {
      throw new ConnectorError('meta_ads', 'INVALID_CONFIG', 'Meta Ads externalAccountId is required (e.g. act_123456789).');
    }
    const accountId = /^act_/i.test(rawId) ? rawId : `act_${rawId}`;

    return withOAuthRefresh(params, 'meta_ads', async (accessToken) => {
      const qs = new URLSearchParams({
        level: 'campaign',
        time_increment: '1',
        time_range: JSON.stringify({ since: params.startDate, until: params.endDate }),
        fields: 'date_start,campaign_name,impressions,clicks,spend,actions,action_values',
        limit: '500',
      });
      let nextUrl: string | null = `https://graph.facebook.com/${encodeURIComponent(env.metaGraphApiVersion)}/${encodeURIComponent(accountId)}/insights?${qs.toString()}`;
      const rows: DailyMetricRow[] = [];

      for (let page = 0; nextUrl && page < MAX_PAGES; page++) {
        const res = await fetchWithBackoff(
          'meta_ads',
          nextUrl,
          { method: 'GET', headers: { Authorization: `Bearer ${accessToken}` } },
          params
        );
        const body = (await res.json()) as {
          data?: Array<Record<string, any>>;
          paging?: { next?: string };
        };
        for (const d of body?.data || []) {
          const metricDate = String(d?.date_start || '');
          if (!DATE_RE.test(metricDate)) continue;
          const leads = sumMetaActions(d?.actions, META_LEAD_ACTIONS);
          const purchases = sumMetaActions(d?.actions, META_PURCHASE_ACTIONS);
          const revenueDollars = sumMetaActions(d?.action_values, META_PURCHASE_ACTIONS);
          rows.push({
            metricDate,
            source: 'meta_ads',
            campaign: String(d?.campaign_name || 'all'),
            impressions: Number(d?.impressions ?? 0),
            clicks: Number(d?.clicks ?? 0),
            spendCents: Math.round(Number(d?.spend ?? 0) * 100),
            leadsCount: Math.round(leads),
            conversionsCount: Math.round(purchases || leads),
            revenueCents: Math.round(revenueDollars * 100),
          });
        }
        nextUrl = body?.paging?.next || null;
      }
      return aggregateDailyMetricRows(rows);
    });
  },
};

// ==========================================
// 3. GOOGLE ANALYTICS DATA API v1 (GA4)
// ==========================================
function formatGa4Date(raw: string): string {
  if (/^\d{8}$/.test(raw)) return `${raw.slice(0, 4)}-${raw.slice(4, 6)}-${raw.slice(6, 8)}`;
  return raw;
}

const ga4Adapter: AnalyticsConnectorAdapter = {
  provider: 'ga4',
  async fetchDailyMetrics(params) {
    assertDateRange('ga4', params.startDate, params.endDate);
    const propertyId = params.externalAccountId.trim().replace(/^properties\//i, '');
    if (!/^\d+$/.test(propertyId)) {
      throw new ConnectorError('ga4', 'INVALID_CONFIG', 'GA4 externalAccountId must be your numeric Property ID (e.g. 123456789).');
    }

    return withOAuthRefresh(params, 'ga4', async (accessToken) => {
      const url = `https://analyticsdata.googleapis.com/v1beta/properties/${propertyId}:runReport`;
      const limit = 10_000;
      let offset = 0;
      const rows: DailyMetricRow[] = [];

      for (let page = 0; page < MAX_PAGES; page++) {
        const res = await fetchWithBackoff(
          'ga4',
          url,
          {
            method: 'POST',
            headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({
              dateRanges: [{ startDate: params.startDate, endDate: params.endDate }],
              dimensions: [{ name: 'date' }, { name: 'sessionCampaignName' }],
              metrics: [
                { name: 'screenPageViews' },
                { name: 'sessions' },
                { name: 'conversions' },
                { name: 'totalRevenue' },
              ],
              limit,
              offset,
            }),
          },
          params
        );
        const body = (await res.json()) as {
          rowCount?: number;
          rows?: Array<{
            dimensionValues?: Array<{ value?: string }>;
            metricValues?: Array<{ value?: string }>;
          }>;
        };
        const batch = body?.rows || [];
        for (const r of batch) {
          const metricDate = formatGa4Date(String(r.dimensionValues?.[0]?.value || ''));
          if (!DATE_RE.test(metricDate)) continue;
          const campaign = String(r.dimensionValues?.[1]?.value || 'all');
          const mv = r.metricValues || [];
          const conversions = Number(mv[2]?.value ?? 0);
          rows.push({
            metricDate,
            source: 'ga4',
            campaign: campaign === '(not set)' ? 'all' : campaign,
            impressions: Number(mv[0]?.value ?? 0),
            clicks: Number(mv[1]?.value ?? 0),
            spendCents: 0,
            leadsCount: Math.round(conversions),
            conversionsCount: Math.round(conversions),
            revenueCents: Math.round(Number(mv[3]?.value ?? 0) * 100),
          });
        }
        offset += batch.length;
        const total = Number(body?.rowCount ?? batch.length);
        if (batch.length === 0 || offset >= total) break;
      }
      return aggregateDailyMetricRows(rows);
    });
  },
};

// ==========================================
// 4. GOOGLE SEARCH CONSOLE searchAnalytics.query
// ==========================================
const gscAdapter: AnalyticsConnectorAdapter = {
  provider: 'gsc',
  async fetchDailyMetrics(params) {
    assertDateRange('gsc', params.startDate, params.endDate);
    const siteUrl = params.externalAccountId.trim();
    if (!siteUrl) {
      throw new ConnectorError('gsc', 'INVALID_CONFIG', 'Search Console externalAccountId is required (e.g. https://example.com/ or sc-domain:example.com).');
    }

    return withOAuthRefresh(params, 'gsc', async (accessToken) => {
      const url = `https://www.googleapis.com/webmasters/v3/sites/${encodeURIComponent(siteUrl)}/searchAnalytics/query`;
      const rowLimit = 25_000;
      let startRow = 0;
      const rows: DailyMetricRow[] = [];

      for (let page = 0; page < MAX_PAGES; page++) {
        const res = await fetchWithBackoff(
          'gsc',
          url,
          {
            method: 'POST',
            headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({
              startDate: params.startDate,
              endDate: params.endDate,
              dimensions: ['date', 'query'],
              rowLimit,
              startRow,
            }),
          },
          params
        );
        const body = (await res.json()) as {
          rows?: Array<{ keys?: string[]; clicks?: number; impressions?: number }>;
        };
        const batch = body?.rows || [];
        for (const r of batch) {
          const metricDate = String(r.keys?.[0] || '');
          if (!DATE_RE.test(metricDate)) continue;
          const query = String(r.keys?.[1] || 'organic').slice(0, 160);
          rows.push({
            metricDate,
            source: 'gsc',
            campaign: query || 'organic',
            impressions: Number(r.impressions ?? 0),
            clicks: Number(r.clicks ?? 0),
            spendCents: 0,
            leadsCount: 0,
            conversionsCount: 0,
            revenueCents: 0,
          });
        }
        if (batch.length < rowLimit) break;
        startRow += batch.length;
      }
      return aggregateDailyMetricRows(rows);
    });
  },
};

// ==========================================
// 5. GOOGLE BUSINESS PROFILE PERFORMANCE API
// ==========================================
const GBP_DAILY_METRICS = [
  'BUSINESS_IMPRESSIONS_DESKTOP_MAPS',
  'BUSINESS_IMPRESSIONS_MOBILE_MAPS',
  'BUSINESS_IMPRESSIONS_DESKTOP_SEARCH',
  'BUSINESS_IMPRESSIONS_MOBILE_SEARCH',
  'WEBSITE_CLICKS',
  'CALL_CLICKS',
  'BUSINESS_CONVERSATIONS',
];

const GBP_IMPRESSION_SET = new Set([
  'BUSINESS_IMPRESSIONS_DESKTOP_MAPS',
  'BUSINESS_IMPRESSIONS_MOBILE_MAPS',
  'BUSINESS_IMPRESSIONS_DESKTOP_SEARCH',
  'BUSINESS_IMPRESSIONS_MOBILE_SEARCH',
]);

function splitIsoDate(dateStr: string): { year: number; month: number; day: number } {
  const [y, m, d] = dateStr.split('-').map(Number);
  return { year: y, month: m, day: d };
}

function formatGbpDate(d?: { year?: number; month?: number; day?: number }): string {
  if (!d?.year || !d?.month || !d?.day) return '';
  return `${String(d.year).padStart(4, '0')}-${String(d.month).padStart(2, '0')}-${String(d.day).padStart(2, '0')}`;
}

const gbpAdapter: AnalyticsConnectorAdapter = {
  provider: 'gbp',
  async fetchDailyMetrics(params) {
    assertDateRange('gbp', params.startDate, params.endDate);
    const rawId = params.externalAccountId.trim().replace(/^\/+/, '');
    if (!rawId) {
      throw new ConnectorError('gbp', 'INVALID_CONFIG', 'Google Business Profile externalAccountId (location ID, e.g. locations/123456) is required.');
    }
    const locationPath = rawId.startsWith('locations/') ? rawId : `locations/${rawId}`;

    return withOAuthRefresh(params, 'gbp', async (accessToken) => {
      const start = splitIsoDate(params.startDate);
      const end = splitIsoDate(params.endDate);
      const qs = new URLSearchParams();
      for (const m of GBP_DAILY_METRICS) qs.append('dailyMetrics', m);
      qs.set('dailyRange.startDate.year', String(start.year));
      qs.set('dailyRange.startDate.month', String(start.month));
      qs.set('dailyRange.startDate.day', String(start.day));
      qs.set('dailyRange.endDate.year', String(end.year));
      qs.set('dailyRange.endDate.month', String(end.month));
      qs.set('dailyRange.endDate.day', String(end.day));

      const url = `https://businessprofileperformance.googleapis.com/v1/${locationPath}:fetchMultiDailyMetricsTimeSeries?${qs.toString()}`;
      const res = await fetchWithBackoff(
        'gbp',
        url,
        { method: 'GET', headers: { Authorization: `Bearer ${accessToken}` } },
        params
      );
      const body = (await res.json()) as {
        multiDailyMetricTimeSeries?: Array<{
          dailyMetricTimeSeries?: Array<{
            dailyMetric?: string;
            timeSeries?: {
              datedValues?: Array<{ date?: { year?: number; month?: number; day?: number }; value?: string | number }>;
            };
          }>;
        }>;
      };

      const rows: DailyMetricRow[] = [];
      for (const group of body?.multiDailyMetricTimeSeries || []) {
        for (const series of group?.dailyMetricTimeSeries || []) {
          const metricName = String(series?.dailyMetric || '');
          for (const dv of series?.timeSeries?.datedValues || []) {
            const metricDate = formatGbpDate(dv.date);
            if (!DATE_RE.test(metricDate)) continue;
            const val = Number(dv.value ?? 0);
            if (!val) continue;
            rows.push({
              metricDate,
              source: 'gbp',
              campaign: 'gbp_profile',
              impressions: GBP_IMPRESSION_SET.has(metricName) ? val : 0,
              clicks: metricName === 'WEBSITE_CLICKS' || metricName === 'CALL_CLICKS' ? val : 0,
              spendCents: 0,
              leadsCount: metricName === 'CALL_CLICKS' || metricName === 'BUSINESS_CONVERSATIONS' ? val : 0,
              conversionsCount: metricName === 'CALL_CLICKS' || metricName === 'BUSINESS_CONVERSATIONS' ? val : 0,
              revenueCents: 0,
            });
          }
        }
      }
      return aggregateDailyMetricRows(rows);
    });
  },
};

// ==========================================
// 6. STRIPE DAILY REVENUE ROLLUP (Charges + Uncharged Paid Invoices - Refunds)
// ==========================================
async function fetchStripePaginated<T extends { id: string }>(
  path: string,
  baseParams: Record<string, string>,
  headers: Record<string, string>,
  opts: FetchDailyMetricsParams
): Promise<T[]> {
  const items: T[] = [];
  let startingAfter: string | null = null;
  for (let page = 0; page < MAX_PAGES; page++) {
    const qs = new URLSearchParams({ ...baseParams, limit: '100' });
    if (startingAfter) qs.set('starting_after', startingAfter);
    const res = await fetchWithBackoff('stripe', `https://api.stripe.com${path}?${qs.toString()}`, { method: 'GET', headers }, opts);
    const body = (await res.json()) as { data?: T[]; has_more?: boolean };
    const batch = body?.data || [];
    items.push(...batch);
    if (!body?.has_more || batch.length === 0) break;
    startingAfter = batch[batch.length - 1].id;
  }
  return items;
}

const stripeAdapter: AnalyticsConnectorAdapter = {
  provider: 'stripe',
  async fetchDailyMetrics(params) {
    assertDateRange('stripe', params.startDate, params.endDate);
    const env = readEnvFallback(params.env);
    const apiKey = (params.accessToken || env.stripeSecretKey || '').trim();
    if (!apiKey) {
      throw new ConnectorError(
        'stripe',
        'MISSING_CREDENTIALS',
        'Stripe secret key / OAuth token is not configured. Save a token on the connection or set STRIPE_SECRET_KEY.'
      );
    }

    const headers: Record<string, string> = { Authorization: `Bearer ${apiKey}` };
    const extId = params.externalAccountId.trim();
    if (extId.startsWith('acct_')) {
      headers['Stripe-Account'] = extId;
    }

    const gteTs = String(Math.floor(Date.parse(`${params.startDate}T00:00:00Z`) / 1000));
    const lteTs = String(Math.floor(Date.parse(`${params.endDate}T23:59:59Z`) / 1000));
    const rangeParams = { 'created[gte]': gteTs, 'created[lte]': lteTs };

    const [charges, refunds, invoices] = await Promise.all([
      fetchStripePaginated<any>('/v1/charges', rangeParams, headers, params),
      fetchStripePaginated<any>('/v1/refunds', rangeParams, headers, params),
      fetchStripePaginated<any>('/v1/invoices', { ...rangeParams, status: 'paid' }, headers, params),
    ]);

    const rows: DailyMetricRow[] = [];
    const chargeCampaignMap = new Map<string, string>();
    for (const ch of charges) {
      if (ch.status !== 'succeeded' || !ch.paid) continue;
      const metricDate = new Date(Number(ch.created) * 1000).toISOString().slice(0, 10);
      const campaign = String(ch.metadata?.campaign || ch.metadata?.utm_campaign || 'stripe_direct');
      chargeCampaignMap.set(ch.id, campaign);
      rows.push({
        metricDate,
        source: 'stripe',
        campaign,
        impressions: 0,
        clicks: 0,
        spendCents: 0,
        leadsCount: 0,
        conversionsCount: 1,
        revenueCents: Number(ch.amount ?? 0),
      });
    }

    // Include paid invoices with no backing charge object (out-of-band / bank wire) to avoid double counting.
    for (const inv of invoices) {
      if (inv.charge || inv.status !== 'paid') continue;
      const amountPaid = Number(inv.amount_paid ?? 0);
      if (!amountPaid) continue;
      const ts = Number(inv.status_transitions?.paid_at || inv.created);
      const metricDate = new Date(ts * 1000).toISOString().slice(0, 10);
      const campaign = String(inv.metadata?.campaign || inv.metadata?.utm_campaign || 'stripe_direct');
      rows.push({
        metricDate,
        source: 'stripe',
        campaign,
        impressions: 0,
        clicks: 0,
        spendCents: 0,
        leadsCount: 0,
        conversionsCount: 1,
        revenueCents: amountPaid,
      });
    }

    // Subtract refunds from the day the refund was created (net daily revenue).
    for (const rf of refunds) {
      if (rf.status && rf.status !== 'succeeded' && rf.status !== 'pending') continue;
      const metricDate = new Date(Number(rf.created) * 1000).toISOString().slice(0, 10);
      const linkedCampaign = typeof rf.charge === 'string' ? chargeCampaignMap.get(rf.charge) : undefined;
      const campaign = String(rf.metadata?.campaign || rf.metadata?.utm_campaign || linkedCampaign || 'stripe_direct');
      rows.push({
        metricDate,
        source: 'stripe',
        campaign,
        impressions: 0,
        clicks: 0,
        spendCents: 0,
        leadsCount: 0,
        conversionsCount: 0,
        revenueCents: -Math.abs(Number(rf.amount ?? 0)),
      });
    }

    return aggregateDailyMetricRows(rows);
  },
};

function makeRealAdapter(provider: AdConnectorProvider): AnalyticsConnectorAdapter {
  switch (provider) {
    case 'google_ads':
      return googleAdsAdapter;
    case 'meta_ads':
      return metaAdsAdapter;
    case 'ga4':
      return ga4Adapter;
    case 'gsc':
      return gscAdapter;
    case 'gbp':
      return gbpAdapter;
    case 'stripe':
      return stripeAdapter;
  }
}

const adapters = new Map<AdConnectorProvider, AnalyticsConnectorAdapter>(
  AD_CONNECTOR_PROVIDERS.map((p) => [p, makeRealAdapter(p)])
);

export function getAnalyticsConnector(provider: AdConnectorProvider): AnalyticsConnectorAdapter {
  return adapters.get(provider) || makeRealAdapter(provider);
}

/**
 * Deterministic test-double hook for verifying ETL connector ingestion without external API keys.
 * Pass null to restore the real HTTP adapter.
 */
export function setAnalyticsConnectorForTests(
  provider: AdConnectorProvider,
  adapter: AnalyticsConnectorAdapter | null
) {
  adapters.set(provider, adapter ?? makeRealAdapter(provider));
}
