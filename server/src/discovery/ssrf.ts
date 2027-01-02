import dns from 'node:dns/promises';
import net from 'node:net';
import { isPrivateOrLocalIp } from '../enterprise/listings-and-seo.js';

export type DnsLookupFn = (hostname: string) => Promise<Array<{ address: string }>>;

export class SsrfBlockedError extends Error {
  readonly code = 'SSRF_BLOCKED';
  constructor(message: string) {
    super(message);
    this.name = 'SsrfBlockedError';
  }
}

export async function assertSafePublicUrl(
  rawUrl: string,
  lookupFn: DnsLookupFn = (h) => dns.lookup(h, { all: true }),
  allowHttp = false
): Promise<URL> {
  let parsed: URL;
  try {
    parsed = new URL(String(rawUrl || '').trim());
  } catch {
    throw new SsrfBlockedError('Invalid URL format.');
  }

  const proto = parsed.protocol.toLowerCase();
  if (proto !== 'https:' && !(allowHttp && proto === 'http:')) {
    throw new SsrfBlockedError(`Blocked disallowed URL scheme "${proto}". Only https:// is allowed.`);
  }

  if (parsed.username || parsed.password) {
    throw new SsrfBlockedError('Blocked URL containing embedded credentials.');
  }

  const host = parsed.hostname.toLowerCase().replace(/\.$/, '');
  const bareHost = host.replace(/^\[|\]$/g, '');
  if (
    !host ||
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    host === 'metadata.google.internal' ||
    host === 'metadata'
  ) {
    throw new SsrfBlockedError(`Blocked internal/local host "${host}".`);
  }

  // Block raw IPv4/IPv6 literals (especially loopback, RFC1918, link-local, metadata)
  if (net.isIP(bareHost) !== 0) {
    if (isPrivateOrLocalIp(bareHost)) {
      throw new SsrfBlockedError(`Blocked private/reserved IP address "${bareHost}".`);
    }
    throw new SsrfBlockedError('Raw IP targets are blocked; use a public domain hostname.');
  }

  const records = await lookupFn(host);
  if (!records || records.length === 0) {
    throw new SsrfBlockedError(`DNS lookup returned no addresses for "${host}".`);
  }
  for (const r of records) {
    if (isPrivateOrLocalIp(r.address)) {
      throw new SsrfBlockedError(`Host "${host}" resolved to blocked private/local IP (${r.address}).`);
    }
  }

  return parsed;
}

export interface SafeFetchOptions {
  fetchImpl?: typeof fetch;
  lookupFn?: DnsLookupFn;
  timeoutMs?: number;
  maxBytes?: number;
  maxRedirects?: number;
  headers?: Record<string, string>;
  allowHttp?: boolean;
}

export interface SafeFetchResult {
  finalUrl: string;
  status: number;
  ok: boolean;
  headers: Headers;
  bodyText: string;
}

/**
 * SSRF-safe HTTP fetch with DNS verification on EVERY hop (manual redirects),
 * strict timeout, and strict response byte cap.
 */
export async function safePublicFetch(rawUrl: string, opts: SafeFetchOptions = {}): Promise<SafeFetchResult> {
  const fetchImpl = opts.fetchImpl ?? globalThis.fetch;
  const lookupFn = opts.lookupFn ?? ((h) => dns.lookup(h, { all: true }));
  const timeoutMs = Math.max(500, Math.min(20_000, opts.timeoutMs ?? 8000));
  const maxBytes = Math.max(1024, Math.min(1_000_000, opts.maxBytes ?? 250_000));
  const maxRedirects = Math.max(0, Math.min(5, opts.maxRedirects ?? 4));

  let currentUrl = rawUrl;
  for (let hop = 0; hop <= maxRedirects; hop++) {
    const safeUrl = await assertSafePublicUrl(currentUrl, lookupFn, Boolean(opts.allowHttp));

    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    let res: Response;
    try {
      res = await fetchImpl(safeUrl.toString(), {
        method: 'GET',
        redirect: 'manual',
        signal: ctrl.signal,
        headers: {
          'User-Agent': 'LeadPulseBot/1.0 (+https://leadpulse-web.onrender.com)',
          Accept: 'text/html,application/json,text/plain;q=0.9,*/*;q=0.1',
          ...(opts.headers || {}),
        },
      });
    } finally {
      clearTimeout(timer);
    }

    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get('location');
      if (!location) {
        throw new SsrfBlockedError(`Redirect response (${res.status}) missing Location header.`);
      }
      if (hop >= maxRedirects) {
        throw new SsrfBlockedError(`Exceeded maximum redirect hops (${maxRedirects}).`);
      }
      currentUrl = new URL(location, safeUrl).toString();
      continue;
    }

    const buf = await readBodyWithLimit(res, maxBytes);
    return {
      finalUrl: safeUrl.toString(),
      status: res.status,
      ok: res.ok,
      headers: res.headers,
      bodyText: buf.toString('utf8'),
    };
  }

  throw new SsrfBlockedError('Redirect loop aborted.');
}

async function readBodyWithLimit(res: Response, maxBytes: number): Promise<Buffer> {
  if (!res.body || typeof res.body.getReader !== 'function') {
    const txt = await res.text();
    const b = Buffer.from(txt, 'utf8');
    return b.length > maxBytes ? b.subarray(0, maxBytes) : b;
  }

  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      const remaining = maxBytes - total;
      if (remaining <= 0) break;
      const piece = value.byteLength > remaining ? value.subarray(0, remaining) : value;
      chunks.push(piece);
      total += piece.byteLength;
      if (total >= maxBytes) {
        await reader.cancel().catch(() => undefined);
        break;
      }
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks.map((c) => Buffer.from(c)));
}
