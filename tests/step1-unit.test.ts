import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import {
  decryptSecret,
  encryptSecret,
  generateApiKey,
  hashPassword,
  sha256Hex,
  verifyPassword,
} from '../server/src/crypto.js';
import { isPublicHttpsUrl, legacyStateSchema, signupSchema, slugify } from '../server/src/validation.js';
import { createRedisRateLimiter } from '../server/src/redis.js';

const TEST_KEY = crypto.randomBytes(32).toString('hex');

test('AES-256-GCM encryptSecret/decryptSecret round-trips and rejects tampering', () => {
  const secret = 'whsec_test_super_secret_value_12345';
  const enc = encryptSecret(secret, TEST_KEY);
  assert.ok(enc.startsWith('v1:'));
  assert.notEqual(enc, secret);
  assert.equal(decryptSecret(enc, TEST_KEY), secret);

  const parts = enc.split(':');
  // Flip the first character (not the final base64url padding character, whose low 4 bits are ignored on decode).
  const tamperedTag = (parts[2].startsWith('A') ? 'B' : 'A') + parts[2].slice(1);
  assert.throws(() => decryptSecret(`${parts[0]}:${parts[1]}:${tamperedTag}:${parts[3]}`, TEST_KEY));
});

test('scrypt password hashing verifies correct password and rejects wrong password', () => {
  const hash = hashPassword('CorrectHorseBatteryStaple!');
  assert.ok(hash.startsWith('scrypt:'));
  assert.equal(verifyPassword('CorrectHorseBatteryStaple!', hash), true);
  assert.equal(verifyPassword('wrong-password', hash), false);
});

test('API key generation stores only SHA-256 hash', () => {
  const { rawKey, keyPrefix, keyHash } = generateApiKey();
  assert.ok(rawKey.startsWith('lp_live_'));
  assert.equal(keyPrefix, rawKey.slice(0, 14));
  assert.equal(keyHash, sha256Hex(rawKey));
  assert.notEqual(keyHash, rawKey);
});

test('isPublicHttpsUrl blocks HTTP, localhost, and private RFC1918 SSRF targets', () => {
  assert.equal(isPublicHttpsUrl('https://hooks.zapier.com/hooks/catch/123/abc'), true);
  assert.equal(isPublicHttpsUrl('http://hooks.zapier.com/hooks/catch/123/abc'), false);
  assert.equal(isPublicHttpsUrl('https://127.0.0.1/internal'), false);
  assert.equal(isPublicHttpsUrl('https://localhost/admin'), false);
  assert.equal(isPublicHttpsUrl('https://10.0.0.5/secret'), false);
  assert.equal(isPublicHttpsUrl('https://192.168.1.10/router'), false);
  assert.equal(isPublicHttpsUrl('https://169.254.169.254/latest/meta-data/'), false);
});

test('slugify and Zod schemas validate signup and legacy /api/state payloads', () => {
  assert.equal(slugify('SunPeak Home Pros!'), 'sunpeak-home-pros');
  assert.equal(
    signupSchema.safeParse({
      email: 'USER@Example.com',
      password: 'password123',
      fullName: 'Alice Owner',
      workspaceName: 'Workspace A',
    }).data?.email,
    'user@example.com'
  );
  assert.equal(
    legacyStateSchema.safeParse({
      funnels: [
        {
          id: 'home-services',
          category: 'Home Services & Solar',
          slug: 'home-services',
          brandName: 'SunPeak',
          headline: 'Cut Energy Bills',
          questions: [{ id: 'q1', label: 'Service?', type: 'choice', options: ['Solar'] }],
        },
      ],
      leads: [{ id: 'lead-1', name: 'Maya Patel', score: 92 }],
      activeFunnelId: 'home-services',
    }).success,
    true
  );
});

test('createRedisRateLimiter counts stacked /api router passes only once per request', async () => {
  let redisHits = 0;
  let count = 0;
  const fakeRedis = {
    async incr() {
      redisHits += 1;
      count += 1;
      return count;
    },
    async expire() {
      return 1;
    },
  };
  const mw = createRedisRateLimiter({
    keyPrefix: 'api',
    limit: 1,
    windowSeconds: 60,
    redisClientFn: () => fakeRedis,
  });

  const makeRes = () => {
    const headers: Record<string, string> = {};
    let statusCode = 200;
    let body: unknown = null;
    return {
      headers,
      get statusCode() { return statusCode; },
      get body() { return body; },
      setHeader(k: string, v: string) { headers[k] = v; },
      status(code: number) { statusCode = code; return this; },
      json(payload: unknown) { body = payload; return this; },
    };
  };

  // Simulate 1 HTTP request passing through 28 Express routers mounted at /api
  const req1 = { ip: '203.0.113.10' } as never;
  const res1 = makeRes();
  let nextCalls = 0;
  for (let i = 0; i < 28; i++) {
    await mw(req1, res1 as never, () => { nextCalls += 1; });
  }
  assert.equal(redisHits, 1);
  assert.equal(nextCalls, 28);
  assert.equal(res1.statusCode, 200);

  // Second distinct HTTP request exceeds limit=1 and returns 429 with Retry-After
  const req2 = { ip: '203.0.113.10' } as never;
  const res2 = makeRes();
  let req2Next = false;
  await mw(req2, res2 as never, () => { req2Next = true; });
  assert.equal(redisHits, 2);
  assert.equal(req2Next, false);
  assert.equal(res2.statusCode, 429);
  assert.ok(Number(res2.headers['Retry-After']) >= 1);
});
