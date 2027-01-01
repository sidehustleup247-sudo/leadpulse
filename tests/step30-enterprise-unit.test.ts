import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { sha256Hex } from '../server/src/crypto.js';
import {
  buildOtpAuthUri,
  consumeRecoveryCode,
  createWebAuthnChallenge,
  generateRecoveryCodes,
  generateTotpCode,
  generateTotpSecret,
  verifyScimBearerToken,
  verifyTotpCode,
} from '../server/src/enterprise/auth-security.js';
import {
  buildOpenApi31Spec,
  getLocaleMeta,
  I18N_DICTIONARIES,
  sendSlackAlert,
  syncInvoiceToAccountingAdapter,
} from '../server/src/enterprise/integrations-and-i18n.js';
import {
  assertSafePublicSeoUrl,
  auditHtmlDocument,
  detectNapMismatches,
  isPrivateOrLocalIp,
  syncLocalListingsAdapter,
} from '../server/src/enterprise/listings-and-seo.js';

const ROOT = path.resolve(import.meta.dirname, '..');

test('SSRF protection in SEO crawler blocks localhost, RFC1918, metadata, IPv6, HTTP, unverified domains & DNS rebinding', async () => {
  for (const badIp of [
    '127.0.0.1',
    '127.255.0.1',
    '10.0.0.5',
    '172.16.0.1',
    '172.31.255.254',
    '192.168.1.10',
    '169.254.169.254', // AWS/GCP/Azure metadata
    '100.64.0.1', // CGNAT
    '0.0.0.0',
    '::1',
    'fc00::1',
    'fd12:3456::1',
    'fe80::1',
    '::ffff:127.0.0.1',
    '::ffff:169.254.169.254',
  ]) {
    assert.equal(isPrivateOrLocalIp(badIp), true, `expected ${badIp} to be blocked`);
  }
  assert.equal(isPrivateOrLocalIp('93.184.216.34'), false);
  assert.equal(isPrivateOrLocalIp('172.32.0.1'), false);

  const publicLookup = async () => [{ address: '93.184.216.34' }];
  const rebindLookup = async () => [{ address: '169.254.169.254' }];

  // Allowed verified public HTTPS domain passes
  const ok = await assertSafePublicSeoUrl('https://shop.acme.com/pricing', ['shop.acme.com'], publicLookup);
  assert.equal(ok.hostname, 'shop.acme.com');

  // Blocked cases
  await assert.rejects(() => assertSafePublicSeoUrl('http://shop.acme.com/', ['shop.acme.com'], publicLookup));
  await assert.rejects(() => assertSafePublicSeoUrl('https://localhost/', ['localhost'], publicLookup));
  await assert.rejects(() => assertSafePublicSeoUrl('https://127.0.0.1/', ['127.0.0.1'], publicLookup));
  await assert.rejects(() => assertSafePublicSeoUrl('https://unverified.com/', ['shop.acme.com'], publicLookup));
  await assert.rejects(() => assertSafePublicSeoUrl('https://shop.acme.com/', ['shop.acme.com'], rebindLookup));
});

test('SEO HTML audit & Local Listings NAP mismatch detection + honest fallback', async () => {
  const issues = auditHtmlDocument({
    url: 'https://shop.acme.com/',
    html: '<html><head></head><body><img src="/a.png"><h1>One</h1><h1>Two</h1></body></html>',
    statusCode: 200,
    ttfbMs: 950,
  });
  const codes = new Set(issues.map((i) => i.code));
  assert.ok(codes.has('missing_title'));
  assert.ok(codes.has('missing_meta_description'));
  assert.ok(codes.has('missing_canonical'));
  assert.ok(codes.has('multiple_h1'));
  assert.ok(codes.has('missing_alt'));
  assert.ok(codes.has('slow_ttfb'));

  const broken = auditHtmlDocument({ url: 'https://shop.acme.com/bad', html: '', statusCode: 404, ttfbMs: 120 });
  assert.equal(broken[0].code, 'broken_status');

  assert.deepEqual(
    detectNapMismatches(
      { businessName: 'Acme Dental', address: '100 Main St', phone: '555-1234' },
      { name: 'Acme Dental LLC', address: '100 Main St', phone: '555-9999' }
    ),
    ['name', 'phone']
  );

  const fallback = await syncLocalListingsAdapter({
    provider: 'yext',
    canonical: { businessName: 'Acme', address: '1 Main', phone: '555-0000' },
    apiKey: null,
  });
  assert.equal(fallback.configured, false);
  assert.equal(fallback.mode, 'manual_checklist');
  assert.ok(fallback.listings.length >= 4);
});

test('RFC 6238 TOTP verification, single-use recovery code consumption, WebAuthn & SCIM bearer check', () => {
  const secret = generateTotpSecret();
  const uri = buildOtpAuthUri('admin@acme.com', secret, 'LeadPulse');
  assert.ok(uri.startsWith('otpauth://totp/'));
  assert.ok(uri.includes(secret));

  const now = 1_767_225_600_000;
  const codeNow = generateTotpCode(secret, now);
  const codePrev = generateTotpCode(secret, now - 30_000);
  const codeFar = generateTotpCode(secret, now - 120_000);
  assert.match(codeNow, /^\d{6}$/);
  assert.equal(verifyTotpCode(secret, codeNow, { timestampMs: now, window: 1 }), true);
  assert.equal(verifyTotpCode(secret, codePrev, { timestampMs: now, window: 1 }), true);
  assert.equal(verifyTotpCode(secret, codeFar, { timestampMs: now, window: 1 }), false);
  assert.equal(verifyTotpCode(secret, '000000', { timestampMs: now, window: 0 }), codeNow === '000000');

  // Single-use recovery code consumption
  const rec = generateRecoveryCodes(4);
  assert.equal(rec.rawCodes.length, 4);
  const firstUse = consumeRecoveryCode(rec.rawCodes[0], rec.hashes);
  assert.equal(firstUse.matched, true);
  assert.equal(firstUse.remainingHashes.length, 3);
  const secondUse = consumeRecoveryCode(rec.rawCodes[0], firstUse.remainingHashes);
  assert.equal(secondUse.matched, false);
  assert.equal(secondUse.remainingHashes.length, 3);

  const challenge = createWebAuthnChallenge('user-1', 'app.leadpulse.com');
  assert.ok(challenge.challenge.length >= 32);
  assert.equal(challenge.rp.id, 'app.leadpulse.com');

  const rawScim = 'lp_scim_secret123';
  assert.equal(verifyScimBearerToken(`Bearer ${rawScim}`, sha256Hex(rawScim)), true);
  assert.equal(verifyScimBearerToken('Bearer wrong', sha256Hex(rawScim)), false);
});

test('OpenAPI 3.1 schema validity, Slack/accounting honest adapters & i18n/RTL dictionaries', async () => {
  const spec = buildOpenApi31Spec('https://leadpulse.example');
  assert.equal(spec.openapi, '3.1.0');
  assert.ok(spec.info.title && spec.info.version);
  assert.ok(spec.components.securitySchemes.ApiKeyAuth);
  assert.ok(Object.keys(spec.paths).length >= 10);

  const slackUnconf = await sendSlackAlert({ webhookUrl: '', event: 'new_lead', text: 'hi' });
  assert.equal(slackUnconf.delivered, false);
  const slackBadHost = await sendSlackAlert({ webhookUrl: 'https://evil.example/hook', event: 'test', text: 'hi' });
  assert.equal(slackBadHost.delivered, false);

  const qboUnconf = await syncInvoiceToAccountingAdapter({
    provider: 'quickbooks',
    invoiceId: 'INV-1',
    amountCents: 9900,
    currency: 'USD',
    customerEmail: 'a@b.com',
    hasCredentials: false,
  });
  assert.equal(qboUnconf.synced, false);

  assert.ok(I18N_DICTIONARIES.en['nav.home']);
  assert.ok(I18N_DICTIONARIES.hi['nav.home']);
  assert.ok(I18N_DICTIONARIES.es['nav.home']);
  assert.equal(getLocaleMeta('ar').dir, 'rtl');
  assert.equal(getLocaleMeta('en').dir, 'ltr');
});

test('migration 0030 enforces FORCE RLS on all 6 enterprise tables, unique IDs & sw.js >= v25', () => {
  const sqlText = fs.readFileSync(path.join(ROOT, 'server/migrations/0030_enterprise_closure.sql'), 'utf8');
  for (const tbl of [
    'local_listings_profiles',
    'seo_audits',
    'user_security_factors',
    'sso_connections',
    'integration_connections',
    'workspace_locale_settings',
  ]) {
    assert.ok(sqlText.includes(`lp_v2.${tbl}`), `missing ${tbl}`);
    assert.ok(sqlText.includes(`'${tbl}'`), `missing RLS policy ${tbl}`);
  }
  assert.ok(sqlText.includes('FORCE ROW LEVEL SECURITY'));
  assert.ok(sqlText.includes('FROM anon'));
  assert.ok(sqlText.includes('FROM authenticated'));
  assert.ok(sqlText.includes('TO leadpulse_app'));

  const sw = fs.readFileSync(path.join(ROOT, 'sw.js'), 'utf8');
  const m = sw.match(/leadpulse-pwa-v(\d+)/);
  assert.ok(m && Number(m[1]) >= 25, 'expected sw.js >= v25');
  assert.ok(sw.includes('/enterprise-ui.js'));

  const html = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
  assert.ok(html.includes('id="platform-enterprise-panel"'));
  const ids = [...html.matchAll(/\bid="([^"]+)"/g)].map((x) => x[1]);
  const seen = new Set<string>();
  const dups: string[] = [];
  for (const id of ids) {
    if (seen.has(id)) dups.push(id);
    seen.add(id);
  }
  assert.deepEqual(dups, [], `duplicate IDs found: ${dups.join(', ')}`);

  const track = fs.readFileSync(path.join(ROOT, 'lp-track.js'));
  assert.ok(track.byteLength < 10_240);
});
