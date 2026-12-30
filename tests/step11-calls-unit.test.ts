import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildInboundCallTwiml,
  buildIvrSelectionTwiml,
  buildWhisperTwiml,
  isWithinBusinessHours,
  summarizeTranscriptText,
} from '../server/src/calls/voice-adapter.js';
import { getStarterWorkflowGraph, validateWorkflowGraph } from '../server/src/workflows/engine.js';

test('Business hours evaluation works across IANA timezones & weekends', () => {
  const cfg = {
    enabled: true,
    timezone: 'America/New_York',
    openTime: '09:00',
    closeTime: '17:00',
    days: [1, 2, 3, 4, 5],
    afterHoursAction: 'voicemail' as const,
    afterHoursForward: '',
  };
  // Wed 2026-06-10 15:00Z = 11:00 EDT (OPEN)
  assert.equal(isWithinBusinessHours(cfg, new Date('2026-06-10T15:00:00Z')), true);
  // Wed 2026-06-10 22:00Z = 18:00 EDT (CLOSED)
  assert.equal(isWithinBusinessHours(cfg, new Date('2026-06-10T22:00:00Z')), false);
  // Sat 2026-06-13 15:00Z (WEEKEND CLOSED)
  assert.equal(isWithinBusinessHours(cfg, new Date('2026-06-13T15:00:00Z')), false);
});

test('buildInboundCallTwiml enforces mandatory two-party/all-party disclosure, dual-ch recording, whisper, ring group & IVR', () => {
  const res = buildInboundCallTwiml({
    webhookBaseUrl: 'https://api.example.com',
    poolId: 'p1',
    recordingEnabled: true,
    recordingDisclosureEnabled: false, // two_party MUST override this to true!
    recordingDisclosureText: 'Call is recorded.',
    disclosureJurisdiction: 'two_party',
    whisperMessage: 'Google Ads lead',
    ringGroup: [
      { name: 'Alice', phoneE164: '+15125550101' },
      { name: 'Bob', phoneE164: '+15125550102' },
    ],
  });
  assert.equal(res.disclosurePlayed, true);
  assert.ok(res.xml.includes('<Say>Call is recorded.</Say>'));
  assert.ok(res.xml.includes('record="record-from-answer-dual"'));
  assert.ok(res.xml.includes('/api/webhooks/voice/whisper?msg=Google%20Ads%20lead'));
  assert.ok(res.xml.includes('+15125550101') && res.xml.includes('+15125550102'));

  const ivrRes = buildInboundCallTwiml({
    webhookBaseUrl: 'https://api.example.com',
    poolId: 'p1',
    recordingEnabled: true,
    recordingDisclosureEnabled: true,
    recordingDisclosureText: 'Recorded.',
    disclosureJurisdiction: 'all_party',
    ivrFlow: {
      id: 'ivr1',
      greetingText: 'Press 1 for Sales.',
      menuOptions: [{ digit: '1', label: 'Sales', action: 'forward', target: '+15125550199' }],
      timeoutSeconds: 8,
    },
  });
  assert.ok(ivrRes.xml.includes('<Gather numDigits="1"'));
  assert.ok(ivrRes.xml.includes('Press 1 for Sales.'));

  const choiceXml = buildIvrSelectionTwiml({
    webhookBaseUrl: 'https://api.example.com',
    digit: '1',
    options: [{ digit: '1', label: 'Sales', action: 'forward', target: '+15125550199' }],
    recordingEnabled: true,
  });
  assert.ok(choiceXml.includes('+15125550199'));
  assert.ok(buildWhisperTwiml('Solar lead').includes('Solar lead'));
});

test('summarizeTranscriptText extracts sentiment, keywords, action items & missed-call template validates', () => {
  const pos = summarizeTranscriptText('Great, I am ready to get a quote and schedule an appointment tomorrow!');
  assert.equal(pos.sentiment, 'positive');
  assert.ok(pos.keywords.includes('quote'));
  assert.ok(pos.actionItems.some((a) => a.toLowerCase().includes('quote')));

  const neg = summarizeTranscriptText('Stop calling me, I am angry and unhappy with this complaint.');
  assert.equal(neg.sentiment, 'negative');

  const wf = getStarterWorkflowGraph('missed_call_textback');
  const val = validateWorkflowGraph(wf);
  assert.equal(val.valid, true);
  assert.deepEqual(val.triggerTypes, ['call.missed']);
});
