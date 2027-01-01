import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import {
  buildTicketFromConversationPayload,
  buildWebinarIcs,
  computeWebinarReminderSchedule,
  evaluateTicketSla,
  getActiveTimedOffers,
  getLiveRoomAdapterStatus,
  renderHelpCenterHtml,
  renderWebinarPageHtml,
  searchKbArticles,
} from '../server/src/retention/service.js';
import { WORKFLOW_TRIGGER_TYPES } from '../server/src/workflows/engine.js';

const ROOT = path.resolve(import.meta.dirname, '..');

test('SLA breach calculation handles ok, at_risk, breached, and resolved-on-time across priorities', () => {
  const created = new Date('2027-01-01T10:00:00Z');

  // Urgent: FR = 15m, Res = 120m
  const okUrgent = evaluateTicketSla({ createdAt: created, priority: 'urgent', now: new Date('2027-01-01T10:05:00Z') });
  assert.equal(okUrgent.breached, false);
  assert.equal(okUrgent.status, 'ok');

  const breachedFr = evaluateTicketSla({ createdAt: created, priority: 'urgent', now: new Date('2027-01-01T10:20:00Z') });
  assert.equal(breachedFr.firstResponseBreached, true);
  assert.equal(breachedFr.resolutionBreached, false);
  assert.equal(breachedFr.status, 'breached');

  const atRiskRes = evaluateTicketSla({
    createdAt: created,
    priority: 'urgent',
    firstResponseAt: new Date('2027-01-01T10:05:00Z'),
    now: new Date('2027-01-01T11:45:00Z'), // 15m remaining of 120m
  });
  assert.equal(atRiskRes.breached, false);
  assert.equal(atRiskRes.status, 'at_risk');

  const met = evaluateTicketSla({
    createdAt: created,
    priority: 'high',
    firstResponseAt: new Date('2027-01-01T10:30:00Z'),
    resolvedAt: new Date('2027-01-01T12:00:00Z'),
    now: new Date('2027-01-02T12:00:00Z'),
  });
  assert.equal(met.breached, false);
  assert.equal(met.status, 'met');
});

test('webinar reminder schedule (24h, 1h, 10m), timed offers, ICS, live room honesty & dedupe constraint', () => {
  const now = new Date('2027-01-01T10:00:00Z');
  const start = new Date('2027-01-03T10:00:00Z');
  const reminders = computeWebinarReminderSchedule(start, now);
  assert.deepEqual(reminders.map((r) => r.offset), ['24h', '1h', '10m']);

  // Only 10m left -> past 24h & 1h skipped!
  const soon = computeWebinarReminderSchedule(new Date('2027-01-01T10:30:00Z'), now);
  assert.deepEqual(soon.map((r) => r.offset), ['10m']);

  const offers = [
    { id: 'o1', showAtSeconds: 60, durationSeconds: 120 },
    { id: 'o2', showAtSeconds: 300, durationSeconds: 60 },
  ];
  assert.deepEqual(getActiveTimedOffers(offers, 30).map((o) => o.id), []);
  assert.deepEqual(getActiveTimedOffers(offers, 90).map((o) => o.id), ['o1']);
  assert.deepEqual(getActiveTimedOffers(offers, 310).map((o) => o.id), ['o2']);

  const ics = buildWebinarIcs({
    slug: 'launch-demo',
    title: 'Product Launch',
    description: 'Live Q&A',
    scheduledAtIso: start.toISOString(),
    durationMinutes: 45,
    joinUrl: 'https://example.com/w/launch-demo',
  });
  assert.ok(ics.includes('BEGIN:VCALENDAR'));
  assert.ok(ics.includes('SUMMARY:Product Launch'));
  assert.ok(ics.includes('URL:https://example.com/w/launch-demo'));

  // Honest unconfigured LiveKit status with YouTube fallback
  const lkFallback = getLiveRoomAdapterStatus('livekit', 'https://www.youtube.com/watch?v=dQw4w9WgXcQ');
  assert.equal(lkFallback.ready, false);
  assert.equal(lkFallback.fallbackActive, true);

  assert.ok(WORKFLOW_TRIGGER_TYPES.includes('webinar.registered'));
  assert.ok(WORKFLOW_TRIGGER_TYPES.includes('webinar.attended'));
  assert.ok(WORKFLOW_TRIGGER_TYPES.includes('webinar.missed'));
});

test('ticket-from-inbox conversion preserves internal notes and direction accurately', () => {
  const mapped = buildTicketFromConversationPayload({
    conversation: { id: 'conv-1', contactId: 'cnt-1', subject: '', channel: 'email' },
    messages: [
      { direction: 'inbound', body: 'Help! My invoice failed', isInternal: false, createdAt: new Date() },
      { direction: 'outbound', body: 'Checking Stripe logs', isInternal: true, createdAt: new Date() },
      { direction: 'outbound', body: 'We resent the link!', isInternal: false, createdAt: new Date() },
    ],
    priority: 'high',
  });
  assert.equal(mapped.conversationId, 'conv-1');
  assert.equal(mapped.contactId, 'cnt-1');
  assert.equal(mapped.subject, 'Support inquiry (email)');
  assert.equal(mapped.copiedMessages.length, 3);
  assert.equal(mapped.copiedMessages[0].senderType, 'customer');
  assert.equal(mapped.copiedMessages[1].isInternal, true);
  assert.equal(mapped.copiedMessages[2].senderType, 'agent');
});

test('KB full-text search ranks title above body, hides drafts & renderers escape XSS', () => {
  const articles = [
    { id: '1', slug: 'billing-faq', title: 'Billing FAQ', excerpt: 'Invoices and refunds', bodyMarkdown: 'Update card details.', status: 'published' },
    { id: '2', slug: 'crm-guide', title: 'CRM Setup', excerpt: 'Import contacts', bodyMarkdown: 'Mention billing once inside CRM guide.', status: 'published' },
    { id: '3', slug: 'draft-billing', title: 'Billing Draft', excerpt: '', bodyMarkdown: 'Secret billing draft', status: 'draft' },
  ];
  const res = searchKbArticles(articles, 'billing');
  assert.deepEqual(res.map((a) => a.id), ['1', '2']); // draft excluded, title beat body!

  const helpHtml = renderHelpCenterHtml({
    title: 'Help Center',
    query: '<script>alert(1)</script>',
    collections: [],
    articles: [],
    activeArticle: {
      id: '1',
      slug: 'a',
      title: '<b>XSS</b>',
      excerpt: '',
      bodyMarkdown: 'Hello <img src=x onerror=alert(1)> world',
      status: 'published',
    },
  });
  assert.ok(!helpHtml.includes('<script>alert(1)</script>'));
  assert.ok(!helpHtml.includes('<img src=x onerror=alert(1)>'));

  const wbHtml = renderWebinarPageHtml({
    slug: 'demo',
    title: '<svg onload=alert(1)>Demo',
    description: 'desc',
    hostName: 'Alex',
    mode: 'live',
    status: 'scheduled',
    timezone: 'UTC',
    roomProvider: 'livekit',
    embedUrl: '',
    offers: [],
    messages: [],
  });
  assert.ok(!wbHtml.includes('<svg onload=alert(1)>'));
});

test('migration 0029 enforces FORCE RLS on all 10 tables, webinar dedupe, FTS index & sw.js >= v24', () => {
  const sqlText = fs.readFileSync(path.join(ROOT, 'server/migrations/0029_webinars_helpdesk_kb.sql'), 'utf8');
  for (const tbl of [
    'webinars',
    'webinar_registrations',
    'webinar_chat_messages',
    'webinar_offers',
    'ticket_sla_policies',
    'tickets',
    'ticket_messages',
    'kb_collections',
    'kb_articles',
    'kb_feedback',
  ]) {
    assert.ok(sqlText.includes(`lp_v2.${tbl}`), `missing ${tbl}`);
    assert.ok(sqlText.includes(`'${tbl}'`), `missing RLS policy ${tbl}`);
  }
  assert.ok(sqlText.includes('UNIQUE (webinar_id, email)'));
  assert.ok(sqlText.includes("to_tsvector('english'"));
  assert.ok(sqlText.includes('FORCE ROW LEVEL SECURITY'));
  assert.ok(sqlText.includes('FROM anon'));
  assert.ok(sqlText.includes('FROM authenticated'));
  assert.ok(sqlText.includes('TO leadpulse_app'));

  const sw = fs.readFileSync(path.join(ROOT, 'sw.js'), 'utf8');
  const m = sw.match(/leadpulse-pwa-v(\d+)/);
  assert.ok(m && Number(m[1]) >= 24, 'expected sw.js >= v24');
  assert.ok(sw.includes('/retention-ui.js'));

  const html = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
  assert.ok(html.includes('id="view-webinars"'));
  assert.ok(html.includes('id="view-helpdesk"'));
  assert.ok(html.includes('id="view-kb"'));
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
