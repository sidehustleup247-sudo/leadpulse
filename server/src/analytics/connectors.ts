export type AdConnectorProvider =
  | 'google_ads'
  | 'meta_ads'
  | 'ga4'
  | 'gsc'
  | 'gbp'
  | 'stripe';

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

export interface AnalyticsConnectorAdapter {
  provider: AdConnectorProvider;
  fetchDailyMetrics(params: {
    externalAccountId: string;
    accessToken: string;
    startDate: string;
    endDate: string;
  }): Promise<DailyMetricRow[]>;
}

function makeUnconfiguredAdapter(provider: AdConnectorProvider): AnalyticsConnectorAdapter {
  return {
    provider,
    async fetchDailyMetrics() {
      throw new Error(
        `Connector "${provider}" live ETL credentials are not configured yet. Provide OAuth tokens in the connection settings or configure provider env vars.`
      );
    },
  };
}

const adapters = new Map<AdConnectorProvider, AnalyticsConnectorAdapter>([
  ['google_ads', makeUnconfiguredAdapter('google_ads')],
  ['meta_ads', makeUnconfiguredAdapter('meta_ads')],
  ['ga4', makeUnconfiguredAdapter('ga4')],
  ['gsc', makeUnconfiguredAdapter('gsc')],
  ['gbp', makeUnconfiguredAdapter('gbp')],
  ['stripe', makeUnconfiguredAdapter('stripe')],
]);

export function getAnalyticsConnector(provider: AdConnectorProvider): AnalyticsConnectorAdapter {
  return adapters.get(provider) || makeUnconfiguredAdapter(provider);
}

/**
 * Deterministic test-double hook for verifying ETL connector ingestion without external API keys.
 */
export function setAnalyticsConnectorForTests(
  provider: AdConnectorProvider,
  adapter: AnalyticsConnectorAdapter | null
) {
  adapters.set(provider, adapter ?? makeUnconfiguredAdapter(provider));
}
