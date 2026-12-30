// Exact GSM-7 Basic + Extended character set (extended chars take 2 septets!)
const GSM7_BASIC = new Set(
  "@£$¥èéùìòÇ\nØø\rÅåΔ_ΦΓΛΩΠΨΣΘΞ ÆæßÉ !\"#¤%&'()*+,-./0123456789:;<=>?¡ABCDEFGHIJKLMNOPQRSTUVWXYZÄÖÑÜ§¿abcdefghijklmnopqrstuvwxyzäöñüà"
);
const GSM7_EXT = new Set(['\f', '^', '{', '}', '\\', '[', '~', ']', '|', '€']);

export const SMS_SEGMENT_COST_MICROS = 7_900; // $0.0079 / segment
export const MMS_MESSAGE_COST_MICROS = 20_000; // $0.0200 / MMS

export interface SmsSegmentAnalysis {
  encoding: 'GSM-7' | 'UCS-2';
  charCount: number;
  unitsUsed: number;
  perSegmentLimit: number;
  segments: number;
  estimatedCostMicros: number;
  warning: string | null;
}

export function analyzeSmsSegments(text: string, isMms = false): SmsSegmentAnalysis {
  const s = String(text ?? '');
  const charCount = [...s].length; // Unicode code points
  let isUcs2 = false;
  let gsmUnits = 0;

  for (const ch of s) {
    if (GSM7_EXT.has(ch)) gsmUnits += 2;
    else if (GSM7_BASIC.has(ch)) gsmUnits += 1;
    else {
      isUcs2 = true;
      break;
    }
  }

  if (isMms) {
    return {
      encoding: isUcs2 ? 'UCS-2' : 'GSM-7',
      charCount,
      unitsUsed: charCount,
      perSegmentLimit: 1600,
      segments: 1,
      estimatedCostMicros: MMS_MESSAGE_COST_MICROS,
      warning: isUcs2 ? 'MMS supports Unicode/emojis without dropping segment count.' : null,
    };
  }

  if (!isUcs2) {
    const perSeg = gsmUnits <= 160 ? 160 : 153;
    const segments = gsmUnits === 0 ? 0 : Math.ceil(gsmUnits / perSeg);
    return {
      encoding: 'GSM-7',
      charCount,
      unitsUsed: gsmUnits,
      perSegmentLimit: perSeg,
      segments,
      estimatedCostMicros: segments * SMS_SEGMENT_COST_MICROS,
      warning: null,
    };
  }

  // UCS-2 (UTF-16 code units — surrogate pair emojis count as 2 UTF-16 units!)
  const utf16Units = s.length;
  const perSeg = utf16Units <= 70 ? 70 : 67;
  const segments = utf16Units === 0 ? 0 : Math.ceil(utf16Units / perSeg);
  return {
    encoding: 'UCS-2',
    charCount,
    unitsUsed: utf16Units,
    perSegmentLimit: perSeg,
    segments,
    estimatedCostMicros: segments * SMS_SEGMENT_COST_MICROS,
    warning: 'Emoji or non-GSM character detected — limit dropped from 160 to 70 chars/segment (UCS-2).',
  };
}

export interface QuietHoursResult {
  allowed: boolean;
  localHour: number;
  timezone: string;
  reason?: string;
}

/**
 * Enforces TCPA-friendly 8:00 AM – 9:00 PM recipient local quiet-hours window.
 */
export function checkQuietHours(
  timezone?: string | null,
  now = new Date(),
  startHour = 8,
  endHour = 21
): QuietHoursResult {
  const tz = timezone && timezone.trim() ? timezone.trim() : 'UTC';
  try {
    const fmt = new Intl.DateTimeFormat('en-US', { timeZone: tz, hour12: false, hour: 'numeric' });
    const localHour = Number(fmt.format(now)) % 24;
    const allowed = localHour >= startHour && localHour < endHour;
    return {
      allowed,
      localHour,
      timezone: tz,
      reason: allowed
        ? undefined
        : `Blocked by quiet hours (${localHour}:00 in ${tz}; allowed ${startHour}:00–${endHour}:00).`,
    };
  } catch {
    const utcHour = now.getUTCHours();
    const allowed = utcHour >= startHour && utcHour < endHour;
    return { allowed, localHour: utcHour, timezone: 'UTC', reason: allowed ? undefined : `Blocked by quiet hours (${utcHour}:00 UTC).` };
  }
}

export type SmsSystemAction = 'opt_out' | 'opt_in' | 'help' | null;

const OPT_OUT_WORDS = new Set(['STOP', 'STOPALL', 'UNSUBSCRIBE', 'CANCEL', 'END', 'QUIT']);
const OPT_IN_WORDS = new Set(['START', 'YES', 'UNSTOP']);
const HELP_WORDS = new Set(['HELP', 'INFO']);

export function classifySmsKeyword(body: string): { action: SmsSystemAction; keyword: string } {
  const clean = String(body ?? '').trim().toUpperCase();
  if (!clean) return { action: null, keyword: '' };
  const firstWord = clean.split(/\s+/)[0] || '';
  if (OPT_OUT_WORDS.has(clean) || OPT_OUT_WORDS.has(firstWord)) return { action: 'opt_out', keyword: firstWord };
  if (OPT_IN_WORDS.has(clean) || OPT_IN_WORDS.has(firstWord)) return { action: 'opt_in', keyword: firstWord };
  if (HELP_WORDS.has(clean) || HELP_WORDS.has(firstWord)) return { action: 'help', keyword: firstWord };
  return { action: null, keyword: firstWord };
}
