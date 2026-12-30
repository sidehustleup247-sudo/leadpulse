import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {
  evaluateBranchRules,
  extractHiddenFields,
  interpolatePiping,
  legacyFunnelToFormSchema,
} from '../server/src/forms/engine.js';
import { verifyTurnstileToken } from '../server/src/forms/turnstile.js';
import { sendSignedWebhook, verifyWebhookSignature } from '../server/src/forms/webhooks.js';

test('interpolatePiping substitutes {{answer.key}} and {{utm.*}} safely', () => {
  const out = interpolatePiping(
    'Thanks {{answer.name}}! Interest: {{answer.services}} (via {{utm.utm_source}}){{answer.missing}}',
    { name: 'Ada', services: ['Solar', 'Battery'] },
    { utm_source: 'google' }
  );
  assert.equal(out, 'Thanks Ada! Interest: Solar, Battery (via google)');
});

test('evaluateBranchRules handles AND/OR jump_to, disqualify, and tag collection', () => {
  const rules = [
    {
      id: 'r1',
      fromFieldKey: 'service',
      logic: 'AND' as const,
      conditions: [
        { fieldKey: 'service', op: 'eq' as const, value: 'Solar' },
        { fieldKey: 'budget', op: 'gte' as const, value: 500 },
      ],
      action: 'jump_to' as const,
      target: 'vip_page',
      addTags: ['High Value'],
    },
    {
      id: 'r2',
      fromFieldKey: 'budget',
      logic: 'OR' as const,
      conditions: [
        { fieldKey: 'budget', op: 'lt' as const, value: 100 },
        { fieldKey: 'timeline', op: 'contains' as const, value: 'never' },
      ],
      action: 'disqualify' as const,
      target: 'disqualified',
      addTags: ['Low Fit'],
    },
  ];

  const vip = evaluateBranchRules(rules, { service: 'Solar', budget: 600 });
  assert.equal(vip.action, 'jump_to');
  assert.equal(vip.target, 'vip_page');
  assert.deepEqual(vip.addTags, ['High Value']);

  const disq = evaluateBranchRules(rules, { service: 'Solar', budget: 50 });
  assert.equal(disq.action, 'disqualify');
  assert.equal(disq.outcomeKey, 'disqualified');
  assert.deepEqual(disq.addTags, ['Low Fit']);
});

test('extractHiddenFields keeps only allowlisted UTM/click-ID/referrer fields', () => {
  const out = extractHiddenFields({
    utm_source: 'meta',
    utm_campaign: 'q1_solar',
    gclid: 'gcl_123',
    fbclid: 'fb_456',
    referrer: 'https://google.com',
    evil_field: 'should_drop',
  });
  assert.equal(out.utm_source, 'meta');
  assert.equal(out.gclid, 'gcl_123');
  assert.equal(out.fbclid, 'fb_456');
  assert.equal('evil_field' in out, false);
});

test('verifyTurnstileToken skips when disabled, rejects empty, and checks Cloudflare response', async () => {
  assert.deepEqual(await verifyTurnstileToken({ enabled: false }), { ok: true, status: 'skipped' });

  const missing = await verifyTurnstileToken({ enabled: true, token: '' });
  assert.equal(missing.ok, false);
  assert.equal(missing.status, 'rejected');

  const unconf = await verifyTurnstileToken({ enabled: true, token: 'tok-local', secretKey: '' });
  assert.equal(unconf.ok, true);
  assert.equal(unconf.status, 'unconfigured_local');

  const okRes = await verifyTurnstileToken({
    enabled: true,
    token: 'good-tok',
    secretKey: 'sec-123',
    fetchImpl: async () => new Response(JSON.stringify({ success: true }), { status: 200 }),
  });
  assert.equal(okRes.ok, true);
  assert.equal(okRes.status, 'verified');

  const badRes = await verifyTurnstileToken({
    enabled: true,
    token: 'bad-tok',
    secretKey: 'sec-123',
    fetchImpl: async () =>
      new Response(JSON.stringify({ success: false, 'error-codes': ['invalid-input-response'] }), { status: 200 }),
  });
  assert.equal(badRes.ok, false);
  assert.equal(badRes.status, 'rejected');
});

test('sendSignedWebhook signs with HMAC-SHA256, retries on 500, verifies signature, and blocks SSRF', async () => {
  const ssrf = await sendSignedWebhook({
    url: 'http://127.0.0.1:9999/hook',
    secret: 'whsec_test',
    event: 'form.submitted',
    payload: { hello: 'world' },
  });
  assert.equal(ssrf.status, 'failed');
  assert.match(ssrf.lastError || '', /SSRF/i);

  let hits = 0;
  let lastSig = '';
  let lastTs = 0;
  let lastRaw = '';
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      hits += 1;
      lastSig = String(req.headers['x-leadpulse-signature-256'] || '');
      lastTs = Number(req.headers['x-leadpulse-timestamp'] || 0);
      lastRaw = body;
      res.statusCode = hits === 1 ? 500 : 200;
      res.end(hits === 1 ? 'fail once' : 'ok');
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  try {
    const port = (server.address() as { port: number }).port;
    const result = await sendSignedWebhook({
      url: `http://127.0.0.1:${port}/hook`,
      secret: 'whsec_unit_secret',
      event: 'form.submitted',
      payload: { submissionId: 'sub_123' },
      maxAttempts: 3,
      baseDelayMs: 20,
      allowInsecureLocalForTest: true,
    });
    assert.equal(result.status, 'delivered');
    assert.equal(result.attempts, 2);
    assert.equal(result.logs.length, 2);
    assert.equal(result.logs[0].statusCode, 500);
    assert.equal(result.logs[1].statusCode, 200);
    assert.equal(verifyWebhookSignature('whsec_unit_secret', lastTs, lastRaw, lastSig), true);
    assert.equal(verifyWebhookSignature('wrong_secret', lastTs, lastRaw, lastSig), false);
  } finally {
    server.close();
  }
});

test('legacyFunnelToFormSchema preserves preset questions and appends CRM contact fields', () => {
  const schema = legacyFunnelToFormSchema({
    questions: [
      { id: 'q1', label: 'Service?', options: ['Solar', 'HVAC'] },
      { id: 'q2', label: 'Budget?', options: ['$100', '$500+'] },
    ],
  });
  assert.equal(schema.fields.length, 6);
  assert.equal(schema.fields[0].key, 'q1');
  assert.equal(schema.fields[2].crmMap, 'fullName');
  assert.equal(schema.fields[3].crmMap, 'email');
  assert.equal(schema.fields[4].crmMap, 'phone');
});
