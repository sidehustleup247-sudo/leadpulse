import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  AdNotConfiguredError,
  buildHashedAudiencePayload,
  extractMetaLeadgenEvents,
  fetchMetaLeadDetails,
  hashGoogleWebhookKey,
  mapExternalLeadFields,
  publishCampaignToProvider,
  setAdsFetchForTests,
  setCampaignStatusOnProvider,
  sha256AudienceHash,
  syncCustomAudienceToProvider,
  verifyGoogleAdsWebhookKey,
  verifyMetaWebhookSignature,
} from '../server/src/ads/lead-ads-service.js';
import { WORKFLOW_TRIGGER_TYPES } from '../server/src/workflows/engine.js';

test('Step 7 Lead Ads Unit: Meta X-Hub-Signature-256 & Google Ads google_key verification', () => {
  const secret = 'meta-lead-secret';
  const raw = JSON.stringify({ object: 'page', entry: [] });
  const good = 'sha256=' + crypto.createHmac('sha256', secret).update(raw).digest('hex');
  assert.equal(verifyMetaWebhookSignature(raw, good, secret), true);
  assert.equal(verifyMetaWebhookSignature(raw + 'x', good, secret), false);
  assert.equal(verifyMetaWebhookSignature(raw, undefined, secret), false);

  const gKey = 'super-secret-google-key-99';
  const gHash = hashGoogleWebhookKey(gKey);
  assert.equal(verifyGoogleAdsWebhookKey(gKey, gHash), true);
  assert.equal(verifyGoogleAdsWebhookKey('wrong-key', gHash), false);
  assert.equal(verifyGoogleAdsWebhookKey(undefined, gHash), false);
  assert.equal(verifyGoogleAdsWebhookKey(gKey, null), false);
});

test('Step 7 Lead Ads Unit: SHA-256 audience hashing & strict DND/opt-out exclusion', () => {
  const expectedEmailHash = crypto.createHash('sha256').update('maya@example.com').digest('hex');
  const expectedPhoneHash = crypto.createHash('sha256').update('15125550199').digest('hex');

  assert.equal(sha256AudienceHash('  MAYA@Example.com  ', 'email'), expectedEmailHash);
  assert.equal(sha256AudienceHash('+1 (512) 555-0199', 'phone'), expectedPhoneHash);
  assert.equal(sha256AudienceHash('', 'email'), '');

  const contacts = [
    { email: 'maya@example.com', phoneE164: '+15125550199', dndEmail: false, dndSms: false },
    { email: 'optedout@example.com', phoneE164: '+15125550200', dndEmail: true, dndSms: true },
    { email: 'emaildnd@example.com', phoneE164: '+15125550201', dndEmail: true, dndSms: false },
    { email: 'smsdnd@example.com', phoneE164: '+15125550202', dndEmail: false, dndSms: true },
  ];

  const meta = buildHashedAudiencePayload(contacts, 'meta_ads');
  assert.equal(meta.exportedCount, 3);
  assert.equal(meta.skippedDndCount, 1);
  assert.ok(meta.hashedEmails.includes(expectedEmailHash));
  assert.ok(!meta.hashedEmails.includes(sha256AudienceHash('optedout@example.com', 'email')));
  assert.ok(!meta.hashedEmails.includes(sha256AudienceHash('emaildnd@example.com', 'email')));
  assert.ok(!meta.hashedPhones.includes(sha256AudienceHash('+15125550202', 'phone')));
  assert.ok(meta.hashedPhones.includes(sha256AudienceHash('+15125550201', 'phone')));
  assert.deepEqual((meta.payload as any).schema, ['EMAIL', 'PHONE']);

  const google = buildHashedAudiencePayload(contacts, 'google_ads');
  assert.equal(google.exportedCount, 3);
  assert.ok(Array.isArray((google.payload as any).operations));
  assert.equal((google.payload as any).operations.length, 4); // 2 allowed emails + 2 allowed phones
});

test('Step 7 Lead Ads Unit: leadgen parsing, field mapping & mocked Graph API calls', async () => {
  const evs = extractMetaLeadgenEvents({
    object: 'page',
    entry: [
      {
        id: 'pg_1',
        changes: [
          { field: 'leadgen', value: { leadgen_id: 'lg_100', form_id: 'fm_200', page_id: 'pg_1', ad_id: 'ad_3', created_time: 1767225600 } },
          { field: 'feed', value: { item: 'post' } },
        ],
      },
    ],
  });
  assert.equal(evs.length, 1);
  assert.equal(evs[0].leadgenId, 'lg_100');
  assert.equal(evs[0].formId, 'fm_200');

  const mapped = mapExternalLeadFields(
    { FULL_NAME: 'Alex Rivera', work_email: 'ALEX@CO.IO', mobile: '+1 (415) 555-0111', roof_size: '2400 sqft' },
    { roof_size: 'custom.roofSize' }
  );
  assert.equal(mapped.fullName, 'Alex Rivera');
  assert.equal(mapped.email, 'alex@co.io');
  assert.equal(mapped.phoneE164, '+14155550111');
  assert.equal(mapped.customFields.roofSize, '2400 sqft');

  try {
    await assert.rejects(
      () => publishCampaignToProvider({ provider: 'google_ads', externalAccountId: '123', accessToken: 't', name: 'C', objective: 'leads', dailyBudgetCents: 2000 }),
      (e: unknown) => e instanceof AdNotConfiguredError
    );

    const seen: Array<{ url: string; body?: string }> = [];
    setAdsFetchForTests((async (url, init) => {
      seen.push({ url: String(url), body: init?.body ? String(init.body) : undefined });
      if (String(url).includes('/lg_100')) {
        return new Response(JSON.stringify({ form_id: 'fm_200', field_data: [{ name: 'email', values: ['hi@test.com'] }] }), { status: 200 });
      }
      if (String(url).includes('/campaigns')) {
        return new Response(JSON.stringify({ id: 'camp_meta_77' }), { status: 200 });
      }
      if (String(url).includes('/users')) {
        return new Response(JSON.stringify({ num_received: 1 }), { status: 200 });
      }
      return new Response(JSON.stringify({ success: true }), { status: 200 });
    }) as typeof fetch);

    const lead = await fetchMetaLeadDetails({ leadgenId: 'lg_100', accessToken: 'tok' });
    assert.equal(lead.fields.email, 'hi@test.com');

    const pub = await publishCampaignToProvider({ provider: 'meta_ads', externalAccountId: '999', accessToken: 'tok', name: 'Spring Leads', objective: 'leads', dailyBudgetCents: 2500 });
    assert.equal(pub.externalCampaignId, 'camp_meta_77');
    assert.match(seen[1].url, /act_999\/campaigns/);

    await setCampaignStatusOnProvider({ provider: 'meta_ads', externalCampaignId: 'camp_meta_77', accessToken: 'tok', status: 'paused' });
    assert.match(seen[2].body || '', /PAUSED/);

    const aud = await syncCustomAudienceToProvider({
      provider: 'meta_ads',
      externalAudienceId: 'aud_55',
      accessToken: 'tok',
      contactsList: [
        { email: 'ok@test.com', dndEmail: false },
        { email: 'no@test.com', dndEmail: true },
      ],
    });
    assert.equal(aud.uploaded, true);
    assert.equal(aud.exportedCount, 1);
    assert.equal(aud.skippedDndCount, 1);
  } finally {
    setAdsFetchForTests(null);
  }
});

test('Step 7 Lead Ads Unit: Workflows trigger, migration FORCE RLS, idempotent dedupe, budget confirm & SW v18', () => {
  assert.ok(WORKFLOW_TRIGGER_TYPES.includes('ad_lead.received'));

  const root = process.cwd();
  const sql = fs.readFileSync(path.join(root, 'server/migrations/0023_lead_ads_ad_manager.sql'), 'utf8');
  for (const tbl of ['ad_accounts', 'lead_ad_mappings', 'ad_campaigns', 'ad_lead_events']) {
    assert.ok(sql.includes(`lp_v2.${tbl}`), `Missing table ${tbl}`);
    assert.ok(sql.includes(`'${tbl}'`), `Missing RLS table ${tbl}`);
  }
  assert.ok(sql.includes('ad_lead_events_ws_prov_lead_uniq UNIQUE (workspace_id, provider, external_lead_id)'));
  assert.ok(sql.includes('ENABLE ROW LEVEL SECURITY'));
  assert.ok(sql.includes('FORCE ROW LEVEL SECURITY'));
  assert.ok(sql.includes('REVOKE ALL ON'));

  const svc = fs.readFileSync(path.join(root, 'server/src/ads/lead-ads-service.ts'), 'utf8');
  assert.ok(svc.includes('onConflictDoNothing'), 'Duplicate leadgen deliveries must be deduplicated');

  const route = fs.readFileSync(path.join(root, 'server/src/routes/lead-ads.ts'), 'utf8');
  assert.ok(route.includes('confirmBudget'), 'Campaign publish MUST require explicit budget confirmation');
  assert.ok(route.includes('confirmedDailyBudgetCents'));

  const swText = fs.readFileSync(path.join(root, 'sw.js'), 'utf8');
  const swMatch = swText.match(/leadpulse-pwa-v(\d+)/);
  assert.ok(swMatch && Number(swMatch[1]) >= 18, 'Expected sw.js cache version >= v18');
  assert.ok(swText.includes('/lead-ads-ui.js'));

  const html = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
  for (const id of ['la-account-form', 'la-mapping-form', 'la-campaign-form', 'la-campaigns-tbody', 'la-audience-form']) {
    const matches = html.match(new RegExp(`id="${id}"`, 'g')) || [];
    assert.equal(matches.length, 1, `Expected unique id="${id}" in index.html`);
  }
});
