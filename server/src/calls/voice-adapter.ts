import crypto from 'node:crypto';
import { getZonedParts, isValidIanaTimezone } from '../calendars/availability.js';
import { getEnv } from '../env.js';

export interface RingGroupMember {
  name: string;
  phoneE164: string;
  timeoutSeconds?: number;
}

export interface BusinessHoursConfig {
  enabled: boolean;
  timezone: string;
  openTime: string; // HH:MM
  closeTime: string; // HH:MM
  days: number[]; // 0 Sun .. 6 Sat
  afterHoursAction: 'voicemail' | 'forward';
  afterHoursForward: string;
}

export interface IvrMenuOption {
  digit: string;
  label: string;
  action: 'forward' | 'ring_group' | 'voicemail' | 'hangup';
  target: string;
}

export interface TranscriptAnalysisResult {
  provider: string;
  transcriptText: string;
  summary: string;
  sentiment: 'positive' | 'neutral' | 'negative' | 'unknown';
  actionItems: string[];
  keywords: string[];
}

export interface GoogleAdsUploadResult {
  uploaded: boolean;
  status: string;
  error?: string;
}

function escXml(s: string): string {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

export function isWithinBusinessHours(cfg: BusinessHoursConfig | null | undefined, now = new Date()): boolean {
  if (!cfg || !cfg.enabled) return true;
  const tz = isValidIanaTimezone(cfg.timezone) ? cfg.timezone : 'UTC';
  const p = getZonedParts(now, tz);
  if (!Array.isArray(cfg.days) || !cfg.days.includes(p.weekday)) return false;
  const cur = `${String(p.hour).padStart(2, '0')}:${String(p.minute).padStart(2, '0')}`;
  return cur >= (cfg.openTime || '09:00') && cur < (cfg.closeTime || '17:00');
}

/**
 * Generates TwiML enforcing business hours, mandatory two-party/all-party recording disclosure,
 * dual-channel recording, visual IVR menu Gather, call whisper, ring groups, and voicemail.
 */
export function buildInboundCallTwiml(params: {
  webhookBaseUrl: string;
  poolId?: string | null;
  recordingEnabled: boolean;
  recordingDisclosureEnabled: boolean;
  recordingDisclosureText: string;
  disclosureJurisdiction: 'one_party' | 'two_party' | 'all_party';
  forwardToNumber?: string;
  whisperMessage?: string;
  ringGroup?: RingGroupMember[];
  businessHours?: BusinessHoursConfig;
  ivrFlow?: { id: string; greetingText: string; menuOptions: IvrMenuOption[]; timeoutSeconds: number } | null;
  voicemailGreeting?: string;
  now?: Date;
}): { xml: string; disclosurePlayed: boolean; withinHours: boolean } {
  const base = params.webhookBaseUrl.replace(/\/$/, '');
  const withinHours = isWithinBusinessHours(params.businessHours, params.now);
  // Mandatory recording disclosure for two_party/all_party jurisdictions when recording is active!
  const mustDisclose =
    params.recordingEnabled &&
    (params.recordingDisclosureEnabled ||
      params.disclosureJurisdiction === 'two_party' ||
      params.disclosureJurisdiction === 'all_party');

  const lines: string[] = ['<?xml version="1.0" encoding="UTF-8"?>', '<Response>'];
  if (mustDisclose) {
    lines.push(`<Say>${escXml(params.recordingDisclosureText || 'This call may be recorded for quality and training purposes.')}</Say>`);
  }

  const recordAttr = params.recordingEnabled
    ? ` record="record-from-answer-dual" recordingStatusCallback="${escXml(`${base}/api/webhooks/voice/recording`)}"`
    : '';
  const statusAttr = ` action="${escXml(`${base}/api/webhooks/voice/status`)}"`;

  if (!withinHours) {
    if (params.businessHours?.afterHoursAction === 'forward' && params.businessHours.afterHoursForward) {
      lines.push(`<Dial${recordAttr}${statusAttr}><Number>${escXml(params.businessHours.afterHoursForward)}</Number></Dial>`);
    } else {
      lines.push(`<Say>${escXml(params.voicemailGreeting || 'We are currently closed. Please leave a message after the tone.')}</Say>`);
      lines.push(`<Record maxLength="180" recordingStatusCallback="${escXml(`${base}/api/webhooks/voice/recording`)}" action="${escXml(`${base}/api/webhooks/voice/status?voicemail=1`)}" />`);
    }
    lines.push('</Response>');
    return { xml: lines.join(''), disclosurePlayed: mustDisclose, withinHours };
  }

  if (params.ivrFlow && params.ivrFlow.menuOptions.length > 0) {
    const ivrAction = `${base}/api/webhooks/voice/ivr?ivrId=${encodeURIComponent(params.ivrFlow.id)}&poolId=${encodeURIComponent(params.poolId || '')}`;
    lines.push(`<Gather numDigits="1" timeout="${params.ivrFlow.timeoutSeconds || 8}" action="${escXml(ivrAction)}" method="POST">`);
    lines.push(`<Say>${escXml(params.ivrFlow.greetingText)}</Say>`);
    lines.push('</Gather>');
    lines.push(`<Say>${escXml(params.voicemailGreeting || 'No selection received. Please leave a message after the tone.')}</Say>`);
    lines.push(`<Record maxLength="180" recordingStatusCallback="${escXml(`${base}/api/webhooks/voice/recording`)}" action="${escXml(`${base}/api/webhooks/voice/status?voicemail=1`)}" />`);
    lines.push('</Response>');
    return { xml: lines.join(''), disclosurePlayed: mustDisclose, withinHours };
  }

  const whisperUrl = params.whisperMessage
    ? ` url="${escXml(`${base}/api/webhooks/voice/whisper?msg=${encodeURIComponent(params.whisperMessage)}`)}"`
    : '';

  const ringMembers = (params.ringGroup || []).filter((m) => m.phoneE164);
  if (ringMembers.length > 0) {
    lines.push(`<Dial timeout="25"${recordAttr}${statusAttr}>`);
    for (const m of ringMembers) {
      lines.push(`<Number${whisperUrl}>${escXml(m.phoneE164)}</Number>`);
    }
    lines.push('</Dial>');
  } else if (params.forwardToNumber) {
    lines.push(`<Dial timeout="25"${recordAttr}${statusAttr}><Number${whisperUrl}>${escXml(params.forwardToNumber)}</Number></Dial>`);
  } else {
    lines.push(`<Say>${escXml(params.voicemailGreeting || 'Sorry we missed your call. Please leave a message after the tone.')}</Say>`);
    lines.push(`<Record maxLength="180" recordingStatusCallback="${escXml(`${base}/api/webhooks/voice/recording`)}" action="${escXml(`${base}/api/webhooks/voice/status?voicemail=1`)}" />`);
  }
  lines.push('</Response>');
  return { xml: lines.join(''), disclosurePlayed: mustDisclose, withinHours };
}

export function buildIvrSelectionTwiml(params: {
  webhookBaseUrl: string;
  digit: string;
  options: IvrMenuOption[];
  whisperMessage?: string;
  voicemailGreeting?: string;
  recordingEnabled: boolean;
}): string {
  const base = params.webhookBaseUrl.replace(/\/$/, '');
  const chosen = params.options.find((o) => o.digit === params.digit);
  const recordAttr = params.recordingEnabled
    ? ` record="record-from-answer-dual" recordingStatusCallback="${escXml(`${base}/api/webhooks/voice/recording`)}"`
    : '';
  const statusAttr = ` action="${escXml(`${base}/api/webhooks/voice/status`)}"`;
  const whisperUrl = params.whisperMessage
    ? ` url="${escXml(`${base}/api/webhooks/voice/whisper?msg=${encodeURIComponent(params.whisperMessage)}`)}"`
    : '';

  if (!chosen || chosen.action === 'voicemail') {
    return `<?xml version="1.0" encoding="UTF-8"?><Response><Say>${escXml(params.voicemailGreeting || 'Please leave a message after the tone.')}</Say><Record maxLength="180" recordingStatusCallback="${escXml(`${base}/api/webhooks/voice/recording`)}" action="${escXml(`${base}/api/webhooks/voice/status?voicemail=1`)}" /></Response>`;
  }
  if (chosen.action === 'hangup') {
    return `<?xml version="1.0" encoding="UTF-8"?><Response><Say>Goodbye.</Say><Hangup/></Response>`;
  }
  if (chosen.action === 'ring_group') {
    const nums = chosen.target.split(',').map((s) => s.trim()).filter(Boolean);
    return `<?xml version="1.0" encoding="UTF-8"?><Response><Dial timeout="25"${recordAttr}${statusAttr}>${nums.map((n) => `<Number${whisperUrl}>${escXml(n)}</Number>`).join('')}</Dial></Response>`;
  }
  return `<?xml version="1.0" encoding="UTF-8"?><Response><Dial timeout="25"${recordAttr}${statusAttr}><Number${whisperUrl}>${escXml(chosen.target)}</Number></Dial></Response>`;
}

export function buildWhisperTwiml(message: string): string {
  return `<?xml version="1.0" encoding="UTF-8"?><Response><Say>${escXml(message || 'Incoming tracked lead call.')}</Say></Response>`;
}

/**
 * Generates an official Twilio Voice JS SDK WebRTC AccessToken (HS256 JWT with VoiceGrant).
 * Throws clearly when TWILIO_ACCOUNT_SID, TWILIO_API_KEY, TWILIO_API_SECRET, or TWILIO_TWIML_APP_SID are unset.
 */
export function createTwilioVoiceAccessToken(identity: string, ttlSeconds = 3600): {
  token: string;
  identity: string;
  expiresAt: string;
} {
  const env = getEnv();
  if (!env.TWILIO_ACCOUNT_SID || !env.TWILIO_API_KEY || !env.TWILIO_API_SECRET || !env.TWILIO_TWIML_APP_SID) {
    throw new Error(
      'Browser WebRTC Softphone requires TWILIO_ACCOUNT_SID, TWILIO_API_KEY, TWILIO_API_SECRET, and TWILIO_TWIML_APP_SID in .env.'
    );
  }
  const now = Math.floor(Date.now() / 1000);
  const exp = now + ttlSeconds;
  const header = { alg: 'HS256', typ: 'JWT', cty: 'twilio-fpa;v=1' };
  const payload = {
    jti: `${env.TWILIO_API_KEY}-${now}`,
    iss: env.TWILIO_API_KEY,
    sub: env.TWILIO_ACCOUNT_SID,
    iat: now,
    nbf: now,
    exp,
    grants: {
      identity,
      voice: {
        incoming: { allow: true },
        outgoing: { application_sid: env.TWILIO_TWIML_APP_SID },
      },
    },
  };
  const b64u = (v: unknown) =>
    Buffer.from(JSON.stringify(v)).toString('base64url');
  const unsigned = `${b64u(header)}.${b64u(payload)}`;
  const sig = crypto.createHmac('sha256', env.TWILIO_API_SECRET).update(unsigned).digest('base64url');
  return {
    token: `${unsigned}.${sig}`,
    identity,
    expiresAt: new Date(exp * 1000).toISOString(),
  };
}

/**
 * Deterministic local transcript summary, sentiment & action-item extractor
 * (used when OPENAI_API_KEY is unset or inside automated tests).
 */
export function summarizeTranscriptText(rawText: string): TranscriptAnalysisResult {
  const text = rawText.trim();
  const lower = text.toLowerCase();
  const posWords = ['great', 'interested', 'book', 'schedule', 'yes', 'awesome', 'love', 'quote', 'ready', 'thanks'];
  const negWords = ['cancel', 'expensive', 'angry', 'unhappy', 'stop', 'spam', 'bad', 'never', 'complaint', 'terrible'];

  const posCount = posWords.filter((w) => lower.includes(w)).length;
  const negCount = negWords.filter((w) => lower.includes(w)).length;
  const sentiment: TranscriptAnalysisResult['sentiment'] =
    !text ? 'unknown' : posCount > negCount ? 'positive' : negCount > posCount ? 'negative' : 'neutral';

  const candidates = ['pricing', 'quote', 'appointment', 'booking', 'emergency', 'install', 'warranty', 'callback', 'demo', 'dental', 'roof', 'solar'];
  const keywords = candidates.filter((k) => lower.includes(k));
  const actionItems: string[] = [];
  if (/quote|price|cost|estimate/.test(lower)) actionItems.push('Send written quote/estimate');
  if (/book|schedule|appointment|tomorrow|monday|tuesday|wednesday|thursday|friday/.test(lower)) {
    actionItems.push('Confirm calendar booking');
  }
  if (/call back|callback|follow up/.test(lower)) actionItems.push('Schedule follow-up callback');
  if (actionItems.length === 0 && text) actionItems.push('Review call notes and update CRM stage');

  const summary = text
    ? text.length > 180
      ? `${text.slice(0, 177)}...`
      : text
    : 'Call recording captured. Connect OPENAI_API_KEY for automated Whisper transcription.';

  return {
    provider: 'local_heuristic',
    transcriptText: text,
    summary,
    sentiment,
    actionItems,
    keywords,
  };
}

let googleAdsTestOverride: ((params: { gclid: string; conversionDateTime: string; conversionValue: number; currency: string }) => Promise<GoogleAdsUploadResult>) | null = null;
export function setGoogleAdsUploaderForTests(fn: typeof googleAdsTestOverride) {
  googleAdsTestOverride = fn;
}

export async function uploadGoogleAdsOfflineConversion(params: {
  gclid: string;
  conversionDateTime: string;
  conversionValue?: number;
  currency?: string;
}): Promise<GoogleAdsUploadResult> {
  if (!params.gclid) {
    return { uploaded: false, status: 'skipped_no_gclid' };
  }
  const value = params.conversionValue ?? 100;
  const currency = params.currency ?? 'USD';
  if (googleAdsTestOverride) {
    return googleAdsTestOverride({
      gclid: params.gclid,
      conversionDateTime: params.conversionDateTime,
      conversionValue: value,
      currency,
    });
  }
  const env = getEnv();
  if (!env.GOOGLE_ADS_DEVELOPER_TOKEN || !env.GOOGLE_ADS_CUSTOMER_ID || !env.GOOGLE_ADS_CONVERSION_ACTION_ID) {
    return { uploaded: false, status: 'skipped_unconfigured' };
  }
  // Real Google Ads API upload endpoint requires OAuth2 access token; surface clean hook contract
  return { uploaded: false, status: 'pending_oauth_token' };
}
