import test from 'node:test';
import assert from 'node:assert/strict';
import {
  analyzeSmsSegments,
  checkQuietHours,
  classifySmsKeyword,
} from '../server/src/sms/segments.js';
import {
  computeTwilioSignature,
  verifyTwilioSignature,
} from '../server/src/sms/twilio.js';

test('GSM-7 vs UCS-2 segment calculator counts extended septets, emojis (160->70 warning), and MMS', () => {
  const g1 = analyzeSmsSegments('Hello world!');
  assert.equal(g1.encoding, 'GSM-7');
  assert.equal(g1.perSegmentLimit, 160);
  assert.equal(g1.segments, 1);
  assert.equal(g1.warning, null);

  // Extended GSM-7 char (€ counts as 2 septets)
  const ext = analyzeSmsSegments('Price €10');
  assert.equal(ext.encoding, 'GSM-7');
  assert.equal(ext.unitsUsed, 10);

  // Multi-part GSM-7 (> 160 drops per-segment limit to 153)
  const multi = analyzeSmsSegments('A'.repeat(161));
  assert.equal(multi.encoding, 'GSM-7');
  assert.equal(multi.perSegmentLimit, 153);
  assert.equal(multi.segments, 2);

  // Emoji switches to UCS-2 and warns (160 -> 70 chars!)
  const em = analyzeSmsSegments('Thanks for booking! 🚀');
  assert.equal(em.encoding, 'UCS-2');
  assert.equal(em.perSegmentLimit, 70);
  assert.ok(em.warning?.includes('160 to 70'));

  const em2 = analyzeSmsSegments('🚀'.repeat(36)); // 72 UTF-16 units -> 2 UCS-2 segments
  assert.equal(em2.encoding, 'UCS-2');
  assert.equal(em2.perSegmentLimit, 67);
  assert.equal(em2.segments, 2);

  const mms = analyzeSmsSegments('See flyer 🚀', true);
  assert.equal(mms.segments, 1);
  assert.equal(mms.estimatedCostMicros, 20_000);
});

test('quiet hours enforce 8am-9pm in recipient local timezone', () => {
  // 2026-12-30T07:00:00Z = 02:00 AM EST (America/New_York) -> blocked!
  const night = checkQuietHours('America/New_York', new Date('2026-12-30T07:00:00Z'));
  assert.equal(night.allowed, false);
  // 2026-12-30T19:00:00Z = 02:00 PM EST -> allowed!
  const day = checkQuietHours('America/New_York', new Date('2026-12-30T19:00:00Z'));
  assert.equal(day.allowed, true);
});

test('SMS keyword classifier catches STOP/UNSUBSCRIBE/CANCEL/END/QUIT, START/UNSTOP, and HELP', () => {
  for (const w of ['STOP', 'unsubscribe', 'Cancel', 'END', 'quit', 'STOPALL']) {
    assert.equal(classifySmsKeyword(w).action, 'opt_out', `expected opt_out for ${w}`);
  }
  assert.equal(classifySmsKeyword('START').action, 'opt_in');
  assert.equal(classifySmsKeyword('unstop').action, 'opt_in');
  assert.equal(classifySmsKeyword('HELP').action, 'help');
  assert.equal(classifySmsKeyword('Thanks!').action, null);
});

test('Twilio X-Twilio-Signature HMAC-SHA1 validator verifies valid and rejects tampered', () => {
  const token = 'tw_auth_tok_secret_123';
  const url = 'https://app.example.com/api/webhooks/twilio/inbound';
  const params = { From: '+15125550199', To: '+15125550101', Body: 'STOP', MessageSid: 'SM123' };
  const sig = computeTwilioSignature(token, url, params);
  assert.equal(verifyTwilioSignature(token, url, params, sig), true);
  assert.equal(verifyTwilioSignature(token, url, { ...params, Body: 'START' }, sig), false);
  assert.equal(verifyTwilioSignature('wrong', url, params, sig), false);
});
