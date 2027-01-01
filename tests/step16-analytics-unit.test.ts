import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  attributeRevenue,
  computeCampaignKpis,
  computeDeltaPercent,
  type AttributionModel,
} from '../server/src/analytics/attribution.js';
import {
  ConnectorError,
  getAnalyticsConnector,
  setAnalyticsConnectorForTests,
  syncConnectorMetricsWithStore,
  type DailyMetricRow,
} from '../server/src/analytics/connectors.js';

function jsonRes(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...headers },
  });
}

const ALL_MODELS: AttributionModel[] = [
  'first_touch',
  'last_touch',
  'linear',
  'time_decay',
  'position_based',
];

test('Step 16 Unit: all 5 attribution models reconcile EXACTLY to 100% of revenue', () => {
  const touches = [
    { source: 'google_ads', campaign: 'c1', occurredAt: new Date('2026-12-01T00:00:00Z') },
    { source: 'meta_ads', campaign: 'c2', occurredAt: new Date('2026-12-05T00:00:00Z') },
    { source: 'email', campaign: 'c3', occurredAt: new Date('2026-12-08T00:00:00Z') },
    { source: 'google_ads', campaign: 'c4', occurredAt: new Date('2026-12-10T00:00:00Z') },
  ];
  const totals = [10000, 10001, 33333, 99999, 1];

  for (const model of ALL_MODELS) {
    for (const total of totals) {
      const alloc = attributeRevenue({
        model,
        touchpoints: touches,
        revenueCents: total,
        conversionAt: new Date('2026-12-10T12:00:00Z'),
      });
      const sum = alloc.reduce((acc, row) => acc + row.revenueCents, 0);
      assert.equal(sum, total, `Model ${model} failed 100% reconciliation for ${total} cents (got ${sum})`);
    }
  }

  // Exact weighting spot-checks for 4 touches & $100.00 (10000 cents)
  const ft = attributeRevenue({ model: 'first_touch', touchpoints: touches, revenueCents: 10000 });
  assert.deepEqual(ft.map((r) => r.revenueCents), [10000, 0, 0, 0]);

  const lt = attributeRevenue({ model: 'last_touch', touchpoints: touches, revenueCents: 10000 });
  assert.deepEqual(lt.map((r) => r.revenueCents), [0, 0, 0, 10000]);

  const lin = attributeRevenue({ model: 'linear', touchpoints: touches, revenueCents: 10000 });
  assert.deepEqual(lin.map((r) => r.revenueCents), [2500, 2500, 2500, 2500]);

  const pb = attributeRevenue({ model: 'position_based', touchpoints: touches, revenueCents: 10000 });
  assert.deepEqual(pb.map((r) => r.revenueCents), [4000, 1000, 1000, 4000]);

  const td = attributeRevenue({ model: 'time_decay', touchpoints: touches, revenueCents: 10000, conversionAt: new Date('2026-12-10T12:00:00Z') });
  assert.ok(td[3].revenueCents > td[2].revenueCents && td[2].revenueCents > td[1].revenueCents && td[1].revenueCents > td[0].revenueCents);
});

test('Step 16 Unit: ROAS, CAC, CPL, prior-period delta & lp-track.js strictly under 10 KB', () => {
  const k = computeCampaignKpis({ spendCents: 50000, revenueCents: 200000, leadsCount: 25, customersCount: 4 });
  assert.equal(k.roas, 4);
  assert.equal(k.cplCents, 2000);
  assert.equal(k.cacCents, 12500);
  assert.equal(computeDeltaPercent(120, 100), 20);
  assert.equal(computeDeltaPercent(50, 100), -50);

  const pixelPath = path.resolve(process.cwd(), 'lp-track.js');
  const size = fs.statSync(pixelPath).size;
  assert.ok(size > 500 && size < 10240, `Expected lp-track.js < 10 KB, got ${size} bytes`);
});

test('Analytics Connectors: google_ads searchStream, meta_ads pagination, ga4 pagination, gsc pagination, gbp metrics & stripe net rollup', async () => {
  // 1. google_ads searchStream (multi-batch + cost_micros + headers + hyphen strip)
  const gadsCalls: Array<{ url: string; headers: Record<string, string>; body: string }> = [];
  const gadsRows = await getAnalyticsConnector('google_ads').fetchDailyMetrics({
    externalAccountId: '123-456-7890',
    accessToken: 'gads-tok',
    startDate: '2026-12-01',
    endDate: '2026-12-02',
    env: { googleAdsDeveloperToken: 'dev-tok-1', googleAdsLoginCustomerId: '999-888-7777', googleAdsApiVersion: 'v18' },
    fetchFn: (async (url, init) => {
      gadsCalls.push({
        url: String(url),
        headers: (init?.headers || {}) as Record<string, string>,
        body: String(init?.body || ''),
      });
      return jsonRes([
        {
          results: [
            {
              segments: { date: '2026-12-01' },
              campaign: { name: 'Dental Search' },
              metrics: { impressions: '1200', clicks: '80', costMicros: '45000000', conversions: 4, conversionsValue: 1600 },
            },
          ],
        },
        {
          results: [
            {
              segments: { date: '2026-12-01' },
              campaign: { name: 'Dental Search' },
              metrics: { impressions: '300', clicks: '20', costMicros: '5000000', conversions: 1, conversionsValue: 400 },
            },
          ],
        },
      ]);
    }) as typeof fetch,
  });
  assert.equal(gadsCalls.length, 1);
  assert.equal(gadsCalls[0].url, 'https://googleads.googleapis.com/v18/customers/1234567890/googleAds:searchStream');
  assert.equal(gadsCalls[0].headers['developer-token'], 'dev-tok-1');
  assert.equal(gadsCalls[0].headers['login-customer-id'], '9998887777');
  assert.equal(gadsRows.length, 1);
  assert.deepEqual(gadsRows[0], {
    metricDate: '2026-12-01',
    source: 'google_ads',
    campaign: 'Dental Search',
    impressions: 1500,
    clicks: 100,
    spendCents: 5000,
    leadsCount: 5,
    conversionsCount: 5,
    revenueCents: 200000,
  });

  // 2. meta_ads Graph Insights pagination via paging.next
  let metaCalls = 0;
  const metaRows = await getAnalyticsConnector('meta_ads').fetchDailyMetrics({
    externalAccountId: '987654321',
    accessToken: 'meta-tok',
    startDate: '2026-12-01',
    endDate: '2026-12-02',
    fetchFn: (async (url) => {
      metaCalls += 1;
      const s = String(url);
      assert.ok(s.includes('/act_987654321/insights') || s.includes('after=p2'));
      if (metaCalls === 1) {
        return jsonRes({
          data: [
            {
              date_start: '2026-12-01',
              campaign_name: 'Meta Retargeting',
              impressions: '2000',
              clicks: '90',
              spend: '42.50',
              actions: [{ action_type: 'lead', value: '6' }],
              action_values: [{ action_type: 'purchase', value: '300.25' }],
            },
          ],
          paging: { next: 'https://graph.facebook.com/v21.0/act_987654321/insights?after=p2' },
        });
      }
      return jsonRes({
        data: [
          {
            date_start: '2026-12-02',
            campaign_name: 'Meta Retargeting',
            impressions: '1000',
            clicks: '50',
            spend: '20.00',
            actions: [{ action_type: 'offsite_conversion.fb_pixel_purchase', value: '2' }],
            action_values: [{ action_type: 'offsite_conversion.fb_pixel_purchase', value: '199.00' }],
          },
        ],
      });
    }) as typeof fetch,
  });
  assert.equal(metaCalls, 2);
  assert.equal(metaRows.length, 2);
  assert.equal(metaRows[0].spendCents, 4250);
  assert.equal(metaRows[0].leadsCount, 6);
  assert.equal(metaRows[0].revenueCents, 30025);
  assert.equal(metaRows[1].conversionsCount, 2);
  assert.equal(metaRows[1].revenueCents, 19900);

  // 3. ga4 Data API v1 runReport pagination via rowCount/offset
  let ga4Calls = 0;
  const ga4Rows = await getAnalyticsConnector('ga4').fetchDailyMetrics({
    externalAccountId: 'properties/445566',
    accessToken: 'ga-tok',
    startDate: '2026-12-01',
    endDate: '2026-12-02',
    fetchFn: (async (_url, init) => {
      ga4Calls += 1;
      const body = JSON.parse(String(init?.body || '{}'));
      if (ga4Calls === 1) {
        assert.equal(body.offset, 0);
        return jsonRes({
          rowCount: 10001,
          rows: [
            {
              dimensionValues: [{ value: '20261201' }, { value: '(not set)' }],
              metricValues: [{ value: '500' }, { value: '120' }, { value: '3' }, { value: '450.5' }],
            },
          ],
        });
      }
      return jsonRes({
        rowCount: 2,
        rows: [
          {
            dimensionValues: [{ value: '20261202' }, { value: 'brand_launch' }],
            metricValues: [{ value: '300' }, { value: '90' }, { value: '1' }, { value: '150' }],
          },
        ],
      });
    }) as typeof fetch,
  });
  assert.equal(ga4Calls, 2);
  assert.equal(ga4Rows[0].metricDate, '2026-12-01');
  assert.equal(ga4Rows[0].campaign, 'all');
  assert.equal(ga4Rows[0].revenueCents, 45050);
  assert.equal(ga4Rows[1].campaign, 'brand_launch');

  // 4. gsc searchAnalytics query
  const gscRows = await getAnalyticsConnector('gsc').fetchDailyMetrics({
    externalAccountId: 'sc-domain:example.com',
    accessToken: 'gsc-tok',
    startDate: '2026-12-01',
    endDate: '2026-12-02',
    fetchFn: (async (url) => {
      assert.ok(String(url).includes(encodeURIComponent('sc-domain:example.com')));
      return jsonRes({
        rows: [{ keys: ['2026-12-01', 'best dentist austin'], impressions: 820, clicks: 64 }],
      });
    }) as typeof fetch,
  });
  assert.equal(gscRows.length, 1);
  assert.equal(gscRows[0].campaign, 'best dentist austin');
  assert.equal(gscRows[0].impressions, 820);
  assert.equal(gscRows[0].clicks, 64);

  // 5. gbp Performance API daily metrics rollup
  const gbpRows = await getAnalyticsConnector('gbp').fetchDailyMetrics({
    externalAccountId: '555111222',
    accessToken: 'gbp-tok',
    startDate: '2026-12-01',
    endDate: '2026-12-01',
    fetchFn: (async (url) => {
      assert.ok(String(url).includes('/locations/555111222:fetchMultiDailyMetricsTimeSeries'));
      return jsonRes({
        multiDailyMetricTimeSeries: [
          {
            dailyMetricTimeSeries: [
              { dailyMetric: 'BUSINESS_IMPRESSIONS_DESKTOP_MAPS', timeSeries: { datedValues: [{ date: { year: 2026, month: 12, day: 1 }, value: '100' }] } },
              { dailyMetric: 'BUSINESS_IMPRESSIONS_MOBILE_SEARCH', timeSeries: { datedValues: [{ date: { year: 2026, month: 12, day: 1 }, value: '250' }] } },
              { dailyMetric: 'WEBSITE_CLICKS', timeSeries: { datedValues: [{ date: { year: 2026, month: 12, day: 1 }, value: '14' }] } },
              { dailyMetric: 'CALL_CLICKS', timeSeries: { datedValues: [{ date: { year: 2026, month: 12, day: 1 }, value: '6' }] } },
              { dailyMetric: 'BUSINESS_CONVERSATIONS', timeSeries: { datedValues: [{ date: { year: 2026, month: 12, day: 1 }, value: '2' }] } },
            ],
          },
        ],
      });
    }) as typeof fetch,
  });
  assert.equal(gbpRows.length, 1);
  assert.equal(gbpRows[0].impressions, 350);
  assert.equal(gbpRows[0].clicks, 20);
  assert.equal(gbpRows[0].leadsCount, 8);

  // 6. stripe paginated charges + uncharged paid invoices (no double count!) - refunds
  const ts1 = Math.floor(Date.parse('2026-12-01T12:00:00Z') / 1000);
  const stripeCalls: string[] = [];
  const stripeRows = await getAnalyticsConnector('stripe').fetchDailyMetrics({
    externalAccountId: 'acct_test123',
    accessToken: 'sk_test_dummy',
    startDate: '2026-12-01',
    endDate: '2026-12-02',
    fetchFn: (async (url, init) => {
      const s = String(url);
      stripeCalls.push(s);
      assert.equal((init?.headers as Record<string, string>)['Stripe-Account'], 'acct_test123');
      if (s.includes('/v1/charges') && !s.includes('starting_after=ch_1')) {
        return jsonRes({
          has_more: true,
          data: [{ id: 'ch_1', status: 'succeeded', paid: true, created: ts1, amount: 10000, metadata: { campaign: 'launch' } }],
        });
      }
      if (s.includes('/v1/charges') && s.includes('starting_after=ch_1')) {
        return jsonRes({
          has_more: false,
          data: [{ id: 'ch_2', status: 'succeeded', paid: true, created: ts1, amount: 5000, metadata: { campaign: 'launch' } }],
        });
      }
      if (s.includes('/v1/invoices')) {
        return jsonRes({
          has_more: false,
          data: [
            { id: 'in_dup', status: 'paid', charge: 'ch_1', amount_paid: 10000, created: ts1, metadata: { campaign: 'launch' } },
            { id: 'in_wire', status: 'paid', charge: null, amount_paid: 7500, created: ts1, metadata: { campaign: 'launch' } },
          ],
        });
      }
      return jsonRes({
        has_more: false,
        data: [{ id: 're_1', status: 'succeeded', charge: 'ch_2', amount: 2500, created: ts1 }],
      });
    }) as typeof fetch,
  });
  assert.ok(stripeCalls.some((u) => u.includes('starting_after=ch_1')));
  assert.equal(stripeRows.length, 1);
  // 10000 (ch_1) + 5000 (ch_2) + 7500 (uncharged wire invoice) - 2500 (refund) = 20000 (no double-count of in_dup!)
  assert.equal(stripeRows[0].revenueCents, 20000);
  assert.equal(stripeRows[0].conversionsCount, 3);
});

test('Analytics Connectors: OAuth 401 token refresh, 429 Retry-After backoff, missing-creds errors & idempotent upserts', async () => {
  // 1. Google 401 -> OAuth refresh -> callback persists -> retry succeeds
  let callNum = 0;
  let savedTokens: { accessToken: string; refreshToken?: string } | null = null;
  const refreshedRows = await getAnalyticsConnector('ga4').fetchDailyMetrics({
    externalAccountId: '111222',
    accessToken: 'expired-tok',
    refreshToken: 'refresh-tok',
    startDate: '2026-12-01',
    endDate: '2026-12-01',
    env: { googleClientId: 'cid', googleClientSecret: 'csec' },
    onTokenRefreshed: async (t) => { savedTokens = t; },
    fetchFn: (async (url, init) => {
      callNum += 1;
      const s = String(url);
      if (s === 'https://oauth2.googleapis.com/token') {
        assert.ok(String(init?.body).includes('refresh_token=refresh-tok'));
        return jsonRes({ access_token: 'fresh-tok', refresh_token: 'rotated-refresh', expires_in: 3600 });
      }
      if ((init?.headers as Record<string, string>)?.Authorization === 'Bearer expired-tok') {
        return jsonRes({ error: { message: 'token expired' } }, 401);
      }
      assert.equal((init?.headers as Record<string, string>)?.Authorization, 'Bearer fresh-tok');
      return jsonRes({
        rowCount: 1,
        rows: [{ dimensionValues: [{ value: '20261201' }, { value: 'seo' }], metricValues: [{ value: '40' }, { value: '12' }, { value: '1' }, { value: '99' }] }],
      });
    }) as typeof fetch,
  });
  assert.equal(callNum, 3);
  assert.deepEqual(savedTokens, { accessToken: 'fresh-tok', refreshToken: 'rotated-refresh', expiresInSec: 3600 });
  assert.equal(refreshedRows[0].revenueCents, 9900);

  // 2. Meta proactive refresh when accessToken is empty and refreshToken is set
  let metaSaved = '';
  const metaFresh = await getAnalyticsConnector('meta_ads').fetchDailyMetrics({
    externalAccountId: 'act_111',
    accessToken: '',
    refreshToken: 'meta-old-long-lived',
    startDate: '2026-12-01',
    endDate: '2026-12-01',
    env: { metaAppId: 'app1', metaAppSecret: 'sec1' },
    onTokenRefreshed: (t) => { metaSaved = t.accessToken; },
    fetchFn: (async (url) => {
      if (String(url).includes('/oauth/access_token')) {
        return jsonRes({ access_token: 'meta-new-tok', expires_in: 5184000 });
      }
      return jsonRes({ data: [] });
    }) as typeof fetch,
  });
  assert.equal(metaSaved, 'meta-new-tok');
  assert.deepEqual(metaFresh, []);

  // 3. 429 rate-limit honors Retry-After and succeeds on retry; persistent 429 throws RATE_LIMITED
  const sleeps: number[] = [];
  let rlCalls = 0;
  const rlRows = await getAnalyticsConnector('gsc').fetchDailyMetrics({
    externalAccountId: 'https://example.com/',
    accessToken: 'gsc-tok',
    startDate: '2026-12-01',
    endDate: '2026-12-01',
    sleepFn: async (ms) => { sleeps.push(ms); },
    fetchFn: (async () => {
      rlCalls += 1;
      if (rlCalls === 1) return jsonRes({ error: 'quota' }, 429, { 'Retry-After': '2' });
      return jsonRes({ rows: [{ keys: ['2026-12-01', 'crm'], impressions: 10, clicks: 2 }] });
    }) as typeof fetch,
  });
  assert.deepEqual(sleeps, [2000]);
  assert.equal(rlRows.length, 1);

  await assert.rejects(
    () =>
      getAnalyticsConnector('gsc').fetchDailyMetrics({
        externalAccountId: 'https://example.com/',
        accessToken: 'gsc-tok',
        startDate: '2026-12-01',
        endDate: '2026-12-01',
        maxRetries: 2,
        baseDelayMs: 50,
        sleepFn: async () => undefined,
        fetchFn: (async () => jsonRes({ error: 'still limited' }, 429)) as typeof fetch,
      }),
    (err: unknown) => err instanceof ConnectorError && err.code === 'RATE_LIMITED'
  );

  // 4. Missing credentials surface honest errors (never fake numbers!)
  await assert.rejects(
    () =>
      getAnalyticsConnector('google_ads').fetchDailyMetrics({
        externalAccountId: '1234567890',
        accessToken: 'tok',
        startDate: '2026-12-01',
        endDate: '2026-12-01',
        env: { googleAdsDeveloperToken: '' },
      }),
    (err: unknown) => err instanceof ConnectorError && err.code === 'MISSING_CREDENTIALS'
  );
  await assert.rejects(
    () =>
      getAnalyticsConnector('stripe').fetchDailyMetrics({
        externalAccountId: 'default',
        accessToken: '',
        startDate: '2026-12-01',
        endDate: '2026-12-01',
        env: { stripeSecretKey: '' },
      }),
    (err: unknown) => err instanceof ConnectorError && err.code === 'MISSING_CREDENTIALS'
  );

  // 5. Idempotent upsert across re-syncs + setAnalyticsConnectorForTests override & restore
  const dbRows = new Map<string, DailyMetricRow & { workspaceId: string }>();
  const mockRows: DailyMetricRow[] = [
    { metricDate: '2026-12-01', source: 'google_ads', campaign: 'c_dup', impressions: 100, clicks: 10, spendCents: 500, leadsCount: 2, conversionsCount: 1, revenueCents: 2000 },
    { metricDate: '2026-12-01', source: 'google_ads', campaign: 'c_dup', impressions: 50, clicks: 5, spendCents: 250, leadsCount: 1, conversionsCount: 0, revenueCents: 0 },
  ];
  setAnalyticsConnectorForTests('google_ads', {
    provider: 'google_ads',
    fetchDailyMetrics: async () => mockRows,
  });
  try {
    const upsert = (row: DailyMetricRow & { workspaceId: string }) => {
      dbRows.set(`${row.workspaceId}:${row.source}:${row.metricDate}:${row.campaign}`, row);
    };
    const r1 = await syncConnectorMetricsWithStore({
      workspaceId: 'ws-1',
      provider: 'google_ads',
      externalAccountId: '123',
      accessToken: 'tok',
      startDate: '2026-12-01',
      endDate: '2026-12-01',
      upsertMetric: upsert,
    });
    const r2 = await syncConnectorMetricsWithStore({
      workspaceId: 'ws-1',
      provider: 'google_ads',
      externalAccountId: '123',
      accessToken: 'tok',
      startDate: '2026-12-01',
      endDate: '2026-12-01',
      upsertMetric: upsert,
    });
    assert.equal(r1.syncedRows, 1);
    assert.equal(r2.syncedRows, 1);
    assert.equal(dbRows.size, 1);
    assert.equal(dbRows.get('ws-1:google_ads:2026-12-01:c_dup')?.impressions, 150);
    assert.equal(dbRows.get('ws-1:google_ads:2026-12-01:c_dup')?.spendCents, 750);
  } finally {
    setAnalyticsConnectorForTests('google_ads', null);
  }
  // Restoring null re-enables the real HTTP adapter (which rejects missing dev token!)
  await assert.rejects(
    () =>
      getAnalyticsConnector('google_ads').fetchDailyMetrics({
        externalAccountId: '1234567890',
        accessToken: 'tok',
        startDate: '2026-12-01',
        endDate: '2026-12-01',
        env: { googleAdsDeveloperToken: '' },
      }),
    (err: unknown) => err instanceof ConnectorError && err.code === 'MISSING_CREDENTIALS'
  );
});
