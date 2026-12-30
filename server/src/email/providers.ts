import crypto from 'node:crypto';
import dns from 'node:dns/promises';

export interface OutboundEmailInput {
  stream: 'transactional' | 'marketing';
  from: string;
  to: string;
  replyTo?: string;
  subject: string;
  html: string;
  text: string;
  headers?: Record<string, string>;
}

export interface EmailSendResult {
  provider: string;
  providerMsgId: string;
  accepted: boolean;
}

export interface EmailProviderAdapter {
  readonly name: 'dev_sink' | 'resend' | 'postmark' | 'ses';
  send(input: OutboundEmailInput): Promise<EmailSendResult>;
}

export interface SinkEmailRecord extends OutboundEmailInput {
  providerMsgId: string;
  sentAt: string;
}

const devSinkLog: SinkEmailRecord[] = [];
export function getDevSinkEmails(): SinkEmailRecord[] {
  return [...devSinkLog];
}
export function clearDevSinkEmails() {
  devSinkLog.length = 0;
}

class DevSinkEmailAdapter implements EmailProviderAdapter {
  readonly name = 'dev_sink' as const;
  async send(input: OutboundEmailInput): Promise<EmailSendResult> {
    const providerMsgId = `sink_${crypto.randomBytes(8).toString('hex')}`;
    devSinkLog.unshift({ ...input, providerMsgId, sentAt: new Date().toISOString() });
    if (devSinkLog.length > 100) devSinkLog.pop();
    return { provider: 'dev_sink', providerMsgId, accepted: true };
  }
}

class ResendAdapter implements EmailProviderAdapter {
  readonly name = 'resend' as const;
  private apiKey: string;
  constructor(apiKey: string) {
    this.apiKey = apiKey;
  }
  async send(input: OutboundEmailInput): Promise<EmailSendResult> {
    const res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: `Bearer ${this.apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        from: input.from,
        to: [input.to],
        reply_to: input.replyTo || undefined,
        subject: input.subject,
        html: input.html,
        text: input.text,
        headers: input.headers,
      }),
    });
    const json = (await res.json().catch(() => ({}))) as Record<string, any>;
    if (!res.ok) throw new Error(`Resend API error (${res.status}): ${json.message || 'failed'}`);
    return { provider: 'resend', providerMsgId: String(json.id || ''), accepted: true };
  }
}

class PostmarkAdapter implements EmailProviderAdapter {
  readonly name = 'postmark' as const;
  private token: string;
  constructor(token: string) {
    this.token = token;
  }
  async send(input: OutboundEmailInput): Promise<EmailSendResult> {
    const res = await fetch('https://api.postmarkapp.com/email', {
      method: 'POST',
      headers: { 'X-Postmark-Server-Token': this.token, 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({
        From: input.from,
        To: input.to,
        ReplyTo: input.replyTo || undefined,
        Subject: input.subject,
        HtmlBody: input.html,
        TextBody: input.text,
        // Strictly separate transactional vs marketing message streams!
        MessageStream: input.stream === 'transactional' ? 'outbound' : 'broadcast',
        Headers: Object.entries(input.headers || {}).map(([Name, Value]) => ({ Name, Value })),
      }),
    });
    const json = (await res.json().catch(() => ({}))) as Record<string, any>;
    if (!res.ok) throw new Error(`Postmark API error (${res.status}): ${json.Message || 'failed'}`);
    return { provider: 'postmark', providerMsgId: String(json.MessageID || ''), accepted: true };
  }
}

class AwsSesAdapter implements EmailProviderAdapter {
  readonly name = 'ses' as const;
  async send(): Promise<EmailSendResult> {
    throw new Error('AWS SES adapter requires AWS_SES_REGION and IAM credentials configured in .env.');
  }
}

let testProviderOverride: EmailProviderAdapter | null = null;
export function setEmailProviderForTests(adapter: EmailProviderAdapter | null) {
  testProviderOverride = adapter;
}

export function getEmailProviderAdapter(preferred?: 'dev_sink' | 'resend' | 'postmark' | 'ses'): EmailProviderAdapter {
  if (testProviderOverride) return testProviderOverride;
  if (preferred === 'resend' && process.env.RESEND_API_KEY) return new ResendAdapter(process.env.RESEND_API_KEY);
  if (preferred === 'postmark' && process.env.POSTMARK_SERVER_TOKEN) return new PostmarkAdapter(process.env.POSTMARK_SERVER_TOKEN);
  if (preferred === 'ses') return new AwsSesAdapter();
  if (process.env.RESEND_API_KEY && preferred !== 'dev_sink') return new ResendAdapter(process.env.RESEND_API_KEY);
  if (process.env.POSTMARK_SERVER_TOKEN && preferred !== 'dev_sink') return new PostmarkAdapter(process.env.POSTMARK_SERVER_TOKEN);
  return new DevSinkEmailAdapter();
}

export interface EmailDnsVerifyResult {
  verified: boolean;
  spfFound: boolean;
  dkimFound: boolean;
  dmarcFound: boolean;
  error?: string;
}

let testDnsOverride: ((domain: string, selector: string) => Promise<EmailDnsVerifyResult>) | null = null;
export function setEmailDnsVerifierForTests(fn: ((domain: string, selector: string) => Promise<EmailDnsVerifyResult>) | null) {
  testDnsOverride = fn;
}

export async function verifyEmailDomainDns(domain: string, dkimSelector: string): Promise<EmailDnsVerifyResult> {
  if (testDnsOverride) return testDnsOverride(domain, dkimSelector);
  const safeTxt = async (host: string) => {
    try {
      return (await dns.resolveTxt(host)).flat().join(' ');
    } catch {
      return '';
    }
  };
  const [spf, dkim, dmarc] = await Promise.all([
    safeTxt(domain),
    safeTxt(`${dkimSelector || 'lp1'}._domainkey.${domain}`),
    safeTxt(`_dmarc.${domain}`),
  ]);
  const spfFound = /v=spf1/i.test(spf);
  const dkimFound = /v=DKIM1/i.test(dkim);
  const dmarcFound = /v=DMARC1/i.test(dmarc);
  const verified = spfFound && dkimFound && dmarcFound;
  return {
    verified,
    spfFound,
    dkimFound,
    dmarcFound,
    error: verified ? undefined : `Missing DNS: ${[!spfFound && 'SPF', !dkimFound && 'DKIM', !dmarcFound && 'DMARC'].filter(Boolean).join(', ')}`,
  };
}

export function signEmailWebhookPayload(rawBody: Buffer | string, secret: string): string {
  const mac = crypto.createHmac('sha256', secret).update(rawBody).digest('hex');
  return `sha256=${mac}`;
}

export function verifyEmailWebhookSignature(rawBody: Buffer, signatureHeader: string, secret: string): boolean {
  if (!secret || !signatureHeader) return false;
  const expected = signEmailWebhookPayload(rawBody, secret);
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(signatureHeader.trim(), 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}
