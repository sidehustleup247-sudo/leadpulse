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

const TEST_KEY = crypto.randomBytes(32).toString('hex');

test('AES-256-GCM encryptSecret/decryptSecret round-trips and rejects tampering', () => {
  const secret = 'whsec_test_super_secret_value_12345';
  const enc = encryptSecret(secret, TEST_KEY);
  assert.ok(enc.startsWith('v1:'));
  assert.notEqual(enc, secret);
  assert.equal(decryptSecret(enc, TEST_KEY), secret);

  const parts = enc.split(':');
  const tamperedTag = parts[2].slice(0, -1) + (parts[2].endsWith('A') ? 'B' : 'A');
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
