import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildDeepLink, formatPushNotification } from '../server/src/mobile/push.js';

test('Step 17 Unit: deep links & push copy cover all 7 mobile alert events', () => {
  assert.equal(buildDeepLink('message.received', 'c1').deepLink, 'leadpulse://inbox/c1');
  assert.equal(buildDeepLink('call.missed', 'k1').deepLink, 'leadpulse://inbox/k1?filter=missed');
  assert.equal(buildDeepLink('booking.created', 'b1').deepLink, 'leadpulse://calendar/b1');
  assert.equal(buildDeepLink('opportunity.won', 'o1').deepLink, 'leadpulse://pipelines/o1');
  assert.equal(buildDeepLink('review.received', 'r1').deepLink, 'leadpulse://reviews/r1');
  assert.equal(buildDeepLink('document.signed', 'd1').deepLink, 'leadpulse://docs/d1');
  assert.equal(buildDeepLink('contact.created', 'u1').deepLink, 'leadpulse://contacts/u1');

  assert.match(formatPushNotification('opportunity.won', { title: 'Big Deal' }).body, /Big Deal/);
  assert.match(formatPushNotification('review.received', { rating: 5 }).body, /5★/);
});

test('Step 17 Unit: PWA files and Expo gray-label mobile scaffold exist and parse cleanly', () => {
  const root = process.cwd();
  assert.ok(fs.existsSync(path.join(root, 'sw.js')));
  assert.ok(fs.existsSync(path.join(root, 'pwa-mobile.js')));
  assert.ok(fs.existsSync(path.join(root, 'mobile/STORE_SUBMISSION_CHECKLIST.md')));

  const appJson = JSON.parse(fs.readFileSync(path.join(root, 'mobile/app.json'), 'utf8'));
  assert.equal(appJson.expo.ios.bundleIdentifier, 'com.leadpulse.connector');
  assert.equal(appJson.expo.scheme, 'leadpulse');

  const easJson = JSON.parse(fs.readFileSync(path.join(root, 'mobile/eas.json'), 'utf8'));
  assert.ok(easJson.build.development && easJson.build.preview && easJson.build.production);
});
