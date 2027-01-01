import crypto from 'node:crypto';
import { sha256Hex } from '../crypto.js';

const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

export function base32Encode(buf: Buffer): string {
  let bits = 0;
  let value = 0;
  let out = '';
  for (let i = 0; i < buf.length; i++) {
    value = (value << 8) | buf[i];
    bits += 8;
    while (bits >= 5) {
      out += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  return out;
}

export function base32Decode(str: string): Buffer {
  const clean = String(str || '').toUpperCase().replace(/[^A-Z2-7]/g, '');
  let bits = 0;
  let value = 0;
  const bytes: number[] = [];
  for (let i = 0; i < clean.length; i++) {
    const idx = BASE32_ALPHABET.indexOf(clean[i]);
    if (idx < 0) continue;
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return Buffer.from(bytes);
}

/**
 * Pure RFC 6238 TOTP 2FA (HMAC-SHA1, 6 digits, 30s period) — zero external dependencies.
 */
export function generateTotpSecret(bytes = 20): string {
  return base32Encode(crypto.randomBytes(bytes));
}

export function buildOtpAuthUri(email: string, secretBase32: string, issuer = 'LeadPulse'): string {
  const label = `${encodeURIComponent(issuer)}:${encodeURIComponent(email)}`;
  return `otpauth://totp/${label}?secret=${encodeURIComponent(secretBase32)}&issuer=${encodeURIComponent(issuer)}&algorithm=SHA1&digits=6&period=30`;
}

export function generateTotpCode(secretBase32: string, timestampMs = Date.now(), stepSeconds = 30): string {
  const key = base32Decode(secretBase32);
  const counter = Math.floor(timestampMs / 1000 / stepSeconds);
  const counterBuf = Buffer.alloc(8);
  counterBuf.writeBigUInt64BE(BigInt(counter), 0);
  const hmac = crypto.createHmac('sha1', key).update(counterBuf).digest();
  const offset = hmac[hmac.length - 1] & 0x0f;
  const codeInt =
    ((hmac[offset] & 0x7f) << 24) |
    ((hmac[offset + 1] & 0xff) << 16) |
    ((hmac[offset + 2] & 0xff) << 8) |
    (hmac[offset + 3] & 0xff);
  return String(codeInt % 1_000_000).padStart(6, '0');
}

export function verifyTotpCode(
  secretBase32: string,
  submittedCode: string,
  opts: { timestampMs?: number; window?: number; stepSeconds?: number } = {}
): boolean {
  const clean = String(submittedCode || '').trim().replace(/\s+/g, '');
  if (!/^\d{6}$/.test(clean)) return false;
  const ts = opts.timestampMs ?? Date.now();
  const window = opts.window ?? 1;
  const stepMs = (opts.stepSeconds ?? 30) * 1000;
  const subBuf = Buffer.from(clean, 'utf8');

  for (let delta = -window; delta <= window; delta++) {
    const candidate = generateTotpCode(secretBase32, ts + delta * stepMs, opts.stepSeconds ?? 30);
    const candBuf = Buffer.from(candidate, 'utf8');
    if (candBuf.length === subBuf.length && crypto.timingSafeEqual(candBuf, subBuf)) {
      return true;
    }
  }
  return false;
}

/**
 * Generates single-use recovery codes (returns raw codes ONCE + SHA-256 hashes for DB storage).
 */
export function generateRecoveryCodes(count = 8): { rawCodes: string[]; hashes: string[] } {
  const rawCodes: string[] = [];
  const hashes: string[] = [];
  for (let i = 0; i < count; i++) {
    const partA = crypto.randomBytes(2).toString('hex').toUpperCase();
    const partB = crypto.randomBytes(2).toString('hex').toUpperCase();
    const raw = `${partA}-${partB}`;
    rawCodes.push(raw);
    hashes.push(sha256Hex(raw));
  }
  return { rawCodes, hashes };
}

/**
 * Consumes a recovery code strictly once: returns remaining hashes with the matched hash removed.
 */
export function consumeRecoveryCode(
  submittedCode: string,
  storedHashes: string[]
): { matched: boolean; remainingHashes: string[] } {
  const normalized = String(submittedCode || '').trim().toUpperCase();
  if (!normalized) return { matched: false, remainingHashes: storedHashes };
  const targetHash = sha256Hex(normalized);
  const targetBuf = Buffer.from(targetHash, 'hex');

  let matchedIdx = -1;
  for (let i = 0; i < storedHashes.length; i++) {
    const h = String(storedHashes[i] || '');
    if (h.length !== targetHash.length) continue;
    try {
      if (crypto.timingSafeEqual(Buffer.from(h, 'hex'), targetBuf)) {
        matchedIdx = i;
        break;
      }
    } catch {}
  }
  if (matchedIdx < 0) return { matched: false, remainingHashes: storedHashes };
  return {
    matched: true,
    remainingHashes: storedHashes.filter((_, idx) => idx !== matchedIdx),
  };
}

export function verifyScimBearerToken(headerValue: string | undefined, storedHash: string | null | undefined): boolean {
  if (!headerValue || !storedHash) return false;
  const raw = headerValue.replace(/^Bearer\s+/i, '').trim();
  if (!raw) return false;
  const got = Buffer.from(sha256Hex(raw), 'hex');
  const exp = Buffer.from(storedHash, 'hex');
  if (got.length !== exp.length) return false;
  return crypto.timingSafeEqual(got, exp);
}

export function createWebAuthnChallenge(userId: string, rpId: string) {
  return {
    challenge: crypto.randomBytes(32).toString('base64url'),
    rp: { name: 'LeadPulse', id: rpId },
    user: { id: Buffer.from(userId).toString('base64url') },
    pubKeyCredParams: [{ alg: -7, type: 'public-key' }, { alg: -257, type: 'public-key' }],
    timeout: 60_000,
    attestation: 'none',
  };
}
