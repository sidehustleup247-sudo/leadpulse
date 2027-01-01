import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import {
  checkMailboxDnsRecords,
  computeHonestWarmupStatus,
  evaluateMailboxCircuitBreaker,
  selectNextSendingMailbox,
} from '../server/src/outbound/cold-email.js';
import {
  classifyEmailVerification,
  isPathAllowedByRobotsTxt,
  mergeEnrichmentNonDestructive,
  runWaterfallEnrichment,
} from '../server/src/outbound/enrichment.js';
import {
  evaluateDialEligibility,
  isContactMarkedDnc,
  pickLocalPresenceCallerId,
} from '../server/src/outbound/power-dialer.js';

const ROOT = path.resolve(import.meta.dirname, '..');

test('power dialer blocks DNC, quiet hours, missing phone, and unacknowledged voicemail drop + local-presence matching', () => {
  // 14:00 UTC = 09:00 EST (allowed in America/New_York during 08:00-21:00)
  const dayUtc = new Date('2026-01-15T14:00:00Z');
  // 04:00 UTC = 23:00 EST (blocked quiet hours)
  const nightUtc = new Date('2026-01-15T04:00:00Z');

  assert.equal(evaluateDialEligibility({ phoneE164: '+15125550101', isDnc: true, timezone: 'America/New_York', now: dayUtc }).blockedReason, 'dnc');
  assert.equal(evaluateDialEligibility({ phoneE164: '+15125550101', isDnc: false, timezone: 'America/New_York', now: nightUtc }).blockedReason, 'quiet_hours');
  assert.equal(evaluateDialEligibility({ phoneE164: 'bad', isDnc: false, timezone: 'UTC', now: dayUtc }).blockedReason, 'missing_phone');
  assert.equal(
    evaluateDialEligibility({
      phoneE164: '+15125550101',
      isDnc: false,
      timezone: 'America/New_York',
      voicemailDropRequested: true,
      voicemailComplianceAck: false,
      now: dayUtc,
    }).blockedReason,
    'voicemail_compliance_required'
  );
  assert.equal(
    evaluateDialEligibility({
      phoneE164: '+15125550101',
      isDnc: false,
      timezone: 'America/New_York',
      voicemailDropRequested: true,
      voicemailComplianceAck: true,
      now: dayUtc,
    }).allowed,
    true
  );

  assert.equal(isContactMarkedDnc({ status: 'DNC' }), true);
  assert.equal(isContactMarkedDnc({ customFieldsJson: { dndCall: true } }), true);
  assert.equal(isContactMarkedDnc({ tags: ['VIP', 'dnc'] }), true);
  assert.equal(isContactMarkedDnc({ status: 'New', tags: ['Lead'] }), false);

  // Local presence selects strictly from owned pool (area code match first)
  assert.equal(pickLocalPresenceCallerId('+15125550199', ['+12125550100', '+15125550101', '+442071234567']), '+15125550101');
  assert.equal(pickLocalPresenceCallerId('+442079999999', ['+12125550100', '+442071234567']), '+442071234567');
  assert.equal(pickLocalPresenceCallerId('+15125550199', []), null);
});

test('multi-inbox round-robin daily-cap rotation skips capped, paused, and rotates LRU + date rollover', () => {
  const today = '2027-01-02';
  const mailboxes = [
    { id: 'm1', emailAddress: 'a@d.com', domain: 'd.com', status: 'active', dailyCap: 40, sentToday: 40, sentTodayDate: today, sentTotal: 100, bouncesCount: 0, complaintsCount: 0, bouncePauseThresholdPct: 5, complaintPauseThresholdPct: 0.3, lastUsedAt: '2027-01-02T01:00:00Z' },
    { id: 'm2', emailAddress: 'b@d.com', domain: 'd.com', status: 'paused_circuit_breaker', dailyCap: 40, sentToday: 0, sentTodayDate: today, sentTotal: 20, bouncesCount: 3, complaintsCount: 0, bouncePauseThresholdPct: 5, complaintPauseThresholdPct: 0.3, lastUsedAt: '2027-01-02T00:00:00Z' },
    { id: 'm3', emailAddress: 'c@d.com', domain: 'd.com', status: 'active', dailyCap: 40, sentToday: 5, sentTodayDate: today, sentTotal: 50, bouncesCount: 0, complaintsCount: 0, bouncePauseThresholdPct: 5, complaintPauseThresholdPct: 0.3, lastUsedAt: '2027-01-02T02:00:00Z' },
    { id: 'm4', emailAddress: 'd@d.com', domain: 'd.com', status: 'active', dailyCap: 40, sentToday: 40, sentTodayDate: '2027-01-01', sentTotal: 50, bouncesCount: 0, complaintsCount: 0, bouncePauseThresholdPct: 5, complaintPauseThresholdPct: 0.3, lastUsedAt: '2027-01-01T10:00:00Z' },
  ];
  // m1 capped today, m2 circuit-broken, m4 rolled over from yesterday & LRU -> m4 picked first!
  assert.equal(selectNextSendingMailbox(mailboxes, today)?.id, 'm4');
  // Once m4 used more recently, m3 wins
  mailboxes[3].lastUsedAt = '2027-01-02T03:00:00Z';
  assert.equal(selectNextSendingMailbox(mailboxes, today)?.id, 'm3');
  // If all remaining capped/paused, returns null honestly
  mailboxes[2].sentToday = 40;
  mailboxes[3].sentTodayDate = today;
  assert.equal(selectNextSendingMailbox(mailboxes, today), null);
});

test('circuit breaker auto-pauses on bounce/complaint spike, DNS check & honest warmup status', async () => {
  const healthy = evaluateMailboxCircuitBreaker({ sentTotal: 50, bouncesCount: 1, complaintsCount: 0, bounceThresholdPct: 5, complaintThresholdPct: 0.3 });
  assert.equal(healthy.trip, false);

  const bounceSpike = evaluateMailboxCircuitBreaker({ sentTotal: 20, bouncesCount: 2, complaintsCount: 0, bounceThresholdPct: 5, complaintThresholdPct: 0.3 });
  assert.equal(bounceSpike.trip, true);
  assert.equal(bounceSpike.bounceRatePct, 10);

  const complaintSpike = evaluateMailboxCircuitBreaker({ sentTotal: 100, bouncesCount: 0, complaintsCount: 1, bounceThresholdPct: 5, complaintThresholdPct: 0.3 });
  assert.equal(complaintSpike.trip, true);

  // Honest warmup never fabricates scores
  assert.equal(computeHonestWarmupStatus({ warmupStartedAt: null, sentTotal: 0, status: 'active' }), 'not_started');
  assert.equal(computeHonestWarmupStatus({ warmupStartedAt: '2027-01-01T00:00:00Z', sentTotal: 10, status: 'active' }, new Date('2027-01-05T00:00:00Z')), 'in_progress');
  assert.equal(computeHonestWarmupStatus({ warmupStartedAt: '2026-12-01T00:00:00Z', sentTotal: 150, status: 'active' }, new Date('2027-01-05T00:00:00Z')), 'graduated');

  const dnsRes = await checkMailboxDnsRecords('mail.example.com', 'lp1', {
    resolveTxt: async (host) => {
      if (host === 'mail.example.com') return [['v=spf1 include:_spf.example.com ~all']];
      if (host === 'lp1._domainkey.mail.example.com') return [['v=DKIM1; k=rsa; p=ABC']];
      if (host === '_dmarc.mail.example.com') return [['v=DMARC1; p=quarantine']];
      return [];
    },
    resolveMx: async () => [{ exchange: 'mx1.example.com', priority: 10 }],
  });
  assert.equal(dnsRes.spf && dnsRes.dkim && dnsRes.dmarc && dnsRes.mx, true);
  assert.equal(dnsRes.error, undefined);
});

test('waterfall enrichment respects robots.txt, classifies MX honestly, and merges non-destructively', async () => {
  const robotsBlockAll = 'User-agent: *\nDisallow: /';
  assert.equal(isPathAllowedByRobotsTxt(robotsBlockAll, '/', 'LeadPulseBot'), false);
  const robotsAllowRoot = 'User-agent: *\nDisallow: /admin\nAllow: /';
  assert.equal(isPathAllowedByRobotsTxt(robotsAllowRoot, '/', 'LeadPulseBot'), true);
  assert.equal(isPathAllowedByRobotsTxt(robotsAllowRoot, '/admin/secret', 'LeadPulseBot'), false);

  assert.equal(classifyEmailVerification({ email: 'not-an-email' }), 'invalid');
  assert.equal(classifyEmailVerification({ email: 'a@b.com', mxHosts: [] }), 'invalid');
  assert.equal(classifyEmailVerification({ email: 'a@b.com', mxHosts: ['mx.b.com'] }), 'risky'); // honest! not fake 'valid'
  assert.equal(classifyEmailVerification({ email: 'a@b.com', providerStatus: 'valid' }), 'valid');

  // Non-destructive merge protects manually edited fields AND populated fields!
  const merged = mergeEnrichmentNonDestructive(
    { email: 'manual@keep.com', website: 'https://keep.com', domain: '', title: '' },
    { email: 'new@scrape.com', website: 'https://other.com', domain: 'keep.com', title: 'CEO' },
    ['email']
  );
  assert.equal(merged.merged.email, 'manual@keep.com');
  assert.equal(merged.merged.website, 'https://keep.com');
  assert.equal(merged.merged.domain, 'keep.com');
  assert.equal(merged.merged.title, 'CEO');
  assert.deepEqual(merged.appliedFields.sort(), ['domain', 'title']);
  assert.deepEqual(merged.skippedManualFields, ['email']);

  // End-to-end waterfall with blocked robots.txt + MX + unconfigured Apollo
  const wf = await runWaterfallEnrichment(
    { website: 'https://acme.example', email: 'hello@acme.example' },
    [
      { provider: 'website_crawler', enabled: true, priority: 10 },
      { provider: 'dns_mx', enabled: true, priority: 20 },
      { provider: 'apollo', enabled: true, priority: 30, apiKey: null },
    ],
    {
      fetchImpl: async (url) => {
        if (String(url).endsWith('/robots.txt')) {
          return new Response('User-agent: *\nDisallow: /', { status: 200 });
        }
        throw new Error('Should NOT crawl page when disallowed by robots.txt!');
      },
      resolveMx: async () => [{ exchange: 'aspmx.l.google.com', priority: 1 }],
    }
  );
  assert.equal(wf.stepsLog[0].status, 'skipped_robots');
  assert.equal(wf.stepsLog[1].status, 'ok');
  assert.equal(wf.stepsLog[2].status, 'unconfigured');
  assert.equal(wf.result.verifiedStatus, 'risky');
  assert.equal(wf.result.mxHost, 'aspmx.l.google.com');
});

test('migration 0028 enforces FORCE RLS on all 5 outbound tables, unique IDs & sw.js >= v23', () => {
  const sqlText = fs.readFileSync(path.join(ROOT, 'server/migrations/0028_outbound_sales_accelerators.sql'), 'utf8');
  for (const tbl of ['dialer_sessions', 'dialer_queue_items', 'sending_mailboxes', 'enrichment_providers', 'enrichment_jobs']) {
    assert.ok(sqlText.includes(`lp_v2.${tbl}`), `missing ${tbl}`);
    assert.ok(sqlText.includes(`'${tbl}'`), `missing RLS policy entry ${tbl}`);
  }
  assert.ok(sqlText.includes('FORCE ROW LEVEL SECURITY'));
  assert.ok(sqlText.includes('FROM anon'));
  assert.ok(sqlText.includes('FROM authenticated'));
  assert.ok(sqlText.includes('TO leadpulse_app'));

  const sw = fs.readFileSync(path.join(ROOT, 'sw.js'), 'utf8');
  const m = sw.match(/leadpulse-pwa-v(\d+)/);
  assert.ok(m && Number(m[1]) >= 23, 'expected sw.js >= v23');
  assert.ok(sw.includes('/outbound-ui.js'));

  const html = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
  assert.ok(html.includes('id="call-pane-dialer"'));
  assert.ok(html.includes('id="email-pane-rotation"'));
  assert.ok(html.includes('id="finder-enrichment-card"'));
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
