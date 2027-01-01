import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildApnsPayload,
  buildDeepLink,
  buildFcmV1Message,
  buildWebPushPayload,
  dispatchPushToTokens,
  formatPushNotification,
  RealPushAdapter,
  shouldDeactivatePushToken,
  signApnsProviderJwt,
  signFcmServiceAccountJwt,
  type PushMessagePayload,
} from '../server/src/mobile/push.js';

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

  const swText = fs.readFileSync(path.join(root, 'sw.js'), 'utf8');
  assert.ok(swText.includes("addEventListener('push'"));
  assert.ok(swText.includes("addEventListener('notificationclick'"));
  assert.ok(swText.includes("leadpulse-pwa-v13"));
});

test('Step 2 Push Unit: payload formatting, RS256 FCM JWT & ES256 APNs IEEE-P1363 JWT signing', () => {
  const sample: PushMessagePayload = {
    workspaceId: 'ws-1',
    provider: 'fcm',
    token: 'tok_abc',
    title: 'New Lead',
    body: 'Maya requested a quote',
    eventType: 'contact.created',
    deepLink: 'leadpulse://contacts/c1',
    webDeepLink: '/?tab=crm',
    entityId: 'c1',
  };

  const fcmMsg = buildFcmV1Message(sample);
  assert.equal(fcmMsg.message.token, 'tok_abc');
  assert.equal(fcmMsg.message.notification.title, 'New Lead');
  assert.equal(fcmMsg.message.data.deepLink, 'leadpulse://contacts/c1');
  assert.equal(fcmMsg.message.android.priority, 'HIGH');

  const apnsMsg = buildApnsPayload({ ...sample, provider: 'apns' });
  assert.equal(apnsMsg.aps.alert.title, 'New Lead');
  assert.equal(apnsMsg.aps.sound, 'default');
  assert.equal(apnsMsg.entityId, 'c1');

  const webMsg = JSON.parse(buildWebPushPayload({ ...sample, provider: 'web_push' }));
  assert.equal(webMsg.title, 'New Lead');
  assert.equal(webMsg.webDeepLink, '/?tab=crm');
  assert.equal(webMsg.icon, '/icon-192.svg');

  // Verify FCM RS256 JWT cryptographically
  const rsa = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const fcmPriv = rsa.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  const fcmJwt = signFcmServiceAccountJwt(
    { project_id: 'lp-test', client_email: 'fcm@lp-test.iam.gserviceaccount.com', private_key: fcmPriv },
    1700000000
  );
  const [fH, fC, fS] = fcmJwt.split('.');
  assert.equal(JSON.parse(Buffer.from(fH, 'base64url').toString('utf8')).alg, 'RS256');
  const fClaims = JSON.parse(Buffer.from(fC, 'base64url').toString('utf8'));
  assert.equal(fClaims.iss, 'fcm@lp-test.iam.gserviceaccount.com');
  assert.equal(fClaims.scope, 'https://www.googleapis.com/auth/firebase.messaging');
  assert.equal(fClaims.exp, 1700003600);
  const fVerifier = crypto.createVerify('RSA-SHA256');
  fVerifier.update(`${fH}.${fC}`);
  assert.equal(fVerifier.verify(rsa.publicKey, Buffer.from(fS, 'base64url')), true);

  // Verify APNs ES256 JWT cryptographically (raw 64-byte IEEE-P1363 format!)
  const ec = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const apnsPriv = ec.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  const apnsJwt = signApnsProviderJwt({ keyId: 'KEY12345', teamId: 'TEAM67890', authKeyPem: apnsPriv }, 1700000000);
  const [aH, aC, aS] = apnsJwt.split('.');
  const aHeader = JSON.parse(Buffer.from(aH, 'base64url').toString('utf8'));
  assert.equal(aHeader.alg, 'ES256');
  assert.equal(aHeader.kid, 'KEY12345');
  const aClaims = JSON.parse(Buffer.from(aC, 'base64url').toString('utf8'));
  assert.equal(aClaims.iss, 'TEAM67890');
  const rawSig = Buffer.from(aS, 'base64url');
  assert.equal(rawSig.length, 64);
  const aVerifier = crypto.createVerify('SHA256');
  aVerifier.update(`${aH}.${aC}`);
  assert.equal(aVerifier.verify({ key: ec.publicKey, dsaEncoding: 'ieee-p1363' }, rawSig), true);
});

test('Step 2 Push Unit: missing env honesty, real transport wiring & invalid-token deactivation cleanup', async () => {
  const basePayload: PushMessagePayload = {
    workspaceId: 'ws-1',
    provider: 'fcm',
    token: 't1',
    title: 'Alert',
    body: 'Hello',
    eventType: 'message.received',
    deepLink: 'leadpulse://inbox',
    webDeepLink: '/?tab=inbox',
  };

  // 1. Missing env vars MUST return { delivered: false, error } honestly (never fake!)
  const emptyAdapter = new RealPushAdapter({ env: {} });
  const missFcm = await emptyAdapter.send({ ...basePayload, provider: 'fcm' });
  assert.equal(missFcm.delivered, false);
  assert.match(missFcm.error || '', /FCM_SERVICE_ACCOUNT_JSON/);

  const missApns = await emptyAdapter.send({ ...basePayload, provider: 'apns' });
  assert.equal(missApns.delivered, false);
  assert.match(missApns.error || '', /APNS_KEY_ID/);

  const missVapid = await emptyAdapter.send({ ...basePayload, provider: 'web_push' });
  assert.equal(missVapid.delivered, false);
  assert.match(missVapid.error || '', /VAPID_PUBLIC_KEY/);

  // 2. Real transport mocks: FCM v1 token exchange + cache + UNREGISTERED, APNs sandbox/prod + 410, Web Push 410
  const rsa = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const ec = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const fcmSa = JSON.stringify({
    project_id: 'proj-42',
    client_email: 'push@proj-42.iam.gserviceaccount.com',
    private_key: rsa.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
  });
  let fcmTokenCalls = 0;
  const apnsHosts: string[] = [];
  let webPushSeen = false;

  const adapter = new RealPushAdapter({
    env: {
      FCM_SERVICE_ACCOUNT_JSON: fcmSa,
      APNS_KEY_ID: 'KID1',
      APNS_TEAM_ID: 'TID1',
      APNS_BUNDLE_ID: 'com.leadpulse.connector',
      APNS_AUTH_KEY: ec.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
      APNS_USE_SANDBOX: 'true',
      VAPID_PUBLIC_KEY: 'BTestPubKey',
      VAPID_PRIVATE_KEY: 'TestPrivKey',
      VAPID_SUBJECT: 'mailto:ops@leadpulse.test',
    },
    fetchFn: (async (url) => {
      const s = String(url);
      if (s === 'https://oauth2.googleapis.com/token') {
        fcmTokenCalls += 1;
        return new Response(JSON.stringify({ access_token: 'fcm-oauth-tok', expires_in: 3600 }), { status: 200 });
      }
      assert.ok(s.includes('/v1/projects/proj-42/messages:send'));
      if (s.includes('messages:send')) {
        if (fcmTokenCalls === 1 && !apnsHosts.length) {
          return new Response(JSON.stringify({ name: 'projects/proj-42/messages/1' }), { status: 200 });
        }
      }
      return new Response(JSON.stringify({ error: { details: [{ errorCode: 'UNREGISTERED' }] } }), { status: 404 });
    }) as typeof fetch,
    apnsSendFn: async (req) => {
      apnsHosts.push(req.host);
      assert.equal(req.headers['apns-topic'], 'com.leadpulse.connector');
      assert.match(req.headers.authorization, /^bearer /);
      return { statusCode: 410, bodyText: JSON.stringify({ reason: 'Unregistered' }) };
    },
    webPushSendFn: async (sub, body, opts) => {
      webPushSeen = true;
      assert.equal(sub.endpoint, 'https://push.example/sub/1');
      assert.equal(opts.vapidDetails?.subject, 'mailto:ops@leadpulse.test');
      assert.equal(JSON.parse(body).title, 'Inbound Message');
      const err: any = new Error('Gone');
      err.statusCode = 410;
      err.body = 'subscription expired';
      throw err;
    },
  });

  const deactivatedIds: string[] = [];
  const summary = await dispatchPushToTokens({
    workspaceId: 'ws-1',
    eventType: 'message.received',
    payload: { preview: 'Ping!' },
    adapter,
    tokens: [
      { id: 't-fcm-ok', provider: 'fcm', token: 'fcm_good' },
      { id: 't-apns-gone', provider: 'apns', token: 'apns_old' },
      { id: 't-fcm-unreg', provider: 'fcm', token: 'fcm_dead' },
      {
        id: 't-web-gone',
        provider: 'web_push',
        token: 'https://push.example/sub/1',
        subscriptionJson: { endpoint: 'https://push.example/sub/1', keys: { p256dh: 'p256', auth: 'auth' } },
      },
    ],
    deactivateToken: async (id) => {
      deactivatedIds.push(id);
    },
  });

  assert.equal(fcmTokenCalls, 1, 'FCM OAuth token should be cached across sends');
  assert.deepEqual(apnsHosts, ['api.sandbox.push.apple.com']);
  assert.equal(webPushSeen, true);
  assert.equal(summary.targeted, 4);
  assert.equal(summary.delivered, 1);
  assert.equal(summary.failed, 3);
  assert.equal(summary.deactivated, 3);
  assert.deepEqual(deactivatedIds.sort(), ['t-apns-gone', 't-fcm-unreg', 't-web-gone']);
  assert.equal(summary.errors.length, 3);

  assert.equal(shouldDeactivatePushToken(404), true);
  assert.equal(shouldDeactivatePushToken(410), true);
  assert.equal(shouldDeactivatePushToken(400, '{"reason":"BadDeviceToken"}'), true);
  assert.equal(shouldDeactivatePushToken(500, 'internal error'), false);
});
