import crypto from 'node:crypto';

export interface AvailablePhoneNumber {
  phoneE164: string;
  friendlyName: string;
  numberType: 'local' | 'toll_free';
  monthlyCostMicros: number;
}

export interface SendSmsInput {
  from: string;
  to: string;
  body: string;
  mediaUrls?: string[];
  statusCallbackUrl?: string;
}

export interface SendSmsResult {
  provider: 'dev_sink' | 'twilio';
  providerMsgId: string;
  status: 'queued' | 'sent';
}

export interface SmsProviderAdapter {
  readonly name: 'dev_sink' | 'twilio';
  searchNumbers(params: { areaCode?: string; numberType: 'local' | 'toll_free'; country?: string }): Promise<AvailablePhoneNumber[]>;
  buyNumber(phoneE164: string): Promise<{ providerSid: string; phoneE164: string }>;
  send(input: SendSmsInput): Promise<SendSmsResult>;
}

export interface SinkSmsRecord extends SendSmsInput {
  providerMsgId: string;
  sentAt: string;
}

const devSmsSink: SinkSmsRecord[] = [];
export function getDevSinkSms(): SinkSmsRecord[] {
  return [...devSmsSink];
}
export function clearDevSinkSms() {
  devSmsSink.length = 0;
}

class DevSinkSmsAdapter implements SmsProviderAdapter {
  readonly name = 'dev_sink' as const;

  async searchNumbers(params: { areaCode?: string; numberType: 'local' | 'toll_free' }): Promise<AvailablePhoneNumber[]> {
    const area = params.numberType === 'toll_free' ? '833' : /^\d{3}$/.test(params.areaCode || '') ? params.areaCode! : '512';
    return [101, 202, 303].map((n) => ({
      phoneE164: `+1${area}5550${n}`,
      friendlyName: `(${area}) 555-0${n}`,
      numberType: params.numberType,
      monthlyCostMicros: params.numberType === 'toll_free' ? 2_150_000 : 1_150_000,
    }));
  }

  async buyNumber(phoneE164: string) {
    return { providerSid: `PN_sink_${crypto.randomBytes(6).toString('hex')}`, phoneE164 };
  }

  async send(input: SendSmsInput): Promise<SendSmsResult> {
    const providerMsgId = `SM_sink_${crypto.randomBytes(8).toString('hex')}`;
    devSmsSink.unshift({ ...input, providerMsgId, sentAt: new Date().toISOString() });
    if (devSmsSink.length > 100) devSmsSink.pop();
    return { provider: 'dev_sink', providerMsgId, status: 'sent' };
  }
}

class TwilioSmsAdapter implements SmsProviderAdapter {
  readonly name = 'twilio' as const;
  private sid: string;
  private authToken: string;

  constructor(sid: string, authToken: string) {
    this.sid = sid;
    this.authToken = authToken;
  }

  private authHeader() {
    return `Basic ${Buffer.from(`${this.sid}:${this.authToken}`).toString('base64')}`;
  }

  async searchNumbers(params: { areaCode?: string; numberType: 'local' | 'toll_free'; country?: string }): Promise<AvailablePhoneNumber[]> {
    const country = params.country || 'US';
    const sub = params.numberType === 'toll_free' ? 'TollFree' : 'Local';
    const qs = new URLSearchParams({ PageSize: '5' });
    if (params.areaCode && params.numberType === 'local') qs.set('AreaCode', params.areaCode);
    const res = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${this.sid}/AvailablePhoneNumbers/${country}/${sub}.json?${qs}`, {
      headers: { Authorization: this.authHeader() },
    });
    const json = (await res.json().catch(() => ({}))) as Record<string, any>;
    if (!res.ok) throw new Error(`Twilio search error (${res.status}): ${json.message || 'failed'}`);
    return (json.available_phone_numbers || []).map((p: any) => ({
      phoneE164: String(p.phone_number),
      friendlyName: String(p.friendly_name || p.phone_number),
      numberType: params.numberType,
      monthlyCostMicros: params.numberType === 'toll_free' ? 2_150_000 : 1_150_000,
    }));
  }

  async buyNumber(phoneE164: string) {
    const body = new URLSearchParams({ PhoneNumber: phoneE164 });
    const res = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${this.sid}/IncomingPhoneNumbers.json`, {
      method: 'POST',
      headers: { Authorization: this.authHeader(), 'Content-Type': 'application/x-www-form-urlencoded' },
      body,
    });
    const json = (await res.json().catch(() => ({}))) as Record<string, any>;
    if (!res.ok) throw new Error(`Twilio buy error (${res.status}): ${json.message || 'failed'}`);
    return { providerSid: String(json.sid), phoneE164: String(json.phone_number) };
  }

  async send(input: SendSmsInput): Promise<SendSmsResult> {
    const body = new URLSearchParams({ From: input.from, To: input.to, Body: input.body });
    for (const m of input.mediaUrls || []) body.append('MediaUrl', m);
    if (input.statusCallbackUrl) body.set('StatusCallback', input.statusCallbackUrl);
    const res = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${this.sid}/Messages.json`, {
      method: 'POST',
      headers: { Authorization: this.authHeader(), 'Content-Type': 'application/x-www-form-urlencoded' },
      body,
    });
    const json = (await res.json().catch(() => ({}))) as Record<string, any>;
    if (!res.ok) throw new Error(`Twilio send error (${res.status}): ${json.message || 'failed'}`);
    return { provider: 'twilio', providerMsgId: String(json.sid), status: 'queued' };
  }
}

let testOverride: SmsProviderAdapter | null = null;
export function setSmsAdapterForTests(adapter: SmsProviderAdapter | null) {
  testOverride = adapter;
}

export function getSmsProviderAdapter(): SmsProviderAdapter {
  if (testOverride) return testOverride;
  if (process.env.TWILIO_ACCOUNT_SID && process.env.TWILIO_AUTH_TOKEN) {
    return new TwilioSmsAdapter(process.env.TWILIO_ACCOUNT_SID, process.env.TWILIO_AUTH_TOKEN);
  }
  return new DevSinkSmsAdapter();
}

/**
 * Official Twilio X-Twilio-Signature HMAC-SHA1 computation & timing-safe verification.
 */
export function computeTwilioSignature(
  authToken: string,
  fullUrl: string,
  params: Record<string, string>
): string {
  const sorted = Object.keys(params)
    .sort()
    .reduce((acc, k) => acc + k + (params[k] ?? ''), fullUrl);
  return crypto.createHmac('sha1', authToken).update(sorted, 'utf8').digest('base64');
}

export function verifyTwilioSignature(
  authToken: string,
  fullUrl: string,
  params: Record<string, string>,
  signatureHeader: string
): boolean {
  if (!authToken || !signatureHeader) return false;
  const expected = computeTwilioSignature(authToken, fullUrl, params);
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(signatureHeader.trim(), 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}
