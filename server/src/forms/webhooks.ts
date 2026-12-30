import crypto from 'node:crypto';
import { isPublicHttpsUrl } from '../validation.js';

export interface WebhookAttemptLog {
  attempt: number;
  statusCode: number | null;
  ok: boolean;
  error: string | null;
  durationMs: number;
  sentAt: string;
}

export interface SignedWebhookResult {
  status: 'none' | 'delivered' | 'failed';
  attempts: number;
  lastError: string | null;
  signatureHeader: string;
  timestamp: number;
  logs: WebhookAttemptLog[];
}

export function signWebhookPayload(secret: string, timestamp: number, rawBody: string): string {
  const mac = crypto.createHmac('sha256', secret).update(`${timestamp}.${rawBody}`).digest('hex');
  return `sha256=${mac}`;
}

export function verifyWebhookSignature(
  secret: string,
  timestamp: number,
  rawBody: string,
  receivedHeader: string
): boolean {
  const expected = signWebhookPayload(secret, timestamp, rawBody);
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(receivedHeader || '', 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

/**
 * Dispatches an HMAC-SHA256 signed JSON webhook with retries & exponential backoff,
 * returning the complete delivery log for persistence on form_submissions.
 */
export async function sendSignedWebhook(params: {
  url: string;
  secret: string;
  event: string;
  payload: Record<string, unknown>;
  maxAttempts?: number;
  baseDelayMs?: number;
  allowInsecureLocalForTest?: boolean;
  fetchImpl?: typeof fetch;
}): Promise<SignedWebhookResult> {
  const url = params.url.trim();
  if (!url) {
    return { status: 'none', attempts: 0, lastError: null, signatureHeader: '', timestamp: 0, logs: [] };
  }

  if (!params.allowInsecureLocalForTest && !isPublicHttpsUrl(url)) {
    const err = 'Webhook URL blocked by SSRF guard (must be a public https:// URL).';
    return {
      status: 'failed',
      attempts: 0,
      lastError: err,
      signatureHeader: '',
      timestamp: Math.floor(Date.now() / 1000),
      logs: [{ attempt: 0, statusCode: null, ok: false, error: err, durationMs: 0, sentAt: new Date().toISOString() }],
    };
  }

  const maxAttempts = Math.max(1, Math.min(5, params.maxAttempts ?? 3));
  const baseDelayMs = params.baseDelayMs ?? 250;
  const fetcher = params.fetchImpl ?? fetch;
  const rawBody = JSON.stringify(params.payload);
  const timestamp = Math.floor(Date.now() / 1000);
  const signatureHeader = signWebhookPayload(params.secret, timestamp, rawBody);
  const logs: WebhookAttemptLog[] = [];

  let lastError: string | null = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const started = Date.now();
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 8000);
      const res = await fetcher(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-LeadPulse-Event': params.event,
          'X-LeadPulse-Timestamp': String(timestamp),
          'X-LeadPulse-Signature-256': signatureHeader,
        },
        body: rawBody,
        signal: controller.signal,
      }).finally(() => clearTimeout(timer));

      const durationMs = Date.now() - started;
      if (res.ok) {
        logs.push({ attempt, statusCode: res.status, ok: true, error: null, durationMs, sentAt: new Date().toISOString() });
        return { status: 'delivered', attempts: attempt, lastError: null, signatureHeader, timestamp, logs };
      }
      lastError = `HTTP ${res.status}`;
      logs.push({ attempt, statusCode: res.status, ok: false, error: lastError, durationMs, sentAt: new Date().toISOString() });
    } catch (err) {
      const durationMs = Date.now() - started;
      lastError = err instanceof Error ? err.message : 'Network error';
      logs.push({ attempt, statusCode: null, ok: false, error: lastError, durationMs, sentAt: new Date().toISOString() });
    }

    if (attempt < maxAttempts && baseDelayMs > 0) {
      await new Promise((r) => setTimeout(r, baseDelayMs * Math.pow(3, attempt - 1)));
    }
  }

  return { status: 'failed', attempts: maxAttempts, lastError, signatureHeader, timestamp, logs };
}
