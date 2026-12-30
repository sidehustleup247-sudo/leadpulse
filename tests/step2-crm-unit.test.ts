import test from 'node:test';
import assert from 'node:assert/strict';
import {
  composeFullName,
  extractDomain,
  normalizeEmail,
  normalizePhoneE164,
  normalizeWebsite,
  splitFullName,
} from '../server/src/crm/normalize.js';
import { DEFAULT_SCORING_RULES, evaluateScoringRules } from '../server/src/crm/scoring.js';
import { segmentAstSchema } from '../server/src/crm/segments.js';

test('normalizeEmail trims and lowercases', () => {
  assert.equal(normalizeEmail('  Ada.Lovelace@Example.COM '), 'ada.lovelace@example.com');
  assert.equal(normalizeEmail(null), '');
});

test('normalizePhoneE164 normalizes US, IN, and international numbers via libphonenumber-js', () => {
  assert.equal(normalizePhoneE164('(512) 555-0148', 'US'), '+15125550148');
  assert.equal(normalizePhoneE164('98765 43210', 'IN'), '+919876543210');
  assert.equal(normalizePhoneE164('+44 20 7946 0958'), '+442079460958');
  assert.equal(normalizePhoneE164('not-a-phone'), null);
  assert.equal(normalizePhoneE164('123'), null);
});

test('extractDomain, normalizeWebsite, and name helpers work cleanly', () => {
  assert.equal(extractDomain('https://www.BrightSmile.com/contact'), 'brightsmile.com');
  assert.equal(extractDomain('hello@www.acme.io'), 'acme.io');
  assert.equal(normalizeWebsite('acme.com'), 'https://acme.com/');
  assert.equal(normalizeWebsite('javascript:alert(1)'), '');
  assert.deepEqual(splitFullName('  Ada   Byron Lovelace '), {
    firstName: 'Ada',
    lastName: 'Byron Lovelace',
    fullName: 'Ada Byron Lovelace',
  });
  assert.equal(composeFullName('Maya', 'Patel'), 'Maya Patel');
});

test('rule-based lead scoring computes attributes, events, inactivity decay, and clamps 0..100', () => {
  const now = new Date('2026-12-30T00:00:00Z');
  const hot = evaluateScoringRules(
    {
      email: 'lead@example.com',
      phoneE164: '+15125550148',
      website: 'https://example.com',
      notes: 'Need solar installation immediately this month!',
      activityTypes: ['email_reply'],
      lastActivityAt: now,
    },
    DEFAULT_SCORING_RULES,
    now
  );
  assert.equal(hot.score, 100);
  assert.ok(hot.breakdown.some((b) => b.ruleName === 'Email reply engagement'));

  const stale = evaluateScoringRules(
    {
      email: 'old@example.com',
      lastActivityAt: new Date('2026-11-01T00:00:00Z'), // 59 days ago
    },
    DEFAULT_SCORING_RULES,
    now
  );
  // Base 50 + 15 email - 10 decay = 55
  assert.equal(stale.score, 55);
  assert.ok(stale.breakdown.some((b) => b.ruleKind === 'decay' && b.points === -10));

  const clampedLow = evaluateScoringRules(
    { lastActivityAt: now },
    [{ name: 'Huge penalty', ruleKind: 'attribute', conditionJson: { check: 'source_equals', value: 'spam' }, points: -200, isActive: true, priority: 1 }],
    now
  );
  assert.equal(clampedLow.score, 50);

  const clampedZero = evaluateScoringRules(
    { source: 'spam', lastActivityAt: now },
    [{ name: 'Huge penalty', ruleKind: 'attribute', conditionJson: { check: 'source_equals', value: 'spam' }, points: -200, isActive: true, priority: 1 }],
    now
  );
  assert.equal(clampedZero.score, 0);
});

test('segmentAstSchema validates Smart List filter AST', () => {
  const valid = segmentAstSchema.safeParse({
    logic: 'AND',
    rules: [
      { field: 'lead_score', op: 'gte', value: 80 },
      { field: 'tag', op: 'eq', value: 'Hot Lead' },
    ],
  });
  assert.equal(valid.success, true);

  const invalid = segmentAstSchema.safeParse({
    logic: 'XOR',
    rules: [{ field: 'lead_score', op: 'drop', value: 1 }],
  });
  assert.equal(invalid.success, false);
});
