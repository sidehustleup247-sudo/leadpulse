import { parsePhoneNumberFromString, type CountryCode } from 'libphonenumber-js';

export function normalizeEmail(raw: string | null | undefined): string {
  return String(raw ?? '').trim().toLowerCase();
}

export function normalizePhoneE164(
  raw: string | null | undefined,
  defaultCountry: CountryCode = 'US'
): string | null {
  const input = String(raw ?? '').trim();
  if (!input) return null;
  try {
    const parsed = input.startsWith('+')
      ? parsePhoneNumberFromString(input)
      : parsePhoneNumberFromString(input, defaultCountry);
    if (parsed && parsed.isPossible() && parsed.isValid()) {
      return parsed.number;
    }
    return null;
  } catch {
    return null;
  }
}

export function extractDomain(websiteOrEmail: string | null | undefined): string {
  const raw = String(websiteOrEmail ?? '').trim().toLowerCase();
  if (!raw) return '';
  if (raw.includes('@') && !raw.includes('://')) {
    const afterAt = raw.split('@')[1] || '';
    return afterAt.replace(/^www\./, '').trim();
  }
  try {
    const url = new URL(/^https?:\/\//.test(raw) ? raw : `https://${raw}`);
    return url.hostname.toLowerCase().replace(/^www\./, '');
  } catch {
    return '';
  }
}

export function normalizeWebsite(raw: string | null | undefined): string {
  const trimmed = String(raw ?? '').trim();
  if (!trimmed) return '';
  try {
    const u = new URL(/^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return '';
    return u.toString();
  } catch {
    return '';
  }
}

export function splitFullName(fullName: string | null | undefined): {
  firstName: string;
  lastName: string;
  fullName: string;
} {
  const clean = String(fullName ?? '').trim().replace(/\s+/g, ' ');
  if (!clean) {
    return { firstName: '', lastName: '', fullName: 'Unknown' };
  }
  const parts = clean.split(' ');
  return {
    firstName: parts[0] || '',
    lastName: parts.slice(1).join(' '),
    fullName: clean,
  };
}

export function composeFullName(
  firstName: string | null | undefined,
  lastName: string | null | undefined,
  fallback = 'Unknown'
): string {
  const f = String(firstName ?? '').trim();
  const l = String(lastName ?? '').trim();
  const joined = [f, l].filter(Boolean).join(' ');
  return joined || fallback;
}
