import { getZonedParts, isValidIanaTimezone } from '../calendars/availability.js';

export const DIALER_DISPOSITIONS = ['connected', 'voicemail', 'no_answer', 'dnc', 'booked'] as const;
export type DialerDisposition = (typeof DIALER_DISPOSITIONS)[number];

/**
 * Checks whether local time in the recipient's IANA timezone falls inside allowed calling hours.
 */
export function isWithinCallingHours(
  timezone: string | null | undefined,
  startHHMM = '08:00',
  endHHMM = '21:00',
  now = new Date()
): boolean {
  const tz = timezone && isValidIanaTimezone(timezone) ? timezone : 'UTC';
  const parts = getZonedParts(now, tz);
  const cur = `${String(parts.hour).padStart(2, '0')}:${String(parts.minute).padStart(2, '0')}`;
  const start = /^\d{2}:\d{2}$/.test(startHHMM) ? startHHMM : '08:00';
  const end = /^\d{2}:\d{2}$/.test(endHHMM) ? endHHMM : '21:00';
  return cur >= start && cur < end;
}

/**
 * Picks a local-presence caller ID strictly from the workspace's OWN active phone numbers
 * (never spoofs unowned numbers!). Matches NANP +1 area code first, then country prefix.
 */
export function pickLocalPresenceCallerId(
  targetPhoneE164: string | null | undefined,
  ownedNumbers: string[],
  fallback?: string | null
): string | null {
  const cleanOwned = ownedNumbers.map((n) => String(n || '').trim()).filter(Boolean);
  if (!cleanOwned.length) return fallback || null;
  const target = String(targetPhoneE164 || '').trim();
  if (!target.startsWith('+')) return fallback || cleanOwned[0];

  // US/Canada NANP area code match (+1NXX...)
  if (target.startsWith('+1') && target.length >= 5) {
    const area = target.slice(0, 5);
    const exactArea = cleanOwned.find((n) => n.startsWith(area));
    if (exactArea) return exactArea;
    const sameCountry = cleanOwned.find((n) => n.startsWith('+1'));
    if (sameCountry) return sameCountry;
  }

  // Generic country-code prefix match (2-digit then 1-digit prefix)
  const prefix2 = target.slice(0, 3);
  const m2 = cleanOwned.find((n) => n.startsWith(prefix2));
  if (m2) return m2;

  return fallback || cleanOwned[0];
}

export interface DialEligibilityInput {
  phoneE164: string | null | undefined;
  isDnc: boolean;
  timezone?: string | null;
  quietStart?: string;
  quietEnd?: string;
  voicemailDropRequested?: boolean;
  voicemailComplianceAck?: boolean;
  now?: Date;
}

export interface DialEligibilityResult {
  allowed: boolean;
  blockedReason: null | 'missing_phone' | 'dnc' | 'quiet_hours' | 'voicemail_compliance_required';
  message: string;
}

/**
 * Hard pre-dial gate blocking DNC contacts, quiet hours, missing numbers, and unacknowledged voicemail drops.
 */
export function evaluateDialEligibility(input: DialEligibilityInput): DialEligibilityResult {
  if (!input.phoneE164 || !/^\+[1-9]\d{6,15}$/.test(input.phoneE164.trim())) {
    return { allowed: false, blockedReason: 'missing_phone', message: 'Valid E.164 phone number is required to dial.' };
  }
  if (input.isDnc) {
    return { allowed: false, blockedReason: 'dnc', message: 'Blocked: contact is on the Do Not Call (DNC) suppression list.' };
  }
  if (!isWithinCallingHours(input.timezone, input.quietStart || '08:00', input.quietEnd || '21:00', input.now)) {
    return {
      allowed: false,
      blockedReason: 'quiet_hours',
      message: `Blocked: outside allowed calling window (${input.quietStart || '08:00'}–${input.quietEnd || '21:00'} in ${input.timezone || 'UTC'}).`,
    };
  }
  if (input.voicemailDropRequested && !input.voicemailComplianceAck) {
    return {
      allowed: false,
      blockedReason: 'voicemail_compliance_required',
      message: 'Pre-recorded voicemail drops require explicit TCPA/local compliance acknowledgement.',
    };
  }
  return { allowed: true, blockedReason: null, message: 'Eligible to dial.' };
}

export function isContactMarkedDnc(contact: {
  status?: string | null;
  dndSms?: boolean | null;
  customFieldsJson?: Record<string, unknown> | null;
  tags?: string[];
}): boolean {
  if (String(contact.status || '').toUpperCase() === 'DNC') return true;
  const cf = contact.customFieldsJson || {};
  if (cf.dndCall === true || cf.dnc === true || String(cf.dndCall) === 'true') return true;
  if ((contact.tags || []).some((t) => t.trim().toUpperCase() === 'DNC')) return true;
  return false;
}
